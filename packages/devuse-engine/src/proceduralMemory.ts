/**
 * Devuse v0.3 — Verified Procedural Memory (Local-Only Winning Recipes).
 *
 * - Saves ONLY verified winning workflows (never unverified or failed plans).
 * - Saves the actual winning tasks (initial, recovered recTasks, or taughtTasks),
 *   plus execution metadata and recovery steps that led to success.
 * - Prevents duplicate or conflicting recipes by normalized trigger key.
 * - Preserves backward compatibility with legacy procedural-recipes.json files.
 */
import fs from 'node:fs';
import path from 'node:path';
import { getPathsAdapter, type GatewayPlanTask } from './adapters';

export interface ProceduralExecutionMetadata {
  source?: 'initial' | 'recovered' | 'taught' | 'react';
  verified?: boolean;
  recoverySteps?: GatewayPlanTask[];
  lastDurationMs?: number;
  correlationId?: string;
}

export interface ProceduralRecipe {
  trigger: string;
  tasks: GatewayPlanTask[];
  successCount: number;
  lastUsedAt: string;
  metadata?: ProceduralExecutionMetadata;
}

function normalizeRecipeKey(text: string): string {
  return text
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export class ProceduralMemoryService {
  private readonly filePath: string;
  private recipes: ProceduralRecipe[] = [];

  constructor(customPath?: string) {
    this.filePath =
      customPath ?? path.join(getPathsAdapter().getUserDataDir(), 'procedural-recipes.json');
    this.load();
  }

  private load(): void {
    try {
      if (!fs.existsSync(this.filePath)) return;
      const raw = JSON.parse(fs.readFileSync(this.filePath, 'utf8')) as unknown;
      if (Array.isArray(raw)) {
        const seen = new Set<string>();
        const cleaned: ProceduralRecipe[] = [];
        for (const r of raw) {
          if (
            !r ||
            typeof r !== 'object' ||
            typeof (r as ProceduralRecipe).trigger !== 'string' ||
            !Array.isArray((r as ProceduralRecipe).tasks) ||
            (r as ProceduralRecipe).tasks.length === 0
          ) {
            continue;
          }
          const key = normalizeRecipeKey((r as ProceduralRecipe).trigger);
          if (!key || seen.has(key)) continue;
          seen.add(key);
          cleaned.push(r as ProceduralRecipe);
        }
        this.recipes = cleaned;
      }
    } catch {
      this.recipes = [];
    }
  }

  private save(): void {
    try {
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
      const tmp = `${this.filePath}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(this.recipes.slice(-100), null, 2), 'utf8');
      fs.renameSync(tmp, this.filePath);
    } catch {
      // best-effort local persistence
    }
  }

  /**
   * Persist a winning workflow ONLY when verified.
   * When `metadata.verified === false`, refuses to save.
   * Backward-compatible: omitting `metadata` defaults to `{ source: 'initial', verified: true }`.
   */
  recordSuccess(
    trigger: string,
    tasks: GatewayPlanTask[],
    metadata?: ProceduralExecutionMetadata,
  ): boolean {
    if (metadata && metadata.verified === false) {
      return false;
    }
    const clean = trigger.trim().slice(0, 160);
    if (!clean || tasks.length === 0 || tasks.length > 12) return false;
    // Never cache destructive or non-idempotent terminal/drag recipes automatically
    if (
      tasks.some(
        (t) =>
          t.tool === 'terminal_run' ||
          t.tool === 'run_project_script' ||
          t.tool === 'drag_on_screen',
      )
    ) {
      return false;
    }

    const key = normalizeRecipeKey(clean);
    if (!key) return false;

    const normalizedMeta: ProceduralExecutionMetadata = {
      source: metadata?.source ?? 'initial',
      verified: true,
      ...(metadata?.recoverySteps && metadata.recoverySteps.length > 0
        ? { recoverySteps: metadata.recoverySteps }
        : {}),
      ...(typeof metadata?.lastDurationMs === 'number'
        ? { lastDurationMs: Math.round(metadata.lastDurationMs) }
        : {}),
      ...(metadata?.correlationId ? { correlationId: metadata.correlationId } : {}),
    };

    const existingIdx = this.recipes.findIndex((r) => normalizeRecipeKey(r.trigger) === key);
    if (existingIdx >= 0) {
      const existing = this.recipes[existingIdx]!;
      this.recipes[existingIdx] = {
        trigger: clean,
        tasks,
        successCount: existing.successCount + 1,
        lastUsedAt: new Date().toISOString(),
        metadata: normalizedMeta,
      };
    } else {
      this.recipes.push({
        trigger: clean,
        tasks,
        successCount: 1,
        lastUsedAt: new Date().toISOString(),
        metadata: normalizedMeta,
      });
    }
    this.save();
    return true;
  }

  findRecipe(commandText: string): ProceduralRecipe | null {
    const key = normalizeRecipeKey(commandText);
    if (!key) return null;
    const exact = this.recipes.find((r) => normalizeRecipeKey(r.trigger) === key);
    if (exact) return exact;

    const qTokens = key.split(' ').filter((t) => t.length >= 2);
    if (qTokens.length < 2) return null;
    const qSet = new Set(qTokens);

    let best: ProceduralRecipe | null = null;
    let bestScore = 0;
    for (const r of this.recipes) {
      const rTokens = normalizeRecipeKey(r.trigger)
        .split(' ')
        .filter((t) => t.length >= 2);
      if (rTokens.length === 0) continue;
      let overlap = 0;
      for (const t of rTokens) {
        if (qSet.has(t)) overlap += 1;
      }
      const score = overlap / Math.max(rTokens.length, qTokens.length);
      if (score >= 0.85 && score > bestScore) {
        bestScore = score;
        best = r;
      }
    }
    return best;
  }

  listRecipes(): ProceduralRecipe[] {
    return [...this.recipes];
  }

  invalidate(trigger: string): void {
    const key = normalizeRecipeKey(trigger);
    const before = this.recipes.length;
    this.recipes = this.recipes.filter((r) => normalizeRecipeKey(r.trigger) !== key);
    if (this.recipes.length !== before) {
      this.save();
    }
  }
}
