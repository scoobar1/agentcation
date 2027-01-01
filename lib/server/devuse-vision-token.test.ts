import assert from 'node:assert/strict'
import test from 'node:test'
import {
  DEVUSE_TERRA_MODEL,
  DevuseSpendLedger,
  calculateModelCostUsd,
} from './devuse-pricing'
import {
  handleBrainPlan,
  resetBrainStateForTest,
  selectBrainModels,
} from './devuse-brain'
import {
  getPendingSettlementCountForTest,
  handleVisionTokenRequest,
  handleVisionTokenRevoke,
  reconcileExpiredVisionLeases,
  resetVisionTokenStateForTest,
  type VisionTokenDeps,
} from './devuse-vision-token'
import { SlidingWindowLimiter } from './rate-limit'

test('Part A: Terra model is pinned to openai/gpt-6.1-terra (never latest alias) with real pricing', () => {
  assert.equal(DEVUSE_TERRA_MODEL, 'openai/gpt-6.1-terra')
  assert.equal(DEVUSE_TERRA_MODEL.includes('latest'), false)

  const complex = selectBrainModels({
    taskType: 'plan',
    text: 'افتح فيجوال ستوديو كود بعدها شغل الترمينال وبعدها اعمل build وبعدها افتح كروم ووريني النتيجة',
    env: {},
  })
  assert.equal(complex.tier, 'smart')
  assert.equal(complex.models[0], 'openai/gpt-6.1-terra')
  assert.equal(complex.models[1], 'google/gemini-3.5-flash-lite')
  assert.equal(complex.models[2], 'openai/gpt-4.1-mini')

  // Real per-model pricing verification
  assert.equal(Number(calculateModelCostUsd('openai/gpt-6.1-terra', 1_000_000, 1_000_000).toFixed(2)), 6.0)
  assert.equal(Number(calculateModelCostUsd('google/gemini-2.5-flash', 1_000_000, 1_000_000).toFixed(2)), 2.8)
  assert.equal(Number(calculateModelCostUsd('google/gemini-2.5-flash-lite', 1_000_000, 1_000_000).toFixed(2)), 0.5)
  assert.equal(Number(calculateModelCostUsd('openai/gpt-4.1-mini', 1_000_000, 1_000_000).toFixed(2)), 2.0)
})

test('Part A: DEVUSE_ALLOW_LEGACY_SERVER_VISION=false rejects server screenshots with HTTP 400', async () => {
  resetBrainStateForTest()
  let calledProvider = false
  const res = await handleBrainPlan(
    {
      userId: 'user_1',
      rawBody: {
        taskType: 'describe',
        text: 'what is on screen?',
        imageDataUrl: 'data:image/jpeg;base64,' + 'A'.repeat(64),
        clientVersion: '0.3.5',
      },
    },
    {
      callProvider: async () => {
        calledProvider = true
        return { rawText: 'hi', promptTokens: 10, completionTokens: 10 }
      },
      logMetadata: () => undefined,
      logWarning: () => undefined,
      env: {
        DEVUSE_ALLOW_LEGACY_SERVER_VISION: 'false',
        OPENROUTER_API_KEY: 'sk-test-unused',
      },
      now: () => 1_700_000_000_000,
    },
    new SlidingWindowLimiter(20, 60_000),
  )
  assert.equal(res.status, 400)
  assert.equal(res.body.error, 'images_not_allowed_on_server')
  assert.equal(calledProvider, false)
})

test('Part A: vision-token reserves limit against daily cap, reuses active lease, and reconciles real usage from OpenRouter', async () => {
  resetVisionTokenStateForTest()
  const ledger = new DevuseSpendLedger()
  let nowMs = 1_700_000_000_000
  let createdCount = 0
  let assignedKeys: string[] = []
  let deletedKeys: string[] = []
  let mockRemoteUsage = 0

  const deps: VisionTokenDeps = {
    listGuardrails: async () => [],
    createGuardrail: async () => ({ id: 'gr_vision_1' }),
    assignGuardrailToKey: async (_pk, _gid, keyHash) => {
      assignedKeys.push(keyHash)
    },
    createChildKey: async (_pk, input) => {
      createdCount += 1
      return {
        key: `sk-or-child-${createdCount}`,
        hash: `hash_child_${createdCount}`,
        limit: input.limit,
        expiresAt: input.expiresAtIso,
      }
    },
    getKeyByHash: async (_pk, keyHash) => ({
      hash: keyHash,
      limit: 0.25,
      limitRemaining: Math.max(0, 0.25 - mockRemoteUsage),
      usage: mockRemoteUsage,
      disabled: false,
      expiresAt: new Date(nowMs + 600_000).toISOString(),
    }),
    disableChildKey: async () => undefined,
    deleteChildKey: async (_pk, keyHash) => {
      deletedKeys.push(keyHash)
    },
    logInfo: () => undefined,
    logWarn: () => undefined,
    env: {
      OPENROUTER_PROVISIONING_KEY: 'sk-prov-secret',
      DEVUSE_DAILY_SPEND_CAP: '0.50',
      DEVUSE_VISION_LEASE_LIMIT_USD: '0.25',
    },
    now: () => nowMs,
    spendLedger: ledger,
  }

  // First request mints a child key, attaches guardrail, and reserves $0.25
  const r1 = await handleVisionTokenRequest({ userId: 'u1' }, deps, new SlidingWindowLimiter(20, 60_000))
  assert.equal(r1.status, 200)
  assert.equal(r1.body.reused, false)
  assert.equal(r1.body.primaryModel, 'openai/gpt-6.1-terra')
  assert.deepEqual(assignedKeys, ['hash_child_1'])
  assert.equal(Number(ledger.getTotalCommittedUsd(nowMs).toFixed(2)), 0.25)

  // Simulate $0.04 real usage on OpenRouter -> second request REUSES the same lease & reconciles $0.04
  mockRemoteUsage = 0.04
  nowMs += 30_000
  const r2 = await handleVisionTokenRequest({ userId: 'u1' }, deps, new SlidingWindowLimiter(20, 60_000))
  assert.equal(r2.status, 200)
  assert.equal(r2.body.reused, true)
  assert.equal(createdCount, 1)
  assert.equal(Number(ledger.getSettledSpendUsd(nowMs).toFixed(2)), 0.04)
  // Total committed stays $0.25 ($0.04 settled + $0.21 remaining reservation)
  assert.equal(Number(ledger.getTotalCommittedUsd(nowMs).toFixed(2)), 0.25)

  // Revoking disables immediately & keeps reservation until settlement window elapses
  mockRemoteUsage = 0.07
  const rev = await handleVisionTokenRevoke({ userId: 'u1' }, deps)
  assert.equal(rev.status, 200)
  assert.equal(rev.body.pendingSettlement, true)
  assert.equal(getPendingSettlementCountForTest(), 1)
  assert.equal(Number(ledger.getTotalCommittedUsd(nowMs).toFixed(2)), 0.25)

  // After settlement window (+13s), reconcile releases unused $0.18 and deletes key
  nowMs += 13_000
  await reconcileExpiredVisionLeases(deps)
  assert.equal(getPendingSettlementCountForTest(), 0)
  assert.deepEqual(deletedKeys, ['hash_child_1'])
  assert.equal(Number(ledger.getSettledSpendUsd(nowMs).toFixed(2)), 0.07)
  assert.equal(Number(ledger.getTotalCommittedUsd(nowMs).toFixed(2)), 0.07)
})

test('Part A: call + revoke immediately still counts reservation against daily cap until usage settles', async () => {
  resetVisionTokenStateForTest()
  const ledger = new DevuseSpendLedger()
  let nowMs = 1_700_000_000_000
  let remoteSettledUsage = 0
  let created = 0
  const disabledKeys: string[] = []
  const deletedKeys: string[] = []

  const deps: VisionTokenDeps = {
    listGuardrails: async () => [{ id: 'gr_1', name: 'devuse-vision-child-keys-v1', allowedModels: ['openai/gpt-6.1-terra', 'google/gemini-3.5-flash-lite', 'openai/gpt-4.1-mini'] }],
    createGuardrail: async () => ({ id: 'gr_1' }),
    assignGuardrailToKey: async () => undefined,
    createChildKey: async (_pk, input) => {
      created += 1
      return {
        key: `sk-or-child-${created}`,
        hash: `hash_imm_${created}`,
        limit: input.limit,
        expiresAt: input.expiresAtIso,
      }
    },
    getKeyByHash: async (_pk, keyHash) => ({
      hash: keyHash,
      limit: 0.25,
      limitRemaining: Math.max(0, 0.25 - remoteSettledUsage),
      usage: remoteSettledUsage,
      disabled: true,
      expiresAt: new Date(nowMs + 600_000).toISOString(),
    }),
    disableChildKey: async (_pk, keyHash) => {
      disabledKeys.push(keyHash)
    },
    deleteChildKey: async (_pk, keyHash) => {
      deletedKeys.push(keyHash)
    },
    logInfo: () => undefined,
    logWarn: () => undefined,
    env: {
      OPENROUTER_PROVISIONING_KEY: 'sk-prov-secret',
      DEVUSE_DAILY_SPEND_CAP: '0.25',
      DEVUSE_VISION_LEASE_LIMIT_USD: '0.25',
    },
    now: () => nowMs,
    spendLedger: ledger,
  }

  // 1. Mint lease for full $0.25 daily cap
  const r1 = await handleVisionTokenRequest({ userId: 'u_cap' }, deps, new SlidingWindowLimiter(20, 60_000))
  assert.equal(r1.status, 200)

  // 2. Call OpenRouter and revoke IMMEDIATELY (OpenRouter still reports usage=0)
  const rev = await handleVisionTokenRevoke({ userId: 'u_cap' }, deps)
  assert.equal(rev.status, 200)
  assert.deepEqual(disabledKeys, ['hash_imm_1'])
  assert.deepEqual(deletedKeys, []) // Not deleted yet; waiting for settlement!

  // 3. Daily cap MUST STILL count the $0.25 reservation immediately after revoke!
  assert.equal(Number(ledger.getTotalCommittedUsd(nowMs).toFixed(2)), 0.25)
  const blocked = await handleVisionTokenRequest({ userId: 'u_cap' }, deps, new SlidingWindowLimiter(20, 60_000))
  assert.equal(blocked.status, 429)
  assert.equal(blocked.body.error, 'spend_cap_reached')

  // 4. After 13s, OpenRouter settles real usage ($0.0023) -> new lease is allowed for remaining $0.2477
  remoteSettledUsage = 0.0023
  nowMs += 13_000
  const allowed = await handleVisionTokenRequest({ userId: 'u_cap' }, deps, new SlidingWindowLimiter(20, 60_000))
  assert.equal(allowed.status, 200)
  assert.deepEqual(deletedKeys, ['hash_imm_1'])
  assert.equal(Number(ledger.getSettledSpendUsd(nowMs).toFixed(4)), 0.0023)
  assert.equal(allowed.body.limitUsd, 0.2477)
})

test('Part A: fail-closed guardrail — if guardrail attachment fails, child key is revoked and NO key is issued', async () => {
  resetVisionTokenStateForTest()
  const ledger = new DevuseSpendLedger()
  const deletedKeys: string[] = []

  const deps: VisionTokenDeps = {
    listGuardrails: async () => [{ id: 'gr_1', name: 'devuse-vision-child-keys-v1', allowedModels: ['openai/gpt-6.1-terra', 'google/gemini-3.5-flash-lite', 'openai/gpt-4.1-mini'] }],
    createGuardrail: async () => ({ id: 'gr_1' }),
    assignGuardrailToKey: async () => {
      throw new Error('Guardrail assign HTTP 500')
    },
    createChildKey: async (_pk, input) => ({
      key: 'sk-or-unguarded-should-never-leak',
      hash: 'hash_unguarded_99',
      limit: input.limit,
      expiresAt: input.expiresAtIso,
    }),
    getKeyByHash: async () => null,
    disableChildKey: async () => undefined,
    deleteChildKey: async (_pk, keyHash) => {
      deletedKeys.push(keyHash)
    },
    logInfo: () => undefined,
    logWarn: () => undefined,
    env: {
      OPENROUTER_PROVISIONING_KEY: 'sk-prov-secret',
      DEVUSE_DAILY_SPEND_CAP: '5.0',
    },
    now: () => 1_700_000_000_000,
    spendLedger: ledger,
  }

  const res = await handleVisionTokenRequest({ userId: 'u_fail' }, deps, new SlidingWindowLimiter(20, 60_000))
  assert.equal(res.status, 503)
  assert.equal(res.body.error, 'guardrail_attach_failed')
  assert.equal(res.body.key, undefined)
  assert.deepEqual(deletedKeys, ['hash_unguarded_99'])
  assert.equal(ledger.getTotalCommittedUsd(1_700_000_000_000), 0)
})
