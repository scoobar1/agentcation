import { session } from 'electron'
import os from 'node:os'
import type { EngineEvent } from '@devuse/engine'

export type RelayAction =
  | { action: 'submit'; id: string; sessionId: string; text: string }
  | { action: 'stop'; id?: string }
  | { action: 'answer'; id: string; value: string }
  | { action: 'confirm'; id: string; approved: boolean }

const MAX_BUFFERED_EVENTS = 30
const MAX_SEEN_SUBMIT_IDS = 100

export class DevuseRelayClient {
  private readonly endpointUrl: string
  private readonly deviceId: string
  private readonly deviceName: string
  private timer: ReturnType<typeof setInterval> | null = null
  private busy = false
  private disposed = false
  private readonly pendingEvents: EngineEvent[] = []
  private readonly seenSubmitIds: string[] = []
  private consecutiveFailures = 0

  constructor(
    serverUrl: string,
    private readonly isEnabled: () => boolean,
    private readonly onAction: (action: RelayAction) => void,
    private readonly fetchImpl?: (
      url: string,
      init: {
        method: string
        headers: Record<string, string>
        body: string
        credentials: 'include'
        signal: AbortSignal
      },
    ) => Promise<{ ok: boolean; json: () => Promise<unknown> }>,
  ) {
    this.endpointUrl = new URL('/api/devuse/relay/desktop', serverUrl).toString()
    this.deviceName = os.hostname() || 'Windows PC'
    this.deviceId = `win-${this.deviceName}`.slice(0, 64)
  }

  private doFetch(body: unknown) {
    const fn =
      this.fetchImpl ??
      ((url, init) => session.defaultSession.fetch(url, init))
    return fn(this.endpointUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      credentials: 'include',
      signal: AbortSignal.timeout(8000),
    })
  }

  start(): void {
    if (this.timer || this.disposed) return
    void this.pollOnce()
    this.timer = setInterval(() => {
      void this.pollOnce()
    }, 2500)
  }

  async flushBufferedEvents(): Promise<number> {
    if (this.disposed || !this.isEnabled() || this.pendingEvents.length === 0) return 0
    let flushed = 0
    while (this.pendingEvents.length > 0) {
      const next = this.pendingEvents[0]!
      try {
        const res = await this.doFetch({
          kind: 'event',
          deviceId: this.deviceId,
          event: next,
        })
        if (!res.ok) break
        this.pendingEvents.shift()
        flushed += 1
      } catch {
        break
      }
    }
    return flushed
  }

  async pollOnce(): Promise<void> {
    if (this.disposed || this.busy || !this.isEnabled()) return
    this.busy = true
    try {
      // Flush any events buffered during a temporary connection drop first
      if (this.pendingEvents.length > 0) {
        await this.flushBufferedEvents()
      }
      const res = await this.doFetch({
        kind: 'poll',
        deviceId: this.deviceId,
        deviceName: this.deviceName,
      })
      if (!res.ok) {
        this.consecutiveFailures += 1
        return
      }
      this.consecutiveFailures = 0
      const data = (await res.json()) as { ok?: boolean; actions?: RelayAction[] }
      if (data.ok && Array.isArray(data.actions)) {
        for (const action of data.actions) {
          if (action.action === 'submit') {
            if (this.seenSubmitIds.includes(action.id)) continue
            this.seenSubmitIds.push(action.id)
            if (this.seenSubmitIds.length > MAX_SEEN_SUBMIT_IDS) {
              this.seenSubmitIds.splice(0, this.seenSubmitIds.length - MAX_SEEN_SUBMIT_IDS)
            }
          }
          this.onAction(action)
        }
      }
    } catch {
      this.consecutiveFailures += 1
      /* offline or unauthenticated; retry next tick */
    } finally {
      this.busy = false
    }
  }

  async forwardEvent(ev: EngineEvent): Promise<void> {
    if (this.disposed || !this.isEnabled()) return
    try {
      const res = await this.doFetch({
        kind: 'event',
        deviceId: this.deviceId,
        event: ev,
      })
      if (!res.ok) {
        this.bufferEvent(ev)
      }
    } catch {
      this.bufferEvent(ev)
    }
  }

  private bufferEvent(ev: EngineEvent): void {
    this.pendingEvents.push(ev)
    if (this.pendingEvents.length > MAX_BUFFERED_EVENTS) {
      this.pendingEvents.shift()
    }
  }

  getBufferedCount(): number {
    return this.pendingEvents.length
  }

  getConsecutiveFailures(): number {
    return this.consecutiveFailures
  }

  dispose(): void {
    this.disposed = true
    if (this.timer) {
      clearInterval(this.timer)
      this.timer = null
    }
  }
}
