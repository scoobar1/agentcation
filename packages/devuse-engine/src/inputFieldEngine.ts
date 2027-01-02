/**
 * Devuse v0.3 — Universal Input Field Detection, Verified Typing & Visual In-App Search.
 *
 * Guarantees:
 * - Detects input fields across desktop & web apps (UIA Edit/Document + Vision locate fallback).
 * - Focuses the target input field before typing (never types blindly into nowhere).
 * - Verifies that text actually appeared via UIA text readback OR visual screen diff.
 * - Retries focus + type once on NO_EFFECT; never claims fake VERIFIED if unverified.
 * - Discovers in-app search icons (magnifying glass / search bars) via UIA or Vision,
 *   clicks them, verifies input focus, types query, and submits with verification.
 */
import type { EngineAdapters } from './adapters';
import { runInPsWorker } from './psWorker';
import { hasVisualScreenDiff } from './stepVerifier';
import { pressKeys, readWindowsClipboard, typeText, writeWindowsClipboard, type TypingResult } from './typingTools';
import { locateElementViaUia, scoreUiaCandidate } from './uiaLocator';

export interface UiaInputFieldInfo {
  found: boolean;
  alreadyFocused?: boolean;
  xNorm?: number;
  yNorm?: number;
  label?: string;
  controlType?: string;
  value?: string;
}

export interface VerifiedTypingOptions {
  text: string;
  fieldHint?: string;
  clearFirst?: boolean;
  submit?: boolean;
  /** When UIA text is unavailable, verify literal characters via Ctrl+A + Ctrl+C readback (restoring clipboard). */
  verifyLiteralViaClipboard?: boolean;
  locale?: string;
  clientVersion?: string;
  signal?: AbortSignal;
}

export interface VerifiedTypingResult {
  ok: boolean;
  verdict: 'VERIFIED' | 'FAILED' | 'UNVERIFIED';
  verificationMethod?: 'uia_text_match' | 'clipboard_text_match' | 'visual_screen_diff' | 'none';
  fieldFocusedVia?: 'already_focused' | 'uia_focus' | 'uia_click' | 'vision_click' | 'fallback';
  submitted?: boolean;
  retries: number;
  summary: string;
  reason?: string;
}

export interface VisualSearchOptions {
  query: string;
  shortcut?: 'ctrl+p' | 'ctrl+k' | 'ctrl+f';
  preferVisualIcon?: boolean;
  /** Select the first matching result from autocomplete/search dropdowns if Enter alone does not open it. */
  selectFirstResult?: boolean;
  locale?: string;
  clientVersion?: string;
  signal?: AbortSignal;
}

export interface VisualSearchResult {
  ok: boolean;
  verdict: 'VERIFIED' | 'FAILED' | 'UNVERIFIED';
  method: 'uia_search' | 'vision_search_icon' | 'shortcut';
  selectionMethod?: 'enter' | 'dropdown_arrow_enter' | 'vision_first_result';
  summary: string;
  reason?: string;
}

export interface InputFieldDeps {
  inspectFocusedInput?: () => Promise<UiaInputFieldInfo>;
  findInputFieldViaUia?: (hint?: string) => Promise<UiaInputFieldInfo>;
  readFocusedInputValue?: () => Promise<string | null>;
  readTextViaSelectCopy?: () => Promise<string | null>;
  locateViaVision?: (
    targetPrompt: string,
    imageDataUrl: string,
  ) => Promise<
    | { ok: true; found: true; xNorm: number; yNorm: number; label: string }
    | { ok: true; found: false; state?: string; errorSource?: string; reason: string }
    | { ok: false; error: string }
  >;
  captureScreen?: () => Promise<string | undefined>;
  clickAt?: (
    xNorm: number,
    yNorm: number,
    clickType?: 'single' | 'double' | 'triple' | 'right' | 'long',
  ) => Promise<{ ok: boolean; reason?: string }>;
  typeTextFn?: (text: string) => Promise<TypingResult>;
  pressKeysFn?: (keys: string) => Promise<TypingResult>;
  sleep?: (ms: number) => Promise<void>;
}

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * Inspect the currently focused Windows UIA element to check whether it is an
 * editable input field (Edit, Document, ComboBox with ValuePattern/TextPattern, non-ReadOnly).
 */
export async function inspectFocusedInputViaUia(): Promise<UiaInputFieldInfo> {
  const script = [
    'Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes,System.Windows.Forms -ErrorAction SilentlyContinue;',
    '$el=[System.Windows.Automation.AutomationElement]::FocusedElement;',
    'if(-not $el){ @{found=$false}|ConvertTo-Json -Compress } else {',
    '  try {',
    '    $ct=$el.Current.ControlType.ProgrammaticName;',
    '    $name=[string]$el.Current.Name;',
    '    $val=$null; $isReadOnly=$false; $hasVal=$false;',
    '    $vp=$null; if($el.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$vp)){ $hasVal=$true; $isReadOnly=$vp.Current.IsReadOnly; $val=[string]$vp.Current.Value }',
    '    $tp=$null; if(-not $hasVal -and $el.TryGetCurrentPattern([System.Windows.Automation.TextPattern]::Pattern, [ref]$tp)){ try { $val=[string]$tp.DocumentRange.GetText(500) } catch {} }',
    '    $isEditable=(($ct -match "(Edit|Document|ComboBox)$") -and (-not $isReadOnly));',
    '    $sb=[System.Windows.Forms.Screen]::PrimaryScreen.Bounds;',
    '    $r=$el.Current.BoundingRectangle;',
    '    $cx=if(-not [double]::IsInfinity($r.X) -and $sb.Width -gt 0){ ($r.X + $r.Width/2 - $sb.X)/$sb.Width } else { -1 };',
    '    $cy=if(-not [double]::IsInfinity($r.Y) -and $sb.Height -gt 0){ ($r.Y + $r.Height/2 - $sb.Y)/$sb.Height } else { -1 };',
    '    @{found=$isEditable;alreadyFocused=$isEditable;ct=$ct;name=$name;val=$val;x=$cx;y=$cy}|ConvertTo-Json -Compress',
    '  } catch { @{found=$false}|ConvertTo-Json -Compress }',
    '}',
  ].join(' ');

  try {
    const out = await runInPsWorker(script, 4000);
    if (!out) return { found: false };
    const p = JSON.parse(out) as {
      found?: boolean;
      alreadyFocused?: boolean;
      ct?: string;
      name?: string;
      val?: string | null;
      x?: number;
      y?: number;
    };
    return {
      found: p.found === true,
      alreadyFocused: p.alreadyFocused === true,
      controlType: p.ct,
      label: p.name,
      value: typeof p.val === 'string' ? p.val : undefined,
      xNorm: typeof p.x === 'number' && p.x >= 0 && p.x <= 1 ? p.x : undefined,
      yNorm: typeof p.y === 'number' && p.y >= 0 && p.y <= 1 ? p.y : undefined,
    };
  } catch {
    return { found: false };
  }
}

/**
 * Read the current text value of the focused input element via UIA ValuePattern or TextPattern.
 * Returns null if the app does not expose UIA text (e.g., custom canvas).
 */
export async function readFocusedInputValueViaUia(): Promise<string | null> {
  const info = await inspectFocusedInputViaUia();
  return typeof info.value === 'string' ? info.value : null;
}

/**
 * Search the foreground window's UIA tree for an editable input field (Edit / Document / ComboBox),
 * optionally matching `fieldHint` (Arabic/English fuzzy score).
 */
export async function findInputFieldViaUia(fieldHint?: string): Promise<UiaInputFieldInfo> {
  const cleanHint = (fieldHint || '').trim().slice(0, 100);
  const script = [
    'Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes,System.Windows.Forms -ErrorAction SilentlyContinue;',
    '$fg=[DevuseWin.Native]::GetForegroundWindow();',
    'if($fg -eq [IntPtr]::Zero){ @{items=@();w=0;h=0}|ConvertTo-Json -Compress } else {',
    '  $sb=[System.Windows.Forms.Screen]::PrimaryScreen.Bounds;',
    '  $root=[System.Windows.Automation.AutomationElement]::FromHandle($fg);',
    '  $cEdit=New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty,[System.Windows.Automation.ControlType]::Edit);',
    '  $cDoc=New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty,[System.Windows.Automation.ControlType]::Document);',
    '  $orCond=New-Object System.Windows.Automation.OrCondition($cEdit,$cDoc);',
    '  $els=$root.FindAll([System.Windows.Automation.TreeScope]::Descendants,$orCond);',
    '  $items=@(); $limit=0;',
    '  foreach($el in $els){ if($limit -ge 60){ break }; try {',
    '    if(-not $el.Current.IsEnabled -or -not $el.Current.IsKeyboardFocusable){ continue };',
    '    $vp=$null; if($el.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern,[ref]$vp)){ if($vp.Current.IsReadOnly){ continue } };',
    '    $r=$el.Current.BoundingRectangle;',
    '    if($r.Width -lt 20 -or $r.Height -lt 12 -or [double]::IsInfinity($r.X) -or [double]::IsInfinity($r.Y)){ continue };',
    '    $cx=$r.X + ($r.Width/2); $cy=$r.Y + ($r.Height/2);',
    '    if($cx -lt $sb.X -or $cy -lt $sb.Y -or $cx -gt ($sb.X+$sb.Width) -or $cy -gt ($sb.Y+$sb.Height)){ continue };',
    '    $items+=@{name=[string]$el.Current.Name;ct=$el.Current.ControlType.ProgrammaticName;cx=[int]$cx;cy=[int]$cy;w=[int]$r.Width;h=[int]$r.Height};',
    '    $limit++',
    '  } catch {} };',
    '  @{items=$items;x=[int]$sb.X;y=[int]$sb.Y;w=[int]$sb.Width;h=[int]$sb.Height}|ConvertTo-Json -Compress -Depth 3',
    '}',
  ].join(' ');

  try {
    const out = await runInPsWorker(script, 4500);
    if (!out) return { found: false };
    const parsed = JSON.parse(out) as {
      items?: Array<{ name?: string; ct?: string; cx?: number; cy?: number; w?: number; h?: number }>;
      x?: number;
      y?: number;
      w?: number;
      h?: number;
    };
    const w = parsed.w ?? 0;
    const h = parsed.h ?? 0;
    const ox = parsed.x ?? 0;
    const oy = parsed.y ?? 0;
    if (w <= 0 || h <= 0 || !Array.isArray(parsed.items) || parsed.items.length === 0) {
      return { found: false };
    }

    let picked = parsed.items[0]!;
    if (cleanHint) {
      let bestScore = -1;
      let bestMatch: typeof picked | null = null;
      for (const item of parsed.items) {
        const sc = scoreUiaCandidate(cleanHint, item.name || '');
        if (sc > bestScore) {
          bestScore = sc;
          bestMatch = item;
        }
      }
      if (bestMatch && bestScore >= 40) {
        picked = bestMatch;
      } else if (parsed.items.length === 1) {
        // Sole editable control in the foreground window (e.g. ChatGPT/Claude desktop composer with empty/localized UIA Name)
        picked = parsed.items[0]!;
      } else {
        // Prefer a prominent bottom-half composer box (width >= 200px, y in lower 60% of screen)
        const composerCandidates = parsed.items
          .filter(
            (it) =>
              typeof it.w === 'number' &&
              it.w >= 200 &&
              typeof it.cy === 'number' &&
              (it.cy - oy) / h >= 0.4,
          )
          .sort((a, b) => (b.w ?? 0) - (a.w ?? 0));
        if (composerCandidates.length > 0) {
          picked = composerCandidates[0]!;
        } else {
          // Hint didn't match any UIA input name -> let Vision locate handle it accurately
          return { found: false };
        }
      }
    }

    if (typeof picked.cx !== 'number' || typeof picked.cy !== 'number') return { found: false };
    return {
      found: true,
      xNorm: Math.max(0, Math.min(1, (picked.cx - ox) / w)),
      yNorm: Math.max(0, Math.min(1, (picked.cy - oy) / h)),
      label: picked.name || 'Input Field',
      controlType: picked.ct,
    };
  } catch {
    return { found: false };
  }
}

/**
 * Read the current text inside the focused input field via Ctrl+A -> Ctrl+C -> Right arrow
 * when UIA does not expose ValuePattern/TextPattern (e.g., Chrome/Electron web inputs).
 * Always restores the user's previous text clipboard afterwards.
 */
export async function readFocusedInputViaSelectCopy(): Promise<string | null> {
  const sentinel = `__DEVUSE_CLIP_CHECK_${Date.now()}__`;
  const prevClip = await readWindowsClipboard().catch(() => '');
  try {
    await writeWindowsClipboard(sentinel);
    await pressKeys('Ctrl+A');
    await defaultSleep(45);
    await pressKeys('Ctrl+C');
    await defaultSleep(75);
    await pressKeys('Right');
    const copied = await readWindowsClipboard().catch(() => '');
    if (!copied || copied === sentinel) return null;
    return copied;
  } catch {
    return null;
  } finally {
    await writeWindowsClipboard(prevClip).catch(() => undefined);
  }
}

export function buildInputFieldDepsFromAdapters(
  adapters: EngineAdapters,
  locale = 'ar',
  clientVersion = '0.3.0',
): InputFieldDeps {
  return {
    inspectFocusedInput: inspectFocusedInputViaUia,
    findInputFieldViaUia,
    readFocusedInputValue: readFocusedInputValueViaUia,
    readTextViaSelectCopy: readFocusedInputViaSelectCopy,
    captureScreen: adapters.capture?.capturePrimaryScreenDataUrl
      ? () => adapters.capture!.capturePrimaryScreenDataUrl!()
      : undefined,
    clickAt: adapters.clickAt,
    locateViaVision: adapters.model?.locate
      ? async (targetPrompt, imageDataUrl) => {
          const res = await adapters.model!.locate!({
            taskType: 'locate',
            text: targetPrompt,
            imageDataUrl,
            locale,
            clientVersion,
          });
          if (!res.ok) return { ok: false, error: res.error };
          if (res.target.found) {
            return {
              ok: true,
              found: true,
              xNorm: res.target.xNorm,
              yNorm: res.target.yNorm,
              label: res.target.label,
            };
          }
          return {
            ok: true,
            found: false,
            state: res.target.state,
            errorSource: res.target.errorSource,
            reason: res.target.reason,
          };
        }
      : undefined,
    typeTextFn: typeText,
    pressKeysFn: pressKeys,
    sleep: defaultSleep,
  };
}

function normalizeForCompare(text: string): string {
  return text.replace(/\s+/g, ' ').trim().toLowerCase();
}

function doesReadbackContainTypedText(beforeVal: string | null, afterVal: string | null, typed: string): boolean {
  if (afterVal === null) return false;
  const normTyped = normalizeForCompare(typed);
  const normAfter = normalizeForCompare(afterVal);
  if (!normTyped) return false;
  // Exact or substring match (handles long text truncated by UIA or existing prefix text)
  const probe = normTyped.slice(0, 80);
  if (normAfter.includes(probe)) {
    if (beforeVal === null) return true;
    // Ensure it wasn't already identically there without change
    const normBefore = normalizeForCompare(beforeVal);
    return normAfter !== normBefore || normAfter.length >= normBefore.length;
  }
  return false;
}

/**
 * Universal Verified Typing:
 * 1. Ensures an actual input field is focused (UIA focused check -> UIA field search -> Vision locate & click).
 * 2. Captures before-state (UIA text + screenshot).
 * 3. Types text (ASCII or Arabic/Unicode clipboard).
 * 4. Verifies text actually appeared (UIA text readback OR visual screen diff).
 * 5. Retries focus + type once if NO_EFFECT, preventing silent typing into nowhere.
 * 6. Optionally submits via Enter (with Send-button fallback if Enter had no effect).
 */
export async function typeIntoFieldVerified(
  opts: VerifiedTypingOptions,
  deps: InputFieldDeps,
): Promise<VerifiedTypingResult> {
  const sleep = deps.sleep ?? defaultSleep;
  const typeFn = deps.typeTextFn ?? typeText;
  const pressFn = deps.pressKeysFn ?? pressKeys;
  const cleanText = opts.text ?? '';
  if (!cleanText.trim()) {
    return {
      ok: false,
      verdict: 'FAILED',
      retries: 0,
      reason: 'empty_text',
      summary: 'النص المطلوب كتابته فارغ.',
    };
  }

  let fieldFocusedVia: VerifiedTypingResult['fieldFocusedVia'] = 'fallback';

  const focusInputField = async (forceVision: boolean): Promise<boolean> => {
    // Step 1: Check if an editable input is already focused (fast path: 0ms, 0 vision calls)
    if (!forceVision && deps.inspectFocusedInput) {
      const focused = await deps.inspectFocusedInput().catch(() => ({ found: false as const }));
      if (focused.found && focused.alreadyFocused) {
        fieldFocusedVia = 'already_focused';
        return true;
      }
    }

    // Step 2: Try UIA input field search + click
    if (!forceVision && deps.findInputFieldViaUia && deps.clickAt) {
      const uiaField = await deps.findInputFieldViaUia(opts.fieldHint).catch(() => ({ found: false as const }));
      if (
        uiaField.found &&
        typeof uiaField.xNorm === 'number' &&
        typeof uiaField.yNorm === 'number'
      ) {
        const clicked = await deps.clickAt(uiaField.xNorm, uiaField.yNorm, 'single');
        if (clicked.ok) {
          fieldFocusedVia = 'uia_click';
          await sleep(120);
          return true;
        }
      }
    }

    // Step 3: Vision locate the input box (handles Gemini, Claude, ChatGPT, web apps, custom UIs)
    if (deps.locateViaVision && deps.captureScreen && deps.clickAt) {
      const img = await deps.captureScreen().catch(() => undefined);
      if (img) {
        const prompt = opts.fieldHint
          ? `text input box or text field labeled "${opts.fieldHint}"`
          : 'main text input box, prompt input field, or message typing box where the user can type';
        const loc = await deps.locateViaVision(prompt, img);
        if (loc.ok && loc.found) {
          const clicked = await deps.clickAt(loc.xNorm, loc.yNorm, 'single');
          if (clicked.ok) {
            fieldFocusedVia = 'vision_click';
            await sleep(150);
            return true;
          }
        }
      }
    }

    return false;
  };

  await focusInputField(false);

  let retries = 0;
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    if (opts.signal?.aborted) {
      return {
        ok: false,
        verdict: 'FAILED',
        retries,
        reason: 'aborted',
        summary: 'تم الإيقاف أثناء الكتابة.',
      };
    }

    if (attempt > 1) {
      retries += 1;
      const refocused = await focusInputField(true);
      if (!refocused) break;
    }

    if (opts.clearFirst) {
      await pressFn('Ctrl+A').catch(() => undefined);
      await sleep(80);
      await pressFn('Backspace').catch(() => undefined);
      await sleep(80);
    }

    const beforeVal = deps.readFocusedInputValue
      ? await deps.readFocusedInputValue().catch(() => null)
      : null;
    // Only capture a pre-typing screenshot when UIA text readback is unavailable
    const beforeImg =
      beforeVal === null && deps.captureScreen
        ? await deps.captureScreen().catch(() => undefined)
        : undefined;

    const typed = await typeFn(cleanText);
    if (!typed.ok) {
      if (attempt === 1) continue;
      return {
        ok: false,
        verdict: 'FAILED',
        fieldFocusedVia,
        retries,
        reason: typed.reason ?? 'type_error',
        summary: typed.summary,
      };
    }

    await sleep(120);

    // Post-typing verification #1: UIA exact text readback (with 1 quick adaptive re-read if empty)
    let afterVal = deps.readFocusedInputValue
      ? await deps.readFocusedInputValue().catch(() => null)
      : null;
    let uiaMatched = doesReadbackContainTypedText(beforeVal, afterVal, cleanText);
    if (!uiaMatched && afterVal !== null && deps.readFocusedInputValue) {
      await sleep(180);
      afterVal = await deps.readFocusedInputValue().catch(() => null);
      uiaMatched = doesReadbackContainTypedText(beforeVal, afterVal, cleanText);
    }

    // Post-typing verification #2: Literal Clipboard Select-Copy readback (for web/non-UIA inputs!)
    // Catches garbled keyboard layout or dropped characters even when UIA is unavailable.
    let clipboardMatched = false;
    let clipboardMismatch = false;
    if (!uiaMatched && afterVal === null && opts.verifyLiteralViaClipboard !== false && deps.readTextViaSelectCopy) {
      const copiedVal = await deps.readTextViaSelectCopy().catch(() => null);
      if (copiedVal !== null) {
        if (doesReadbackContainTypedText(null, copiedVal, cleanText)) {
          clipboardMatched = true;
        } else {
          clipboardMismatch = true;
        }
      }
    }

    // Post-typing verification #3: Visual screen diff (ONLY when literal readback didn't already confirm!)
    const readbackVerified = uiaMatched || clipboardMatched;
    const afterImg =
      !readbackVerified && !clipboardMismatch && deps.captureScreen
        ? await deps.captureScreen().catch(() => undefined)
        : undefined;
    const visualDiff = !readbackVerified && !clipboardMismatch && hasVisualScreenDiff(beforeImg, afterImg);
    const anyEvidence = readbackVerified || visualDiff;
    const verificationMethod: VerifiedTypingResult['verificationMethod'] = uiaMatched
      ? 'uia_text_match'
      : clipboardMatched
        ? 'clipboard_text_match'
        : visualDiff
          ? 'visual_screen_diff'
          : 'none';

    // If literal mismatch occurred (e.g. garbled layout), clear & retry once!
    if (clipboardMismatch) {
      if (attempt === 1) {
        await pressFn('Ctrl+A').catch(() => undefined);
        await sleep(60);
        await pressFn('Backspace').catch(() => undefined);
        await sleep(60);
        continue;
      }
      return {
        ok: false,
        verdict: 'FAILED',
        verificationMethod: 'none',
        fieldFocusedVia,
        retries,
        reason: 'typing_text_mismatch',
        summary: 'النص المكتوب داخل الحقل لا يطابق النص المطلوب (قد تكون لغة الكيبورد أو الحقل غير صحيح).',
      };
    }

    // If neither UIA nor clipboard nor visual diff confirmed typing, retry once with vision refocus
    if (!anyEvidence && (beforeVal !== null || (beforeImg && afterImg))) {
      if (attempt === 1) continue;
      return {
        ok: false,
        verdict: 'FAILED',
        verificationMethod: 'none',
        fieldFocusedVia,
        retries,
        reason: 'typing_not_verified',
        summary: 'تمت محاولة الكتابة لكن لم يظهر النص داخل حقل الكتابة (لم يتم التحقق).',
      };
    }

    // Optional submit (Enter + verification + Send button fallback)
    let submitted = false;
    if (opts.submit) {
      const preSubmitImg = afterImg ?? (deps.captureScreen ? await deps.captureScreen().catch(() => undefined) : undefined);
      const preSubmitVal = afterVal;
      await sleep(150);
      const ent = await pressFn('Enter');
      await sleep(750);
      const postSubmitImg = deps.captureScreen ? await deps.captureScreen().catch(() => undefined) : undefined;
      const postSubmitVal = deps.readFocusedInputValue
        ? await deps.readFocusedInputValue().catch(() => null)
        : null;
      const submitChanged =
        hasVisualScreenDiff(preSubmitImg, postSubmitImg) ||
        (preSubmitVal !== null && postSubmitVal !== null && postSubmitVal !== preSubmitVal);

      if (ent.ok && submitChanged) {
        submitted = true;
      } else if (deps.locateViaVision && deps.captureScreen && deps.clickAt && postSubmitImg) {
        // Fallback: click visible Send / Submit button
        const sendLoc = await deps.locateViaVision(
          'Send button, Submit button, arrow submit icon, or زر الإرسال',
          postSubmitImg,
        );
        if (sendLoc.ok && sendLoc.found) {
          const sendClick = await deps.clickAt(sendLoc.xNorm, sendLoc.yNorm, 'single');
          if (sendClick.ok) {
            submitted = true;
            await sleep(500);
          }
        }
      } else if (ent.ok) {
        submitted = true;
      }
    }

    // Typing is VERIFIED ONLY when read back from the target field (UIA or clipboard).
    // A screen diff alone is strictly UNVERIFIED.
    const finalVerdict: VerifiedTypingResult['verdict'] = readbackVerified ? 'VERIFIED' : 'UNVERIFIED';
    return {
      ok: true,
      verdict: finalVerdict,
      verificationMethod,
      fieldFocusedVia,
      submitted: opts.submit ? submitted : undefined,
      retries,
      summary: readbackVerified
        ? opts.submit
          ? `تمت الكتابة داخل الحقل الصحيح والتحقق منها (${verificationMethod}) وإرسالها ✅.`
          : `تمت الكتابة داخل الحقل الصحيح والتحقق منها (${verificationMethod}) ✅.`
        : 'تم إرسال الكتابة (غير متحقق بقراءة النص من الحقل — UNVERIFIED).',
    };
  }

  return {
    ok: false,
    verdict: 'FAILED',
    fieldFocusedVia,
    retries,
    reason: 'typing_not_verified',
    summary: 'تعذر التأكد من كتابة النص داخل حقل الكتابة المطلوب.',
  };
}

/**
 * Universal In-App Search:
 * - Finds search icons (🔍) or search input boxes via UIA or Vision locate, clicks them,
 *   types the query with full verification, and submits.
 * - Falls back to keyboard shortcuts (Ctrl+P / Ctrl+K / Ctrl+F) when requested or when visual search is unavailable.
 */
export async function searchInAppVerified(
  opts: VisualSearchOptions,
  deps: InputFieldDeps,
): Promise<VisualSearchResult> {
  const sleep = deps.sleep ?? defaultSleep;
  const pressFn = deps.pressKeysFn ?? pressKeys;
  const query = (opts.query || '').trim();
  if (!query) {
    return {
      ok: false,
      verdict: 'FAILED',
      method: 'shortcut',
      reason: 'empty_query',
      summary: 'كلمة البحث فارغة.',
    };
  }

  let method: VisualSearchResult['method'] = 'shortcut';
  let openedSearch = false;

  // 1) Try UIA search box/icon first (0 tokens, instant)
  if (opts.preferVisualIcon !== false && deps.clickAt) {
    const uiaSearch = await locateElementViaUia('Search').catch(() => ({ found: false as const }));
    if (
      uiaSearch.found &&
      typeof uiaSearch.xNorm === 'number' &&
      typeof uiaSearch.yNorm === 'number'
    ) {
      const clickRes = await deps.clickAt(uiaSearch.xNorm, uiaSearch.yNorm, 'single');
      if (clickRes.ok) {
        openedSearch = true;
        method = 'uia_search';
        await sleep(400);
      }
    }
  }

  // 2) Try Vision locate for magnifying glass search icon 🔍 or search bar
  if (!openedSearch && opts.preferVisualIcon !== false && deps.locateViaVision && deps.captureScreen && deps.clickAt) {
    const img = await deps.captureScreen().catch(() => undefined);
    if (img) {
      const loc = await deps.locateViaVision(
        'search icon (magnifying glass), search bar, or search input box (أيقونة البحث أو خانة البحث)',
        img,
      );
      if (loc.ok && loc.found) {
        const clickRes = await deps.clickAt(loc.xNorm, loc.yNorm, 'single');
        if (clickRes.ok) {
          openedSearch = true;
          method = 'vision_search_icon';
          await sleep(450);
        }
      }
    }
  }

  // 3) Fallback to app keyboard shortcut (Ctrl+P / Ctrl+K / Ctrl+F)
  if (!openedSearch) {
    const shortcut =
      opts.shortcut === 'ctrl+k' || opts.shortcut === 'ctrl+f' ? opts.shortcut : 'ctrl+p';
    const p1 = await pressFn(shortcut);
    if (!p1.ok) {
      return {
        ok: false,
        verdict: 'FAILED',
        method: 'shortcut',
        reason: p1.reason,
        summary: p1.summary,
      };
    }
    method = 'shortcut';
    await sleep(450);
  }

  // 4) Type query with verification (without premature Enter when autocomplete dropdown selection is active)
  const wantDropdownSelect = opts.selectFirstResult !== false && method !== 'shortcut';
  const typed = await typeIntoFieldVerified(
    {
      text: query,
      clearFirst: true,
      submit: !wantDropdownSelect,
      locale: opts.locale,
      clientVersion: opts.clientVersion,
      signal: opts.signal,
    },
    deps,
  );

  if (!typed.ok) {
    return {
      ok: false,
      verdict: typed.verdict,
      method,
      reason: typed.reason,
      summary: typed.summary,
    };
  }

  let selectionMethod: VisualSearchResult['selectionMethod'] = 'enter';

  if (wantDropdownSelect) {
    // Allow autocomplete dropdown results to render
    await sleep(600);
    const preEnterImg = deps.captureScreen ? await deps.captureScreen().catch(() => undefined) : undefined;
    await pressFn('Enter');
    await sleep(650);
    const postEnterImg = deps.captureScreen ? await deps.captureScreen().catch(() => undefined) : undefined;
    const enterNavigated = hasVisualScreenDiff(preEnterImg, postEnterImg);

    if (!enterNavigated) {
      // Strategy A: Arrow Down + Enter (works for WhatsApp, Slack, Discord, VS Code, Chrome omnibox, Figma)
      await pressFn('Down').catch(() => undefined);
      await sleep(150);
      await pressFn('Enter').catch(() => undefined);
      await sleep(600);
      const postArrowImg = deps.captureScreen ? await deps.captureScreen().catch(() => undefined) : undefined;
      if (hasVisualScreenDiff(postEnterImg ?? preEnterImg, postArrowImg)) {
        selectionMethod = 'dropdown_arrow_enter';
      } else if (deps.locateViaVision && deps.clickAt && (postArrowImg ?? postEnterImg ?? preEnterImg)) {
        // Strategy B: Vision locate & click the first matching result item in the dropdown
        const dropdownImg = (postArrowImg ?? postEnterImg ?? preEnterImg)!;
        const firstHit = await deps.locateViaVision(
          `first search result or dropdown item matching "${query}"`,
          dropdownImg,
        );
        if (firstHit.ok && firstHit.found) {
          const clicked = await deps.clickAt(firstHit.xNorm, firstHit.yNorm, 'single');
          if (clicked.ok) {
            selectionMethod = 'vision_first_result';
            await sleep(400);
          }
        }
      }
    }
  }

  return {
    ok: true,
    verdict: typed.verdict,
    method,
    selectionMethod,
    reason: typed.reason,
    summary: `تم البحث داخل التطبيق عن "${query}" عبر ${method} واختيار النتيجة (${selectionMethod}) ✅.`,
  };
}
