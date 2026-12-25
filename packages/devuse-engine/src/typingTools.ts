import {
  ensureAnyVisibleAppForeground,
  getForegroundWindowInfo,
  pressWinKey,
  withEnglishKeyboard,
} from './winInput';
import { assertVisibleAndActive } from './visibilityGate';
import { runInPsWorker } from './psWorker';

export interface TypingDeps {
  getForegroundWindow(): Promise<{ hwnd: number; pid: number; title: string } | null>;
  withEnglishKeyboard<T>(fn: () => Promise<T>): Promise<T>;
  typeAscii(chunk: string): Promise<void>;
  readClipboard(): Promise<string>;
  writeClipboard(text: string): Promise<void>;
  pressKeys(canonicalKey: string): Promise<void>;
  sleep(ms: number): Promise<void>;
}

export interface TypingResult {
  ok: boolean;
  mode?: 'ascii' | 'clipboard';
  chunks?: number;
  reason?: 'no_foreground' | 'disallowed_key' | 'empty_text' | 'error';
  summary: string;
}

const ALLOWED_KEY_MAP: Record<string, string> = {
  // Basic navigation & editing
  enter: 'Enter',
  return: 'Enter',
  tab: 'Tab',
  'shift+tab': 'Shift+Tab',
  esc: 'Esc',
  escape: 'Esc',
  space: 'Space',
  backspace: 'Backspace',
  delete: 'Delete',
  del: 'Delete',
  home: 'Home',
  end: 'End',
  pageup: 'PageUp',
  pgup: 'PageUp',
  pagedown: 'PageDown',
  pgdn: 'PageDown',
  up: 'Up',
  down: 'Down',
  left: 'Left',
  right: 'Right',
  // Function keys (Word/Excel/Editor/Android Studio)
  f1: 'F1',
  f2: 'F2',
  f3: 'F3',
  f4: 'F4',
  f5: 'F5',
  f6: 'F6',
  f7: 'F7',
  f8: 'F8',
  f9: 'F9',
  f10: 'F10',
  f11: 'F11',
  f12: 'F12',
  'shift+f5': 'Shift+F5',
  'shift+f9': 'Shift+F9',
  'shift+f10': 'Shift+F10',
  'ctrl+f2': 'Ctrl+F2',
  'ctrl+f9': 'Ctrl+F9',
  'alt+f12': 'Alt+F12',
  'shift+delete': 'Shift+Delete',
  'shift+home': 'Shift+Home',
  'shift+end': 'Shift+End',
  'ctrl+backspace': 'Ctrl+Backspace',
  'ctrl+delete': 'Ctrl+Delete',
  'ctrl+shift+delete': 'Ctrl+Shift+Delete',
  'ctrl+shift+esc': 'Ctrl+Shift+Esc',
  // Browser / Tabs / Zoom / DevTools
  'ctrl+0': 'Ctrl+0',
  'ctrl+1': 'Ctrl+1',
  'ctrl+2': 'Ctrl+2',
  'ctrl+3': 'Ctrl+3',
  'ctrl+4': 'Ctrl+4',
  'ctrl+5': 'Ctrl+5',
  'ctrl+6': 'Ctrl+6',
  'ctrl+7': 'Ctrl+7',
  'ctrl+8': 'Ctrl+8',
  'ctrl+9': 'Ctrl+9',
  'ctrl+=': 'Ctrl+=',
  'ctrl+-': 'Ctrl+-',
  'ctrl+,': 'Ctrl+,',
  'ctrl+.': 'Ctrl+.',
  'ctrl+;': 'Ctrl+;',
  'ctrl+shift+;': 'Ctrl+Shift+;',
  'ctrl+\\': 'Ctrl+\\',
  'ctrl+[': 'Ctrl+[',
  'ctrl+]': 'Ctrl+]',
  'ctrl+m': 'Ctrl+M',
  'ctrl+shift+a': 'Ctrl+Shift+A',
  'ctrl+shift+b': 'Ctrl+Shift+B',
  'ctrl+shift+c': 'Ctrl+Shift+C',
  'ctrl+shift+d': 'Ctrl+Shift+D',
  'ctrl+shift+h': 'Ctrl+Shift+H',
  'ctrl+shift+j': 'Ctrl+Shift+J',
  'ctrl+shift+m': 'Ctrl+Shift+M',
  'ctrl+shift+o': 'Ctrl+Shift+O',
  'ctrl+shift+r': 'Ctrl+Shift+R',
  'ctrl+shift+t': 'Ctrl+Shift+T',
  'ctrl+shift+w': 'Ctrl+Shift+W',
  'ctrl+alt+1': 'Ctrl+Alt+1',
  'ctrl+alt+2': 'Ctrl+Alt+2',
  'ctrl+alt+b': 'Ctrl+Alt+B',
  'ctrl+alt+k': 'Ctrl+Alt+K',
  'ctrl+alt+l': 'Ctrl+Alt+L',
  'ctrl+alt+o': 'Ctrl+Alt+O',
  'ctrl+alt+s': 'Ctrl+Alt+S',
  'alt+1': 'Alt+1',
  'alt+2': 'Alt+2',
  'alt+left': 'Alt+Left',
  'alt+right': 'Alt+Right',
  'shift+alt+a': 'Shift+Alt+A',
  'shift+alt+up': 'Shift+Alt+Up',
  'shift+alt+down': 'Shift+Alt+Down',
  'ctrl+pageup': 'Ctrl+PageUp',
  'ctrl+pagedown': 'Ctrl+PageDown',
  // Figma single-key & Shift tools
  c: 'C',
  f: 'F',
  l: 'L',
  o: 'O',
  p: 'P',
  r: 'R',
  s: 'S',
  t: 'T',
  v: 'V',
  z: 'Z',
  'shift+0': 'Shift+0',
  'shift+1': 'Shift+1',
  'shift+2': 'Shift+2',
  'shift+a': 'Shift+A',
  'shift+l': 'Shift+L',
  // Windows extra shortcuts
  'win+.': 'Win+.',
  'win+e': 'Win+E',
  'win+i': 'Win+I',
  'win+l': 'Win+L',
  'win+p': 'Win+P',
  'win+r': 'Win+R',
  'win+v': 'Win+V',
  'win+tab': 'Win+Tab',
  'win+shift+s': 'Win+Shift+S',
  'win+shift+left': 'Win+Shift+Left',
  'win+shift+right': 'Win+Shift+Right',
  'win+ctrl+d': 'Win+Ctrl+D',
  'win+ctrl+left': 'Win+Ctrl+Left',
  'win+ctrl+right': 'Win+Ctrl+Right',
  // Standard clipboard / file / undo-redo / find-replace
  'ctrl+a': 'Ctrl+A',
  'ctrl+c': 'Ctrl+C',
  'ctrl+v': 'Ctrl+V',
  'ctrl+x': 'Ctrl+X',
  'ctrl+z': 'Ctrl+Z',
  'ctrl+y': 'Ctrl+Y',
  'ctrl+shift+z': 'Ctrl+Shift+Z',
  'ctrl+s': 'Ctrl+S',
  'ctrl+shift+s': 'Ctrl+Shift+S',
  'ctrl+o': 'Ctrl+O',
  'ctrl+n': 'Ctrl+N',
  'ctrl+shift+n': 'Ctrl+Shift+N',
  'ctrl+p': 'Ctrl+P',
  'ctrl+shift+p': 'Ctrl+Shift+P',
  'ctrl+f': 'Ctrl+F',
  'ctrl+h': 'Ctrl+H',
  'ctrl+g': 'Ctrl+G',
  'ctrl+l': 'Ctrl+L',
  'ctrl+t': 'Ctrl+T',
  'ctrl+w': 'Ctrl+W',
  'ctrl+r': 'Ctrl+R',
  // Code Editor (Cursor / VS Code) shortcuts
  'ctrl+b': 'Ctrl+B',
  'ctrl+j': 'Ctrl+J',
  'ctrl+k': 'Ctrl+K',
  'ctrl+d': 'Ctrl+D',
  'ctrl+e': 'Ctrl+E',
  'ctrl+i': 'Ctrl+I',
  'ctrl+u': 'Ctrl+U',
  'ctrl+/': 'Ctrl+/',
  'ctrl+`': 'Ctrl+`',
  'ctrl+shift+f': 'Ctrl+Shift+F',
  'ctrl+shift+e': 'Ctrl+Shift+E',
  'ctrl+shift+g': 'Ctrl+Shift+G',
  'ctrl+shift+l': 'Ctrl+Shift+L',
  'ctrl+shift+k': 'Ctrl+Shift+K',
  'ctrl+shift+i': 'Ctrl+Shift+I',
  'ctrl+shift+`': 'Ctrl+Shift+`',
  'alt+shift+f': 'Alt+Shift+F',
  'alt+up': 'Alt+Up',
  'alt+down': 'Alt+Down',
  'ctrl+tab': 'Ctrl+Tab',
  'ctrl+shift+tab': 'Ctrl+Shift+Tab',
  'ctrl+enter': 'Ctrl+Enter',
  'ctrl+space': 'Ctrl+Space',
  // Microsoft Word & Excel shortcuts
  'shift+space': 'Shift+Space',
  'ctrl+home': 'Ctrl+Home',
  'ctrl+end': 'Ctrl+End',
  'ctrl+up': 'Ctrl+Up',
  'ctrl+down': 'Ctrl+Down',
  'ctrl+left': 'Ctrl+Left',
  'ctrl+right': 'Ctrl+Right',
  'ctrl+shift+up': 'Ctrl+Shift+Up',
  'ctrl+shift+down': 'Ctrl+Shift+Down',
  'ctrl+shift+left': 'Ctrl+Shift+Left',
  'ctrl+shift+right': 'Ctrl+Shift+Right',
  'alt+=': 'Alt+=',
  'alt+enter': 'Alt+Enter',
  'ctrl+shift+v': 'Ctrl+Shift+V',
  // Window & OS navigation
  'alt+tab': 'Alt+Tab',
  win: 'Win',
  lwin: 'Win',
  'win+left': 'Win+Left',
  'win+right': 'Win+Right',
  'win+up': 'Win+Up',
  'win+down': 'Win+Down',
  'win+d': 'Win+D',
};

export function normalizeAllowedKey(raw: string): string | null {
  const norm = (raw || '').trim().toLowerCase().replace(/\s+/g, '');
  return ALLOWED_KEY_MAP[norm] ?? null;
}

export function isAsciiText(text: string): boolean {
  return /^[\x20-\x7E\r\n\t]*$/.test(text);
}

/** Split long text into chunks without breaking UTF-16 surrogate pairs (emoji). */
export function chunkText(text: string, maxLen = 200): string[] {
  const chars = Array.from(text);
  if (chars.length === 0) return [];
  const out: string[] = [];
  for (let i = 0; i < chars.length; i += maxLen) {
    out.push(chars.slice(i, i + maxLen).join(''));
  }
  return out;
}

async function readWindowsClipboard(): Promise<string> {
  const out = await runInPsWorker(
    'Add-Type -AssemblyName System.Windows.Forms -ErrorAction SilentlyContinue; $t=[System.Windows.Forms.Clipboard]::GetText(); if($null -eq $t){$t=""}; @{t=$t}|ConvertTo-Json -Compress',
    4000,
  );
  try {
    const parsed = JSON.parse(out) as { t?: string };
    return typeof parsed.t === 'string' ? parsed.t : '';
  } catch {
    return '';
  }
}

async function writeWindowsClipboard(text: string): Promise<void> {
  const b64 = Buffer.from(text, 'utf8').toString('base64');
  await runInPsWorker(
    `Add-Type -AssemblyName System.Windows.Forms -ErrorAction SilentlyContinue; $s=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${b64}')); if($s.Length -eq 0){[System.Windows.Forms.Clipboard]::Clear()}else{[System.Windows.Forms.Clipboard]::SetText($s)}`,
    4000,
  );
}

async function sendNutKeys(canonicalKey: string): Promise<void> {
  if (canonicalKey === 'Win') {
    await pressWinKey();
    return;
  }
  const { Key, keyboard } = await import('@computer-use/nut-js');
  const partMap: Record<string, number> = {
    Ctrl: Key.LeftControl,
    Shift: Key.LeftShift,
    Alt: Key.LeftAlt,
    Win: Key.LeftSuper,
    Enter: Key.Enter,
    Tab: Key.Tab,
    Esc: Key.Escape,
    Space: Key.Space,
    Backspace: Key.Backspace,
    Delete: Key.Delete,
    Home: Key.Home,
    End: Key.End,
    PageUp: Key.PageUp,
    PageDown: Key.PageDown,
    Up: Key.Up,
    Down: Key.Down,
    Left: Key.Left,
    Right: Key.Right,
    F1: Key.F1,
    F2: Key.F2,
    F3: Key.F3,
    F4: Key.F4,
    F5: Key.F5,
    F6: Key.F6,
    F7: Key.F7,
    F8: Key.F8,
    F9: Key.F9,
    F10: Key.F10,
    F11: Key.F11,
    F12: Key.F12,
    '0': Key.Num0,
    '1': Key.Num1,
    '2': Key.Num2,
    '3': Key.Num3,
    '4': Key.Num4,
    '5': Key.Num5,
    '6': Key.Num6,
    '7': Key.Num7,
    '8': Key.Num8,
    '9': Key.Num9,
    A: Key.A,
    B: Key.B,
    C: Key.C,
    D: Key.D,
    E: Key.E,
    F: Key.F,
    G: Key.G,
    H: Key.H,
    I: Key.I,
    J: Key.J,
    K: Key.K,
    L: Key.L,
    M: Key.M,
    N: Key.N,
    O: Key.O,
    P: Key.P,
    Q: Key.Q,
    R: Key.R,
    S: Key.S,
    T: Key.T,
    U: Key.U,
    V: Key.V,
    W: Key.W,
    X: Key.X,
    Y: Key.Y,
    Z: Key.Z,
    '/': Key.Slash,
    '\\': Key.Backslash,
    '=': Key.Equal,
    '-': Key.Minus,
    ',': Key.Comma,
    '.': Key.Period,
    ';': Key.Semicolon,
    '[': Key.LeftBracket,
    ']': Key.RightBracket,
    '`': Key.Grave,
  };

  const parts = canonicalKey.split('+');
  const keys = parts.map((p) => partMap[p]).filter((k): k is number => typeof k === 'number');
  if (keys.length !== parts.length || keys.length === 0) {
    throw new Error(`Unsupported key chord: ${canonicalKey}`);
  }
  for (const k of keys) {
    await keyboard.pressKey(k);
  }
  for (let i = keys.length - 1; i >= 0; i -= 1) {
    await keyboard.releaseKey(keys[i]);
  }
}

export const realTypingDeps: TypingDeps = {
  getForegroundWindow: getForegroundWindowInfo,
  withEnglishKeyboard,
  typeAscii: async (chunk) => {
    const { keyboard } = await import('@computer-use/nut-js');
    const prev = keyboard.config.autoDelayMs;
    try {
      keyboard.config.autoDelayMs = 8;
      await keyboard.type(chunk);
    } finally {
      keyboard.config.autoDelayMs = prev;
    }
  },
  readClipboard: readWindowsClipboard,
  writeClipboard: writeWindowsClipboard,
  pressKeys: sendNutKeys,
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
};

/**
 * Type text into the verified foreground window without logging the text itself.
 * ASCII uses keyboard.type under withEnglishKeyboard; non-ASCII uses clipboard + Ctrl+V
 * and always restores the previous clipboard content.
 */
export async function typeText(text: string, deps: TypingDeps = realTypingDeps): Promise<TypingResult> {
  await assertVisibleAndActive('كتابة نص');
  if (!text) {
    return { ok: false, reason: 'empty_text', summary: 'النص فارغ.' };
  }
  let fg = await deps.getForegroundWindow();
  if (!fg || fg.hwnd === 0 || fg.pid <= 0 || !fg.title || /^Agentication$/i.test(fg.title)) {
    fg = await ensureAnyVisibleAppForeground();
  }
  if (!fg || fg.hwnd === 0 || fg.pid <= 0) {
    return {
      ok: false,
      reason: 'no_foreground',
      summary: 'لا توجد نافذة نشطة في المقدمة للكتابة فيها.',
    };
  }

  const chunks = chunkText(text, 200);
  if (isAsciiText(text)) {
    try {
      await deps.withEnglishKeyboard(async () => {
        for (const c of chunks) {
          await deps.typeAscii(c);
        }
      });
      return { ok: true, mode: 'ascii', chunks: chunks.length, summary: `تمت كتابة النص (${chunks.length} جزء).` };
    } catch (err) {
      return {
        ok: false,
        mode: 'ascii',
        reason: 'error',
        summary: err instanceof Error ? err.message : String(err),
      };
    }
  }

  const previousClipboard = await deps.readClipboard();
  try {
    for (const c of chunks) {
      await deps.writeClipboard(c);
      await deps.pressKeys('Ctrl+V');
      await deps.sleep(60);
    }
    return { ok: true, mode: 'clipboard', chunks: chunks.length, summary: `تم لصق النص (${chunks.length} جزء).` };
  } catch (err) {
    return {
      ok: false,
      mode: 'clipboard',
      reason: 'error',
      summary: err instanceof Error ? err.message : String(err),
    };
  } finally {
    await deps.writeClipboard(previousClipboard).catch(() => undefined);
  }
}

/** Press an allowlisted key or shortcut in the active foreground window. */
export async function pressKeys(rawKeys: string, deps: TypingDeps = realTypingDeps): Promise<TypingResult> {
  await assertVisibleAndActive('ضغط مفاتيح');
  const canonical = normalizeAllowedKey(rawKeys);
  if (!canonical) {
    return {
      ok: false,
      reason: 'disallowed_key',
      summary: `الاختصار "${rawKeys}" غير مسموح به.`,
    };
  }
  if (canonical !== 'Win') {
    let fg = await deps.getForegroundWindow();
    if (!fg || fg.hwnd === 0 || fg.pid <= 0 || !fg.title || /^Agentication$/i.test(fg.title)) {
      fg = await ensureAnyVisibleAppForeground();
    }
    if (!fg || fg.hwnd === 0 || fg.pid <= 0) {
      return {
        ok: false,
        reason: 'no_foreground',
        summary: 'لا توجد نافذة نشطة في المقدمة.',
      };
    }
  }
  await deps.withEnglishKeyboard(async () => {
    await deps.pressKeys(canonical);
  });
  return { ok: true, summary: `تم ضغط ${canonical}.` };
}

/**
 * Press a single key or a multi-step chord sequence (e.g. ["Ctrl+K", "S"]).
 * Enforces the allowlist on EVERY step and explicitly blocks Emergency Stop (Ctrl+Shift+X).
 */
export async function pressKeySequence(
  rawSequence: string[],
  deps: TypingDeps = realTypingDeps,
): Promise<TypingResult> {
  if (!Array.isArray(rawSequence) || rawSequence.length === 0) {
    return { ok: false, reason: 'empty_text', summary: 'لا توجد مفاتيح للضغط عليها.' };
  }
  const canonicalSteps: string[] = [];
  for (const step of rawSequence) {
    if (step.trim().toLowerCase().replace(/\s+/g, '') === 'ctrl+shift+x') {
      return {
        ok: false,
        reason: 'disallowed_key',
        summary: 'الاختصار Ctrl+Shift+X محجوز لإيقاف الطوارئ.',
      };
    }
    const c = normalizeAllowedKey(step);
    if (!c) {
      return {
        ok: false,
        reason: 'disallowed_key',
        summary: `الاختصار "${step}" غير مسموح به.`,
      };
    }
    canonicalSteps.push(c);
  }
  for (let i = 0; i < canonicalSteps.length; i += 1) {
    const res = await pressKeys(canonicalSteps[i]!, deps);
    if (!res.ok) return res;
    if (i < canonicalSteps.length - 1) {
      await deps.sleep(120);
    }
  }
  return {
    ok: true,
    summary: `تم تنفيذ الاختصار ${canonicalSteps.join(' ثم ')}.`,
  };
}
