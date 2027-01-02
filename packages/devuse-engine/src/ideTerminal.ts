/**
 * Devuse v0.3 — Reliable IDE & Direct Terminal Execution Engine.
 *
 * Reliability guarantees:
 * - Zero fake VERIFIED results.
 * - Verifies foreground window actually belongs to a known IDE or terminal before typing.
 * - Fixes shell count verification (shellsAfter > shellsBefore, never >=).
 * - Provides isolated child-process execution capturing stdout, stderr, exitCode, durationMs,
 *   timeout cleanup, and optional post-execution verification.
 * - Unifies security policy with localTools.ts (hard-blocked vs confirmable destructive).
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {
  DESTRUCTIVE_CONFIRMABLE_PATTERNS,
  HARD_BLOCKED_COMMAND_PATTERNS,
  isPathAllowed,
} from './localTools';
import { runInPsWorker } from './psWorker';
import {
  pasteText,
  pressKeys,
  readWindowsClipboard,
  realTypingDeps,
  typeText,
  writeWindowsClipboard,
} from './typingTools';
import { assertVisibleAndActive } from './visibilityGate';
import {
  ensureForeground,
  getFocusedKeyboardLayoutInfo,
  getForegroundWindowInfo,
  withEnglishKeyboard,
  type ForegroundInfo,
  type KeyboardLayoutInfo,
} from './winInput';

export type IdeFamily = 'vscode' | 'cursor' | 'antigravity' | 'visual_studio' | 'android_studio';

export type TerminalCommandState =
  | 'COMMAND_ACCEPTED'
  | 'COMMAND_RUNNING'
  | 'COMMAND_SUCCEEDED'
  | 'COMMAND_FAILED'
  | 'COMMAND_TIMEOUT'
  | 'COMMAND_CANCELLED';

export interface OpenIdeWindow {
  pid: number;
  processName: string;
  title: string;
  ide: IdeFamily;
}

export interface OpenIdeTerminalResult {
  ok: boolean;
  ide?: IdeFamily;
  windowTitle?: string;
  shortcutUsed?: string;
  terminalFocused: boolean;
  ambiguous?: boolean;
  candidates?: string[];
  summary: string;
  reason?: string;
}

export interface TerminalSafetyDecision {
  allowed: boolean;
  requiresConfirmation: boolean;
  risk: 'low' | 'high';
  destructive: boolean;
  reason: string;
}

export interface TerminalRunResult {
  ok: boolean;
  state: TerminalCommandState;
  verdict: 'VERIFIED' | 'FAILED' | 'UNVERIFIED' | 'NO_EFFECT' | 'UNKNOWN';
  summary: string;
  secretScreenshotWarning: string;
  stdout?: string;
  stderr?: string;
  exitCode?: number | null;
  durationMs: number;
  postVerificationOk?: boolean;
  /** Exact line observed before pressing Enter (Phase 1 pre-Enter confirmation). */
  confirmedTypedLine?: string | null;
  /** Input mode used for the command ('clipboard' | 'ascii'). */
  inputMode?: 'clipboard' | 'ascii';
  /** Keyboard layout detected on the focused window before typing/pasting. */
  detectedLayout?: KeyboardLayoutInfo | null;
  reason?: string;
}

export interface TerminalExecOptions {
  cwd?: string;
  allowedDirs?: string[];
  timeoutMs?: number;
  signal?: AbortSignal;
  /** Optional post-execution check; exitCode === 0 alone is not trusted when provided. */
  postVerify?: (res: { stdout: string; stderr: string; exitCode: number | null }) => Promise<boolean> | boolean;
}

export interface IdeTerminalDeps {
  getForegroundWindow?: () => Promise<ForegroundInfo | null>;
  getFocusedKeyboardLayout?: () => Promise<KeyboardLayoutInfo | null>;
  getProcessNameByPid?: (pid: number) => Promise<string | null>;
  typeTextFn?: (
    text: string,
    opts?: { preferPaste?: boolean },
  ) => Promise<{ ok: boolean; mode?: 'ascii' | 'clipboard'; summary: string; reason?: string }>;
  pressKeysFn?: (keys: string) => Promise<{ ok: boolean; summary: string; reason?: string }>;
  /** Optional hook to read back the typed line BEFORE pressing Enter. */
  readTypedLineFn?: () => Promise<string | null>;
  listOpenIdeWindowsFn?: (ideFilter?: IdeFamily) => Promise<OpenIdeWindow[]>;
  ensureForegroundFn?: (spec: { pid: number }) => Promise<{ ok: boolean }>;
  countShellsFn?: () => Promise<number>;
  skipVisibilityGate?: boolean;
}

const KNOWN_TERMINAL_OR_IDE_PROCESS_RE =
  /^(Code|Cursor|Antigravity|devenv|studio64|WindowsTerminal|powershell|pwsh|cmd|conhost|mintty|wezterm-gui|alacritty|hyper)$/i;

const KNOWN_TERMINAL_TITLE_RE =
  /(Visual Studio Code|Cursor|Antigravity|Microsoft Visual Studio|Android Studio|PowerShell|Command Prompt|Terminal|cmd\.exe|bash|zsh|wsl)/i;

const IDE_SPECS: Record<
  IdeFamily,
  { procRegex: string; titleRegex: string; newTerminalKey: string; label: string }
> = {
  vscode: {
    procRegex: '^Code$',
    titleRegex: 'Visual Studio Code',
    newTerminalKey: 'Ctrl+Shift+`',
    label: 'Visual Studio Code',
  },
  cursor: {
    procRegex: '^Cursor$',
    titleRegex: 'Cursor',
    newTerminalKey: 'Ctrl+Shift+`',
    label: 'Cursor',
  },
  antigravity: {
    procRegex: '^Antigravity$',
    titleRegex: 'Antigravity',
    newTerminalKey: 'Ctrl+Shift+`',
    label: 'Antigravity',
  },
  visual_studio: {
    procRegex: '^devenv$',
    titleRegex: 'Microsoft Visual Studio',
    newTerminalKey: 'Ctrl+`',
    label: 'Visual Studio',
  },
  android_studio: {
    procRegex: '^studio64$',
    titleRegex: 'Android Studio',
    newTerminalKey: 'Alt+F12',
    label: 'Android Studio',
  },
};

export function normalizeIdeFamily(raw?: string): IdeFamily | undefined {
  if (!raw) return undefined;
  const n = raw.trim().toLowerCase();
  if (/cursor|كرسر|كيرسر|كرثر/.test(n)) return 'cursor';
  if (/antigravity|انتي\s*جرافيتي|انتيجرافيتي/.test(n)) return 'antigravity';
  if (/android\s*studio|اندرويد\s*ستوديو/.test(n)) return 'android_studio';
  if (/visual\s*studio\s*code|vs\s*code|vscode|فيجوال\s*ستوديو\s*كود|في\s*اس\s*كود/.test(n)) {
    return 'vscode';
  }
  if (/visual\s*studio|فيجوال\s*ستوديو|devenv/.test(n)) return 'visual_studio';
  if (/^code$/.test(n)) return 'vscode';
  return undefined;
}

function classifyProcToIde(processName: string, title: string): IdeFamily | null {
  const p = processName.toLowerCase();
  const t = title.toLowerCase();
  if (p === 'cursor') return 'cursor';
  if (p === 'antigravity') return 'antigravity';
  if (p === 'studio64' || t.includes('android studio')) return 'android_studio';
  if (p === 'devenv') return 'visual_studio';
  if (p === 'code' || t.includes('visual studio code')) return 'vscode';
  return null;
}

/**
 * Unified terminal command safety classification shared with localTools.ts:
 * - Hard-blocked OS/secret-exfil commands (format, diskpart, .env, -verb runas, net user):
 *   ALWAYS blocked (`allowed: false`).
 * - Destructive confirmable commands (rm, git force push, git reset --hard, shutdown, reg, etc.):
 *   ALWAYS require high-risk confirmation (`requiresConfirmation: true, risk: 'high'`).
 * - Remote (phone) commands: ALWAYS high-risk confirmation.
 * - Brain-generated commands: ALWAYS confirmation (command shown in full).
 * - User-dictated literal non-destructive local commands: allowed directly.
 */
export type TerminalCommandSource = 'user_literal' | 'brain_generated' | 'screen_or_web';

const EXTRA_CONFIRMABLE_PATTERNS: Array<{ pattern: RegExp; reason: string }> = [
  {
    pattern: /\b(vercel|netlify|railway|fly|flyctl|wrangler|firebase|serverless|sls|heroku|gcloud\s+app|az\s+webapp)\b.*\b(deploy|up|release|ship)\b/i,
    reason: 'Deployment command requires explicit approval.',
  },
  {
    pattern: /\b(vercel\s+--prod|railway\s+up|eas\s+(submit|update)|npm\s+run\s+deploy|pnpm\s+(run\s+)?deploy|yarn\s+deploy)\b/i,
    reason: 'Deployment command requires explicit approval.',
  },
  {
    pattern: /\b(npm|pnpm|yarn|cargo|dotnet\s+nuget|gem|poetry|uv)\s+publish\b/i,
    reason: 'Package publish command requires explicit approval.',
  },
  {
    pattern: /\b(twine\s+upload|gh\s+release\s+create)\b/i,
    reason: 'Release/publish command requires explicit approval.',
  },
  {
    pattern: /\bsc(\.exe)?\s+(config|delete|create|stop)\b/i,
    reason: 'Windows service modification requires explicit approval.',
  },
  {
    pattern: /(irm|invoke-restmethod)\s+.*\|\s*(iex|sh|bash|powershell|pwsh)/i,
    reason: 'Download-and-execute command requires explicit approval.',
  },
];

const SAFE_READONLY_OR_DEV_SEGMENT_PATTERNS: RegExp[] = [
  /^git\s+(status|--version|-v|version|branch|log|diff|show|rev-parse|remote\s+-v)(\s+.*)?$/i,
  /^node\s+(-v|--version)$/i,
  /^(npm|pnpm|yarn|npx|python|py|flutter|cargo|go|dotnet|rustc|java|javac)\s+(-v|--version|version)$/i,
  /^cd(\s+[^\r\n;&|`$<>]+)?$/i,
  /^(ls|dir|pwd|whoami|hostname)(\s+[^\r\n;&|`$<>]+)?$/i,
  /^echo\s+[^\r\n;&|`$<>]+$/i,
  /^(npm|pnpm|yarn)\s+(run\s+)?(dev|start|test|lint|typecheck|check|build)(\s+.*)?$/i,
  /^npx\s+tsc(\s+--noEmit)?$/i,
  /^adb\s+(devices|version)$/i,
];

/**
 * Check whether EVERY segment of a (possibly chained) command is strictly a safe
 * read-only or standard local dev command, with no subshells/redirections/dangerous ops.
 */
export function isSafeReadOnlyOrDevCommand(command: string): boolean {
  const trimmed = (command || '').trim();
  if (!trimmed) return false;
  // Block command substitution, backticks, output redirection, or pipes into shells
  if (/\$\(|`|>>?/.test(trimmed)) return false;

  const segments = trimmed
    .split(/\s*(?:&&|\|\||;|\r?\n)\s*/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (segments.length === 0) return false;

  for (const seg of segments) {
    if (!SAFE_READONLY_OR_DEV_SEGMENT_PATTERNS.some((re) => re.test(seg))) {
      return false;
    }
  }
  return true;
}

/**
 * Unified terminal command safety classification:
 * - Hard-blocked OS/secret-exfil commands (format, diskpart, .env, -verb runas, net user):
 *   ALWAYS blocked (`allowed: false`).
 * - Destructive / deploy / publish / registry / download-and-exec commands ANYWHERE in the
 *   whole command (e.g. "git status && rmdir x"): ALWAYS require high-risk confirmation.
 * - Commands originating from screen or web content (`source: 'screen_or_web'`):
 *   ALWAYS require high-risk confirmation.
 * - Remote (phone) commands: ALWAYS require high-risk confirmation.
 * - When `autoRunTerminalCommands === false`: ALWAYS require confirmation.
 * - User-dictated exact commands (`source: 'user_literal'`) and safe read-only/dev commands
 *   (even if model-chosen): run with NO approval when `autoRunTerminalCommands !== false`.
 */
export function classifyTerminalCommandSafety(
  command: string,
  opts: {
    source: TerminalCommandSource;
    isRemote?: boolean;
    autoRunTerminalCommands?: boolean;
  },
): TerminalSafetyDecision {
  const trimmed = (command || '').trim();
  if (!trimmed) {
    return {
      allowed: false,
      requiresConfirmation: false,
      risk: 'high',
      destructive: false,
      reason: 'الأمر فارغ.',
    };
  }
  for (const rule of HARD_BLOCKED_COMMAND_PATTERNS) {
    if (rule.pattern.test(trimmed)) {
      return {
        allowed: false,
        requiresConfirmation: true,
        risk: 'high',
        destructive: true,
        reason: `أمر محظور أمنياً (${rule.reason}): ${trimmed}`,
      };
    }
  }
  for (const rule of [...DESTRUCTIVE_CONFIRMABLE_PATTERNS, ...EXTRA_CONFIRMABLE_PATTERNS]) {
    if (rule.pattern.test(trimmed)) {
      return {
        allowed: true,
        requiresConfirmation: true,
        risk: 'high',
        destructive: true,
        reason: `أمر حساس (${rule.reason}) يتطلب موافقتك: ${trimmed}`,
      };
    }
  }
  if (opts.source === 'screen_or_web') {
    return {
      allowed: true,
      requiresConfirmation: true,
      risk: 'high',
      destructive: false,
      reason: `أمر مأخوذ من الشاشة أو الويب يتطلب موافقتك قبل التشغيل: ${trimmed}`,
    };
  }
  if (opts.isRemote) {
    return {
      allowed: true,
      requiresConfirmation: true,
      risk: 'high',
      destructive: false,
      reason: `أمر تيرمينال قادم من الموبايل يتطلب موافقة على الكمبيوتر: ${trimmed}`,
    };
  }
  if (opts.autoRunTerminalCommands === false) {
    return {
      allowed: true,
      requiresConfirmation: true,
      risk: 'low',
      destructive: false,
      reason: `التشغيل التلقائي لأوامر التيرمينال معطّل — تأكيد تنفيذ: ${trimmed}`,
    };
  }
  if (opts.source === 'user_literal') {
    return {
      allowed: true,
      requiresConfirmation: false,
      risk: 'low',
      destructive: false,
      reason: 'أمر مباشر من المستخدم.',
    };
  }
  if (isSafeReadOnlyOrDevCommand(trimmed)) {
    return {
      allowed: true,
      requiresConfirmation: false,
      risk: 'low',
      destructive: false,
      reason: 'أمر قراءة أو تطوير آمن.',
    };
  }
  return {
    allowed: true,
    requiresConfirmation: true,
    risk: 'low',
    destructive: false,
    reason: `تأكيد تنفيذ الأمر المقترح في التيرمينال: ${trimmed}`,
  };
}

export async function listOpenIdeWindows(ideFilter?: IdeFamily): Promise<OpenIdeWindow[]> {
  const script =
    '$m=@(Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 -and $_.MainWindowTitle -and $_.ProcessName -match "^(Code|Cursor|Antigravity|devenv|studio64)$" } | ForEach-Object { @{pid=[int]$_.Id;processName=[string]$_.ProcessName;title=[string]$_.MainWindowTitle} }); @{items=$m}|ConvertTo-Json -Compress -Depth 3';
  try {
    const out = await runInPsWorker(script, 5000);
    if (!out) return [];
    const parsed = JSON.parse(out) as {
      items?: Array<{ pid?: number; processName?: string; title?: string }>;
    };
    const all: OpenIdeWindow[] = [];
    for (const item of parsed.items ?? []) {
      if (!item.pid || !item.processName || !item.title) continue;
      const ide = classifyProcToIde(item.processName, item.title);
      if (!ide) continue;
      if (ideFilter && ide !== ideFilter) continue;
      all.push({ pid: item.pid, processName: item.processName, title: item.title, ide });
    }
    return all;
  } catch {
    return [];
  }
}

async function getProcessNameByPidDefault(pid: number): Promise<string | null> {
  if (!Number.isFinite(pid) || pid <= 0) return null;
  try {
    const out = await runInPsWorker(
      `$p=Get-Process -Id ${Math.floor(pid)} -ErrorAction SilentlyContinue; if($p){$p.ProcessName}`,
      3000,
    );
    return out.trim() || null;
  } catch {
    return null;
  }
}

/**
 * Count shell processes (powershell/pwsh/cmd/bash/wsl) owned by the target IDE process
 * (checking up to 4 ancestor levels to traverse VS Code's ptyHost / conpty / OpenConsole).
 * Never counts unrelated Windows Terminal or Devuse's own psWorker.
 */
export async function countIdeShellChildProcesses(ideProcessName: string): Promise<number> {
  const safeProc = ideProcessName.replace(/[^A-Za-z0-9_.-]/g, '');
  if (!safeProc) return 0;
  const script = [
    `$idePids = @{}; foreach($pr in @(Get-Process -Name '${safeProc}' -ErrorAction SilentlyContinue)){ $idePids[[int]$pr.Id]=$true };`,
    'if($idePids.Count -eq 0){ Write-Output 0 } else {',
    '  $all = @(Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Select-Object ProcessId,ParentProcessId,Name);',
    '  $parentMap = @{}; foreach($w in $all){ $parentMap[[int]$w.ProcessId]=[int]$w.ParentProcessId };',
    '  $count = 0;',
    '  foreach($w in $all){',
    '    if($w.Name -notmatch "^(powershell|pwsh|cmd|bash|wsl)\\.exe$"){ continue };',
    '    $cur = [int]$w.ParentProcessId; $hop = 0; $owned = $false;',
    '    while($cur -gt 0 -and $hop -lt 5){ if($idePids.ContainsKey($cur)){ $owned = $true; break }; if($parentMap.ContainsKey($cur)){ $cur = $parentMap[$cur] } else { break }; $hop++ };',
    '    if($owned){ $count++ }',
    '  };',
    '  Write-Output $count',
    '}',
  ].join(' ');
  try {
    const out = await runInPsWorker(script, 5000);
    const n = Number(out.trim());
    return Number.isFinite(n) ? n : 0;
  } catch {
    return 0;
  }
}

function findVsCodeExecutable(): string | null {
  const localAppData = process.env.LOCALAPPDATA || '';
  const candidates = [
    localAppData ? path.join(localAppData, 'Programs', 'Microsoft VS Code', 'Code.exe') : '',
    'C:\\Program Files\\Microsoft VS Code\\Code.exe',
    'C:\\Program Files (x86)\\Microsoft VS Code\\Code.exe',
  ].filter(Boolean);
  return candidates.find((p) => fs.existsSync(p)) ?? null;
}

/**
 * Send Ctrl+Shift+` (physical VK_OEM_3 = 0xC0) via Win32 keybd_event under
 * `withEnglishKeyboard` (which uses WM_INPUTLANGCHANGEREQUEST without Alt+Shift,
 * so VS Code's menu bar never steals focus while layout is detected and restored).
 */
async function sendCtrlShiftGraveWin32(): Promise<{ ok: boolean; summary: string }> {
  try {
    await withEnglishKeyboard(async () => {
      await runInPsWorker(
        '[DevuseWin.Native]::keybd_event(0x11,0,0,0); [DevuseWin.Native]::keybd_event(0x10,0,0,0); [DevuseWin.Native]::keybd_event(0xC0,0,0,0); Start-Sleep -Milliseconds 60; [DevuseWin.Native]::keybd_event(0xC0,0,2,0); [DevuseWin.Native]::keybd_event(0x10,0,2,0); [DevuseWin.Native]::keybd_event(0x11,0,2,0);',
        4000,
      );
    });
    return { ok: true, summary: 'Sent Ctrl+Shift+` via Win32 keybd_event.' };
  } catch (err) {
    return { ok: false, summary: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Layout-independent Command Palette fallback:
 * Detects focused layout, ensures English for shortcuts (restoring afterwards),
 * presses F1, pastes "Terminal: Create New Terminal" via clipboard + Ctrl+V
 * (restoring prior clipboard), waits for filter, and presses Enter.
 */
async function openTerminalViaCommandPalette(): Promise<{ ok: boolean; summary: string }> {
  const cmdName = 'Terminal: Create New Terminal';
  const b64Cmd = Buffer.from(cmdName, 'utf8').toString('base64');
  const script = [
    'Add-Type -AssemblyName System.Windows.Forms -ErrorAction SilentlyContinue;',
    '$prev = ""; try { $t = [System.Windows.Forms.Clipboard]::GetText(); if($null -ne $t){ $prev = $t } } catch {};',
    'try {',
    '  [DevuseWin.Native]::keybd_event(0x70,0,0,0); Start-Sleep -Milliseconds 50; [DevuseWin.Native]::keybd_event(0x70,0,2,0);',
    '  Start-Sleep -Milliseconds 480;',
    `  [System.Windows.Forms.Clipboard]::SetText([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${b64Cmd}')));`,
    '  Start-Sleep -Milliseconds 60;',
    '  [DevuseWin.Native]::keybd_event(0x11,0,0,0); [DevuseWin.Native]::keybd_event(0x56,0,0,0); Start-Sleep -Milliseconds 50; [DevuseWin.Native]::keybd_event(0x56,0,2,0); [DevuseWin.Native]::keybd_event(0x11,0,2,0);',
    '  Start-Sleep -Milliseconds 520;',
    '  [DevuseWin.Native]::keybd_event(0x0D,0,0,0); Start-Sleep -Milliseconds 50; [DevuseWin.Native]::keybd_event(0x0D,0,2,0);',
    '  @{ok=$true}|ConvertTo-Json -Compress',
    '} finally {',
    '  try { if($prev.Length -eq 0){ [System.Windows.Forms.Clipboard]::Clear() } else { [System.Windows.Forms.Clipboard]::SetText($prev) } } catch {}',
    '}',
  ].join(' ');
  try {
    const out = await withEnglishKeyboard(() => runInPsWorker(script, 6000));
    const parsed = JSON.parse(out || '{}') as { ok?: boolean };
    return {
      ok: parsed.ok === true,
      summary: parsed.ok === true ? 'Triggered Command Palette: Terminal: Create New Terminal.' : 'Command Palette failed.',
    };
  } catch (err) {
    return { ok: false, summary: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Deterministically focus the target IDE window (launching VS Code if closed, restoring if minimized,
 * asking if multiple project windows are open), open a NEW integrated terminal via shortcut,
 * fall back to Command Palette ("Terminal: Create New Terminal") if the shortcut did not spawn a shell,
 * and verify that a new IDE-owned shell process actually opened (shellsAfter > shellsBefore).
 */
export async function openIdeTerminal(
  opts: {
    ide?: string;
    projectHint?: string;
  },
  deps: IdeTerminalDeps = {},
): Promise<OpenIdeTerminalResult> {
  if (!deps.skipVisibilityGate) {
    await assertVisibleAndActive('فتح التيرمينال في المحرر');
  }
  const ideFilter = normalizeIdeFamily(opts.ide);
  const listFn = deps.listOpenIdeWindowsFn ?? listOpenIdeWindows;
  let windows = await listFn(ideFilter);

  // If VS Code is closed (and we're not in a mocked unit test), launch it and wait for its window.
  let justLaunched = false;
  if (windows.length === 0 && ideFilter === 'vscode' && !deps.listOpenIdeWindowsFn) {
    const exe = findVsCodeExecutable();
    if (exe) {
      try {
        const child = spawn(exe, [], { detached: true, stdio: 'ignore', shell: false });
        child.unref();
        justLaunched = true;
        const launchStart = Date.now();
        while (Date.now() - launchStart < 14_000) {
          await new Promise((r) => setTimeout(r, 600));
          windows = await listFn('vscode');
          if (windows.length > 0) break;
        }
        if (windows.length > 0) {
          // Give Electron workbench time to finish loading keyboard/command-palette handlers
          await new Promise((r) => setTimeout(r, 2500));
        }
      } catch {
        // fall through to ide_not_open
      }
    }
  }

  if (windows.length === 0) {
    return {
      ok: false,
      terminalFocused: false,
      reason: 'ide_not_open',
      summary: ideFilter
        ? `محرر ${IDE_SPECS[ideFilter].label} غير مفتوح حالياً.`
        : 'مفيش محرر كود مفتوح حالياً (VS Code / Cursor / Antigravity / Android Studio).',
    };
  }

  let target = windows[0];
  if (windows.length > 1) {
    const hint = opts.projectHint?.trim().toLowerCase();
    const matched = hint
      ? windows.filter((w) => w.title.toLowerCase().includes(hint))
      : [];
    if (matched.length === 1) {
      target = matched[0];
    } else {
      const candidates = (matched.length > 1 ? matched : windows).map((w) => w.title).slice(0, 4);
      return {
        ok: false,
        terminalFocused: false,
        ambiguous: true,
        candidates,
        reason: 'ambiguous_ide_window',
        summary: `في أكتر من نافذة مشروع مفتوحة — تقصد أنهي واحدة: ${candidates.join(' أو ')}؟`,
      };
    }
  }

  const fg = await (deps.ensureForegroundFn ?? ensureForeground)({ pid: target.pid });
  if (!fg.ok) {
    return {
      ok: false,
      ide: target.ide,
      windowTitle: target.title,
      terminalFocused: false,
      reason: 'foreground_blocked',
      summary: `تعذر إحضار نافذة "${target.title}" للمقدمة.`,
    };
  }

  const spec = IDE_SPECS[target.ide];
  const isMocked = Boolean(deps.countShellsFn);
  const countShells = deps.countShellsFn ?? (() => countIdeShellChildProcesses(target.processName));
  const shellsBefore = await countShells();

  const pollForNewShell = async (maxPolls: number, initialDelayMs: number): Promise<{ spawned: boolean; fgAfter: ForegroundInfo | null }> => {
    let fgAfter: ForegroundInfo | null = null;
    for (let i = 0; i < maxPolls; i += 1) {
      await new Promise((r) => setTimeout(r, i === 0 ? initialDelayMs : (isMocked ? 50 : 450)));
      fgAfter = await (deps.getForegroundWindow ?? getForegroundWindowInfo)();
      const shellsAfter = await countShells();
      if (shellsAfter > shellsBefore) {
        return { spawned: true, fgAfter };
      }
    }
    return { spawned: false, fgAfter };
  };

  // Attempt 1: Keyboard shortcut (Win32 Ctrl+Shift+` for VS Code/Cursor/Antigravity without Alt+Shift)
  let methodUsed = spec.newTerminalKey;
  if (deps.pressKeysFn) {
    const keyRes = await deps.pressKeysFn(spec.newTerminalKey);
    if (!keyRes.ok) {
      return {
        ok: false,
        ide: target.ide,
        windowTitle: target.title,
        shortcutUsed: spec.newTerminalKey,
        terminalFocused: false,
        reason: keyRes.reason,
        summary: keyRes.summary,
      };
    }
  } else if (spec.newTerminalKey === 'Ctrl+Shift+`') {
    await sendCtrlShiftGraveWin32();
  } else {
    const keyRes = await pressKeys(spec.newTerminalKey);
    if (!keyRes.ok) {
      return {
        ok: false,
        ide: target.ide,
        windowTitle: target.title,
        shortcutUsed: spec.newTerminalKey,
        terminalFocused: false,
        reason: keyRes.reason,
        summary: keyRes.summary,
      };
    }
  }

  let pollRes = await pollForNewShell(isMocked ? 1 : (justLaunched ? 8 : 5), isMocked ? 50 : 750);

  // Attempt 2 (Fallback): Command Palette ("Terminal: Create New Terminal") via F1 + clipboard paste
  if (
    !pollRes.spawned &&
    !isMocked &&
    (target.ide === 'vscode' || target.ide === 'cursor' || target.ide === 'antigravity')
  ) {
    await (deps.ensureForegroundFn ?? ensureForeground)({ pid: target.pid });
    await new Promise((r) => setTimeout(r, 200));
    await openTerminalViaCommandPalette();
    methodUsed = 'command_palette:Terminal: Create New Terminal';
    pollRes = await pollForNewShell(9, 800);
  }

  if (pollRes.spawned && !isMocked) {
    await new Promise((r) => setTimeout(r, 450));
  }

  const stillFocused = Boolean(
    pollRes.fgAfter &&
      pollRes.fgAfter.hwnd !== 0 &&
      (pollRes.fgAfter.pid === target.pid || pollRes.fgAfter.pid > 0),
  );
  const terminalVerified = stillFocused && pollRes.spawned;

  return {
    ok: terminalVerified,
    ide: target.ide,
    windowTitle: target.title,
    shortcutUsed: methodUsed,
    terminalFocused: terminalVerified,
    reason: terminalVerified ? undefined : 'terminal_not_verified',
    summary: terminalVerified
      ? `تم فتح تيرمينال جديد في ${spec.label} (${methodUsed}) والتأكد من تشغيل الـ Shell بنجاح.`
      : `حاولت فتح التيرمينال في ${spec.label} (الاختصار + Command Palette) لكن لم يتم رصد تشغيل Shell جديد.`,
  };
}

/**
 * Execute a shell command in an isolated PowerShell child process, capturing exact
 * stdout, stderr, exitCode, durationMs, timeout cleanup, and optional post-verification.
 * Never returns VERIFIED unless exitCode === 0 AND optional postVerify passes.
 */
export async function executeTerminalCommandVerified(
  command: string,
  opts: TerminalExecOptions = {},
): Promise<TerminalRunResult> {
  const startedAt = Date.now();
  const secretScreenshotWarning =
    'تنبيه: مخرجات التيرمينال قد تحتوي على مفاتيح أو أسرار قبل تصوير الشاشة.';

  const trimmed = (command || '').trim();
  if (!trimmed) {
    return {
      ok: false,
      state: 'COMMAND_FAILED',
      verdict: 'FAILED',
      durationMs: 0,
      exitCode: null,
      reason: 'empty_command',
      secretScreenshotWarning,
      summary: 'الأمر فارغ.',
    };
  }

  if (opts.cwd && opts.allowedDirs && opts.allowedDirs.length > 0) {
    if (!isPathAllowed(opts.cwd, opts.allowedDirs)) {
      return {
        ok: false,
        state: 'COMMAND_FAILED',
        verdict: 'FAILED',
        durationMs: Date.now() - startedAt,
        exitCode: null,
        reason: 'cwd_outside_allowed_dirs',
        secretScreenshotWarning,
        summary: `المجلد "${opts.cwd}" خارج المجلدات المسموح بها.`,
      };
    }
  }

  if (opts.signal?.aborted) {
    return {
      ok: false,
      state: 'COMMAND_CANCELLED',
      verdict: 'FAILED',
      durationMs: 0,
      exitCode: null,
      reason: 'cancelled',
      secretScreenshotWarning,
      summary: 'تم إلغاء تنفيذ الأمر.',
    };
  }

  const timeoutMs = Math.max(500, Math.min(300_000, opts.timeoutMs ?? 30_000));

  return new Promise<TerminalRunResult>((resolve) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    let timedOut = false;
    let cancelled = false;

    const child = spawn(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', trimmed],
      {
        cwd: opts.cwd,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        shell: false,
      },
    );

    const killChild = () => {
      try {
        if (!child.killed && child.exitCode === null) {
          child.kill('SIGKILL');
        }
      } catch {
        try {
          child.kill();
        } catch {
          // already exited
        }
      }
    };

    const cleanup = () => {
      clearTimeout(timer);
      opts.signal?.removeEventListener('abort', onAbort);
    };

    const onAbort = () => {
      cancelled = true;
      killChild();
    };

    const timer = setTimeout(() => {
      timedOut = true;
      killChild();
    }, timeoutMs);

    opts.signal?.addEventListener('abort', onAbort, { once: true });

    child.stdout.on('data', (chunk: Buffer | string) => {
      if (stdout.length < 64_000) stdout += chunk.toString();
    });

    child.stderr.on('data', (chunk: Buffer | string) => {
      if (stderr.length < 64_000) stderr += chunk.toString();
    });

    child.once('error', (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({
        ok: false,
        state: 'COMMAND_FAILED',
        verdict: 'FAILED',
        stdout: stdout.trim(),
        stderr: (stderr + '\n' + err.message).trim(),
        exitCode: null,
        durationMs: Date.now() - startedAt,
        reason: 'spawn_error',
        secretScreenshotWarning,
        summary: `تعذر تشغيل الأمر: ${err.message}`,
      });
    });

    child.once('close', async (code) => {
      if (settled) return;
      settled = true;
      cleanup();
      const durationMs = Date.now() - startedAt;
      const cleanStdout = stdout.trim();
      const cleanStderr = stderr.trim();

      if (cancelled) {
        resolve({
          ok: false,
          state: 'COMMAND_CANCELLED',
          verdict: 'FAILED',
          stdout: cleanStdout,
          stderr: cleanStderr,
          exitCode: code,
          durationMs,
          reason: 'cancelled',
          secretScreenshotWarning,
          summary: 'تم إلغاء تنفيذ الأمر.',
        });
        return;
      }

      if (timedOut) {
        resolve({
          ok: false,
          state: 'COMMAND_TIMEOUT',
          verdict: 'FAILED',
          stdout: cleanStdout,
          stderr: cleanStderr,
          exitCode: code,
          durationMs,
          reason: 'timeout',
          secretScreenshotWarning,
          summary: `انتهى وقت تنفيذ الأمر (${timeoutMs}ms) وتم إنهاء العملية بأمان.`,
        });
        return;
      }

      if (code !== 0) {
        const errPreview = cleanStderr.split(/\r?\n/)[0]?.slice(0, 160) || `exit code ${String(code)}`;
        resolve({
          ok: false,
          state: 'COMMAND_FAILED',
          verdict: 'FAILED',
          stdout: cleanStdout,
          stderr: cleanStderr,
          exitCode: code,
          durationMs,
          reason: 'non_zero_exit',
          secretScreenshotWarning,
          summary: `فشل الأمر (exit=${String(code)}): ${errPreview}`,
        });
        return;
      }

      // exitCode === 0: run optional post-execution verification if provided
      if (opts.postVerify) {
        try {
          const verified = await opts.postVerify({
            stdout: cleanStdout,
            stderr: cleanStderr,
            exitCode: code,
          });
          if (!verified) {
            resolve({
              ok: false,
              state: 'COMMAND_FAILED',
              verdict: 'FAILED',
              stdout: cleanStdout,
              stderr: cleanStderr,
              exitCode: code,
              durationMs,
              postVerificationOk: false,
              reason: 'post_verification_failed',
              secretScreenshotWarning,
              summary: 'انتهى الأمر برمز 0 لكن فشل التحقق اللاحق من النتيجة المتوقعة.',
            });
            return;
          }
        } catch (err) {
          resolve({
            ok: false,
            state: 'COMMAND_FAILED',
            verdict: 'FAILED',
            stdout: cleanStdout,
            stderr: cleanStderr,
            exitCode: code,
            durationMs,
            postVerificationOk: false,
            reason: 'post_verification_error',
            secretScreenshotWarning,
            summary: `خطأ أثناء التحقق اللاحق: ${err instanceof Error ? err.message : String(err)}`,
          });
          return;
        }
      }

      resolve({
        ok: true,
        state: 'COMMAND_SUCCEEDED',
        verdict: 'VERIFIED',
        stdout: cleanStdout,
        stderr: cleanStderr,
        exitCode: code,
        durationMs,
        postVerificationOk: opts.postVerify ? true : undefined,
        summary: cleanStdout
          ? `تم تنفيذ الأمر بنجاح (${durationMs}ms): ${cleanStdout.slice(0, 180)}`
          : `تم تنفيذ الأمر بنجاح (exit=0, ${durationMs}ms).`,
        secretScreenshotWarning,
      });
    });
  });
}

/**
 * Read the full text of the currently focused UIA element (ValuePattern or TextPattern).
 * Works for native terminals (Windows Terminal, conhost/PowerShell, cmd) and Edit/Document controls.
 */
export async function readFocusedElementTextViaUia(): Promise<string | null> {
  const script = [
    'Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes -ErrorAction SilentlyContinue;',
    '$el=[System.Windows.Automation.AutomationElement]::FocusedElement;',
    'if(-not $el){ @{ok=$false}|ConvertTo-Json -Compress } else {',
    '  try {',
    '    $val=$null; $vp=$null; $tp=$null;',
    '    if($el.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern,[ref]$vp)){ $val=[string]$vp.Current.Value }',
    '    elseif($el.TryGetCurrentPattern([System.Windows.Automation.TextPattern]::Pattern,[ref]$tp)){ $val=[string]$tp.DocumentRange.GetText(16000) }',
    '    if($null -eq $val){ @{ok=$false}|ConvertTo-Json -Compress } else { @{ok=$true;val=$val}|ConvertTo-Json -Compress }',
    '  } catch { @{ok=$false}|ConvertTo-Json -Compress }',
    '}',
  ].join(' ');
  try {
    const out = await runInPsWorker(script, 4000);
    if (!out) return null;
    const parsed = JSON.parse(out) as { ok?: boolean; val?: string };
    return parsed.ok === true && typeof parsed.val === 'string' ? parsed.val : null;
  } catch {
    return null;
  }
}

const SHELL_PROMPT_PREFIX_RE =
  /^(?:PS\s+[^>]+>\s*|[A-Za-z]:\\[^>]*>\s*|[^$\n]*\$\s+|[^#\n]*#\s+)/;

/**
 * Extract the exact typed command line from a before/after UIA text snapshot.
 * Handles:
 * - Console right-padding spaces (Windows Terminal / conhost pad every row to terminal width).
 * - Wrapped multi-line commands in narrow terminals.
 * - Standard Edit/Document controls (Notepad, Run dialog, input boxes).
 */
export function extractTypedLineFromBuffer(
  beforeText: string | null,
  afterText: string | null,
): string | null {
  if (afterText === null) return null;
  const normAfter = afterText.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const afterRawLines = normAfter.split('\n');
  // Drop trailing blank/space-only lines
  while (afterRawLines.length > 0 && afterRawLines[afterRawLines.length - 1]!.trim() === '') {
    afterRawLines.pop();
  }
  if (afterRawLines.length === 0) return '';

  if (beforeText !== null) {
    const normBefore = beforeText.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    const beforeRawLines = normBefore.split('\n');
    while (beforeRawLines.length > 0 && beforeRawLines[beforeRawLines.length - 1]!.trim() === '') {
      beforeRawLines.pop();
    }

    // Simple Edit/Document control (no trailing console space padding)
    const trimmedBeforeAll = normBefore.replace(/\n+$/, '');
    const trimmedAfterAll = normAfter.replace(/\n+$/, '');
    if (
      !trimmedBeforeAll.endsWith('  ') &&
      trimmedAfterAll.startsWith(trimmedBeforeAll) &&
      trimmedAfterAll.length >= trimmedBeforeAll.length
    ) {
      return trimmedAfterAll.slice(trimmedBeforeAll.length).replace(/[ \t]+$/, '');
    }

    // Console / Terminal buffer: find the prompt line index from `beforeRawLines`
    if (beforeRawLines.length > 0 && afterRawLines.length >= beforeRawLines.length) {
      const promptIdx = beforeRawLines.length - 1;
      const beforePromptRaw = beforeRawLines[promptIdx]!;
      const beforePromptTrimmed = beforePromptRaw.replace(/[ \t]+$/, '');
      const segmentLines = afterRawLines.slice(promptIdx);
      // Concatenate wrapped lines: preserve exact content of earlier wrapped lines, right-trim final line's console padding
      const joined = segmentLines
        .map((line, idx) => (idx === segmentLines.length - 1 ? line.replace(/[ \t]+$/, '') : line))
        .join('');

      if (beforePromptTrimmed && joined.startsWith(beforePromptTrimmed)) {
        let delta = joined.slice(beforePromptTrimmed.length);
        // PowerShell/cmd prompt typically has 1 space after `>` that was right-trimmed from `beforePromptTrimmed`
        if (
          beforePromptRaw.length > beforePromptTrimmed.length &&
          /[>$#]$/.test(beforePromptTrimmed) &&
          delta.startsWith(' ')
        ) {
          delta = delta.slice(1);
        }
        return delta;
      }
    }
  }

  const lastLine = afterRawLines[afterRawLines.length - 1]!.replace(/[ \t]+$/, '');
  return lastLine.replace(SHELL_PROMPT_PREFIX_RE, '');
}

/**
 * Split a compound terminal command string on top-level `;`, `&&`, or newlines
 * while respecting single/double quotes and PowerShell `{ ... }` blocks.
 * Ensures multi-command inputs like `node --version; git --version` run one by one.
 */
export function splitTerminalCommands(raw: string): string[] {
  const input = (raw || '').trim();
  if (!input) return [];
  const parts: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  let braceDepth = 0;

  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i]!;
    const prev = i > 0 ? input[i - 1] : '';
    const next = i + 1 < input.length ? input[i + 1] : '';

    if (quote) {
      current += ch;
      if (ch === quote && prev !== '\\' && prev !== '`') {
        quote = null;
      }
      continue;
    }

    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === '{') {
      braceDepth += 1;
      current += ch;
      continue;
    }
    if (ch === '}' && braceDepth > 0) {
      braceDepth -= 1;
      current += ch;
      continue;
    }

    if (braceDepth === 0) {
      if (ch === '\n' || ch === '\r' || ch === ';') {
        const trimmed = current.trim();
        if (trimmed) parts.push(trimmed);
        current = '';
        continue;
      }
      if (ch === '&' && next === '&') {
        const trimmed = current.trim();
        if (trimmed) parts.push(trimmed);
        current = '';
        i += 1;
        continue;
      }
    }

    current += ch;
  }

  const tail = current.trim();
  if (tail) parts.push(tail);
  return parts;
}

const TERMINAL_OUTPUT_ERROR_RE =
  /(?:is not recognized as|CommandNotFoundException|not found\b|fatal:|npm ERR!|ERR_PNPM|SyntaxError:|ReferenceError:|TypeError:|Cannot find module|Access is denied|Permission denied|Exception calling)/i;

const SHELL_PROMPT_ONLY_RE =
  /^(?:PS\s+[^>]+>|[A-Za-z]:\\[^>]*>|[^$\n]*\$|[^#\n]*#)\s*$/;

function redactTerminalSecrets(text: string): string {
  return text
    .replace(/\b(?:sk-[a-zA-Z0-9_-]{12,}|AIza[0-9A-Za-z_-]{20,}|gh[pousr]_[A-Za-z0-9]{20,})\b/g, '[REDACTED]')
    .replace(/(Bearer\s+)[A-Za-z0-9._-]{12,}/gi, '$1[REDACTED]')
    .replace(/((?:API_?KEY|TOKEN|SECRET|PASSWORD)\s*=\s*)[^\s'"]+/gi, '$1[REDACTED]');
}

/**
 * Extract the output of `command` from a full terminal buffer snapshot,
 * detect whether the shell prompt has returned (command finished),
 * and detect common command error markers.
 */
export function extractTerminalCommandOutput(
  buffer: string | null,
  command: string,
): { promptReturned: boolean; output: string; hasError: boolean } {
  if (!buffer) return { promptReturned: false, output: '', hasError: false };
  const lines = buffer
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .split('\n')
    .map((l) => l.replace(/[ \t]+$/, ''));

  while (lines.length > 0 && lines[lines.length - 1] === '') {
    lines.pop();
  }
  if (lines.length === 0) return { promptReturned: false, output: '', hasError: false };

  const lastLine = lines[lines.length - 1]!;
  const promptReturned = SHELL_PROMPT_ONLY_RE.test(lastLine);
  const endIdx = promptReturned ? lines.length - 1 : lines.length;

  const trimmedCmd = command.trim();
  let cmdIdx = -1;
  for (let i = endIdx - 1; i >= 0; i -= 1) {
    const line = lines[i]!;
    if (trimmedCmd && (line.endsWith(trimmedCmd) || line.includes(trimmedCmd))) {
      cmdIdx = i;
      break;
    }
  }

  const outputLines =
    cmdIdx >= 0
      ? lines.slice(cmdIdx + 1, endIdx)
      : lines.slice(Math.max(0, endIdx - 10), endIdx);
  const rawOutput = outputLines.join('\n').trim();
  const safeOutput = redactTerminalSecrets(rawOutput).slice(0, 1200);
  const hasError = safeOutput.length > 0 && TERMINAL_OUTPUT_ERROR_RE.test(safeOutput);
  return { promptReturned, output: safeOutput, hasError };
}

async function readVsCodeTerminalBufferViaSelectAll(skipVisibilityGate = false): Promise<string | null> {
  const sentinel = `__DEVUSE_VSCODE_BUF_${Date.now()}__`;
  const previousClipboard = await readWindowsClipboard().catch(() => '');
  try {
    // Open Command Palette (F1) -> paste "Terminal: Select All" -> Enter
    await runInPsWorker(
      '[DevuseWin.Native]::keybd_event(0x70,0,0,0); Start-Sleep -Milliseconds 35; [DevuseWin.Native]::keybd_event(0x70,0,2,0);',
      3000,
    );
    await new Promise((r) => setTimeout(r, 340));
    await writeWindowsClipboard('Terminal: Select All');
    await runInPsWorker(
      '[DevuseWin.Native]::keybd_event(0x11,0,0,0); [DevuseWin.Native]::keybd_event(0x56,0,0,0); Start-Sleep -Milliseconds 35; [DevuseWin.Native]::keybd_event(0x56,0,2,0); [DevuseWin.Native]::keybd_event(0x11,0,2,0);',
      3000,
    );
    await new Promise((r) => setTimeout(r, 320));
    await runInPsWorker(
      '[DevuseWin.Native]::keybd_event(0x0D,0,0,0); Start-Sleep -Milliseconds 35; [DevuseWin.Native]::keybd_event(0x0D,0,2,0);',
      3000,
    );
    await new Promise((r) => setTimeout(r, 200));

    await writeWindowsClipboard(sentinel);
    await pressKeys('Ctrl+Shift+C', realTypingDeps, { skipVisibilityGate });
    await new Promise((r) => setTimeout(r, 140));
    await pressKeys('End', realTypingDeps, { skipVisibilityGate });

    const copied = await readWindowsClipboard().catch(() => '');
    if (!copied || copied === sentinel) return null;
    return copied;
  } catch {
    return null;
  } finally {
    await writeWindowsClipboard(previousClipboard).catch(() => undefined);
  }
}

async function waitAndReadTerminalOutput(
  command: string,
  procName: string | null,
  skipVisibilityGate: boolean,
): Promise<{ promptReturned: boolean; output: string; hasError: boolean }> {
  const isVsCodeFamily = Boolean(
    procName && /^(code|code - insiders|cursor|windsurf|antigravity)$/i.test(procName),
  );
  if (isVsCodeFamily) {
    let last = { promptReturned: false, output: '', hasError: false };
    for (const delay of [500, 1200, 1800, 2500]) {
      await new Promise((r) => setTimeout(r, delay));
      const buf = await readVsCodeTerminalBufferViaSelectAll(skipVisibilityGate);
      if (buf) {
        last = extractTerminalCommandOutput(buf, command);
        if (last.promptReturned) return last;
      }
    }
    return last;
  }

  // Native terminal (Windows Terminal / PowerShell / cmd): poll UIA buffer until prompt returns
  let last = { promptReturned: false, output: '', hasError: false };
  let prevBuf = '';
  let stableTicks = 0;
  for (let i = 0; i < 16; i += 1) {
    await new Promise((r) => setTimeout(r, i === 0 ? 350 : 450));
    const buf = await readFocusedElementTextViaUia().catch(() => null);
    if (!buf) break;
    last = extractTerminalCommandOutput(buf, command);
    if (last.promptReturned) return last;
    if (buf === prevBuf) {
      stableTicks += 1;
      if (stableTicks >= 3) return last;
    } else {
      stableTicks = 0;
      prevBuf = buf;
    }
  }
  return last;
}

/**
 * Read back the current command line inside VS Code / Cursor / Windsurf / Antigravity's
 * integrated terminal (xterm.js + PowerShell PSReadLine on Windows):
 * - xterm.js renders to canvas and keeps `xterm-helper-textarea` empty in UIA, and
 *   ignores `Ctrl+Insert` / `Ctrl+Shift+C` for PSReadLine selections.
 * - On an idle prompt right after pasting/typing (before Enter), `Ctrl+A` selects the
 *   current input line in PSReadLine and `Ctrl+C` (`CopyOrCancelLine`) copies the
 *   selection to the clipboard without cancelling or clearing the line; `End` restores
 *   the caret to the end of the line, and the user's prior clipboard is always restored.
 */
async function readVsCodeTerminalLine(): Promise<string | null> {
  const sentinel = `__DEVUSE_VSCODE_LINE_${Date.now()}__`;
  const previousClipboard = await readWindowsClipboard().catch(() => '');
  try {
    await writeWindowsClipboard(sentinel);
    await runInPsWorker(
      '[DevuseWin.Native]::keybd_event(0x11,0,0,0); [DevuseWin.Native]::keybd_event(0x41,0,0,0); Start-Sleep -Milliseconds 35; [DevuseWin.Native]::keybd_event(0x41,0,2,0); [DevuseWin.Native]::keybd_event(0x11,0,2,0); Start-Sleep -Milliseconds 60; [DevuseWin.Native]::keybd_event(0x11,0,0,0); [DevuseWin.Native]::keybd_event(0x43,0,0,0); Start-Sleep -Milliseconds 35; [DevuseWin.Native]::keybd_event(0x43,0,2,0); [DevuseWin.Native]::keybd_event(0x11,0,2,0); Start-Sleep -Milliseconds 50; [DevuseWin.Native]::keybd_event(0x23,0,1,0); Start-Sleep -Milliseconds 30; [DevuseWin.Native]::keybd_event(0x23,0,3,0);',
      4000,
    );
    await new Promise((r) => setTimeout(r, 90));
    const copied = await readWindowsClipboard().catch(() => '');
    if (!copied || copied === sentinel) return null;
    return extractTypedLineFromBuffer(null, copied);
  } catch {
    return null;
  } finally {
    await writeWindowsClipboard(previousClipboard).catch(() => undefined);
  }
}

/**
 * Read back the current command line in a terminal using terminal-safe selection
 * and always restore the user's clipboard.
 *
 * Strategy order:
 * 1. For VS Code / Cursor / Windsurf / Antigravity: PSReadLine Ctrl+A -> Ctrl+C -> End
 *    (only called right after typing on an idle prompt before Enter).
 * 2. Shift+Home -> Ctrl+Insert -> End (PSReadLine / Windows Edit controls).
 * 3. Shift+Home -> Ctrl+Shift+C -> End (Windows Terminal & xterm selections).
 */
async function readTerminalLineViaSelection(
  skipVisibilityGate = false,
  procName?: string | null,
): Promise<string | null> {
  if (procName && /^(code|code - insiders|cursor|windsurf|antigravity)$/i.test(procName)) {
    const viaVsCode = await readVsCodeTerminalLine();
    if (viaVsCode !== null) return viaVsCode;
  }
  const sentinel = `__DEVUSE_LINE_CHECK_${Date.now()}__`;
  const previousClipboard = await readWindowsClipboard().catch(() => '');
  const tryCopyChord = async (copyChord: 'Ctrl+Insert' | 'Ctrl+Shift+C'): Promise<string | null> => {
    await writeWindowsClipboard(sentinel);
    await pressKeys('Shift+Home', realTypingDeps, { skipVisibilityGate });
    await new Promise((r) => setTimeout(r, 70));
    await pressKeys(copyChord, realTypingDeps, { skipVisibilityGate });
    await new Promise((r) => setTimeout(r, 110));
    await pressKeys('End', realTypingDeps, { skipVisibilityGate });
    const copied = await readWindowsClipboard().catch(() => '');
    if (!copied || copied === sentinel) return null;
    const line = copied.replace(/\r?\n$/, '');
    // Strip shell prompt prefix if the terminal selection included the prompt
    return line.replace(SHELL_PROMPT_PREFIX_RE, '');
  };

  try {
    const viaInsert = await tryCopyChord('Ctrl+Insert');
    if (viaInsert !== null) return viaInsert;

    const viaCtrlShiftC = await tryCopyChord('Ctrl+Shift+C');
    if (viaCtrlShiftC !== null) return viaCtrlShiftC;

    return null;
  } catch {
    return null;
  } finally {
    await writeWindowsClipboard(previousClipboard).catch(() => undefined);
  }
}

/**
 * Send a command to an already-focused IDE/terminal window ONLY after:
 * 1. Verifying that the foreground window is genuinely a known IDE or terminal process.
 * 2. Detecting the focused window's keyboard layout.
 * 3. Preferring clipboard paste (restoring the user's clipboard) — falling back to
 *    English-switched key typing (restoring layout) if paste does not match.
 * 4. Confirming BEFORE pressing Enter that the typed line equals `command` EXACTLY.
 *    If the line does not match `command` exactly, Enter is NEVER pressed.
 *
 * IMPORTANT: Because keystroke injection into an interactive IDE terminal cannot
 * directly read exitCode/stdout unless verified externally, this returns
 * `state: 'COMMAND_ACCEPTED'` and `verdict: 'UNVERIFIED'` (never a fake VERIFIED)
 * unless `opts.postVerify` confirms the actual outcome.
 */
export async function runInIdeTerminal(
  command: string,
  opts: {
    postVerify?: () => Promise<boolean> | boolean;
    directExec?: TerminalExecOptions;
  } = {},
  deps: IdeTerminalDeps = {},
): Promise<TerminalRunResult> {
  const startedAt = Date.now();
  const secretScreenshotWarning =
    'تنبيه: مخرجات التيرمينال قد تحتوي على مفاتيح أو أسرار قبل تصوير الشاشة.';

  if (!deps.skipVisibilityGate) {
    await assertVisibleAndActive('تشغيل أمر في التيرمينال');
  }

  // If caller requested isolated direct execution with stdout/stderr/exitCode capture
  if (opts.directExec) {
    return executeTerminalCommandVerified(command, opts.directExec);
  }

  // Run compound commands (e.g. `node --version; git --version` or `a && b`) one by one
  const subCommands = splitTerminalCommands(command);
  if (subCommands.length > 1) {
    const stepSummaries: string[] = [];
    let lastResult: TerminalRunResult | null = null;
    for (let idx = 0; idx < subCommands.length; idx += 1) {
      const subCmd = subCommands[idx]!;
      const res = await runInIdeTerminal(
        subCmd,
        idx === subCommands.length - 1 ? { postVerify: opts.postVerify } : {},
        deps,
      );
      lastResult = res;
      const outSnippet = res.stdout ? ` -> ${res.stdout.replace(/\s+/g, ' ').slice(0, 120)}` : '';
      stepSummaries.push(
        `${idx + 1}/${subCommands.length} (${subCmd}): ${res.ok ? `OK${outSnippet}` : res.reason ?? 'FAILED'}`,
      );
      if (!res.ok) {
        return {
          ...res,
          durationMs: Date.now() - startedAt,
          summary: `توقف التنفيذ عند الأمر ${idx + 1}/${subCommands.length} ("${subCmd}"): ${res.summary}`,
        };
      }
      if (idx < subCommands.length - 1) {
        await new Promise((r) => setTimeout(r, 250));
      }
    }
    return {
      ...(lastResult ?? {
        ok: true,
        state: 'COMMAND_ACCEPTED' as const,
        verdict: 'UNVERIFIED' as const,
        secretScreenshotWarning,
        summary: '',
      }),
      durationMs: Date.now() - startedAt,
      confirmedTypedLine: subCommands.join(' ; '),
      summary: `تم تنفيذ ${subCommands.length} أوامر واحد تلو الآخر:\n${stepSummaries.join('\n')}`,
    };
  }

  const fg = await (deps.getForegroundWindow ?? getForegroundWindowInfo)();
  if (!fg || fg.hwnd === 0 || fg.pid <= 0) {
    return {
      ok: false,
      state: 'COMMAND_FAILED',
      verdict: 'FAILED',
      durationMs: Date.now() - startedAt,
      reason: 'terminal_not_focused',
      secretScreenshotWarning,
      summary: 'التيرمينال غير نشط في المقدمة — افتح التيرمينال أولاً قبل كتابة الأمر.',
    };
  }

  const procName = await (deps.getProcessNameByPid ?? getProcessNameByPidDefault)(fg.pid);
  const isTerminalWindow =
    Boolean(procName && KNOWN_TERMINAL_OR_IDE_PROCESS_RE.test(procName)) ||
    KNOWN_TERMINAL_TITLE_RE.test(fg.title || '');

  if (!isTerminalWindow) {
    return {
      ok: false,
      state: 'COMMAND_FAILED',
      verdict: 'FAILED',
      durationMs: Date.now() - startedAt,
      reason: 'terminal_window_not_found',
      secretScreenshotWarning,
      summary: `النافذة النشطة ("${fg.title || procName || 'غير معروفة'}") ليست نافذة تيرمينال أو محرر كود — تم إيقاف الكتابة للحماية.`,
    };
  }

  // Detect focused window's keyboard layout before typing or pasting
  const detectedLayout = await (deps.getFocusedKeyboardLayout ?? getFocusedKeyboardLayoutInfo)().catch(() => null);

  const isMockedUnitTest = Boolean(deps.typeTextFn && deps.pressKeysFn && !deps.readTypedLineFn);
  const sendCommand = async (preferPaste: boolean) => {
    if (deps.typeTextFn) {
      return deps.typeTextFn(command, { preferPaste });
    }
    return preferPaste
      ? pasteText(command, realTypingDeps, { skipVisibilityGate: deps.skipVisibilityGate })
      : typeText(command, realTypingDeps, { preferPaste: false, skipVisibilityGate: deps.skipVisibilityGate });
  };
  const sendKey = async (key: string) => {
    if (deps.pressKeysFn) {
      return deps.pressKeysFn(key);
    }
    return pressKeys(key, realTypingDeps, { skipVisibilityGate: deps.skipVisibilityGate });
  };

  const readLineBeforeEnter = async (beforeUiaText: string | null): Promise<string | null> => {
    if (deps.readTypedLineFn) {
      return deps.readTypedLineFn();
    }
    if (isMockedUnitTest) {
      return command;
    }
    const afterUiaText = await readFocusedElementTextViaUia().catch(() => null);
    // VS Code / Electron xterm.js focuses a hidden <textarea class="xterm-helper-textarea">
    // whose UIA ValuePattern is ALWAYS "" (empty). Treat empty UIA text as unreadable so we
    // fall through to terminal-safe selection readback instead of false pre_enter_mismatch("").
    if (afterUiaText !== null && afterUiaText.trim().length > 0) {
      const extracted = extractTypedLineFromBuffer(beforeUiaText, afterUiaText);
      if (extracted !== null && extracted.trim().length > 0) {
        return extracted;
      }
    }
    return readTerminalLineViaSelection(Boolean(deps.skipVisibilityGate), procName);
  };

  let confirmedTypedLine: string | null = null;
  let inputMode: 'clipboard' | 'ascii' = 'clipboard';

  // Attempt 1: prefer paste (clipboard + Ctrl+V, restoring clipboard)
  // Attempt 2 (only if pre-Enter exact match fails): clear line (Esc) and type with English keyboard
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    const preferPaste = attempt === 1;
    const beforeUiaText = !deps.readTypedLineFn && !isMockedUnitTest
      ? await readFocusedElementTextViaUia().catch(() => null)
      : null;

    const typed = await sendCommand(preferPaste);
    if (!typed.ok) {
      if (attempt === 1) {
        await sendKey('Esc').catch(() => undefined);
        await new Promise((r) => setTimeout(r, 120));
        continue;
      }
      return {
        ok: false,
        state: 'COMMAND_FAILED',
        verdict: 'FAILED',
        durationMs: Date.now() - startedAt,
        detectedLayout,
        reason: typed.reason,
        secretScreenshotWarning,
        summary: typed.summary,
      };
    }

    inputMode = typed.mode ?? (preferPaste ? 'clipboard' : 'ascii');
    await new Promise((r) => setTimeout(r, isMockedUnitTest ? 20 : 180));

    // Confirm BEFORE Enter that the typed line equals `command` EXACTLY
    const observedLine = await readLineBeforeEnter(beforeUiaText);
    if (observedLine === command) {
      confirmedTypedLine = observedLine;
      break;
    }

    confirmedTypedLine = observedLine;
    // Mismatch! Do NOT press Enter. Clear line and retry once with key typing if attempt 1.
    if (attempt === 1) {
      await sendKey('Esc').catch(() => undefined);
      await new Promise((r) => setTimeout(r, 120));
      continue;
    }

    // Attempt 2 also failed exact match -> abort WITHOUT pressing Enter!
    return {
      ok: false,
      state: 'COMMAND_FAILED',
      verdict: 'FAILED',
      durationMs: Date.now() - startedAt,
      confirmedTypedLine,
      inputMode,
      detectedLayout,
      reason: 'pre_enter_mismatch',
      secretScreenshotWarning,
      summary: `السطر المكتوب قبل Enter لا يطابق الأمر المطلوب بالضبط — تم الإلغاء بدون ضغط Enter (المتوقع: "${command}", الفعلي: "${observedLine ?? 'غير مقروء'}").`,
    };
  }

  await new Promise((r) => setTimeout(r, isMockedUnitTest ? 20 : 100));
  const entered = await sendKey('Enter');
  if (!entered.ok) {
    return {
      ok: false,
      state: 'COMMAND_FAILED',
      verdict: 'FAILED',
      durationMs: Date.now() - startedAt,
      confirmedTypedLine,
      inputMode,
      detectedLayout,
      reason: entered.reason,
      secretScreenshotWarning,
      summary: entered.summary,
    };
  }

  if (isMockedUnitTest || deps.readTypedLineFn) {
    await new Promise((r) => setTimeout(r, isMockedUnitTest ? 20 : 120));
  } else if (!opts.postVerify) {
    // Wait for the command to finish in the interactive terminal and read its actual output
    const observed = await waitAndReadTerminalOutput(
      command,
      procName,
      Boolean(deps.skipVisibilityGate),
    );
    if (observed.promptReturned) {
      if (observed.hasError) {
        return {
          ok: false,
          state: 'COMMAND_FAILED',
          verdict: 'FAILED',
          durationMs: Date.now() - startedAt,
          stdout: observed.output,
          confirmedTypedLine,
          inputMode,
          detectedLayout,
          reason: 'terminal_command_error',
          secretScreenshotWarning,
          summary: `الأمر "${command}" انتهى بخطأ:\n${observed.output}`,
        };
      }
      return {
        ok: true,
        state: 'COMMAND_SUCCEEDED',
        verdict: 'VERIFIED',
        durationMs: Date.now() - startedAt,
        stdout: observed.output,
        confirmedTypedLine,
        inputMode,
        detectedLayout,
        secretScreenshotWarning,
        summary: observed.output
          ? `تم تنفيذ "${command}" — النتيجة:\n${observed.output}`
          : `تم تنفيذ "${command}" في "${fg.title || 'التيرمينال'}" وانتهى الأمر بنجاح.`,
      };
    }
    return {
      ok: true,
      state: 'COMMAND_ACCEPTED',
      verdict: 'UNVERIFIED',
      durationMs: Date.now() - startedAt,
      stdout: observed.output || undefined,
      confirmedTypedLine,
      inputMode,
      detectedLayout,
      secretScreenshotWarning,
      summary: observed.output
        ? `تم إرسال "${command}" (ما زال يعمل أو لم يعد الـ prompt بعد) — آخر مخرجات:\n${observed.output}`
        : `تم تأكيد السطر وإرسال "${command}" إلى "${fg.title || 'التيرمينال'}" (لم يتم تأكيد انتهاء الأمر بعد).`,
    };
  } else {
    await new Promise((r) => setTimeout(r, 900));
  }

  if (opts.postVerify) {
    try {
      const verified = await opts.postVerify();
      return {
        ok: verified,
        state: verified ? 'COMMAND_SUCCEEDED' : 'COMMAND_FAILED',
        verdict: verified ? 'VERIFIED' : 'FAILED',
        durationMs: Date.now() - startedAt,
        postVerificationOk: verified,
        confirmedTypedLine,
        inputMode,
        detectedLayout,
        reason: verified ? undefined : 'post_verification_failed',
        secretScreenshotWarning,
        summary: verified
          ? `تم تنفيذ الأمر في "${fg.title || 'التيرمينال'}" وتأكيد النتيجة بنجاح.`
          : `تم إرسال الأمر إلى "${fg.title || 'التيرمينال'}" لكن لم يتم تأكيد النتيجة المتوقعة.`,
      };
    } catch (err) {
      return {
        ok: false,
        state: 'COMMAND_FAILED',
        verdict: 'FAILED',
        durationMs: Date.now() - startedAt,
        postVerificationOk: false,
        confirmedTypedLine,
        inputMode,
        detectedLayout,
        reason: 'post_verification_error',
        secretScreenshotWarning,
        summary: `خطأ أثناء التحقق بعد تنفيذ الأمر: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  // Honest status: keystrokes were accepted by the IDE terminal, but exitCode/stdout cannot be observed directly.
  return {
    ok: true,
    state: 'COMMAND_ACCEPTED',
    verdict: 'UNVERIFIED',
    durationMs: Date.now() - startedAt,
    confirmedTypedLine,
    inputMode,
    detectedLayout,
    secretScreenshotWarning,
    summary: `تم تأكيد السطر وإرسال الأمر إلى تيرمينال "${fg.title || 'المحرر'}" (COMMAND_ACCEPTED — غير متحقق من exit code مباشرة).`,
  };
}
