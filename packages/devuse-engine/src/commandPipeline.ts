/**
 * Phase 3 + 4 + 5 + 7: Unified Devuse Command Pipeline.
 * Understand -> Plan -> Execute (Retry w/ Alt Strategy) -> Verify -> Learn + Observe.
 */
import { AppIndexService, getAppIndex, isEntryTargetValid, type AppEntry } from './appIndex';
import { getAppLogger } from './appLogger';
import {
  openApp,
  openWebUrl,
  realDeps,
  type LaunchOutcome,
  type LauncherDeps,
} from './appLauncher';
import { explainOpenRequest } from './appFlow';
import { resolveApp, resolveWebTarget } from './appResolver';
import {
  getConversationContext,
  hasActiveFollowUpTarget,
  parseFollowUpIntent,
  updateConversationContext,
} from './conversationContext';
import { normalizeQuery, phoneticKey } from './appText';
import { askInApp, classifyAiDestination } from './askInApp';
import { parseCommand, type ParsedCommand } from './commandParser';
import { describeScreen, type DescribeTarget } from './describeScreen';
import { findProject, launchEmulator, openCursor, runProjectScript } from './localTools';
import { getLocationMemory, type LocationMemoryService } from './locationMemory';
import {
  boundedFileSearch,
  buildStoreOffer,
  queryWindowsAppsPowerShell,
} from './searchCascade';
import {
  executeTaskPlan,
  type AttemptOutcome,
  type StepEvent,
  type TaskRunResult,
} from './taskExecutor';
import { buildRuleTaskPlan, type Task, type TaskPlan } from './taskPlanner';
import { pressKeys, typeText } from './typingTools';
import { assertRiskyActionConfirmed, getLastArmingMs } from './visibilityGate';
import { focusWindowByTitleRegex } from './winInput';

export type PipelineRoute =
  | 'cache'
  | 'index'
  | 'winsearch'
  | 'winsearch_ps'
  | 'files'
  | 'web'
  | 'project'
  | 'terminal'
  | 'vlm'
  | 'chat'
  | 'none';

export interface CommandTelemetry {
  rawText: string;
  intent: string;
  t_parse: number;
  t_arming: number;
  t_plan: number;
  t_resolve: number;
  t_launch: number;
  t_verify: number;
  t_foreground: number;
  t_total: number;
  route: PipelineRoute;
  attempt: number;
  confidence: number;
  llmCalled: boolean;
  vlmCalled: boolean;
  ok: boolean;
  reason?: string;
}

export interface PipelineRunOptions {
  index?: AppIndexService;
  locations?: LocationMemoryService;
  deps?: LauncherDeps;
  signal?: AbortSignal;
  skipRunningLookup?: boolean;
  allowCascadeSearch?: boolean;
  vlmBaseUrl?: string;
  vlmApiKey?: string;
  describeModelName?: string;
  onEvent?: (ev: StepEvent) => void;
  onPlanPreview?: (plan: TaskPlan) => void;
}

export interface PipelineRunResult {
  handled: boolean;
  ok: boolean;
  summary: string;
  parsed: ParsedCommand;
  plan: TaskPlan | null;
  taskResults: TaskRunResult[];
  telemetry: CommandTelemetry;
  handoffToVlm?: boolean;
  remainingInstruction?: string;
  ambiguousQuestion?: string;
  outcome?: LaunchOutcome;
}

export function routeToArabicLabel(route: string): string {
  switch (route) {
    case 'cache':
      return 'من الذاكرة';
    case 'index':
      return 'من الفهرس';
    case 'winsearch':
    case 'winsearch_ps':
      return 'بحث ويندوز';
    case 'files':
      return 'بحث الملفات';
    case 'web':
      return 'المتصفح';
    default:
      return route;
  }
}

async function runOpenAppTask(
  task: Task,
  ctx: { attempt: number; excludeStrategies: string[]; signal?: AbortSignal },
  opts: {
    index: AppIndexService;
    locations: LocationMemoryService;
    deps: LauncherDeps;
    timings: { resolveMs: number; launchMs: number; verifyMs: number; foregroundMs: number; confidence: number };
    allowCascadeSearch: boolean;
  },
): Promise<AttemptOutcome> {
  const query = String(task.args.query ?? '');
  const focusOnly = task.tool === 'focus_app';
  const windowTitleRegex =
    typeof task.args.windowTitleRegex === 'string' ? task.args.windowTitleRegex : undefined;
  const r0 = Date.now();

  if (focusOnly && windowTitleRegex) {
    const winRes = await focusWindowByTitleRegex(windowTitleRegex);
    opts.timings.resolveMs += Date.now() - r0;
    if (winRes.reason === 'ambiguous') {
      const titles = winRes.matches.map((m) => m.title).slice(0, 4);
      updateConversationContext({ pendingQuestion: { kind: 'ambiguous', query, candidates: titles } });
      return {
        ok: false,
        strategyUsed: 'focus_window_title',
        route: 'index',
        reason: 'ambiguous',
        detail: `تقصد أنهي نافذة: ${titles.join(' أو ')}؟`,
      };
    }
    if (!winRes.ok) {
      return {
        ok: false,
        strategyUsed: 'focus_window_title',
        route: 'index',
        reason: 'not_found',
        detail: `مفيش نافذة شغالة عنوانها يطابق "${query}".`,
      };
    }
    return {
      ok: true,
      strategyUsed: 'focus_window_title',
      route: 'index',
      pid: winRes.pid,
      matchedApp: winRes.title,
      matchedKind: 'window',
      matchedTarget: windowTitleRegex,
      outcome: {
        launched: true,
        foreground: winRes.foreground,
        ready: true,
        strategy: 'focus_window_title',
        reason: winRes.foreground ? undefined : 'foreground_blocked',
      },
    };
  }

  // Level 1: Location Cache (skip if attempt 2 excluded its winningStrategy)
  if (ctx.attempt === 1) {
    const cached = opts.locations.getVerified(query, opts.index);
    if (cached && !ctx.excludeStrategies.includes(cached.winningStrategy)) {
      opts.timings.resolveMs += Date.now() - r0;
      opts.timings.confidence = 1;
      if (cached.kind === 'url' && !focusOnly) {
        const w = await openWebUrl(cached.target, opts.deps);
        opts.timings.launchMs += w.tLaunchMs;
        if (w.ok) {
          opts.locations.recordSuccess({
            key: query,
            displayName: cached.displayName,
            kind: 'url',
            target: cached.target,
            winningStrategy: 'open_url',
            launchMs: w.tLaunchMs,
          });
          return {
            ok: true,
            strategyUsed: 'open_url',
            route: 'cache',
            pid: w.pid,
            matchedApp: cached.displayName,
            matchedKind: 'url',
            matchedTarget: cached.target,
          };
        }
        opts.locations.recordFailure(query);
      } else {
        const synthetic: AppEntry = {
          id: `cache_${cached.key}`,
          displayName: cached.displayName,
          normalizedNames: [cached.key],
          kind: cached.kind === 'pwa' ? 'uwp' : cached.kind === 'url' || cached.kind === 'project' ? 'exe' : cached.kind,
          launchTarget: cached.target,
          args: cached.args,
          processName: cached.processName,
          source: ['cache'],
          launchCount: cached.successCount,
        };
        const res = await openApp(
          synthetic,
          {
            focusOnly,
            preferredStrategy: cached.winningStrategy,
            excludeStrategies: ctx.excludeStrategies,
            allowShellSearch: false,
          },
          opts.deps,
        );
        opts.timings.launchMs += res.tLaunchMs;
        opts.timings.verifyMs += res.tVerifyMs;
        opts.timings.foregroundMs += res.tForegroundMs ?? 0;
        if (res.ok) {
          opts.locations.recordSuccess({
            key: query,
            displayName: cached.displayName,
            kind: cached.kind,
            target: cached.target,
            args: cached.args,
            winningStrategy: res.strategyUsed,
            processName: cached.processName,
            launchMs: res.tLaunchMs + res.tVerifyMs,
          });
          return {
            ok: true,
            strategyUsed: res.strategyUsed,
            route: 'cache',
            pid: res.pid,
            matchedApp: cached.displayName,
            matchedKind: cached.kind,
            matchedTarget: cached.target,
            outcome: res.outcome,
          };
        }
        opts.locations.recordFailure(query);
        if (res.reason === 'elevation') {
          return { ok: false, strategyUsed: res.strategyUsed, route: 'cache', reason: 'elevation', detail: res.detail };
        }
      }
    }
  }

  // Level 2: App Index
  await opts.index.ensureReady();
  const resolved = resolveApp(query, {
    entries: opts.index.getEntries(),
    userAliases: opts.index.getUserAliases(),
  });
  opts.timings.resolveMs += Date.now() - r0;
  opts.timings.confidence = Math.max(opts.timings.confidence, resolved.confidence);

  if (resolved.ambiguous) {
    const names = resolved.candidates.map((c) => c.entry.displayName).slice(0, 3);
    updateConversationContext({ pendingQuestion: { kind: 'ambiguous', query, candidates: names } });
    return {
      ok: false,
      strategyUsed: 'none',
      route: 'index',
      reason: 'ambiguous',
      detail: names.length === 1 ? `تقصد ${names[0]}؟` : `قصدك أنهي واحد: ${names.join(' أو ')}؟`,
    };
  }

  if (resolved.entry) {
    const candidatePool: AppEntry[] = [resolved.entry];
    for (const c of resolved.candidates) {
      if (c.score >= 0.80 && !candidatePool.some((e) => e.id === c.entry.id)) {
        candidatePool.push(c.entry);
      }
      if (candidatePool.length >= 3) break;
    }

    let lastFail: AttemptOutcome = { ok: false, strategyUsed: 'none', route: 'index', reason: 'not_found' };
    for (const cand of candidatePool) {
      if (!isEntryTargetValid(cand, opts.deps.exists)) {
        opts.index.removeStaleEntry(cand.id, `missing target: ${cand.launchTarget}`);
        opts.locations.recordFailure(query);
        continue;
      }
      const res = await openApp(
        cand,
        {
          focusOnly,
          excludeStrategies: ctx.excludeStrategies,
          allowShellSearch: opts.allowCascadeSearch && !focusOnly,
        },
        opts.deps,
      );
      opts.timings.launchMs += res.tLaunchMs;
      opts.timings.verifyMs += res.tVerifyMs;
      opts.timings.foregroundMs += res.tForegroundMs ?? 0;
      if (res.ok) {
        opts.index.recordLaunch(cand.id);
        const topCand = resolved.candidates.find((c) => c.entry.id === cand.id);
        const isConfirmed = topCand && topCand.via !== 'phonetic' && topCand.score >= 0.85;
        if (isConfirmed) {
          opts.locations.recordSuccess({
            key: query,
            displayName: cand.displayName,
            kind: cand.kind,
            target: cand.launchTarget,
            args: cand.args,
            winningStrategy: res.strategyUsed,
            processName: cand.processName,
            launchMs: res.tLaunchMs + res.tVerifyMs,
          });
        }
        return {
          ok: true,
          strategyUsed: res.strategyUsed,
          route: res.strategyUsed === 'shell_search' ? 'winsearch' : 'index',
          pid: res.pid,
          matchedApp: cand.displayName,
          matchedKind: cand.kind,
          matchedTarget: cand.launchTarget,
          outcome: res.outcome,
        };
      }
      lastFail = {
        ok: false,
        strategyUsed: res.strategyUsed,
        route: 'index',
        reason: res.reason,
        detail: res.detail,
        matchedApp: cand.displayName,
        matchedKind: cand.kind,
        matchedTarget: cand.launchTarget,
        outcome: res.outcome,
      };
      if (res.reason === 'elevation') return lastFail;
    }

    // Fallback to web-services.json if all app candidates failed
    if (!focusOnly) {
      const wt = resolveWebTarget(query, opts.index.getUserAliases());
      if (wt) {
        const w = await openWebUrl(wt.url, opts.deps);
        opts.timings.launchMs += w.tLaunchMs;
        if (w.ok) {
          return {
            ok: true,
            strategyUsed: 'open_url',
            route: 'web',
            pid: w.pid,
            matchedApp: wt.name,
            matchedKind: 'url',
            matchedTarget: wt.url,
            outcome: {
              launched: true,
              foreground: true,
              ready: true,
              fallback: 'web',
              strategy: 'open_url',
            },
          };
        }
      }
    }
    return lastFail;
  }

  // Level 7 (early check for known web services when no app matched)
  if (resolved.webTarget && !focusOnly) {
    const w = await openWebUrl(resolved.webTarget.url, opts.deps);
    opts.timings.launchMs += w.tLaunchMs;
    if (w.ok) {
      opts.locations.recordSuccess({
        key: query,
        displayName: resolved.webTarget.name,
        kind: 'url',
        target: resolved.webTarget.url,
        winningStrategy: 'open_url',
        launchMs: w.tLaunchMs,
      });
      return {
        ok: true,
        strategyUsed: 'open_url',
        route: 'web',
        pid: w.pid,
        matchedApp: resolved.webTarget.name,
        matchedKind: 'url',
        matchedTarget: resolved.webTarget.url,
      };
    }
  }

  // Levels 4 & 5: PowerShell WinSearch & Bounded File Search (only if enabled & not focusOnly)
  if (opts.allowCascadeSearch && !focusOnly) {
    const psHit = await queryWindowsAppsPowerShell(query);
    if (psHit) {
      const res = await openApp(psHit, { excludeStrategies: ctx.excludeStrategies }, opts.deps);
      opts.timings.launchMs += res.tLaunchMs;
      opts.timings.verifyMs += res.tVerifyMs;
      opts.timings.foregroundMs += res.tForegroundMs ?? 0;
      if (res.ok) {
        opts.locations.recordSuccess({
          key: query,
          displayName: psHit.displayName,
          kind: psHit.kind,
          target: psHit.launchTarget,
          winningStrategy: res.strategyUsed,
          processName: psHit.processName,
          launchMs: res.tLaunchMs + res.tVerifyMs,
        });
        return { ok: true, strategyUsed: res.strategyUsed, route: 'winsearch_ps', pid: res.pid };
      }
    }

    const fileHit = boundedFileSearch(query);
    if (fileHit) {
      const res = await openApp(fileHit, { excludeStrategies: ctx.excludeStrategies }, opts.deps);
      opts.timings.launchMs += res.tLaunchMs;
      opts.timings.verifyMs += res.tVerifyMs;
      opts.timings.foregroundMs += res.tForegroundMs ?? 0;
      if (res.ok) {
        opts.locations.recordSuccess({
          key: query,
          displayName: fileHit.displayName,
          kind: 'exe',
          target: fileHit.launchTarget,
          winningStrategy: res.strategyUsed,
          processName: fileHit.processName,
          launchMs: res.tLaunchMs + res.tVerifyMs,
        });
        return { ok: true, strategyUsed: res.strategyUsed, route: 'files', pid: res.pid };
      }
    }
  }

  // Level 6: Store prompt (never auto-install)
  return {
    ok: false,
    strategyUsed: 'none',
    route: 'index',
    reason: 'not_found',
    detail: buildStoreOffer(query),
  };
}

/**
 * Execute the full Devuse Command Pipeline on a user command.
 */
export async function runCommandPipeline(
  rawText: string,
  options: PipelineRunOptions = {},
): Promise<PipelineRunResult> {
  const tStart = Date.now();
  const index = options.index ?? getAppIndex();
  if (index.getEntries().length === 0) {
    await index.ensureReady();
  }
  const locations = options.locations ?? getLocationMemory();
  const deps = options.deps ?? realDeps;

  const parsed = parseCommand(rawText, {
    entries: index.getEntries(),
    userAliases: index.getUserAliases(),
  });
  const followUp = parseFollowUpIntent(rawText);

  // Handle follow-up intents ("دور عليه هتلاقيه", "جرب تاني", "الأول", "التاني", "آه", "لا")
  if (followUp) {
    if (!hasActiveFollowUpTarget()) {
      return {
        handled: true,
        ok: false,
        summary: 'تقصد إيه؟ قولي اسم التطبيق أو الأمر اللي عايزني أنفذه.',
        parsed,
        plan: null,
        taskResults: [],
        telemetry: {
          rawText,
          intent: 'follow_up',
          t_parse: parsed.tParseMs,
          t_arming: 0,
          t_plan: 0,
          t_resolve: 0,
          t_launch: 0,
          t_verify: 0,
          t_foreground: 0,
          t_total: Date.now() - tStart,
          route: 'none',
          attempt: 0,
          confidence: 0,
          llmCalled: false,
          vlmCalled: false,
          ok: false,
          reason: 'no_context',
        },
      };
    }

    const ctxState = getConversationContext();
    if (followUp.kind === 'search_cascade' || followUp.kind === 'retry') {
      const targetApp =
        ctxState.lastFailedTask?.appPhrase || ctxState.lastResolvedApp || '';
      if (!targetApp) {
        return {
          handled: true,
          ok: false,
          summary: 'تقصد إيه؟ مفيش تطبيق فاشل في السياق الحالي.',
          parsed,
          plan: null,
          taskResults: [],
          telemetry: {
            rawText,
            intent: 'follow_up',
            t_parse: parsed.tParseMs,
            t_arming: 0,
            t_plan: 0,
            t_resolve: 0,
            t_launch: 0,
            t_verify: 0,
            t_foreground: 0,
            t_total: Date.now() - tStart,
            route: 'none',
            attempt: 0,
            confidence: 0,
            llmCalled: false,
            vlmCalled: false,
            ok: false,
            reason: 'no_context',
          },
        };
      }
      // Run expanded Search Cascade (Levels 3-5-6) directly on the failed appPhrase
      const cascadeTask: Task = {
        id: 'followup_1',
        label: `بحث موسّع عن ${targetApp}`,
        tool: 'open_app',
        args: { query: targetApp, rawText: targetApp },
        dependsOn: [],
        successCheck: { kind: 'window', value: targetApp },
        timeoutMs: 12_000,
        maxAttempts: 2,
        onFail: 'skip',
      };
      const outcome = await runOpenAppTask(
        cascadeTask,
        { attempt: 1, excludeStrategies: [], signal: options.signal },
        {
          index,
          locations,
          deps,
          timings: { resolveMs: 0, launchMs: 0, verifyMs: 0, foregroundMs: 0, confidence: 0.7 },
          allowCascadeSearch: true,
        },
      );
      if (outcome.ok) {
        updateConversationContext({ lastFailedTask: null, lastResolvedApp: targetApp });
      }
      return {
        handled: true,
        ok: outcome.ok,
        summary: outcome.ok
          ? `تم فتح ${targetApp} عبر ${outcome.route} (${outcome.strategyUsed}).`
          : outcome.detail || `لم يتم العثور على "${targetApp}" في البحث الموسّع.`,
        parsed,
        plan: { tasks: [cascadeTask] },
        taskResults: [
          {
            taskId: cascadeTask.id,
            ok: outcome.ok,
            attempts: 1,
            strategyUsed: outcome.strategyUsed,
            route: outcome.route,
            elapsedMs: Date.now() - tStart,
            reason: outcome.reason,
            detail: outcome.detail,
          },
        ],
        telemetry: {
          rawText,
          intent: 'follow_up_cascade',
          t_parse: parsed.tParseMs,
          t_arming: 0,
          t_plan: 0,
          t_resolve: 0,
          t_launch: Date.now() - tStart,
          t_verify: 0,
          t_foreground: 0,
          t_total: Date.now() - tStart,
          route: (outcome.route as PipelineRoute) || 'winsearch',
          attempt: 1,
          confidence: 0.7,
          llmCalled: false,
          vlmCalled: false,
          ok: outcome.ok,
          reason: outcome.reason,
        },
      };
    }

    if (followUp.kind === 'select' && ctxState.pendingQuestion) {
      const picked = ctxState.pendingQuestion.candidates[followUp.index];
      if (picked) {
        index.setUserAlias(ctxState.pendingQuestion.query, picked);
        updateConversationContext({ pendingQuestion: null });
        return runCommandPipeline(`افتح ${picked}`, options);
      }
    }

    if (followUp.kind === 'confirm_no') {
      updateConversationContext({ pendingQuestion: null });
      return {
        handled: true,
        ok: true,
        summary: 'تمام، ألغيت الطلب.',
        parsed,
        plan: null,
        taskResults: [],
        telemetry: {
          rawText,
          intent: 'follow_up_cancel',
          t_parse: parsed.tParseMs,
          t_arming: 0,
          t_plan: 0,
          t_resolve: 0,
          t_launch: 0,
          t_verify: 0,
          t_foreground: 0,
          t_total: Date.now() - tStart,
          route: 'none',
          attempt: 0,
          confidence: 1,
          llmCalled: false,
          vlmCalled: false,
          ok: true,
        },
      };
    }
  }
  const p0 = Date.now();
  const plan = buildRuleTaskPlan(parsed);
  const t_plan = Date.now() - p0;

  const timings = { resolveMs: 0, launchMs: 0, verifyMs: 0, foregroundMs: 0, confidence: parsed.confidence };

  const buildTelemetry = (
    route: PipelineRoute,
    attempt: number,
    ok: boolean,
    vlmCalled: boolean,
    reason?: string,
    tArming = 0,
  ): CommandTelemetry => {
    const t: CommandTelemetry = {
      rawText,
      intent: parsed.intent,
      t_parse: parsed.tParseMs,
      t_arming: tArming,
      t_plan,
      t_resolve: timings.resolveMs,
      t_launch: timings.launchMs,
      t_verify: timings.verifyMs,
      t_foreground: timings.foregroundMs,
      t_total: Math.max(0, Date.now() - tStart - tArming),
      route,
      attempt,
      confidence: Number(timings.confidence.toFixed(3)),
      llmCalled: false,
      vlmCalled,
      ok,
      reason,
    };
    getAppLogger().info(`[CommandPipeline] ${JSON.stringify(t)}`);
    return t;
  };

  if (parsed.intent === 'chat' && !parsed.needsLlm) {
    return {
      handled: false,
      ok: true,
      summary: 'Question/chat routed to assistant.',
      parsed,
      plan: null,
      taskResults: [],
      telemetry: buildTelemetry('chat', 0, true, false),
    };
  }

  if (!plan) {
    return {
      handled: false,
      ok: false,
      summary: 'Requires Brain planner.',
      parsed,
      plan: null,
      taskResults: [],
      telemetry: buildTelemetry('none', 0, false, false, 'needs_llm'),
    };
  }

  if (plan.tasks.length >= 2) {
    options.onPlanPreview?.(plan);
  }

  // If plan contains visual/VLM steps after initial deterministic steps, execute deterministic prefix first
  let lastOpenedAppHint: string | undefined;
  const taskResults = await executeTaskPlan(
    plan.tasks,
    async (task, ctx): Promise<AttemptOutcome> => {
      if (task.tool === 'open_app' || task.tool === 'focus_app') {
        const res = await runOpenAppTask(task, ctx, {
          index,
          locations,
          deps,
          timings,
          allowCascadeSearch: options.allowCascadeSearch !== false,
        });
        if (res.ok) {
          lastOpenedAppHint = res.matchedApp || String(task.args.query ?? '').trim() || undefined;
        }
        return res;
      }
      if (task.tool === 'open_url') {
        const url = String(task.args.url ?? '');
        const w = await openWebUrl(url, deps);
        timings.launchMs += w.tLaunchMs;
        return {
          ok: w.ok,
          strategyUsed: 'open_url',
          route: 'web',
          pid: w.pid,
          reason: w.reason,
          detail: w.detail,
        };
      }
      if (task.tool === 'open_project') {
        const projQuery = String(task.args.project ?? '');
        const found = findProject(projQuery);
        const match = found.matches[0];
        if (!match) {
          return { ok: false, strategyUsed: 'none', route: 'project', reason: 'not_found', detail: `Project "${projQuery}" not found.` };
        }
        locations.rememberProject(match.name, match.path);
        const res = await openCursor(match.path);
        return {
          ok: res.ok,
          strategyUsed: 'open_cursor',
          route: 'project',
          reason: res.ok ? undefined : 'launch_error',
          detail: res.summary,
        };
      }
      if (task.tool === 'launch_emulator') {
        const q = String(task.args.query ?? 'pixel');
        const res = await launchEmulator(q);
        return {
          ok: res.ok,
          strategyUsed: 'launch_emulator',
          route: 'project',
          reason: res.ok ? undefined : 'launch_error',
          detail: res.summary,
        };
      }
      if (task.tool === 'ask_in_app') {
        const targetApp = String(task.args.app ?? '');
        const submit = task.args.submit === true;
        const readReply =
          task.args.readReply === false
            ? false
            : task.args.readReply === true || (submit && classifyAiDestination(targetApp) !== 'other');
        const res = await askInApp({
          targetApp,
          question: String(task.args.question ?? ''),
          submit,
          readReply,
          baseURL: options.vlmBaseUrl,
          apiKey: options.vlmApiKey,
          describeModelName: options.describeModelName,
        });
        return {
          ok: res.ok,
          strategyUsed: res.pathUsed,
          route: res.pathUsed === 'url_query' ? 'web' : 'index',
          reason: res.reason,
          detail: res.summary,
          matchedApp: res.destination,
          matchedTarget: res.url,
          output: res.replyText ? { replyText: res.replyText, replyMethod: res.replyMethod } : undefined,
        };
      }
      if (task.tool === 'describe_screen') {
        const target = (typeof task.args.target === 'string' ? task.args.target : 'screen') as DescribeTarget;
        const question = typeof task.args.query === 'string' ? task.args.query : undefined;
        const res = await describeScreen({
          target,
          question,
          baseURL: options.vlmBaseUrl,
          apiKey: options.vlmApiKey,
          describeModelName: options.describeModelName,
        });
        return {
          ok: res.ok,
          strategyUsed: 'describe_screen',
          route: 'vlm',
          reason: res.reason,
          detail: res.summary,
          output: res.thumbnailDataUrl ? { thumbnailDataUrl: res.thumbnailDataUrl, model: res.model } : undefined,
        };
      }
      if (task.tool === 'run_in_terminal') {
        assertRiskyActionConfirmed(`terminal: ${String(task.args.script ?? '')}`);
        const script = String(task.args.script ?? '');
        const proj = locations.getPreferences().projects[normalizeQuery(rawText)] ?? process.cwd();
        const res = await runProjectScript(proj, script);
        return {
          ok: res.ok,
          strategyUsed: 'run_project_script',
          route: 'terminal',
          reason: res.ok ? undefined : 'launch_error',
          detail: res.summary,
        };
      }
      if (task.tool === 'type_text') {
        if (lastOpenedAppHint) {
          await new Promise((r) => setTimeout(r, 450));
          const escaped = lastOpenedAppHint.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          await focusWindowByTitleRegex(escaped).catch(() => undefined);
        }
        const res = await typeText(String(task.args.text ?? ''));
        return {
          ok: res.ok,
          strategyUsed: res.mode ?? 'type_text',
          route: 'index',
          reason: res.reason,
          detail: res.summary,
          outcome: {
            launched: res.ok,
            foreground: res.reason !== 'no_foreground',
            ready: res.ok,
            strategy: res.mode ?? 'type_text',
            reason: res.reason,
          },
        };
      }
      if (task.tool === 'press_keys') {
        if (lastOpenedAppHint) {
          await new Promise((r) => setTimeout(r, 300));
          const escaped = lastOpenedAppHint.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          await focusWindowByTitleRegex(escaped).catch(() => undefined);
        }
        const res = await pressKeys(String(task.args.keys ?? ''));
        return {
          ok: res.ok,
          strategyUsed: 'press_keys',
          route: 'index',
          reason: res.reason,
          detail: res.summary,
          outcome: {
            launched: res.ok,
            foreground: res.reason !== 'no_foreground',
            ready: res.ok,
            strategy: 'press_keys',
            reason: res.reason,
          },
        };
      }
      return { ok: false, strategyUsed: 'none', route: 'vlm', reason: 'handoff_vlm', detail: task.label };
    },
    { signal: options.signal, onEvent: options.onEvent },
  );

  const allOk = taskResults.every((r) => r.ok);
  const firstFail = taskResults.find((r) => !r.ok);
  const primaryRoute = (taskResults[0]?.route as PipelineRoute) || 'none';
  const maxAttempt = Math.max(1, ...taskResults.map((r) => r.attempts));

  if (allOk && plan.tasks.length >= 2) {
    locations.recordCompoundSuccess(
      rawText,
      plan.tasks.map((t) => `${t.tool}:${String(t.args.query ?? t.args.project ?? t.args.url ?? '')}`),
    );
  }

  const needsVlm = plan.tasks.length === 1 && firstFail?.reason === 'handoff_vlm';
  const telemetry = buildTelemetry(primaryRoute, maxAttempt, allOk, needsVlm, firstFail?.reason, getLastArmingMs());

  const formatSingleSummary = (): string => {
    const r0 = taskResults[0];
    const name = String(plan.tasks[0]?.args.query ?? plan.tasks[0]?.label ?? '');
    if (r0?.outcome?.fallback === 'web' && r0.matchedTarget) {
      let host = r0.matchedTarget;
      try {
        host = new URL(r0.matchedTarget).hostname.replace(/^www\./, '');
      } catch {
        // keep raw target
      }
      return `فتحت ${host} كموقع لأن التطبيق ما اشتغلش`;
    }
    if (r0?.ok && r0.outcome && !r0.outcome.foreground) {
      return `فتحت ${name} بس ما قدرتش أجيبه في المقدمة`;
    }
    if (allOk) {
      return `تم تنفيذ ${plan.tasks[0]?.label ?? ''} (${telemetry.t_total}ms)`;
    }
    return firstFail?.detail || firstFail?.reason || 'فشل التنفيذ.';
  };

  const perTaskReport =
    plan.tasks.length > 1
      ? plan.tasks
          .map((t, idx) => {
            const r = taskResults[idx];
            const name = String(t.args.query ?? t.args.project ?? t.args.url ?? t.label);
            if (r?.outcome?.fallback === 'web' && r.matchedTarget) {
              let host = r.matchedTarget;
              try {
                host = new URL(r.matchedTarget).hostname.replace(/^www\./, '');
              } catch {
                // keep raw target
              }
              return `${name} 🌐 (فتحت ${host} كموقع لأن التطبيق ما اشتغلش)`;
            }
            if (r?.ok && r.outcome && !r.outcome.foreground) {
              return `${name} ⚠️ (مفتوح بس مش في المقدمة)`;
            }
            if (r?.ok) return `${name} ✓`;
            if (r?.reason === 'handoff_vlm') return `${name} ⏳ (بصري)`;
            return `${name} ✗ (${r?.detail ?? r?.reason ?? 'فشل'})`;
          })
          .join(' | ')
      : formatSingleSummary();

  // Update session conversation context
  const failedTaskObj = plan.tasks.find((_t, idx) => !taskResults[idx]?.ok);
  updateConversationContext({
    lastTasks: plan.tasks.map((t, idx) => ({
      tool: t.tool,
      label: t.label,
      appPhrase: typeof t.args.query === 'string' ? t.args.query : undefined,
      ok: taskResults[idx]?.ok === true,
      reason: taskResults[idx]?.reason,
    })),
    lastFailedTask: failedTaskObj
      ? {
          tool: failedTaskObj.tool,
          appPhrase: String(failedTaskObj.args.query ?? failedTaskObj.label),
          reason: firstFail?.reason ?? 'not_found',
        }
      : null,
    lastResolvedApp:
      allOk && plan.tasks[0]?.tool === 'open_app'
        ? String(plan.tasks[0].args.query ?? '')
        : getConversationContext().lastResolvedApp,
  });

  const overallOutcome: LaunchOutcome =
    taskResults.length === 1 && taskResults[0]?.outcome
      ? taskResults[0].outcome
      : {
          launched: taskResults.some((r) => r.ok),
          foreground: taskResults.every((r) => !r.ok || (r.outcome ? r.outcome.foreground : true)),
          ready: allOk,
          fallback: taskResults.find((r) => r.outcome?.fallback)?.outcome?.fallback,
          strategy: taskResults[0]?.strategyUsed ?? 'none',
          reason: firstFail?.reason,
        };

  return {
    handled: !needsVlm,
    ok: allOk,
    summary: perTaskReport,
    parsed,
    plan,
    taskResults,
    telemetry,
    handoffToVlm: needsVlm,
    ambiguousQuestion: firstFail?.reason === 'ambiguous' ? firstFail.detail : undefined,
    outcome: overallOutcome,
  };
}

export { resolveWebTarget };

/**
 * Dry-run diagnostic using the exact same entry parsing + planning as runCommandPipeline.
 */
export async function explainCommandPipeline(
  rawText: string,
  options: { index?: AppIndexService } = {},
) {
  const index = options.index ?? getAppIndex();
  if (index.getEntries().length === 0) {
    await index.ensureReady();
  }
  const parsed = parseCommand(rawText, {
    entries: index.getEntries(),
    userAliases: index.getUserAliases(),
  });
  const plan = buildRuleTaskPlan(parsed);
  const trace = await explainOpenRequest(rawText, { index });
  return { parsed, plan, trace };
}

/**
 * Fast Replay Guard:
 * Replay is allowed ONLY if:
 *  - No prior resolver failure or pending question in session context
 *  - Input is not a follow-up intent (e.g. "دور عليه هتلاقيه")
 *  - Intent & slots match the saved playbook 100% identically
 */
export function isFastReplayAllowed(
  instructions: string,
  playbook: { rawInstruction: string; steps: Array<{ actionType: string; actionInputs?: Record<string, unknown> }> },
  ctxState: { lastFailedTask: unknown; pendingQuestion: unknown } = getConversationContext(),
): boolean {
  if (ctxState.lastFailedTask !== null || ctxState.pendingQuestion !== null) {
    return false;
  }
  if (parseFollowUpIntent(instructions) !== null) {
    return false;
  }
  const idx = getAppIndex();
  const parsed = parseCommand(instructions, {
    entries: idx.getEntries(),
    userAliases: idx.getUserAliases(),
  });
  const firstStep = playbook.steps[0];
  if (firstStep?.actionType === 'open_app') {
    if (parsed.intent !== 'open_app' || !parsed.slots.app) return false;
    const reqApp = normalizeQuery(parsed.slots.app);
    const pbApp = normalizeQuery(
      String(firstStep.actionInputs?.appName ?? firstStep.actionInputs?.query ?? ''),
    );
    if (!reqApp || !pbApp) return false;
    return reqApp === pbApp || phoneticKey(reqApp) === phoneticKey(pbApp);
  }
  return normalizeQuery(instructions) === normalizeQuery(playbook.rawInstruction);
}
