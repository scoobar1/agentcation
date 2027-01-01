/**
 * Input gate: lets the host (desktop app) pause every agent input action while the
 * real user is controlling the mouse. The gate is awaited by `assertVisibleAndActive`,
 * which every typing / key / click / terminal tool already calls before acting.
 */
export type InputGate = () => Promise<void>;

let gate: InputGate | null = null;

export function setInputGate(fn: InputGate | null): void {
  gate = fn;
}

export async function awaitInputGate(): Promise<void> {
  if (gate) await gate();
}
