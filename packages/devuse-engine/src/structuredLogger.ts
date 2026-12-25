/**
 * Devuse v0.3 — Structured Observability & Redacted Event Logging.
 *
 * - Every task gets a correlationId.
 * - Emits structured JSON log entries for all lifecycle milestones.
 * - Strips API keys, tokens, cookies, passwords, and base64 screenshots automatically.
 * - Separates debug logs from production logs.
 * - Never throws or breaks task execution if a sink fails.
 */
import crypto from 'node:crypto';
import { getAppLogger } from './appLogger';

export type StructuredLogEvent =
  | 'TASK_STARTED'
  | 'PLAN_GENERATED'
  | 'PLAN_VALIDATED'
  | 'STEP_STARTED'
  | 'TOOL_CALLED'
  | 'TOOL_COMPLETED'
  | 'TOOL_FAILED'
  | 'VERIFICATION_STARTED'
  | 'VERIFICATION_COMPLETED'
  | 'RETRY_STARTED'
  | 'RECOVERY_STARTED'
  | 'USER_INTERVENTION_REQUIRED'
  | 'TASK_COMPLETED'
  | 'TASK_FAILED';

export type StructuredLogLevel = 'debug' | 'info' | 'warn' | 'error';

export interface StructuredLogEntry {
  timestamp: string;
  level: StructuredLogLevel;
  event: StructuredLogEvent;
  taskId: string;
  correlationId: string;
  stepId?: string;
  toolName?: string;
  status?: string;
  duration?: number;
  errorCode?: string;
  errorMessage?: string;
  meta?: Record<string, unknown>;
}

export type StructuredLogSink = (entry: StructuredLogEntry) => void;

const SECRET_TEXT_PATTERNS: RegExp[] = [
  /(bearer\s+)[A-Za-z0-9._~+/-]+=*/gi,
  /(sk-[A-Za-z0-9_-]{10,})/g,
  /(AIza[0-9A-Za-z_-]{20,})/g,
  /((?:api[_-]?key|token|secret|password|cookie|authorization)\s*[:=]\s*)[^\s,;'"}\]]+/gi,
  /data:image\/[a-z0-9+.-]+;base64,[A-Za-z0-9+/=]{24,}/gi,
];

const SECRET_KEY_RE = /api.?key|token|secret|password|cookie|authorization|imageDataUrl/i;

export function sanitizeLogText(input: string): string {
  let out = input;
  for (const re of SECRET_TEXT_PATTERNS) {
    out = out.replace(re, (match, prefix?: string) => {
      if (prefix && typeof prefix === 'string' && match.startsWith(prefix)) {
        return `${prefix}[REDACTED]`;
      }
      return '[REDACTED]';
    });
  }
  return out.slice(0, 500);
}

export function sanitizeLogMeta(
  meta?: Record<string, unknown>,
): Record<string, unknown> | undefined {
  if (!meta) return undefined;
  const clean: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(meta)) {
    if (SECRET_KEY_RE.test(k)) {
      clean[k] = '[REDACTED]';
    } else if (typeof v === 'string') {
      clean[k] = sanitizeLogText(v);
    } else if (typeof v === 'number' || typeof v === 'boolean' || v === null) {
      clean[k] = v;
    } else if (Array.isArray(v)) {
      clean[k] = v.slice(0, 10).map((item) =>
        typeof item === 'string' ? sanitizeLogText(item) : item,
      );
    }
  }
  return clean;
}

let customSink: StructuredLogSink | null = null;

export function setStructuredLogSink(sink: StructuredLogSink | null): void {
  customSink = sink;
}

export function createCorrelationId(prefix = 'devuse'): string {
  try {
    return `${prefix}_${crypto.randomUUID().slice(0, 12)}`;
  } catch {
    return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  }
}

function isDebugEnabled(): boolean {
  return (
    process.env.DEVUSE_DEBUG_LOGS === 'true' ||
    process.env.NODE_ENV === 'development'
  );
}

export function emitStructuredLog(
  input: Omit<StructuredLogEntry, 'timestamp' | 'level'> & { level?: StructuredLogLevel },
): void {
  try {
    const level: StructuredLogLevel =
      input.level ??
      (input.event === 'TASK_FAILED' || input.event === 'TOOL_FAILED'
        ? 'error'
        : input.event === 'RETRY_STARTED' ||
            input.event === 'RECOVERY_STARTED' ||
            input.event === 'USER_INTERVENTION_REQUIRED'
          ? 'warn'
          : 'info');

    if (level === 'debug' && !isDebugEnabled()) {
      return;
    }

    const entry: StructuredLogEntry = {
      timestamp: new Date().toISOString(),
      level,
      event: input.event,
      taskId: input.taskId,
      correlationId: input.correlationId,
      ...(input.stepId ? { stepId: input.stepId } : {}),
      ...(input.toolName ? { toolName: input.toolName } : {}),
      ...(input.status ? { status: input.status } : {}),
      ...(typeof input.duration === 'number' ? { duration: Math.round(input.duration) } : {}),
      ...(input.errorCode ? { errorCode: input.errorCode } : {}),
      ...(input.errorMessage ? { errorMessage: sanitizeLogText(input.errorMessage) } : {}),
      ...(input.meta ? { meta: sanitizeLogMeta(input.meta) } : {}),
    };

    if (customSink) {
      customSink(entry);
      return;
    }

    const logger = getAppLogger();
    const serialized = `[devuse-event] ${JSON.stringify(entry)}`;
    if (level === 'error') logger.error(serialized);
    else if (level === 'warn') logger.warn(serialized);
    else logger.info(serialized);
  } catch {
    // Logging must NEVER break task execution
  }
}
