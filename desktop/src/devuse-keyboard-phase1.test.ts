import assert from 'node:assert/strict';
import test from 'node:test';
import {
  extractTypedLineFromBuffer,
  isArabicLangId,
  isEnglishLangId,
  pasteText,
  pressKeys,
  runInIdeTerminal,
  typeText,
  type KeyboardLayoutInfo,
  type TypingDeps,
} from '@devuse/engine';

const AR_EG_LAYOUT: KeyboardLayoutInfo = {
  hwnd: 1001,
  focusHwnd: 1002,
  threadId: 2001,
  hklHex: '0x04010C01',
  hklInt64: 0x04010c01,
  langId: 0x0c01,
  primaryLangId: 0x01,
  isEnglish: false,
  isArabic: true,
};

const EN_US_LAYOUT: KeyboardLayoutInfo = {
  hwnd: 1001,
  focusHwnd: 1002,
  threadId: 2001,
  hklHex: '0x04090409',
  hklInt64: 0x04090409,
  langId: 0x0409,
  primaryLangId: 0x09,
  isEnglish: true,
  isArabic: false,
};

test('Phase 1: language ID classification handles en-US, en-GB, ar-EG, ar-SA', () => {
  assert.equal(isEnglishLangId(0x0409), true);
  assert.equal(isEnglishLangId(0x0809), true);
  assert.equal(isEnglishLangId(0x0c01), false);
  assert.equal(isArabicLangId(0x0c01), true);
  assert.equal(isArabicLangId(0x0401), true);
  assert.equal(isArabicLangId(0x0409), false);
});

test('Phase 1: pasteText detects layout, prefers clipboard paste for ASCII commands, and restores clipboard', async () => {
  let clipboard = 'MY_ORIGINAL_CLIPBOARD_DATA';
  const events: string[] = [];
  let layoutDetected = false;

  const deps: TypingDeps = {
    getForegroundWindow: async () => ({ hwnd: 1001, pid: 500, title: 'Windows PowerShell' }),
    getFocusedKeyboardLayout: async () => {
      layoutDetected = true;
      events.push('detect_layout');
      return AR_EG_LAYOUT;
    },
    withEnglishKeyboard: async (fn) => {
      events.push('switch_en');
      try {
        return await fn();
      } finally {
        events.push('restore_layout');
      }
    },
    typeAscii: async () => {
      events.push('type_ascii');
    },
    readClipboard: async () => clipboard,
    writeClipboard: async (t) => {
      events.push(`clip_write:${t}`);
      clipboard = t;
    },
    pressKeys: async (k) => {
      events.push(`key:${k}`);
    },
    sleep: async () => undefined,
  };

  const res = await pasteText('git status', deps, { skipVisibilityGate: true });
  assert.equal(res.ok, true);
  assert.equal(res.mode, 'clipboard');
  assert.equal(layoutDetected, true);
  assert.equal(res.detectedLayout?.isArabic, true);
  assert.equal(clipboard, 'MY_ORIGINAL_CLIPBOARD_DATA');
  assert.equal(events.includes('type_ascii'), false);
  assert.deepEqual(events, [
    'detect_layout',
    'switch_en',
    'clip_write:git status',
    'key:Ctrl+V',
    'restore_layout',
    'clip_write:MY_ORIGINAL_CLIPBOARD_DATA',
  ]);
});

test('Phase 1: pasteText restores clipboard even if Ctrl+V throws', async () => {
  let clipboard = 'KEEP_ME_SAFE';
  const deps: TypingDeps = {
    getForegroundWindow: async () => ({ hwnd: 1001, pid: 500, title: 'Notepad' }),
    getFocusedKeyboardLayout: async () => EN_US_LAYOUT,
    withEnglishKeyboard: async (fn) => fn(),
    typeAscii: async () => undefined,
    readClipboard: async () => clipboard,
    writeClipboard: async (t) => {
      clipboard = t;
    },
    pressKeys: async () => {
      throw new Error('simulated paste error');
    },
    sleep: async () => undefined,
  };

  const res = await pasteText('echo fail', deps, { skipVisibilityGate: true });
  assert.equal(res.ok, false);
  assert.equal(clipboard, 'KEEP_ME_SAFE');
});

test('Phase 1: typing ASCII keys and pressing shortcuts detect layout, switch to English, and restore layout', async () => {
  const events: string[] = [];
  const deps: TypingDeps = {
    getForegroundWindow: async () => ({ hwnd: 1001, pid: 500, title: 'Visual Studio Code' }),
    getFocusedKeyboardLayout: async () => {
      events.push('detect_layout');
      return AR_EG_LAYOUT;
    },
    withEnglishKeyboard: async (fn) => {
      events.push('switch_en');
      try {
        return await fn();
      } finally {
        events.push('restore_layout');
      }
    },
    typeAscii: async (c) => {
      events.push(`type:${c}`);
    },
    readClipboard: async () => '',
    writeClipboard: async () => undefined,
    pressKeys: async (k) => {
      events.push(`key:${k}`);
    },
    sleep: async () => undefined,
  };

  const tRes = await typeText('abc', deps, { preferPaste: false, skipVisibilityGate: true });
  assert.equal(tRes.ok, true);
  assert.equal(tRes.mode, 'ascii');
  assert.deepEqual(events, ['detect_layout', 'switch_en', 'type:abc', 'restore_layout']);

  events.length = 0;
  const kRes = await pressKeys('Ctrl+Shift+P', deps, { skipVisibilityGate: true });
  assert.equal(kRes.ok, true);
  assert.deepEqual(events, ['detect_layout', 'switch_en', 'key:Ctrl+Shift+P', 'restore_layout']);
});

test('Phase 1: extractTypedLineFromBuffer extracts exact delta and strips shell prompts cleanly', () => {
  assert.equal(
    extractTypedLineFromBuffer('PS C:\\work> ', 'PS C:\\work> git status'),
    'git status',
  );
  assert.equal(
    extractTypedLineFromBuffer('', 'echo hello_123'),
    'echo hello_123',
  );
  assert.equal(
    extractTypedLineFromBuffer(null, 'line1\nPS C:\\agentcation> npm test'),
    'npm test',
  );
  assert.equal(
    extractTypedLineFromBuffer('PS C:\\work> ', 'PS C:\\work> لها سفشفغس'),
    'لها سفشفغس',
  );
});

test('Phase 1: runInIdeTerminal confirms exact line before Enter, retries on mismatch, and aborts without Enter if still mismatched', async () => {
  // Case A: Attempt 1 paste produces garbled line -> NO Enter -> Esc -> Attempt 2 ASCII matches -> Enter!
  const keysA: string[] = [];
  const modesA: boolean[] = [];
  let readCountA = 0;

  const resA = await runInIdeTerminal(
    'git status',
    {},
    {
      skipVisibilityGate: true,
      getForegroundWindow: async () => ({ hwnd: 10, pid: 20, title: 'Windows PowerShell' }),
      getProcessNameByPid: async () => 'powershell',
      getFocusedKeyboardLayout: async () => AR_EG_LAYOUT,
      typeTextFn: async (_text, opts) => {
        modesA.push(Boolean(opts?.preferPaste));
        return { ok: true, mode: opts?.preferPaste ? 'clipboard' : 'ascii', summary: 'ok' };
      },
      readTypedLineFn: async () => {
        readCountA += 1;
        return readCountA === 1 ? 'لها سفشفغس' : 'git status';
      },
      pressKeysFn: async (k) => {
        keysA.push(k);
        return { ok: true, summary: k };
      },
    },
  );
  assert.equal(resA.ok, true);
  assert.equal(resA.confirmedTypedLine, 'git status');
  assert.deepEqual(modesA, [true, false]);
  assert.deepEqual(keysA, ['Esc', 'Enter']);

  // Case B: Both attempts fail exact match -> Enter is NEVER pressed!
  const keysB: string[] = [];
  const resB = await runInIdeTerminal(
    'git status',
    {},
    {
      skipVisibilityGate: true,
      getForegroundWindow: async () => ({ hwnd: 10, pid: 20, title: 'Windows PowerShell' }),
      getProcessNameByPid: async () => 'powershell',
      getFocusedKeyboardLayout: async () => AR_EG_LAYOUT,
      typeTextFn: async (_text, opts) => ({
        ok: true,
        mode: opts?.preferPaste ? 'clipboard' : 'ascii',
        summary: 'ok',
      }),
      readTypedLineFn: async () => 'git statu', // 1 char missing!
      pressKeysFn: async (k) => {
        keysB.push(k);
        return { ok: true, summary: k };
      },
    },
  );
  assert.equal(resB.ok, false);
  assert.equal(resB.reason, 'pre_enter_mismatch');
  assert.equal(keysB.includes('Enter'), false);
  assert.deepEqual(keysB, ['Esc']);
});
