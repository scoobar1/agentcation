import { BrowserWindow, screen } from 'electron'
import path from 'node:path'
import type { EngineEvent } from '@devuse/engine'
import {
  CURSOR_DEMO_SEQUENCE,
  normalizedToOverlayDip,
  sanitizeCursorCaption,
  type CursorOverlayPayload,
  type CursorVisualState,
  type DisplayBounds,
} from './devuse-cursor-model'

export {
  CURSOR_DEMO_SEQUENCE,
  normalizedToOverlayDip,
  sanitizeCursorCaption,
  type CursorOverlayPayload,
  type CursorVisualState,
  type DemoKeyframe,
  type DisplayBounds,
} from './devuse-cursor-model'

export class DevuseCursorOverlay {
  private win: BrowserWindow | null = null
  private ready = false
  private pendingPayload: CursorOverlayPayload | null = null
  private hideTimer: ReturnType<typeof setTimeout> | null = null
  private demoTimers: Array<ReturnType<typeof setTimeout>> = []
  private demoRunning = false
  private pulseCounter = 0
  private lastX = 0
  private lastY = 0
  private currentState: CursorVisualState = 'hidden'
  private currentCaption = ''
  private following = false
  private followTimer: ReturnType<typeof setInterval> | null = null
  private lastFollowKey = ''
  private followHoldUntil = 0
  private readonly onDisplayMetricsChanged = () => {
    this.syncBoundsToPrimaryDisplay()
  }

  constructor() {
    if (screen && typeof screen.on === 'function') {
      screen.on('display-metrics-changed', this.onDisplayMetricsChanged)
      screen.on('display-added', this.onDisplayMetricsChanged)
      screen.on('display-removed', this.onDisplayMetricsChanged)
    }
  }

  private getPrimaryBounds(): DisplayBounds {
    const d = screen.getPrimaryDisplay()
    return {
      x: d.bounds.x,
      y: d.bounds.y,
      width: d.bounds.width,
      height: d.bounds.height,
      scaleFactor: d.scaleFactor || 1,
    }
  }

  private syncBoundsToPrimaryDisplay(): void {
    if (!this.win || this.win.isDestroyed()) return
    const b = this.getPrimaryBounds()
    this.win.setBounds({ x: b.x, y: b.y, width: b.width, height: b.height })
  }

  private ensureWindow(): BrowserWindow {
    if (this.win && !this.win.isDestroyed()) return this.win

    const b = this.getPrimaryBounds()
    const win = new BrowserWindow({
      x: b.x,
      y: b.y,
      width: b.width,
      height: b.height,
      frame: false,
      transparent: true,
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      skipTaskbar: true,
      focusable: false,
      hasShadow: false,
      thickFrame: false,
      show: false,
      webPreferences: {
        preload: path.join(__dirname, 'cursor-preload.js'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        webviewTag: false,
      },
    })

    // Click-through, never steals focus, excluded from screen captures (WDA_EXCLUDEFROMCAPTURE)
    win.setFocusable(false)
    win.setContentProtection(true)
    win.setIgnoreMouseEvents(true, { forward: false })
    win.setAlwaysOnTop(true, 'screen-saver')

    this.ready = false
    void win.loadFile(path.join(__dirname, '..', 'renderer', 'cursor-overlay.html'))
    win.webContents.once('did-finish-load', () => {
      this.ready = true
      if (!win.isDestroyed() && this.pendingPayload) {
        win.webContents.send('cursor:update', this.pendingPayload)
      }
    })
    win.on('closed', () => {
      if (this.win === win) {
        this.win = null
        this.ready = false
      }
    })

    this.win = win
    return win
  }

  private sendPayload(payload: CursorOverlayPayload): void {
    this.pendingPayload = payload
    if (payload.state === 'hidden') {
      if (this.win && !this.win.isDestroyed()) {
        if (this.ready) {
          this.win.webContents.send('cursor:update', payload)
        }
        this.win.hide()
      }
      return
    }

    const win = this.ensureWindow()
    if (!win.isVisible()) {
      this.syncBoundsToPrimaryDisplay()
      win.showInactive()
      win.setAlwaysOnTop(true, 'screen-saver')
      win.setIgnoreMouseEvents(true, { forward: false })
    }
    if (this.ready && !win.isDestroyed()) {
      win.webContents.send('cursor:update', payload)
    }
  }

  private clearHideTimer(): void {
    if (this.hideTimer) {
      clearTimeout(this.hideTimer)
      this.hideTimer = null
    }
  }

  /**
   * While following, the overlay pointer is glued to the REAL cursor position (which the
   * agent drives with a smooth glide), so what the user sees is exactly where the click lands.
   */
  followCursor(on: boolean): void {
    if (on === this.following) return
    this.following = on
    if (!on) {
      if (this.followTimer) {
        clearInterval(this.followTimer)
        this.followTimer = null
      }
      return
    }
    this.lastFollowKey = ''
    this.followTimer = setInterval(() => this.followTick(), 16)
  }

  private followTick(): void {
    if (!this.following || this.demoRunning) return
    if (Date.now() < this.followHoldUntil) return
    if (this.currentState === 'hidden' || this.currentState === 'paused') return
    const b = this.getPrimaryBounds()
    const p = screen.getCursorScreenPoint()
    const x = p.x - b.x
    const y = p.y - b.y
    if (x < 0 || y < 0 || x > b.width || y > b.height) return
    const key = `${x},${y},${this.currentState},${this.currentCaption},${this.pulseCounter}`
    if (key === this.lastFollowKey) return
    this.lastFollowKey = key
    this.lastX = x
    this.lastY = y
    this.sendPayload({
      state: this.currentState,
      x,
      y,
      caption: this.currentCaption,
      pulseId: this.pulseCounter,
    })
  }

  showState(opts: {
    state: CursorVisualState
    xNorm?: number
    yNorm?: number
    caption?: string
    moveDurationMs?: number
  }): void {
    this.clearHideTimer()
    const b = this.getPrimaryBounds()
    if (opts.state === 'paused') {
      // The agent pointer stays exactly where the agent stopped while the user drives.
    } else if (this.following && !this.demoRunning) {
      const p = screen.getCursorScreenPoint()
      this.lastX = Math.max(0, Math.min(b.width, p.x - b.x))
      this.lastY = Math.max(0, Math.min(b.height, p.y - b.y))
    } else if (typeof opts.xNorm === 'number' && typeof opts.yNorm === 'number') {
      const dip = normalizedToOverlayDip(opts.xNorm, opts.yNorm, b)
      this.lastX = dip.x
      this.lastY = dip.y
    } else if (this.lastX === 0 && this.lastY === 0) {
      const dip = normalizedToOverlayDip(0.5, 0.45, b)
      this.lastX = dip.x
      this.lastY = dip.y
    }

    if (opts.state === 'click') {
      this.pulseCounter += 1
    }
    this.currentState = opts.state
    this.currentCaption = sanitizeCursorCaption(opts.caption)

    this.sendPayload({
      state: opts.state,
      x: this.lastX,
      y: this.lastY,
      caption: this.currentCaption,
      pulseId: this.pulseCounter,
      moveDurationMs: this.following && !this.demoRunning ? undefined : opts.moveDurationMs,
    })
  }

  showMove(xNorm: number, yNorm: number, caption?: string, moveDurationMs = 260): void {
    this.showState({ state: 'moving', xNorm, yNorm, caption, moveDurationMs })
  }

  showClick(xNorm: number, yNorm: number, caption?: string): void {
    this.showState({ state: 'click', xNorm, yNorm, caption })
  }

  showTyping(caption?: string): void {
    this.showState({ state: 'typing', caption })
  }

  showThinking(caption?: string): void {
    this.showState({ state: 'thinking', caption })
  }

  showResult(ok: boolean, caption?: string, autoHideMs = 1800): void {
    this.showState({
      state: ok ? 'success' : 'failed',
      caption: caption || (ok ? 'Done' : 'Failed'),
    })
    this.hideTimer = setTimeout(() => this.hide(), autoHideMs)
  }

  /** The real user grabbed the mouse: dim the agent pointer where it stopped and say why. */
  pause(caption: string): void {
    this.showState({ state: 'paused', caption })
  }

  /** The user let go for long enough: the pointer glides to the cursor and the agent continues. */
  resume(caption = 'Continuing…'): void {
    this.clearHideTimer()
    const b = this.getPrimaryBounds()
    const p = screen.getCursorScreenPoint()
    this.lastX = Math.max(0, Math.min(b.width, p.x - b.x))
    this.lastY = Math.max(0, Math.min(b.height, p.y - b.y))
    this.currentState = 'thinking'
    this.currentCaption = sanitizeCursorCaption(caption)
    this.followHoldUntil = Date.now() + 360
    this.lastFollowKey = ''
    this.sendPayload({
      state: 'thinking',
      x: this.lastX,
      y: this.lastY,
      caption: this.currentCaption,
      pulseId: this.pulseCounter,
      moveDurationMs: 320,
    })
  }

  hide(): void {
    this.clearHideTimer()
    this.cancelDemo()
    this.currentState = 'hidden'
    this.currentCaption = ''
    this.sendPayload({ state: 'hidden', x: this.lastX, y: this.lastY, caption: '' })
  }

  /** React to Devuse engine lifecycle/step events while Devuse is acting. */
  handleEngineEvent(ev: EngineEvent): void {
    if (this.demoRunning) {
      this.cancelDemo()
    }
    if (this.currentState === 'paused' && ev.type !== 'result') {
      // The user owns the mouse right now; keep the "you're in control" caption.
      return
    }
    switch (ev.type) {
      case 'arming': {
        const sec = Math.ceil(ev.remainingMs / 1000)
        this.showThinking(`Starting in ${sec}s…`)
        break
      }
      case 'plan':
        this.showThinking(ev.tasks[0]?.label || 'Planning…')
        break
      case 'step_started':
      case 'step_progress': {
        const label = ev.label || 'Working…'
        const counted = ev.totalSteps > 1 ? `${ev.stepIndex + 1}/${ev.totalSteps} · ${label}` : label
        if (/type|اكتب|كتابة|paste|لصق|terminal|تيرمينال|ask/i.test(label)) {
          this.showTyping(counted)
        } else if (this.currentState === 'click' || this.currentState === 'moving') {
          // keep the precise "Click: Send" caption produced by the click handler
        } else {
          this.showThinking(counted)
        }
        break
      }
      case 'step_done':
        this.showState({ state: 'success', caption: ev.label || 'Step done' })
        break
      case 'step_failed':
        this.showState({
          state: 'failed',
          caption: ev.outcome?.reason || ev.label || 'Step failed',
        })
        break
      case 'result':
        this.showResult(ev.ok, ev.ok ? 'Done' : 'Failed', 2000)
        break
      default:
        break
    }
  }

  /** Play the ~20-second demo of every cursor state on the user's real screen. */
  runDemo(): void {
    this.cancelDemo()
    this.clearHideTimer()
    this.demoRunning = true

    let elapsed = 0
    for (const step of CURSOR_DEMO_SEQUENCE) {
      elapsed += step.delayMs
      const timer = setTimeout(() => {
        if (!this.demoRunning) return
        if (step.state === 'hidden') {
          this.demoRunning = false
          this.currentState = 'hidden'
          this.sendPayload({ state: 'hidden', x: this.lastX, y: this.lastY, caption: '' })
          return
        }
        this.showState({
          state: step.state,
          xNorm: step.xNorm,
          yNorm: step.yNorm,
          caption: step.caption,
          moveDurationMs: step.moveDurationMs,
        })
      }, elapsed)
      this.demoTimers.push(timer)
    }
  }

  cancelDemo(): void {
    this.demoRunning = false
    for (const t of this.demoTimers) {
      clearTimeout(t)
    }
    this.demoTimers = []
  }

  isDemoRunning(): boolean {
    return this.demoRunning
  }

  destroy(): void {
    this.cancelDemo()
    this.followCursor(false)
    this.clearHideTimer()
    if (screen && typeof screen.removeListener === 'function') {
      screen.removeListener('display-metrics-changed', this.onDisplayMetricsChanged)
      screen.removeListener('display-added', this.onDisplayMetricsChanged)
      screen.removeListener('display-removed', this.onDisplayMetricsChanged)
    }
    if (this.win && !this.win.isDestroyed()) {
      this.win.destroy()
    }
    this.win = null
    this.ready = false
  }
}
