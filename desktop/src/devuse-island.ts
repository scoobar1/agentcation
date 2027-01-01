import { BrowserWindow, ipcMain, screen } from 'electron'
import path from 'node:path'
import type { EngineEvent, VisibilityUiBridge } from '@devuse/engine'
import type { IslandAction } from './island-preload'

export interface IslandState {
  mode: 'idle' | 'arming' | 'running' | 'question' | 'confirm' | 'result'
  tone: 'ok' | 'arming' | 'error'
  title: string
  subtitle: string
  commandId?: string
  options?: string[]
}

export class DevuseIsland implements VisibilityUiBridge {
  private win: BrowserWindow | null = null
  private waterFlowWin: BrowserWindow | null = null
  private hideTimer: ReturnType<typeof setTimeout> | null = null
  private visible = false
  private appName = ''
  private currentState: IslandState = {
    mode: 'idle',
    tone: 'ok',
    title: 'Devuse',
    subtitle: 'Ready',
  }

  constructor(
    private readonly onAction: (action: IslandAction) => void,
  ) {
    ipcMain.on('island:action', (event, raw: unknown) => {
      if (!this.win || this.win.isDestroyed()) return
      if (event.sender.id !== this.win.webContents.id) return
      if (!raw || typeof raw !== 'object') return
      this.onAction(raw as IslandAction)
    })
  }

  private ensureWaterFlowWindow(): BrowserWindow {
    if (this.waterFlowWin && !this.waterFlowWin.isDestroyed()) return this.waterFlowWin

    const { x, y, width, height } = screen.getPrimaryDisplay().bounds
    const overlay = new BrowserWindow({
      width,
      height,
      x,
      y,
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
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        webviewTag: false,
      },
    })

    overlay.setFocusable(false)
    overlay.setContentProtection(true)
    overlay.setIgnoreMouseEvents(true)
    overlay.setAlwaysOnTop(true, 'screen-saver')
    void overlay.loadFile(path.join(__dirname, '..', 'renderer', 'water-flow.html'))
    overlay.on('closed', () => {
      if (this.waterFlowWin === overlay) this.waterFlowWin = null
    })

    this.waterFlowWin = overlay
    return overlay
  }

  private ensureWindow(): BrowserWindow {
    if (this.win && !this.win.isDestroyed()) return this.win

    const primary = screen.getPrimaryDisplay().workArea
    const width = 490
    const height = 148
    const x = Math.round(primary.x + (primary.width - width) / 2)
    const y = Math.round(primary.y + primary.height - height - 10)

    const win = new BrowserWindow({
      width,
      height,
      x,
      y,
      frame: false,
      transparent: true,
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      skipTaskbar: true,
      focusable: false,
      hasShadow: false,
      show: false,
      webPreferences: {
        preload: path.join(__dirname, 'island-preload.js'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        webviewTag: false,
      },
    })

    win.setContentProtection(true)
    win.setAlwaysOnTop(true, 'screen-saver')
    void win.loadFile(path.join(__dirname, '..', 'renderer', 'island.html'))
    win.webContents.once('did-finish-load', () => {
      if (!win.isDestroyed()) {
        win.webContents.send('island:state', this.currentState)
      }
    })
    win.on('closed', () => {
      if (this.win === win) {
        this.win = null
        this.visible = false
      }
    })

    this.win = win
    return win
  }

  /** The island shows only the target application's name (the agent's thoughts live beside the pointer). */
  setAppName(name: string): void {
    const clean = name.trim()
    if (!clean || clean === this.appName) return
    this.appName = clean
    if (this.currentState.mode === 'running' || this.currentState.mode === 'result') {
      this.pushState({ ...this.currentState, title: clean })
    }
  }

  isWidgetVisible(): boolean {
    return this.visible && Boolean(this.win && !this.win.isDestroyed() && this.win.isVisible())
  }

  showWidget(): void {
    if (this.hideTimer) {
      clearTimeout(this.hideTimer)
      this.hideTimer = null
    }
    const halo = this.ensureWaterFlowWindow()
    if (!halo.isVisible()) {
      halo.showInactive()
    }
    halo.setAlwaysOnTop(true, 'screen-saver')

    const win = this.ensureWindow()
    if (!win.isVisible()) {
      win.showInactive()
    }
    win.setAlwaysOnTop(true, 'screen-saver')
    this.visible = true
  }

  hide(): void {
    if (this.hideTimer) {
      clearTimeout(this.hideTimer)
      this.hideTimer = null
    }
    if (this.waterFlowWin && !this.waterFlowWin.isDestroyed()) {
      this.waterFlowWin.hide()
    }
    if (this.win && !this.win.isDestroyed()) {
      this.win.hide()
    }
    this.visible = false
  }

  destroy(): void {
    if (this.hideTimer) {
      clearTimeout(this.hideTimer)
      this.hideTimer = null
    }
    if (this.waterFlowWin && !this.waterFlowWin.isDestroyed()) {
      this.waterFlowWin.destroy()
    }
    this.waterFlowWin = null
    if (this.win && !this.win.isDestroyed()) {
      this.win.destroy()
    }
    this.win = null
    this.visible = false
  }

  onGateUpdate(info: {
    statusText: string
    taskName: string
    visible: boolean
    armingRemainingMs?: number
  }): void {
    if (info.visible) {
      this.showWidget()
    }
    if (typeof info.armingRemainingMs === 'number' && info.armingRemainingMs > 0) {
      const sec = Math.ceil(info.armingRemainingMs / 1000)
      this.pushState({
        mode: 'arming',
        tone: 'arming',
        title: `Starting in ${sec}…`,
        subtitle: info.taskName || 'Devuse',
      })
    }
  }

  handleEngineEvent(ev: EngineEvent): void {
    this.showWidget()
    switch (ev.type) {
      case 'arming': {
        const sec = Math.ceil(ev.remainingMs / 1000)
        this.pushState({
          mode: 'arming',
          tone: 'arming',
          title: `Starting in ${sec}…`,
          subtitle: '',
          commandId: ev.id,
        })
        break
      }
      case 'plan':
      case 'step_started':
      case 'step_progress':
      case 'step_done':
        this.pushState({
          mode: 'running',
          tone: 'ok',
          title: this.appName || 'Devuse',
          subtitle: '',
          commandId: ev.id,
        })
        break
      case 'step_failed':
        this.pushState({
          mode: 'running',
          tone: 'error',
          title: this.appName || 'Devuse',
          subtitle: '',
          commandId: ev.id,
        })
        break
      case 'question':
        this.pushState({
          mode: 'question',
          tone: 'arming',
          title: ev.text,
          subtitle: 'Choose an option',
          commandId: ev.id,
          options: ev.options,
        })
        break
      case 'needs_confirmation':
        this.pushState({
          mode: 'confirm',
          tone: 'arming',
          title: 'Confirmation required',
          subtitle: ev.action,
          commandId: ev.id,
        })
        break
      case 'result':
        this.pushState({
          mode: 'result',
          tone: ev.ok ? 'ok' : 'error',
          title: this.appName || 'Devuse',
          subtitle: '',
          commandId: ev.id,
        })
        this.hideTimer = setTimeout(() => this.hide(), 4000)
        break
      default:
        break
    }
  }

  private pushState(next: IslandState): void {
    this.currentState = next
    if (this.win && !this.win.isDestroyed()) {
      this.win.webContents.send('island:state', next)
    }
  }
}
