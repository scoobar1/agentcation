/**
 * Phase 1: Deterministic Command Understanding (< 20ms, zero LLM).
 *
 * Parses Arabic (Fusha & Egyptian), Arabizi/Franco, and English commands into
 * structured intents + slots. Questions, comparisons, and download/install
 * requests are routed to `chat` / `describe_screen` (never `open_app`).
 */
import { parseOpenIntent, resolveWebTarget, segmentAppPhrase, type ResolveContext } from './appResolver';
import { escapeRegex, normalizeText } from './appText';

export type CommandIntent =
  | 'open_app'
  | 'open_url'
  | 'focus_app'
  | 'open_project'
  | 'launch_emulator'
  | 'run_in_terminal'
  | 'type_text'
  | 'press_keys'
  | 'search_web'
  | 'describe_screen'
  | 'ask_in_app'
  | 'compound'
  | 'chat';

export interface CommandSlots {
  app?: string;
  extraApps?: string[];
  url?: string;
  project?: string;
  windowTitleRegex?: string;
  target?: 'screen' | 'active_window' | `app:${string}`;
  question?: string;
  script?: string;
  text?: string;
  keys?: string;
  query?: string;
  steps?: ParsedCommand[];
}

export interface ParsedCommand {
  intent: CommandIntent;
  rawText: string;
  normalizedText: string;
  slots: CommandSlots;
  confidence: number;
  needsLlm: boolean;
  tParseMs: number;
}

const QUESTION_RE =
  /^(?:ايه|ما|ماهو|ما هو|ليه|ازاي|كيف|متي|امتي|فين|مين|هل|كم|what|why|how|when|where|who|which|compare|difference|explain|اشرحلي|اشرح|قارن|الفرق)(?:$|\s)/i;

const DESCRIBE_NON_CMD_RE =
  /^(?:ازاي|كيف|ما\s+هو|ما\s+هي|ليه|لماذا|how\s+does|what\s+is|why\s+does|explain\s+how)(?:\s|$).*(?:screenshot|سكرين|الشاشة|الشاشه|describe)/i;

const DESCRIBE_SCREEN_RE =
  /(?:اوصف|وصفلي|وصف\s+الشاش|بص\s+علي\s+الشاش|شوف\s+الشاش|شوف\s+الاداء|اقرا\s+(?:اللي|اللى)\s+مكتوب|اقرا\s+الشاش|ايه\s+(?:اللي|اللى)\s+(?:ظاهر|موجود|علي\s+الشاش)|ايه\s+المشكله\s+(?:اللي|اللى)\s+ظاهر|look\s+at\s+(?:my\s+)?screen|what\s+do\s+you\s+see|describe\s+(?:the\s+)?screen|read\s+the\s+error|what\s*'?s\s+on\s+(?:my\s+|the\s+)?screen|read.*screen|check.*performance)/i;

function parseDescribeSlots(trimmed: string, norm: string): {
  target: 'screen' | 'active_window' | `app:${string}`;
  question?: string;
} {
  const appMatch =
    /(?:في\s+(?:تطبيق|برنامج|نافذه)\s+|in\s+(?:app|window)\s+)([^\s,،.?!]+(?:\s+[^\s,،.?!]+)?)/i.exec(
      norm,
    );
  if (appMatch) {
    return { target: `app:${appMatch[1].trim()}`, question: trimmed };
  }
  if (/(?:هذه\s+النافذه|النافذه\s+دي|this\s+window|active\s+window)/i.test(norm)) {
    return { target: 'active_window', question: trimmed };
  }
  return { target: 'screen', question: trimmed };
}

const EMULATOR_RE =
  /(?:الاليميتور|الايموليتور|الايميليتور|الاموليتور|اموليتور|ايموليتور|emulator|avd)/i;

const FOCUS_RE =
  /^(?:رجع|ركز|فوكس|focus|bring to front|switch to)\s+(.+?)(?:\s+(?:على الوش|للمقدمه|قدام))?$/i;

const PROJECT_OPEN_RE =
  /(?:افتح|شغل|open)\s+(?:(?:كيرسر|كرسر|cursor|كود|vscode|vs code)\s+(?:على|علي|on|with)\s+)?(?:مشروع|بروجكت|project|folder|مجلد)\s+(.+?)$/i;

const RUN_SCRIPT_RE =
  /^(?:شغل|رن|نفذ|run|start)\s+(?:سكريبت|سكربت|script|امر|أمر)?\s*((?:git|npm|pnpm|yarn|npx|node|python|py|flutter|dotnet|cargo|go|docker|adb)\s+[^\r\n;|&]+)$/i;

const TYPE_TEXT_RE =
  /^(?:اكتب|اتكتب|type|write)\s+(.+)$/i;

const PRESS_KEYS_RE =
  /^(?:اضغط|دوس|press|hotkey)\s+(.+)$/i;

const SEARCH_WEB_RE =
  /^(?:ابحث عن|دور على|سيرش على|search(?:\s+for)?|google)\s+(.+)$/i;

const URL_RE = /\bhttps:\/\/[^\s<>"']+/i;
const DOMAIN_RE = /\b([a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:com|ai|io|org|net|dev|app|edu|gov)(?:\/[^\s<>"']*)?)\b/i;

const COMPOUND_SPLIT_RE =
  /(?:\r?\n+|\s*[,،]\s*|\.\s+|\s+-\s+|\s+(?:بعد ما تخلص|وبعد كده|بعد كده|بعدها|وبعدين|بعدين|ثم|and then|after that|then|after)\s+|\s+و(?=\s*(?:افتح|افتحلي|افتحي|شغل|شغلي|شغللي|شوف|دور|ادخل|خش|وريني|هات|هاتلي|طلع|طلعلي|بص|open|run|check|launch|start|show|focus)(?:\s|$)))/i;

const CLAUSE_HAS_VERB_RE =
  /^(?:و\s*)?(?:افتح|افتحلي|افتحي|شغل|شغلي|شغللي|شوف|دور|ادخل|خش|وريني|هات|هاتلي|طلع|طلعلي|اكتب|اضغط|دوس|ابحث|بص|open|run|check|launch|start|show|focus|type|press|search|describe)(?:\s|$)/i;

function makeResult(
  intent: CommandIntent,
  rawText: string,
  normalized: string,
  slots: CommandSlots,
  confidence: number,
  needsLlm: boolean,
  t0: number,
): ParsedCommand {
  return {
    intent,
    rawText,
    normalizedText: normalized,
    slots,
    confidence,
    needsLlm,
    tParseMs: Math.max(0, Date.now() - t0),
  };
}

function parseSingleClause(raw: string, t0: number): ParsedCommand {
  const trimmed = raw.trim();
  const norm = normalizeText(trimmed);

  if (!trimmed) {
    return makeResult('chat', trimmed, norm, {}, 0, false, t0);
  }

  // 1. Describe screen / performance check (exclude meta-questions about how screenshots work)
  if (!DESCRIBE_NON_CMD_RE.test(norm) && DESCRIBE_SCREEN_RE.test(norm)) {
    const dSlots = parseDescribeSlots(trimmed, norm);
    return makeResult('describe_screen', trimmed, norm, dSlots, 0.95, false, t0);
  }

  // 1b. Launch Android emulator
  if (EMULATOR_RE.test(norm) && /^(?:افتح|شغل|launch|start|open|run)(?:\s|$)/i.test(norm)) {
    return makeResult('launch_emulator', trimmed, norm, { query: trimmed }, 0.93, false, t0);
  }

  // 2. Questions & comparisons -> chat (never open_app)
  if (QUESTION_RE.test(norm) || /[؟?]\s*$/.test(trimmed)) {
    // Exception: polite open requests starting with "ممكن تفتح..." or "can you open..."
    const politeOpen = parseOpenIntent(trimmed);
    if (!politeOpen) {
      return makeResult('chat', trimmed, norm, { query: trimmed }, 0.9, false, t0);
    }
  }

  const askMatch =
    /^(?:افتح|شغل|open)\s+(.+?)\s+(?:واساله|واسأله|وقوله|وقله|وقلو|واكتبله|واكتب\s+له|واكتبلو|واكتب\s+فيه|واكتب|وابعتله|وابعت\s+له|وارسله|واطلب\s+منه|and\s+ask(?:\s+it)?|and\s+tell(?:\s+it)?|and\s+type|and\s+write|and\s+send|and\s+message)\s+(.+)$/i.exec(
      norm,
    );
  if (askMatch) {
    const targetApp = askMatch[1].trim();
    const rawQ = trimmed
      .replace(
        /^.+?(?:واساله|واسأله|وقوله|وقله|وقلو|واكتبله|واكتب\s+له|واكتبلو|واكتب\s+فيه|واكتب|وابعتله|وابعت\s+له|وارسله|واطلب\s+منه|and\s+ask(?:\s+it)?|and\s+tell(?:\s+it)?|and\s+type|and\s+write|and\s+send|and\s+message)\s+/i,
        '',
      )
      .trim();
    const readReply = /(?:وقولي\s+قال\s+ايه|وقولي\s+رد\s+ايه|and\s+tell\s+me\s+what\s+it\s+said)/i.test(norm);
    return makeResult(
      'ask_in_app',
      trimmed,
      norm,
      { app: targetApp, question: rawQ, ...(readReply ? { target: 'active_window' as const } : {}) },
      0.93,
      false,
      t0,
    );
  }

  // 3. Explicit project open: "افتح كيرسر على مشروع football app"
  const projMatch = PROJECT_OPEN_RE.exec(norm);
  if (projMatch) {
    const project = projMatch[1].trim();
    const editor = /كود|vscode|vs code/i.test(norm) ? 'Visual Studio Code' : 'Cursor';
    return makeResult('open_project', trimmed, norm, { app: editor, project }, 0.92, false, t0);
  }

  // 4. Explicit safe script run
  const scriptMatch = RUN_SCRIPT_RE.exec(trimmed);
  if (scriptMatch) {
    return makeResult('run_in_terminal', trimmed, norm, { script: scriptMatch[1].trim() }, 0.9, false, t0);
  }

  // 5. Explicit URL
  const httpsMatch = URL_RE.exec(trimmed);
  if (httpsMatch) {
    return makeResult('open_url', trimmed, norm, { url: httpsMatch[0] }, 0.95, false, t0);
  }

  // 6. Focus existing window ("هات كيرسر على الوش" or "افتح نافذة football app")
  const winTargetMatch = /^(?:افتح|هات|هاتلي|وريني|طلع|طلعلي|ركز\s+على|focus|show|bring\s+up)\s+(?:نافذه|نافذة|شباك|window)\s+(.+)$/i.exec(norm);
  if (winTargetMatch) {
    const targetTitle = winTargetMatch[1].trim();
    return makeResult(
      'focus_app',
      trimmed,
      norm,
      { app: targetTitle, windowTitleRegex: escapeRegex(targetTitle) },
      0.92,
      false,
      t0,
    );
  }
  const focusMatch = FOCUS_RE.exec(norm);
  if (focusMatch && !/^(?:هات|هاتلي)\b/.test(norm)) {
    return makeResult('focus_app', trimmed, norm, { app: focusMatch[1].trim() }, 0.9, false, t0);
  }

  // 7. Type / Press keys / Search web
  const typeMatch = TYPE_TEXT_RE.exec(trimmed);
  if (typeMatch) {
    return makeResult('type_text', trimmed, norm, { text: typeMatch[1].trim() }, 0.9, false, t0);
  }
  const keyMatch = PRESS_KEYS_RE.exec(trimmed);
  if (
    keyMatch &&
    !/^(?:على|علي|on|the)\s+/i.test(keyMatch[1].trim()) &&
    /^(?:ctrl|alt|shift|win|enter|انتر|tab|esc|escape|space|backspace|delete|home|end|up|down|left|right|f\d{1,2})\b/i.test(
      keyMatch[1].trim(),
    )
  ) {
    return makeResult('press_keys', trimmed, norm, { keys: keyMatch[1].trim() }, 0.88, false, t0);
  }
  const searchMatch = SEARCH_WEB_RE.exec(trimmed);
  if (searchMatch) {
    return makeResult('search_web', trimmed, norm, { query: searchMatch[1].trim() }, 0.88, false, t0);
  }

  // 8. Open intent (app, site, or compound)
  const openIntent = parseOpenIntent(trimmed);
  if (openIntent) {
    const domainInPhrase = DOMAIN_RE.exec(openIntent.appPhrase);
    if (domainInPhrase) {
      const url = `https://${domainInPhrase[1]}`;
      if (!openIntent.rest) {
        return makeResult('open_url', trimmed, norm, { url }, 0.95, false, t0);
      }
    }

    // Check if openIntent.rest is present (compound)
    if (openIntent.rest) {
      const firstStep = makeResult(
        'open_app',
        openIntent.appPhrase,
        normalizeText(openIntent.appPhrase),
        { app: openIntent.appPhrase, extraApps: openIntent.extraApps },
        0.92,
        false,
        t0,
      );
      const restStep = parseSingleClause(openIntent.rest, t0);
      return makeResult(
        'compound',
        trimmed,
        norm,
        { steps: [firstStep, restStep] },
        0.9,
        restStep.needsLlm,
        t0,
      );
    }

    // Check if appPhrase directly resolves to a web service when no app is implied
    const web = resolveWebTarget(openIntent.appPhrase);
    if (web && /^(?:ادخل على|خش على)/.test(openIntent.verb)) {
      return makeResult('open_url', trimmed, norm, { url: web.url, app: openIntent.appPhrase }, 0.92, false, t0);
    }

    return makeResult(
      'open_app',
      trimmed,
      norm,
      {
        app: openIntent.appPhrase,
        ...(openIntent.extraApps ? { extraApps: openIntent.extraApps } : {}),
      },
      0.92,
      false,
      t0,
    );
  }

  // 9. Unrecognized -> needs LLM (Brain)
  return makeResult('chat', trimmed, norm, { query: trimmed }, 0.3, true, t0);
}

/**
 * Parse any user command deterministically in < 20ms.
 * Splits multi-step clauses and multi-app lists before falling back to Brain LLM.
 */
export function parseCommand(text: string, resolverCtx?: ResolveContext): ParsedCommand {
  const t0 = Date.now();
  const trimmed = (text || '').trim();
  const norm = normalizeText(trimmed);

  if (!trimmed) {
    return makeResult('chat', trimmed, norm, {}, 0, false, t0);
  }

  // Questions / comparisons must not be split into open_app clauses (except describe_screen triggers)
  if (
    QUESTION_RE.test(norm) &&
    !parseOpenIntent(trimmed) &&
    (DESCRIBE_NON_CMD_RE.test(norm) || !DESCRIBE_SCREEN_RE.test(norm))
  ) {
    return makeResult('chat', trimmed, norm, { query: trimmed }, 0.9, false, t0);
  }

  // Split compound sentences on explicit separators
  const rawParts = trimmed.split(COMPOUND_SPLIT_RE).map((p) => p.trim()).filter(Boolean);
  const mergedParts: string[] = [];
  for (const part of rawParts) {
    const cleanPart = part.replace(/^و(?=\S)/, (m, _off, s) =>
      CLAUSE_HAS_VERB_RE.test(normalizeText(s.slice(1))) ? '' : m,
    ).trim();
    if (mergedParts.length === 0) {
      mergedParts.push(cleanPart);
    } else if (CLAUSE_HAS_VERB_RE.test(normalizeText(cleanPart))) {
      mergedParts.push(cleanPart);
    } else {
      // Check if previous part is an open command and this part starts with conjunction "و" (e.g. "و شات جي بي تي")
      const prevNorm = normalizeText(mergedParts[mergedParts.length - 1]);
      const curNorm = normalizeText(cleanPart);
      if (/^(?:افتح|شغل|open|launch|start)\b/.test(prevNorm) && /^(?:و\s+|and\s+)/i.test(curNorm)) {
        mergedParts.push(cleanPart.replace(/^(?:و|and)\s+/i, '').trim());
      } else {
        mergedParts[mergedParts.length - 1] = `${mergedParts[mergedParts.length - 1]} ${cleanPart}`.trim();
      }
    }
  }

  const expandOpenApps = (cmd: ParsedCommand): ParsedCommand[] => {
    if (cmd.intent !== 'open_app' || !cmd.slots.app) return [cmd];
    const allPhrases = [cmd.slots.app, ...(cmd.slots.extraApps ?? [])];
    const segs: string[] = [];
    for (const p of allPhrases) {
      segs.push(...segmentAppPhrase(p, resolverCtx));
    }
    if (segs.length <= 1) return [cmd];
    return segs.map((s) =>
      makeResult('open_app', s, normalizeText(s), { app: s }, 0.92, false, t0),
    );
  };

  if (mergedParts.length > 1) {
    const steps: ParsedCommand[] = [];
    let lastWasOpen = false;
    for (const part of mergedParts) {
      let parsed = parseSingleClause(part, t0);
      if (parsed.intent === 'chat' && parsed.needsLlm && lastWasOpen) {
        // Bare app name after an open verb inherits open_app (never chat / vlm_step)
        const cleanBare = part.replace(/^(?:و|and)\s+/i, '').trim();
        if (cleanBare) {
          parsed = makeResult('open_app', cleanBare, normalizeText(cleanBare), { app: cleanBare }, 0.9, false, t0);
        }
      }
      if (parsed.intent === 'open_app' || parsed.intent === 'open_url') {
        lastWasOpen = true;
      } else if (parsed.intent !== 'compound') {
        lastWasOpen = false;
      }
      if (parsed.intent === 'compound' && parsed.slots.steps) {
        for (const st of parsed.slots.steps) steps.push(...expandOpenApps(st));
      } else {
        steps.push(...expandOpenApps(parsed));
      }
    }
    const needsLlm = steps.some((s) => s.needsLlm);
    return makeResult('compound', trimmed, norm, { steps }, 0.88, needsLlm, t0);
  }

  const single = parseSingleClause(trimmed, t0);
  if (single.intent === 'compound' && single.slots.steps) {
    const fixedSteps: ParsedCommand[] = [];
    let prevOpen = false;
    for (const st of single.slots.steps) {
      let cur = st;
      if (cur.intent === 'chat' && cur.needsLlm && prevOpen && cur.rawText.trim()) {
        cur = makeResult('open_app', cur.rawText, cur.normalizedText, { app: cur.rawText }, 0.9, false, t0);
      }
      if (cur.intent === 'open_app' || cur.intent === 'open_url') prevOpen = true;
      fixedSteps.push(...expandOpenApps(cur));
    }
    return makeResult('compound', trimmed, norm, { steps: fixedSteps }, 0.9, fixedSteps.some((s) => s.needsLlm), t0);
  }
  const expanded = expandOpenApps(single);
  if (expanded.length > 1) {
    return makeResult('compound', trimmed, norm, { steps: expanded }, 0.9, false, t0);
  }
  return single;
}
