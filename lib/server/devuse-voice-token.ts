/**
 * Devuse Live Voice Ephemeral Token Issuer (`gemini-live-1`).
 *
 * Security & cost invariants:
 * - `GEMINI_API_KEY` stays strictly server-side; clients only receive a short-lived
 *   ephemeral token (`v1beta/auth_tokens`) constrained to `models/gemini-live-1`.
 * - Token lifetime: `expireTime = +20 min` (covers full 15-min session + resume buffer),
 *   `newSessionExpireTime = +2 min` (tight window to open the WebSocket).
 * - Per-user daily session cap (`DEVUSE_VOICE_MAX_SESSIONS_PER_DAY`, default 10/day).
 * - Per-session max duration (`DEVUSE_VOICE_MAX_SESSION_SEC`, default 900s = 15 min).
 * - Estimated audio cost reserved upfront against `devuseSpendLedger` on mint and
 *   reconciled using server-observed elapsed time on session end (never trusts client 0).
 */
import crypto from 'node:crypto'
import { sharedDevuseSpendLedger, type DevuseSpendLedger } from './devuse-pricing'
import { SlidingWindowLimiter } from './rate-limit'

export const DEVUSE_LIVE_VOICE_MODEL = 'models/gemini-live-1' as const
export const DEFAULT_VOICE_MAX_SESSION_SEC = 900 // 15 minutes
export const DEFAULT_VOICE_MAX_SESSIONS_PER_DAY = 10
export const DEFAULT_VOICE_EST_SESSION_COST_USD = 0.15 // ~$0.01/min for 15 min
export const DEFAULT_VOICE_TOKEN_TTL_SEC = 20 * 60 // 20 min total token lifetime
export const DEFAULT_VOICE_NEW_SESSION_TTL_SEC = 2 * 60 // 2 min to start handshake

const GEMINI_AUTH_TOKENS_URL = 'https://generativelanguage.googleapis.com/v1beta/auth_tokens'
const GEMINI_LIVE_WS_BASE =
  'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContentConstrained'

const voiceTokenRateLimiter = new SlidingWindowLimiter(15, 60_000)

export interface ActiveVoiceSession {
  sessionId: string
  userId: string
  startedAtMs: number
  maxEndAtMs: number
  reservedCostUsd: number
  resumesUsed: number
}

const activeVoiceSessionsByUser = new Map<string, ActiveVoiceSession>()
const dailySessionCountByUser = new Map<string, { day: string; count: number }>()

function utcDayKey(nowMs: number): string {
  return new Date(nowMs).toISOString().slice(0, 10)
}

function hashUserId(userId: string): string {
  return crypto.createHash('sha256').update(userId).digest('hex').slice(0, 12)
}

export function buildLiveVoiceSystemInstruction(userName?: string | null): string {
  const nameHint = userName?.trim()
    ? `اسم المستخدم "${userName.trim().slice(0, 40)}" (تقدر تذكره بلطف أحياناً بدون تكرار مبالغ فيه).`
    : ''
  return [
    'أنت Devuse — مساعد ذكي ودود بتتكلم مصري طبيعي ومختصر، وبتساعد المستخدم في التحكم في الكمبيوتر.',
    nameHint,
    'القواعد الصارمة:',
    '1. أنت واجهة محادثة فقط — لا تنفذ أي أوامر بنفسك أبداً ولا تخترع أي نتائج.',
    '2. للتحيات والدردشة العادية ("ازيك"، "أهلاً"، "شكراً"، "عامل إيه"): رد بود واختصار بدون استدعاء أي أداة.',
    '3. لأي طلب تنفيذ على الكمبيوتر (فتح برنامج، تيرمينال، بحث، كتابة، إرسال، نشر): استدعِ الأداة send_task فوراً بنص الأمر الدقيق.',
    '4. لو المستخدم قال "استنى" أو "وقف" أو "كفاية" أو "stop": استدعِ الأداة stop_task فوراً.',
    '5. لو الكلام اتقطع أو الأمر ناقص (مثلاً "افتح..." وسكت): اسأل سؤال قصير جداً للتوضيح قبل ما تستدعي send_task.',
    '6. بعد تنفيذ أي مهمة، بلّغ المستخدم فقط بالنتيجة الموثقة اللي رجعتلك من Devuse بدون أي مبالغة أو تخمين.',
  ]
    .filter(Boolean)
    .join('\n')
}

export const LIVE_VOICE_TOOLS = [
  {
    functionDeclarations: [
      {
        name: 'send_task',
        description:
          'Hand off a concrete PC automation task to Devuse (saved skills / Terra engine). Never call for greetings or small talk.',
        parameters: {
          type: 'OBJECT',
          properties: {
            instruction: {
              type: 'STRING',
              description: 'Exact command to execute on the PC, preserving user literal text and app/command names.',
            },
            verbatimText: {
              type: 'STRING',
              description: 'Optional exact literal text dictated by the user to type, send, or publish.',
            },
          },
          required: ['instruction'],
        },
      },
      {
        name: 'stop_task',
        description: 'Immediately cancel the currently running Devuse task on the PC.',
        parameters: {
          type: 'OBJECT',
          properties: {
            reason: {
              type: 'STRING',
              description: 'Short reason for cancellation (e.g. user said stop).',
            },
          },
        },
      },
    ],
  },
] as const

export interface VoiceTokenDeps {
  env: Record<string, string | undefined>
  now: () => number
  spendLedger: DevuseSpendLedger
  fetchImpl: typeof fetch
  logInfo: (meta: Record<string, unknown>) => void
  logWarn: (meta: Record<string, unknown>) => void
}

const defaultDeps: VoiceTokenDeps = {
  env: process.env,
  now: () => Date.now(),
  spendLedger: sharedDevuseSpendLedger,
  fetchImpl: fetch,
  logInfo: (meta) => console.info('[devuse-voice-token]', JSON.stringify(meta)),
  logWarn: (meta) => console.warn('[devuse-voice-token]', JSON.stringify(meta)),
}

export function resetVoiceTokenStateForTests(): void {
  activeVoiceSessionsByUser.clear()
  dailySessionCountByUser.clear()
}

export interface VoiceTokenRequestParams {
  userId: string | null | undefined
  userName?: string | null
  silenceDurationMs?: number
  resumeSessionId?: string | null
}

export interface VoiceTokenResponse {
  status: number
  body: Record<string, unknown>
}

export async function handleVoiceTokenRequest(
  params: VoiceTokenRequestParams,
  depsOverride: Partial<VoiceTokenDeps> = {},
): Promise<VoiceTokenResponse> {
  const deps: VoiceTokenDeps = { ...defaultDeps, ...depsOverride }
  const nowMs = deps.now()

  if (!params.userId) {
    return { status: 401, body: { ok: false, error: 'unauthenticated' } }
  }
  if ((deps.env.DEVUSE_ENABLED ?? 'true').trim().toLowerCase() === 'false') {
    return { status: 503, body: { ok: false, error: 'disabled' } }
  }

  const rl = voiceTokenRateLimiter.check(params.userId)
  if (!rl.allowed) {
    return { status: 429, body: { ok: false, error: 'rate_limited', retryAfterSec: rl.retryAfterSeconds } }
  }

  const apiKey = (deps.env.GEMINI_API_KEY || deps.env.GOOGLE_AI_STUDIO_API_KEY || '').trim()
  if (!apiKey) {
    deps.logWarn({ event: 'voice_token_unconfigured' })
    return { status: 503, body: { ok: false, error: 'voice_unconfigured' } }
  }

  const maxSessionSec = Math.max(
    60,
    Math.min(1800, Number(deps.env.DEVUSE_VOICE_MAX_SESSION_SEC ?? String(DEFAULT_VOICE_MAX_SESSION_SEC)) || DEFAULT_VOICE_MAX_SESSION_SEC),
  )
  const maxSessionsPerDay = Math.max(
    1,
    Number(deps.env.DEVUSE_VOICE_MAX_SESSIONS_PER_DAY ?? String(DEFAULT_VOICE_MAX_SESSIONS_PER_DAY)) ||
      DEFAULT_VOICE_MAX_SESSIONS_PER_DAY,
  )
  const estSessionCostUsd = Math.max(
    0.01,
    Number(deps.env.DEVUSE_VOICE_EST_SESSION_COST_USD ?? String(DEFAULT_VOICE_EST_SESSION_COST_USD)) ||
      DEFAULT_VOICE_EST_SESSION_COST_USD,
  )
  const dailyCapUsd = Number(deps.env.DEVUSE_DAILY_SPEND_CAP ?? '5')
  const silenceMs = Math.max(500, Math.min(2500, Math.round(Number(params.silenceDurationMs) || 1000)))

  // Check if this is a valid reconnect/resume within an existing active 15-min session
  const existing = activeVoiceSessionsByUser.get(params.userId)
  const isResume = Boolean(
    existing &&
      params.resumeSessionId &&
      existing.sessionId === params.resumeSessionId &&
      nowMs < existing.maxEndAtMs - 10_000 &&
      existing.resumesUsed < 6,
  )

  let session: ActiveVoiceSession
  const today = utcDayKey(nowMs)
  const userDaily = dailySessionCountByUser.get(params.userId)
  const todayCount = userDaily && userDaily.day === today ? userDaily.count : 0

  if (isResume && existing) {
    existing.resumesUsed += 1
    session = existing
  } else {
    // Reconcile any stale prior session for this user first
    if (existing) {
      reconcileVoiceSession(existing, deps.spendLedger, nowMs)
      activeVoiceSessionsByUser.delete(params.userId)
    }

    if (todayCount >= maxSessionsPerDay) {
      return {
        status: 429,
        body: {
          ok: false,
          error: 'daily_voice_sessions_limit',
          maxSessionsPerDay,
          message: `وصلت للحد اليومي لجلسات الصوت (${maxSessionsPerDay} جلسات في اليوم).`,
        },
      }
    }

    const sessionId = `voice_${crypto.randomBytes(8).toString('hex')}`
    if (!deps.spendLedger.reserveLease(sessionId, estSessionCostUsd, dailyCapUsd, nowMs)) {
      return {
        status: 429,
        body: {
          ok: false,
          error: 'spend_cap_reached',
          message: 'تم الوصول للحد اليومي للإنفاق.',
        },
      }
    }
    session = {
      sessionId,
      userId: params.userId,
      startedAtMs: nowMs,
      maxEndAtMs: nowMs + maxSessionSec * 1000,
      reservedCostUsd: estSessionCostUsd,
      resumesUsed: 0,
    }
    activeVoiceSessionsByUser.set(params.userId, session)
    dailySessionCountByUser.set(params.userId, { day: today, count: todayCount + 1 })
  }

  const remainingSessionSec = Math.max(30, Math.floor((session.maxEndAtMs - nowMs) / 1000))
  const tokenExpireMs = nowMs + Math.max(remainingSessionSec + 180, DEFAULT_VOICE_TOKEN_TTL_SEC) * 1000
  const newSessionExpireMs = nowMs + DEFAULT_VOICE_NEW_SESSION_TTL_SEC * 1000

  const setupConfig = {
    model: DEVUSE_LIVE_VOICE_MODEL,
    generationConfig: {
      responseModalities: ['AUDIO'],
    },
    systemInstruction: {
      parts: [{ text: buildLiveVoiceSystemInstruction(params.userName) }],
    },
    tools: LIVE_VOICE_TOOLS,
    inputAudioTranscription: {},
    outputAudioTranscription: {},
    sessionResumption: {},
    realtimeInputConfig: {
      automaticActivityDetection: {
        disabled: false,
        silenceDurationMs: silenceMs,
      },
    },
  }

  try {
    const res = await deps.fetchImpl(GEMINI_AUTH_TOKENS_URL, {
      method: 'POST',
      headers: {
        'x-goog-api-key': apiKey,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        uses: 1,
        expireTime: new Date(tokenExpireMs).toISOString(),
        newSessionExpireTime: new Date(newSessionExpireMs).toISOString(),
        bidiGenerateContentSetup: setupConfig,
      }),
      signal: AbortSignal.timeout(12_000),
    })

    const json = (await res.json().catch(() => ({}))) as { name?: string; error?: { message?: string } }
    if (!res.ok || !json.name) {
      if (!isResume) {
        deps.spendLedger.releaseReservationWithoutSpend(session.sessionId, nowMs)
        activeVoiceSessionsByUser.delete(params.userId)
        dailySessionCountByUser.set(params.userId, { day: today, count: todayCount })
      }
      deps.logWarn({
        event: 'voice_token_mint_failed',
        status: res.status,
        userHash: hashUserId(params.userId),
      })
      return {
        status: res.status === 429 ? 429 : 502,
        body: { ok: false, error: res.status === 429 ? 'provider_rate_limited' : 'provider_error' },
      }
    }

    deps.logInfo({
      event: isResume ? 'voice_token_resumed' : 'voice_token_minted',
      userHash: hashUserId(params.userId),
      sessionId: session.sessionId,
      model: DEVUSE_LIVE_VOICE_MODEL,
      remainingSessionSec,
      silenceMs,
      sessionsToday: isResume ? todayCount : todayCount + 1,
      maxSessionsPerDay,
      reservedCostUsd: session.reservedCostUsd,
    })

    return {
      status: 200,
      body: {
        ok: true,
        token: json.name,
        wsUrl: `${GEMINI_LIVE_WS_BASE}?access_token=${encodeURIComponent(json.name)}`,
        model: DEVUSE_LIVE_VOICE_MODEL,
        sessionId: session.sessionId,
        maxSessionSec: remainingSessionSec,
        expiresAt: new Date(tokenExpireMs).toISOString(),
        silenceDurationMs: silenceMs,
        resumed: isResume,
        sessionsRemainingToday: Math.max(0, maxSessionsPerDay - (isResume ? todayCount : todayCount + 1)),
      },
    }
  } catch {
    if (!isResume) {
      deps.spendLedger.releaseReservationWithoutSpend(session.sessionId, nowMs)
      activeVoiceSessionsByUser.delete(params.userId)
      dailySessionCountByUser.set(params.userId, { day: today, count: todayCount })
    }
    deps.logWarn({ event: 'voice_token_network_error', userHash: hashUserId(params.userId) })
    return { status: 503, body: { ok: false, error: 'provider_unreachable' } }
  }
}

function reconcileVoiceSession(
  session: ActiveVoiceSession,
  ledger: DevuseSpendLedger,
  nowMs: number,
): number {
  const totalWindowMs = Math.max(1000, session.maxEndAtMs - session.startedAtMs)
  const elapsedMs = Math.max(5_000, Math.min(totalWindowMs, nowMs - session.startedAtMs))
  const ratio = elapsedMs / totalWindowMs
  const settledUsd = Math.round(session.reservedCostUsd * ratio * 1_000_000) / 1_000_000
  ledger.reconcileLease(session.sessionId, settledUsd, true, nowMs)
  return settledUsd
}

export async function handleVoiceTokenEnd(
  params: { userId: string | null | undefined; sessionId?: string | null },
  depsOverride: Partial<VoiceTokenDeps> = {},
): Promise<VoiceTokenResponse> {
  const deps: VoiceTokenDeps = { ...defaultDeps, ...depsOverride }
  const nowMs = deps.now()

  if (!params.userId) {
    return { status: 401, body: { ok: false, error: 'unauthenticated' } }
  }

  const active = activeVoiceSessionsByUser.get(params.userId)
  if (!active || (params.sessionId && active.sessionId !== params.sessionId)) {
    return { status: 200, body: { ok: true, ended: false } }
  }

  const settledCostUsd = reconcileVoiceSession(active, deps.spendLedger, nowMs)
  activeVoiceSessionsByUser.delete(params.userId)
  deps.logInfo({
    event: 'voice_session_ended',
    userHash: hashUserId(params.userId),
    sessionId: active.sessionId,
    durationSec: Math.round((nowMs - active.startedAtMs) / 1000),
    settledCostUsd,
  })
  return {
    status: 200,
    body: { ok: true, ended: true, settledCostUsd },
  }
}
