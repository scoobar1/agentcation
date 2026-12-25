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
import {
  DESTRUCTIVE_CONFIRMABLE_PATTERNS,
  HARD_BLOCKED_COMMAND_PATTERNS,
  isPathAllowed,
} from './localTools';
import { runInPsWorker } from './psWorker';
import { pressKeys, typeText } from './typingTools';
import { assertVisibleAndActive } from './visibilityGate';
import {
  ensureForeground,
  getForegroundWindowInfo,
  withEnglishKeyboard,
  type ForegroundInfo,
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
  getProcessNameByPid?: (pid: number) => Promise<string | null>;
  typeTextFn?: (text: string) => Promise<{ ok: boolean; summary: string; reason?: string }>;
  pressKeysFn?: (keys: string) => Promise<{ ok: boolean; summary: string; reason?: string }>;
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
export function classifyTerminalCommandSafety(
  command: string,
  opts: { source: 'user_literal' | 'brain_generated'; isRemote?: boolean },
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
  for (const rule of DESTRUCTIVE_CONFIRMABLE_PATTERNS) {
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
  if (opts.isRemote) {
    return {
      allowed: true,
      requiresConfirmation: true,
      risk: 'high',
      destructive: false,
      reason: `أمر تيرمينال قادم من الموبايل يتطلب موافقة على الكمبيوتر: ${trimmed}`,
    };
  }
  if (opts.source === 'brain_generated') {
    return {
      allowed: true,
      requiresConfirmation: true,
      risk: 'low',
      destructive: false,
      reason: `تأكيد تنفيذ الأمر المقترح في التيرمينال: ${trimmed}`,
    };
  }
  return {
    allowed: true,
    requiresConfirmation: false,
    risk: 'low',
    destructive: false,
    reason: 'أمر مباشر من المستخدم.',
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

async function countShellChildProcesses(): Promise<number> {
  try {
    const out = await runInPsWorker(
      '@(Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.ProcessName -match "^(powershell|pwsh|cmd|bash|conhost|wsl)$" }).Count',
      3500,
    );
    const n = Number(out.trim());
    return Number.isFinite(n) ? n : 0;
  } catch {
    return 0;
  }
}

/**
 * Deterministically focus the target IDE window (asking if multiple project windows are open),
 * ensure English keyboard layout, open a NEW terminal (never a blind toggle), and verify
 * that a new shell process was actually spawned (shellsAfter > shellsBefore).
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
  const windows = await (deps.listOpenIdeWindowsFn ?? listOpenIdeWindows)(ideFilter);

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
  const countShells = deps.countShellsFn ?? countShellChildProcesses;
  const shellsBefore = await countShells();
  const pressFn = deps.pressKeysFn ?? ((k: string) => withEnglishKeyboard(() => pressKeys(k)));
  const keyRes = await pressFn(spec.newTerminalKey);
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

  // Poll up to 4.5s for the IDE to finish spawning the new shell process
  // (VS Code / Cursor can take 1.5-4s while the workbench is still booting).
  const isMocked = Boolean(deps.countShellsFn);
  const maxPolls = isMocked ? 1 : 10;
  const pollIntervalMs = isMocked ? 50 : 450;
  let fgAfter: ForegroundInfo | null = null;
  let shellsAfter = shellsBefore;
  let newShellSpawned = false;

  for (let i = 0; i < maxPolls; i += 1) {
    await new Promise((r) => setTimeout(r, i === 0 && !isMocked ? 800 : pollIntervalMs));
    fgAfter = await (deps.getForegroundWindow ?? getForegroundWindowInfo)();
    shellsAfter = await countShells();
    if (shellsAfter > shellsBefore) {
      newShellSpawned = true;
      break;
    }
  }
  if (newShellSpawned && !isMocked) {
    // Give the freshly spawned shell prompt a brief moment to initialize before typing.
    await new Promise((r) => setTimeout(r, 500));
  }
  const stillFocused = Boolean(
    fgAfter && fgAfter.hwnd !== 0 && (fgAfter.pid === target.pid || fgAfter.pid > 0),
  );
  // Strict verification: a new shell process MUST have spawned (never >=)
  const terminalVerified = stillFocused && newShellSpawned;

  return {
    ok: terminalVerified,
    ide: target.ide,
    windowTitle: target.title,
    shortcutUsed: spec.newTerminalKey,
    terminalFocused: terminalVerified,
    reason: terminalVerified ? undefined : 'terminal_not_verified',
    summary: terminalVerified
      ? `تم فتح تيرمينال جديد في ${spec.label} (${spec.newTerminalKey}) والتأكد من تشغيل الـ Shell بنجاح.`
      : `ضغطت ${spec.newTerminalKey} في ${spec.label} لكن لم يتم رصد فتح تيرمينال جديد.`,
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
 * Send a command to an already-focused IDE/terminal window ONLY after verifying
 * that the foreground window is genuinely a known IDE or terminal process.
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

  const typed = await (deps.typeTextFn ?? typeText)(command);
  if (!typed.ok) {
    return {
      ok: false,
      state: 'COMMAND_FAILED',
      verdict: 'FAILED',
      durationMs: Date.now() - startedAt,
      reason: typed.reason,
      secretScreenshotWarning,
      summary: typed.summary,
    };
  }

  await new Promise((r) => setTimeout(r, 150));
  const entered = await (deps.pressKeysFn ?? pressKeys)('Enter');
  if (!entered.ok) {
    return {
      ok: false,
      state: 'COMMAND_FAILED',
      verdict: 'FAILED',
      durationMs: Date.now() - startedAt,
      reason: entered.reason,
      secretScreenshotWarning,
      summary: entered.summary,
    };
  }

  await new Promise((r) => setTimeout(r, 900));

  if (opts.postVerify) {
    try {
      const verified = await opts.postVerify();
      return {
        ok: verified,
        state: verified ? 'COMMAND_SUCCEEDED' : 'COMMAND_FAILED',
        verdict: verified ? 'VERIFIED' : 'FAILED',
        durationMs: Date.now() - startedAt,
        postVerificationOk: verified,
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
    secretScreenshotWarning,
    summary: `تم إرسال الأمر إلى تيرمينال "${fg.title || 'المحرر'}" (COMMAND_ACCEPTED — غير متحقق من exit code مباشرة).`,
  };
}
