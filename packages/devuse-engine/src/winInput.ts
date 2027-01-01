/**
 * Centralized Win32 input & window helpers (user32.dll via static PowerShell -EncodedCommand).
 * Zero user-text interpolation: all targets/arguments are passed through env vars or typed arrays.
 */
import { escapeRegex } from './appText';
import { runInPsWorker } from './psWorker';

export interface ForegroundInfo {
  hwnd: number;
  pid: number;
  title: string;
}

async function runPsEncoded(script: string, env: Record<string, string> = {}, timeoutMs = 5000): Promise<string> {
  const envPrefix = Object.entries(env)
    .map(([k, v]) => `$env:${k}='${String(v).replace(/'/g, "''")}'`)
    .join('; ');
  const full = envPrefix ? `${envPrefix}; ${script}` : script;
  return runInPsWorker(full, timeoutMs);
}

const P_INVOKE_HEADER = '';

/** Press and release VK_LWIN (0x5B) via user32.dll. */
export async function pressWinKey(): Promise<void> {
  await runPsEncoded(
    `${P_INVOKE_HEADER} [DevuseWin.Native]::keybd_event(0x5B,0,0,0); [DevuseWin.Native]::keybd_event(0x5B,0,2,0)`,
  );
}

/** Inspect the current foreground window (HWND, PID, Title). */
export async function getForegroundWindowInfo(): Promise<ForegroundInfo | null> {
  try {
    const out = await runPsEncoded(
      `${P_INVOKE_HEADER} $h=[DevuseWin.Native]::GetForegroundWindow(); [uint32]$p=0; if($h -ne [IntPtr]::Zero){ [void][DevuseWin.Native]::GetWindowThreadProcessId($h,[ref]$p) }; $pr=if($p -gt 0){Get-Process -Id $p -ErrorAction SilentlyContinue}else{$null}; @{hwnd=[int64]$h;pid=[int]$p;title=if($pr){[string]$pr.MainWindowTitle}else{''}}|ConvertTo-Json -Compress`,
      {},
      6000,
    );
    if (!out) return null;
    const parsed = JSON.parse(out) as Partial<ForegroundInfo>;
    return {
      hwnd: typeof parsed.hwnd === 'number' ? parsed.hwnd : 0,
      pid: typeof parsed.pid === 'number' ? parsed.pid : 0,
      title: typeof parsed.title === 'string' ? parsed.title : '',
    };
  } catch {
    return null;
  }
}

/**
 * Bring an existing window matching procRegex or titleRegex to the foreground
 * and VERIFY via GetForegroundWindow that it actually became foreground.
 */
export async function ensureForeground(spec: {
  procRegex?: string;
  titleRegex?: string;
  pid?: number;
}): Promise<{ ok: boolean; pid?: number; title?: string; hwnd?: number }> {
  const script = [
    P_INVOKE_HEADER,
    '$procRe=$env:DEVUSE_FG_PROC; $titleRe=$env:DEVUSE_FG_TITLE; $wantPid=[int]$env:DEVUSE_FG_PID',
    '$target=$null',
    'if($wantPid -gt 0){ $target=Get-Process -Id $wantPid -ErrorAction SilentlyContinue | Where-Object {$_.MainWindowHandle -ne 0} | Select-Object -First 1 }',
    'if(-not $target){ $target=Get-Process -ErrorAction SilentlyContinue | Where-Object {$_.MainWindowHandle -ne 0 -and (($procRe -and $_.ProcessName -match $procRe) -or ($titleRe -and $_.MainWindowTitle -match $titleRe))} | Select-Object -First 1 }',
    'if(-not $target){ @{ok=$false;hwnd=0;pid=0}|ConvertTo-Json -Compress } else { $h=$target.MainWindowHandle; $fg=[DevuseWin.Native]::GetForegroundWindow(); [uint32]$fgPid=0; if($fg -ne [IntPtr]::Zero){ [void][DevuseWin.Native]::GetWindowThreadProcessId($fg,[ref]$fgPid) }; $ok=($fg -ne [IntPtr]::Zero -and $fgPid -gt 0 -and ($fg -eq $h -or $fgPid -eq $target.Id)); if(-not $ok){ [void][DevuseWin.Native]::AllowSetForegroundWindow(-1); [void][DevuseWin.Native]::ShowWindow($h, 9); $fgTid=0; if($fg -ne [IntPtr]::Zero){ [uint32]$tmp=0; $fgTid=[DevuseWin.Native]::GetWindowThreadProcessId($fg,[ref]$tmp) }; $curTid=[DevuseWin.Native]::GetCurrentThreadId(); if($fgTid -ne 0 -and $fgTid -ne $curTid){ [void][DevuseWin.Native]::AttachThreadInput($curTid,$fgTid,$true) }; [void][DevuseWin.Native]::SetForegroundWindow($h); if($fgTid -ne 0 -and $fgTid -ne $curTid){ [void][DevuseWin.Native]::AttachThreadInput($curTid,$fgTid,$false) }; Start-Sleep -Milliseconds 80; $fg=[DevuseWin.Native]::GetForegroundWindow(); [uint32]$fgPid=0; if($fg -ne [IntPtr]::Zero){ [void][DevuseWin.Native]::GetWindowThreadProcessId($fg,[ref]$fgPid) }; $ok=($fg -ne [IntPtr]::Zero -and $fgPid -gt 0 -and ($fg -eq $h -or $fgPid -eq $target.Id)) }; if(-not $ok){ [DevuseWin.Native]::keybd_event(0x12,0,0,0); [DevuseWin.Native]::keybd_event(0x12,0,2,0); [void][DevuseWin.Native]::SetForegroundWindow($h); Start-Sleep -Milliseconds 80; $fg=[DevuseWin.Native]::GetForegroundWindow(); [uint32]$fgPid=0; if($fg -ne [IntPtr]::Zero){ [void][DevuseWin.Native]::GetWindowThreadProcessId($fg,[ref]$fgPid) }; $ok=($fg -ne [IntPtr]::Zero -and $fgPid -gt 0 -and ($fg -eq $h -or $fgPid -eq $target.Id)) }; if(-not $ok){ [DevuseWin.Native]::SwitchToThisWindow($h, $true); Start-Sleep -Milliseconds 100; $fg=[DevuseWin.Native]::GetForegroundWindow(); [uint32]$fgPid=0; if($fg -ne [IntPtr]::Zero){ [void][DevuseWin.Native]::GetWindowThreadProcessId($fg,[ref]$fgPid) }; $ok=($fg -ne [IntPtr]::Zero -and $fgPid -gt 0 -and ($fg -eq $h -or $fgPid -eq $target.Id)) }; @{ok=$ok;pid=[int]$fgPid;title=$target.MainWindowTitle;hwnd=[int64]$fg}|ConvertTo-Json -Compress }',
  ].filter(Boolean).join('; ');

  try {
    const out = await runPsEncoded(
      script,
      {
        DEVUSE_FG_PROC: spec.procRegex ?? '',
        DEVUSE_FG_TITLE: spec.titleRegex ?? '',
        DEVUSE_FG_PID: String(spec.pid ?? 0),
      },
      8000,
    );
    if (!out) return { ok: false, hwnd: 0, pid: 0 };
    const parsed = JSON.parse(out) as { ok?: boolean; pid?: number; title?: string; hwnd?: number };
    const hwnd = typeof parsed.hwnd === 'number' ? parsed.hwnd : 0;
    const pid = typeof parsed.pid === 'number' ? parsed.pid : 0;
    return {
      ok: parsed.ok === true && hwnd !== 0 && pid > 0,
      pid,
      title: parsed.title,
      hwnd,
    };
  } catch {
    return { ok: false, hwnd: 0, pid: 0 };
  }
}

/**
 * Verify foreground window is non-zero (hwnd != 0, pid != 0), retrying once via
 * SW_RESTORE + AttachThreadInput + SetForegroundWindow if initial check is empty.
 */
export async function verifyForegroundWithRetry(
  getFg: () => Promise<ForegroundInfo | null>,
  retryFocus: () => Promise<{ ok: boolean; hwnd?: number; pid?: number; title?: string }>,
): Promise<{ ok: boolean; foregroundWindow: ForegroundInfo }> {
  const first = await getFg();
  if (first && first.hwnd !== 0 && first.pid > 0) {
    return { ok: true, foregroundWindow: first };
  }
  const retried = await retryFocus();
  const after = await getFg();
  if (after && after.hwnd !== 0 && after.pid > 0) {
    return { ok: true, foregroundWindow: after };
  }
  if (retried.ok && retried.hwnd && retried.hwnd !== 0 && retried.pid && retried.pid > 0) {
    return {
      ok: true,
      foregroundWindow: { hwnd: retried.hwnd, pid: retried.pid, title: retried.title ?? '' },
    };
  }
  return {
    ok: false,
    foregroundWindow: after ?? { hwnd: 0, pid: 0, title: '' },
  };
}

/** Validate and bound a window title regex (<= 80 chars, no nested quantifiers). */
export function sanitizeWindowTitleRegex(raw: string): string | null {
  const trimmed = (raw || '').trim();
  if (!trimmed || trimmed.length > 80) return null;
  if (/\([^)]*[+*][^)]*\)\s*[+*?]|\{[0-9,]+\}\s*[+*?]|[+*]\s*[+*?]/.test(trimmed)) return null;
  try {
    new RegExp(trimmed, 'i');
    return trimmed;
  } catch {
    return escapeRegex(trimmed);
  }
}

export interface WindowMatchInfo {
  pid: number;
  title: string;
}

export interface FocusWindowResult {
  ok: boolean;
  foreground: boolean;
  pid?: number;
  title?: string;
  reason?: 'invalid_regex' | 'not_found' | 'ambiguous' | 'foreground_blocked';
  matches: WindowMatchInfo[];
}

/**
 * Find windows matching `titleRegex`, restore if minimized, and focus.
 * Never launches anything; returns `ambiguous` when multiple windows match.
 */
export async function focusWindowByTitleRegex(
  titleRegex: string,
  procRegex?: string,
  deps?: {
    listWindows?: (re: string, procRe?: string) => Promise<WindowMatchInfo[]>;
    focusPid?: (pid: number) => Promise<{ ok: boolean; pid?: number; title?: string }>;
  },
): Promise<FocusWindowResult> {
  const safeRe = sanitizeWindowTitleRegex(titleRegex);
  if (!safeRe) {
    return { ok: false, foreground: false, reason: 'invalid_regex', matches: [] };
  }

  const listFn =
    deps?.listWindows ??
    (async (re: string, pRe?: string): Promise<WindowMatchInfo[]> => {
      const out = await runPsEncoded(
        '$re=$env:DEVUSE_WIN_RE; $pr=$env:DEVUSE_WIN_PROC; $m=@(Get-Process -ErrorAction SilentlyContinue | Where-Object {$_.MainWindowHandle -ne 0 -and $_.MainWindowTitle -match $re -and (-not $pr -or $_.ProcessName -match $pr)} | ForEach-Object {@{pid=[int]$_.Id;title=[string]$_.MainWindowTitle}}); @{items=$m}|ConvertTo-Json -Compress -Depth 3',
        { DEVUSE_WIN_RE: re, DEVUSE_WIN_PROC: pRe ?? '' },
        5000,
      );
      if (!out) return [];
      try {
        const parsed = JSON.parse(out) as { items?: WindowMatchInfo[] };
        return Array.isArray(parsed.items) ? parsed.items : [];
      } catch {
        return [];
      }
    });

  const matches = await listFn(safeRe, procRegex);
  if (matches.length === 0) {
    return { ok: false, foreground: false, reason: 'not_found', matches: [] };
  }
  if (matches.length > 1) {
    return { ok: false, foreground: false, reason: 'ambiguous', matches };
  }

  const target = matches[0];
  const focusFn = deps?.focusPid ?? ((pid: number) => ensureForeground({ pid }));
  const fg = await focusFn(target.pid);
  return {
    ok: true,
    foreground: fg.ok,
    pid: target.pid,
    title: target.title,
    reason: fg.ok ? undefined : 'foreground_blocked',
    matches,
  };
}

export interface KeyboardLayoutInfo {
  hwnd: number;
  focusHwnd: number;
  threadId: number;
  /** Unsigned 32-bit HKL formatted as 0xXXXXXXXX (e.g. "0x04090409", "0x04010C01"). */
  hklHex: string;
  /** Raw signed 64-bit HKL integer value for PostMessage lParam. */
  hklInt64: number;
  /** Low 16-bit LANGID (e.g. 0x0409 en-US, 0x0C01 ar-EG). */
  langId: number;
  /** Primary language ID (langId & 0x3FF; 0x09 = English, 0x01 = Arabic). */
  primaryLangId: number;
  isEnglish: boolean;
  isArabic: boolean;
}

export function isEnglishLangId(langId: number): boolean {
  return (langId & 0x3ff) === 0x09;
}

export function isArabicLangId(langId: number): boolean {
  return (langId & 0x3ff) === 0x01;
}

/**
 * Detect the focused window's active keyboard layout using GetForegroundWindow +
 * GetGUIThreadInfo (hwndFocus) + GetKeyboardLayout, avoiding 64-bit IntPtr overflow.
 */
export async function getFocusedKeyboardLayoutInfo(): Promise<KeyboardLayoutInfo | null> {
  const script = [
    '$fg=[DevuseWin.Native]::GetForegroundWindow();',
    'if($fg -eq [IntPtr]::Zero){ @{ok=$false}|ConvertTo-Json -Compress } else {',
    '  [uint32]$fgPid=0;',
    '  $fgTid=[DevuseWin.Native]::GetWindowThreadProcessId($fg,[ref]$fgPid);',
    '  $focusHwnd=$fg; $tid=$fgTid;',
    '  try {',
    '    $gti=New-Object DevuseWin.Native+GUITHREADINFO;',
    '    $gti.cbSize=[System.Runtime.InteropServices.Marshal]::SizeOf($gti);',
    '    if($fgTid -ne 0 -and [DevuseWin.Native]::GetGUIThreadInfo($fgTid,[ref]$gti) -and $gti.hwndFocus -ne [IntPtr]::Zero){',
    '      $focusHwnd=$gti.hwndFocus;',
    '      [uint32]$fp=0;',
    '      $ft=[DevuseWin.Native]::GetWindowThreadProcessId($focusHwnd,[ref]$fp);',
    '      if($ft -ne 0){ $tid=$ft }',
    '    }',
    '  } catch {}',
    '  $hkl=[DevuseWin.Native]::GetKeyboardLayout($tid);',
    '  if($hkl -eq [IntPtr]::Zero -and $fgTid -ne 0){ $hkl=[DevuseWin.Native]::GetKeyboardLayout($fgTid) }',
    '  $v=$hkl.ToInt64();',
    '  $u32=$v -band 0xFFFFFFFF;',
    '  $langId=[int]($v -band 0xFFFF);',
    '  @{ok=$true;hwnd=[int64]$fg.ToInt64();focusHwnd=[int64]$focusHwnd.ToInt64();threadId=[int]$tid;hklHex=("0x{0:X8}" -f $u32);hklInt64=$v;langId=$langId}|ConvertTo-Json -Compress',
    '}',
  ].join(' ');
  try {
    const out = await runPsEncoded(script, {}, 4000);
    if (!out) return null;
    const parsed = JSON.parse(out) as {
      ok?: boolean;
      hwnd?: number;
      focusHwnd?: number;
      threadId?: number;
      hklHex?: string;
      hklInt64?: number;
      langId?: number;
    };
    if (!parsed.ok || typeof parsed.langId !== 'number') return null;
    const langId = parsed.langId & 0xffff;
    const primaryLangId = langId & 0x3ff;
    return {
      hwnd: typeof parsed.hwnd === 'number' ? parsed.hwnd : 0,
      focusHwnd: typeof parsed.focusHwnd === 'number' ? parsed.focusHwnd : 0,
      threadId: typeof parsed.threadId === 'number' ? parsed.threadId : 0,
      hklHex: typeof parsed.hklHex === 'string' ? parsed.hklHex : `0x${(langId).toString(16).padStart(8, '0').toUpperCase()}`,
      hklInt64: typeof parsed.hklInt64 === 'number' ? parsed.hklInt64 : langId,
      langId,
      primaryLangId,
      isEnglish: isEnglishLangId(langId),
      isArabic: isArabicLangId(langId),
    };
  } catch {
    return null;
  }
}

/** Return the low 16-bit LANGID of the foreground window's keyboard layout (e.g. 0x0409 for en-US). */
export async function getForegroundKeyboardLayout(): Promise<number> {
  const info = await getFocusedKeyboardLayoutInfo();
  return info?.langId ?? 0;
}

/** List installed Windows keyboard layouts (HKLs). */
export async function listInstalledKeyboardLayouts(): Promise<Array<{ hklHex: string; hklInt64: number; langId: number; isEnglish: boolean; isArabic: boolean }>> {
  const script = [
    '$n=[DevuseWin.Native]::GetKeyboardLayoutList(0,$null);',
    'if($n -le 0){ @{items=@()}|ConvertTo-Json -Compress } else {',
    '  $arr=New-Object IntPtr[] $n;',
    '  [void][DevuseWin.Native]::GetKeyboardLayoutList($n,$arr);',
    '  $items=@();',
    '  foreach($h in $arr){ $v=$h.ToInt64(); $u32=$v -band 0xFFFFFFFF; $lid=[int]($v -band 0xFFFF); $items+=@{hklHex=("0x{0:X8}" -f $u32);hklInt64=$v;langId=$lid} };',
    '  @{items=$items}|ConvertTo-Json -Compress -Depth 3',
    '}',
  ].join(' ');
  try {
    const out = await runPsEncoded(script, {}, 4000);
    if (!out) return [];
    const parsed = JSON.parse(out) as { items?: Array<{ hklHex?: string; hklInt64?: number; langId?: number }> };
    return (parsed.items ?? [])
      .filter((x) => typeof x.langId === 'number' && typeof x.hklHex === 'string')
      .map((x) => {
        const langId = (x.langId as number) & 0xffff;
        return {
          hklHex: x.hklHex as string,
          hklInt64: typeof x.hklInt64 === 'number' ? x.hklInt64 : langId,
          langId,
          isEnglish: isEnglishLangId(langId),
          isArabic: isArabicLangId(langId),
        };
      });
  } catch {
    return [];
  }
}

/** Find an installed English HKL (preferring en-US 0x0409), or load 00000409 on demand. */
export async function findEnglishKeyboardLayoutHkl(): Promise<{ hklHex: string; hklInt64: number; langId: number } | null> {
  const layouts = await listInstalledKeyboardLayouts();
  const enUs = layouts.find((l) => l.langId === 0x0409);
  if (enUs) return enUs;
  const anyEn = layouts.find((l) => l.isEnglish);
  if (anyEn) return anyEn;
  try {
    const out = await runPsEncoded(
      '$h=[DevuseWin.Native]::LoadKeyboardLayout("00000409",0); $v=$h.ToInt64(); $u32=$v -band 0xFFFFFFFF; $lid=[int]($v -band 0xFFFF); @{hklHex=("0x{0:X8}" -f $u32);hklInt64=$v;langId=$lid}|ConvertTo-Json -Compress',
      {},
      4000,
    );
    const parsed = JSON.parse(out || '{}') as { hklHex?: string; hklInt64?: number; langId?: number };
    if (parsed.hklHex && typeof parsed.langId === 'number') {
      return {
        hklHex: parsed.hklHex,
        hklInt64: typeof parsed.hklInt64 === 'number' ? parsed.hklInt64 : 0x04090409,
        langId: parsed.langId & 0xffff,
      };
    }
  } catch {
    // ignore
  }
  return { hklHex: '0x04090409', hklInt64: 0x04090409, langId: 0x0409 };
}

export async function toggleKeyboardLayoutAltShift(): Promise<void> {
  await runPsEncoded(
    `${P_INVOKE_HEADER} [DevuseWin.Native]::keybd_event(0xA4,0,0,0); [DevuseWin.Native]::keybd_event(0xA0,0,0,0); Start-Sleep -Milliseconds 60; [DevuseWin.Native]::keybd_event(0xA0,0,2,0); [DevuseWin.Native]::keybd_event(0xA4,0,2,0)`,
  );
}

/**
 * Switch the focused window's keyboard layout deterministically to `targetHklInt64`
 * via WM_INPUTLANGCHANGEREQUEST (0x0050) without pressing Alt+Shift (avoiding menu focus theft).
 * Verifies the switch via GetKeyboardLayout, and only falls back to Alt+Shift cycling if
 * the target window ignores WM_INPUTLANGCHANGEREQUEST.
 */
export async function setFocusedWindowKeyboardLayout(
  targetHklInt64: number,
  targetLangId: number,
  hwndOverride?: number,
): Promise<{ ok: boolean; method: 'already' | 'wm_inputlangchangerequest' | 'alt_shift_fallback' | 'failed'; after: KeyboardLayoutInfo | null }> {
  const before = await getFocusedKeyboardLayoutInfo();
  if (before && (before.langId === targetLangId || (isEnglishLangId(targetLangId) && before.isEnglish))) {
    return { ok: true, method: 'already', after: before };
  }

  const primaryHwnd = hwndOverride && hwndOverride !== 0 ? hwndOverride : (before?.hwnd ?? 0);
  const focusHwnd = before?.focusHwnd && before.focusHwnd !== primaryHwnd ? before.focusHwnd : 0;

  if (primaryHwnd !== 0) {
    const script = [
      `$h1=[IntPtr]::new([int64]${Math.trunc(primaryHwnd)});`,
      `$h2=[IntPtr]::new([int64]${Math.trunc(focusHwnd)});`,
      `$lparam=[IntPtr]::new([int64]${Math.trunc(targetHklInt64)});`,
      '[void][DevuseWin.Native]::PostMessage($h1, 0x0050, [IntPtr]::Zero, $lparam);',
      'if($h2 -ne [IntPtr]::Zero){ [void][DevuseWin.Native]::PostMessage($h2, 0x0050, [IntPtr]::Zero, $lparam) }',
    ].join(' ');
    await runPsEncoded(script, {}, 4000).catch(() => '');

    for (let i = 0; i < 6; i += 1) {
      await new Promise((r) => setTimeout(r, 45));
      const cur = await getFocusedKeyboardLayoutInfo();
      if (cur && (cur.langId === targetLangId || (isEnglishLangId(targetLangId) && cur.isEnglish))) {
        return { ok: true, method: 'wm_inputlangchangerequest', after: cur };
      }
    }
  }

  // Fallback for windows that ignore WM_INPUTLANGCHANGEREQUEST (e.g. some UWP/console hosts)
  for (let attempt = 0; attempt < 4; attempt += 1) {
    await toggleKeyboardLayoutAltShift().catch(() => undefined);
    await new Promise((r) => setTimeout(r, 140));
    const cur = await getFocusedKeyboardLayoutInfo();
    if (cur && (cur.langId === targetLangId || (isEnglishLangId(targetLangId) && cur.isEnglish))) {
      return { ok: true, method: 'alt_shift_fallback', after: cur };
    }
  }

  const finalInfo = await getFocusedKeyboardLayoutInfo();
  return { ok: false, method: 'failed', after: finalInfo };
}

/**
 * Detect the focused window's keyboard layout; if not English, switch to English
 * (via WM_INPUTLANGCHANGEREQUEST with verified fallback), run `fn()`, and always
 * restore the user's original layout afterwards.
 */
export async function withEnglishKeyboard<T>(fn: () => Promise<T>): Promise<T> {
  let initial: KeyboardLayoutInfo | null = null;
  let switched = false;
  try {
    initial = await getFocusedKeyboardLayoutInfo();
    if (initial && initial.langId !== 0 && !initial.isEnglish) {
      const en = await findEnglishKeyboardLayoutHkl();
      if (en) {
        const res = await setFocusedWindowKeyboardLayout(en.hklInt64, en.langId, initial.hwnd);
        switched = res.ok && res.method !== 'already';
      }
    }
  } catch {
    // best-effort; proceed
  }
  try {
    return await fn();
  } finally {
    if (switched && initial && !initial.isEnglish) {
      await setFocusedWindowKeyboardLayout(initial.hklInt64, initial.langId, initial.hwnd).catch(() => undefined);
    }
  }
}

export interface ArrangeWindowsResult {
  ok: boolean;
  arrangedCount: number;
  titles: string[];
  summary: string;
}

const APP_HINT_PATTERNS: Record<string, string> = {
  vscode: 'Code|Visual Studio Code',
  'vs code': 'Code|Visual Studio Code',
  code: 'Code|Visual Studio Code',
  chrome: 'chrome|Google Chrome',
  'google chrome': 'chrome|Google Chrome',
  cursor: 'Cursor',
  notepad: 'notepad|Notepad',
  word: 'WINWORD|Word',
  excel: 'EXCEL|Excel',
  edge: 'msedge|Edge',
  discord: 'Discord',
  spotify: 'Spotify',
  whatsapp: 'WhatsApp',
};

function hintToWindowRegex(rawHint: string): string {
  const norm = rawHint.trim().toLowerCase();
  if (APP_HINT_PATTERNS[norm]) return APP_HINT_PATTERNS[norm];
  return escapeRegex(rawHint.trim());
}

/**
 * Bring the topmost visible user application window in true Win32 Z-order
 * (excluding Agentication/shell/taskbar/minimized windows) to the foreground
 * so pressKeys / typeText always target the exact app the user was looking at.
 */
export async function ensureAnyVisibleAppForeground(): Promise<ForegroundInfo | null> {
  const script = [
    '$exclude="^(TextInputHost|ApplicationFrameHost|SystemSettings|ShellExperienceHost|SearchHost|StartMenuExperienceHost|explorer|Taskmgr|Agentication|electron|powershell|pwsh|conhost|cmd)$"',
    '$h=[DevuseWin.Native]::GetTopWindow([IntPtr]::Zero)',
    '$found=$null',
    '$guard=0',
    'while($h -ne [IntPtr]::Zero -and $guard -lt 250){ $guard++; if([DevuseWin.Native]::IsWindowVisible($h) -and -not [DevuseWin.Native]::IsIconic($h)){ [uint32]$p=0; [void][DevuseWin.Native]::GetWindowThreadProcessId($h,[ref]$p); if($p -gt 0){ $pr=Get-Process -Id $p -ErrorAction SilentlyContinue; if($pr -and $pr.MainWindowTitle -and $pr.ProcessName -notmatch $exclude){ $found=@{hwnd=$h;pid=[int]$p;title=[string]$pr.MainWindowTitle}; break } } }; $h=[DevuseWin.Native]::GetWindow($h, 2) }',
    'if(-not $found){ @{hwnd=0;pid=0;title=""}|ConvertTo-Json -Compress } else { [void][DevuseWin.Native]::AllowSetForegroundWindow(-1); [void][DevuseWin.Native]::SetForegroundWindow($found.hwnd); Start-Sleep -Milliseconds 100; @{hwnd=[int64]$found.hwnd;pid=$found.pid;title=$found.title}|ConvertTo-Json -Compress }',
  ].join('; ');
  try {
    const out = await runPsEncoded(script, {}, 5000);
    if (!out) return null;
    const parsed = JSON.parse(out) as Partial<ForegroundInfo>;
    if (typeof parsed.hwnd === 'number' && parsed.hwnd !== 0 && typeof parsed.pid === 'number' && parsed.pid > 0) {
      return { hwnd: parsed.hwnd, pid: parsed.pid, title: String(parsed.title ?? '') };
    }
    return null;
  } catch {
    return null;
  }
}

export interface WindowPlacementSlot {
  app: string;
  position: 'left' | 'right' | 'top' | 'bottom';
}

/**
 * Tile 2..4 top-level app windows cleanly side-by-side (or 2x2 grid for 4),
 * or apply explicit positions (e.g. [{ app: 'cursor', position: 'right' }, { app: 'chrome', position: 'left' }]).
 * Restores minimized windows and maps common aliases (e.g. vscode -> Code|Visual Studio Code).
 */
export async function arrangeWindowsSideBySide(
  appHints: string[] = [],
  placements?: WindowPlacementSlot[],
): Promise<ArrangeWindowsResult> {
  if (placements && placements.length > 0) {
    const safePairs = placements
      .slice(0, 4)
      .map((p) => `${hintToWindowRegex(p.app)}:::${p.position}`);
    const posScript = [
      'Add-Type -AssemblyName System.Windows.Forms -ErrorAction SilentlyContinue',
      '$wa=[System.Windows.Forms.Screen]::PrimaryScreen.WorkingArea',
      '$pairs=$env:DEVUSE_POS_PAIRS -split "\\|\\|\\|"',
      '$exclude="^(TextInputHost|ApplicationFrameHost|SystemSettings|ShellExperienceHost|SearchHost|StartMenuExperienceHost|explorer|Taskmgr|Agentication|electron|powershell|pwsh|conhost|cmd)$"',
      '$all=@(Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 -and $_.MainWindowTitle -and $_.ProcessName -notmatch $exclude })',
      '$titles=@(); [void][DevuseWin.Native]::AllowSetForegroundWindow(-1)',
      'foreach($pair in $pairs){ $parts=$pair -split ":::"; $re=$parts[0]; $pos=$parts[1]; $w=$all | Where-Object { $_.ProcessName -match $re -or $_.MainWindowTitle -match $re } | Select-Object -First 1; if($w){ $h=$w.MainWindowHandle; [void][DevuseWin.Native]::ShowWindow($h, 9); Start-Sleep -Milliseconds 60; $hw=[int][Math]::Floor($wa.Width/2); $hh=[int][Math]::Floor($wa.Height/2); if($pos -eq "left"){ [void][DevuseWin.Native]::MoveWindow($h,$wa.X,$wa.Y,$hw,$wa.Height,$true) } elseif($pos -eq "right"){ [void][DevuseWin.Native]::MoveWindow($h,$wa.X+$hw,$wa.Y,$hw,$wa.Height,$true) } elseif($pos -eq "top"){ [void][DevuseWin.Native]::MoveWindow($h,$wa.X,$wa.Y,$wa.Width,$hh,$true) } else { [void][DevuseWin.Native]::MoveWindow($h,$wa.X,$wa.Y+$hh,$wa.Width,$hh,$true) }; [void][DevuseWin.Native]::SetForegroundWindow($h); $titles+=[string]$w.MainWindowTitle } }',
      '@{ok=($titles.Count -gt 0);arrangedCount=$titles.Count;titles=$titles}|ConvertTo-Json -Compress',
    ].join('; ');
    try {
      const out = await runPsEncoded(posScript, { DEVUSE_POS_PAIRS: safePairs.join('|||') }, 7000);
      if (out) {
        const parsed = JSON.parse(out) as { ok?: boolean; arrangedCount?: number; titles?: string[] };
        const count = typeof parsed.arrangedCount === 'number' ? parsed.arrangedCount : 0;
        const titles = Array.isArray(parsed.titles) ? parsed.titles.map(String) : [];
        return {
          ok: parsed.ok === true && count > 0,
          arrangedCount: count,
          titles,
          summary:
            parsed.ok === true && count > 0
              ? `تم وضع ${count} نوافذ في مواقعها المطلوبة على الشاشة.`
              : 'تعذر العثور على النوافذ المطلوبة لترتيبها.',
        };
      }
    } catch {
      return { ok: false, arrangedCount: 0, titles: [], summary: 'حدث خطأ أثناء ترتيب النوافذ.' };
    }
  }

  const safeHints = appHints
    .map((h) => h.trim())
    .filter((h) => h.length > 0 && h.length <= 60)
    .slice(0, 4)
    .map((h) => hintToWindowRegex(h));

  const script = [
    'Add-Type -AssemblyName System.Windows.Forms -ErrorAction SilentlyContinue',
    '$wa=[System.Windows.Forms.Screen]::PrimaryScreen.WorkingArea',
    '$hintsRaw=$env:DEVUSE_TILE_HINTS',
    '$hints=if($hintsRaw){$hintsRaw -split "\\|\\|\\|"}else{@()}',
    '$exclude="^(TextInputHost|ApplicationFrameHost|SystemSettings|ShellExperienceHost|SearchHost|StartMenuExperienceHost|explorer|Taskmgr|Agentication|electron|powershell|pwsh|conhost|cmd)$"',
    '$all=@(Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 -and $_.MainWindowTitle -and $_.ProcessName -notmatch $exclude })',
    '$picked=@()',
    '$seenHwnd=@{}',
    'if($hints.Count -gt 0){ foreach($h in $hints){ $m=$all | Where-Object { -not $seenHwnd.ContainsKey([string]$_.MainWindowHandle) -and ($_.ProcessName -match $h -or $_.MainWindowTitle -match $h) } | Select-Object -First 1; if($m){ $picked+=$m; $seenHwnd[[string]$m.MainWindowHandle]=$true } } }',
    'if($picked.Count -lt 2){ foreach($w in $all){ if($picked.Count -ge 2){ break }; if(-not $seenHwnd.ContainsKey([string]$w.MainWindowHandle)){ $picked+=$w; $seenHwnd[[string]$w.MainWindowHandle]=$true } } }',
    '$n=[Math]::Min($picked.Count, 4)',
    'if($n -lt 2){ @{ok=$false;arrangedCount=$n;titles=@($picked | ForEach-Object {$_.MainWindowTitle})}|ConvertTo-Json -Compress } else { $titles=@(); [void][DevuseWin.Native]::AllowSetForegroundWindow(-1); for($i=0; $i -lt $n; $i++){ $w=$picked[$i]; $h=$w.MainWindowHandle; [void][DevuseWin.Native]::ShowWindow($h, 9); Start-Sleep -Milliseconds 60; if($n -eq 4){ $cols=2; $rows=2; $col=$i % 2; $row=[int][Math]::Floor($i / 2); $cw=[int][Math]::Floor($wa.Width / $cols); $ch=[int][Math]::Floor($wa.Height / $rows); $x=$wa.X + ($col * $cw); $y=$wa.Y + ($row * $ch) } else { $cw=[int][Math]::Floor($wa.Width / $n); $ch=$wa.Height; $x=$wa.X + ($i * $cw); $y=$wa.Y }; [void][DevuseWin.Native]::MoveWindow($h, $x, $y, $cw, $ch, $true); [void][DevuseWin.Native]::SetForegroundWindow($h); $titles+=[string]$w.MainWindowTitle }; @{ok=$true;arrangedCount=$n;titles=$titles}|ConvertTo-Json -Compress }',
  ].join('; ');

  try {
    const out = await runPsEncoded(
      script,
      { DEVUSE_TILE_HINTS: safeHints.join('|||') },
      7000,
    );
    if (!out) {
      return {
        ok: false,
        arrangedCount: 0,
        titles: [],
        summary: 'تعذر ترتيب النوافذ على الشاشة.',
      };
    }
    const parsed = JSON.parse(out) as {
      ok?: boolean;
      arrangedCount?: number;
      titles?: string[];
    };
    const count = typeof parsed.arrangedCount === 'number' ? parsed.arrangedCount : 0;
    const titles = Array.isArray(parsed.titles) ? parsed.titles.map(String) : [];
    const ok = parsed.ok === true && count >= 2;
    return {
      ok,
      arrangedCount: count,
      titles,
      summary: ok
        ? `تم تنظيم ${count} نوافذ جنب بعض على الشاشة.`
        : 'محتاج على الأقل نافذتين مفتوحتين عشان أرتبهم جنب بعض.',
    };
  } catch {
    return {
      ok: false,
      arrangedCount: 0,
      titles: [],
      summary: 'حدث خطأ أثناء ترتيب النوافذ.',
    };
  }
}

export interface WaitForWindowResult {
  ok: boolean;
  title?: string;
  elapsedMs: number;
}

/**
 * Poll every `pollMs` until a visible window matching `appHint` exists and becomes foreground
 * (or until `timeoutMs` / `signal` abort). Much faster and more reliable than blind sleeps.
 */
export async function waitForWindowReady(
  appHint: string,
  timeoutMs = 8000,
  pollMs = 350,
  signal?: AbortSignal,
): Promise<WaitForWindowResult> {
  const started = Date.now();
  const safeHint = sanitizeWindowTitleRegex(appHint);
  if (!safeHint) {
    return { ok: false, elapsedMs: 0 };
  }
  const clampedTimeout = Math.max(500, Math.min(20_000, timeoutMs));

  while (Date.now() - started < clampedTimeout) {
    if (signal?.aborted) {
      return { ok: false, elapsedMs: Date.now() - started };
    }
    const fg = await ensureForeground({ procRegex: safeHint, titleRegex: safeHint });
    if (fg.ok) {
      return { ok: true, title: fg.title, elapsedMs: Date.now() - started };
    }
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, pollMs);
      signal?.addEventListener(
        'abort',
        () => {
          clearTimeout(timer);
          resolve();
        },
        { once: true },
      );
    });
  }
  return { ok: false, elapsedMs: Date.now() - started };
}

/**
 * Maximize the matching window (or the current foreground window if no hint is given)
 * using Win32 ShowWindow(SW_MAXIMIZE = 3) so apps like Chrome/Figma/VS Code/Cursor
 * show all UI elements clearly for vision and interaction.
 */
export async function maximizeWindow(
  appHint?: string,
): Promise<{ ok: boolean; title?: string }> {
  const safeHint = appHint ? sanitizeWindowTitleRegex(appHint) ?? '' : '';
  const script = [
    '$hint=$env:DEVUSE_MAX_HINT',
    '$h=[IntPtr]::Zero; $title=""',
    'if($hint){ $t=Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 -and ($_.ProcessName -match $hint -or $_.MainWindowTitle -match $hint) } | Select-Object -First 1; if($t){ $h=$t.MainWindowHandle; $title=[string]$t.MainWindowTitle } }',
    'if($h -eq [IntPtr]::Zero){ $h=[DevuseWin.Native]::GetForegroundWindow(); [uint32]$p=0; if($h -ne [IntPtr]::Zero){ [void][DevuseWin.Native]::GetWindowThreadProcessId($h,[ref]$p); $pr=if($p -gt 0){Get-Process -Id $p -ErrorAction SilentlyContinue}else{$null}; if($pr){ $title=[string]$pr.MainWindowTitle } } }',
    'if($h -eq [IntPtr]::Zero){ @{ok=$false;title=""}|ConvertTo-Json -Compress } else { [void][DevuseWin.Native]::ShowWindow($h, 3); [void][DevuseWin.Native]::SetForegroundWindow($h); @{ok=$true;title=$title}|ConvertTo-Json -Compress }',
  ].join('; ');

  try {
    const out = await runPsEncoded(script, { DEVUSE_MAX_HINT: safeHint }, 5000);
    if (!out) return { ok: false };
    const parsed = JSON.parse(out) as { ok?: boolean; title?: string };
    return { ok: parsed.ok === true, title: parsed.title };
  } catch {
    return { ok: false };
  }
}
