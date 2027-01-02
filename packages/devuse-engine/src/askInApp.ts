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
  /** Press Enter / submit after typing. Defaults to false (type only, never send unless explicitly requested). */
  submit?: boolean;
  readReply?: boolean;
  preferWeb?: boolean;
  baseURL?: string;
  apiKey?: string;
  describeModelName?: string;
  signal?: AbortSignal;
}

export interface AskInAppTimings {
  focusMs: number;
  typeAndVerifyMs: number;
  sendMs: number;
  replyWaitMs: number;
  replyReadMs: number;
  totalMs: number;
  fieldFocusedVia?: string;
}

export interface AskInAppResult {
  ok: boolean;
  destination: AiDestination;
  pathUsed: 'url_query' | 'visual_verified_input' | 'uia_type' | 'type_fallback' | 'vlm_fallback';
  verdict?: 'VERIFIED' | 'FAILED' | 'UNVERIFIED';
  replyMethod?: 'describe_screen' | 'clipboard';
  replyText?: string;
  url?: string;
  timings?: AskInAppTimings;
  summary: string;
  reason?: string;
}

export interface AskInAppDeps {
  openUrl(url: string): Promise<{ ok: boolean }>;
  focusDesktopApp(app: string): Promise<{ ok: boolean; title?: string }>;
  launchDesktopApp?(app: string): Promise<{ ok: boolean; title?: string }>;
  focusInputViaUia(windowTitleHint?: string): Promise<boolean>;
  typeQuestion(q: string): Promise<{ ok: boolean }>;
  sendEnter(): Promise<{ ok: boolean }>;
  waitForStable(ms: number): Promise<void>;
  readReplyViaDescribe(target: string): Promise<{ ok: boolean; summary: string }>;
  onProgress?: (label: string) => void;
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
  maxChecks = 24,
): Promise<{ stabilized: boolean; checks: number }> {
  if (!captureScreen) {
    await waitFn(2500);
    return { stabilized: false, checks: 0 };
  }
  await waitFn(900);
  let prevImg = await captureScreen().catch(() => undefined);
  let stableTicks = 0;
  let sawStreaming = false;

  for (let check = 1; check <= maxChecks; check += 1) {
    if (signal?.aborted) return { stabilized: false, checks: check };
    await waitFn(900);
    const currImg = await captureScreen().catch(() => undefined);
    if (!currImg) continue;
    if (prevImg) {
      // For real full-screen JPEGs (>5KB), a 1px blinking cursor shifts all Huffman bytes
      // while barely changing compressed length (<0.4% / <450 bytes). Only treat significant
      // payload growth/change as active streaming so completed replies don't stall for 28s.
      const isLargeRealImage = prevImg.length > 5000 && currImg.length > 5000;
      const streamingDiff = isLargeRealImage
        ? Math.abs(currImg.length - prevImg.length) > Math.max(450, Math.floor(prevImg.length * 0.004))
        : hasVisualScreenDiff(prevImg, currImg);
      if (streamingDiff) {
        sawStreaming = true;
        stableTicks = 0;
      } else {
        stableTicks += 1;
        // Once streaming started (or after 2 stable ticks = ~1.8s of no change), reply is complete
        if (stableTicks >= 2 && (sawStreaming || check >= 2)) {
          return { stabilized: true, checks: check };
        }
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
  const shouldSubmit = opts.submit === true;

  // Sending to non-AI apps (chat apps with people) requires explicit confirmation
  if (dest === 'other' && shouldSubmit) {
    deps.assertRisky(`send message in ${opts.targetApp}`);
  }

  const startedAt = Date.now();
  const timings: AskInAppTimings = {
    focusMs: 0,
    typeAndVerifyMs: 0,
    sendMs: 0,
    replyWaitMs: 0,
    replyReadMs: 0,
    totalMs: 0,
  };

  let pathUsed: AskInAppResult['pathUsed'] = 'type_fallback';
  let verdict: AskInAppResult['verdict'] = 'UNVERIFIED';
  let usedUrl: string | undefined;
  let handled = false;
  let sendConfirmed = false;

  const typeAndVerifySent = async (
    fieldHint?: string,
    uiaTitleHint?: string,
  ): Promise<{
    ok: boolean;
    path: AskInAppResult['pathUsed'];
    verdict: 'VERIFIED' | 'FAILED' | 'UNVERIFIED';
    sentConfirmed: boolean;
    reason?: string;
    summary: string;
  }> => {
    if (deps.inputFieldDeps) {
      const tTypeStart = Date.now();
      // Type with verification FIRST (submit: false), then press Enter and verify sent!
      const typedRes = await typeIntoFieldVerified(
        {
          text: opts.question,
          fieldHint,
          submit: false,
          signal: opts.signal,
        },
        deps.inputFieldDeps,
      );
      timings.typeAndVerifyMs = Date.now() - tTypeStart;
      timings.fieldFocusedVia = typedRes.fieldFocusedVia;
      if (!typedRes.ok) {
        return {
          ok: false,
          path: typedRes.fieldFocusedVia === 'vision_click' ? 'visual_verified_input' : 'uia_type',
          verdict: 'FAILED',
          sentConfirmed: false,
          reason: typedRes.reason,
          summary: typedRes.summary,
        };
      }

      if (!shouldSubmit) {
        return {
          ok: true,
          path: typedRes.fieldFocusedVia === 'vision_click' ? 'visual_verified_input' : 'uia_type',
          verdict: typedRes.verdict,
          sentConfirmed: false,
          summary:
            typedRes.verdict === 'VERIFIED'
              ? `تم كتابة النص في ${opts.targetApp} والتحقق منه بدون إرسال.`
              : `تمت محاولة كتابة النص في ${opts.targetApp} بدون إرسال (غير مؤكد).`,
        };
      }

      const tSendStart = Date.now();
      // Only capture beforeSendImg if UIA cannot read the focused input value
      const preSendVal = deps.inputFieldDeps.readFocusedInputValue
        ? await deps.inputFieldDeps.readFocusedInputValue().catch(() => null)
        : null;
      const beforeSendImg =
        preSendVal === null && deps.inputFieldDeps.captureScreen
          ? await deps.inputFieldDeps.captureScreen().catch(() => undefined)
          : undefined;

      const enterRes = deps.inputFieldDeps.pressKeysFn
        ? await deps.inputFieldDeps.pressKeysFn('Enter')
        : await deps.sendEnter();
      if (!enterRes.ok) {
        timings.sendMs = Date.now() - tSendStart;
        return {
          ok: false,
          path: typedRes.fieldFocusedVia === 'vision_click' ? 'visual_verified_input' : 'uia_type',
          verdict: 'FAILED',
          sentConfirmed: false,
          reason: 'enter_failed',
          summary: `تمت الكتابة في ${opts.targetApp} لكن فشل الضغط على Enter.`,
        };
      }

      // Adaptive post-send check: poll UIA cleared quickly (200ms, then 300ms) instead of fixed 1200ms wait
      let cleared = false;
      if (deps.inputFieldDeps.readFocusedInputValue) {
        for (const delay of [200, 300]) {
          await deps.waitForStable(delay);
          const afterVal = await deps.inputFieldDeps.readFocusedInputValue().catch(() => null);
          if (afterVal !== null && afterVal.trim().length < Math.max(2, Math.floor(opts.question.trim().length * 0.2))) {
            cleared = true;
            break;
          }
          if (afterVal === null) break;
        }
      } else {
        await deps.waitForStable(300);
      }

      let visualChanged = false;
      if (!cleared && beforeSendImg && deps.inputFieldDeps.captureScreen) {
        const afterSendImg = await deps.inputFieldDeps.captureScreen().catch(() => undefined);
        if (afterSendImg && hasVisualScreenDiff(beforeSendImg, afterSendImg)) {
          visualChanged = true;
        }
      }
      timings.sendMs = Date.now() - tSendStart;

      const confirmed = typedRes.verdict === 'VERIFIED' && (cleared || visualChanged);
      return {
        ok: true,
        path: typedRes.fieldFocusedVia === 'vision_click' ? 'visual_verified_input' : 'uia_type',
        verdict: confirmed ? 'VERIFIED' : 'UNVERIFIED',
        sentConfirmed: confirmed,
        summary: confirmed
          ? `تم كتابة الرسالة وإرسالها في ${opts.targetApp} والتحقق من ذلك.`
          : `لم أتمكن من التأكد من إرسال الرسالة في ${opts.targetApp} (couldn't confirm message was sent).`,
      };
    }

    // Fallback when inputFieldDeps is not wired: never claim VERIFIED without readback evidence
    await deps.focusInputViaUia(uiaTitleHint ?? opts.targetApp);
    const typed = await deps.typeQuestion(opts.question);
    if (!typed.ok) {
      return {
        ok: false,
        path: 'type_fallback',
        verdict: 'FAILED',
        sentConfirmed: false,
        reason: 'type_failed',
        summary: `تعذر كتابة النص في ${opts.targetApp}.`,
      };
    }
    await deps.waitForStable(300);
    if (shouldSubmit) {
      await deps.sendEnter();
      return {
        ok: true,
        path: 'type_fallback',
        verdict: 'UNVERIFIED',
        sentConfirmed: false,
        summary: `تمت محاولة الكتابة والإرسال في ${opts.targetApp}، لكن لم أتمكن من التأكد (couldn't confirm).`,
      };
    }
    return {
      ok: true,
      path: 'type_fallback',
      verdict: 'UNVERIFIED',
      sentConfirmed: false,
      summary: `تمت محاولة الكتابة في ${opts.targetApp} بدون إرسال (غير مؤكد).`,
    };
  };

  // 1) Prefer installed desktop app if present for ChatGPT / Claude (Gemini is web-only on Windows)
  if ((dest === 'chatgpt' || dest === 'claude') && opts.preferWeb !== true) {
    const tFocusStart = Date.now();
    const desktopAppLabel = dest === 'chatgpt' ? 'ChatGPT' : 'Claude';
    let desk = await deps.focusDesktopApp(desktopAppLabel).catch(() => ({ ok: false, title: undefined }));
    if (!desk.ok && deps.launchDesktopApp) {
      desk = await deps.launchDesktopApp(desktopAppLabel).catch(() => ({ ok: false, title: undefined }));
      if (desk.ok) {
        await deps.waitForStable(600);
      }
    }
    if (desk.ok) {
      await deps.waitForStable(150);
      timings.focusMs = Date.now() - tFocusStart;
      const res = await typeAndVerifySent(AI_PROMPT_FIELD_HINTS[dest], desk.title ?? desktopAppLabel);
      if (!res.ok) {
        timings.totalMs = Date.now() - startedAt;
        return {
          ok: false,
          destination: dest,
          pathUsed: res.path,
          verdict: 'FAILED',
          reason: res.reason,
          timings,
          summary: res.summary,
        };
      }
      pathUsed = res.path;
      verdict = res.verdict;
      sendConfirmed = res.sentConfirmed;
      handled = true;
    }
  }

  // 2) Web path: NEVER trust `?q=`! Always open base URL, wait for input box, locate, type, verify typed, press Enter, verify sent.
  if (!handled && dest !== 'other' && opts.preferWeb !== false) {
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
        await deps.waitForStable(3200);
      }

      const res = await typeAndVerifySent(AI_PROMPT_FIELD_HINTS[dest], dest);
      if (!res.ok) {
        return {
          ok: false,
          destination: dest,
          pathUsed: res.path,
          verdict: 'FAILED',
          url: usedUrl,
          reason: res.reason,
          summary: res.summary,
        };
      }
      pathUsed = res.path;
      verdict = res.verdict;
      sendConfirmed = res.sentConfirmed;
      handled = true;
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
    const res = await typeAndVerifySent(
      dest !== 'other' ? AI_PROMPT_FIELD_HINTS[dest] : undefined,
      desk.title ?? opts.targetApp,
    );
    if (!res.ok) {
      return {
        ok: false,
        destination: dest,
        pathUsed: 'vlm_fallback',
        verdict: 'FAILED',
        reason: res.reason ?? 'handoff_vlm',
        summary: res.summary,
      };
    }
    pathUsed = res.path;
    verdict = res.verdict;
    sendConfirmed = res.sentConfirmed;
  }

  if (shouldSubmit && opts.readReply) {
    const displayLabel =
      dest === 'chatgpt' ? 'ChatGPT' : dest === 'claude' ? 'Claude' : dest === 'gemini' ? 'Gemini' : opts.targetApp;
    deps.onProgress?.(`جاري انتظار رد ${displayLabel}…`);
    const tWaitStart = Date.now();
    await waitForReplyComplete(deps.inputFieldDeps?.captureScreen, deps.waitForStable, opts.signal);
    timings.replyWaitMs = Date.now() - tWaitStart;

    deps.onProgress?.(`جاري قراءة رد ${displayLabel}…`);
    const tReadStart = Date.now();
    const desc = await deps.readReplyViaDescribe(displayLabel);
    timings.replyReadMs = Date.now() - tReadStart;
    timings.totalMs = Date.now() - startedAt;

    const cleanReply = (desc.summary || '').trim();
    return {
      ok: desc.ok,
      destination: dest,
      pathUsed,
      verdict: desc.ok && sendConfirmed ? 'VERIFIED' : 'UNVERIFIED',
      replyMethod: 'describe_screen',
      replyText: cleanReply,
      url: usedUrl,
      timings,
      summary: desc.ok && cleanReply
        ? `رد ${displayLabel}:\n${cleanReply}`
        : `لم أتمكن من التأكد من قراءة الرد في ${displayLabel} (couldn't confirm reply: ${cleanReply || 'empty'}).`,
    };
  }

  timings.totalMs = Date.now() - startedAt;
  return {
    ok: true,
    destination: dest,
    pathUsed,
    verdict,
    url: usedUrl,
    timings,
    summary: shouldSubmit
      ? verdict === 'VERIFIED'
        ? `تم إرسال الرسالة في ${opts.targetApp} والتحقق من إرسالها بنجاح.`
        : `لم أتمكن من التأكد من إرسال الرسالة في ${opts.targetApp} (couldn't confirm).`
      : verdict === 'VERIFIED'
        ? `تم كتابة النص في ${opts.targetApp} والتحقق منه بدون إرسال.`
        : `تمت محاولة الكتابة في ${opts.targetApp} بدون إرسال (غير مؤكد).`,
  };
}
