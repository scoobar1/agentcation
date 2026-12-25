/**
 * Devuse v0.3 — App-Aware Keyboard Shortcut Dataset & Zero-Token Local Resolver.
 *
 * - Loads `shortcuts.dataset.json` (232 validated Windows/app shortcuts).
 * - Resolves natural Arabic (Egyptian/Fusha) and English phrases in < 5ms with 0 LLM tokens.
 * - Context-aware: prioritizes active window processName & windowTitleRegex (e.g. Figma in Chrome > Chrome > global).
 * - Hard-blocks reserved Emergency Stop chord (Ctrl+Shift+X).
 */
import fs from 'node:fs';
import path from 'node:path';
import { normalizeText } from './appText';

export interface ShortcutEntry {
  id: string;
  app: string;
  processRegex: string;
  windowTitleRegex?: string;
  keys: string[];
  risk: 'low' | 'medium' | 'high';
  category: string;
  priority: number;
  requiresSelection: boolean;
  isChord: boolean;
  description: string;
  expectedOutcome: string;
  phrases_ar: string[];
  phrases_en: string[];
}

export interface ShortcutDatasetFile {
  schemaVersion: string;
  updatedAt: string;
  platform: string;
  reservedBlockedKeys: string[];
  totalShortcuts: number;
  shortcuts: ShortcutEntry[];
}

export interface ShortcutMatch {
  entry: ShortcutEntry;
  score: number;
  matchedPhrase: string;
  contextMatched: boolean;
}

let cachedDataset: ShortcutDatasetFile | null = null;

function resolveDatasetPath(): string {
  const candidates = [
    path.join(__dirname, 'shortcuts.dataset.json'),
    path.resolve(__dirname, '../src/shortcuts.dataset.json'),
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  return candidates[0]!;
}

export function loadShortcutDataset(): ShortcutDatasetFile {
  if (cachedDataset) return cachedDataset;
  const p = resolveDatasetPath();
  const raw = JSON.parse(fs.readFileSync(p, 'utf8')) as ShortcutDatasetFile;
  cachedDataset = raw;
  return raw;
}

function normalizePhrase(text: string): string {
  return normalizeText(text || '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function scorePhraseMatch(normQuery: string, normPhrase: string): number {
  if (!normQuery || !normPhrase) return 0;
  if (normQuery === normPhrase) return 100;
  if (normQuery.includes(normPhrase) && normPhrase.length >= 4) return 80;
  if (normPhrase.includes(normQuery) && normQuery.length >= 4) return 65;

  const qTokens = normQuery.split(' ').filter((t) => t.length >= 2);
  const pTokens = normPhrase.split(' ').filter((t) => t.length >= 2);
  if (qTokens.length === 0 || pTokens.length === 0) return 0;

  const pSet = new Set(pTokens);
  let overlap = 0;
  for (const t of qTokens) {
    if (pSet.has(t)) overlap += 1;
  }
  const ratio = overlap / Math.max(qTokens.length, pTokens.length);
  return ratio >= 0.75 ? Math.round(ratio * 72) : 0;
}

function matchesWindowContext(
  entry: ShortcutEntry,
  processName?: string,
  windowTitle?: string,
): { matches: boolean; specificity: number } {
  const proc = (processName || '').trim();
  const title = (windowTitle || '').trim();

  if (entry.processRegex && entry.processRegex !== '.*') {
    if (!proc) return { matches: false, specificity: 0 };
    try {
      if (!new RegExp(entry.processRegex, 'i').test(proc)) {
        return { matches: false, specificity: 0 };
      }
    } catch {
      return { matches: false, specificity: 0 };
    }
  }

  if (entry.windowTitleRegex) {
    if (!title) return { matches: false, specificity: 0 };
    try {
      if (!new RegExp(entry.windowTitleRegex, 'i').test(title)) {
        return { matches: false, specificity: 0 };
      }
    } catch {
      return { matches: false, specificity: 0 };
    }
    return { matches: true, specificity: 3 }; // App + Window title match (e.g. Figma in Chrome!)
  }

  if (entry.processRegex && entry.processRegex !== '.*') {
    return { matches: true, specificity: 2 }; // App process match
  }

  return { matches: true, specificity: entry.app === 'global' ? 0 : 1 };
}

/**
 * Resolve a natural Arabic/English command against the local shortcut dataset,
 * ranked by active window context specificity, priority, and phrase similarity.
 */
export function resolveShortcut(
  commandText: string,
  context: { processName?: string; windowTitle?: string } = {},
  dataset: ShortcutDatasetFile = loadShortcutDataset(),
): ShortcutMatch | null {
  const normQ = normalizePhrase(commandText);
  if (!normQ) return null;

  const blocked = new Set(
    (dataset.reservedBlockedKeys ?? []).map((k) => k.toLowerCase().replace(/\s+/g, '')),
  );

  let best: { match: ShortcutMatch; rank: number } | null = null;

  for (const entry of dataset.shortcuts) {
    // Hard guard: never return any shortcut containing a reserved blocked key
    if (entry.keys.some((k) => blocked.has(k.toLowerCase().replace(/\s+/g, '')))) {
      continue;
    }

    const ctx = matchesWindowContext(entry, context.processName, context.windowTitle);
    // Skip app-specific shortcuts that don't match the active window when context is provided
    if (!ctx.matches && (context.processName || context.windowTitle)) {
      continue;
    }

    const allPhrases = [...entry.phrases_ar, ...entry.phrases_en];
    let bestPhraseScore = 0;
    let bestPhrase = '';
    for (const p of allPhrases) {
      const sc = scorePhraseMatch(normQ, normalizePhrase(p));
      if (sc > bestPhraseScore) {
        bestPhraseScore = sc;
        bestPhrase = p;
      }
    }
    if (bestPhraseScore < 65) continue;

    const totalRank = bestPhraseScore * 10 + ctx.specificity * 50 + entry.priority;
    if (!best || totalRank > best.rank) {
      best = {
        rank: totalRank,
        match: {
          entry,
          score: bestPhraseScore,
          matchedPhrase: bestPhrase,
          contextMatched: ctx.specificity >= 2,
        },
      };
    }
  }

  return best ? best.match : null;
}
