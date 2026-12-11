import { readFile } from 'node:fs/promises';
import { dirname, isAbsolute, resolve } from 'node:path';
import { parseRuleFile, type Rule } from '@window-audit/mutator';
import { resolveCapabilities } from '@window-audit/protocol';
import { z } from 'zod';
import { ProxyError } from './errors.js';

const portSchema = z.number().int().min(0).max(65535);

const listenSchema = z
  .object({
    host: z.string().min(1).default('127.0.0.1'),
    port: portSchema.default(25566),
  })
  .strict();

const upstreamSchema = z
  .object({
    host: z.string().min(1).default('127.0.0.1'),
    port: z.number().int().min(1).max(65535).default(25565),
    auth: z.enum(['offline', 'microsoft', 'online-client']).default('offline'),
    username: z.string().min(1).nullable().default(null),
  })
  .strict();

const rotationSchema = z
  .object({
    maxBytes: z.number().int().positive().nullable().default(67108864),
    maxDurationMs: z.number().int().positive().nullable().default(null),
  })
  .strict();

const recordingSchema = z
  .object({
    enabled: z.boolean().default(true),
    mode: z.enum(['containers', 'all']).default('containers'),
    path: z.string().min(1).default('journals'),
    gzip: z.boolean().default(false),
    redaction: z.enum(['none', 'default', 'strict']).default('default'),
    rotation: rotationSchema.prefault({}),
  })
  .strict();

const inspectionSchema = z
  .object({
    pendingTimeoutMs: z.number().int().positive().default(3000),
    prediction: z.enum(['packet', 'off']).default('packet'),
    ignoreWindowTypes: z.array(z.union([z.number().int(), z.string()])).default([]),
  })
  .strict();

const mutatorSchema = z
  .object({
    script: z.string().min(1).nullable().default(null),
    maxClicksPerSecond: z.number().int().nonnegative().default(20),
    requireSettled: z.boolean().default(false),
  })
  .strict();

const loggingSchema = z
  .object({
    level: z.enum(['debug', 'info', 'warn', 'error', 'silent']).default('info'),
    pretty: z.boolean().default(true),
  })
  .strict();

const safetySchema = z
  .object({
    allowRemoteListen: z.boolean().default(false),
    maxSessions: z.number().int().positive().default(8),
    journalBufferRecords: z.number().int().positive().default(100000),
  })
  .strict();

export const proxyConfigSchema = z
  .object({
    listen: listenSchema.prefault({}),
    upstream: upstreamSchema.prefault({}),
    version: z.string().min(1),
    recording: recordingSchema.prefault({}),
    inspection: inspectionSchema.prefault({}),
    rulesFile: z.string().min(1).nullable().default(null),
    mutator: mutatorSchema.prefault({}),
    logging: loggingSchema.prefault({}),
    safety: safetySchema.prefault({}),
  })
  .strict();

export type ProxyConfig = z.infer<typeof proxyConfigSchema>;

export interface LoadedProxyConfig {
  config: ProxyConfig;
  path: string;
  directory: string;
}

export interface ProxyConfigOverrides {
  listen?: { host?: string; port?: number };
  upstream?: {
    host?: string;
    port?: number;
    auth?: 'offline' | 'microsoft' | 'online-client';
    username?: string | null;
  };
  version?: string;
  recording?: {
    enabled?: boolean;
    mode?: 'containers' | 'all';
    path?: string;
    gzip?: boolean;
    redaction?: 'none' | 'default' | 'strict';
    rotation?: { maxBytes?: number | null; maxDurationMs?: number | null };
  };
  inspection?: {
    pendingTimeoutMs?: number;
    prediction?: 'packet' | 'off';
    ignoreWindowTypes?: Array<number | string>;
  };
  rulesFile?: string | null;
  mutator?: { script?: string | null; maxClicksPerSecond?: number; requireSettled?: boolean };
  logging?: { level?: 'debug' | 'info' | 'warn' | 'error' | 'silent'; pretty?: boolean };
  safety?: { allowRemoteListen?: boolean; maxSessions?: number; journalBufferRecords?: number };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function merge(base: unknown, overrides: unknown): unknown {
  if (!isRecord(base) || !isRecord(overrides)) return overrides;
  const result: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) continue;
    result[key] = isRecord(value) && isRecord(base[key]) ? merge(base[key], value) : value;
  }
  return result;
}

/** Apply CLI-style overrides to a raw config object before validation. */
export function mergeProxyConfig(base: unknown, overrides: ProxyConfigOverrides): unknown {
  return merge(isRecord(base) ? base : {}, overrides);
}

function isLoopback(host: string): boolean {
  const value = host.trim().toLowerCase();
  if (value === 'localhost' || value === '[::1]' || value === '::1') return true;
  if (value.startsWith('127.')) return true;
  return false;
}

function formatIssues(error: z.ZodError): string {
  return error.issues
    .map((issue) => `${issue.path.length > 0 ? issue.path.join('.') : '<root>'}: ${issue.message}`)
    .join('; ');
}

/** Validate a raw config object, including version and safety checks. */
export function parseProxyConfig(value: unknown): ProxyConfig {
  const parsed = proxyConfigSchema.safeParse(value);
  if (!parsed.success) {
    throw new ProxyError('CONFIG_INVALID', `invalid proxy config: ${formatIssues(parsed.error)}`);
  }
  const config = parsed.data;
  try {
    resolveCapabilities(config.version);
  } catch (error) {
    throw new ProxyError(
      'CONFIG_INVALID',
      `invalid proxy config: ${error instanceof Error ? error.message : String(error)}`,
      error,
    );
  }
  if (config.upstream.auth === 'online-client') {
    throw new ProxyError(
      'AUTH_UNSUPPORTED',
      'upstream.auth "online-client" is not supported in 0.1; use offline or microsoft',
    );
  }
  if (!isLoopback(config.listen.host) && !config.safety.allowRemoteListen) {
    throw new ProxyError(
      'REMOTE_LISTEN_FORBIDDEN',
      `refusing to listen on non-loopback host ${JSON.stringify(config.listen.host)}; ` +
        'set safety.allowRemoteListen=true only for isolated test networks',
    );
  }
  return config;
}

export function resolveFrom(baseDir: string, path: string): string {
  return isAbsolute(path) ? path : resolve(baseDir, path);
}

/** Resolve config-relative file paths into absolute ones. */
export function resolveProxyPaths(config: ProxyConfig, baseDir: string): ProxyConfig {
  return {
    ...config,
    recording: {
      ...config.recording,
      path: resolveFrom(baseDir, config.recording.path),
    },
    rulesFile: config.rulesFile === null ? null : resolveFrom(baseDir, config.rulesFile),
    mutator: {
      ...config.mutator,
      script: config.mutator.script === null ? null : resolveFrom(baseDir, config.mutator.script),
    },
  };
}

/** Load and validate `window-audit.config.json`. */
export async function loadProxyConfigFile(path: string): Promise<LoadedProxyConfig> {
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch (error) {
    throw new ProxyError(
      'CONFIG_INVALID',
      `cannot read proxy config ${path}: ${error instanceof Error ? error.message : String(error)}`,
      error,
    );
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    throw new ProxyError(
      'CONFIG_INVALID',
      `invalid JSON in proxy config ${path}: ${error instanceof Error ? error.message : String(error)}`,
      error,
    );
  }
  const config = parseProxyConfig(raw);
  const directory = dirname(resolve(path));
  return { config: resolveProxyPaths(config, directory), path, directory };
}

/** Load a JSON rules file with the mutator's schema validation. */
export async function loadRulesFile(path: string): Promise<Rule[]> {
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch (error) {
    throw new ProxyError(
      'RULES_LOAD_FAILED',
      `cannot read rules file ${path}: ${error instanceof Error ? error.message : String(error)}`,
      error,
    );
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    throw new ProxyError(
      'RULES_LOAD_FAILED',
      `invalid JSON in rules file ${path}: ${error instanceof Error ? error.message : String(error)}`,
      error,
    );
  }
  try {
    return parseRuleFile(raw).rules;
  } catch (error) {
    throw new ProxyError(
      'RULES_LOAD_FAILED',
      `invalid rules file ${path}: ${error instanceof Error ? error.message : String(error)}`,
      error,
    );
  }
}
