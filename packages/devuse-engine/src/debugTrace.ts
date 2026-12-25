/**
 * Opt-in local debug trace for diagnosing routing, tool execution, outcomes,
 * and server HTTP status codes. NEVER records user prompts, typed text, or secrets.
 */
import fs from 'node:fs';
import path from 'node:path';

export interface DebugTraceEntry {
  timestamp: string;
  commandId: string;
  route: 'local_pipeline' | 'brain' | 'direct_visual';
  parsedIntent: string;
  tools: string[];
  outcomeCodes: string[];
  verdicts: string[];
  serverStatus: number | null;
  ok: boolean;
  durationMs: number;
}

export function isDebugTraceEnabled(settingsDebugTrace?: boolean): boolean {
  return process.env.DEVUSE_DEBUG_TRACE === '1' || settingsDebugTrace === true;
}

export function appendDebugTrace(userDataDir: string | undefined, entry: DebugTraceEntry): void {
  if (!userDataDir) return;
  try {
    fs.mkdirSync(userDataDir, { recursive: true });
    const filePath = path.join(userDataDir, 'devuse-debug-trace.jsonl');
    const safeEntry: DebugTraceEntry = {
      timestamp: entry.timestamp,
      commandId: String(entry.commandId).slice(0, 80),
      route: entry.route,
      parsedIntent: String(entry.parsedIntent).slice(0, 64),
      tools: entry.tools.map((t) => String(t).slice(0, 64)).slice(0, 32),
      outcomeCodes: entry.outcomeCodes.map((c) => String(c).slice(0, 64)).slice(0, 32),
      verdicts: entry.verdicts.map((v) => String(v).slice(0, 32)).slice(0, 32),
      serverStatus: typeof entry.serverStatus === 'number' ? entry.serverStatus : null,
      ok: Boolean(entry.ok),
      durationMs: Math.max(0, Math.round(entry.durationMs)),
    };
    fs.appendFileSync(filePath, `${JSON.stringify(safeEntry)}\n`, 'utf8');
  } catch {
    // Debug tracing must never interrupt task execution.
  }
}
