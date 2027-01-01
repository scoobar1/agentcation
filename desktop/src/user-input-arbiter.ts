/**
 * Decides who owns the mouse: the agent or the real user.
 *
 * - While the agent acts it tells us about its own moves (begin/endAgentMove) so they are
 *   never mistaken for the user.
 * - If the cursor is somewhere the agent did not put it, the user touched the mouse:
 *   ownership flips to 'user' and every agent input action waits (waitUntilUserIdle).
 * - Once the cursor has been still for `idleMs` (3s) ownership returns to the agent.
 *
 * Pure logic with injected clock/cursor so it is unit-testable.
 */
export type ControlOwner = 'agent' | 'user'

export interface Point {
  x: number
  y: number
}

export interface ArbiterSnapshot {
  owner: ControlOwner
  /** Milliseconds until the agent resumes (only meaningful while owner === 'user'). */
  resumeInMs: number
  /** Whole seconds remaining, rounded up (3,2,1). */
  resumeInSec: number
}

export interface ArbiterDeps {
  getCursor(): Point
  now?(): number
}

export interface ArbiterOptions {
  idleMs?: number
  /** How far (DIP) the cursor may drift from where the agent left it before it counts as the user. */
  moveThresholdPx?: number
  /** Movement (DIP) that counts as "still moving" while the user owns the mouse. */
  userMoveEpsilonPx?: number
  autoPoll?: boolean
  pollMs?: number
}

export function pointDistance(a: Point, b: Point): number {
  return Math.hypot(a.x - b.x, a.y - b.y)
}

export class UserInputArbiter {
  private owner: ControlOwner = 'agent'
  private active = false
  private busy = 0
  private expected: Point | null = null
  private lastSeen: Point | null = null
  private lastUserMoveAt = 0
  private lastEmittedSecs = -1
  private waiters: Array<() => void> = []
  private timer: ReturnType<typeof setInterval> | null = null
  private readonly listeners = new Set<(s: ArbiterSnapshot) => void>()
  private readonly idleMs: number
  private readonly thr: number
  private readonly eps: number
  private readonly autoPoll: boolean
  private readonly pollMs: number
  private readonly getCursor: () => Point
  private readonly now: () => number

  constructor(deps: ArbiterDeps, opts: ArbiterOptions = {}) {
    this.getCursor = deps.getCursor
    this.now = deps.now ?? (() => Date.now())
    this.idleMs = opts.idleMs ?? 3000
    this.thr = opts.moveThresholdPx ?? 6
    this.eps = opts.userMoveEpsilonPx ?? 2
    this.autoPoll = opts.autoPoll ?? true
    this.pollMs = opts.pollMs ?? 40
  }

  start(): void {
    if (this.active) return
    this.active = true
    this.owner = 'agent'
    this.expected = this.getCursor()
    this.lastSeen = this.expected
    if (this.autoPoll) this.timer = setInterval(() => this.poll(), this.pollMs)
  }

  stop(): void {
    const wasUser = this.owner === 'user'
    this.active = false
    this.owner = 'agent'
    if (this.timer) {
      clearInterval(this.timer)
      this.timer = null
    }
    this.flush()
    if (wasUser) this.emit()
  }

  isActive(): boolean {
    return this.active
  }

  getOwner(): ControlOwner {
    return this.owner
  }

  onChange(listener: (s: ArbiterSnapshot) => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  beginAgentMove(): void {
    this.busy += 1
  }

  /** `target` = where the agent intended to leave the cursor (DIP). */
  endAgentMove(target?: Point): void {
    this.busy = Math.max(0, this.busy - 1)
    if (this.busy === 0) {
      this.expected = target ?? this.getCursor()
    }
  }

  snapshot(): ArbiterSnapshot {
    const remaining =
      this.owner === 'user' ? Math.max(0, this.idleMs - (this.now() - this.lastUserMoveAt)) : 0
    return { owner: this.owner, resumeInMs: remaining, resumeInSec: Math.ceil(remaining / 1000) }
  }

  poll(): void {
    if (!this.active) return
    const c = this.getCursor()
    const now = this.now()

    if (this.owner === 'agent') {
      if (this.busy > 0 || !this.expected) return
      if (pointDistance(c, this.expected) > this.thr) {
        this.owner = 'user'
        this.lastSeen = c
        this.lastUserMoveAt = now
        this.lastEmittedSecs = -1
        this.emit()
      }
      return
    }

    if (this.lastSeen && pointDistance(c, this.lastSeen) > this.eps) {
      this.lastSeen = c
      this.lastUserMoveAt = now
    }
    const remaining = this.idleMs - (now - this.lastUserMoveAt)
    if (remaining <= 0) {
      this.owner = 'agent'
      this.expected = c
      this.lastSeen = c
      this.flush()
      this.emit()
      return
    }
    const secs = Math.ceil(remaining / 1000)
    if (secs !== this.lastEmittedSecs) {
      this.lastEmittedSecs = secs
      this.emit()
    }
  }

  waitUntilUserIdle(): Promise<void> {
    if (!this.active || this.owner === 'agent') return Promise.resolve()
    return new Promise<void>((resolve) => {
      this.waiters.push(resolve)
    })
  }

  private flush(): void {
    const w = this.waiters
    this.waiters = []
    for (const r of w) r()
  }

  private emit(): void {
    const snap = this.snapshot()
    for (const l of this.listeners) l(snap)
  }
}
