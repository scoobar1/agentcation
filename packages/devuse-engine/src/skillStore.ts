/**
 * Devuse Part B — Learn-Then-Replay Skill Store.
 *
 * Guarantees:
 * - Saves ONLY after every step is verified AND the user explicitly approves saving (with name).
 * - Stores parameters, UI elements by name/type, commands, and expected result per step.
 * - NEVER stores fixed screen coordinates (xNorm/yNorm/x/y/boxes), passwords, API keys/tokens,
 *   or personal text (emails, phone numbers, literal message bodies) in skills.json.
 * - New skills start as `status: 'trial'` and promote to `'verified'` upon reaching 3 successes.
 * - Supports 0-model-call local replay and surgical single-step repair updates.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { getPathsAdapter, type GatewayPlanTask } from './adapters';

export interface DevuseSkillUiElement {
  name: string;
  controlType: string;
}

export interface DevuseSkillStep {
  id: string;
  tool: string;
  args: Record<string, unknown>;
  uiElement?: DevuseSkillUiElement;
  command?: string;
  expectedResult: string;
}

export interface DevuseSkill {
  id: string;
  name: string;
  status: 'trial' | 'verified';
  triggerPattern: string;
  parameters: string[];
  steps: DevuseSkillStep[];
  successCount: number;
  createdAt: string;
  lastUsedAt: string;
}

export interface SkillMatchResult {
  skill: DevuseSkill;
  params: Record<string, string>;
  resolvedTasks: GatewayPlanTask[];
}

const FORBIDDEN_COORD_KEYS = new Set([
  'x',
  'y',
  'xnorm',
  'ynorm',
  'fromxnorm',
  'fromynorm',
  'toxnorm',
  'toynorm',
  'coords',
  'coordinates',
  'start_box',
  'start_coords',
  'boundingbox',
  'rect',
  'left',
  'top',
  'width',
  'height',
]);

const SECRET_PATTERNS: RegExp[] = [
  /\b(?:sk|pk|rk|ghp|gho|glpat|xoxb|xoxp|AIza)[A-Za-z0-9_\-]{8,}\b/gi,
  /\b(?:bearer|token|password|passwd|pwd|secret|api[_-]?key|cookie|auth(?:orization)?)\s*[:=]\s*\S+/gi,
  /\b(?:\d[ -]*?){13,19}\b/g, // credit card / bank numbers
  /\.env(?:\.[a-z0-9_-]+)?\b/gi,
];

const PERSONAL_TEXT_PATTERNS: RegExp[] = [
  /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, // emails
  /(?:\+?\d{1,3}[\s-]?)?(?:\(?\d{3,4}\)?[\s-]?)\d{3,4}[\s-]?\d{3,4}\b/g, // phone numbers
];

export function containsSecretOrPersonalText(value: string): boolean {
  if (!value) return false;
  for (const re of SECRET_PATTERNS) {
    re.lastIndex = 0;
    if (re.test(value)) return true;
  }
  for (const re of PERSONAL_TEXT_PATTERNS) {
    re.lastIndex = 0;
    if (re.test(value)) return true;
  }
  return false;
}

function stripForbiddenKeysDeep(obj: unknown): unknown {
  if (Array.isArray(obj)) {
    return obj.map(stripForbiddenKeysDeep);
  }
  if (obj && typeof obj === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
      if (FORBIDDEN_COORD_KEYS.has(k.toLowerCase())) continue;
      if (/password|passwd|secret|token|apikey|api_key|cookie|credential/i.test(k)) continue;
      out[k] = stripForbiddenKeysDeep(v);
    }
    return out;
  }
  return obj;
}

function inferControlType(tool: string, args: Record<string, unknown>): string {
  if (tool === 'type_text' || tool === 'ask_in_app' || tool === 'in_app_search') return 'Edit';
  const target = String(args.target ?? '').toLowerCase();
  if (/search|input|box|field|بحث|خانة/.test(target)) return 'Edit';
  if (/tab|تبويب/.test(target)) return 'TabItem';
  if (/menu|قائمة/.test(target)) return 'MenuItem';
  if (/link|رابط/.test(target)) return 'Hyperlink';
  return 'Button';
}

function normalizeTrigger(text: string): string {
  return text
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s{}\-_]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function suggestSkillName(commandText: string, tasks: GatewayPlanTask[]): string {
  const cleanCmd = commandText
    .replace(SECRET_PATTERNS[0]!, '')
    .replace(SECRET_PATTERNS[1]!, '')
    .replace(PERSONAL_TEXT_PATTERNS[0]!, '')
    .replace(PERSONAL_TEXT_PATTERNS[1]!, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (cleanCmd.length >= 3 && cleanCmd.length <= 42 && !containsSecretOrPersonalText(cleanCmd)) {
    return cleanCmd;
  }
  const summaryParts = tasks
    .slice(0, 3)
    .map((t) => {
      if (t.tool === 'open_app') return `Open ${String(t.args.query ?? 'app')}`;
      if (t.tool === 'open_url') return 'Open site';
      if (t.tool === 'open_ide_terminal') return 'Open terminal';
      if (t.tool === 'terminal_run') return 'Run command';
      if (t.tool === 'click_on_screen') return `Click ${String(t.args.target ?? 'item')}`;
      if (t.tool === 'in_app_search') return 'Search in app';
      if (t.tool === 'type_text') return 'Type text';
      return t.tool;
    })
    .filter(Boolean);
  return summaryParts.join(' + ').slice(0, 48) || 'Saved Devuse Skill';
}

/**
 * Convert executed verified tasks into sanitized, parameterized skill steps.
 * - Strips all fixed coordinates.
 * - Parameterizes literal text/question/query fields so personal text is never saved.
 * - Rejects if any remaining field contains a secret or password.
 */
export function buildSanitizedSkillSteps(
  commandText: string,
  tasks: GatewayPlanTask[],
): {
  ok: true;
  triggerPattern: string;
  parameters: string[];
  steps: DevuseSkillStep[];
} | { ok: false; reason: string } {
  if (!Array.isArray(tasks) || tasks.length === 0 || tasks.length > 12) {
    return { ok: false, reason: 'invalid_step_count' };
  }

  let triggerPattern = commandText.trim();
  const parameters: string[] = [];
  const addParam = (paramName: string, literalValue: string) => {
    if (!parameters.includes(paramName)) parameters.push(paramName);
    if (literalValue && literalValue.length >= 2) {
      const escaped = literalValue.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      triggerPattern = triggerPattern.replace(new RegExp(escaped, 'i'), `{{${paramName}}}`);
    }
  };

  const steps: DevuseSkillStep[] = [];
  for (let i = 0; i < tasks.length; i += 1) {
    const t = tasks[i]!;
    const cleanArgs = stripForbiddenKeysDeep(t.args ?? {}) as Record<string, unknown>;

    // Parameterize personal/dynamic text fields so literal personal text is NEVER saved in skills.json
    if (t.tool === 'type_text' && typeof cleanArgs.text === 'string' && cleanArgs.text.trim()) {
      const literal = cleanArgs.text.trim();
      if (containsSecretOrPersonalText(literal)) {
        addParam('text', literal);
        cleanArgs.text = '{{text}}';
      } else {
        addParam('text', literal);
        cleanArgs.text = '{{text}}';
      }
    }
    if (t.tool === 'ask_in_app' && typeof cleanArgs.question === 'string' && cleanArgs.question.trim()) {
      const literal = cleanArgs.question.trim();
      addParam('question', literal);
      cleanArgs.question = '{{question}}';
    }
    if (t.tool === 'in_app_search' && typeof cleanArgs.query === 'string' && cleanArgs.query.trim()) {
      const literal = cleanArgs.query.trim();
      addParam('query', literal);
      cleanArgs.query = '{{query}}';
    }

    // Check remaining string values for secrets/passwords/personal text
    for (const [k, v] of Object.entries(cleanArgs)) {
      if (typeof v === 'string' && containsSecretOrPersonalText(v)) {
        if (t.tool === 'terminal_run' && k === 'command') {
          return { ok: false, reason: 'command_contains_secret_or_personal_data' };
        }
        addParam(k, v);
        cleanArgs[k] = `{{${k}}}`;
      }
    }

    // Extract UI element by name + controlType (never coordinates!)
    let uiElement: DevuseSkillUiElement | undefined;
    if (t.tool === 'click_on_screen' && typeof cleanArgs.target === 'string' && cleanArgs.target.trim()) {
      uiElement = {
        name: cleanArgs.target.trim(),
        controlType: inferControlType(t.tool, cleanArgs),
      };
    } else if (t.tool === 'type_text' && typeof cleanArgs.field === 'string' && cleanArgs.field.trim()) {
      uiElement = {
        name: cleanArgs.field.trim(),
        controlType: 'Edit',
      };
    }

    const command =
      t.tool === 'terminal_run' && typeof cleanArgs.command === 'string'
        ? cleanArgs.command.trim()
        : undefined;

    const expectedResult =
      (typeof t.expect === 'string' && t.expect.trim()) ||
      (typeof t.successCheck === 'string' && t.successCheck.trim()) ||
      `Verified ${t.tool}`;

    steps.push({
      id: t.id || `s${i + 1}`,
      tool: t.tool,
      args: cleanArgs,
      ...(uiElement ? { uiElement } : {}),
      ...(command ? { command } : {}),
      expectedResult,
    });
  }

  // Final scrub of triggerPattern so no secret or personal text ever reaches disk
  if (containsSecretOrPersonalText(triggerPattern)) {
    return { ok: false, reason: 'trigger_contains_secret_or_personal_data' };
  }

  return {
    ok: true,
    triggerPattern: normalizeTrigger(triggerPattern),
    parameters,
    steps,
  };
}

function substituteParams(
  obj: unknown,
  params: Record<string, string>,
): unknown {
  if (typeof obj === 'string') {
    return obj.replace(/\{\{([a-zA-Z0-9_]+)\}\}/g, (_m, key: string) =>
      Object.prototype.hasOwnProperty.call(params, key) ? params[key]! : `{{${key}}}`,
    );
  }
  if (Array.isArray(obj)) {
    return obj.map((item) => substituteParams(item, params));
  }
  if (obj && typeof obj === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
      out[k] = substituteParams(v, params);
    }
    return out;
  }
  return obj;
}

export class SkillStoreService {
  private readonly filePath: string;
  private skills: DevuseSkill[] = [];

  constructor(customPath?: string) {
    this.filePath =
      customPath ?? path.join(getPathsAdapter().getUserDataDir(), 'skills.json');
    this.load();
  }

  getFilePath(): string {
    return this.filePath;
  }

  private load(): void {
    try {
      if (!fs.existsSync(this.filePath)) return;
      const raw = JSON.parse(fs.readFileSync(this.filePath, 'utf8')) as unknown;
      if (Array.isArray(raw)) {
        this.skills = raw.filter(
          (s): s is DevuseSkill =>
            Boolean(s) &&
            typeof s === 'object' &&
            typeof (s as DevuseSkill).id === 'string' &&
            typeof (s as DevuseSkill).name === 'string' &&
            typeof (s as DevuseSkill).triggerPattern === 'string' &&
            Array.isArray((s as DevuseSkill).steps) &&
            (s as DevuseSkill).steps.length > 0,
        );
      }
    } catch {
      this.skills = [];
    }
  }

  private save(): void {
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.skills.slice(-100), null, 2), 'utf8');
    fs.renameSync(tmp, this.filePath);
  }

  /**
   * Save a skill ONLY when every step was verified AND the user explicitly approved the name.
   * Starts as `status: 'trial'` until `successCount >= 3`.
   */
  saveApprovedSkill(input: {
    name: string;
    commandText: string;
    tasks: GatewayPlanTask[];
    allStepsVerified: boolean;
    userApproved: boolean;
  }): { ok: true; skill: DevuseSkill } | { ok: false; reason: string } {
    if (!input.allStepsVerified) {
      return { ok: false, reason: 'not_all_steps_verified' };
    }
    if (!input.userApproved) {
      return { ok: false, reason: 'user_approval_required' };
    }
    const cleanName = (input.name || '').trim().slice(0, 64);
    if (!cleanName || containsSecretOrPersonalText(cleanName)) {
      return { ok: false, reason: 'invalid_or_sensitive_name' };
    }

    const built = buildSanitizedSkillSteps(input.commandText, input.tasks);
    if (!built.ok) return built;

    const nowIso = new Date().toISOString();
    const existingIdx = this.skills.findIndex(
      (s) => s.triggerPattern === built.triggerPattern || s.name.toLowerCase() === cleanName.toLowerCase(),
    );

    if (existingIdx >= 0) {
      const prev = this.skills[existingIdx]!;
      const nextCount = prev.successCount + 1;
      const updated: DevuseSkill = {
        ...prev,
        name: cleanName,
        triggerPattern: built.triggerPattern,
        parameters: built.parameters,
        steps: built.steps,
        successCount: nextCount,
        status: nextCount >= 3 ? 'verified' : 'trial',
        lastUsedAt: nowIso,
      };
      this.skills[existingIdx] = updated;
      this.save();
      return { ok: true, skill: updated };
    }

    const skill: DevuseSkill = {
      id: `skill_${crypto.randomUUID().slice(0, 8)}`,
      name: cleanName,
      status: 'trial', // trial until 3 successes
      triggerPattern: built.triggerPattern,
      parameters: built.parameters,
      steps: built.steps,
      successCount: 1,
      createdAt: nowIso,
      lastUsedAt: nowIso,
    };
    this.skills.push(skill);
    this.save();
    return { ok: true, skill };
  }

  /**
   * Match an incoming command against saved skills (exact, parameterized regex, or skill name).
   * Returns resolved GatewayPlanTasks ready for 0-model-call local replay.
   */
  matchSkill(commandText: string): SkillMatchResult | null {
    const normCmd = normalizeTrigger(commandText);
    if (!normCmd) return null;

    for (const skill of this.skills) {
      // 1. Exact trigger or skill name match (no parameters)
      if (skill.parameters.length === 0) {
        if (skill.triggerPattern === normCmd || normalizeTrigger(skill.name) === normCmd) {
          return {
            skill,
            params: {},
            resolvedTasks: skill.steps.map((st) => ({
              id: st.id,
              tool: st.tool,
              args: { ...st.args },
              expect: st.expectedResult,
            })),
          };
        }
        continue;
      }

      // 2. Parameterized regex match (e.g. "open notepad and type {{text}}")
      const paramOrder: string[] = [];
      const regexSrc = skill.triggerPattern
        .replace(/[.*+?^${}()|[\]\\]/g, (ch) => (ch === '{' || ch === '}' ? ch : `\\${ch}`))
        .replace(/\\?\{\{([a-zA-Z0-9_]+)\\?\}\}/g, (_m, pName: string) => {
          paramOrder.push(pName);
          return '(.+?)';
        });
      try {
        const re = new RegExp(`^${regexSrc}$`, 'i');
        const m = re.exec(normCmd);
        if (m) {
          const params: Record<string, string> = {};
          for (let i = 0; i < paramOrder.length; i += 1) {
            params[paramOrder[i]!] = (m[i + 1] ?? '').trim();
          }
          const resolvedTasks: GatewayPlanTask[] = skill.steps.map((st) => ({
            id: st.id,
            tool: st.tool,
            args: substituteParams(st.args, params) as Record<string, unknown>,
            expect: st.expectedResult,
          }));
          return { skill, params, resolvedTasks };
        }
      } catch {
        continue;
      }
    }
    return null;
  }

  /** Increment success count on verified local replay; promotes trial -> verified at 3 successes. */
  recordReplaySuccess(skillId: string): DevuseSkill | null {
    const idx = this.skills.findIndex((s) => s.id === skillId);
    if (idx < 0) return null;
    const prev = this.skills[idx]!;
    const nextCount = prev.successCount + 1;
    const updated: DevuseSkill = {
      ...prev,
      successCount: nextCount,
      status: nextCount >= 3 ? 'verified' : 'trial',
      lastUsedAt: new Date().toISOString(),
    };
    this.skills[idx] = updated;
    this.save();
    return updated;
  }

  /** Update ONLY step `stepIndex` after Terra repairs a broken step during replay. */
  updateStepAfterRepair(
    skillId: string,
    stepIndex: number,
    repairedTask: GatewayPlanTask,
  ): boolean {
    const idx = this.skills.findIndex((s) => s.id === skillId);
    if (idx < 0) return false;
    const skill = this.skills[idx]!;
    if (stepIndex < 0 || stepIndex >= skill.steps.length) return false;

    const cleanArgs = stripForbiddenKeysDeep(repairedTask.args ?? {}) as Record<string, unknown>;
    for (const v of Object.values(cleanArgs)) {
      if (typeof v === 'string' && containsSecretOrPersonalText(v)) {
        return false;
      }
    }
    const prevStep = skill.steps[stepIndex]!;
    const uiElement: DevuseSkillUiElement | undefined =
      repairedTask.tool === 'click_on_screen' && typeof cleanArgs.target === 'string'
        ? { name: cleanArgs.target.trim(), controlType: inferControlType(repairedTask.tool, cleanArgs) }
        : prevStep.uiElement;

    skill.steps[stepIndex] = {
      id: prevStep.id,
      tool: repairedTask.tool,
      args: cleanArgs,
      ...(uiElement ? { uiElement } : {}),
      ...(repairedTask.tool === 'terminal_run' && typeof cleanArgs.command === 'string'
        ? { command: cleanArgs.command.trim() }
        : {}),
      expectedResult: repairedTask.expect?.trim() || prevStep.expectedResult,
    };
    skill.lastUsedAt = new Date().toISOString();
    this.save();
    return true;
  }

  listSkills(): DevuseSkill[] {
    return [...this.skills];
  }

  deleteSkill(skillId: string): boolean {
    const before = this.skills.length;
    this.skills = this.skills.filter((s) => s.id !== skillId);
    if (this.skills.length !== before) {
      this.save();
      return true;
    }
    return false;
  }
}
