/**
 * Real system mouse cursor visibility + small "what is on screen" helpers used by the
 * Devuse pointer overlay. Hiding replaces the standard cursor shapes with a fully
 * transparent one (SetSystemCursor); restoring reloads the user's own scheme from the
 * registry (SPI_SETCURSORS), so nothing of the user's configuration is ever lost.
 */
import { spawnSync } from 'node:child_process';
import { runInPsWorker } from './psWorker';

export async function hideSystemCursors(): Promise<boolean> {
  try {
    await runInPsWorker('[DevuseWin.Native]::HideAllCursors()', 8000);
    return true;
  } catch {
    return false;
  }
}

export async function restoreSystemCursors(): Promise<boolean> {
  try {
    await runInPsWorker('[DevuseWin.Native]::RestoreCursors()', 8000);
    return true;
  } catch {
    return false;
  }
}

/** Blocking restore for process exit / crash paths where the async worker may already be gone. */
export function restoreSystemCursorsSync(): void {
  const script =
    "Add-Type -Namespace DevuseCur -Name N -MemberDefinition '[DllImport(\"user32.dll\", SetLastError = true)] public static extern bool SystemParametersInfo(uint a, uint b, IntPtr c, uint d);'; [void][DevuseCur.N]::SystemParametersInfo(0x57,0,[IntPtr]::Zero,0)";
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  try {
    spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], {
      windowsHide: true,
      timeout: 10_000,
    });
  } catch {
    // best effort
  }
}

export interface ForegroundAppNameInfo {
  description: string;
  processName: string;
}

/** Friendly name of the foreground application (e.g. "Google Chrome", "Figma"). */
export async function getForegroundAppName(): Promise<ForegroundAppNameInfo | null> {
  const script = [
    '$fg=[DevuseWin.Native]::GetForegroundWindow();',
    'if($fg -eq [IntPtr]::Zero){ @{ok=$false}|ConvertTo-Json -Compress } else {',
    '  [uint32]$p=0; [void][DevuseWin.Native]::GetWindowThreadProcessId($fg,[ref]$p);',
    '  $pr=Get-Process -Id $p -ErrorAction SilentlyContinue;',
    '  if(-not $pr){ @{ok=$false}|ConvertTo-Json -Compress } else {',
    '    $d=""; try { $x=$pr.MainModule.FileVersionInfo.FileDescription; if($x){ $d=[string]$x } } catch {};',
    '    @{ok=$true;d=$d;p=[string]$pr.ProcessName}|ConvertTo-Json -Compress',
    '  }',
    '}',
  ].join(' ');
  try {
    const out = await runInPsWorker(script, 3000);
    if (!out) return null;
    const parsed = JSON.parse(out) as { ok?: boolean; d?: string; p?: string };
    if (!parsed.ok) return null;
    return { description: parsed.d ?? '', processName: parsed.p ?? '' };
  } catch {
    return null;
  }
}

export interface UiaElementLabel {
  name: string;
  controlType: string;
}

/**
 * Name + control type of the UI element under a normalized (0..1) primary-screen point.
 * Used to make the pointer caption smart ("Click: Send") without any model call.
 */
export async function getUiaElementLabelAtNorm(xNorm: number, yNorm: number): Promise<UiaElementLabel | null> {
  if (!Number.isFinite(xNorm) || !Number.isFinite(yNorm)) return null;
  const x = Math.max(0, Math.min(1, xNorm)).toFixed(5);
  const y = Math.max(0, Math.min(1, yNorm)).toFixed(5);
  const script = [
    'Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes,WindowsBase,System.Windows.Forms -ErrorAction SilentlyContinue;',
    '$sb=[System.Windows.Forms.Screen]::PrimaryScreen.Bounds;',
    `$pt=New-Object System.Windows.Point(($sb.X + ${x} * $sb.Width), ($sb.Y + ${y} * $sb.Height));`,
    '$el=[System.Windows.Automation.AutomationElement]::FromPoint($pt);',
    'if(-not $el){ @{ok=$false}|ConvertTo-Json -Compress } else {',
    '  @{ok=$true;n=[string]$el.Current.Name;ct=[string]$el.Current.ControlType.ProgrammaticName}|ConvertTo-Json -Compress',
    '}',
  ].join(' ');
  try {
    const out = await runInPsWorker(script, 1800);
    if (!out) return null;
    const parsed = JSON.parse(out) as { ok?: boolean; n?: string; ct?: string };
    if (!parsed.ok) return null;
    return { name: (parsed.n ?? '').trim(), controlType: (parsed.ct ?? '').replace(/^ControlType\./, '') };
  } catch {
    return null;
  }
}
