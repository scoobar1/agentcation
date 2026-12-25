import type {
  GatewayErrorCode,
  ModelAdapter,
  ModelDescribeRequest,
  ModelDescribeResponse,
  ModelLocateRequest,
  ModelLocateResponse,
  ModelNextStepRequest,
  ModelNextStepResponse,
  ModelPlanRequest,
  ModelPlanResponse,
  ModelRecoverRequest,
  ModelRecoverResponse,
} from '@devuse/engine'
import { z } from 'zod'

const GatewayTaskSchema = z.object({
  id: z.string().min(1).max(64),
  tool: z.string().min(1).max(64),
  args: z.record(z.string(), z.unknown()),
  expect: z.string().max(200).optional(),
  dependsOn: z.array(z.string()).optional(),
  successCheck: z.string().optional(),
  timeoutMs: z.number().int().optional(),
  onFail: z.enum(['stop', 'continue', 'retry']).optional(),
})

const GatewayClarificationSchema = z.object({
  question: z.string().min(1),
  options: z.array(z.string().min(1)).min(2),
  proposedCommand: z.string().min(1).optional(),
})

const GatewaySuccessSchema = z.object({
  ok: z.literal(true),
  plan: z.union([
    z.object({ notACommand: z.literal(true) }),
    z.object({ clarification: GatewayClarificationSchema }),
    z.object({
      tasks: z.array(GatewayTaskSchema).min(1).max(8),
      clarification: GatewayClarificationSchema.optional(),
    }),
  ]),
})

const GatewayDescribeSuccessSchema = z.object({
  ok: z.literal(true),
  summary: z.string().min(1),
})

const GatewayLocateSuccessSchema = z.object({
  ok: z.literal(true),
  target: z.union([
    z.object({
      found: z.literal(true),
      xNorm: z.number().min(0).max(1),
      yNorm: z.number().min(0).max(1),
      label: z.string().min(1),
    }),
    z.object({
      found: z.literal(false),
      state: z.enum(['loading', 'error', 'auth_required', 'not_found']).optional(),
      errorSource: z.enum(['agent', 'app_or_network', 'auth_required']).optional(),
      reason: z.string().min(1),
    }),
  ]),
})

const GatewayRecoverSuccessSchema = z.object({
  ok: z.literal(true),
  recovery: z.union([
    z.object({
      action: z.literal('retry_plan'),
      explanation: z.string().min(1),
      tasks: z.array(GatewayTaskSchema).min(1).max(3),
    }),
    z.object({
      action: z.literal('abort'),
      errorSource: z.enum(['agent', 'app_or_network', 'auth_required']),
      explanation: z.string().min(1),
    }),
  ]),
})

const GatewayNextStepSuccessSchema = z.object({
  ok: z.literal(true),
  decision: z.union([
    z.object({ status: z.literal('done'), summary: z.string().min(1) }),
    z.object({
      status: z.literal('need_user'),
      errorSource: z.enum(['agent', 'app_or_network', 'auth_required']),
      question: z.string().min(1),
      options: z.array(z.string()).optional(),
    }),
    z.object({
      status: z.literal('act'),
      thought: z.string().min(1),
      task: GatewayTaskSchema,
    }),
  ]),
})

const GatewayErrorSchema = z.object({
  ok: z.literal(false),
  error: z.enum([
    'unauthenticated',
    'disabled',
    'rate_limited',
    'spend_cap_reached',
    'provider_error',
    'invalid_plan',
    'bad_request',
    'unreachable',
  ]),
  message: z.string().optional(),
})

export type FetchWithSession = (
  url: string,
  init: { method: string; headers: Record<string, string>; body: string; signal: AbortSignal },
) => Promise<{ ok: boolean; status: number; json: () => Promise<unknown> }>

export function sanitizeOutgoingBrainRequest(req: ModelPlanRequest): ModelPlanRequest {
  const recent = Array.isArray(req.recentCommands)
    ? req.recentCommands
        .filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
        .slice(-4)
        .map((s) => s.trim().slice(0, 160))
    : []
  const activeTitle =
    typeof req.activeWindowTitle === 'string' && req.activeWindowTitle.trim().length > 0
      ? req.activeWindowTitle.trim().slice(0, 120)
      : undefined
  return {
    taskType: 'plan',
    text: req.text.slice(0, 1200),
    ...(req.locale ? { locale: req.locale } : {}),
    ...(req.candidates && req.candidates.length > 0
      ? { candidates: req.candidates.slice(0, 12) }
      : {}),
    ...(recent.length > 0 ? { recentCommands: recent } : {}),
    ...(activeTitle ? { activeWindowTitle: activeTitle } : {}),
    clientVersion: req.clientVersion,
  }
}

export class GatewayBrainAdapter implements ModelAdapter {
  private readonly endpointUrl: string

  constructor(
    serverUrl: string,
    private readonly fetchFn: FetchWithSession,
  ) {
    this.endpointUrl = new URL('/api/devuse/brain', serverUrl).toString()
  }

  async plan(req: ModelPlanRequest): Promise<ModelPlanResponse> {
    const payload = sanitizeOutgoingBrainRequest(req)
    try {
      const res = await this.fetchFn(this.endpointUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(18_000),
      })

      const data = await res.json().catch(() => null)
      if (res.ok) {
        const parsedOk = GatewaySuccessSchema.safeParse(data)
        if (parsedOk.success) {
          return { ...parsedOk.data, statusCode: res.status }
        }
        return { ok: false, error: 'invalid_plan' }
      }

      if (res.status === 401) return { ok: false, error: 'unauthenticated' }
      const parsedErr = GatewayErrorSchema.safeParse(data)
      if (parsedErr.success) {
        return parsedErr.data
      }
      const fallbackCode: GatewayErrorCode =
        res.status === 429 ? 'rate_limited' : res.status === 503 ? 'disabled' : 'provider_error'
      return { ok: false, error: fallbackCode }
    } catch {
      return { ok: false, error: 'unreachable' }
    }
  }

  async describe(req: ModelDescribeRequest): Promise<ModelDescribeResponse> {
    const payload = {
      taskType: 'describe' as const,
      text: req.text.slice(0, 1200),
      imageDataUrl: req.imageDataUrl,
      ...(req.locale ? { locale: req.locale } : {}),
      clientVersion: req.clientVersion,
    }
    try {
      const res = await this.fetchFn(this.endpointUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(28_000),
      })
      const data = await res.json().catch(() => null)
      if (res.ok) {
        const parsedOk = GatewayDescribeSuccessSchema.safeParse(data)
        if (parsedOk.success) return parsedOk.data
        return { ok: false, error: 'provider_error' }
      }
      if (res.status === 401) return { ok: false, error: 'unauthenticated' }
      const parsedErr = GatewayErrorSchema.safeParse(data)
      if (parsedErr.success) return parsedErr.data
      const fallbackCode: GatewayErrorCode =
        res.status === 429 ? 'rate_limited' : res.status === 503 ? 'disabled' : 'provider_error'
      return { ok: false, error: fallbackCode }
    } catch {
      return { ok: false, error: 'unreachable' }
    }
  }

  async locate(req: ModelLocateRequest): Promise<ModelLocateResponse> {
    const payload = {
      taskType: 'locate' as const,
      text: req.text.slice(0, 1200),
      imageDataUrl: req.imageDataUrl,
      ...(req.locale ? { locale: req.locale } : {}),
      clientVersion: req.clientVersion,
    }
    try {
      const res = await this.fetchFn(this.endpointUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(22_000),
      })
      const data = await res.json().catch(() => null)
      if (res.ok) {
        const parsedOk = GatewayLocateSuccessSchema.safeParse(data)
        if (parsedOk.success) return parsedOk.data
        return { ok: false, error: 'invalid_plan' }
      }
      if (res.status === 401) return { ok: false, error: 'unauthenticated' }
      const parsedErr = GatewayErrorSchema.safeParse(data)
      if (parsedErr.success) return parsedErr.data
      const fallbackCode: GatewayErrorCode =
        res.status === 429 ? 'rate_limited' : res.status === 503 ? 'disabled' : 'provider_error'
      return { ok: false, error: fallbackCode }
    } catch {
      return { ok: false, error: 'unreachable' }
    }
  }

  async recover(req: ModelRecoverRequest): Promise<ModelRecoverResponse> {
    const payload = {
      taskType: 'recover' as const,
      goal: req.goal.slice(0, 1200),
      failedStep: req.failedStep.slice(0, 200),
      failureReason: req.failureReason.slice(0, 240),
      imageDataUrl: req.imageDataUrl,
      ...(req.locale ? { locale: req.locale } : {}),
      clientVersion: req.clientVersion,
    }
    try {
      const res = await this.fetchFn(this.endpointUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(25_000),
      })
      const data = await res.json().catch(() => null)
      if (res.ok) {
        const parsedOk = GatewayRecoverSuccessSchema.safeParse(data)
        if (parsedOk.success) return parsedOk.data
        return { ok: false, error: 'invalid_plan' }
      }
      if (res.status === 401) return { ok: false, error: 'unauthenticated' }
      const parsedErr = GatewayErrorSchema.safeParse(data)
      if (parsedErr.success) return parsedErr.data
      const fallbackCode: GatewayErrorCode =
        res.status === 429 ? 'rate_limited' : res.status === 503 ? 'disabled' : 'provider_error'
      return { ok: false, error: fallbackCode }
    } catch {
      return { ok: false, error: 'unreachable' }
    }
  }

  async nextStep(req: ModelNextStepRequest): Promise<ModelNextStepResponse> {
    const payload = {
      taskType: 'next_step' as const,
      goal: req.goal.slice(0, 1200),
      history: req.history.slice(-8).map((h) => h.slice(0, 200)),
      imageDataUrl: req.imageDataUrl,
      ...(req.activeWindowTitle ? { activeWindowTitle: req.activeWindowTitle.slice(0, 120) } : {}),
      ...(req.locale ? { locale: req.locale } : {}),
      clientVersion: req.clientVersion,
    }
    try {
      const res = await this.fetchFn(this.endpointUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(25_000),
      })
      const data = await res.json().catch(() => null)
      if (res.ok) {
        const parsedOk = GatewayNextStepSuccessSchema.safeParse(data)
        if (parsedOk.success) return parsedOk.data
        return { ok: false, error: 'invalid_plan' }
      }
      if (res.status === 401) return { ok: false, error: 'unauthenticated' }
      const parsedErr = GatewayErrorSchema.safeParse(data)
      if (parsedErr.success) return parsedErr.data
      const fallbackCode: GatewayErrorCode =
        res.status === 429 ? 'rate_limited' : res.status === 503 ? 'disabled' : 'provider_error'
      return { ok: false, error: fallbackCode }
    } catch {
      return { ok: false, error: 'unreachable' }
    }
  }
}
