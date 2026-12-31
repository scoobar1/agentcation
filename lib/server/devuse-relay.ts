import { z } from 'zod'
import { SlidingWindowLimiter } from './rate-limit'

export const RELAY_ONLINE_TTL_MS = 20_000
export const DEFAULT_CONFIRMATION_TTL_MS = 60_000
const MAX_EVENTS_PER_USER = 80
const MAX_PENDING_ACTIONS = 16
const MAX_SEEN_SUBMIT_IDS = 100

export const RelayCommandSchema = z.discriminatedUnion('action', [
  z
    .object({
      action: z.literal('submit'),
      id: z.string().min(1).max(128),
      sessionId: z.string().min(1).max(128),
      text: z.string().trim().min(1).max(1200),
    })
    .strict(),
  z
    .object({
      action: z.literal('stop'),
      id: z.string().min(1).max(128).optional(),
    })
    .strict(),
  z
    .object({
      action: z.literal('answer'),
      id: z.string().min(1).max(128),
      value: z.string().trim().min(1).max(500),
    })
    .strict(),
  z
    .object({
      action: z.literal('confirm'),
      id: z.string().min(1).max(128),
      approved: z.boolean(),
    })
    .strict(),
])

export type RelayCommand = z.infer<typeof RelayCommandSchema>

export const RelayDesktopPayloadSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('poll'),
      deviceId: z.string().min(1).max(128),
      deviceName: z.string().min(1).max(128),
    })
    .strict(),
  z
    .object({
      kind: z.literal('event'),
      deviceId: z.string().min(1).max(128),
      event: z.record(z.string(), z.unknown()),
    })
    .strict(),
])

export interface RelayEventEnvelope {
  seq: number
  event: Record<string, unknown>
}

export interface PendingConfirmationState {
  commandId: string
  action: string
  risk: string
  createdAt: number
  expiresAt: number
}

interface UserRelayBucket {
  deviceId: string | null
  deviceName: string | null
  lastSeenAt: number
  pendingActions: RelayCommand[]
  events: RelayEventEnvelope[]
  nextSeq: number
  seenSubmitIds: string[]
  pendingConfirmations: Map<string, PendingConfirmationState>
}

const buckets = new Map<string, UserRelayBucket>()
const relayLimiter = new SlidingWindowLimiter(25, 60_000)

function getOrCreateBucket(userId: string): UserRelayBucket {
  let b = buckets.get(userId)
  if (!b) {
    b = {
      deviceId: null,
      deviceName: null,
      lastSeenAt: 0,
      pendingActions: [],
      events: [],
      nextSeq: 1,
      seenSubmitIds: [],
      pendingConfirmations: new Map(),
    }
    buckets.set(userId, b)
  }
  return b
}

export function resetRelayForTest(): void {
  buckets.clear()
}

export function isDesktopOnlineForUser(userId: string, now: number = Date.now()): boolean {
  const b = buckets.get(userId)
  if (!b || !b.deviceId) return false
  return now - b.lastSeenAt <= RELAY_ONLINE_TTL_MS
}

export function handleDesktopPoll(
  userId: string,
  deviceId: string,
  deviceName: string,
  now: number = Date.now(),
): { actions: RelayCommand[] } {
  const b = getOrCreateBucket(userId)
  b.deviceId = deviceId
  b.deviceName = deviceName
  b.lastSeenAt = now
  const actions = b.pendingActions.splice(0, b.pendingActions.length)
  return { actions }
}

export function handleDesktopEvent(
  userId: string,
  deviceId: string,
  event: Record<string, unknown>,
  now: number = Date.now(),
): { seq: number } {
  const b = getOrCreateBucket(userId)
  b.deviceId = deviceId
  b.lastSeenAt = now

  // Track pending confirmations and clear them when task finishes
  const evType = typeof event.type === 'string' ? event.type : ''
  const evId = typeof event.id === 'string' ? event.id : ''
  if (evType === 'needs_confirmation' && evId) {
    const expiresAt =
      typeof event.expiresAt === 'number' && Number.isFinite(event.expiresAt)
        ? event.expiresAt
        : now + DEFAULT_CONFIRMATION_TTL_MS
    b.pendingConfirmations.set(evId, {
      commandId: evId,
      action: typeof event.action === 'string' ? event.action : 'confirm',
      risk: typeof event.risk === 'string' ? event.risk : 'high',
      createdAt: now,
      expiresAt,
    })
  } else if (evType === 'result' && evId) {
    b.pendingConfirmations.delete(evId)
  }

  // Strip any screenshot thumbnails/images before storing or forwarding via mobile relay
  const sanitizedEvent: Record<string, unknown> = { ...event }
  delete sanitizedEvent.thumbnailDataUrl
  delete sanitizedEvent.imageDataUrl

  const seq = b.nextSeq++
  b.events.push({ seq, event: sanitizedEvent })
  if (b.events.length > MAX_EVENTS_PER_USER) {
    b.events.splice(0, b.events.length - MAX_EVENTS_PER_USER)
  }
  return { seq }
}

export function enqueueMobileCommand(
  userId: string,
  rawPayload: unknown,
  now: number = Date.now(),
  limiter: SlidingWindowLimiter = relayLimiter,
): { status: number; body: Record<string, unknown> } {
  if (!limiter.check(`relay:${userId}`).allowed) {
    return { status: 429, body: { ok: false, error: 'rate_limited' } }
  }
  const parsed = RelayCommandSchema.safeParse(rawPayload)
  if (!parsed.success) {
    return { status: 400, body: { ok: false, error: 'bad_request' } }
  }
  if (!isDesktopOnlineForUser(userId, now)) {
    return { status: 503, body: { ok: false, error: 'desktop_offline' } }
  }
  const b = getOrCreateBucket(userId)

  // Deduplicate repeated submit requests with the same command ID
  if (parsed.data.action === 'submit') {
    if (b.seenSubmitIds.includes(parsed.data.id)) {
      return { status: 200, body: { ok: true, accepted: false, duplicate: true } }
    }
    b.seenSubmitIds.push(parsed.data.id)
    if (b.seenSubmitIds.length > MAX_SEEN_SUBMIT_IDS) {
      b.seenSubmitIds.splice(0, b.seenSubmitIds.length - MAX_SEEN_SUBMIT_IDS)
    }
  }

  // Validate confirmation binding & expiry when tracked
  if (parsed.data.action === 'confirm') {
    const pending = b.pendingConfirmations.get(parsed.data.id)
    if (pending) {
      b.pendingConfirmations.delete(parsed.data.id)
      if (now > pending.expiresAt) {
        return { status: 410, body: { ok: false, error: 'confirmation_expired' } }
      }
    }
  }

  if (b.pendingActions.length >= MAX_PENDING_ACTIONS) {
    return { status: 429, body: { ok: false, error: 'queue_full' } }
  }
  b.pendingActions.push(parsed.data)
  return { status: 200, body: { ok: true, accepted: true } }
}

export function getMobileStatusAndEvents(
  userId: string,
  sinceSeq: number,
  now: number = Date.now(),
): {
  desktopOnline: boolean
  deviceName: string | null
  events: RelayEventEnvelope[]
  nextSeq: number
} {
  const b = buckets.get(userId)
  if (!b) {
    return { desktopOnline: false, deviceName: null, events: [], nextSeq: 0 }
  }
  const desktopOnline = now - b.lastSeenAt <= RELAY_ONLINE_TTL_MS && Boolean(b.deviceId)
  const safeSince = Number.isFinite(sinceSeq) && sinceSeq >= 0 ? sinceSeq : 0
  const events = b.events.filter((e) => e.seq > safeSince)
  const lastSeq = b.events.length > 0 ? b.events[b.events.length - 1]!.seq : safeSince
  return {
    desktopOnline,
    deviceName: desktopOnline ? b.deviceName : null,
    events,
    nextSeq: lastSeq,
  }
}
