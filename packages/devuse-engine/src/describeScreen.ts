import { updateConversationContext } from './conversationContext';
import { assertVisibleAndActive } from './visibilityGate';
import { focusWindowByTitleRegex } from './winInput';

export type DescribeTarget = 'screen' | 'active_window' | `app:${string}`;

export interface CaptureSource {
  id: string;
  name: string;
  displayId?: string;
  kind: 'window' | 'screen';
  bounds?: { x: number; y: number; width: number; height: number };
}

export interface DescribeScreenOptions {
  target: DescribeTarget;
  question?: string;
  language?: 'ar' | 'en';
  describeModelName?: string;
  baseURL?: string;
  apiKey?: string;
  confirmed?: boolean;
  extraDenylist?: string[];
  cropRegion?: { x: number; y: number; width: number; height: number };
  timeoutMs?: number;
  onToken?: (chunk: string) => void;
}

export interface DescribeScreenResult {
  ok: boolean;
  summary: string;
  model: string;
  latencyMs: number;
  thumbnailDataUrl?: string;
  reason?: 'privacy_confirmation_required' | 'app_not_running' | 'capture_failed' | 'vlm_error';
  deniedMatch?: string;
}

export interface DescribeScreenDeps {
  listSources(): Promise<CaptureSource[]>;
  captureSource(
    sourceId: string,
    profile: { maxLongEdge: number; format: 'jpeg' | 'png'; quality: number; crop?: DescribeScreenOptions['cropRegion'] },
  ): Promise<{ buffer: Buffer; mime: 'image/jpeg' | 'image/png' }>;
  hideIslandDuringCapture<T>(fn: () => Promise<T>): Promise<T>;
  setIslandStatus(text: string): void;
  focusAppWindow(appName: string): Promise<{ ok: boolean; title?: string; processName?: string }>;
  callDescribeVlm(args: {
    baseURL: string;
    apiKey: string;
    model: string;
    systemPrompt: string;
    userPrompt: string;
    imageBase64: string;
    mime: string;
    timeoutMs: number;
    onToken?: (chunk: string) => void;
  }): Promise<string>;
}

export const DEFAULT_DESCRIBE_MODEL = 'qwen/qwen2.5-vl-72b-instruct';

export const DEFAULT_PRIVACY_DENYLIST = [
  '1password',
  'bitwarden',
  'keepass',
  'lastpass',
  'dashlane',
  'keychain',
  'credential',
  'authenticator',
  'metamask',
  'wallet',
  'bank',
  'banking',
  'paypal',
  'checkout',
  'payment',
  'billing',
  '.env',
  'incognito',
  'inprivate',
  'private browsing',
  'تصفح متخفي',
];

const USER_EXPLICIT_SEND_RE =
  /(?:\b(?:send|submit|ask|post|reply|press\s+enter)\b|ابعت|ابعث|ارسل|أرسل|ارسله|اسال|اسأل|اساله|اسأله|رد\s+عليه|اضغط\s+انتر|ابعتله)/i;
const USER_EXPLICIT_PUBLISH_RE =
  /(?:\b(?:publish|post|send|submit|execute)\b|انشر|نشر|ابعت|ابعث|ارسل|أرسل|نفذ|نفّذ)/i;

const SENSITIVE_DELETE_RE =
  /(?:\b(?:delete|remove|erase|trash|drop|destroy|format|wipe|uninstall)\b|حذف|احذف|امسح|مسح|ازالة|إزالة)/i;
const SENSITIVE_PUBLISH_RE =
  /(?:\b(?:publish|deploy|release|push\s+to\s+prod|ship)\b|نشر|انشر|ارفع\s+على\s+الانتاج)/i;
const SENSITIVE_PAYMENT_RE =
  /(?:\b(?:pay|pay\s+now|checkout|purchase|buy\s+now|place\s+order|confirm\s+payment|subscribe|transfer\s+money)\b|دفع|ادفع|اتمام\s+الدفع|إتمام\s+الدفع|شراء|اشترى|اشتري|تحويل\s+فلوس)/i;
const SENSITIVE_SEND_TARGET_RE =
  /(?:\b(?:send|submit|post|tweet|email|mail)\b|ارسال|إرسال|ابعت|نشر)/i;

export function isNonIdempotentSubmitTarget(targetText: string): boolean {
  const t = (targetText || '').trim();
  if (!t) return false;
  return SENSITIVE_SEND_TARGET_RE.test(t) || SENSITIVE_PUBLISH_RE.test(t);
}

export interface ActionConfirmationDecision {
  requiresConfirmation: boolean;
  category?: 'delete' | 'publish' | 'payment' | 'model_decided_send' | 'model_authored_text';
  reason?: string;
}

/**
 * Confirmation policy:
 * - Delete and payment actions ALWAYS require confirmation.
 * - Model-authored text (text not dictated verbatim by the user): show it and wait for user yes.
 * - User explicitly says "انشر / ابعت / نفذ" + their exact dictated text: fill & press, NO extra prompt.
 * - Publish/send without user's explicit verbatim text: confirm first.
 */
export function classifySensitiveActionConfirmation(params: {
  tool: string;
  userPrompt: string;
  targetText?: string;
  submit?: boolean;
  typedText?: string;
  textAuthoredByModel?: boolean;
}): ActionConfirmationDecision {
  const target = (params.targetText || '').trim();
  const prompt = (params.userPrompt || '').trim();
  const typed = (params.typedText || '').trim();
  const userDictatedTypedText =
    typed.length > 0 && prompt.toLowerCase().includes(typed.toLowerCase());

  if (params.textAuthoredByModel === true) {
    return {
      requiresConfirmation: true,
      category: 'model_authored_text',
      reason: typed
        ? `ده النص اللي كتبته:\n"${typed}"\nتحب أنشره / أبعته؟`
        : 'النص مكتوب بواسطة الموديل — تحب توافق على الإرسال/النشر؟',
    };
  }

  if (params.tool === 'click_on_screen') {
    if (SENSITIVE_PAYMENT_RE.test(target)) {
      return {
        requiresConfirmation: true,
        category: 'payment',
        reason: `تأكيد إجراء دفع/شراء: "${target}"`,
      };
    }
    if (SENSITIVE_DELETE_RE.test(target)) {
      return {
        requiresConfirmation: true,
        category: 'delete',
        reason: `تأكيد إجراء حذف: "${target}"`,
      };
    }
    if (SENSITIVE_PUBLISH_RE.test(target)) {
      // If user explicitly dictated "انشر / ابعت / نفذ" + their exact text, no extra prompt
      if (USER_EXPLICIT_PUBLISH_RE.test(prompt) && userDictatedTypedText) {
        return { requiresConfirmation: false };
      }
      return {
        requiresConfirmation: true,
        category: 'publish',
        reason: `تأكيد إجراء نشر/إطلاق: "${target}"`,
      };
    }
    if (SENSITIVE_SEND_TARGET_RE.test(target) && !USER_EXPLICIT_SEND_RE.test(prompt)) {
      return {
        requiresConfirmation: true,
        category: 'model_decided_send',
        reason: `الموديل اقترح الضغط على "${target}" (إرسال لم تطلبه صراحة) — هل توافق؟`,
      };
    }
    return { requiresConfirmation: false };
  }

  if ((params.tool === 'ask_in_app' || params.tool === 'type_text') && params.submit === true) {
    if (!USER_EXPLICIT_SEND_RE.test(prompt)) {
      return {
        requiresConfirmation: true,
        category: 'model_decided_send',
        reason: 'الموديل اقترح إرسال الرسالة تلقائياً بدون طلب إرسال صريح منك — هل توافق؟',
      };
    }
  }

  return { requiresConfirmation: false };
}

/** Ensure describe_screen never uses a UI-TARS control model. */
export function selectDescribeModel(configured?: string): string {
  const m = (configured || '').trim();
  if (!m || /ui-?tars/i.test(m)) {
    return DEFAULT_DESCRIBE_MODEL;
  }
  return m;
}

export function isPrivacyDenied(
  windowTitle: string,
  processName: string,
  extraDenylist: string[] = [],
): string | null {
  const hay = `${windowTitle} ${processName}`.toLowerCase();
  const list = [...DEFAULT_PRIVACY_DENYLIST, ...extraDenylist.map((s) => s.toLowerCase())];
  for (const term of list) {
    if (term && hay.includes(term)) return term;
  }
  return null;
}

/** Prefer specific window source matching target; otherwise screen source. */
export function selectCaptureSource(
  sources: CaptureSource[],
  target: DescribeTarget,
  windowTitleHint?: string,
): CaptureSource | null {
  if (sources.length === 0) return null;
  if (target.startsWith('app:') || target === 'active_window') {
    const needle = (windowTitleHint || (target.startsWith('app:') ? target.slice(4) : '')).toLowerCase();
    if (needle) {
      const win = sources.find((s) => s.kind === 'window' && s.name.toLowerCase().includes(needle));
      if (win) return win;
    }
  }
  return sources.find((s) => s.kind === 'screen') ?? sources[0];
}

export function buildDescribePrompt(language: 'ar' | 'en', question?: string): {
  systemPrompt: string;
  userPrompt: string;
} {
  const systemPrompt =
    language === 'ar'
      ? [
          'أجب باللغة العربية بوضوح.',
          'ابدأ بملخص قصير (جملة أو اثنتين) ثم التفاصيل.',
          'انقل أي رسالة خطأ ظاهرة حرفيًا بين علامتي تنصيص.',
          'إذا كان النص غير مقروء أو غير واضح قل ذلك صراحة ولا تخمّن.',
          'ممنوع اختلاق أرقام أو أسماء غير مرئية في الصورة.',
        ].join(' ')
      : [
          'Answer clearly in English.',
          'Start with a short summary, then details.',
          'Quote any visible error text verbatim.',
          'If text is unreadable, state that explicitly instead of guessing.',
          'Never invent numbers or names.',
        ].join(' ');
  const userPrompt = question?.trim() || (language === 'ar' ? 'اوصف ما يظهر على الشاشة بدقة.' : 'Describe what is on the screen.');
  return { systemPrompt, userPrompt };
}

async function defaultCallDescribeVlm(args: {
  baseURL: string;
  apiKey: string;
  model: string;
  systemPrompt: string;
  userPrompt: string;
  imageBase64: string;
  mime: string;
  timeoutMs: number;
}): Promise<string> {
  const url = `${args.baseURL.replace(/\/+$/, '')}/chat/completions`;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), args.timeoutMs);
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${args.apiKey}`,
      },
      signal: ctrl.signal,
      body: JSON.stringify({
        model: args.model,
        max_tokens: 800,
        temperature: 0.1,
        messages: [
          { role: 'system', content: args.systemPrompt },
          {
            role: 'user',
            content: [
              { type: 'text', text: args.userPrompt },
              { type: 'image_url', image_url: { url: `data:${args.mime};base64,${args.imageBase64}` } },
            ],
          },
        ],
      }),
    });
    if (!res.ok) throw new Error(`Describe VLM HTTP ${res.status}`);
    const data = (await res.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
    };
    return data.choices?.[0]?.message?.content?.trim() || '';
  } finally {
    clearTimeout(timer);
  }
}

export const realDescribeDeps: DescribeScreenDeps = {
  listSources: async () => {
    const { desktopCapturer } = await import('electron');
    const srcs = await desktopCapturer.getSources({
      types: ['window', 'screen'],
      thumbnailSize: { width: 1920, height: 1080 },
    });
    return srcs.map((s) => ({
      id: s.id,
      name: s.name,
      displayId: s.display_id,
      kind: s.id.startsWith('window:') ? 'window' : 'screen',
    }));
  },
  captureSource: async (sourceId, profile) => {
    const { desktopCapturer } = await import('electron');
    const srcs = await desktopCapturer.getSources({
      types: ['window', 'screen'],
      thumbnailSize: { width: profile.maxLongEdge, height: profile.maxLongEdge },
    });
    const hit = srcs.find((s) => s.id === sourceId) ?? srcs[0];
    if (!hit) throw new Error('No capture source found');
    const buf = profile.format === 'png' ? hit.thumbnail.toPNG() : hit.thumbnail.toJPEG(profile.quality);
    return { buffer: buf, mime: profile.format === 'png' ? 'image/png' : 'image/jpeg' };
  },
  hideIslandDuringCapture: async (fn) => fn(),
  setIslandStatus: () => undefined,
  focusAppWindow: async (appName) => {
    const r = await focusWindowByTitleRegex(appName);
    return { ok: r.ok, title: r.title };
  },
  callDescribeVlm: defaultCallDescribeVlm,
};

/**
 * Capture screen/window in memory, enforce privacy denylist, and describe via a general VLM.
 */
export async function describeScreen(
  opts: DescribeScreenOptions,
  deps: DescribeScreenDeps = realDescribeDeps,
): Promise<DescribeScreenResult> {
  const t0 = Date.now();
  await assertVisibleAndActive('بص على الشاشة');

  const model = selectDescribeModel(opts.describeModelName);
  let windowTitleHint = '';
  let procHint = '';

  if (opts.target.startsWith('app:')) {
    const appName = opts.target.slice(4);
    const focused = await deps.focusAppWindow(appName);
    if (!focused.ok) {
      return {
        ok: false,
        summary: `التطبيق "${appName}" مش مفتوح حاليًا عشان أوصفه.`,
        model,
        latencyMs: Date.now() - t0,
        reason: 'app_not_running',
      };
    }
    windowTitleHint = focused.title ?? appName;
    procHint = focused.processName ?? '';
  }

  const denied = isPrivacyDenied(windowTitleHint, procHint, opts.extraDenylist);
  if (denied && !opts.confirmed) {
    return {
      ok: false,
      summary: `النافذة تحتوي على محتوى حساس (${denied}). هل تأكد إرسال اللقطة؟`,
      model,
      latencyMs: Date.now() - t0,
      reason: 'privacy_confirmation_required',
      deniedMatch: denied,
    };
  }

  const sources = await deps.listSources();
  const chosen = selectCaptureSource(sources, opts.target, windowTitleHint);
  if (!chosen) {
    return {
      ok: false,
      summary: 'تعذر العثور على مصدر لالتقاط الشاشة.',
      model,
      latencyMs: Date.now() - t0,
      reason: 'capture_failed',
    };
  }

  const deniedSrc = isPrivacyDenied(chosen.name, procHint, opts.extraDenylist);
  if (deniedSrc && !opts.confirmed) {
    return {
      ok: false,
      summary: `مصدر الشاشة يحتوي على محتوى حساس (${deniedSrc}). هل تأكد إرسال اللقطة؟`,
      model,
      latencyMs: Date.now() - t0,
      reason: 'privacy_confirmation_required',
      deniedMatch: deniedSrc,
    };
  }

  deps.setIslandStatus('Looking at the screen');
  const captured = await deps.hideIslandDuringCapture(() =>
    deps.captureSource(chosen.id, {
      maxLongEdge: 1920,
      format: opts.target === 'screen' ? 'jpeg' : 'png',
      quality: 85,
      crop: opts.cropRegion,
    }),
  );

  const imageBase64 = captured.buffer.toString('base64');
  const thumbnailDataUrl = `data:${captured.mime};base64,${imageBase64}`;
  const lang = opts.language ?? 'ar';
  const { systemPrompt, userPrompt } = buildDescribePrompt(lang, opts.question);

  if (!opts.baseURL || !opts.apiKey) {
    return {
      ok: false,
      summary: 'إعدادات موديل الوصف (baseURL / apiKey) غير مكتملة.',
      model,
      latencyMs: Date.now() - t0,
      thumbnailDataUrl,
      reason: 'vlm_error',
    };
  }

  let lastErr: unknown;
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    try {
      const answer = await deps.callDescribeVlm({
        baseURL: opts.baseURL,
        apiKey: opts.apiKey,
        model,
        systemPrompt,
        userPrompt,
        imageBase64,
        mime: captured.mime,
        timeoutMs: opts.timeoutMs ?? 30_000,
        onToken: opts.onToken,
      });
      updateConversationContext({
        lastDescription: {
          target: opts.target,
          summary: answer,
          model,
          timestamp: Date.now(),
        },
      });
      return {
        ok: true,
        summary: answer,
        model,
        latencyMs: Date.now() - t0,
        thumbnailDataUrl,
      };
    } catch (err) {
      lastErr = err;
    }
  }

  return {
    ok: false,
    summary: lastErr instanceof Error ? lastErr.message : String(lastErr),
    model,
    latencyMs: Date.now() - t0,
    thumbnailDataUrl,
    reason: 'vlm_error',
  };
}
