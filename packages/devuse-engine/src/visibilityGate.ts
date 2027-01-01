/**
 * Central Visibility Gate:
 * No tool, task, replay, or brain-action may execute unless:
 *  1. The widget is visible on screen (if hidden, show it and wait 300ms).
 *  2. Widget state is "Devuse شغال" with the active task name.
 *  3. Plan is displayed before execution when totalSteps >= 2 (with Stop button).
 *  4. The user initiated the command in the current session.
 *
 * Pressing Ctrl+Shift+X / Stop locks the gate until the user starts a new command.
 */
import { awaitInputGate } from './inputGate';

export class VisibilityGateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'VisibilityGateError';
  }
}

export interface VisibilityUiBridge {
  isWidgetVisible(): boolean;
  showWidget(): Promise<void> | void;
  onGateUpdate?(info: {
    statusText: string;
    taskName: string;
    planLabels?: string[];
    visible: boolean;
    armingRemainingMs?: number;
  }): void;
}

interface GateState {
  userInitiated: boolean;
  lockedByStop: boolean;
  widgetVisible: boolean;
  statusText: string;
  taskName: string;
  totalSteps: number;
  planDisplayed: boolean;
  planLabels: string[];
  armingDelayMs: number;
  armedForSession: boolean;
  lastArmingMs: number;
  explicitConfirmed: boolean;
}

function defaultArmingDelay(): number {
  return process.env.VITEST === 'true' ? 0 : 3000;
}

export function clampArmingDelayMs(ms: number): number {
  if (!Number.isFinite(ms)) return 3000;
  return Math.max(0, Math.min(10_000, Math.round(ms)));
}

const state: GateState = {
  userInitiated: false,
  lockedByStop: false,
  widgetVisible: false,
  statusText: '',
  taskName: '',
  totalSteps: 1,
  planDisplayed: false,
  planLabels: [],
  armingDelayMs: defaultArmingDelay(),
  armedForSession: false,
  lastArmingMs: 0,
  explicitConfirmed: false,
};

let uiBridge: VisibilityUiBridge | null = null;

export function setVisibilityUiBridge(bridge: VisibilityUiBridge | null): void {
  uiBridge = bridge;
}

export function getVisibilityGateState(): Readonly<GateState> {
  return { ...state, planLabels: [...state.planLabels] };
}

export function setArmingDelayMs(ms: number): void {
  state.armingDelayMs = clampArmingDelayMs(ms);
}

export function getLastArmingMs(): number {
  return state.lastArmingMs;
}

export function setExplicitConfirmation(confirmed: boolean): void {
  state.explicitConfirmed = confirmed;
}

/** Called ONLY when the user submits a new command in the current session. */
export function beginUserSession(
  taskName: string,
  options: { planLabels?: string[]; totalSteps?: number; armingDelayMs?: number; explicitConfirmed?: boolean } = {},
): void {
  const labels = options.planLabels ?? [];
  const totalSteps = options.totalSteps ?? Math.max(1, labels.length);
  state.lockedByStop = false;
  state.userInitiated = true;
  state.taskName = taskName.trim() || 'مهمة';
  state.statusText = `Devuse شغال · ${state.taskName}`;
  state.totalSteps = totalSteps;
  state.planLabels = labels;
  state.planDisplayed = totalSteps < 2 || labels.length >= 2;
  state.armedForSession = false;
  state.lastArmingMs = 0;
  state.explicitConfirmed = options.explicitConfirmed === true;
  if (typeof options.armingDelayMs === 'number') {
    state.armingDelayMs = clampArmingDelayMs(options.armingDelayMs);
  }
  if (uiBridge) {
    state.widgetVisible = uiBridge.isWidgetVisible();
    uiBridge.onGateUpdate?.({
      statusText: state.statusText,
      taskName: state.taskName,
      planLabels: state.planLabels,
      visible: state.widgetVisible,
    });
  }
}

export function setGatePlanDisplayed(planLabels: string[]): void {
  state.planLabels = [...planLabels];
  state.totalSteps = Math.max(state.totalSteps, planLabels.length);
  state.planDisplayed = true;
  uiBridge?.onGateUpdate?.({
    statusText: state.statusText,
    taskName: state.taskName,
    planLabels: state.planLabels,
    visible: state.widgetVisible,
  });
}

export function setGateWidgetVisible(visible: boolean): void {
  state.widgetVisible = visible;
}

/** Called when Ctrl+Shift+X or Stop button is pressed. */
export function lockGateOnStop(): void {
  state.lockedByStop = true;
  state.userInitiated = false;
  state.statusText = 'متوقف';
  state.planDisplayed = false;
}

export function endUserSession(): void {
  state.userInitiated = false;
  state.statusText = '';
  state.taskName = '';
  state.planDisplayed = false;
  state.planLabels = [];
}

/**
 * Central mandatory gate. Must be awaited before any tool, task, replay,
 * process spawn, or brain-action executes.
 */
export async function assertVisibleAndActive(taskName?: string): Promise<void> {
  if (state.lockedByStop) {
    throw new VisibilityGateError(
      'VisibilityGate blocked: emergency stop (Ctrl+Shift+X) is active until a new user command starts.',
    );
  }
  if (!state.userInitiated) {
    throw new VisibilityGateError(
      'VisibilityGate blocked: no user-initiated command in the current session.',
    );
  }

  if (uiBridge) {
    if (!uiBridge.isWidgetVisible()) {
      await uiBridge.showWidget();
      await new Promise((r) => setTimeout(r, 300));
    }
    state.widgetVisible = uiBridge.isWidgetVisible();
  }

  if (!state.widgetVisible) {
    throw new VisibilityGateError(
      'VisibilityGate blocked: Devuse widget is hidden and could not be shown.',
    );
  }

  if (!state.statusText.startsWith('Devuse شغال') || !state.taskName) {
    throw new VisibilityGateError(
      'VisibilityGate blocked: widget status must be "Devuse شغال" with an active task name.',
    );
  }

  if (state.totalSteps >= 2 && !state.planDisplayed) {
    throw new VisibilityGateError(
      'VisibilityGate blocked: multi-step plan must be displayed in widget before execution.',
    );
  }

  // Phase 3: Arming countdown once per command (before the first task)
  if (!state.armedForSession && state.armingDelayMs > 0) {
    const a0 = Date.now();
    const total = state.armingDelayMs;
    const stepMs = 250;
    while (Date.now() - a0 < total) {
      if (state.lockedByStop) {
        state.lastArmingMs = Date.now() - a0;
        throw new VisibilityGateError('VisibilityGate cancelled during arming countdown.');
      }
      const remaining = Math.max(0, total - (Date.now() - a0));
      const secs = Math.ceil(remaining / 1000);
      uiBridge?.onGateUpdate?.({
        statusText: `Starting in ${secs}… (${state.taskName})`,
        taskName: state.taskName,
        planLabels: state.planLabels,
        visible: state.widgetVisible,
        armingRemainingMs: remaining,
      });
      await new Promise((r) => setTimeout(r, Math.min(stepMs, remaining)));
    }
    if (state.lockedByStop) {
      state.lastArmingMs = Date.now() - a0;
      throw new VisibilityGateError('VisibilityGate cancelled during arming countdown.');
    }
    state.lastArmingMs = Date.now() - a0;
    state.armedForSession = true;
    uiBridge?.onGateUpdate?.({
      statusText: state.statusText,
      taskName: state.taskName,
      planLabels: state.planLabels,
      visible: state.widgetVisible,
      armingRemainingMs: 0,
    });
  } else {
    state.armedForSession = true;
  }

  // The real user is allowed to take over the mouse at any time: pause until they let go.
  await awaitInputGate();
  if (state.lockedByStop) {
    throw new VisibilityGateError(
      'VisibilityGate cancelled: emergency stop (Ctrl+Shift+X) pressed while waiting for the user to release the mouse.',
    );
  }

  if (taskName && taskName.trim()) {
    state.taskName = taskName.trim();
    state.statusText = `Devuse شغال · ${state.taskName}`;
  }
}

/** Risky actions (terminal commands, sending messages to people) require explicit confirmation. */
export function assertRiskyActionConfirmed(actionDescription: string): void {
  if (!state.explicitConfirmed) {
    throw new VisibilityGateError(
      `Explicit confirmation required for risky action: ${actionDescription}`,
    );
  }
}

export function resetVisibilityGateForTests(): void {
  state.userInitiated = false;
  state.lockedByStop = false;
  state.widgetVisible = false;
  state.statusText = '';
  state.taskName = '';
  state.totalSteps = 1;
  state.planDisplayed = false;
  state.planLabels = [];
  state.armingDelayMs = defaultArmingDelay();
  state.armedForSession = false;
  state.lastArmingMs = 0;
  state.explicitConfirmed = false;
  uiBridge = null;
}
