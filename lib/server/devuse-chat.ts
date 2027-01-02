/**
 * Devuse Text Chat Front-End (`google/gemini-3.5-flash-lite`).
 *
 * Strict role boundary:
 * - Only talks with the user (Egyptian Arabic / English) and hands off PC tasks
 *   via two tools: `send_task` and `stop_task`.
 * - Never executes desktop actions or fabricates results.
 * - Greetings & small talk return a friendly reply with 0 tasks.
 * - Records real per-model USD cost against the shared `devuseSpendLedger`.
 */
import crypto from 'node:crypto'
import { z } from 'zod'
import {
  calculateModelCostUsd,
  sharedDevuseSpendLedger,
  type DevuseSpendLedger,
} from './devuse-pricing'
import { SlidingWindowLimiter } from './rate-limit'

export const DEVUSE_CHAT_FRONT_MODEL = 'google/gemini-3.5-flash-lite' as const

const OPENROUTER_CHAT_URL = 'https://openrouter.ai/api/v1/chat/completions'
const chatRateLimiter = new SlidingWindowLimiter(40, 60_000)

const ChatMessageSchema = z.object({
  role: z.enum(['user', 'assistant']),
  content: z.string().trim().min(1).max(2000),
})

export const DevuseChatRequestSchema = z.object({
  message: z.string().trim().min(1).max(2000),
  history: z.array(ChatMessageSchema).max(10).optional(),
  isRunningTask: z.boolean().optional(),
  userName: z.string().trim().max(48).optional(),
  /** Optional: feed Devuse's verified execution result back so the front-end reports ONLY verified truth. */
  taskResult: z
    .object({
      instruction: z.string().max(1200),
      ok: z.boolean(),
      verdict: z.enum(['VERIFIED', 'UNVERIFIED', 'FAILED', 'CANCELLED', 'NEEDS_USER']).optional(),
      summary: z.string().max(2000),
    })
    .optional(),
})

export type DevuseChatAction =
  | { type: 'reply'; text: string }
  | { type: 'send_task'; instruction: string; verbatimText?: string; replyText?: string }
  | { type: 'stop_task'; reason?: string; replyText?: string }

export interface DevuseChatDeps {
  env: Record<string, string | undefined>
  now: () => number
  spendLedger: DevuseSpendLedger
  fetchImpl: typeof fetch
  logInfo: (meta: Record<string, unknown>) => void
  logWarn: (meta: Record<string, unknown>) => void
}

const defaultDeps: DevuseChatDeps = {
  env: process.env,
  now: () => Date.now(),
  spendLedger: sharedDevuseSpendLedger,
  fetchImpl: fetch,
  logInfo: (meta) => console.info('[devuse-chat]', JSON.stringify(meta)),
  logWarn: (meta) => console.warn('[devuse-chat]', JSON.stringify(meta)),
}

const INSTANT_STOP_RE = /^(?:وقف|استنى|استني|كفاية|الغاء|إلغاء|الغي|بطل|stop|cancel|abort|wait)(?:\s.*)?[.!؟?]*$/i
const PURE_SMALLTALK_RE =
  /^(?:اهلا|أهلا|أهلاً|مرحبا|مرحباً|السلام عليكم|ازيك|إزيك|عامل ايه|عامل إيه|اخبارك|أخبارك|صباح الخير|مساء الخير|شكرا|شكراً|تسلم|الله يخليك|تمام شكرا|hi|hello|hey|thanks|thank you|good morning|good evening)[.!؟?\s]*$/i

function buildChatSystemPrompt(userName?: string): string {
  const nameLine = userName
    ? `اسم المستخدم "${userName}" (تقدر تناديه باسمه بلطف أحياناً بدون تكرار).`
    : ''
  return [
    'أنت Devuse — مساعد ذكي ودود بتتكلم مصري طبيعي ومختصر.',
    nameLine,
    'دورك فقط: المحادثة وتوجيه المهام للكمبيوتر عبر أداتين فقط: send_task و stop_task.',
    'القواعد الصارمة:',
    '1. للتحيات والدردشة والأسئلة العامة عنك: رد بود واختصار بدون استدعاء أي أداة.',
    '2. لو المستخدم طلب تنفيذ أي شيء على الكمبيوتر (فتح تطبيق/موقع، تيرمينال، كتابة، إرسال، بحث، سؤال شات جي بي تي/كلود/جيميناي، نشر بوست، ترتيب نوافذ): استدعِ send_task فوراً مع instruction واضح ومطابق تماماً لطلب المستخدم.',
    '3. لو المستخدم قال "وقف" أو "استنى" أو "الغاء" ومهمة شغالة: استدعِ stop_task فوراً.',
    '4. لو الطلب ناقص أو غامض (مثلاً "افتحه" ومفيش سياق واضح): اسأل سؤال قصير جداً بدون send_task.',
    '5. لا تدّعي أبداً إنك نفذت حاجة على الكمبيوتر من نفسك. لو جالك taskResult من Devuse، انقل النتيجة الحقيقية فقط (ولو failed أو unverified قول الصراحة).',
  ]
    .filter(Boolean)
    .join('\n')
}

const CHAT_TOOLS = [
  {
    type: 'function',
    function: {
      name: 'send_task',
      description:
        'Hand off a concrete computer automation task to Devuse (saved skills or Terra). Never call for greetings or small talk.',
      parameters: {
        type: 'object',
        properties: {
          instruction: {
            type: 'string',
            description: 'The exact task instruction to send to Devuse.',
          },
          verbatimText: {
            type: 'string',
            description: 'Optional exact text dictated by the user to type/send/publish.',
          },
        },
        required: ['instruction'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'stop_task',
      description: 'Cancel the currently running Devuse task immediately.',
      parameters: {
        type: 'object',
        properties: {
          reason: { type: 'string' },
        },
      },
    },
  },
] as const

export async function handleDevuseChat(
  params: { userId: string | null | undefined; rawBody: unknown },
  depsOverride: Partial<DevuseChatDeps> = {},
): Promise<{ status: number; body: Record<string, unknown> }> {
  const deps: DevuseChatDeps = { ...defaultDeps, ...depsOverride }
  const nowMs = deps.now()
  const startedAt = nowMs

  if (!params.userId) {
    return { status: 401, body: { ok: false, error: 'unauthenticated' } }
  }
  if ((deps.env.DEVUSE_ENABLED ?? 'true').trim().toLowerCase() === 'false') {
    return { status: 503, body: { ok: false, error: 'disabled' } }
  }

  const rl = chatRateLimiter.check(params.userId)
  if (!rl.allowed) {
    return { status: 429, body: { ok: false, error: 'rate_limited', retryAfterSec: rl.retryAfterSeconds } }
  }

  const parsed = DevuseChatRequestSchema.safeParse(params.rawBody)
  if (!parsed.success) {
    return { status: 400, body: { ok: false, error: 'bad_request' } }
  }
  const { message, history = [], isRunningTask, userName, taskResult } = parsed.data

  // Zero-latency, zero-cost local fast path for explicit cancel when a task is running
  if (!taskResult && isRunningTask && INSTANT_STOP_RE.test(message)) {
    return {
      status: 200,
      body: {
        ok: true,
        model: 'local_fast_stop',
        costUsd: 0,
        latencyMs: 0,
        action: {
          type: 'stop_task',
          reason: 'user_cancelled',
          replyText: 'تم إيقاف المهمة فوراً.',
        } satisfies DevuseChatAction,
      },
    }
  }

  // Zero-cost small talk guard when no task is running and user sent a pure greeting
  if (!taskResult && !isRunningTask && PURE_SMALLTALK_RE.test(message)) {
    const hiName = userName ? ` يا ${userName}` : ''
    const isThanks = /شكرا|شكراً|تسلم|thanks|thank you/i.test(message)
    return {
      status: 200,
      body: {
        ok: true,
        model: 'local_smalltalk',
        costUsd: 0,
        latencyMs: 0,
        action: {
          type: 'reply',
          text: isThanks
            ? `العفو${hiName}! تحت أمرك في أي وقت.`
            : `أهلاً بيك${hiName}! أقدر أساعدك في إيه على الكمبيوتر دلوقتي؟`,
        } satisfies DevuseChatAction,
      },
    }
  }

  const apiKey = (deps.env.OPENROUTER_API_KEY || '').trim()
  if (!apiKey) {
    return { status: 503, body: { ok: false, error: 'provider_unconfigured' } }
  }

  const dailyCapUsd = Number(deps.env.DEVUSE_DAILY_SPEND_CAP ?? '5')
  if (!deps.spendLedger.canSpend(dailyCapUsd, nowMs)) {
    return { status: 429, body: { ok: false, error: 'spend_cap_reached' } }
  }

  const model = (deps.env.DEVUSE_CHAT_MODEL || DEVUSE_CHAT_FRONT_MODEL).trim()
  const messages: Array<{ role: string; content: string }> = [
    { role: 'system', content: buildChatSystemPrompt(userName) },
    ...history.map((m) => ({ role: m.role, content: m.content })),
  ]

  if (taskResult) {
    messages.push({
      role: 'user',
      content: [
        `نتيجة Devuse للأمر "${taskResult.instruction}":`,
        `ok=${taskResult.ok}, verdict=${taskResult.verdict ?? 'UNKNOWN'}`,
        `summary: ${taskResult.summary}`,
        'لخّص النتيجة للمستخدم بالمصري بصدق واختصار (واذكر نص الرد أو المخرجات لو موجودة). لا تستدعِ أي أداة.',
      ].join('\n'),
    })
  } else {
    messages.push({ role: 'user', content: message })
  }

  try {
    const res = await deps.fetchImpl(OPENROUTER_CHAT_URL, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model,
        max_tokens: 400,
        temperature: 0.2,
        messages,
        ...(taskResult ? {} : { tools: CHAT_TOOLS, tool_choice: 'auto' }),
      }),
      signal: AbortSignal.timeout(15_000),
    })

    const json = (await res.json().catch(() => ({}))) as {
      choices?: Array<{
        message?: {
          content?: string | null
          tool_calls?: Array<{
            function?: { name?: string; arguments?: string }
          }>
        }
      }>
      usage?: { prompt_tokens?: number; completion_tokens?: number }
    }

    if (!res.ok) {
      deps.logWarn({
        event: 'chat_provider_error',
        status: res.status,
        model,
        userHash: crypto.createHash('sha256').update(params.userId).digest('hex').slice(0, 12),
      })
      return { status: res.status === 429 ? 429 : 502, body: { ok: false, error: 'provider_error' } }
    }

    const promptTokens = json.usage?.prompt_tokens ?? 0
    const completionTokens = json.usage?.completion_tokens ?? 0
    const costUsd = calculateModelCostUsd(model, promptTokens, completionTokens)
    deps.spendLedger.recordServerSpend(costUsd, deps.now())

    const msg = json.choices?.[0]?.message
    const textContent = (msg?.content || '').trim()
    const toolCall = !taskResult ? msg?.tool_calls?.[0] : undefined

    let action: DevuseChatAction = {
      type: 'reply',
      text: textContent || 'تحت أمرك، قولي محتاج أعمل إيه؟',
    }

    if (toolCall?.function?.name === 'stop_task') {
      let args: { reason?: string } = {}
      try {
        args = JSON.parse(toolCall.function.arguments || '{}') as { reason?: string }
      } catch {
        args = {}
      }
      action = {
        type: 'stop_task',
        reason: args.reason,
        replyText: textContent || 'حاضر، وقّفت المهمة حالاً.',
      }
    } else if (toolCall?.function?.name === 'send_task') {
      let args: { instruction?: string; verbatimText?: string } = {}
      try {
        args = JSON.parse(toolCall.function.arguments || '{}') as {
          instruction?: string
          verbatimText?: string
        }
      } catch {
        args = {}
      }
      const instruction = (args.instruction || message).trim()
      action = {
        type: 'send_task',
        instruction,
        ...(args.verbatimText ? { verbatimText: args.verbatimText } : {}),
        ...(textContent ? { replyText: textContent } : {}),
      }
    }

    deps.logInfo({
      event: 'chat_turn',
      model,
      actionType: action.type,
      promptTokens,
      completionTokens,
      costUsd: Math.round(costUsd * 1_000_000) / 1_000_000,
      latencyMs: deps.now() - startedAt,
    })

    return {
      status: 200,
      body: {
        ok: true,
        model,
        promptTokens,
        completionTokens,
        costUsd,
        latencyMs: deps.now() - startedAt,
        action,
      },
    }
  } catch {
    deps.logWarn({ event: 'chat_network_error', model })
    return { status: 503, body: { ok: false, error: 'provider_unreachable' } }
  }
}
