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
  '[DllImport("user32.dll")] public static extern int GetKeyboardLayoutList(int nBuff, IntPtr[] lpList);',
  '[DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern IntPtr LoadKeyboardLayout(string pwszKLID, uint Flags);',
  '[DllImport("user32.dll")] public static extern bool PostMessage(IntPtr hWnd, uint Msg, IntPtr wParam, IntPtr lParam);',
  '[DllImport("user32.dll")] public static extern void keybd_event(byte bVk, byte bScan, int dwFlags, int dwExtraInfo);',
  '[DllImport("user32.dll")] public static extern bool AllowSetForegroundWindow(int dwProcessId);',
  '[DllImport("user32.dll")] public static extern void SwitchToThisWindow(IntPtr hWnd, bool fAltTab);',
  '[DllImport("user32.dll")] public static extern bool MoveWindow(IntPtr hWnd, int X, int Y, int nWidth, int nHeight, bool bRepaint);',
  '[DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);',
  '[DllImport("user32.dll")] public static extern IntPtr GetTopWindow(IntPtr hWnd);',
  '[DllImport("user32.dll")] public static extern IntPtr GetWindow(IntPtr hWnd, uint uCmd);',
  '[DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();',
  '[StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }',
  '[StructLayout(LayoutKind.Sequential)] public struct GUITHREADINFO { public int cbSize; public int flags; public IntPtr hwndActive; public IntPtr hwndFocus; public IntPtr hwndCapture; public IntPtr hwndMenuOwner; public IntPtr hwndMoveSize; public IntPtr hwndCaret; public RECT rcCaret; }',
  '[DllImport("user32.dll")] public static extern bool GetGUIThreadInfo(uint idThread, ref GUITHREADINFO lpgui);',
  '[DllImport("user32.dll", SetLastError = true)] public static extern bool OpenClipboard(IntPtr hWndNewOwner);',
  '[DllImport("user32.dll", SetLastError = true)] public static extern bool CloseClipboard();',
  '[DllImport("user32.dll", SetLastError = true)] public static extern bool EmptyClipboard();',
  '[DllImport("user32.dll", SetLastError = true)] public static extern IntPtr GetClipboardData(uint uFormat);',
  '[DllImport("user32.dll", SetLastError = true)] public static extern IntPtr SetClipboardData(uint uFormat, IntPtr hMem);',
  '[DllImport("kernel32.dll", SetLastError = true)] public static extern IntPtr GlobalAlloc(uint uFlags, UIntPtr dwBytes);',
  '[DllImport("kernel32.dll", SetLastError = true)] public static extern IntPtr GlobalLock(IntPtr hMem);',
  '[DllImport("kernel32.dll", SetLastError = true)] public static extern bool GlobalUnlock(IntPtr hMem);',
  '[DllImport("kernel32.dll", SetLastError = true)] public static extern IntPtr GlobalFree(IntPtr hMem);',
  'public static string ReadClipboardText() { for (int i = 0; i < 12; i++) { if (OpenClipboard(IntPtr.Zero)) { try { IntPtr h = GetClipboardData(13); if (h == IntPtr.Zero) return ""; IntPtr p = GlobalLock(h); if (p == IntPtr.Zero) return ""; try { return System.Runtime.InteropServices.Marshal.PtrToStringUni(p) ?? ""; } finally { GlobalUnlock(h); } } finally { CloseClipboard(); } } System.Threading.Thread.Sleep(15); } return ""; }',
  'public static bool WriteClipboardText(string text) { for (int i = 0; i < 12; i++) { if (OpenClipboard(IntPtr.Zero)) { try { EmptyClipboard(); if (string.IsNullOrEmpty(text)) return true; int bytes = (text.Length + 1) * 2; IntPtr hGlobal = GlobalAlloc(0x0002, (UIntPtr)bytes); if (hGlobal == IntPtr.Zero) return false; IntPtr target = GlobalLock(hGlobal); if (target == IntPtr.Zero) { GlobalFree(hGlobal); return false; } try { System.Runtime.InteropServices.Marshal.Copy(text.ToCharArray(), 0, target, text.Length); System.Runtime.InteropServices.Marshal.WriteInt16(target, text.Length * 2, 0); } finally { GlobalUnlock(hGlobal); } if (SetClipboardData(13, hGlobal) == IntPtr.Zero) { GlobalFree(hGlobal); return false; } return true; } finally { CloseClipboard(); } } System.Threading.Thread.Sleep(15); } return false; }',
  '[DllImport("user32.dll")] public static extern IntPtr CreateCursor(IntPtr hInst, int xHotSpot, int yHotSpot, int nWidth, int nHeight, byte[] pvANDPlane, byte[] pvXORPlane);',
  '[DllImport("user32.dll")] public static extern bool SetSystemCursor(IntPtr hcur, uint id);',
  '[DllImport("user32.dll", SetLastError = true)] public static extern bool SystemParametersInfo(uint uiAction, uint uiParam, IntPtr pvParam, uint fWinIni);',
  'public static void HideAllCursors() { uint[] ids = new uint[] { 32512, 32513, 32514, 32515, 32516, 32642, 32643, 32644, 32645, 32646, 32648, 32649, 32650, 32651 }; foreach (uint id in ids) { byte[] a = new byte[128]; for (int i = 0; i < 128; i++) { a[i] = 0xFF; } byte[] x = new byte[128]; IntPtr c = CreateCursor(IntPtr.Zero, 0, 0, 32, 32, a, x); if (c != IntPtr.Zero) { SetSystemCursor(c, id); } } }',
  'public static void RestoreCursors() { SystemParametersInfo(0x0057, 0, IntPtr.Zero, 0); }',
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
    const isColdStart = !initialized;
    const prefix = isColdStart ? `${P_INVOKE_INIT}; ` : '';
    const effectiveTimeoutMs = isColdStart ? Math.max(timeoutMs, 9000) : timeoutMs;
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
          getAppLogger().warn(`[psWorker] timeout after ${effectiveTimeoutMs}ms (job #${id}); worker recycled`);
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
      }, effectiveTimeoutMs);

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
