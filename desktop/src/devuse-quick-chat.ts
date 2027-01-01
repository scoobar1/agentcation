import { BrowserWindow, ipcMain, screen } from 'electron'
import path from 'node:path'
import { logger } from './logger'

export class DevuseQuickChat {
  private win: BrowserWindow | null = null
  private loaded = false
  private lastShownAt = 0

  constructor(
    private readonly onSubmitCommand: (text: string) => void,
    private readonly onOpenApp: () => void,
    private readonly onOpenSettings: () => void,
  ) {
    ipcMain.on('quick-chat:submit', (event, raw: unknown) => {
      if (!this.win || this.win.isDestroyed()) return
      if (event.sender.id !== this.win.webContents.id) return
      if (typeof raw !== 'string') return
      const trimmed = raw.trim()
      if (!trimmed || trimmed.length > 1200) return
      this.hide()
      this.onSubmitCommand(trimmed)
    })

    ipcMain.on('quick-chat:close', (event) => {
      if (!this.win || this.win.isDestroyed()) return
      if (event.sender.id !== this.win.webContents.id) return
      this.hide()
    })

    ipcMain.on('quick-chat:open-app', (event) => {
      if (!this.win || this.win.isDestroyed()) return
      if (event.sender.id !== this.win.webContents.id) return
      this.hide()
      this.onOpenApp()
    })

    ipcMain.on('quick-chat:open-settings', (event) => {
      if (!this.win || this.win.isDestroyed()) return
      if (event.sender.id !== this.win.webContents.id) return
      this.hide()
      this.onOpenSettings()
    })
  }

  warmup(): void {
    this.ensureWindow()
  }

  private ensureWindow(): BrowserWindow {
    if (this.win && !this.win.isDestroyed()) return this.win

    const primary = screen.getPrimaryDisplay().workArea
    const width = 680
    const height = 224
    const x = Math.round(primary.x + (primary.width - width) / 2)
    const y = Math.round(primary.y + Math.max(60, Math.round(primary.height * 0.2)))

    this.loaded = false
    const win = new BrowserWindow({
      width,
      height,
      x,
      y,
      frame: false,
      transparent: true,
      hasShadow: false,
      resizable: false,
      movable: true,
      minimizable: false,
      maximizable: false,
      skipTaskbar: true,
      show: false,
      webPreferences: {
        preload: path.join(__dirname, 'quick-chat-preload.js'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        webviewTag: false,
      },
    })

    win.setContentProtection(true)
    win.setAlwaysOnTop(true, 'screen-saver')
    void win.loadFile(path.join(__dirname, '..', 'renderer', 'quick-chat.html'))
    win.webContents.once('did-finish-load', () => {
      this.loaded = true
      if (!win.isDestroyed() && win.isVisible()) {
        win.webContents.send('quick-chat:focus')
      }
    })
    win.on('blur', () => {
      // Ignore transient blur fired right as globalShortcut keys are released on Windows.
      if (Date.now() - this.lastShownAt < 600) return
      if (!win.isDestroyed() && win.isVisible()) {
        win.hide()
      }
    })
    win.on('closed', () => {
      if (this.win === win) {
        this.win = null
        this.loaded = false
      }
    })

    this.win = win
    return win
  }

  toggle(): void {
    const win = this.ensureWindow()
    if (win.isVisible()) {
      win.hide()
      logger.info('[devuse] quick-chat hidden')
      return
    }
    const primary = screen.getPrimaryDisplay().workArea
    const [w] = win.getSize()
    const x = Math.round(primary.x + (primary.width - (w ?? 580)) / 2)
    const y = Math.round(primary.y + Math.max(80, Math.round(primary.height * 0.22)))
    win.setPosition(x, y)
    this.lastShownAt = Date.now()
    win.setAlwaysOnTop(true, 'screen-saver')
    win.show()
    win.moveTop()
    win.focus()
    if (this.loaded) {
      win.webContents.send('quick-chat:focus')
    }
    logger.info('[devuse] quick-chat shown')
  }

  hide(): void {
    if (this.win && !this.win.isDestroyed() && this.win.isVisible()) {
      this.win.hide()
    }
  }

  destroy(): void {
    if (this.win && !this.win.isDestroyed()) {
      this.win.destroy()
    }
    this.win = null
    this.loaded = false
  }
}
