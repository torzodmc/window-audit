import type { WindowAudit, WindowSnapshot } from '@window-audit/core';
import { z } from 'zod';
import { MutatorError } from './errors.js';

export type RuleDirection = 'clientbound' | 'serverbound' | '*';
export type Direction = Exclude<RuleDirection, '*'>;

export interface ConditionOperators {
  eq?: unknown;
  neq?: unknown;
  gt?: number;
  gte?: number;
  lt?: number;
  lte?: number;
  in?: unknown[];
  exists?: boolean;
  matches?: string;
}

export type Condition =
  | { all: Condition[] }
  | { any: Condition[] }
  | { not: Condition }
  | ({ field: string } & ConditionOperators)
  | { [field: string]: ConditionOperators };

export interface RuleWhen {
  windowId?: number;
  windowOpen?: boolean;
  pendingCount?: { min?: number; max?: number };
  stateId?: { eq?: number; gte?: number; lte?: number };
  first?: boolean;
  everyNth?: number;
}

export type RuleAction =
  | { type: 'drop' }
  | { type: 'delay'; ms: number }
  | { type: 'patch'; set: Array<{ path: string; value: unknown }> }
  | { type: 'replace'; value: unknown }
  | { type: 'inject'; dir: Direction; name: string; data: unknown }
  | { type: 'marker'; label: string; data?: unknown };

export interface RuleApplyContext {
  dir: Direction;
  name: string;
  data: unknown;
  seq: number;
  audit?: WindowAudit;
  windowId?: number;
  snapshot?: WindowSnapshot;
  session?: unknown;
  rule: Rule;
  matchCount: number;
}

export type ProgrammaticRuleResult = void | {
  data?: unknown;
  drop?: boolean;
  delayMs?: number;
};

export interface Rule {
  id: string;
  enabled?: boolean;
  priority?: number;
  match: {
    dir: RuleDirection;
    name: string | string[];
    where?: Condition;
  };
  when?: RuleWhen;
  actions: RuleAction[];
  limit?: number;
  stop?: boolean;
  /** Programmatic-only escape hatch. Never loaded from JSON. */
  apply?: (ctx: RuleApplyContext) => ProgrammaticRuleResult;
}

export interface RuleFile {
  schema: 'window-audit.rules/1';
  rules: Rule[];
}

export interface RuleInjection {
  dir: Direction;
  name: string;
  data: unknown;
}

export interface RuleMarker {
  label: string;
  data?: unknown;
}

export interface RuleApplyInput {
  dir: Direction;
  name: string;
  data: unknown;
  seq: number;
  audit?: WindowAudit;
  windowId?: number;
  session?: unknown;
}

export interface RuleApplyResult {
  data: unknown;
  drop: boolean;
  delayMs: number;
  injections: RuleInjection[];
  markers: RuleMarker[];
  stopped: boolean;
  matched: string[];
}

const FORBIDDEN_SEGMENTS = new Set(['__proto__', 'constructor', 'prototype']);

const opsSchema = z
  .object({
    eq: z.unknown().optional(),
    neq: z.unknown().optional(),
    gt: z.number().optional(),
    gte: z.number().optional(),
    lt: z.number().optional(),
    lte: z.number().optional(),
    in: z.array(z.unknown()).optional(),
    exists: z.boolean().optional(),
    matches: z.string().max(1000).optional(),
  })
  .strict()
  .refine((value) => Object.keys(value).length > 0, {
    message: 'condition operator object must not be empty',
  });

const conditionSchema: z.ZodType<Condition> = z.lazy(() =>
  z.union([
    z.object({ all: z.array(conditionSchema).min(1) }).strict(),
    z.object({ any: z.array(conditionSchema).min(1) }).strict(),
    z.object({ not: conditionSchema }).strict(),
    z
      .object({ field: z.string().min(1).max(512) })
      .extend(opsSchema.shape)
      .strict(),
    z
      .record(z.string().min(1).max(512), opsSchema)
      .refine((value) => Object.keys(value).length > 0, {
        message: 'condition object must not be empty',
      }),
  ]),
) as unknown as z.ZodType<Condition>;

const whenSchema = z
  .object({
    windowId: z.number().int().optional(),
    windowOpen: z.boolean().optional(),
    pendingCount: z
      .object({
        min: z.number().int().nonnegative().optional(),
        max: z.number().int().nonnegative().optional(),
      })
      .strict()
      .optional(),
    stateId: z
      .object({
        eq: z.number().int().optional(),
        gte: z.number().int().optional(),
        lte: z.number().int().optional(),
      })
      .strict()
      .optional(),
    first: z.boolean().optional(),
    everyNth: z.number().int().positive().optional(),
  })
  .strict();

const actionSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('drop') }).strict(),
  z.object({ type: z.literal('delay'), ms: z.number().int().nonnegative() }).strict(),
  z
    .object({
      type: z.literal('patch'),
      set: z
        .array(z.object({ path: z.string().min(1).max(512), value: z.unknown() }).strict())
        .min(1),
    })
    .strict(),
  z.object({ type: z.literal('replace'), value: z.unknown() }).strict(),
  z
    .object({
      type: z.literal('inject'),
      dir: z.enum(['clientbound', 'serverbound']),
      name: z.string().min(1).max(128),
      data: z.unknown(),
    })
    .strict(),
  z
    .object({
      type: z.literal('marker'),
      label: z.string().min(1).max(128),
      data: z.unknown().optional(),
    })
    .strict(),
]);

const ruleSchema = z
  .object({
    id: z.string().regex(/^[a-z0-9][a-z0-9-_]*$/, 'rule id must match ^[a-z0-9][a-z0-9-_]*$'),
    enabled: z.boolean().optional(),
    priority: z.number().optional(),
    match: z
      .object({
        dir: z.enum(['clientbound', 'serverbound', '*']),
        name: z.union([z.string().min(1), z.array(z.string().min(1)).min(1)]),
        where: conditionSchema.optional(),
      })
      .strict(),
    when: whenSchema.optional(),
    actions: z.array(actionSchema).min(1),
    limit: z.number().int().positive().optional(),
    stop: z.boolean().optional(),
  })
  .strict();

const ruleFileSchema = z
  .object({
    schema: z.literal('window-audit.rules/1'),
    rules: z.array(ruleSchema),
  })
  .strict();

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function formatIssues(error: z.ZodError): string {
  return error.issues
    .map((issue) => `${issue.path.length > 0 ? issue.path.join('.') : '<root>'}: ${issue.message}`)
    .join('; ');
}

export function parseRuleFile(value: unknown): RuleFile {
  const parsed = ruleFileSchema.safeParse(value);
  if (!parsed.success) {
    throw new MutatorError('RULE_INVALID', `invalid rules file: ${formatIssues(parsed.error)}`);
  }
  return parsed.data as RuleFile;
}

export function parseRule(value: unknown): Rule {
  const parsed = ruleSchema.safeParse(value);
  if (!parsed.success) {
    throw new MutatorError('RULE_INVALID', `invalid rule: ${formatIssues(parsed.error)}`);
  }
  return parsed.data as Rule;
}

/** Parse a path like `a.b[0].c` into keys and array indices. */
export function parsePath(path: string): Array<string | number> {
  if (typeof path !== 'string' || path.length === 0) {
    throw new MutatorError('RULE_INVALID', 'patch path must be a non-empty string');
  }
  const tokens: Array<string | number> = [];
  let index = 0;
  while (index < path.length) {
    if (path[index] === '.') {
      index += 1;
      continue;
    }
    if (path[index] === '[') {
      const close = path.indexOf(']', index);
      if (close === -1) throw new MutatorError('RULE_INVALID', `unclosed array index in ${path}`);
      const raw = path.slice(index + 1, close);
      if (!/^\d+$/.test(raw)) {
        throw new MutatorError(
          'RULE_INVALID',
          `array index must be a non-negative integer in ${path}`,
        );
      }
      tokens.push(Number(raw));
      index = close + 1;
      continue;
    }
    const match = /^[^.[\]]+/.exec(path.slice(index));
    if (!match) {
      throw new MutatorError('RULE_INVALID', `cannot parse patch path ${JSON.stringify(path)}`);
    }
    tokens.push(match[0]);
    index += match[0].length;
  }
  if (tokens.length === 0) {
    throw new MutatorError('RULE_INVALID', `cannot parse patch path ${JSON.stringify(path)}`);
  }
  for (const token of tokens) {
    if (typeof token === 'string' && FORBIDDEN_SEGMENTS.has(token)) {
      throw new MutatorError(
        'RULE_INVALID',
        `patch path ${JSON.stringify(path)} contains the forbidden segment ${JSON.stringify(token)}`,
      );
    }
  }
  return tokens;
}

export function resolvePath(value: unknown, path: string | Array<string | number>): unknown {
  const tokens = typeof path === 'string' ? parsePath(path) : path;
  let current = value;
  for (const token of tokens) {
    if (current === null || current === undefined) return undefined;
    if (typeof token === 'number') {
      if (!Array.isArray(current)) return undefined;
      current = current[token];
    } else {
      if (typeof current !== 'object') return undefined;
      current = (current as Record<string, unknown>)[token];
    }
  }
  return current;
}

function setPath(root: unknown, path: string, value: unknown): unknown {
  const tokens = parsePath(path);
  if (typeof root !== 'object' || root === null) root = {};
  let current = root as Record<string | number, unknown>;
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    const last = index === tokens.length - 1;
    if (last) {
      if (typeof token === 'number') {
        if (!Array.isArray(current) || token >= current.length) {
          throw new MutatorError(
            'RULE_APPLY_FAILED',
            `cannot set ${path}: array index ${token} does not exist`,
          );
        }
        current[token] = value;
      } else {
        if (Array.isArray(current)) {
          throw new MutatorError('RULE_APPLY_FAILED', `cannot set property ${token} on an array`);
        }
        current[token] = value;
      }
      break;
    }
    const next = tokens[index + 1]!;
    let child = current[token];
    if (child === null || child === undefined) {
      child = typeof next === 'number' ? [] : {};
      current[token] = child;
    }
    if (typeof child !== 'object') {
      throw new MutatorError(
        'RULE_APPLY_FAILED',
        `cannot set ${path}: ${tokens.slice(0, index + 1).join('.')} is not an object`,
      );
    }
    if (typeof next === 'number' && !Array.isArray(child)) {
      throw new MutatorError(
        'RULE_APPLY_FAILED',
        `cannot index ${tokens.slice(0, index + 1).join('.')} as an array`,
      );
    }
    if (Array.isArray(child) && typeof next === 'number' && next >= child.length) {
      throw new MutatorError(
        'RULE_APPLY_FAILED',
        `cannot set ${path}: array index ${next} does not exist`,
      );
    }
    current = child as Record<string | number, unknown>;
  }
  return root;
}

export function deepClone<T>(value: T): T {
  if (Buffer.isBuffer(value)) return Buffer.from(value) as unknown as T;
  if (Array.isArray(value)) return value.map((entry) => deepClone(entry)) as unknown as T;
  if (value instanceof Uint8Array) return value.slice() as unknown as T;
  if (isRecord(value)) {
    const result: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) result[key] = deepClone(entry);
    return result as T;
  }
  return value;
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (Buffer.isBuffer(a) && Buffer.isBuffer(b)) return a.equals(b);
  if (a instanceof Uint8Array && b instanceof Uint8Array) {
    if (a.length !== b.length) return false;
    for (let index = 0; index < a.length; index += 1) {
      if (a[index] !== b[index]) return false;
    }
    return true;
  }
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((entry, index) => deepEqual(entry, b[index]));
  }
  if (isRecord(a) && isRecord(b)) {
    const aKeys = Object.keys(a);
    const bKeys = Object.keys(b);
    if (aKeys.length !== bKeys.length) return false;
    return aKeys.every((key) => Object.hasOwn(b, key) && deepEqual(a[key], b[key]));
  }
  return false;
}

const regexCache = new Map<string, RegExp>();

function compileRegex(pattern: string): RegExp {
  const cached = regexCache.get(pattern);
  if (cached) return cached;
  const compiled = new RegExp(pattern);
  regexCache.set(pattern, compiled);
  return compiled;
}

function evaluateOperators(value: unknown, ops: ConditionOperators): boolean {
  if (ops.exists !== undefined && (value !== undefined) !== ops.exists) return false;
  if (ops.eq !== undefined && !deepEqual(value, ops.eq)) return false;
  if (ops.neq !== undefined && deepEqual(value, ops.neq)) return false;
  if (ops.gt !== undefined && !(typeof value === 'number' && value > ops.gt)) return false;
  if (ops.gte !== undefined && !(typeof value === 'number' && value >= ops.gte)) return false;
  if (ops.lt !== undefined && !(typeof value === 'number' && value < ops.lt)) return false;
  if (ops.lte !== undefined && !(typeof value === 'number' && value <= ops.lte)) return false;
  if (ops.in !== undefined && !ops.in.some((entry) => deepEqual(value, entry))) return false;
  if (ops.matches !== undefined) {
    if (typeof value !== 'string') return false;
    if (ops.matches.length > 1000) return false;
    if (!compileRegex(ops.matches).test(value)) return false;
  }
  return true;
}

function evaluateCondition(condition: Condition, data: unknown): boolean {
  if (!isRecord(condition)) return false;
  const record = condition as Record<string, unknown>;
  if (Array.isArray(record.all)) {
    return (record.all as Condition[]).every((entry) => evaluateCondition(entry, data));
  }
  if (Array.isArray(record.any)) {
    return (record.any as Condition[]).some((entry) => evaluateCondition(entry, data));
  }
  if (record.not !== undefined) {
    return !evaluateCondition(record.not as Condition, data);
  }
  if (typeof record.field === 'string') {
    return evaluateOperators(resolvePath(data, record.field), record as ConditionOperators);
  }
  for (const [field, ops] of Object.entries(record)) {
    if (!isRecord(ops)) return false;
    if (!evaluateOperators(resolvePath(data, field), ops as ConditionOperators)) return false;
  }
  return true;
}

/** Walk all `matches` patterns in a condition tree, compiling them eagerly. */
function validateConditions(condition: Condition): void {
  if (!isRecord(condition)) return;
  const record = condition as Record<string, unknown>;
  if (Array.isArray(record.all)) {
    for (const entry of record.all) validateConditions(entry as Condition);
    return;
  }
  if (Array.isArray(record.any)) {
    for (const entry of record.any) validateConditions(entry as Condition);
    return;
  }
  if (record.not !== undefined) {
    validateConditions(record.not as Condition);
    return;
  }
  if (typeof record.field === 'string') {
    validateOperators(record);
    return;
  }
  for (const ops of Object.values(record)) {
    if (isRecord(ops)) validateOperators(ops);
  }
}

function validateOperators(ops: Record<string, unknown>): void {
  if (typeof ops.matches !== 'string') return;
  if (ops.matches.length > 1000) {
    throw new MutatorError('RULE_INVALID', 'regex pattern is longer than 1000 characters');
  }
  try {
    compileRegex(ops.matches);
  } catch (error) {
    throw new MutatorError(
      'RULE_INVALID',
      `invalid regex ${JSON.stringify(ops.matches)}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

function nameMatches(name: string | string[], packetName: string): boolean {
  return Array.isArray(name) ? name.includes(packetName) : name === packetName;
}

function packetWindowId(data: unknown): number | undefined {
  if (!isRecord(data)) return undefined;
  const value = data.windowId ?? data.window_id;
  return typeof value === 'number' && Number.isInteger(value) ? value : undefined;
}

interface WhenContext {
  windowId?: number;
  snapshot?: WindowSnapshot;
  audit?: WindowAudit;
}

function evaluateWhen(when: RuleWhen | undefined, ctx: WhenContext): boolean {
  if (!when) return true;
  if (when.windowId !== undefined && when.windowId !== ctx.windowId) return false;
  if (when.windowOpen !== undefined && (ctx.snapshot?.open ?? false) !== when.windowOpen) {
    return false;
  }
  if (when.pendingCount) {
    const count = ctx.snapshot
      ? ctx.snapshot.pending.length
      : (ctx.audit?.pending(ctx.windowId).length ?? 0);
    if (when.pendingCount.min !== undefined && count < when.pendingCount.min) return false;
    if (when.pendingCount.max !== undefined && count > when.pendingCount.max) return false;
  }
  if (when.stateId) {
    const stateId = ctx.snapshot?.stateId;
    if (stateId === null || stateId === undefined) return false;
    if (when.stateId.eq !== undefined && stateId !== when.stateId.eq) return false;
    if (when.stateId.gte !== undefined && stateId < when.stateId.gte) return false;
    if (when.stateId.lte !== undefined && stateId > when.stateId.lte) return false;
  }
  return true;
}

export interface RuleEngineOptions {
  /** Validate programmatic rules with the JSON schema too. Default false. */
  strict?: boolean;
}

interface SortedRule {
  rule: Rule;
  index: number;
}

/**
 * Priority-ordered rule engine. Rules are pure data plus an optional
 * programmatic `apply`; JSON files can never inject code.
 */
export class RuleEngine {
  private readonly entries: SortedRule[] = [];
  private readonly counts = new Map<string, number>();
  private readonly strict: boolean;
  private nextIndex = 0;
  private sorted = true;

  constructor(rules: Rule[] = [], options: RuleEngineOptions = {}) {
    this.strict = options.strict ?? false;
    for (const rule of rules) this.add(rule);
  }

  static fromJson(value: unknown, options: RuleEngineOptions = {}): RuleEngine {
    const file = parseRuleFile(value);
    return new RuleEngine(file.rules, options);
  }

  static parse(value: unknown): RuleFile {
    return parseRuleFile(value);
  }

  add(rule: Rule): this {
    if (this.strict) rule = parseRule(rule);
    if (!rule || typeof rule !== 'object') {
      throw new MutatorError('RULE_INVALID', 'rule must be an object');
    }
    if (typeof rule.id !== 'string' || !/^[a-z0-9][a-z0-9-_]*$/.test(rule.id)) {
      throw new MutatorError('RULE_INVALID', `invalid rule id ${JSON.stringify(rule.id)}`);
    }
    if (this.entries.some((entry) => entry.rule.id === rule.id)) {
      throw new MutatorError('RULE_INVALID', `duplicate rule id ${JSON.stringify(rule.id)}`);
    }
    if (!rule.match || typeof rule.match !== 'object') {
      throw new MutatorError('RULE_INVALID', `rule ${rule.id} is missing match`);
    }
    if (!Array.isArray(rule.actions) || rule.actions.length === 0) {
      throw new MutatorError('RULE_INVALID', `rule ${rule.id} must have at least one action`);
    }
    for (const action of rule.actions) {
      if (!action || typeof action !== 'object' || typeof action.type !== 'string') {
        throw new MutatorError('RULE_INVALID', `rule ${rule.id} has an invalid action`);
      }
    }
    if (rule.match.where) validateConditions(rule.match.where);
    this.entries.push({ rule, index: this.nextIndex++ });
    this.sorted = false;
    return this;
  }

  clear(): void {
    this.entries.length = 0;
    this.counts.clear();
    this.nextIndex = 0;
    this.sorted = true;
  }

  get size(): number {
    return this.entries.length;
  }

  rules(): Rule[] {
    return this.ordered().map((entry) => entry.rule);
  }

  countsSnapshot(): Record<string, number> {
    return Object.fromEntries(this.counts);
  }

  apply(input: RuleApplyInput): RuleApplyResult {
    let data = input.data;
    let cloned = false;
    let drop = false;
    let delayMs = 0;
    let stopped = false;
    const injections: RuleInjection[] = [];
    const markers: RuleMarker[] = [];
    const matched: string[] = [];

    const ensureObject = (): unknown => {
      if (!cloned) {
        data = deepClone(data);
        cloned = true;
      }
      return data;
    };

    for (const { rule } of this.ordered()) {
      if (stopped) break;
      if (rule.enabled === false) continue;
      if (rule.match.dir !== '*' && rule.match.dir !== input.dir) continue;
      if (!nameMatches(rule.match.name, input.name)) continue;
      const windowId = input.windowId ?? packetWindowId(data);
      const snapshot =
        input.audit && windowId !== undefined ? input.audit.snapshot(windowId) : undefined;
      if (rule.match.where !== undefined && !evaluateCondition(rule.match.where, data)) continue;
      if (!evaluateWhen(rule.when, { windowId, snapshot, audit: input.audit })) continue;

      const previous = this.counts.get(rule.id) ?? 0;
      if (rule.limit !== undefined && previous >= rule.limit) continue;
      const matchCount = previous + 1;
      this.counts.set(rule.id, matchCount);
      if (rule.when?.first && previous > 0) continue;
      if (rule.when?.everyNth && matchCount % rule.when.everyNth !== 0) continue;

      matched.push(rule.id);

      if (rule.apply) {
        try {
          const result = rule.apply({
            dir: input.dir,
            name: input.name,
            data,
            seq: input.seq,
            audit: input.audit,
            windowId,
            snapshot,
            session: input.session,
            rule,
            matchCount,
          });
          if (result && typeof result === 'object') {
            if (result.data !== undefined) {
              data = result.data;
              cloned = true;
            }
            if (result.drop) drop = true;
            if (typeof result.delayMs === 'number' && result.delayMs > 0) {
              delayMs += result.delayMs;
            }
          }
        } catch (error) {
          throw new MutatorError(
            'RULE_APPLY_FAILED',
            `rule ${rule.id} failed: ${error instanceof Error ? error.message : String(error)}`,
            error,
          );
        }
      }

      for (const action of rule.actions) {
        switch (action.type) {
          case 'drop':
            drop = true;
            break;
          case 'delay':
            delayMs += Math.max(0, action.ms);
            break;
          case 'patch': {
            data = ensureObject();
            for (const entry of action.set)
              data = setPath(data, entry.path, deepClone(entry.value));
            break;
          }
          case 'replace':
            data = deepClone(action.value);
            cloned = true;
            break;
          case 'inject':
            injections.push({
              dir: action.dir,
              name: action.name,
              data: deepClone(action.data),
            });
            break;
          case 'marker':
            markers.push({
              label: action.label,
              ...(action.data === undefined ? {} : { data: deepClone(action.data) }),
            });
            break;
          default:
            break;
        }
      }

      if (rule.stop) stopped = true;
    }

    return { data, drop, delayMs, injections, markers, stopped, matched };
  }

  private ordered(): SortedRule[] {
    if (!this.sorted) {
      this.entries.sort(
        (a, b) => (b.rule.priority ?? 0) - (a.rule.priority ?? 0) || a.index - b.index,
      );
      this.sorted = true;
    }
    return this.entries;
  }
}
