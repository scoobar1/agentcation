/**
 * Phase 5: Task Execution Engine with Smart Retry.
 *
 * - Runs each Task up to `maxAttempts` (default 2)
 * - Attempt 2 MUST use a different strategy from Attempt 1
 * - Diagnoses splash/process/UAC between attempts (no duplicate spawns)
 * - Tracks agent-spawned child PIDs and kills only those on AbortSignal
 */
import type { AppEntry } from './appIndex';
import type { LaunchOutcome, LaunchResult, LauncherDeps } from './appLauncher';
import {
  evaluateTaskTruth,
  getRetryPolicyForTool,
  type TaskTruthRecord,
  type TruthStatus,
} from './executionTruth';
import type { StepSnapshot, VerificationVerdict } from './stepVerifier';
import { emitStructuredLog } from './structuredLogger';
import type { Task } from './taskPlanner';
import { assertVisibleAndActive } from './visibilityGate';

export type StepEventType = 'step_started' | 'step_progress' | 'step_done' | 'step_failed';

export interface StepEvent {
  type: StepEventType;
  taskId: string;
  label: string;
  stepIndex: number;
  totalSteps: number;
  attempt: number;
  maxAttempts: number;
  source?: string;
  strategy?: string;
  elapsedMs: number;
  ok?: boolean;
  reason?: string;
}

export interface TaskRunResult {
  taskId: string;
  ok: boolean;
  attempts: number;
  strategyUsed: string;
  route: string;
  elapsedMs: number;
  output?: unknown;
  reason?: string;
  detail?: string;
  matchedApp?: string;
  matchedKind?: string;
  matchedTarget?: string;
  outcome?: LaunchOutcome;
  truth?: TaskTruthRecord;
  truthStatus?: TruthStatus;
}

export interface AttemptOutcome {
  ok: boolean;
  strategyUsed: string;
  route: string;
  pid?: number;
  sawSplash?: boolean;
  reason?: string;
  detail?: string;
  output?: unknown;
  matchedApp?: string;
  matchedKind?: string;
  matchedTarget?: string;
  outcome?: LaunchOutcome;
  verdict?: VerificationVerdict | 'FAILED' | 'UNVERIFIED' | 'NEEDS_USER';
  beforeSnapshot?: StepSnapshot;
  afterSnapshot?: StepSnapshot;
}

export type TaskAttemptRunner = (
  task: Task,
  ctx: { attempt: number; excludeStrategies: string[]; signal?: AbortSignal },
) => Promise<AttemptOutcome>;

const activeChildPids = new Set<number>();

export function trackSpawnedPid(pid: number | undefined): void {
  if (typeof pid === 'number' && pid > 0) activeChildPids.add(pid);
}

export function killTrackedChildPids(): number {
  let killed = 0;
  for (const pid of activeChildPids) {
    try {
      process.kill(pid);
      killed += 1;
    } catch {
      // already exited
    }
    activeChildPids.delete(pid);
  }
  return killed;
}

/**
 * Execute a single Task with tool-specific retry & idempotency policy,
 * exponential backoff, unified truth evaluation, and structured logging.
 */
export async function executeTaskWithRetry(
  task: Task,
  runner: TaskAttemptRunner,
  options: {
    stepIndex: number;
    totalSteps: number;
    signal?: AbortSignal;
    onEvent?: (ev: StepEvent) => void;
    now?: () => number;
    correlationId?: string;
    commandId?: string;
    expectedOutcome?: string;
  },
): Promise<TaskRunResult> {
  await assertVisibleAndActive(task.label);
  const now = options.now ?? (() => Date.now());
  const t0 = now();
  const policy = getRetryPolicyForTool(String(task.tool));
  const requestedAttempts = Math.min(3, Math.max(1, task.maxAttempts || policy.maxAttempts));
  // Iron rule: non-idempotent tools NEVER blind-retry
  const maxAttempts = policy.idempotent ? Math.min(requestedAttempts, policy.maxAttempts) : 1;
  const excludeStrategies: string[] = [];
  let lastOutcome: AttemptOutcome = {
    ok: false,
    strategyUsed: 'none',
    route: 'none',
    reason: 'unknown',
  };
  let attempts = 0;

  const logTaskId = options.commandId ?? task.id;
  const corrId = options.correlationId ?? `corr_${task.id}`;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    if (options.signal?.aborted) {
      killTrackedChildPids();
      const elapsedMs = now() - t0;
      options.onEvent?.({
        type: 'step_failed',
        taskId: task.id,
        label: task.label,
        stepIndex: options.stepIndex,
        totalSteps: options.totalSteps,
        attempt,
        maxAttempts,
        elapsedMs,
        ok: false,
        reason: 'aborted',
      });
      return {
        taskId: task.id,
        ok: false,
        attempts: attempt - 1,
        strategyUsed: 'none',
        route: lastOutcome.route,
        elapsedMs,
        reason: 'aborted',
        detail: 'Cancelled by emergency stop.',
        truthStatus: 'FAILED',
      };
    }

    if (attempt > 1 && policy.baseBackoffMs > 0) {
      const delayMs = policy.exponential
        ? policy.baseBackoffMs * Math.pow(2, attempt - 2)
        : policy.baseBackoffMs;
      emitStructuredLog({
        event: 'RETRY_STARTED',
        taskId: logTaskId,
        correlationId: corrId,
        stepId: task.id,
        toolName: String(task.tool),
        status: `attempt_${attempt}`,
        duration: delayMs,
        meta: { attempt, maxAttempts, excludeStrategies },
      });
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, delayMs);
        options.signal?.addEventListener(
          'abort',
          () => {
            clearTimeout(timer);
            resolve();
          },
          { once: true },
        );
      });
      if (options.signal?.aborted) {
        continue;
      }
    }

    attempts = attempt;
    emitStructuredLog({
      event: attempt === 1 ? 'STEP_STARTED' : 'TOOL_CALLED',
      taskId: logTaskId,
      correlationId: corrId,
      stepId: task.id,
      toolName: String(task.tool),
      status: `attempt_${attempt}`,
    });
    options.onEvent?.({
      type: attempt === 1 ? 'step_started' : 'step_progress',
      taskId: task.id,
      label: task.label,
      stepIndex: options.stepIndex,
      totalSteps: options.totalSteps,
      attempt,
      maxAttempts,
      elapsedMs: now() - t0,
    });

    if (now() - t0 > task.timeoutMs) {
      lastOutcome = {
        ok: false,
        strategyUsed: lastOutcome.strategyUsed,
        route: lastOutcome.route,
        reason: 'timeout',
        detail: `Task exceeded ${task.timeoutMs}ms budget.`,
      };
      break;
    }

    lastOutcome = await runner(task, {
      attempt,
      excludeStrategies: [...excludeStrategies],
      signal: options.signal,
    });

    if (lastOutcome.pid) trackSpawnedPid(lastOutcome.pid);

    const elapsedSoFar = now() - t0;
    const truth = evaluateTaskTruth({
      taskId: task.id,
      tool: String(task.tool),
      args: task.args,
      expectedOutcome: options.expectedOutcome,
      before: lastOutcome.beforeSnapshot,
      after: lastOutcome.afterSnapshot,
      rawOk: lastOutcome.ok,
      rawReady: lastOutcome.outcome?.ready,
      rawVerdict: lastOutcome.verdict,
      actualOutcome: lastOutcome.detail || lastOutcome.strategyUsed,
      failureReason: lastOutcome.reason,
      attempts,
      durationMs: elapsedSoFar,
    });

    emitStructuredLog({
      event: 'VERIFICATION_COMPLETED',
      level: 'debug',
      taskId: logTaskId,
      correlationId: corrId,
      stepId: task.id,
      toolName: String(task.tool),
      status: truth.executionStatus,
      duration: elapsedSoFar,
      meta: { evidence: truth.verificationEvidence },
    });

    // Accept success when tool succeeded AND truth is VERIFIED or UNVERIFIED (never FAILED)
    if (lastOutcome.ok && truth.executionStatus !== 'FAILED') {
      emitStructuredLog({
        event: 'TOOL_COMPLETED',
        taskId: logTaskId,
        correlationId: corrId,
        stepId: task.id,
        toolName: String(task.tool),
        status: truth.executionStatus,
        duration: elapsedSoFar,
      });
      options.onEvent?.({
        type: 'step_done',
        taskId: task.id,
        label: task.label,
        stepIndex: options.stepIndex,
        totalSteps: options.totalSteps,
        attempt,
        maxAttempts,
        strategy: lastOutcome.strategyUsed,
        source: lastOutcome.route,
        elapsedMs: elapsedSoFar,
        ok: true,
      });
      return {
        taskId: task.id,
        ok: true,
        attempts,
        strategyUsed: lastOutcome.strategyUsed,
        route: lastOutcome.route,
        elapsedMs: elapsedSoFar,
        output: lastOutcome.output,
        detail: lastOutcome.detail,
        matchedApp: lastOutcome.matchedApp,
        matchedKind: lastOutcome.matchedKind,
        matchedTarget: lastOutcome.matchedTarget,
        outcome: lastOutcome.outcome,
        truth,
        truthStatus: truth.executionStatus,
      };
    }

    // Verification failed even though rawOk was true -> convert into a retryable failure
    if (lastOutcome.ok && truth.executionStatus === 'FAILED') {
      lastOutcome = {
        ...lastOutcome,
        ok: false,
        reason: truth.failureReason ?? 'verification_failed',
        detail: truth.actualOutcome,
      };
    }

    // Do not retry non-retryable reasons (UAC/elevation, ambiguity, auth, confirmation declined, etc.)
    if (lastOutcome.reason && policy.nonRetryableReasons.includes(lastOutcome.reason)) {
      break;
    }
    if (lastOutcome.strategyUsed && lastOutcome.strategyUsed !== 'none') {
      excludeStrategies.push(lastOutcome.strategyUsed);
    }
  }

  const elapsedMs = now() - t0;
  const finalTruth = evaluateTaskTruth({
    taskId: task.id,
    tool: String(task.tool),
    args: task.args,
    expectedOutcome: options.expectedOutcome,
    before: lastOutcome.beforeSnapshot,
    after: lastOutcome.afterSnapshot,
    rawOk: false,
    rawReady: false,
    rawVerdict: lastOutcome.verdict,
    actualOutcome: lastOutcome.detail || lastOutcome.reason || 'failed',
    failureReason: lastOutcome.reason,
    attempts,
    durationMs: elapsedMs,
  });

  emitStructuredLog({
    event: 'TOOL_FAILED',
    taskId: logTaskId,
    correlationId: corrId,
    stepId: task.id,
    toolName: String(task.tool),
    status: finalTruth.executionStatus,
    duration: elapsedMs,
    errorCode: lastOutcome.reason ?? 'execution_failed',
    errorMessage: lastOutcome.detail ?? lastOutcome.reason ?? 'step failed',
  });

  options.onEvent?.({
    type: 'step_failed',
    taskId: task.id,
    label: task.label,
    stepIndex: options.stepIndex,
    totalSteps: options.totalSteps,
    attempt: attempts,
    maxAttempts,
    strategy: lastOutcome.strategyUsed,
    source: lastOutcome.route,
    elapsedMs,
    ok: false,
    reason: lastOutcome.reason,
  });

  return {
    taskId: task.id,
    ok: false,
    attempts,
    strategyUsed: lastOutcome.strategyUsed,
    route: lastOutcome.route,
    elapsedMs,
    reason: lastOutcome.reason,
    detail: lastOutcome.detail,
    matchedApp: lastOutcome.matchedApp,
    matchedKind: lastOutcome.matchedKind,
    matchedTarget: lastOutcome.matchedTarget,
    outcome: lastOutcome.outcome,
    truth: finalTruth,
    truthStatus: finalTruth.executionStatus,
  };
}

/**
 * Run a TaskPlan respecting `dependsOn`: independent tasks run in parallel,
 * dependent tasks run sequentially after their dependencies succeed.
 */
export async function executeTaskPlan(
  tasks: Task[],
  runner: TaskAttemptRunner,
  options: {
    signal?: AbortSignal;
    onEvent?: (ev: StepEvent) => void;
    correlationId?: string;
    commandId?: string;
    expectations?: Record<string, string | undefined>;
  } = {},
): Promise<TaskRunResult[]> {
  const results = new Map<string, TaskRunResult>();
  const remaining = new Set(tasks.map((t) => t.id));
  const indexMap = new Map(tasks.map((t, i) => [t.id, i + 1]));

  while (remaining.size > 0) {
    if (options.signal?.aborted) {
      killTrackedChildPids();
      break;
    }

    const ready = tasks.filter((t) => {
      if (!remaining.has(t.id)) return false;
      return t.dependsOn.every((dep) => {
        const r = results.get(dep);
        return r !== undefined;
      });
    });

    if (ready.length === 0) break;

    const batch = await Promise.all(
      ready.map(async (t) => {
        // If a dependency failed and task isn't skip-tolerant, fail fast
        const failedDep = t.dependsOn.find((d) => results.get(d)?.ok === false);
        if (failedDep && t.onFail !== 'skip') {
          const skipped: TaskRunResult = {
            taskId: t.id,
            ok: false,
            attempts: 0,
            strategyUsed: 'none',
            route: 'none',
            elapsedMs: 0,
            reason: 'dependency_failed',
            detail: `Skipped because "${failedDep}" failed.`,
          };
          return skipped;
        }
        return executeTaskWithRetry(t, runner, {
          stepIndex: indexMap.get(t.id) ?? 1,
          totalSteps: tasks.length,
          signal: options.signal,
          onEvent: options.onEvent,
          correlationId: options.correlationId,
          commandId: options.commandId,
          expectedOutcome: options.expectations?.[t.id],
        });
      }),
    );

    for (const r of batch) {
      results.set(r.taskId, r);
      remaining.delete(r.taskId);
    }
  }

  return tasks.map(
    (t) =>
      results.get(t.id) ?? {
        taskId: t.id,
        ok: false,
        attempts: 0,
        strategyUsed: 'none',
        route: 'none',
        elapsedMs: 0,
        reason: 'aborted',
        detail: 'Cancelled by user.',
        truthStatus: 'FAILED',
      },
  );
}

export type { AppEntry, LaunchResult, LauncherDeps };
