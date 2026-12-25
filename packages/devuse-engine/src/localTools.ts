/**
 * Safe local project, PowerShell, emulator, Cursor, and keyboard tools
 * used by Devuse Brain before falling back to visual mouse control.
 */
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { Key, keyboard } from '@computer-use/nut-js';
import { listApps, openAppByQuery } from './appFlow';
import { assertVisibleAndActive } from './visibilityGate';

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

const execFileAsync = promisify(execFile);

export const DEFAULT_ALLOWED_DIRS = ['C:\\devuse', 'C:\\agenticatipon'];

const SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  '.next',
  'dist',
  'build',
  '.venv',
  'venv',
  '__pycache__',
  'target',
  '.turbo',
]);

const SENSITIVE_NAME_PATTERNS: RegExp[] = [
  /^\.env(\..+)?$/i,
  /secret/i,
  /password/i,
  /credential/i,
  /\.pem$/i,
  /\.pfx$/i,
  /\.p12$/i,
  /^id_rsa/i,
  /^id_ed25519/i,
  /api[-_]?key/i,
  /auth[-_]?token/i,
];

export const HARD_BLOCKED_COMMAND_PATTERNS: Array<{ pattern: RegExp; reason: string }> = [
  { pattern: /\bformat-[a-z]+/i, reason: 'Formatting commands are blocked.' },
  { pattern: /(^|[\s;|&])format(\s|$)/i, reason: 'Format command is blocked.' },
  { pattern: /\bdiskpart\b/i, reason: 'diskpart is blocked.' },
  { pattern: /\bbcdedit\b/i, reason: 'bcdedit is blocked.' },
  {
    pattern: /\bset-executionpolicy\b/i,
    reason: 'Changing PowerShell execution policy is blocked.',
  },
  { pattern: /-verb\s+runas\b/i, reason: 'Elevated (RunAs) execution is blocked.' },
  {
    pattern: /\bnet\s+(user|localgroup)\b/i,
    reason: 'Account/group changes are blocked.',
  },
  {
    pattern: /\.env(\b|\.)/i,
    reason: 'Accessing .env files is blocked.',
  },
];

export const DESTRUCTIVE_CONFIRMABLE_PATTERNS: Array<{ pattern: RegExp; reason: string }> = [
  { pattern: /\bremove-item\b/i, reason: 'File deletion is blocked.' },
  { pattern: /(^|[\s;|&])rm(\s|$)/i, reason: 'File deletion (rm) is blocked.' },
  {
    pattern: /(^|[\s;|&])(del|erase|rmdir|rd)(\s|$)/i,
    reason: 'File/directory deletion is blocked.',
  },
  {
    pattern: /\bgit\s+push\b.*(--force\b|-f\b|--force-with-lease\b)/i,
    reason: 'git force push requires explicit approval.',
  },
  {
    pattern: /\bgit\s+reset\s+--hard\b/i,
    reason: 'git reset --hard requires explicit approval.',
  },
  {
    pattern: /\breg(\.exe)?\s+(add|delete|import|unload)\b/i,
    reason: 'Registry modifications are blocked.',
  },
  {
    pattern: /\b(invoke-expression|iex)\b/i,
    reason: 'Dynamic expression execution (iex) is blocked.',
  },
  {
    pattern: /(invoke-webrequest|iwr|curl|wget).*\|\s*(iex|sh|bash|powershell|pwsh)/i,
    reason: 'Piping remote downloads into a shell is blocked.',
  },
  {
    pattern: /\b(shutdown|restart-computer|stop-computer|reboot)\b/i,
    reason: 'System power commands are blocked.',
  },
  { pattern: /\b(icacls|takeown)\b/i, reason: 'Permission changes are blocked.' },
  { pattern: /\bschtasks\b/i, reason: 'Scheduled task changes are blocked.' },
];

const BLOCKED_COMMAND_PATTERNS: Array<{ pattern: RegExp; reason: string }> = [
  ...HARD_BLOCKED_COMMAND_PATTERNS,
  ...DESTRUCTIVE_CONFIRMABLE_PATTERNS,
];

const ALLOWED_SCRIPT_RUNNERS = [
  'npm',
  'pnpm',
  'yarn',
  'npx',
  'node',
  'python',
  'py',
  'flutter',
  'dotnet',
];

export interface ProjectMatch {
  name: string;
  path: string;
  score: number;
  hasPackageJson: boolean;
  packageName?: string;
  scripts?: Record<string, string>;
  recommendedCommand?: string;
}

export interface LocalToolResult {
  ok: boolean;
  tool: string;
  summary: string;
  data?: unknown;
  error?: string;
}

export function parseAllowedDirs(raw?: string): string[] {
  if (!raw || !raw.trim()) {
    return [...DEFAULT_ALLOWED_DIRS];
  }
  const seen = new Set<string>();
  const result: string[] = [];
  for (const part of raw.split(/[,\r\n;]+/)) {
    const trimmed = part.trim().replace(/^["']|["']$/g, '');
    if (!trimmed) continue;
    const resolved = path.resolve(trimmed);
    const key = resolved.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      result.push(resolved);
    }
  }
  return result.length > 0 ? result : [...DEFAULT_ALLOWED_DIRS];
}

export function isSensitiveFileName(filePath: string): boolean {
  const base = path.basename(filePath);
  return SENSITIVE_NAME_PATTERNS.some((pattern) => pattern.test(base));
}

export function isPathAllowed(
  targetPath: string,
  allowedDirs: string[] = DEFAULT_ALLOWED_DIRS,
): boolean {
  if (!targetPath || !targetPath.trim()) {
    return false;
  }
  if (isSensitiveFileName(targetPath)) {
    return false;
  }
  const resolvedTarget = path.resolve(targetPath).toLowerCase();
  return allowedDirs.some((root) => {
    const resolvedRoot = path.resolve(root).toLowerCase();
    const rootWithSep = resolvedRoot.endsWith(path.sep)
      ? resolvedRoot
      : `${resolvedRoot}${path.sep}`;
    return resolvedTarget === resolvedRoot || resolvedTarget.startsWith(rootWithSep);
  });
}

export function validateSafeCommand(command: string): {
  allowed: boolean;
  reason?: string;
} {
  const trimmed = (command || '').trim();
  if (!trimmed) {
    return { allowed: false, reason: 'Command is empty.' };
  }
  for (const rule of BLOCKED_COMMAND_PATTERNS) {
    if (rule.pattern.test(trimmed)) {
      return { allowed: false, reason: rule.reason };
    }
  }
  return { allowed: true };
}

function normalizeTokenText(text: string): string {
  return text
    .toLowerCase()
    .replace(/[-_./\\]+/g, ' ')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function detectRecommendedCommand(
  dirPath: string,
  scripts: Record<string, string>,
): string | undefined {
  let runner = 'npm';
  if (fs.existsSync(path.join(dirPath, 'pnpm-lock.yaml'))) {
    runner = 'pnpm';
  } else if (fs.existsSync(path.join(dirPath, 'yarn.lock'))) {
    runner = 'yarn';
  }

  if (scripts.dev) {
    return `${runner} run dev`;
  }
  if (scripts.start) {
    return runner === 'npm' ? 'npm start' : `${runner} start`;
  }
  if (scripts.android) {
    return `${runner} run android`;
  }
  const firstScript = Object.keys(scripts)[0];
  return firstScript ? `${runner} run ${firstScript}` : undefined;
}

export function findProject(
  query: string,
  allowedDirs: string[] = DEFAULT_ALLOWED_DIRS,
): { matches: ProjectMatch[]; scannedRoots: string[] } {
  const normalizedQuery = normalizeTokenText(query);
  const queryTokens = normalizedQuery
    .split(' ')
    .filter((token) => token.length > 0 && token !== 'app' && token !== 'project');
  const allTokens = normalizedQuery.split(' ').filter((token) => token.length > 0);
  const activeTokens = queryTokens.length > 0 ? queryTokens : allTokens;

  const matches: ProjectMatch[] = [];
  const scannedRoots: string[] = [];

  const scan = (dirPath: string, depth: number) => {
    if (depth > 3) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dirPath, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (SKIP_DIRS.has(entry.name.toLowerCase())) continue;

      const fullPath = path.join(dirPath, entry.name);
      if (!isPathAllowed(fullPath, allowedDirs)) continue;

      const pkgPath = path.join(fullPath, 'package.json');
      const hasPackageJson = fs.existsSync(pkgPath);
      const normName = normalizeTokenText(entry.name);
      const normPath = normalizeTokenText(fullPath);

      let score = 0;
      if (normalizedQuery && normName === normalizedQuery) {
        score += 100;
      } else if (normalizedQuery && normName.includes(normalizedQuery)) {
        score += 60;
      }

      for (const token of activeTokens) {
        if (normName.includes(token)) {
          score += 25;
        } else if (normPath.includes(token)) {
          score += 8;
        }
      }

      if (hasPackageJson && score > 0) {
        score += 15;
      }

      if (score >= 25 || (normalizedQuery === '' && hasPackageJson)) {
        const match: ProjectMatch = {
          name: entry.name,
          path: fullPath,
          score,
          hasPackageJson,
        };
        if (hasPackageJson && isPathAllowed(pkgPath, allowedDirs)) {
          try {
            const pkgRaw = fs.readFileSync(pkgPath, 'utf8');
            const pkg = JSON.parse(pkgRaw) as {
              name?: string;
              scripts?: Record<string, string>;
            };
            if (typeof pkg.name === 'string') {
              match.packageName = pkg.name;
            }
            if (pkg.scripts && typeof pkg.scripts === 'object') {
              match.scripts = pkg.scripts;
              match.recommendedCommand = detectRecommendedCommand(
                fullPath,
                pkg.scripts,
              );
            }
          } catch {
            // ignore unreadable package.json
          }
        }
        matches.push(match);
      }

      scan(fullPath, depth + 1);
    }
  };

  for (const root of allowedDirs) {
    const resolved = path.resolve(root);
    if (!fs.existsSync(resolved)) continue;
    scannedRoots.push(resolved);
    scan(resolved, 0);
  }

  matches.sort((a, b) => b.score - a.score);
  return {
    matches: matches.slice(0, 8),
    scannedRoots,
  };
}

export async function findEmulatorExe(): Promise<string | null> {
  const candidates: string[] = [];
  if (process.env.ANDROID_HOME) {
    candidates.push(
      path.join(process.env.ANDROID_HOME, 'emulator', 'emulator.exe'),
    );
  }
  if (process.env.ANDROID_SDK_ROOT) {
    candidates.push(
      path.join(process.env.ANDROID_SDK_ROOT, 'emulator', 'emulator.exe'),
    );
  }
  if (process.env.LOCALAPPDATA) {
    candidates.push(
      path.join(
        process.env.LOCALAPPDATA,
        'Android',
        'Sdk',
        'emulator',
        'emulator.exe',
      ),
    );
  }

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }

  try {
    const { stdout } = await execFileAsync('where.exe', ['emulator'], {
      timeout: 5000,
    });
    const firstLine = stdout
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find(Boolean);
    if (firstLine && fs.existsSync(firstLine)) {
      return firstLine;
    }
  } catch {
    // not found on PATH
  }

  return null;
}

export async function listAvds(): Promise<{
  emulatorExe: string | null;
  avds: string[];
  error?: string;
}> {
  const emulatorExe = await findEmulatorExe();
  if (!emulatorExe) {
    return {
      emulatorExe: null,
      avds: [],
      error:
        'Android emulator.exe was not found in ANDROID_HOME, ANDROID_SDK_ROOT, %LOCALAPPDATA%\\Android\\Sdk, or PATH.',
    };
  }

  try {
    const { stdout } = await execFileAsync(emulatorExe, ['-list-avds'], {
      timeout: 10000,
    });
    const avds = stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0 && !line.startsWith('INFO'));
    return { emulatorExe, avds };
  } catch (err) {
    return {
      emulatorExe,
      avds: [],
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function launchEmulator(avdQuery: string): Promise<LocalToolResult> {
  const listed = await listAvds();
  if (!listed.emulatorExe) {
    return {
      ok: false,
      tool: 'launch_emulator',
      summary: 'Android emulator not found.',
      error: listed.error,
    };
  }
  if (listed.avds.length === 0) {
    return {
      ok: false,
      tool: 'launch_emulator',
      summary: 'No Android Virtual Devices (AVDs) found.',
      error: listed.error || 'Create an AVD in Android Studio first.',
    };
  }

  const normQuery = normalizeTokenText(avdQuery).replace(/\bgoogle\b/g, '').trim();
  const queryTokens = normQuery.split(' ').filter(Boolean);

  let bestAvd = listed.avds[0];
  let bestScore = -1;
  for (const avd of listed.avds) {
    const normAvd = normalizeTokenText(avd);
    let score = 0;
    if (normQuery && normAvd === normQuery) score += 100;
    if (normQuery && normAvd.includes(normQuery)) score += 50;
    for (const token of queryTokens) {
      if (normAvd.includes(token)) score += 20;
    }
    if (score > bestScore) {
      bestScore = score;
      bestAvd = avd;
    }
  }

  try {
    const child = spawn(listed.emulatorExe, ['-avd', bestAvd], {
      detached: true,
      stdio: 'ignore',
      windowsHide: false,
    });
    child.unref();
    return {
      ok: true,
      tool: 'launch_emulator',
      summary: `Launched Android emulator AVD: ${bestAvd}`,
      data: { avd: bestAvd, availableAvds: listed.avds, emulatorExe: listed.emulatorExe },
    };
  } catch (err) {
    return {
      ok: false,
      tool: 'launch_emulator',
      summary: `Failed to launch AVD ${bestAvd}.`,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

async function findCursorExe(): Promise<string | null> {
  const candidates: string[] = [];
  if (process.env.LOCALAPPDATA) {
    candidates.push(
      path.join(process.env.LOCALAPPDATA, 'Programs', 'cursor', 'Cursor.exe'),
      path.join(
        process.env.LOCALAPPDATA,
        'Programs',
        'cursor',
        'resources',
        'app',
        'bin',
        'cursor.cmd',
      ),
    );
  }
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  try {
    const { stdout } = await execFileAsync('where.exe', ['cursor'], {
      timeout: 5000,
    });
    const firstLine = stdout
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find(Boolean);
    return firstLine || null;
  } catch {
    return null;
  }
}

export async function openCursor(
  projectPath?: string,
  allowedDirs: string[] = DEFAULT_ALLOWED_DIRS,
): Promise<LocalToolResult> {
  if (projectPath) {
    if (!isPathAllowed(projectPath, allowedDirs)) {
      return {
        ok: false,
        tool: 'open_cursor',
        summary: `Blocked Cursor open: path is outside allowed project folders.`,
        error: `Path not allowed: ${projectPath}`,
      };
    }
    if (!fs.existsSync(projectPath)) {
      return {
        ok: false,
        tool: 'open_cursor',
        summary: `Project folder does not exist: ${projectPath}`,
        error: `Missing directory: ${projectPath}`,
      };
    }
  }

  const cursorExe = await findCursorExe();
  if (!cursorExe) {
    return {
      ok: false,
      tool: 'open_cursor',
      summary: 'Cursor executable not found in standard location or PATH.',
      error: 'cursor not found',
    };
  }

  try {
    const args = projectPath ? [path.resolve(projectPath)] : [];
    const child = spawn(cursorExe, args, {
      detached: true,
      stdio: 'ignore',
      shell: cursorExe.toLowerCase().endsWith('.cmd'),
      windowsHide: false,
    });
    child.unref();
    return {
      ok: true,
      tool: 'open_cursor',
      summary: projectPath
        ? `Opened Cursor with project: ${path.resolve(projectPath)}`
        : 'Opened Cursor.',
      data: { cursorExe, projectPath: projectPath ? path.resolve(projectPath) : null },
    };
  } catch (err) {
    return {
      ok: false,
      tool: 'open_cursor',
      summary: 'Failed to launch Cursor.',
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

function escapePowerShellSingleQuoted(value: string): string {
  return value.replace(/'/g, "''");
}

export async function runProjectScript(
  projectPath: string,
  scriptCommand: string,
  allowedDirs: string[] = DEFAULT_ALLOWED_DIRS,
): Promise<LocalToolResult> {
  if (!isPathAllowed(projectPath, allowedDirs)) {
    return {
      ok: false,
      tool: 'run_project_script',
      summary: 'Blocked script launch: project path is outside allowed folders.',
      error: `Path not allowed: ${projectPath}`,
    };
  }
  const safety = validateSafeCommand(scriptCommand);
  if (!safety.allowed) {
    return {
      ok: false,
      tool: 'run_project_script',
      summary: `Blocked unsafe script command: ${safety.reason}`,
      error: safety.reason,
    };
  }
  const trimmedCmd = scriptCommand.trim();
  const firstWord = trimmedCmd.split(/\s+/)[0].toLowerCase().replace(/\.exe$|\.cmd$/, '');
  if (!ALLOWED_SCRIPT_RUNNERS.includes(firstWord)) {
    return {
      ok: false,
      tool: 'run_project_script',
      summary: `Script runner "${firstWord}" is not in the safe allowlist (${ALLOWED_SCRIPT_RUNNERS.join(', ')}).`,
      error: 'Disallowed script runner',
    };
  }

  const resolvedPath = path.resolve(projectPath);
  const psCommand = `Set-Location -LiteralPath '${escapePowerShellSingleQuoted(resolvedPath)}'; ${trimmedCmd}`;
  try {
    const child = spawn(
      'powershell.exe',
      ['-NoExit', '-NoProfile', '-Command', psCommand],
      {
        detached: true,
        stdio: 'ignore',
        shell: false,
        windowsHide: false,
        cwd: resolvedPath,
      },
    );
    child.unref();
    return {
      ok: true,
      tool: 'run_project_script',
      summary: `Started "${trimmedCmd}" in a new PowerShell window at ${resolvedPath}`,
      data: { projectPath: resolvedPath, scriptCommand: trimmedCmd },
    };
  } catch (err) {
    return {
      ok: false,
      tool: 'run_project_script',
      summary: `Failed to start "${trimmedCmd}".`,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function runSafePowerShell(
  command: string,
  cwd?: string,
  allowedDirs: string[] = DEFAULT_ALLOWED_DIRS,
): Promise<LocalToolResult> {
  const safety = validateSafeCommand(command);
  if (!safety.allowed) {
    return {
      ok: false,
      tool: 'run_safe_powershell',
      summary: `Blocked PowerShell command: ${safety.reason}`,
      error: safety.reason,
    };
  }
  if (cwd && !isPathAllowed(cwd, allowedDirs)) {
    return {
      ok: false,
      tool: 'run_safe_powershell',
      summary: 'Blocked PowerShell cwd: path is outside allowed folders.',
      error: `Path not allowed: ${cwd}`,
    };
  }

  try {
    const { stdout, stderr } = await execFileAsync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', command],
      {
        cwd: cwd ? path.resolve(cwd) : undefined,
        timeout: 15000,
        maxBuffer: 1024 * 1024,
      },
    );
    const trimmedOut = (stdout || '').slice(0, 4096).trim();
    const trimmedErr = (stderr || '').slice(0, 4096).trim();
    return {
      ok: true,
      tool: 'run_safe_powershell',
      summary: trimmedOut
        ? `PowerShell output:\n${trimmedOut}`
        : 'PowerShell command completed with no output.',
      data: { stdout: trimmedOut, stderr: trimmedErr },
    };
  } catch (err) {
    return {
      ok: false,
      tool: 'run_safe_powershell',
      summary: 'PowerShell command failed.',
      error: (err instanceof Error ? err.message : String(err)).slice(0, 1024),
    };
  }
}

export async function switchKeyboardLanguage(): Promise<LocalToolResult> {
  const prevDelay = keyboard.config.autoDelayMs;
  try {
    keyboard.config.autoDelayMs = 0;
    await keyboard.pressKey(Key.LeftAlt, Key.LeftShift);
    await sleep(60);
    await keyboard.releaseKey(Key.LeftAlt, Key.LeftShift);
    return {
      ok: true,
      tool: 'switch_keyboard_language',
      summary: 'Switched Windows keyboard language (Alt+Shift).',
    };
  } catch (err) {
    return {
      ok: false,
      tool: 'switch_keyboard_language',
      summary: 'Failed to switch keyboard language.',
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    keyboard.config.autoDelayMs = prevDelay;
  }
}

export async function openAppTool(
  query: string,
  options: { inTerminal?: boolean; focusOnly?: boolean } = {},
): Promise<LocalToolResult> {
  const toolName = options.focusOnly ? 'focus_app' : 'open_app';
  if (!query || !query.trim()) {
    return {
      ok: false,
      tool: toolName,
      summary: 'App name query is empty.',
      error: 'Missing query',
    };
  }
  const result = await openAppByQuery(query, {
    inTerminal: options.inTerminal,
    focusOnly: options.focusOnly,
  });
  return {
    ok: result.ok,
    tool: toolName,
    summary: result.summary,
    data: {
      entry: result.entry
        ? {
            id: result.entry.id,
            displayName: result.entry.displayName,
            kind: result.entry.kind,
            launchTarget: result.entry.launchTarget,
          }
        : undefined,
      metrics: result.metrics,
      ambiguous: result.ambiguous,
      handoffToVlm: result.handoffToVlm,
      reason: result.reason,
    },
    error: result.ok ? undefined : result.reason || result.summary,
  };
}

export function listAppsTool(filter?: string): LocalToolResult {
  const apps = listApps(filter);
  return {
    ok: true,
    tool: 'list_apps',
    summary:
      apps.length > 0
        ? `Found ${apps.length} installed app(s): ${apps
            .slice(0, 10)
            .map((a) => a.name)
            .join(', ')}`
        : filter
          ? `No installed apps matched "${filter}".`
          : 'No installed apps indexed yet.',
    data: { apps },
  };
}

export async function executeLocalTool(
  toolName: string,
  args: Record<string, unknown> = {},
  allowedDirs: string[] = DEFAULT_ALLOWED_DIRS,
): Promise<LocalToolResult> {
  await assertVisibleAndActive(toolName);
  switch (toolName) {
    case 'find_project': {
      const query = String(args.query ?? '');
      const result = findProject(query, allowedDirs);
      return {
        ok: true,
        tool: toolName,
        summary:
          result.matches.length > 0
            ? `Found ${result.matches.length} project match(es): ${result.matches
                .map((m) => `${m.name} (${m.path})`)
                .slice(0, 3)
                .join(', ')}`
            : `No matching project found for "${query}" in ${result.scannedRoots.join(', ')}.`,
        data: result,
      };
    }
    case 'list_avds': {
      const listed = await listAvds();
      return {
        ok: !listed.error || listed.avds.length > 0,
        tool: toolName,
        summary:
          listed.avds.length > 0
            ? `Available AVDs: ${listed.avds.join(', ')}`
            : listed.error || 'No AVDs found.',
        data: listed,
        error: listed.error,
      };
    }
    case 'launch_emulator':
      return launchEmulator(String(args.avdQuery ?? args.avd ?? ''));
    case 'open_cursor':
      return openCursor(
        typeof args.projectPath === 'string' && args.projectPath.trim()
          ? args.projectPath
          : undefined,
        allowedDirs,
      );
    case 'run_project_script':
      return runProjectScript(
        String(args.projectPath ?? ''),
        String(args.scriptCommand ?? ''),
        allowedDirs,
      );
    case 'run_safe_powershell':
      return runSafePowerShell(
        String(args.command ?? ''),
        typeof args.cwd === 'string' && args.cwd.trim() ? args.cwd : undefined,
        allowedDirs,
      );
    case 'switch_keyboard_language':
      return switchKeyboardLanguage();
    case 'open_app':
      return openAppTool(String(args.query ?? args.app ?? ''), {
        inTerminal: args.inTerminal === true,
      });
    case 'focus_app':
      return openAppTool(String(args.query ?? args.app ?? ''), {
        focusOnly: true,
      });
    case 'list_apps':
      return listAppsTool(
        typeof args.filter === 'string' && args.filter.trim()
          ? args.filter
          : undefined,
      );
    default:
      return {
        ok: false,
        tool: toolName,
        summary: `Unknown local tool: ${toolName}`,
        error: `Unsupported tool "${toolName}"`,
      };
  }
}
