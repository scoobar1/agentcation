/**
 * Devuse v0.3 — Execution Truth Layer & Task Lifecycle.
 *
 * Iron rule: UNVERIFIED must NEVER be promoted to VERIFIED automatically.
 * Every task records explicit expected outcome, actual outcome, verification
 * strategy, evidence, retry policy, and failure reason.
 */
import fs from 'node:fs';
import {
  evaluateStepVerification,
  isActionIdempotent,
  type StepExpectation,
  type StepSnapshot,
  type VerificationVerdict,
} from './stepVerifier';

export type TruthStatus = 'VERIFIED' | 'FAILED' | 'UNVERIFIED' | 'NEEDS_USER';

export type TaskLifecycleState =
  | 'QUEUED'
  | 'PLANNING'
  | 'RUNNING'
  | 'WAITING'
  | 'VERIFYING'
  | 'RECOVERING'
  | 'PAUSED'
  | 'COMPLETED'
  | 'FAILED'
  | 'CANCELLED';

export type VerificationStrategy =
  | 'window_process'
  | 'terminal_exit_and_output'
  | 'project_window'
  | 'emulator_adb_boot'
  | 'file_exists_and_content'
  | 'ui_state_change'
  | 'none';

export interface RetryPolicy {
  maxAttempts: number;
  baseBackoffMs: number;
  exponential: boolean;
  idempotent: boolean;
  nonRetryableReasons: string[];
}

export interface TaskTruthRecord {
  taskId: string;
  tool: string;
  executionStatus: TruthStatus;
  expectedOutcome: string;
  actualOutcome: string;
  verificationStrategy: VerificationStrategy;
  verificationEvidence: string[];
  retryPolicy: RetryPolicy;
  failureReason?: string;
  attempts: number;
  durationMs: number;
}

const DEFAULT_NON_RETRYABLE_REASONS = [
  'elevation',
  'ambiguous',
  'auth_required',
  'external_error',
  'confirmation_declined',
  'blocked',
  'aborted',
  'cancelled',
  'consent_declined',
];

/**
 * Tool-specific retry & idempotency policy.
 * - Non-idempotent tools (typing, terminal execution, sending messages, drags) NEVER blind-retry.
 * - Idempotent tools (open_app, focus, wait, locate, click_on_screen, open_ide_terminal)
 *   get controlled retries with exponential backoff.
 */
export function getRetryPolicyForTool(tool: string): RetryPolicy {
  const idempotent = isActionIdempotent(tool);
  if (!idempotent) {
    return {
      maxAttempts: 1,
      baseBackoffMs: 0,
      exponential: false,
      idempotent: false,
      nonRetryableReasons: [...DEFAULT_NON_RETRYABLE_REASONS],
    };
  }

  switch (tool) {
    case 'describe_screen':
    case 'scroll':
    case 'wait':
    case 'focus_app':
    case 'maximize_window':
      return {
        maxAttempts: 2,
        baseBackoffMs: 350,
        exponential: true,
        idempotent: true,
        nonRetryableReasons: [...DEFAULT_NON_RETRYABLE_REASONS],
      };
    case 'open_app':
    case 'open_url':
    case 'open_project':
    case 'open_cursor':
    case 'open_ide_terminal':
    case 'wait_for_window':
    case 'arrange_windows':
    case 'click_on_screen':
    case 'in_app_search':
    case 'start_menu_search':
      return {
        maxAttempts: 2,
        baseBackoffMs: 600,
        exponential: true,
        idempotent: true,
        nonRetryableReasons: [...DEFAULT_NON_RETRYABLE_REASONS],
      };
    case 'launch_emulator':
    case 'restart_emulator':
      return {
        maxAttempts: 1,
        baseBackoffMs: 0,
        exponential: false,
        idempotent: true,
        nonRetryableReasons: [...DEFAULT_NON_RETRYABLE_REASONS, 'boot_timeout', 'sdk_not_found', 'no_avds'],
      };
    default:
      return {
        maxAttempts: 1,
        baseBackoffMs: 0,
        exponential: false,
        idempotent,
        nonRetryableReasons: [...DEFAULT_NON_RETRYABLE_REASONS],
      };
  }
}

export function getVerificationStrategyForTool(tool: string): VerificationStrategy {
  switch (tool) {
    case 'open_app':
    case 'focus_app':
    case 'wait_for_window':
    case 'maximize_window':
    case 'arrange_windows':
    case 'open_ide_terminal':
      return 'window_process';
    case 'terminal_run':
    case 'run_project_script':
    case 'run_in_terminal':
      return 'terminal_exit_and_output';
    case 'open_project':
    case 'open_cursor':
      return 'project_window';
    case 'launch_emulator':
    case 'restart_emulator':
      return 'emulator_adb_boot';
    case 'click_on_screen':
    case 'scroll':
    case 'drag_on_screen':
    case 'in_app_search':
    case 'type_text':
    case 'press_keys':
      return 'ui_state_change';
    default:
      return 'none';
  }
}

export function buildExpectationForTool(
  tool: string,
  args: Record<string, unknown>,
  explicitExpect?: string,
): StepExpectation {
  const hint = String(args.app ?? args.query ?? args.project ?? args.target ?? '').trim() || undefined;
  switch (tool) {
    case 'open_app':
    case 'open_project':
    case 'open_cursor':
      return { kind: 'window_opened', targetHint: hint, description: explicitExpect };
    case 'focus_app':
    case 'wait_for_window':
    case 'maximize_window':
      return { kind: 'window_focused', targetHint: hint, description: explicitExpect };
    case 'open_ide_terminal':
      return { kind: 'terminal_focused', targetHint: hint, description: explicitExpect };
    case 'launch_emulator':
    case 'restart_emulator':
      return { kind: 'emulator_booted', targetHint: hint, description: explicitExpect };
    case 'click_on_screen':
    case 'scroll':
    case 'drag_on_screen':
    case 'in_app_search':
      return { kind: 'screen_changed', targetHint: hint, description: explicitExpect };
    default:
      return { kind: 'any_change', targetHint: hint, description: explicitExpect };
  }
}

export function mapVerdictToTruthStatus(
  verdict: VerificationVerdict | 'FAILED' | 'UNVERIFIED' | 'NEEDS_USER',
  reason?: string,
): TruthStatus {
  if (
    reason === 'auth_required' ||
    reason === 'ambiguous' ||
    reason === 'ambiguous_avd' ||
    reason === 'ambiguous_ide_window' ||
    reason === 'confirmation_declined' ||
    reason === 'consent_declined' ||
    verdict === 'NEEDS_USER'
  ) {
    return 'NEEDS_USER';
  }
  if (verdict === 'VERIFIED') return 'VERIFIED';
  if (verdict === 'NO_EFFECT' || verdict === 'UNEXPECTED' || verdict === 'FAILED') {
    return 'FAILED';
  }
  // UNKNOWN or UNVERIFIED NEVER silently becomes VERIFIED
  return 'UNVERIFIED';
}

export function verifyFileOutcome(
  filePath: string,
  expectedSubstring?: string,
): { status: TruthStatus; evidence: string[]; reason?: string } {
  try {
    if (!fs.existsSync(filePath)) {
      return {
        status: 'FAILED',
        evidence: [`file_missing:${filePath}`],
        reason: 'file_not_found',
      };
    }
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) {
      return {
        status: 'FAILED',
        evidence: [`not_a_file:${filePath}`],
        reason: 'not_a_file',
      };
    }
    if (expectedSubstring !== undefined) {
      const content = fs.readFileSync(filePath, 'utf8');
      if (!content.includes(expectedSubstring)) {
        return {
          status: 'FAILED',
          evidence: [`file_exists:${filePath}`, 'content_mismatch'],
          reason: 'content_mismatch',
        };
      }
      return {
        status: 'VERIFIED',
        evidence: [`file_exists:${filePath}`, `bytes:${stat.size}`, 'content_matched'],
      };
    }
    return {
      status: 'VERIFIED',
      evidence: [`file_exists:${filePath}`, `bytes:${stat.size}`],
    };
  } catch (err) {
    return {
      status: 'FAILED',
      evidence: [`file_check_error:${err instanceof Error ? err.message : String(err)}`],
      reason: 'file_check_error',
    };
  }
}

export function evaluateTaskTruth(params: {
  taskId: string;
  tool: string;
  args: Record<string, unknown>;
  expectedOutcome?: string;
  before?: StepSnapshot;
  after?: StepSnapshot;
  rawOk: boolean;
  rawReady?: boolean;
  rawVerdict?: VerificationVerdict | 'FAILED' | 'UNVERIFIED' | 'NEEDS_USER';
  actualOutcome: string;
  failureReason?: string;
  attempts: number;
  durationMs: number;
}): TaskTruthRecord {
  const retryPolicy = getRetryPolicyForTool(params.tool);
  const verificationStrategy = getVerificationStrategyForTool(params.tool);
  const expectedOutcome =
    params.expectedOutcome?.trim() || `${params.tool} completes with verified outcome`;
  const evidence: string[] = [];

  // Explicit user-intervention / failure reasons take precedence
  if (!params.rawOk) {
    const status = mapVerdictToTruthStatus('FAILED', params.failureReason);
    if (params.failureReason) evidence.push(`reason:${params.failureReason}`);
    return {
      taskId: params.taskId,
      tool: params.tool,
      executionStatus: status,
      expectedOutcome,
      actualOutcome: params.actualOutcome,
      verificationStrategy,
      verificationEvidence: evidence,
      retryPolicy,
      failureReason: params.failureReason ?? 'execution_failed',
      attempts: params.attempts,
      durationMs: params.durationMs,
    };
  }

  // If caller already supplied a strict verdict (e.g., terminal_run COMMAND_ACCEPTED -> UNVERIFIED)
  if (params.rawVerdict) {
    const status = mapVerdictToTruthStatus(params.rawVerdict, params.failureReason);
    evidence.push(`tool_verdict:${params.rawVerdict}`);
    return {
      taskId: params.taskId,
      tool: params.tool,
      executionStatus: status,
      expectedOutcome,
      actualOutcome: params.actualOutcome,
      verificationStrategy,
      verificationEvidence: evidence,
      retryPolicy,
      failureReason: status === 'FAILED' ? params.failureReason ?? 'verification_failed' : undefined,
      attempts: params.attempts,
      durationMs: params.durationMs,
    };
  }

  // If before/after snapshots exist, run unified local verification via evaluateStepVerification
  if (params.before && params.after && verificationStrategy !== 'none') {
    const exp = buildExpectationForTool(params.tool, params.args, params.expectedOutcome);
    const v = evaluateStepVerification(params.before, params.after, exp);
    evidence.push(...v.signals);
    const status = mapVerdictToTruthStatus(v.verdict, params.failureReason);
    return {
      taskId: params.taskId,
      tool: params.tool,
      executionStatus: status,
      expectedOutcome,
      actualOutcome: params.actualOutcome || v.reason,
      verificationStrategy,
      verificationEvidence: evidence,
      retryPolicy,
      failureReason: status === 'FAILED' ? v.reason : undefined,
      attempts: params.attempts,
      durationMs: params.durationMs,
    };
  }

  // No snapshots available: only mark VERIFIED if tool explicitly verified readiness; otherwise UNVERIFIED
  if (params.rawReady === true) {
    evidence.push('tool_ready:true');
    return {
      taskId: params.taskId,
      tool: params.tool,
      executionStatus: 'VERIFIED',
      expectedOutcome,
      actualOutcome: params.actualOutcome,
      verificationStrategy,
      verificationEvidence: evidence,
      retryPolicy,
      attempts: params.attempts,
      durationMs: params.durationMs,
    };
  }

  evidence.push('no_post_verification_evidence');
  return {
    taskId: params.taskId,
    tool: params.tool,
    executionStatus: 'UNVERIFIED',
    expectedOutcome,
    actualOutcome: params.actualOutcome,
    verificationStrategy,
    verificationEvidence: evidence,
    retryPolicy,
    attempts: params.attempts,
    durationMs: params.durationMs,
  };
}
