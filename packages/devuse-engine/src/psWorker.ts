/**
 * Persistent PowerShell Worker: keeps one hidden powershell.exe process alive
 * with Win32 P/Invoke loaded once, eliminating ~900ms cold PS startup per call.
 * Commands are serialized through a promise queue using a unique sentinel line.
 *
 * Reliability guarantees:
 * - Captures stderr (never silently ignored).
 * - Isolates each job with unique stdout/stderr sentinels.
 * - Kills and resets the PowerShell worker on timeout so hung scripts never
 *   leave orphan processes or pollute subsequent queued commands.
 */
import { spawn, type ChildProcessByStdio } from 'node:child_process';
import type { Readable, Writable } from 'node:stream';
import { getAppLogger } from './appLogger';

const P_INVOKE_CS_MEMBERS = [
  '[DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();',
  '[DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint p);',
  '[DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);',
  '[DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int c);',
  '[DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);',
  '[DllImport("user32.dll")] public static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);',
  '[DllImport("user32.dll")] public static extern IntPtr GetKeyboardLayout(uint idThread);',
  '[DllImport("user32.dll")] public static extern void keybd_event(byte bVk, byte bScan, int dwFlags, int dwExtraInfo);',
  '[DllImport("user32.dll")] public static extern bool AllowSetForegroundWindow(int dwProcessId);',
  '[DllImport("user32.dll")] public static extern void SwitchToThisWindow(IntPtr hWnd, bool fAltTab);',
  '[DllImport("user32.dll")] public static extern bool MoveWindow(IntPtr hWnd, int X, int Y, int nWidth, int nHeight, bool bRepaint);',
  '[DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);',
  '[DllImport("user32.dll")] public static extern IntPtr GetTopWindow(IntPtr hWnd);',
  '[DllImport("user32.dll")] public static extern IntPtr GetWindow(IntPtr hWnd, uint uCmd);',
  '[DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();',
].join(' ');

const P_INVOKE_INIT = [
  "$ErrorActionPreference='Continue'",
  '[Console]::OutputEncoding=[Text.Encoding]::UTF8',
  '[Console]::InputEncoding=[Text.Encoding]::UTF8',
  `Add-Type -Namespace DevuseWin -Name Native -MemberDefinition '${P_INVOKE_CS_MEMBERS}'`,
].join('; ');

type PsWorkerProc = ChildProcessByStdio<Writable, Readable, Readable>;

export interface PsWorkerResult {
  ok: boolean;
  stdout: string;
  stderr: string;
  durationMs: number;
  timedOut: boolean;
  error?: string;
}

let proc: PsWorkerProc | null = null;
let initialized = false;
let queue: Promise<void> = Promise.resolve();
let reqCounter = 0;

function killWorkerProcess(target: PsWorkerProc | null): void {
  if (!target) return;
  try {
    if (!target.killed && target.exitCode === null) {
      target.kill('SIGKILL');
    }
  } catch {
    try {
      target.kill();
    } catch {
      // process already terminated
    }
  }
  if (proc === target) {
    proc = null;
    initialized = false;
  }
}

function ensureWorker(): PsWorkerProc {
  if (proc && !proc.killed && proc.exitCode === null) {
    return proc;
  }
  initialized = false;
  const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-NoExit', '-Command', '-'], {
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    shell: false,
  });
  child.unref();
  (child.stdin as unknown as { unref?: () => void })?.unref?.();
  (child.stdout as unknown as { unref?: () => void })?.unref?.();
  (child.stderr as unknown as { unref?: () => void })?.unref?.();
  child.once('exit', () => {
    if (proc === child) {
      proc = null;
      initialized = false;
    }
  });
  proc = child;
  return child;
}

export function runInPsWorkerDetailed(
  script: string,
  timeoutMs = 4000,
  signal?: AbortSignal,
): Promise<PsWorkerResult> {
  const job = queue.then(async (): Promise<PsWorkerResult> => {
    const startedAt = Date.now();
    if (signal?.aborted) {
      return {
        ok: false,
        stdout: '',
        stderr: '',
        durationMs: 0,
        timedOut: false,
        error: 'aborted',
      };
    }

    const child = ensureWorker();
    const id = ++reqCounter;
    const startSentinel = `__DEVUSE_START_${id}__`;
    const doneSentinel = `__DEVUSE_DONE_${id}__`;
    const prefix = initialized ? '' : `${P_INVOKE_INIT}; `;
    initialized = true;

    return new Promise<PsWorkerResult>((resolve) => {
      let stdoutBuf = '';
      let stderrBuf = '';
      let settled = false;

      const cleanup = () => {
        clearTimeout(timer);
        child.stdout.off('data', onStdout);
        child.stderr.off('data', onStderr);
        child.off('exit', onExit);
        child.off('error', onError);
        signal?.removeEventListener('abort', onAbort);
      };

      const finish = (res: PsWorkerResult) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(res);
      };

      const onAbort = () => {
        killWorkerProcess(child);
        finish({
          ok: false,
          stdout: '',
          stderr: stderrBuf.trim(),
          durationMs: Date.now() - startedAt,
          timedOut: false,
          error: 'aborted',
        });
      };

      const onExit = (code: number | null) => {
        finish({
          ok: false,
          stdout: stdoutBuf.trim(),
          stderr: stderrBuf.trim(),
          durationMs: Date.now() - startedAt,
          timedOut: false,
          error: `psWorker exited unexpectedly (code ${String(code)})`,
        });
      };

      const onError = (err: Error) => {
        killWorkerProcess(child);
        finish({
          ok: false,
          stdout: stdoutBuf.trim(),
          stderr: stderrBuf.trim(),
          durationMs: Date.now() - startedAt,
          timedOut: false,
          error: err.message,
        });
      };

      const timer = setTimeout(() => {
        // Kill hung worker so it cannot leak or pollute the next command in the queue
        killWorkerProcess(child);
        try {
          getAppLogger().warn(`[psWorker] timeout after ${timeoutMs}ms (job #${id}); worker recycled`);
        } catch {
          // logging must never break execution
        }
        finish({
          ok: false,
          stdout: stdoutBuf.trim(),
          stderr: stderrBuf.trim(),
          durationMs: Date.now() - startedAt,
          timedOut: true,
          error: 'psWorker timeout',
        });
      }, timeoutMs);

      const onStderr = (chunk: Buffer | string) => {
        stderrBuf += chunk.toString();
      };

      const onStdout = (chunk: Buffer | string) => {
        stdoutBuf += chunk.toString();
        const doneIdx = stdoutBuf.indexOf(doneSentinel);
        if (doneIdx >= 0) {
          const startIdx = stdoutBuf.indexOf(startSentinel);
          const sliceStart = startIdx >= 0 ? startIdx + startSentinel.length : 0;
          const cleanOut = stdoutBuf.slice(sliceStart, doneIdx).trim();
          const cleanErr = stderrBuf.trim();
          if (cleanErr) {
            try {
              getAppLogger().warn(`[psWorker] stderr (job #${id}): ${cleanErr.slice(0, 300)}`);
            } catch {
              // logging must never break execution
            }
          }
          finish({
            ok: true,
            stdout: cleanOut,
            stderr: cleanErr,
            durationMs: Date.now() - startedAt,
            timedOut: false,
          });
        }
      };

      child.stdout.on('data', onStdout);
      child.stderr.on('data', onStderr);
      child.once('exit', onExit);
      child.once('error', onError);
      signal?.addEventListener('abort', onAbort, { once: true });

      const safeScript = script.replace(/\r?\n/g, '; ');
      const payload = [
        `${prefix}[Console]::Out.WriteLine('${startSentinel}');`,
        `try { & { ${safeScript} } } catch { [Console]::Error.WriteLine($_.Exception.Message) };`,
        `[Console]::Out.WriteLine('${doneSentinel}'); [Console]::Out.Flush(); [Console]::Error.Flush()`,
      ].join('\n') + '\n';

      try {
        child.stdin.write(payload, 'utf8');
      } catch (err) {
        killWorkerProcess(child);
        finish({
          ok: false,
          stdout: '',
          stderr: stderrBuf.trim(),
          durationMs: Date.now() - startedAt,
          timedOut: false,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    });
  });

  queue = job.then(
    () => undefined,
    () => undefined,
  );
  return job;
}

export async function runInPsWorker(script: string, timeoutMs = 4000): Promise<string> {
  const res = await runInPsWorkerDetailed(script, timeoutMs);
  if (!res.ok) {
    throw new Error(res.error || 'psWorker failed');
  }
  return res.stdout;
}

export function stopPsWorker(): void {
  killWorkerProcess(proc);
}
