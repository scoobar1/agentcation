/**
 * Authoritative OpenRouter per-model pricing (USD per 1M tokens) and unified
 * daily spend ledger shared between text planning (/api/devuse/brain) and
 * ephemeral direct-vision leases (/api/devuse/vision-token).
 *
 * Spend cap accounting NEVER trusts client-reported usage:
 * - Server-side text calls record exact per-model USD cost from OpenRouter usage tokens.
 * - Direct-vision leases reserve their `limit` upfront against the daily cap and
 *   reconcile against OpenRouter's authoritative `GET /api/v1/keys/{hash}` usage.
 */

export const DEVUSE_TERRA_MODEL = 'openai/gpt-6.1-terra' as const
export const DEVUSE_VISION_FALLBACK_1 = 'google/gemini-3.5-flash-lite' as const
export const DEVUSE_VISION_FALLBACK_2 = 'openai/gpt-4.1-mini' as const
export const DEVUSE_FAST_MODEL = 'google/gemini-2.5-flash-lite' as const

export const DEVUSE_ALLOWED_VISION_MODELS = [
  DEVUSE_TERRA_MODEL,
  DEVUSE_VISION_FALLBACK_1,
  DEVUSE_VISION_FALLBACK_2,
] as const

export interface ModelPricingPer1M {
  input: number
  output: number
}

/** Verified OpenRouter baseline pricing (USD per 1,000,000 tokens). */
export const MODEL_PRICING_PER_1M: Record<string, ModelPricingPer1M> = {
  'openai/gpt-6.1-terra': { input: 1.0, output: 5.0 },
  'openai/gpt-6.1-terra-pro': { input: 1.0, output: 5.0 },
  'google/gemini-3.5-flash-lite': { input: 0.3, output: 2.5 },
  'google/gemini-2.5-flash': { input: 0.3, output: 2.5 },
  'google/gemini-2.5-flash-lite': { input: 0.1, output: 0.4 },
  'openai/gpt-4.1-mini': { input: 0.4, output: 1.6 },
}

const DEFAULT_FALLBACK_PRICING: ModelPricingPer1M = { input: 1.0, output: 5.0 }

export function getModelPricingPer1M(model: string): ModelPricingPer1M {
  const clean = (model || '').trim().toLowerCase().replace(/:nitro$/, '')
  return MODEL_PRICING_PER_1M[clean] ?? DEFAULT_FALLBACK_PRICING
}

export function calculateModelCostUsd(
  model: string,
  promptTokens: number,
  completionTokens: number,
): number {
  const pricing = getModelPricingPer1M(model)
  const p = Number.isFinite(promptTokens) && promptTokens > 0 ? promptTokens : 0
  const c = Number.isFinite(completionTokens) && completionTokens > 0 ? completionTokens : 0
  return (p * pricing.input + c * pricing.output) / 1_000_000
}

function utcDayKey(nowMs: number): string {
  return new Date(nowMs).toISOString().slice(0, 10)
}

interface LeaseReservation {
  limitUsd: number
  reconciledUsageUsd: number
}

export class DevuseSpendLedger {
  private dayKey = ''
  private settledSpendUsd = 0
  private readonly reservations = new Map<string, LeaseReservation>()

  private rollDayIfNeeded(nowMs: number): void {
    const day = utcDayKey(nowMs)
    if (this.dayKey !== day) {
      this.dayKey = day
      this.settledSpendUsd = 0
      this.reservations.clear()
    }
  }

  getSettledSpendUsd(nowMs: number): number {
    this.rollDayIfNeeded(nowMs)
    return this.settledSpendUsd
  }

  getReservedUsd(nowMs: number): number {
    this.rollDayIfNeeded(nowMs)
    let sum = 0
    for (const r of this.reservations.values()) {
      // Only the un-reconciled portion of the lease limit remains reserved
      sum += Math.max(0, r.limitUsd - r.reconciledUsageUsd)
    }
    return sum
  }

  getTotalCommittedUsd(nowMs: number): number {
    this.rollDayIfNeeded(nowMs)
    return this.settledSpendUsd + this.getReservedUsd(nowMs)
  }

  getRemainingBudgetUsd(dailyCapUsd: number, nowMs: number): number {
    this.rollDayIfNeeded(nowMs)
    if (!Number.isFinite(dailyCapUsd)) return 0
    return Math.max(0, dailyCapUsd - this.getTotalCommittedUsd(nowMs))
  }

  canSpend(dailyCapUsd: number, nowMs: number): boolean {
    this.rollDayIfNeeded(nowMs)
    if (!Number.isFinite(dailyCapUsd)) return true
    return this.getTotalCommittedUsd(nowMs) < dailyCapUsd
  }

  recordServerSpend(costUsd: number, nowMs: number): void {
    this.rollDayIfNeeded(nowMs)
    if (Number.isFinite(costUsd) && costUsd > 0) {
      this.settledSpendUsd += costUsd
    }
  }

  /**
   * Reserve a child-key lease's spending limit against the daily cap.
   * Returns false if committing `limitUsd` would exceed `dailyCapUsd`.
   */
  reserveLease(leaseId: string, limitUsd: number, dailyCapUsd: number, nowMs: number): boolean {
    this.rollDayIfNeeded(nowMs)
    if (!leaseId || !Number.isFinite(limitUsd) || limitUsd <= 0) return false
    if (Number.isFinite(dailyCapUsd) && this.getTotalCommittedUsd(nowMs) + limitUsd > dailyCapUsd + 1e-9) {
      return false
    }
    this.reservations.set(leaseId, { limitUsd, reconciledUsageUsd: 0 })
    return true
  }

  /**
   * Reconcile a lease with authoritative real USD usage read from OpenRouter
   * (`GET /api/v1/keys/{hash}` -> `data.usage`). Adds only the new delta to
   * `settledSpendUsd`, and releases the unused reservation when `release === true`.
   */
  reconcileLease(
    leaseId: string,
    actualUsageUsd: number,
    release: boolean,
    nowMs: number,
  ): void {
    this.rollDayIfNeeded(nowMs)
    const cleanUsage = Number.isFinite(actualUsageUsd) && actualUsageUsd > 0 ? actualUsageUsd : 0
    const existing = this.reservations.get(leaseId)
    if (existing) {
      const delta = Math.max(0, cleanUsage - existing.reconciledUsageUsd)
      this.settledSpendUsd += delta
      existing.reconciledUsageUsd = Math.max(existing.reconciledUsageUsd, cleanUsage)
      if (release) {
        this.reservations.delete(leaseId)
      }
    } else if (cleanUsage > 0 && release) {
      this.settledSpendUsd += cleanUsage
    }
  }

  releaseReservationWithoutSpend(leaseId: string, nowMs: number): void {
    this.rollDayIfNeeded(nowMs)
    this.reservations.delete(leaseId)
  }

  resetForTest(): void {
    this.dayKey = ''
    this.settledSpendUsd = 0
    this.reservations.clear()
  }
}

export const sharedDevuseSpendLedger = new DevuseSpendLedger()
