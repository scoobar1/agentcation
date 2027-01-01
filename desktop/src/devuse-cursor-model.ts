import { redactString } from './redact'

export type CursorVisualState =
  | 'hidden'
  | 'thinking'
  | 'moving'
  | 'click'
  | 'typing'
  | 'success'
  | 'failed'
  | 'paused'

export interface CursorOverlayPayload {
  state: CursorVisualState
  /** Position in DIPs (device-independent pixels) relative to overlay window origin. */
  x: number
  y: number
  /** Short, secret-redacted step caption shown beside the pointer. */
  caption?: string
  /** Monotonic sequence counter so repeated 'click' ripples re-trigger CSS animations. */
  pulseId?: number
  /** Transition duration in ms for smooth glides during 'moving'. */
  moveDurationMs?: number
}

export interface DisplayBounds {
  x: number
  y: number
  width: number
  height: number
  scaleFactor?: number
}

export interface DemoKeyframe {
  delayMs: number
  state: CursorVisualState
  xNorm: number
  yNorm: number
  caption: string
  moveDurationMs?: number
}

const MAX_CAPTION_LEN = 60
const SENSITIVE_CAPTION_PATTERNS: RegExp[] = [
  /\bBearer\s+[A-Za-z0-9._\-]{8,}\b/gi,
  /\b(?:sk|pk|rk|ghp|gho|glpat|xoxb|xoxp|AIza)[A-Za-z0-9_\-]{8,}\b/gi,
  /\b(?:token|password|passwd|pwd|secret|api[_-]?key|cookie|auth(?:orization)?)\s*[:=]\s*\S+/gi,
  /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g,
  /\.env(?:\.[a-z0-9_-]+)?\b/gi,
]

/**
 * Sanitize a step caption shown beside the orbit pointer so secrets, tokens,
 * passwords, emails, or long raw payloads are never displayed on screen.
 */
export function sanitizeCursorCaption(raw?: string): string {
  if (!raw || typeof raw !== 'string') return ''
  let clean = redactString(raw)
  for (const re of SENSITIVE_CAPTION_PATTERNS) {
    clean = clean.replace(re, '[redacted]')
  }
  clean = clean.replace(/\s+/g, ' ').trim()
  if (clean.length > MAX_CAPTION_LEN) {
    clean = `${clean.slice(0, MAX_CAPTION_LEN - 1).trimEnd()}…`
  }
  return clean
}

/**
 * Convert normalized screen coordinates (0..1) into overlay-local DIP coordinates.
 * Electron BrowserWindow coordinates and CSS viewport pixels are both in DIPs,
 * so normalized coordinates map identically at 100%, 125%, 150%, and 200% scaling.
 */
export function normalizedToOverlayDip(
  xNorm: number,
  yNorm: number,
  bounds: Pick<DisplayBounds, 'width' | 'height'>,
): { x: number; y: number } {
  const cx = Math.max(0, Math.min(1, Number.isFinite(xNorm) ? xNorm : 0.5))
  const cy = Math.max(0, Math.min(1, Number.isFinite(yNorm) ? yNorm : 0.5))
  return {
    x: Math.round(cx * bounds.width),
    y: Math.round(cy * bounds.height),
  }
}

/**
 * ~20-second choreography showcasing every orbit pointer state on the user's real screen
 * without executing any OS clicks, keystrokes, commands, or API calls.
 */
export const CURSOR_DEMO_SEQUENCE: DemoKeyframe[] = [
  { delayMs: 0, state: 'thinking', xNorm: 0.48, yNorm: 0.44, caption: 'Reading the screen…' },
  { delayMs: 2000, state: 'moving', xNorm: 0.28, yNorm: 0.34, caption: 'Heading to the search bar', moveDurationMs: 1100 },
  { delayMs: 1250, state: 'click', xNorm: 0.28, yNorm: 0.34, caption: 'Click: Search' },
  { delayMs: 1100, state: 'typing', xNorm: 0.28, yNorm: 0.34, caption: 'Typing…' },
  { delayMs: 2300, state: 'moving', xNorm: 0.68, yNorm: 0.42, caption: 'Heading to Run', moveDurationMs: 1150 },
  { delayMs: 1300, state: 'click', xNorm: 0.68, yNorm: 0.42, caption: 'Click: Run' },
  { delayMs: 1000, state: 'thinking', xNorm: 0.68, yNorm: 0.42, caption: 'Checking the result…' },
  { delayMs: 1500, state: 'success', xNorm: 0.68, yNorm: 0.42, caption: 'Step verified' },
  { delayMs: 1800, state: 'moving', xNorm: 0.52, yNorm: 0.62, caption: 'Looking at the dialog', moveDurationMs: 1000 },
  { delayMs: 1200, state: 'failed', xNorm: 0.52, yNorm: 0.62, caption: 'Retry needed' },
  { delayMs: 1800, state: 'paused', xNorm: 0.52, yNorm: 0.62, caption: 'إنت المتحكم · هكمل بعد 3ث' },
  { delayMs: 1400, state: 'paused', xNorm: 0.52, yNorm: 0.62, caption: 'إنت المتحكم · هكمل بعد 1ث' },
  { delayMs: 1300, state: 'moving', xNorm: 0.5, yNorm: 0.48, caption: 'Recovering the step', moveDurationMs: 900 },
  { delayMs: 1000, state: 'success', xNorm: 0.5, yNorm: 0.48, caption: 'Demo complete' },
  { delayMs: 1500, state: 'hidden', xNorm: 0.5, yNorm: 0.48, caption: '' },
]
