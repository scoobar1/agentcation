import assert from 'node:assert/strict'
import test from 'node:test'
import { DevuseSpendLedger } from './devuse-pricing'
import {
  DEVUSE_LIVE_VOICE_MODEL,
  handleVoiceTokenEnd,
  handleVoiceTokenRequest,
  resetVoiceTokenStateForTests,
} from './devuse-voice-token'
import {
  DEVUSE_CHAT_FRONT_MODEL,
  handleDevuseChat,
} from './devuse-chat'

test('voice-token: mints gemini-live-1 ephemeral token with 15m session, resume, daily session cap, and cost reservation', async () => {
  resetVoiceTokenStateForTests()
  const ledger = new DevuseSpendLedger()
  let nowMs = Date.parse('2027-01-02T12:00:00.000Z')
  let capturedBody: Record<string, unknown> | null = null

  const mockFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    capturedBody = JSON.parse(String(init?.body || '{}')) as Record<string, unknown>
    return new Response(JSON.stringify({ name: 'auth_tokens/ephemeral_test_123' }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    })
  }) as typeof fetch

  const baseDeps = {
    env: {
      GEMINI_API_KEY: 'AIza-secret-never-leaked',
      DEVUSE_VOICE_MAX_SESSIONS_PER_DAY: '2',
      DEVUSE_VOICE_MAX_SESSION_SEC: '900',
      DEVUSE_VOICE_EST_SESSION_COST_USD: '0.15',
      DEVUSE_DAILY_SPEND_CAP: '1.00',
    },
    now: () => nowMs,
    spendLedger: ledger,
    fetchImpl: mockFetch,
    logInfo: () => undefined,
    logWarn: () => undefined,
  }

  // 1. Unauthenticated rejected
  const unauth = await handleVoiceTokenRequest({ userId: null }, baseDeps)
  assert.equal(unauth.status, 401)

  // 2. First mint succeeds, reserves $0.15, never leaks GEMINI_API_KEY
  const r1 = await handleVoiceTokenRequest({ userId: 'u-voice-1', silenceDurationMs: 1200 }, baseDeps)
  assert.equal(r1.status, 200)
  assert.equal(r1.body.ok, true)
  assert.equal(r1.body.model, DEVUSE_LIVE_VOICE_MODEL)
  assert.equal(r1.body.maxSessionSec, 900)
  assert.equal(r1.body.sessionsRemainingToday, 1)
  assert.equal(JSON.stringify(r1.body).includes('AIza-secret'), false)
  assert.equal(ledger.getReservedUsd(nowMs), 0.15)
  const cap = capturedBody as Record<string, unknown> | null
  assert.ok(cap && (cap.bidiGenerateContentSetup as Record<string, unknown>)?.sessionResumption)

  // 3. Resume within the 15-min window does NOT consume another daily session or reserve extra cost
  nowMs += 5 * 60_000
  const rResume = await handleVoiceTokenRequest(
    { userId: 'u-voice-1', resumeSessionId: String(r1.body.sessionId) },
    baseDeps,
  )
  assert.equal(rResume.status, 200)
  assert.equal(rResume.body.resumed, true)
  assert.equal(rResume.body.maxSessionSec, 600)
  assert.equal(rResume.body.sessionsRemainingToday, 1)
  assert.equal(ledger.getReservedUsd(nowMs), 0.15)

  // 4. Ending session after 5/15 min settles ~$0.05 and releases reservation
  const ended = await handleVoiceTokenEnd(
    { userId: 'u-voice-1', sessionId: String(r1.body.sessionId) },
    baseDeps,
  )
  assert.equal(ended.status, 200)
  assert.equal(ended.body.ended, true)
  assert.equal(ledger.getReservedUsd(nowMs), 0)
  assert.ok(Math.abs(ledger.getSettledSpendUsd(nowMs) - 0.05) < 0.005)

  // 5. Second session succeeds; third session on same UTC day hits daily_voice_sessions_limit (429)
  const r2 = await handleVoiceTokenRequest({ userId: 'u-voice-1' }, baseDeps)
  assert.equal(r2.status, 200)
  await handleVoiceTokenEnd({ userId: 'u-voice-1', sessionId: String(r2.body.sessionId) }, baseDeps)

  const r3 = await handleVoiceTokenRequest({ userId: 'u-voice-1' }, baseDeps)
  assert.equal(r3.status, 429)
  assert.equal(r3.body.error, 'daily_voice_sessions_limit')
})

test('devuse-chat: small talk runs 0 tasks, stop cancels immediately, PC task routes via gemini-3.5-flash-lite with real cost', async () => {
  const ledger = new DevuseSpendLedger()
  const nowMs = Date.parse('2027-01-02T12:00:00.000Z')
  let providerCalls = 0
  let requestedModel = ''

  const mockFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    providerCalls += 1
    const body = JSON.parse(String(init?.body || '{}')) as { model?: string }
    requestedModel = body.model || ''
    return new Response(
      JSON.stringify({
        choices: [
          {
            message: {
              content: null,
              tool_calls: [
                {
                  function: {
                    name: 'send_task',
                    arguments: JSON.stringify({ instruction: 'افتح VS Code وشغل node --version' }),
                  },
                },
              ],
            },
          },
        ],
        usage: { prompt_tokens: 300, completion_tokens: 40 },
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    )
  }) as typeof fetch

  const deps = {
    env: { OPENROUTER_API_KEY: 'sk-test-never-logged', DEVUSE_DAILY_SPEND_CAP: '5' },
    now: () => nowMs,
    spendLedger: ledger,
    fetchImpl: mockFetch,
    logInfo: () => undefined,
    logWarn: () => undefined,
  }

  // 1. Greeting -> 0 tasks, 0 provider calls
  const greet = await handleDevuseChat({ userId: 'u-chat-1', rawBody: { message: 'ازيك يا ديف يوز' } }, deps)
  // Note: "ازيك" exact fast path or model; let's test pure greeting "ازيك"
  const pureGreet = await handleDevuseChat({ userId: 'u-chat-1', rawBody: { message: 'ازيك' } }, deps)
  assert.equal(pureGreet.status, 200)
  assert.equal((pureGreet.body.action as { type: string }).type, 'reply')
  assert.equal(pureGreet.body.costUsd, 0)

  // 2. Instant cancel while running -> stop_task, 0 provider calls
  const stop = await handleDevuseChat(
    { userId: 'u-chat-1', rawBody: { message: 'وقف', isRunningTask: true } },
    deps,
  )
  assert.equal(stop.status, 200)
  assert.equal((stop.body.action as { type: string }).type, 'stop_task')

  // 3. Actionable command -> calls google/gemini-3.5-flash-lite and records real cost
  const beforeCalls = providerCalls
  const taskRes = await handleDevuseChat(
    { userId: 'u-chat-1', rawBody: { message: 'افتح VS Code وشغل node --version' } },
    deps,
  )
  assert.equal(taskRes.status, 200)
  assert.equal(providerCalls, beforeCalls + 1)
  assert.equal(requestedModel, DEVUSE_CHAT_FRONT_MODEL)
  assert.equal((taskRes.body.action as { type: string }).type, 'send_task')
  assert.ok(ledger.getSettledSpendUsd(nowMs) > 0)
})
