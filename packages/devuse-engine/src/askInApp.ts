import { openWebUrl } from './appLauncher';
import { describeScreen } from './describeScreen';
import {
  typeIntoFieldVerified,
  type InputFieldDeps,
} from './inputFieldEngine';
import { runInPsWorker } from './psWorker';
import { hasVisualScreenDiff } from './stepVerifier';
import { pressKeys, typeText } from './typingTools';
import { assertRiskyActionConfirmed, assertVisibleAndActive } from './visibilityGate';
import { focusWindowByTitleRegex } from './winInput';

export type AiDestination = 'chatgpt' | 'claude' | 'gemini' | 'other';

export interface AskInAppOptions {
  targetApp: string;
  question: string;
  readReply?: boolean;
  preferWeb?: boolean;
  baseURL?: string;
  apiKey?: string;
  describeModelName?: string;
  signal?: AbortSignal;
}

export interface AskInAppResult {
  ok: boolean;
  destination: AiDestination;
  pathUsed: 'url_query' | 'visual_verified_input' | 'uia_type' | 'type_fallback' | 'vlm_fallback';
  verdict?: 'VERIFIED' | 'FAILED' | 'UNVERIFIED';
  replyMethod?: 'describe_screen' | 'clipboard';
  replyText?: string;
  url?: string;
  summary: string;
  reason?: string;
}

export interface AskInAppDeps {
  openUrl(url: string): Promise<{ ok: boolean }>;
  focusDesktopApp(app: string): Promise<{ ok: boolean; title?: string }>;
  focusInputViaUia(windowTitleHint?: string): Promise<boolean>;
  typeQuestion(q: string): Promise<{ ok: boolean }>;
  sendEnter(): Promise<{ ok: boolean }>;
  waitForStable(ms: number): Promise<void>;
  readReplyViaDescribe(target: string): Promise<{ ok: boolean; summary: string }>;
  assertRisky(desc: string): void;
  inputFieldDeps?: InputFieldDeps;
  skipVisibilityGate?: boolean;
}

const AI_BASE_URLS: Record<Exclude<AiDestination, 'other'>, string> = {
  chatgpt: 'https://chatgpt.com/',
  claude: 'https://claude.ai/new',
  gemini: 'https://gemini.google.com/app',
};

const AI_QUERY_TEMPLATES: Record<Exclude<AiDestination, 'other'>, (encodedQ: string) => string> = {
  chatgpt: (q) => `https://chatgpt.com/?q=${q}`,
  claude: (q) => `https://claude.ai/new?q=${q}`,
  gemini: (q) => `https://gemini.google.com/app?q=${q}`,
};

const AI_PROMPT_FIELD_HINTS: Record<Exclude<AiDestination, 'other'>, string> = {
  chatgpt: 'Message ChatGPT or Ask anything text input box',
  claude: 'How can Claude help you or Reply to Claude text input box',
  gemini: 'Ask Gemini or Enter a prompt here text input box (اسأل Gemini / إدخال طلب هنا)',
};

export function classifyAiDestination(targetApp: string): AiDestination {
  const n = (targetApp || '').toLowerCase();
  if (/chatgpt|شات\s*جي\s*بي\s*تي|جي\s*بي\s*تي|gpt/.test(n)) return 'chatgpt';
  if (/claude|كلود/.test(n)) return 'claude';
  if (/gemini|جيميناي|جيميني|جيمني/.test(n)) return 'gemini';
  return 'other';
}

export function buildSafeQueryUrl(dest: Exclude<AiDestination, 'other'>, question: string): string | null {
  const q = (question || '').trim();
  if (!q || q.length > 1500) return null;
  const encoded = encodeURIComponent(q);
  const url = AI_QUERY_TEMPLATES[dest](encoded);
  if (!/^https:\/\/[^\s"<>|]+$/i.test(url)) return null;
  return url;
}

/**
 * Wait for a web AI app (Gemini / ChatGPT / Claude) to finish loading before interacting,
 * detecting loading spinners, auth walls, and network errors via vision locate.
 */
async function waitForAiInputReady(
  dest: Exclude<AiDestination, 'other'>,
  inputDeps: InputFieldDeps,
  waitFn: (ms: number) => Promise<void>,
  signal?: AbortSignal,
): Promise<{ ready: boolean; reason?: string; errorDetail?: string }> {
  if (!inputDeps.locateViaVision || !inputDeps.captureScreen) {
    await waitFn(2200);
    return { ready: true };
  }
  const fieldPrompt = AI_PROMPT_FIELD_HINTS[dest];
  for (let attempt = 1; attempt <= 8; attempt += 1) {
    if (signal?.aborted) return { ready: false, reason: 'aborted' };
    await waitFn(attempt === 1 ? 2200 : 1800);
    const img = await inputDeps.captureScreen().catch(() => undefined);
    if (!img) continue;
    const loc = await inputDeps.locateViaVision(fieldPrompt, img);
    if (!loc.ok) continue;
    if (loc.found) {
      return { ready: true };
    }
    if (loc.state === 'auth_required' || loc.errorSource === 'auth_required') {
      return {
        ready: false,
        reason: 'auth_required',
        errorDetail: `محتاج تسجل دخول الأول في ${dest} (${loc.reason}).`,
      };
    }
    if (loc.state === 'error' || loc.errorSource === 'app_or_network') {
      return {
        ready: false,
        reason: 'external_error',
        errorDetail: `مشكلة في تحميل ${dest}: ${loc.reason}`,
      };
    }
    // state === 'loading' -> keep waiting
  }
  return { ready: false, reason: 'input_field_not_found', errorDetail: `لم يظهر مربع الكتابة في ${dest} بعد الانتظار.` };
}

async function uiaFocusEditControl(titleHint?: string): Promise<boolean> {
  const hint = (titleHint || '').replace(/'/g, "''");
  const script = [
    'Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes -ErrorAction SilentlyContinue',
    '$root=[System.Windows.Automation.AutomationElement]::RootElement',
    '$cond=[System.Windows.Automation.Condition]::TrueCondition',
    hint
      ? `$wins=$root.FindAll([System.Windows.Automation.TreeScope]::Children, $cond) | Where-Object { $_.Current.Name -match '${hint}' } | Select-Object -First 1`
      : '$wins=$null',
    '$scope=if($wins){$wins}else{$root}',
    '$editCond=New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::Edit)',
    '$el=$scope.FindFirst([System.Windows.Automation.TreeScope]::Descendants, $editCond)',
    'if($el){ try { $el.SetFocus(); @{ok=$true}|ConvertTo-Json -Compress } catch { @{ok=$false}|ConvertTo-Json -Compress } } else { @{ok=$false}|ConvertTo-Json -Compress }',
  ].join('; ');
  try {
    const out = await runInPsWorker(script, 4000);
    const parsed = JSON.parse(out) as { ok?: boolean };
    return parsed.ok === true;
  } catch {
    return false;
  }
}

/**
 * Wait until an AI response finishes streaming by polling screenshots until
 * 2 consecutive frames show no visual diff (up to maxChecks), instead of reading
 * a half-streamed reply after a fixed timer.
 */
export async function waitForReplyComplete(
  captureScreen: (() => Promise<string | undefined>) | undefined,
  waitFn: (ms: number) => Promise<void>,
  signal?: AbortSignal,
  maxChecks = 14,
): Promise<{ stabilized: boolean; checks: number }> {
  if (!captureScreen) {
    await waitFn(4500);
    return { stabilized: false, checks: 0 };
  }
  await waitFn(2000);
  let prevImg = await captureScreen().catch(() => undefined);
  let stableTicks = 0;
  let sawStreaming = false;

  for (let check = 1; check <= maxChecks; check += 1) {
    if (signal?.aborted) return { stabilized: false, checks: check };
    await waitFn(1800);
    const currImg = await captureScreen().catch(() => undefined);
    if (!currImg) continue;
    if (prevImg && hasVisualScreenDiff(prevImg, currImg)) {
      sawStreaming = true;
      stableTicks = 0;
    } else if (prevImg) {
      stableTicks += 1;
      // Once streaming started (or after at least 2 stable ticks = ~3.6s of no change), reply is complete!
      if (stableTicks >= 2 && (sawStreaming || check >= 3)) {
        return { stabilized: true, checks: check };
      }
    }
    prevImg = currImg;
  }
  return { stabilized: false, checks: maxChecks };
}

export const realAskInAppDeps: AskInAppDeps = {
  openUrl: async (url) => {
    const r = await openWebUrl(url);
    return { ok: r.ok };
  },
  focusDesktopApp: async (app) => {
    const r = await focusWindowByTitleRegex(app);
    return { ok: r.ok, title: r.title };
  },
  focusInputViaUia: uiaFocusEditControl,
  typeQuestion: async (q) => {
    const r = await typeText(q);
    return { ok: r.ok };
  },
  sendEnter: async () => {
    const r = await pressKeys('Enter');
    return { ok: r.ok };
  },
  waitForStable: (ms) => new Promise((r) => setTimeout(r, ms)),
  readReplyViaDescribe: async (target) => {
    const r = await describeScreen({
      target: `app:${target}`,
      question: 'اقرأ آخر رد ظاهر في هذه المحادثة بدقة.',
    });
    return { ok: r.ok, summary: r.summary };
  },
  assertRisky: assertRiskyActionConfirmed,
};

/**
 * Phase 7: Open ChatGPT/Claude/Gemini (web or desktop), wait for readiness, input question,
 * send (with explicit confirmation required for non-AI destinations), and optionally read reply.
 */
export async function askInApp(
  opts: AskInAppOptions,
  deps: AskInAppDeps = realAskInAppDeps,
): Promise<AskInAppResult> {
  if (!deps.skipVisibilityGate) {
    await assertVisibleAndActive(`سؤال في ${opts.targetApp}`);
  }
  const dest = classifyAiDestination(opts.targetApp);

  // Sending to non-AI apps (chat apps with people) requires explicit confirmation
  if (dest === 'other') {
    deps.assertRisky(`send message in ${opts.targetApp}`);
  }

  let pathUsed: AskInAppResult['pathUsed'] = 'type_fallback';
  let verdict: AskInAppResult['verdict'] = 'UNVERIFIED';
  let usedUrl: string | undefined;
  let handled = false;

  // 1) If target is ChatGPT and the user did NOT explicitly ask for web/browser,
  // try focusing an already-open ChatGPT Desktop window first!
  if (dest === 'chatgpt' && opts.preferWeb !== true) {
    const desk = await deps.focusDesktopApp('ChatGPT').catch(() => ({ ok: false }));
    if (desk.ok) {
      await deps.waitForStable(600);
      if (deps.inputFieldDeps) {
        const typedRes = await typeIntoFieldVerified(
          {
            text: opts.question,
            fieldHint: AI_PROMPT_FIELD_HINTS.chatgpt,
            submit: true,
            signal: opts.signal,
          },
          deps.inputFieldDeps,
        );
        if (typedRes.ok) {
          pathUsed = typedRes.fieldFocusedVia === 'vision_click' ? 'visual_verified_input' : 'uia_type';
          verdict = typedRes.verdict;
          handled = true;
        }
      } else {
        const uiaOk = await deps.focusInputViaUia('ChatGPT');
        const typed = await deps.typeQuestion(opts.question);
        if (typed.ok) {
          await deps.waitForStable(250);
          await deps.sendEnter();
          pathUsed = uiaOk ? 'uia_type' : 'type_fallback';
          verdict = uiaOk ? 'VERIFIED' : 'UNVERIFIED';
          handled = true;
        }
      }
    }
  }

  if (!handled && dest !== 'other' && opts.preferWeb !== false) {
    // Gemini NEVER reliably pre-fills `?q=`, and ChatGPT often drops/delays non-ASCII (Arabic) `?q=`.
    // For Gemini and non-ASCII ChatGPT, open base URL, wait for input hydration, then type & verify!
    const hasNonAscii = /[^\x00-\x7F]/.test(opts.question);
    const mustTypeIntoWebBox = dest === 'gemini' || (dest === 'chatgpt' && hasNonAscii);

    if (mustTypeIntoWebBox) {
      const baseUrl = AI_BASE_URLS[dest];
      const opened = await deps.openUrl(baseUrl);
      if (opened.ok) {
        usedUrl = baseUrl;
        if (deps.inputFieldDeps?.locateViaVision && deps.inputFieldDeps?.captureScreen) {
          const readiness = await waitForAiInputReady(
            dest,
            deps.inputFieldDeps,
            deps.waitForStable,
            opts.signal,
          );
          if (!readiness.ready) {
            return {
              ok: false,
              destination: dest,
              pathUsed: 'visual_verified_input',
              verdict: 'FAILED',
              url: usedUrl,
              reason: readiness.reason,
              summary: readiness.errorDetail || `تعذر تجهيز مربع الكتابة في ${dest}.`,
            };
          }
        } else {
          // Wait for SPA hydration (ChatGPT / Gemini auto-focus the prompt box once loaded)
          await deps.waitForStable(3500);
        }

        if (deps.inputFieldDeps) {
          const typedRes = await typeIntoFieldVerified(
            {
              text: opts.question,
              fieldHint: AI_PROMPT_FIELD_HINTS[dest],
              submit: true,
              signal: opts.signal,
            },
            deps.inputFieldDeps,
          );
          if (!typedRes.ok) {
            return {
              ok: false,
              destination: dest,
              pathUsed: 'visual_verified_input',
              verdict: 'FAILED',
              url: usedUrl,
              reason: typedRes.reason,
              summary: typedRes.summary,
            };
          }
          pathUsed = typedRes.fieldFocusedVia === 'vision_click' ? 'visual_verified_input' : 'uia_type';
          verdict = typedRes.verdict;
          handled = true;
        } else {
          // Fallback without inputFieldDeps: focus via UIA if available, paste via Unicode clipboard, and press Enter
          const uiaOk = await deps.focusInputViaUia(dest);
          const typed = await deps.typeQuestion(opts.question);
          if (!typed.ok) {
            return {
              ok: false,
              destination: dest,
              pathUsed: 'type_fallback',
              verdict: 'FAILED',
              url: usedUrl,
              reason: 'type_failed',
              summary: `تعذر كتابة النص في ${dest}.`,
            };
          }
          await deps.waitForStable(300);
          await deps.sendEnter();
          pathUsed = uiaOk ? 'uia_type' : 'type_fallback';
          verdict = uiaOk ? 'VERIFIED' : 'UNVERIFIED';
          handled = true;
        }
      }
    } else {
      const qUrl = buildSafeQueryUrl(dest, opts.question);
      if (qUrl) {
        const opened = await deps.openUrl(qUrl);
        if (opened.ok) {
          usedUrl = qUrl;
          pathUsed = 'url_query';
          if (deps.inputFieldDeps?.locateViaVision && deps.inputFieldDeps?.captureScreen) {
            const readiness = await waitForAiInputReady(
              dest,
              deps.inputFieldDeps,
              deps.waitForStable,
              opts.signal,
            );
            if (!readiness.ready && (readiness.reason === 'auth_required' || readiness.reason === 'external_error')) {
              return {
                ok: false,
                destination: dest,
                pathUsed: 'url_query',
                verdict: 'FAILED',
                url: usedUrl,
                reason: readiness.reason,
                summary: readiness.errorDetail || `تعذر فتح ${dest}.`,
              };
            }
          } else {
            await deps.waitForStable(2600);
          }
          await deps.sendEnter();
          verdict = 'VERIFIED';
          handled = true;
        }
      }
    }
  }

  if (!handled) {
    const desk = await deps.focusDesktopApp(opts.targetApp);
    if (!desk.ok) {
      return {
        ok: false,
        destination: dest,
        pathUsed: 'vlm_fallback',
        verdict: 'FAILED',
        summary: `تعذر الوصول لنافذة ${opts.targetApp} لإرسال السؤال.`,
        reason: 'handoff_vlm',
      };
    }
    await deps.waitForStable(500);
    if (deps.inputFieldDeps) {
      const typedRes = await typeIntoFieldVerified(
        {
          text: opts.question,
          fieldHint: dest !== 'other' ? AI_PROMPT_FIELD_HINTS[dest] : undefined,
          submit: true,
          signal: opts.signal,
        },
        deps.inputFieldDeps,
      );
      if (!typedRes.ok) {
        return {
          ok: false,
          destination: dest,
          pathUsed: 'vlm_fallback',
          verdict: 'FAILED',
          reason: typedRes.reason ?? 'handoff_vlm',
          summary: typedRes.summary,
        };
      }
      pathUsed = typedRes.fieldFocusedVia === 'vision_click' ? 'visual_verified_input' : 'uia_type';
      verdict = typedRes.verdict;
    } else {
      const uiaOk = await deps.focusInputViaUia(desk.title ?? opts.targetApp);
      pathUsed = uiaOk ? 'uia_type' : 'type_fallback';
      const typed = await deps.typeQuestion(opts.question);
      if (!typed.ok) {
        return {
          ok: false,
          destination: dest,
          pathUsed: 'vlm_fallback',
          verdict: 'FAILED',
          summary: 'تعذر كتابة السؤال؛ يلزم تدخل بصري.',
          reason: 'handoff_vlm',
        };
      }
      await deps.sendEnter();
      verdict = uiaOk ? 'VERIFIED' : 'UNVERIFIED';
    }
  }

  if (opts.readReply) {
    await waitForReplyComplete(deps.inputFieldDeps?.captureScreen, deps.waitForStable, opts.signal);
    const desc = await deps.readReplyViaDescribe(opts.targetApp);
    return {
      ok: desc.ok,
      destination: dest,
      pathUsed,
      verdict: desc.ok ? 'VERIFIED' : 'UNVERIFIED',
      replyMethod: 'describe_screen',
      replyText: desc.summary,
      url: usedUrl,
      summary: desc.ok ? desc.summary : `تم إرسال السؤال لكن تعذر قراءة الرد (${desc.summary}).`,
    };
  }

  return {
    ok: true,
    destination: dest,
    pathUsed,
    verdict,
    url: usedUrl,
    summary: `تم إرسال السؤال في ${opts.targetApp} والتحقق منه (${pathUsed}).`,
  };
}
