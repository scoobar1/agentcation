import { app, BrowserWindow, desktopCapturer, ipcMain, safeStorage, screen, session, type IpcMainInvokeEvent } from 'electron'
import os from 'node:os'
import path from 'node:path'
import { mouse, Point, straightTo } from '@computer-use/nut-js'
import {
  createDevuseEngine,
  killTrackedChildPids,
  stopPsWorker,
  type DevuseEngine,
  type EngineEvent,
  type TaskLifecycleState,
} from '@devuse/engine'
import { resolveServerUrl } from './config'
import { launchChromeWithProfile, listChromeProfiles } from './devuse-chrome'
import { GatewayBrainAdapter } from './devuse-gateway'
import { DevuseIsland } from './devuse-island'
import { showDevuseModal } from './devuse-modal'
import { DevuseRelayClient } from './devuse-relay-client'
import {
  assertSupportedApiVersion,
  assertTrustedDevuseSender,
  DevuseAnswerSchema,
  DevuseConfirmSchema,
  DevuseRateLimiter,
  DevuseStopSchema,
  DevuseSubmitSchema,
} from './devuse-security'
import {
  migrateLegacyDevuseData,
  NativeDevuseSettingsStore,
  SafeStorageSecretStore,
} from './devuse-settings'
import { logger } from './logger'

/**
 * Adaptive Watchdog constants:
 * - INACTIVITY_TIMEOUT_MS: kills a task only if it emits ZERO progress/heartbeat events for 90s.
 * - WAITING_USER_TIMEOUT_MS: when WAITING for user confirmation/answer, allows up to 3 minutes.
 * - MAX_TOTAL_TASK_MS: absolute upper ceiling (10 min) so long valid tasks (emulator cold boot,
 *   multi-step workflows) are never prematurely killed while runaway tasks still terminate.
 */
const INACTIVITY_TIMEOUT_MS = 90_000
const WAITING_USER_TIMEOUT_MS = 180_000
const MAX_TOTAL_TASK_MS = 600_000
const WATCHDOG_HEARTBEAT_INTERVAL_MS = 5_000
const MAX_PROCESSED_COMMAND_IDS = 100

export class DevuseHostService {
  private readonly dataDir: string
  private readonly settingsStore: NativeDevuseSettingsStore
  private readonly secretStore: SafeStorageSecretStore
  private readonly island: DevuseIsland
  private readonly engine: DevuseEngine
  private readonly rateLimiter = new DevuseRateLimiter(12, 60_000)
  private readonly relayClient: DevuseRelayClient
  private readonly remoteCommandIds = new Set<string>()
  private readonly processedCommandIds: string[] = []
  private activeCommandId: string | null = null
  private activeLifecycle: TaskLifecycleState = 'QUEUED'
  private activeStartedAt = 0
  private lastActivityAt = 0
  private watchdogTimer: ReturnType<typeof setInterval> | null = null

  constructor(private readonly getMainWindow: () => BrowserWindow | null) {
    this.dataDir = path.join(app.getPath('userData'), 'devuse')
    migrateLegacyDevuseData(this.dataDir, [
      path.join(app.getPath('appData'), 'UI-TARS'),
      path.join(os.homedir(), '.devuse'),
    ])

    this.settingsStore = new NativeDevuseSettingsStore(this.dataDir)
    this.secretStore = new SafeStorageSecretStore(this.dataDir, safeStorage)

    this.island = new DevuseIsland((action) => {
      if (action.kind === 'cancel' || action.kind === 'stop') {
        this.emergencyStop(action.id)
      } else if (action.kind === 'confirm') {
        this.engine.confirm(action.id, action.approved)
      } else if (action.kind === 'answer') {
        this.engine.answer(action.id, action.value)
      }
    })

    const serverUrl = resolveServerUrl(app.isPackaged)
    const gatewayModel = new GatewayBrainAdapter(serverUrl, async (url, init) => {
      const res = await session.defaultSession.fetch(url, {
        method: init.method,
        headers: init.headers,
        body: init.body,
        credentials: 'include',
        signal: init.signal,
      })
      return {
        ok: res.ok,
        status: res.status,
        json: () => res.json(),
      }
    })

    this.engine = createDevuseEngine({
      paths: {
        getUserDataDir: () => this.dataDir,
      },
      settings: this.settingsStore,
      secrets: this.secretStore,
      visibility: this.island,
      model: gatewayModel,
      clientVersion: app.getVersion(),
      disableDirectProvider: true,
      disableDescribeScreen: false,
      requestVisionConsent: async () => {
        const current = this.settingsStore.getSettings()
        if (current.visionConsentGranted) return true
        const res = await showDevuseModal<{ approved: boolean }>(
          {
            mode: 'consent',
            title: 'إذن رؤية الشاشة والتحكم البصري — Devuse',
            message: 'السماح لـ Devuse بتصوير الشاشة لتحليل المشاكل والضغط بالماوس؟',
            detail:
              'سيتم طلب موافقتك مرة واحدة فقط وتُحفظ دائماً. لن تظهر نافذة Devuse أو الهالة في اللقطة، ويمكنك تعديل الإذن لاحقاً من إعدادات Devuse.',
            confirmLabel: 'موافقة دائمة',
            cancelLabel: 'رفض',
          },
          { width: 520, height: 310 },
        )
        if (res?.approved) {
          this.settingsStore.updateSettings({ visionConsentGranted: true })
          return true
        }
        return false
      },
      clickAt: async (xNorm, yNorm, clickType = 'single') => {
        try {
          const display = screen.getPrimaryDisplay()
          const scale = display.scaleFactor || 1
          const px = Math.round((display.bounds.x + xNorm * display.bounds.width) * scale)
          const py = Math.round((display.bounds.y + yNorm * display.bounds.height) * scale)
          await mouse.move(straightTo(new Point(px, py)))
          if (clickType === 'right') {
            await mouse.rightClick()
          } else if (clickType === 'long') {
            const { Button } = await import('@computer-use/nut-js')
            await mouse.pressButton(Button.LEFT)
            await new Promise((r) => setTimeout(r, 650))
            await mouse.releaseButton(Button.LEFT)
          } else if (clickType === 'triple') {
            await mouse.leftClick()
            await new Promise((r) => setTimeout(r, 65))
            await mouse.leftClick()
            await new Promise((r) => setTimeout(r, 65))
            await mouse.leftClick()
          } else if (clickType === 'double') {
            await mouse.leftClick()
            await new Promise((r) => setTimeout(r, 70))
            await mouse.leftClick()
          } else {
            await mouse.leftClick()
          }
          return { ok: true }
        } catch (err) {
          return { ok: false, reason: err instanceof Error ? err.message : String(err) }
        }
      },
      dragAt: async (fromXNorm, fromYNorm, toXNorm, toYNorm) => {
        try {
          const display = screen.getPrimaryDisplay()
          const scale = display.scaleFactor || 1
          const x1 = Math.round((display.bounds.x + fromXNorm * display.bounds.width) * scale)
          const y1 = Math.round((display.bounds.y + fromYNorm * display.bounds.height) * scale)
          const x2 = Math.round((display.bounds.x + toXNorm * display.bounds.width) * scale)
          const y2 = Math.round((display.bounds.y + toYNorm * display.bounds.height) * scale)
          const { Button } = await import('@computer-use/nut-js')
          await mouse.move(straightTo(new Point(x1, y1)))
          await mouse.pressButton(Button.LEFT)
          await new Promise((r) => setTimeout(r, 120))
          await mouse.move(straightTo(new Point(x2, y2)))
          await new Promise((r) => setTimeout(r, 120))
          await mouse.releaseButton(Button.LEFT)
          return { ok: true }
        } catch (err) {
          return { ok: false, reason: err instanceof Error ? err.message : String(err) }
        }
      },
      scrollAt: async (direction, amount = 5) => {
        try {
          const steps = Math.max(1, Math.min(20, Math.round(amount))) * 2
          if (direction === 'up') {
            await mouse.scrollUp(steps)
          } else {
            await mouse.scrollDown(steps)
          }
          return { ok: true }
        } catch (err) {
          return { ok: false, reason: err instanceof Error ? err.message : String(err) }
        }
      },
      resolveChromeProfile: async () => this.ensurePreferredChromeProfile(),
      openChrome: async () => {
        const profile = await this.ensurePreferredChromeProfile()
        const profiles = listChromeProfiles()
        const matched = profiles.find((p) => p.directory === profile)
        const res = launchChromeWithProfile(profile)
        return { ok: res.ok, profileName: matched?.label, reason: res.reason }
      },
      capture: {
        listSources: async () => {
          const sources = await desktopCapturer.getSources({
            types: ['screen', 'window'],
            thumbnailSize: { width: 1280, height: 720 },
          })
          return sources.map((s) => ({
            id: s.id,
            name: s.name,
            displayId: s.display_id,
            kind: s.id.startsWith('screen:') ? ('screen' as const) : ('window' as const),
          }))
        },
        capturePrimaryScreenDataUrl: async () => {
          const sources = await desktopCapturer.getSources({
            types: ['screen'],
            thumbnailSize: { width: 1600, height: 900 },
          })
          const primary = sources[0]
          if (!primary) return undefined
          const jpeg = primary.thumbnail.toJPEG(85)
          return `data:image/jpeg;base64,${jpeg.toString('base64')}`
        },
        captureCroppedRegionDataUrl: async (xNorm, yNorm, boxNormSize = 0.28) => {
          const sources = await desktopCapturer.getSources({
            types: ['screen'],
            thumbnailSize: { width: 1600, height: 900 },
          })
          const primary = sources[0]
          if (!primary) return undefined
          const rawBuf = primary.thumbnail.toPNG()
          const sharpMod = await import('sharp')
          const sharpFn = sharpMod.default
          const meta = await sharpFn(rawBuf).metadata()
          const imgW = meta.width ?? 1600
          const imgH = meta.height ?? 900
          const half = Math.max(0.08, Math.min(0.45, boxNormSize / 2))
          const leftNorm = Math.max(0, Math.min(1 - half * 2, xNorm - half))
          const topNorm = Math.max(0, Math.min(1 - half * 2, yNorm - half))
          const widthNorm = Math.min(1 - leftNorm, half * 2)
          const heightNorm = Math.min(1 - topNorm, half * 2)
          const left = Math.round(leftNorm * imgW)
          const top = Math.round(topNorm * imgH)
          const width = Math.max(32, Math.round(widthNorm * imgW))
          const height = Math.max(32, Math.round(heightNorm * imgH))
          const zoomed = await sharpFn(rawBuf)
            .extract({ left, top, width, height })
            .resize({ width: Math.min(1280, width * 2), withoutEnlargement: false })
            .jpeg({ quality: 88 })
            .toBuffer()
          return {
            dataUrl: `data:image/jpeg;base64,${zoomed.toString('base64')}`,
            leftNorm,
            topNorm,
            widthNorm,
            heightNorm,
          }
        },
      },
      logger: {
        info: (msg) => logger.info(`[devuse] ${String(msg)}`),
        warn: (msg) => logger.warn(`[devuse] ${String(msg)}`),
        error: (msg) => logger.error(`[devuse] ${String(msg)}`),
      },
      confirm: {
        confirmHighRisk: async (action, risk) => {
          const res = await showDevuseModal<{ approved: boolean }>(
            {
              mode: 'consent',
              title: risk === 'high' ? 'تأكيد إجراء حساس — Devuse' : 'تأكيد الإجراء — Devuse',
              message: 'هل تريد السماح بتنفيذ هذا الإجراء؟',
              detail: action,
              confirmLabel: 'موافقة',
              cancelLabel: 'إلغاء',
            },
            { width: 500, height: 280 },
          )
          return res?.approved === true
        },
      },
    })

    this.relayClient = new DevuseRelayClient(
      serverUrl,
      () => this.settingsStore.getSettings().remoteControlEnabled !== false,
      (action) => {
        if (action.action === 'submit') {
          this.remoteCommandIds.add(action.id)
          try {
            this.submitCommandDirect({
              id: action.id,
              sessionId: action.sessionId,
              text: action.text,
              isRemote: true,
            })
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err)
            void this.relayClient.forwardEvent({
              type: 'result',
              id: action.id,
              ok: false,
              summary: msg,
            })
          }
        } else if (action.action === 'stop') {
          this.emergencyStop(action.id)
        } else if (action.action === 'answer') {
          this.engine.answer(action.id, action.value)
        } else if (action.action === 'confirm') {
          this.engine.confirm(action.id, action.approved)
        }
      },
    )
    this.relayClient.start()
  }

  async openSettingsModal(): Promise<void> {
    const profiles = listChromeProfiles()
    const current = this.settingsStore.getSettings()
    const res = await showDevuseModal<{
      settings?: {
        preferredChromeProfile?: string
        visionConsentGranted?: boolean
        remoteControlEnabled?: boolean
        autoRunTerminalCommands?: boolean
        allowedProjectDirs?: string[]
      }
    }>(
      {
        mode: 'settings',
        settings: current,
        profiles,
      },
      { width: 580, height: 590 },
    )
    if (res?.settings) {
      this.settingsStore.updateSettings({
        preferredChromeProfile: res.settings.preferredChromeProfile || undefined,
        visionConsentGranted: res.settings.visionConsentGranted === true,
        remoteControlEnabled: res.settings.remoteControlEnabled !== false,
        autoRunTerminalCommands: res.settings.autoRunTerminalCommands !== false,
        allowedProjectDirs: Array.isArray(res.settings.allowedProjectDirs)
          ? res.settings.allowedProjectDirs
          : current.allowedProjectDirs,
      })
    }
  }

  private async ensurePreferredChromeProfile(): Promise<string | undefined> {
    const saved = this.settingsStore.getSettings().preferredChromeProfile
    const profiles = listChromeProfiles()
    if (saved && profiles.some((p) => p.directory === saved)) {
      return saved
    }
    if (profiles.length === 0) return undefined
    if (profiles.length === 1) {
      const only = profiles[0]!.directory
      this.settingsStore.updateSettings({ preferredChromeProfile: only })
      return only
    }

    const res = await showDevuseModal<{ directory: string | null }>(
      {
        mode: 'chrome_picker',
        profiles,
        selected: saved ?? '',
      },
      { width: 540, height: 440 },
    )
    if (res?.directory) {
      this.settingsStore.updateSettings({ preferredChromeProfile: res.directory })
      return res.directory
    }
    return undefined
  }

  private assertSender(event: IpcMainInvokeEvent): void {
    const mainWin = this.getMainWindow()
    const mainWcId = mainWin && !mainWin.isDestroyed() ? mainWin.webContents.id : null
    assertTrustedDevuseSender({
      senderId: event.sender.id,
      senderFrameUrl: event.senderFrame?.url,
      isMainFrame: event.senderFrame === event.sender.mainFrame,
      mainWindowWebContentsId: mainWcId,
      isPackaged: app.isPackaged,
    })
  }

  private emitToRenderer(ev: EngineEvent): void {
    // Heartbeat / activity tracking for adaptive watchdog
    if (this.activeCommandId === ev.id) {
      this.lastActivityAt = Date.now()
      if (ev.type === 'lifecycle') {
        this.activeLifecycle = ev.state
      } else if (ev.type === 'question' || ev.type === 'needs_confirmation') {
        this.activeLifecycle = 'WAITING'
      } else if (ev.type === 'step_started' || ev.type === 'step_progress' || ev.type === 'step_done') {
        this.activeLifecycle = 'RUNNING'
      }
    }

    this.island.handleEngineEvent(ev)
    const win = this.getMainWindow()
    // Keep internal `lifecycle` events out of the renderer IPC stream so older
    // web builds without a `default:` branch in applyEngineEvent never wipe runState.
    if (win && !win.isDestroyed() && ev.type !== 'lifecycle') {
      win.webContents.send('devuse:event', ev)
    }
    if (this.remoteCommandIds.has(ev.id) && ev.type !== 'lifecycle') {
      const relayEv: EngineEvent =
        ev.type === 'describe_result'
          ? { type: 'describe_result', id: ev.id, text: ev.text }
          : ev
      void this.relayClient.forwardEvent(relayEv)
      if (ev.type === 'result') {
        this.remoteCommandIds.delete(ev.id)
      }
    }
  }

  private clearWatchdog(): void {
    if (this.watchdogTimer) {
      clearInterval(this.watchdogTimer)
      this.watchdogTimer = null
    }
  }

  private armWatchdog(commandId: string): void {
    this.clearWatchdog()
    const now = Date.now()
    this.activeStartedAt = now
    this.lastActivityAt = now
    this.activeLifecycle = 'RUNNING'

    this.watchdogTimer = setInterval(() => {
      if (this.activeCommandId !== commandId) {
        this.clearWatchdog()
        return
      }
      const cur = Date.now()
      const idleMs = cur - this.lastActivityAt
      const totalMs = cur - this.activeStartedAt
      const idleLimit =
        this.activeLifecycle === 'WAITING' || this.activeLifecycle === 'PAUSED'
          ? WAITING_USER_TIMEOUT_MS
          : INACTIVITY_TIMEOUT_MS

      if (idleMs >= idleLimit || totalMs >= MAX_TOTAL_TASK_MS) {
        const reason =
          totalMs >= MAX_TOTAL_TASK_MS
            ? `max_total_timeout (${MAX_TOTAL_TASK_MS}ms)`
            : `inactivity_timeout (${idleLimit}ms in ${this.activeLifecycle})`
        logger.warn(`[devuse] adaptive watchdog triggered for ${commandId}: ${reason}`)
        this.clearWatchdog()
        this.engine.stop(commandId)
        killTrackedChildPids()
        this.emitToRenderer({
          type: 'result',
          id: commandId,
          ok: false,
          summary:
            this.activeLifecycle === 'WAITING'
              ? 'انتهت مهلة انتظار رد المستخدم وتم إيقاف المهمة بأمان.'
              : 'توقفت المهمة لعدم وجود نشاط لفترة طويلة وتم إنهاؤها بأمان.',
        })
        this.activeCommandId = null
      }
    }, WATCHDOG_HEARTBEAT_INTERVAL_MS)
  }

  submitCommandDirect(input: {
    id: string
    sessionId: string
    text: string
    isRemote?: boolean
  }): { accepted: boolean } {
    if (this.processedCommandIds.includes(input.id)) {
      logger.warn(`[devuse] ignored duplicate command id ${input.id}`)
      return { accepted: false }
    }
    if (!this.rateLimiter.tryConsume()) {
      throw new Error('Rate limit exceeded. Please wait a moment.')
    }
    if (this.activeCommandId !== null) {
      const busyEvent: EngineEvent = {
        type: 'result',
        id: input.id,
        ok: false,
        summary: 'A command is already running. Stop it or wait for it to finish.',
      }
      this.emitToRenderer(busyEvent)
      return { accepted: false }
    }

    this.processedCommandIds.push(input.id)
    if (this.processedCommandIds.length > MAX_PROCESSED_COMMAND_IDS) {
      this.processedCommandIds.splice(0, this.processedCommandIds.length - MAX_PROCESSED_COMMAND_IDS)
    }

    // Minimize Agentication main window so the desktop is clear and target apps take foreground cleanly.
    const mainWin = this.getMainWindow()
    if (mainWin && !mainWin.isDestroyed() && mainWin.isVisible() && !mainWin.isMinimized()) {
      mainWin.minimize()
    }

    this.activeCommandId = input.id
    this.armWatchdog(input.id)

    void (async () => {
      try {
        for await (const ev of this.engine.submitCommand({
          id: input.id,
          sessionId: input.sessionId,
          text: input.text,
          isRemote: input.isRemote,
        })) {
          this.emitToRenderer(ev)
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        logger.error(`[devuse] engine execution error: ${msg}`)
        this.emitToRenderer({
          type: 'result',
          id: input.id,
          ok: false,
          summary: `Engine error: ${msg}`,
        })
      } finally {
        this.clearWatchdog()
        if (this.activeCommandId === input.id) {
          this.activeCommandId = null
        }
      }
    })()

    return { accepted: true }
  }

  registerIpc(): void {
    ipcMain.handle('devuse:submit', (event, rawPayload: unknown) => {
      this.assertSender(event)
      const parsed = DevuseSubmitSchema.parse(rawPayload)
      assertSupportedApiVersion(parsed.apiVersion)
      return this.submitCommandDirect({
        id: parsed.id,
        sessionId: parsed.sessionId,
        text: parsed.text,
      })
    })

    ipcMain.handle('devuse:answer', (event, rawPayload: unknown) => {
      this.assertSender(event)
      const parsed = DevuseAnswerSchema.parse(rawPayload)
      this.engine.answer(parsed.id, parsed.value)
      return { ok: true }
    })

    ipcMain.handle('devuse:confirm', (event, rawPayload: unknown) => {
      this.assertSender(event)
      const parsed = DevuseConfirmSchema.parse(rawPayload)
      this.engine.confirm(parsed.id, parsed.approved)
      return { ok: true }
    })

    ipcMain.handle('devuse:stop', (event, rawPayload: unknown) => {
      this.assertSender(event)
      const parsed = DevuseStopSchema.parse(rawPayload)
      this.emergencyStop(parsed?.id)
      return { ok: true }
    })

    ipcMain.handle('devuse:open-settings', async (event) => {
      this.assertSender(event)
      await this.openSettingsModal()
      return { ok: true }
    })
  }

  emergencyStop(commandId?: string): void {
    this.clearWatchdog()
    const targetId = commandId ?? this.activeCommandId ?? undefined
    this.engine.stop(targetId)
    if (targetId) {
      this.emitToRenderer({
        type: 'result',
        id: targetId,
        ok: false,
        summary: 'Stopped by user.',
      })
    }
    this.activeCommandId = null
  }

  dispose(): void {
    this.relayClient.dispose()
    this.emergencyStop()
    killTrackedChildPids()
    stopPsWorker()
    this.island.destroy()
  }
}
