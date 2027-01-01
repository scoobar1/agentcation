import { app, BrowserWindow, desktopCapturer, ipcMain, safeStorage, screen, session, type IpcMainInvokeEvent } from 'electron'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { mouse, Point } from '@computer-use/nut-js'
import {
  createDevuseEngine,
  getForegroundAppName,
  getForegroundWindowInfo,
  getUiaElementLabelAtNorm,
  hideSystemCursors,
  isPrivacyDenied,
  killTrackedChildPids,
  restoreSystemCursors,
  restoreSystemCursorsSync,
  setInputGate,
  stopPsWorker,
  type DevuseEngine,
  type EngineEvent,
  type TaskLifecycleState,
} from '@devuse/engine'
import { clickCaptionFromUia, friendlyAppName } from './app-name'
import { pointDistance, UserInputArbiter, type ArbiterSnapshot } from './user-input-arbiter'
import { resolveServerUrl } from './config'
import { launchChromeWithProfile, listChromeProfiles } from './devuse-chrome'
import { DevuseCursorOverlay } from './devuse-cursor'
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
  private readonly cursorOverlay: DevuseCursorOverlay
  private readonly arbiter: UserInputArbiter
  private readonly gatewayModel: GatewayBrainAdapter
  private readonly cursorFlagPath: string
  private controlSessionActive = false
  private cursorHidden = false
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
    this.cursorOverlay = new DevuseCursorOverlay()
    this.arbiter = new UserInputArbiter({ getCursor: () => screen.getCursorScreenPoint() })
    this.arbiter.onChange((snap) => this.onControlOwnerChanged(snap))
    // Every typing / key / click tool waits here while the real user is moving the mouse.
    setInputGate(() => this.arbiter.waitUntilUserIdle())
    this.cursorFlagPath = path.join(this.dataDir, 'cursor-hidden.flag')
    if (fs.existsSync(this.cursorFlagPath)) {
      // A previous run ended (or crashed) while the real cursor was hidden: always give it back.
      void restoreSystemCursors().then(() => {
        try {
          fs.rmSync(this.cursorFlagPath, { force: true })
        } catch {
          // ignore
        }
      })
    }

    const serverUrl = resolveServerUrl(app.isPackaged)
    this.gatewayModel = new GatewayBrainAdapter(serverUrl, async (url, init) => {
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
    const gatewayModel = this.gatewayModel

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
      promptSaveSkill: async (suggestedName) => {
        const res = await showDevuseModal<{ approved: boolean }>(
          {
            mode: 'consent',
            title: 'حفظ مهارة جديدة — Devuse Skills',
            message: `هل تريد حفظ هذه المهمة كمهارة باسم "${suggestedName}"؟`,
            detail:
              'سيتم تشغيلها لاحقاً محلياً بدون أي استدعاء للموديل (0 تكلفة)، وبدون حفظ أي إحداثيات ثابتة أو كلمات سر أو نصوص شخصية. ستبدأ بحالة trial حتى 3 نجاحات.',
            confirmLabel: `حفظ "${suggestedName}"`,
            cancelLabel: 'لا، شكراً',
          },
          { width: 520, height: 300 },
        )
        return { approved: res?.approved === true, name: suggestedName }
      },
      clickAt: async (xNorm, yNorm, clickType = 'single') => {
        try {
          const prep = await this.moveAgentPointer(xNorm, yNorm, clickType)
          if (!prep.ok) return { ok: false, reason: prep.reason }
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
          const x2 = Math.round((display.bounds.x + toXNorm * display.bounds.width) * scale)
          const y2 = Math.round((display.bounds.y + toYNorm * display.bounds.height) * scale)
          const { Button } = await import('@computer-use/nut-js')
          const prep = await this.moveAgentPointer(fromXNorm, fromYNorm, 'single', 'Drag from here')
          if (!prep.ok) return { ok: false, reason: prep.reason }
          await mouse.pressButton(Button.LEFT)
          await new Promise((r) => setTimeout(r, 120))
          this.cursorOverlay.showState({ state: 'moving', caption: 'Dragging…' })
          this.arbiter.beginAgentMove()
          let dragOk = false
          try {
            dragOk = await this.glideRealMouse({ x: x2, y: y2 })
          } finally {
            this.arbiter.endAgentMove(this.physicalToDip({ x: x2, y: y2 }))
            this.arbiter.poll()
          }
          if (!dragOk) {
            await mouse.releaseButton(Button.LEFT)
            return { ok: false, reason: 'user_interrupted' }
          }
          await new Promise((r) => setTimeout(r, 120))
          await mouse.releaseButton(Button.LEFT)
          return { ok: true }
        } catch (err) {
          return { ok: false, reason: err instanceof Error ? err.message : String(err) }
        }
      },
      scrollAt: async (direction, amount = 5) => {
        try {
          await this.arbiter.waitUntilUserIdle()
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
          if (!(await this.isCaptureAllowedByPrivacyDenylist())) return undefined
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
          if (!(await this.isCaptureAllowedByPrivacyDenylist())) return undefined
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
    this.cursorOverlay.handleEngineEvent(ev)
    if (ev.type === 'arming' || ev.type === 'plan' || ev.type === 'step_started' || ev.type === 'step_done') {
      void this.refreshAppName()
    }
    if (ev.type === 'step_started') void this.beginControl()
    if (ev.type === 'result') void this.endControl()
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

  private onControlOwnerChanged(snap: ArbiterSnapshot): void {
    if (!this.controlSessionActive) return
    this.lastActivityAt = Date.now() // waiting for the user is not an inactive task
    if (snap.owner === 'user') {
      this.cursorOverlay.pause(`إنت المتحكم · هكمل بعد ${Math.max(1, snap.resumeInSec)}ث`)
      void this.showRealCursor()
    } else {
      void this.hideRealCursor()
      this.cursorOverlay.resume('Continuing…')
    }
  }

  private async beginControl(): Promise<void> {
    if (this.controlSessionActive) return
    this.controlSessionActive = true
    this.arbiter.start()
    this.cursorOverlay.followCursor(true)
    await this.hideRealCursor()
  }

  private async endControl(): Promise<void> {
    if (!this.controlSessionActive && !this.cursorHidden) return
    this.controlSessionActive = false
    this.arbiter.stop()
    this.cursorOverlay.followCursor(false)
    await this.showRealCursor()
  }

  private async hideRealCursor(): Promise<void> {
    if (this.cursorHidden) return
    this.cursorHidden = true
    try {
      fs.mkdirSync(this.dataDir, { recursive: true })
      fs.writeFileSync(this.cursorFlagPath, String(Date.now()))
    } catch {
      // flag is only a crash-recovery hint
    }
    if (!(await hideSystemCursors())) logger.warn('[devuse] could not hide the real mouse cursor')
  }

  private async showRealCursor(): Promise<void> {
    if (!this.cursorHidden) return
    this.cursorHidden = false
    await restoreSystemCursors()
    try {
      fs.rmSync(this.cursorFlagPath, { force: true })
    } catch {
      // ignore
    }
  }

  /** Rescue (tray): always give the real mouse cursor back, no matter what state we think we are in. */
  async forceRestoreRealCursor(): Promise<void> {
    this.controlSessionActive = false
    this.arbiter.stop()
    this.cursorOverlay.followCursor(false)
    this.cursorHidden = true
    await this.showRealCursor()
  }

  /** Blocking restore for quit/exit paths. */
  restoreRealCursorSync(): void {
    if (!this.cursorHidden && !fs.existsSync(this.cursorFlagPath)) return
    this.cursorHidden = false
    restoreSystemCursorsSync()
    try {
      fs.rmSync(this.cursorFlagPath, { force: true })
    } catch {
      // ignore
    }
  }

  private physicalToDip(p: { x: number; y: number }): { x: number; y: number } {
    try {
      return screen.screenToDipPoint({ x: p.x, y: p.y })
    } catch {
      const scale = screen.getPrimaryDisplay().scaleFactor || 1
      return { x: p.x / scale, y: p.y / scale }
    }
  }

  /** Enforce privacy denylist BEFORE every screen capture (passwords, banking, incognito, .env, checkout). */
  private async isCaptureAllowedByPrivacyDenylist(): Promise<boolean> {
    try {
      const [fg, appInfo] = await Promise.all([
        getForegroundWindowInfo().catch(() => null),
        getForegroundAppName().catch(() => null),
      ])
      const title = fg?.title ?? ''
      const proc = appInfo?.processName ?? ''
      const matched = isPrivacyDenied(title, proc)
      if (matched) {
        logger.warn(`[devuse-privacy] blocked screen capture before taking screenshot (matched="${matched}")`)
        return false
      }
      return true
    } catch {
      return true
    }
  }

  private async refreshAppName(): Promise<void> {
    try {
      const info = await getForegroundAppName()
      const name = info ? friendlyAppName(info.description, info.processName) : null
      if (name) this.island.setAppName(name)
    } catch {
      // the island simply keeps its previous name
    }
  }

  /**
   * Smoothly glide the REAL mouse to a physical-pixel target (eased curve, like a hand).
   * Returns false if the user grabbed the mouse mid-move.
   */
  private async glideRealMouse(target: { x: number; y: number }): Promise<boolean> {
    const start = await mouse.getPosition()
    const dx = target.x - start.x
    const dy = target.y - start.y
    const dist = Math.hypot(dx, dy)
    if (dist < 3) return true
    const duration = Math.min(800, Math.max(240, 200 + dist * 0.32))
    const steps = Math.max(8, Math.round(duration / 12))
    const nx = -dy / dist
    const ny = dx / dist
    const bend = Math.min(60, dist * 0.06) * (dx >= 0 ? 1 : -1)
    const cx = (start.x + target.x) / 2 + nx * bend * 2
    const cy = (start.y + target.y) / 2 + ny * bend * 2
    let last = { x: start.x, y: start.y }
    for (let i = 1; i <= steps; i += 1) {
      const t = i / steps
      const e = t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2
      const x = (1 - e) * (1 - e) * start.x + 2 * (1 - e) * e * cx + e * e * target.x
      const y = (1 - e) * (1 - e) * start.y + 2 * (1 - e) * e * cy + e * e * target.y
      if (i > 1) {
        const cur = screen.getCursorScreenPoint()
        if (pointDistance(cur, this.physicalToDip(last)) > 10) return false // the user grabbed it
      }
      last = { x: Math.round(x), y: Math.round(y) }
      await mouse.setPosition(new Point(last.x, last.y))
      await new Promise((r) => setTimeout(r, 12))
    }
    await mouse.setPosition(new Point(target.x, target.y))
    return true
  }

  /** Glide the agent pointer onto a target, read what is there, then arm the click. */
  private async moveAgentPointer(
    xNorm: number,
    yNorm: number,
    clickType: 'single' | 'double' | 'triple' | 'right' | 'long',
    captionOverride?: string,
  ): Promise<{ ok: true } | { ok: false; reason: string }> {
    for (let attempt = 0; attempt < 4; attempt += 1) {
      await this.beginControl()
      await this.arbiter.waitUntilUserIdle()
      const display = screen.getPrimaryDisplay()
      const scale = display.scaleFactor || 1
      const target = {
        x: Math.round((display.bounds.x + xNorm * display.bounds.width) * scale),
        y: Math.round((display.bounds.y + yNorm * display.bounds.height) * scale),
      }
      this.cursorOverlay.showState({ state: 'moving', caption: captionOverride ?? 'Moving…' })
      const labelPromise = getUiaElementLabelAtNorm(xNorm, yNorm).catch(() => null)
      this.arbiter.beginAgentMove()
      let reached = false
      try {
        reached = await this.glideRealMouse(target)
      } finally {
        this.arbiter.endAgentMove(this.physicalToDip(target))
        this.arbiter.poll()
      }
      if (!reached || this.arbiter.getOwner() === 'user') continue
      const caption = captionOverride ?? clickCaptionFromUia(await labelPromise, clickType)
      this.cursorOverlay.showState({ state: 'moving', caption })
      await new Promise((r) => setTimeout(r, 140)) // brief hover: the user can read what it is about to click
      if (pointDistance(screen.getCursorScreenPoint(), this.physicalToDip(target)) > 6) {
        this.arbiter.poll()
        continue
      }
      this.cursorOverlay.showState({ state: 'click', caption })
      return { ok: true }
    }
    return { ok: false, reason: 'user_interrupted' }
  }

  runCursorDemo(): void {
    this.cursorOverlay.runDemo()
  }

  emergencyStop(commandId?: string): void {
    this.clearWatchdog()
    this.cursorOverlay.hide()
    void this.endControl()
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
    void this.gatewayModel.dispose()
    this.emergencyStop()
    this.restoreRealCursorSync()
    killTrackedChildPids()
    stopPsWorker()
    this.cursorOverlay.destroy()
    this.island.destroy()
  }
}
