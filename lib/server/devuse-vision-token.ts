/**
 * Server-side ephemeral OpenRouter Vision Key provisioning.
 *
 * Security & privacy invariants:
 * - Uses OPENROUTER_PROVISIONING_KEY (server-only, NEVER logged, NEVER sent to clients).
 * - Mints short-lived per-user child keys via POST /api/v1/keys with strict `limit` and `expires_at`.
 * - Attaches a key-scoped OpenRouter Guardrail (`allowed_models` restricted to Terra + vision
 *   fallbacks ONLY) via POST /api/v1/guardrails/{id}/assignments/keys so the server's main key
 *   is NEVER restricted.
 * - FAIL-CLOSED: if the guardrail cannot be resolved/created OR cannot be attached to the child
 *   key, the child key is immediately revoked (DELETE /api/v1/keys/{hash}) and NO key is issued.
 * - Reuses an active lease for the same userId while valid and within limit.
 * - Authoritative spend accounting: reserves each lease's `limit` against the daily cap and
 *   reconciles real USD usage directly from OpenRouter (GET /api/v1/keys/{hash}), NEVER trusting
 *   client-reported spend.
 */
import crypto from 'node:crypto'
import {
  DEVUSE_ALLOWED_VISION_MODELS,
  DEVUSE_TERRA_MODEL,
  DEVUSE_VISION_FALLBACK_1,
  DEVUSE_VISION_FALLBACK_2,
  DevuseSpendLedger,
  sharedDevuseSpendLedger,
} from './devuse-pricing'
import { SlidingWindowLimiter } from './rate-limit'

const OPENROUTER_API_BASE = 'https://openrouter.ai/api/v1'
const DEFAULT_GUARDRAIL_NAME = 'devuse-vision-child-keys-v1'
const DEFAULT_LEASE_TTL_MS = 15 * 60 * 1000 // 15 minutes
const MIN_REUSE_REMAINING_MS = 2 * 60 * 1000 // reuse if >2m left
const DEFAULT_SETTLEMENT_WAIT_MS = 12_000 // OpenRouter usage settles async in ~6s
const DEFAULT_LEASE_LIMIT_USD = 0.25
const MIN_USEFUL_LIMIT_USD = 0.01

export interface OpenRouterKeyDetails {
  hash: string
  limit: number | null
  limitRemaining: number | null
  usage: number
  disabled: boolean
  expiresAt: string | null
}

export interface OpenRouterCreatedKey {
  key: string
  hash: string
  limit: number
  expiresAt: string
}

export interface OpenRouterGuardrailRecord {
  id: string
  name: string
  allowedModels: string[]
}

export interface VisionTokenDeps {
  listGuardrails: (provisioningKey: string) => Promise<OpenRouterGuardrailRecord[]>
  createGuardrail: (
    provisioningKey: string,
    input: { name: string; allowedModels: string[] },
  ) => Promise<{ id: string }>
  assignGuardrailToKey: (
    provisioningKey: string,
    guardrailId: string,
    keyHash: string,
  ) => Promise<void>
  createChildKey: (
    provisioningKey: string,
    input: { name: string; limit: number; expiresAtIso: string },
  ) => Promise<OpenRouterCreatedKey>
  getKeyByHash: (
    provisioningKey: string,
    keyHash: string,
  ) => Promise<OpenRouterKeyDetails | null>
  disableChildKey: (provisioningKey: string, keyHash: string) => Promise<void>
  deleteChildKey: (provisioningKey: string, keyHash: string) => Promise<void>
  logInfo: (entry: Record<string, unknown>) => void
  logWarn: (entry: Record<string, unknown>) => void
  env: Record<string, string | undefined>
  now: () => number
  spendLedger: DevuseSpendLedger
}

export interface ActiveVisionLease {
  userId: string
  key: string
  keyHash: string
  limitUsd: number
  expiresAtIso: string
  expiresAtMs: number
  guardrailId: string
  allowedModels: string[]
}

interface PendingSettlementLease {
  userId: string
  keyHash: string
  limitUsd: number
  revokedAtMs: number
  settleAfterMs: number
}

const visionTokenRateLimiter = new SlidingWindowLimiter(20, 60_000)
const activeLeasesByUser = new Map<string, ActiveVisionLease>()
const pendingSettlementLeases = new Map<string, PendingSettlementLease>()
let cachedGuardrailId: string | null = null
let cachedGuardrailModelsKey = ''

export function resetVisionTokenStateForTest(): void {
  activeLeasesByUser.clear()
  pendingSettlementLeases.clear()
  cachedGuardrailId = null
  cachedGuardrailModelsKey = ''
}

export function getActiveLeaseCountForTest(): number {
  return activeLeasesByUser.size
}

export function getPendingSettlementCountForTest(): number {
  return pendingSettlementLeases.size
}

function hashUserId(userId: string): string {
  return crypto.createHash('sha256').update(userId).digest('hex').slice(0, 12)
}

function toIsoUtcSeconds(ms: number): string {
  // OpenRouter expects ISO 8601 UTC with seconds (YYYY-MM-DDTHH:MM:SSZ)
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z')
}

function sameModelList(existingModels: string[], requestedModels: string[]): boolean {
  if (existingModels.length !== requestedModels.length) return false
  // OpenRouter may normalize pinned IDs to dated canonical slugs (e.g. openai/gpt-6.1-terra-20261026)
  return requestedModels.every((req) =>
    existingModels.some((ex) => ex === req || ex.startsWith(`${req}-`)),
  )
}

async function orFetch(
  provisioningKey: string,
  pathSuffix: string,
  init: { method: 'GET' | 'POST' | 'PATCH' | 'DELETE'; body?: unknown },
): Promise<{ ok: boolean; status: number; json: unknown }> {
  const res = await fetch(`${OPENROUTER_API_BASE}${pathSuffix}`, {
    method: init.method,
    headers: {
      Authorization: `Bearer ${provisioningKey}`,
      ...(init.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
    signal: AbortSignal.timeout(12_000),
  })
  const json = await res.json().catch(() => null)
  return { ok: res.ok, status: res.status, json }
}

export const defaultVisionTokenDeps: VisionTokenDeps = {
  listGuardrails: async (provisioningKey) => {
    const res = await orFetch(provisioningKey, '/guardrails', { method: 'GET' })
    if (!res.ok) throw new Error(`Guardrail list HTTP ${res.status}`)
    const data = (res.json as { data?: Array<Record<string, unknown>> } | null)?.data
    if (!Array.isArray(data)) return []
    return data
      .filter((g) => typeof g?.id === 'string' && typeof g?.name === 'string')
      .map((g) => ({
        id: String(g.id),
        name: String(g.name),
        allowedModels: Array.isArray(g.allowed_models)
          ? g.allowed_models.filter((m): m is string => typeof m === 'string')
          : [],
      }))
  },
  createGuardrail: async (provisioningKey, input) => {
    const res = await orFetch(provisioningKey, '/guardrails', {
      method: 'POST',
      body: {
        name: input.name,
        allowed_models: input.allowedModels,
        enforce_zdr: false,
      },
    })
    if (!res.ok) throw new Error(`Guardrail create HTTP ${res.status}`)
    const id = (res.json as { data?: { id?: string } } | null)?.data?.id
    if (!id) throw new Error('Guardrail create missing id')
    return { id }
  },
  assignGuardrailToKey: async (provisioningKey, guardrailId, keyHash) => {
    const res = await orFetch(
      provisioningKey,
      `/guardrails/${encodeURIComponent(guardrailId)}/assignments/keys`,
      {
        method: 'POST',
        body: { key_hashes: [keyHash] },
      },
    )
    if (!res.ok) throw new Error(`Guardrail assign HTTP ${res.status}`)
  },
  createChildKey: async (provisioningKey, input) => {
    const res = await orFetch(provisioningKey, '/keys', {
      method: 'POST',
      body: {
        name: input.name,
        limit: input.limit,
        expires_at: input.expiresAtIso,
      },
    })
    if (!res.ok) throw new Error(`Key create HTTP ${res.status}`)
    const parsed = res.json as {
      key?: string
      data?: { hash?: string; limit?: number; expires_at?: string }
    } | null
    if (!parsed?.key || !parsed?.data?.hash) {
      throw new Error('Key create missing key or hash')
    }
    return {
      key: parsed.key,
      hash: parsed.data.hash,
      limit: typeof parsed.data.limit === 'number' ? parsed.data.limit : input.limit,
      expiresAt: parsed.data.expires_at ?? input.expiresAtIso,
    }
  },
  getKeyByHash: async (provisioningKey, keyHash) => {
    const res = await orFetch(provisioningKey, `/keys/${encodeURIComponent(keyHash)}`, {
      method: 'GET',
    })
    if (res.status === 404) return null
    if (!res.ok) throw new Error(`Key get HTTP ${res.status}`)
    const d = (res.json as { data?: Record<string, unknown> } | null)?.data
    if (!d) return null
    return {
      hash: String(d.hash ?? keyHash),
      limit: typeof d.limit === 'number' ? d.limit : null,
      limitRemaining: typeof d.limit_remaining === 'number' ? d.limit_remaining : null,
      usage: typeof d.usage === 'number' ? d.usage : 0,
      disabled: d.disabled === true,
      expiresAt: typeof d.expires_at === 'string' ? d.expires_at : null,
    }
  },
  disableChildKey: async (provisioningKey, keyHash) => {
    await orFetch(provisioningKey, `/keys/${encodeURIComponent(keyHash)}`, {
      method: 'PATCH',
      body: { disabled: true },
    })
  },
  deleteChildKey: async (provisioningKey, keyHash) => {
    await orFetch(provisioningKey, `/keys/${encodeURIComponent(keyHash)}`, { method: 'DELETE' })
  },
  logInfo: (entry) => console.info('[devuse-vision-token]', JSON.stringify(entry)),
  logWarn: (entry) => console.warn('[devuse-vision-token]', JSON.stringify(entry)),
  env: process.env,
  now: () => Date.now(),
  spendLedger: sharedDevuseSpendLedger,
}

export function getAllowedVisionModels(env: Record<string, string | undefined>): string[] {
  const primary = (env.DEVUSE_TERRA_MODEL || DEVUSE_TERRA_MODEL).trim()
  const fb1 = (env.DEVUSE_VISION_FALLBACK_1 || DEVUSE_VISION_FALLBACK_1).trim()
  const fb2 = (env.DEVUSE_VISION_FALLBACK_2 || DEVUSE_VISION_FALLBACK_2).trim()
  const out: string[] = []
  for (const m of [primary, fb1, fb2, ...DEVUSE_ALLOWED_VISION_MODELS]) {
    if (m && !out.includes(m)) out.push(m)
  }
  return out
}

async function resolveVisionGuardrailId(
  provisioningKey: string,
  allowedModels: string[],
  deps: VisionTokenDeps,
): Promise<string> {
  const envId = deps.env.OPENROUTER_VISION_GUARDRAIL_ID?.trim()
  if (envId) return envId

  const modelsKey = [...allowedModels].sort().join(',')
  if (cachedGuardrailId && cachedGuardrailModelsKey === modelsKey) {
    return cachedGuardrailId
  }

  const existing = await deps.listGuardrails(provisioningKey)
  const matched = existing.find(
    (g) => g.name === DEFAULT_GUARDRAIL_NAME && sameModelList(g.allowedModels, allowedModels),
  )
  if (matched) {
    cachedGuardrailId = matched.id
    cachedGuardrailModelsKey = modelsKey
    return matched.id
  }

  const created = await deps.createGuardrail(provisioningKey, {
    name: DEFAULT_GUARDRAIL_NAME,
    allowedModels,
  })
  cachedGuardrailId = created.id
  cachedGuardrailModelsKey = modelsKey
  return created.id
}

/**
 * Reconcile real USD usage from OpenRouter for all expired leases and release
 * their unused reservations against the daily cap.
 */
export async function reconcileExpiredVisionLeases(
  deps: VisionTokenDeps = defaultVisionTokenDeps,
): Promise<void> {
  const provisioningKey = deps.env.OPENROUTER_PROVISIONING_KEY?.trim()
  if (!provisioningKey) return
  const nowMs = deps.now()

  // 1. Settle previously revoked leases once OpenRouter's async billing window has elapsed
  for (const [keyHash, pending] of pendingSettlementLeases.entries()) {
    if (pending.settleAfterMs > nowMs) continue
    try {
      const info = await deps.getKeyByHash(provisioningKey, keyHash)
      const realUsage = info?.usage ?? 0
      deps.spendLedger.reconcileLease(keyHash, realUsage, true, nowMs)
      await deps.deleteChildKey(provisioningKey, keyHash).catch(() => undefined)
      pendingSettlementLeases.delete(keyHash)
      deps.logInfo({
        event: 'vision_lease_revoked_settled',
        userHash: hashUserId(pending.userId),
        keyHashPrefix: keyHash.slice(0, 10),
        realUsageUsd: Number(realUsage.toFixed(6)),
      })
    } catch {
      // Keep reservation until OpenRouter is reachable and usage is reconciled
    }
  }

  // 2. Reconcile expired active leases (only release reservation after settlement buffer)
  for (const [uid, lease] of activeLeasesByUser.entries()) {
    if (lease.expiresAtMs > nowMs) continue
    try {
      const info = await deps.getKeyByHash(provisioningKey, lease.keyHash)
      const realUsage = info?.usage ?? 0
      const settledReady = nowMs >= lease.expiresAtMs + DEFAULT_SETTLEMENT_WAIT_MS
      deps.spendLedger.reconcileLease(lease.keyHash, realUsage, settledReady, nowMs)
      if (settledReady) {
        await deps.deleteChildKey(provisioningKey, lease.keyHash).catch(() => undefined)
        activeLeasesByUser.delete(uid)
        deps.logInfo({
          event: 'vision_lease_expired_reconciled',
          userHash: hashUserId(uid),
          keyHashPrefix: lease.keyHash.slice(0, 10),
          realUsageUsd: Number(realUsage.toFixed(6)),
        })
      }
    } catch {
      // Keep reservation until next reconciliation if OpenRouter is temporarily unreachable
    }
  }
}

export async function handleVisionTokenRequest(
  params: { userId: string | null },
  deps: VisionTokenDeps = defaultVisionTokenDeps,
  limiter: SlidingWindowLimiter = visionTokenRateLimiter,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const nowMs = deps.now()
  if (!params.userId) {
    return { status: 401, body: { ok: false, error: 'unauthenticated' } }
  }
  if (deps.env.DEVUSE_ENABLED === 'false') {
    return { status: 503, body: { ok: false, error: 'disabled' } }
  }
  if (!limiter.check(`vision_token:${params.userId}`).allowed) {
    return { status: 429, body: { ok: false, error: 'rate_limited' } }
  }

  const provisioningKey = deps.env.OPENROUTER_PROVISIONING_KEY?.trim()
  if (!provisioningKey) {
    deps.logWarn({ event: 'vision_provisioning_key_missing' })
    return {
      status: 503,
      body: {
        ok: false,
        error: 'provisioning_unavailable',
        message: 'OPENROUTER_PROVISIONING_KEY is not configured on the server.',
      },
    }
  }

  await reconcileExpiredVisionLeases(deps)

  const dailyCapUsd = Number(deps.env.DEVUSE_DAILY_SPEND_CAP ?? '5')
  const allowedModels = getAllowedVisionModels(deps.env)
  const primaryModel = allowedModels[0] ?? DEVUSE_TERRA_MODEL
  const fallbackModels = allowedModels.slice(1)

  // 1. Reuse an existing active lease for this user if valid & has headroom
  const existing = activeLeasesByUser.get(params.userId)
  if (existing) {
    try {
      const info = await deps.getKeyByHash(provisioningKey, existing.keyHash)
      const realUsage = info?.usage ?? 0
      const remainingMs = existing.expiresAtMs - nowMs
      const remainingUsd = info
        ? (info.limitRemaining ?? Math.max(0, existing.limitUsd - realUsage))
        : 0

      if (info && !info.disabled && remainingMs > MIN_REUSE_REMAINING_MS && remainingUsd >= MIN_USEFUL_LIMIT_USD) {
        // Reconcile real usage so far while keeping the lease reservation active
        deps.spendLedger.reconcileLease(existing.keyHash, realUsage, false, nowMs)
        deps.logInfo({
          event: 'vision_lease_reused',
          userHash: hashUserId(params.userId),
          keyHashPrefix: existing.keyHash.slice(0, 10),
          realUsageUsd: Number(realUsage.toFixed(6)),
          remainingUsd: Number(remainingUsd.toFixed(6)),
        })
        return {
          status: 200,
          body: {
            ok: true,
            key: existing.key,
            keyHash: existing.keyHash,
            expiresAt: existing.expiresAtIso,
            limitUsd: existing.limitUsd,
            remainingUsd: Number(remainingUsd.toFixed(6)),
            primaryModel,
            fallbackModels,
            allowedModels: existing.allowedModels,
            reused: true,
          },
        }
      }

      // Existing lease is exhausted, disabled, or near expiry -> settle real usage & revoke
      deps.spendLedger.reconcileLease(existing.keyHash, realUsage, true, nowMs)
      await deps.deleteChildKey(provisioningKey, existing.keyHash).catch(() => undefined)
      activeLeasesByUser.delete(params.userId)
    } catch {
      deps.logWarn({
        event: 'vision_lease_reconcile_failed',
        userHash: hashUserId(params.userId),
        keyHashPrefix: existing.keyHash.slice(0, 10),
      })
      return { status: 503, body: { ok: false, error: 'provider_error' } }
    }
  }

  // 2. Compute new lease limit bounded by remaining daily cap
  const configuredLeaseLimit = Number(deps.env.DEVUSE_VISION_LEASE_LIMIT_USD ?? String(DEFAULT_LEASE_LIMIT_USD))
  const baseLimit = Number.isFinite(configuredLeaseLimit) && configuredLeaseLimit > 0
    ? configuredLeaseLimit
    : DEFAULT_LEASE_LIMIT_USD
  const remainingDaily = deps.spendLedger.getRemainingBudgetUsd(dailyCapUsd, nowMs)
  const leaseLimitUsd = Number(Math.min(baseLimit, remainingDaily).toFixed(4))

  if (leaseLimitUsd < MIN_USEFUL_LIMIT_USD) {
    return { status: 429, body: { ok: false, error: 'spend_cap_reached' } }
  }

  // 3. Resolve/create per-key Guardrail BEFORE minting any key (fail-closed)
  let guardrailId: string
  try {
    guardrailId = await resolveVisionGuardrailId(provisioningKey, allowedModels, deps)
  } catch (err) {
    deps.logWarn({
      event: 'vision_guardrail_resolve_failed',
      error: err instanceof Error ? err.message : 'unknown',
    })
    return { status: 503, body: { ok: false, error: 'guardrail_unavailable' } }
  }

  // 4. Reserve budget before calling OpenRouter
  const pendingReservationId = `pending_${params.userId}_${nowMs}`
  if (!deps.spendLedger.reserveLease(pendingReservationId, leaseLimitUsd, dailyCapUsd, nowMs)) {
    return { status: 429, body: { ok: false, error: 'spend_cap_reached' } }
  }

  const configuredTtlSec = Number(deps.env.DEVUSE_VISION_LEASE_TTL_SEC ?? String(DEFAULT_LEASE_TTL_MS / 1000))
  const ttlMs = Number.isFinite(configuredTtlSec) && configuredTtlSec >= 30
    ? Math.min(3600, configuredTtlSec) * 1000
    : DEFAULT_LEASE_TTL_MS
  const expiresAtMs = nowMs + ttlMs
  const expiresAtIso = toIsoUtcSeconds(expiresAtMs)

  // 5. Mint child key
  let created: OpenRouterCreatedKey
  try {
    created = await deps.createChildKey(provisioningKey, {
      name: `devuse-vision-${hashUserId(params.userId)}-${Math.floor(nowMs / 1000)}`,
      limit: leaseLimitUsd,
      expiresAtIso,
    })
  } catch (err) {
    deps.spendLedger.releaseReservationWithoutSpend(pendingReservationId, nowMs)
    deps.logWarn({
      event: 'vision_key_create_failed',
      error: err instanceof Error ? err.message : 'unknown',
    })
    return { status: 503, body: { ok: false, error: 'provider_error' } }
  }

  // 6. Attach Guardrail to ONLY this child key — FAIL-CLOSED if attachment fails!
  try {
    await deps.assignGuardrailToKey(provisioningKey, guardrailId, created.hash)
  } catch (err) {
    // Immediately revoke the unguarded child key and release reservation — issue NO key!
    await deps.deleteChildKey(provisioningKey, created.hash).catch(() => undefined)
    deps.spendLedger.releaseReservationWithoutSpend(pendingReservationId, nowMs)
    deps.logWarn({
      event: 'vision_guardrail_attach_failed_key_revoked',
      keyHashPrefix: created.hash.slice(0, 10),
      error: err instanceof Error ? err.message : 'unknown',
    })
    return { status: 503, body: { ok: false, error: 'guardrail_attach_failed' } }
  }

  // Move reservation from pending ID to the real keyHash
  deps.spendLedger.releaseReservationWithoutSpend(pendingReservationId, nowMs)
  deps.spendLedger.reserveLease(created.hash, leaseLimitUsd, dailyCapUsd, nowMs)

  const lease: ActiveVisionLease = {
    userId: params.userId,
    key: created.key,
    keyHash: created.hash,
    limitUsd: leaseLimitUsd,
    expiresAtIso: created.expiresAt,
    expiresAtMs,
    guardrailId,
    allowedModels,
  }
  activeLeasesByUser.set(params.userId, lease)

  deps.logInfo({
    event: 'vision_lease_issued',
    userHash: hashUserId(params.userId),
    keyHashPrefix: created.hash.slice(0, 10),
    limitUsd: leaseLimitUsd,
    expiresAt: lease.expiresAtIso,
    guardrailId,
    allowedModels,
  })

  return {
    status: 200,
    body: {
      ok: true,
      key: lease.key,
      keyHash: lease.keyHash,
      expiresAt: lease.expiresAtIso,
      limitUsd: lease.limitUsd,
      remainingUsd: lease.limitUsd,
      primaryModel,
      fallbackModels,
      allowedModels: lease.allowedModels,
      reused: false,
    },
  }
}

export async function handleVisionTokenRevoke(
  params: { userId: string | null },
  deps: VisionTokenDeps = defaultVisionTokenDeps,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const nowMs = deps.now()
  if (!params.userId) {
    return { status: 401, body: { ok: false, error: 'unauthenticated' } }
  }
  const lease = activeLeasesByUser.get(params.userId)
  if (!lease) {
    return { status: 200, body: { ok: true, revoked: false } }
  }
  const provisioningKey = deps.env.OPENROUTER_PROVISIONING_KEY?.trim()
  let currentUsageUsd = 0
  if (provisioningKey) {
    // Disable immediately so zero further calls are possible, while keeping the key
    // queryable until OpenRouter settles async usage (~6-12s).
    await deps.disableChildKey(provisioningKey, lease.keyHash).catch(() => undefined)
    try {
      const info = await deps.getKeyByHash(provisioningKey, lease.keyHash)
      currentUsageUsd = info?.usage ?? 0
    } catch {
      // best effort
    }
  }

  // Keep reservation in spendLedger until usage has settled!
  deps.spendLedger.reconcileLease(lease.keyHash, currentUsageUsd, false, nowMs)
  activeLeasesByUser.delete(params.userId)
  const settleWaitMs = Math.max(
    1000,
    Number(deps.env.DEVUSE_VISION_SETTLEMENT_WAIT_MS ?? String(DEFAULT_SETTLEMENT_WAIT_MS)) || DEFAULT_SETTLEMENT_WAIT_MS,
  )
  pendingSettlementLeases.set(lease.keyHash, {
    userId: params.userId,
    keyHash: lease.keyHash,
    limitUsd: lease.limitUsd,
    revokedAtMs: nowMs,
    settleAfterMs: nowMs + settleWaitMs,
  })

  deps.logInfo({
    event: 'vision_lease_revoked_pending_settlement',
    userHash: hashUserId(params.userId),
    keyHashPrefix: lease.keyHash.slice(0, 10),
    realUsageUsd: Number(currentUsageUsd.toFixed(6)),
    reservedLimitUsd: lease.limitUsd,
  })
  return {
    status: 200,
    body: {
      ok: true,
      revoked: true,
      pendingSettlement: true,
      realUsageUsd: Number(currentUsageUsd.toFixed(6)),
    },
  }
}
