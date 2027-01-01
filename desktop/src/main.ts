import { app, BrowserWindow, dialog, globalShortcut, ipcMain, Menu, Notification, session, shell, type IpcMainInvokeEvent } from 'electron'
import path from 'node:path'
import { AuthStateStore } from './auth-state'
import {
  APP_USER_MODEL_ID,
  DESKTOP_UA_PREFIX,
  PROTOCOL_SCHEME,
  assertOpenExternalPayload,
  createOriginPolicy,
  isAllowedNavigation,
  isHttpUrl,
  isTrustedAppOrigin,
  resolveServerUrl,
  validateSafeRelativePath,
} from './config'
import { extractDeepLinkFromArgv, parseDeepLink } from './deep-link'
import { DevuseQuickChat } from './devuse-quick-chat'
import { DevuseHostService } from './devuse-service'
import { logger } from './logger'
import { createTray } from './tray'
import { checkForUpdatesManually, setupUpdater } from './updater'
import { loadWindowState, trackWindowState } from './window-state'

const SERVER_URL = resolveServerUrl(app.isPackaged)
const POLICY = createOriginPolicy(SERVER_URL)
const authState = new AuthStateStore()

let mainWindow: BrowserWindow | null = null
let splashWindow: BrowserWindow | null = null
let tray: Electron.Tray | null = null
let isQuitting = false
let pendingDeepLink: string | null = null
let devuseHost: DevuseHostService | null = null
let devuseQuickChat: DevuseQuickChat | null = null

// Server reads this on the very first request, so the sign-in banner paints correctly with no flash.
app.userAgentFallback = `${app.userAgentFallback} ${DESKTOP_UA_PREFIX}${app.getVersion()}`
app.setAppUserModelId(APP_USER_MODEL_ID)

// ───────────── single instance + deep links ─────────────

if (!app.requestSingleInstanceLock()) {
  app.quit()
} else {
  registerProtocol()
  pendingDeepLink = extractDeepLinkFromArgv(process.argv) // cold start

  app.on('second-instance', (_e, argv) => {
    const link = extractDeepLinkFromArgv(argv)
    showWindow()
    if (link) handleDeepLink(link)
  })
  // macOS-style delivery; harmless on Windows.
  app.on('open-url', (event, url) => {
    event.preventDefault()
    if (app.isReady()) handleDeepLink(url)
    else pendingDeepLink = url
  })
  app.on('before-quit', () => {
    isQuitting = true
    devuseHost?.restoreRealCursorSync()
    devuseQuickChat?.destroy()
    devuseHost?.dispose()
    globalShortcut.unregisterAll()
  })
  app.on('window-all-closed', () => {
    /* stay alive in the tray */
  })
  app.on('activate', showWindow)

  void app.whenReady().then(start)
}

function registerProtocol() {
  if (process.defaultApp && process.argv.length >= 2) {
    app.setAsDefaultProtocolClient(PROTOCOL_SCHEME, process.execPath, [path.resolve(process.argv[1]!)])
  } else {
    app.setAsDefaultProtocolClient(PROTOCOL_SCHEME)
  }
}

function start() {
  lockDownSession()
  process.on('exit', () => devuseHost?.restoreRealCursorSync())
  createWindow()
  devuseHost = new DevuseHostService(() => mainWindow)
  devuseHost.registerIpc()
  devuseQuickChat = new DevuseQuickChat(
    (text) => {
      devuseHost?.submitCommandDirect({
        id: `qc-${Date.now()}`,
        sessionId: 'quick-chat',
        text,
      })
    },
    () => navigateTo('/dashboard/devuse'),
    () => void devuseHost?.openSettingsModal(),
  )
  devuseQuickChat.warmup()
  try {
    const ok = globalShortcut.register('CommandOrControl+Shift+X', () => {
      logger.info('[devuse] emergency stop hotkey triggered (Ctrl+Shift+X)')
      devuseHost?.emergencyStop()
    })
    logger.info(`[devuse] globalShortcut CommandOrControl+Shift+X registered=${ok}`)
    const qc1 = globalShortcut.register('CommandOrControl+Shift+U', () => {
      devuseQuickChat?.toggle()
    })
    const qc2 = globalShortcut.register('CommandOrControl+Shift+Space', () => {
      devuseQuickChat?.toggle()
    })
    logger.info(`[devuse] quick-chat shortcuts Ctrl+Shift+U=${qc1} Ctrl+Shift+Space=${qc2}`)
  } catch (err) {
    logger.warn(`[devuse] failed to register global shortcuts: ${String(err)}`)
  }
  tray = createTray({
    show: showWindow,
    openQuickChat: () => devuseQuickChat?.toggle(),
    openDevuseSettings: () => void devuseHost?.openSettingsModal(),
    runCursorDemo: () => devuseHost?.runCursorDemo(),
    restoreMouseCursor: () => void devuseHost?.forceRestoreRealCursor(),
    navigate: (p) => navigateTo(p),
    checkForUpdates: checkForUpdatesManually,
    quit: () => {
      isQuitting = true
      app.quit()
    },
  })
  if (app.isPackaged || process.env.DESKTOP_TEST_UPDATER === '1') {
    setupUpdater({ getWindow: () => mainWindow, setQuitting: () => (isQuitting = true) })
  }
  if (pendingDeepLink) {
    const link = pendingDeepLink
    pendingDeepLink = null
    handleDeepLink(link)
  }
  logger.info(
    `[app] started v${app.getVersion()} server=${SERVER_URL} userData=${app.getPath('userData')} logFile=${logger.transports.file.getFile().path}`,
  )
}

function handleDeepLink(raw: string) {
  const link = parseDeepLink(raw)
  if (!link) {
    logger.warn('[deep-link] rejected malformed link')
    return
  }
  showWindow()
  if (link.kind === 'open') {
    navigateTo(link.path)
    return
  }
  const result = authState.consume(link.state)
  if (!result.ok) {
    logger.warn(`[auth] callback rejected: ${result.reason}`)
    void dialog.showMessageBox({
      type: 'warning',
      message: 'Sign-in could not be completed',
      detail: 'The sign-in request expired or did not start in this app. Please try again.',
    })
    return
  }
  const url = new URL('/auth/desktop-exchange', SERVER_URL)
  url.searchParams.set('ticket', link.ticket)
  url.searchParams.set('next', link.next)
  logger.info('[auth] callback accepted')
  void mainWindow?.loadURL(url.toString())
}

function navigateTo(p: string) {
  const safe = validateSafeRelativePath(p)
  showWindow()
  void mainWindow?.loadURL(new URL(safe, SERVER_URL).toString())
}

// ───────────── window ─────────────

function showWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) {
    createWindow()
    return
  }
  if (mainWindow.isMinimized()) mainWindow.restore()
  mainWindow.show()
  mainWindow.focus()
}

function closeSplash() {
  if (splashWindow && !splashWindow.isDestroyed()) {
    splashWindow.close()
  }
  splashWindow = null
}

function createSplashWindow() {
  splashWindow = new BrowserWindow({
    width: 360,
    height: 250,
    frame: false,
    resizable: false,
    movable: true,
    center: true,
    show: true,
    skipTaskbar: true,
    backgroundColor: '#07080d',
    icon: path.join(__dirname, '..', 'build', 'icon.ico'),
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webviewTag: false,
    },
  })
  void splashWindow.loadFile(path.join(__dirname, '..', 'renderer', 'splash.html'))
}

function createWindow() {
  if (!splashWindow && !mainWindow) createSplashWindow()
  const state = loadWindowState()
  const win = new BrowserWindow({
    x: state.x,
    y: state.y,
    width: state.width,
    height: state.height,
    minWidth: 900,
    minHeight: 600,
    show: false,
    backgroundColor: '#09090b',
    title: 'Agentication',
    icon: path.join(__dirname, '..', 'build', 'icon.ico'),
    titleBarStyle: 'hidden',
    titleBarOverlay: {
      color: '#09090b',
      symbolColor: '#a1a1aa',
      height: 38,
    },
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webviewTag: false,
      spellcheck: false,
    },
  })
  mainWindow = win
  win.removeMenu()
  trackWindowState(win)
  win.once('ready-to-show', () => {
    closeSplash()
    if (state.isMaximized) win.maximize()
    win.show()
  })

  // Native right-click menu (Copy / Paste / Cut / Select All)
  win.webContents.on('context-menu', (_event, params) => {
    const items: Electron.MenuItemConstructorOptions[] = []
    if (params.isEditable) {
      items.push(
        { role: 'cut', enabled: params.editFlags.canCut },
        { role: 'copy', enabled: params.editFlags.canCopy },
        { role: 'paste', enabled: params.editFlags.canPaste },
        { type: 'separator' },
        { role: 'selectAll', enabled: params.editFlags.canSelectAll },
      )
    } else if (params.selectionText.trim().length > 0) {
      items.push({ role: 'copy' })
    }
    if (items.length > 0) Menu.buildFromTemplate(items).popup({ window: win })
  })

  // Desktop navigation keyboard shortcuts (Alt+Left, Alt+Right, F5)
  win.webContents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown') return
    if (input.alt && input.key === 'ArrowLeft' && win.webContents.navigationHistory.canGoBack()) {
      event.preventDefault()
      win.webContents.navigationHistory.goBack()
    } else if (input.alt && input.key === 'ArrowRight' && win.webContents.navigationHistory.canGoForward()) {
      event.preventDefault()
      win.webContents.navigationHistory.goForward()
    } else if (input.key === 'F5' || ((input.control || input.meta) && input.key.toLowerCase() === 'r')) {
      event.preventDefault()
      win.webContents.reload()
    }
  })

  win.on('close', (e) => {
    if (!isQuitting) {
      e.preventDefault()
      win.hide()
    }
  })
  win.on('closed', () => {
    if (mainWindow === win) mainWindow = null
  })

  const wc = win.webContents

  wc.on('will-navigate', (event, url) => {
    if (isAllowedNavigation(url, POLICY)) return
    event.preventDefault()
    openExternalSafe(url)
  })
  wc.setWindowOpenHandler(({ url }) => {
    if (isAllowedNavigation(url, POLICY)) {
      // Keep first-party popups in the same window rather than creating new ones.
      setImmediate(() => void win.loadURL(url))
    } else {
      openExternalSafe(url)
    }
    return { action: 'deny' }
  })
  wc.on('will-attach-webview', (e) => e.preventDefault())

  wc.on('did-fail-load', (_e, errorCode, errorDescription, _url, isMainFrame) => {
    if (!isMainFrame || errorCode === -3) return // sub-frames and ABORTED are not outages
    closeSplash()
    logger.warn(`[load] main frame failed: ${errorCode} ${errorDescription}`)
    const offline = path.join(__dirname, '..', 'renderer', 'offline.html')
    void win.loadFile(offline, { query: { target: `${SERVER_URL}/dashboard`, code: String(errorCode) } })
    if (!win.isVisible()) win.show()
  })

  // Open straight into the workspace (/dashboard -> /sign-in if logged out), never the marketing landing page.
  void win.loadURL(`${SERVER_URL}/dashboard`)
}

function openExternalSafe(url: string) {
  if (!isHttpUrl(url)) {
    logger.warn('[nav] blocked non-http(s) navigation')
    return
  }
  void shell.openExternal(url)
}

function lockDownSession() {
  const ses = session.defaultSession
  ses.setPermissionRequestHandler((wc, permission, callback, details) => {
    const origin = details.requestingUrl || wc.getURL()
    callback(permission === 'notifications' && isTrustedAppOrigin(origin, POLICY))
  })
  ses.setPermissionCheckHandler((_wc, permission, origin) =>
    permission === 'notifications' && isTrustedAppOrigin(origin, POLICY),
  )
}

// ───────────── IPC (trusted sender + validated payloads) ─────────────

function handle<T>(channel: string, fn: (payload: unknown, event: IpcMainInvokeEvent) => T | Promise<T>) {
  ipcMain.handle(channel, (event, payload) => {
    const url = event.senderFrame?.url
    if (!isTrustedAppOrigin(url, POLICY)) {
      logger.warn(`[ipc] rejected ${channel} from untrusted frame`)
      throw new Error('Untrusted sender')
    }
    return fn(payload, event)
  })
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const str = (v: unknown, max: number) => typeof v === 'string' && v.length > 0 && v.length <= max

handle('desktop:get-info', () => ({
  isDesktop: true as const,
  version: app.getVersion(),
  platform: process.platform,
  serverUrl: SERVER_URL,
}))

handle('desktop:open-external', (p) => {
  void shell.openExternal(assertOpenExternalPayload(p))
})

handle('desktop:start-browser-auth', (p) => {
  if (!isObj(p)) throw new Error('Invalid payload')
  if (p.next !== undefined && typeof p.next !== 'string') throw new Error('Invalid payload')
  const url = new URL('/auth/desktop-start', SERVER_URL)
  url.searchParams.set('state', authState.create())
  url.searchParams.set('next', validateSafeRelativePath(p.next as string | undefined))
  void shell.openExternal(url.toString())
})

handle('desktop:notify', (p) => {
  if (!isObj(p) || !str(p.title, 120) || !str(p.body, 500)) throw new Error('Invalid payload')
  if (p.route !== undefined && typeof p.route !== 'string') throw new Error('Invalid payload')
  if (!Notification.isSupported()) return
  const route = p.route ? validateSafeRelativePath(p.route as string) : null
  const n = new Notification({ title: p.title as string, body: p.body as string })
  n.on('click', () => {
    showWindow()
    if (route) navigateTo(route)
  })
  n.show()
})

handle('desktop:get-auto-launch', () => app.getLoginItemSettings().openAtLogin)

handle('desktop:set-auto-launch', (p) => {
  if (!isObj(p) || typeof p.enabled !== 'boolean') throw new Error('Invalid payload')
  app.setLoginItemSettings({ openAtLogin: p.enabled })
})

handle('desktop:check-updates', () => checkForUpdatesManually())

void tray // keep a reference so the tray is not garbage-collected
