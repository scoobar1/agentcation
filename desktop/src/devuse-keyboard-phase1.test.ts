import assert from 'node:assert/strict';
import test from 'node:test';
import {
  askInApp,
  classifySensitiveActionConfirmation,
  extractTypedLineFromBuffer,
  isArabicLangId,
  isEnglishLangId,
  isNonIdempotentSubmitTarget,
  pasteText,
  pressKeys,
  runInIdeTerminal,
  splitTerminalCommands,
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

test('Master Plan Phase 1: splitTerminalCommands splits chained commands cleanly while preserving quotes and blocks', () => {
  assert.deepEqual(splitTerminalCommands('node --version; git --version'), [
    'node --version',
    'git --version',
  ]);
  assert.deepEqual(splitTerminalCommands('git status && git log -1\npwd'), [
    'git status',
    'git log -1',
    'pwd',
  ]);
  assert.deepEqual(splitTerminalCommands('echo "a; b && c"; ls'), [
    'echo "a; b && c"',
    'ls',
  ]);
  assert.deepEqual(splitTerminalCommands('Get-ChildItem | Where-Object { $_.Length -gt 0; $true }'), [
    'Get-ChildItem | Where-Object { $_.Length -gt 0; $true }',
  ]);
});

test('Master Plan Phase 1: runInIdeTerminal runs chained commands one by one and stops on failure', async () => {
  const executed: string[] = [];
  let lastTyped = '';
  const res = await runInIdeTerminal(
    'node --version; git --version',
    {},
    {
      skipVisibilityGate: true,
      getForegroundWindow: async () => ({ hwnd: 10, pid: 20, title: 'Visual Studio Code' }),
      getProcessNameByPid: async () => 'Code',
      getFocusedKeyboardLayout: async () => EN_US_LAYOUT,
      typeTextFn: async (text) => {
        lastTyped = text;
        executed.push(text);
        return { ok: true, mode: 'clipboard', summary: 'ok' };
      },
      readTypedLineFn: async () => lastTyped,
      pressKeysFn: async (k) => ({ ok: true, summary: k }),
    },
  );
  assert.equal(res.ok, true);
  assert.deepEqual(executed, ['node --version', 'git --version']);
});

test('Master Plan Phase 1: askInApp uses fast already-focused UIA path (0 vision locate calls), records timings, and shows replyText', async () => {
  let visionLocateCalls = 0;
  let capturedCount = 0;
  let boxValue = '';
  const res = await askInApp(
    { targetApp: 'ChatGPT', question: '2+2=?', submit: true, readReply: true },
    {
      skipVisibilityGate: true,
      openUrl: async () => ({ ok: true }),
      focusDesktopApp: async () => ({ ok: true, title: 'ChatGPT' }),
      focusInputViaUia: async () => true,
      typeQuestion: async () => ({ ok: true }),
      sendEnter: async () => ({ ok: true }),
      waitForStable: async () => undefined,
      readReplyViaDescribe: async () => ({ ok: true, summary: '4' }),
      assertRisky: () => undefined,
      inputFieldDeps: {
        inspectFocusedInput: async () => ({ found: true, alreadyFocused: true, value: boxValue }),
        readFocusedInputValue: async () => boxValue,
        typeTextFn: async (t) => {
          boxValue = t;
          return { ok: true, mode: 'clipboard', summary: 'ok' };
        },
        pressKeysFn: async (k) => {
          if (k === 'Enter') boxValue = '';
          return { ok: true, summary: k };
        },
        captureScreen: async () => {
          capturedCount += 1;
          return 'data:image/png;base64,STABLE_FRAME';
        },
        locateViaVision: async () => {
          visionLocateCalls += 1;
          return { ok: true, found: true, xNorm: 0.5, yNorm: 0.9, label: 'box' };
        },
        sleep: async () => undefined,
      },
    },
  );
  assert.equal(res.ok, true);
  assert.equal(res.verdict, 'VERIFIED');
  assert.equal(visionLocateCalls, 0, 'Fast UIA path must not call vision locate when input is already focused');
  assert.equal(res.replyText, '4');
  assert.match(res.summary, /4/);
  assert.ok(res.timings && typeof res.timings.totalMs === 'number');
  assert.equal(res.timings.fieldFocusedVia, 'already_focused');
  assert.ok(capturedCount >= 2, 'waitForReplyComplete should still poll screenshots to confirm reply finished');
});

test('Section 4: Posts & buttons policy (user exact text = no prompt, model-authored = confirm, delete/payment = always confirm, single-press)', () => {
  // User says "انشر" + exact literal text -> no extra prompt
  const userPost = classifySensitiveActionConfirmation({
    tool: 'click_on_screen',
    userPrompt: 'انشر بوست اهلا بالجميع',
    targetText: 'نشر',
    typedText: 'اهلا بالجميع',
  });
  assert.equal(userPost.requiresConfirmation, false);

  // Model-authored text -> must show text and wait for user yes
  const modelPost = classifySensitiveActionConfirmation({
    tool: 'click_on_screen',
    userPrompt: 'اكتب بوست عن الذكاء الاصطناعي وانشره',
    targetText: 'Publish',
    typedText: 'الذكاء الاصطناعي يغير المستقبل...',
    textAuthoredByModel: true,
  });
  assert.equal(modelPost.requiresConfirmation, true);
  assert.equal(modelPost.category, 'model_authored_text');

  // Delete and payment ALWAYS confirm even if explicitly requested
  const del = classifySensitiveActionConfirmation({
    tool: 'click_on_screen',
    userPrompt: 'احذف الحساب',
    targetText: 'Delete',
  });
  assert.equal(del.requiresConfirmation, true);
  assert.equal(del.category, 'delete');

  const pay = classifySensitiveActionConfirmation({
    tool: 'click_on_screen',
    userPrompt: 'ادفع دلوقتي',
    targetText: 'Pay now',
  });
  assert.equal(pay.requiresConfirmation, true);
  assert.equal(pay.category, 'payment');

  // Non-idempotent submit/publish targets detected for single-press guard
  assert.equal(isNonIdempotentSubmitTarget('Publish'), true);
  assert.equal(isNonIdempotentSubmitTarget('نشر'), true);
  assert.equal(isNonIdempotentSubmitTarget('Send'), true);
  assert.equal(isNonIdempotentSubmitTarget('Settings'), false);
});
