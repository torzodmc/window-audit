import { dirname, isAbsolute, resolve } from 'node:path';
import {
  loadProxyConfigFile,
  mergeProxyConfig,
  type ProxyConfig,
  type ProxyConfigOverrides,
  ProxyError,
  type ProxyLogger,
  type ProxyTransport,
  parseProxyConfig,
  WindowProxy,
} from '@window-audit/proxy';
import type { CliIo } from './inspect.js';

export interface ProxyEndpointParts {
  host: string;
  port: number;
}

export interface ProxyCommandOptions {
  config?: string;
  listen?: string;
  target?: string;
  version?: string;
  journal?: string;
  rules?: string;
  recording?: 'containers' | 'all' | 'off';
  redact?: 'none' | 'default' | 'strict';
  gzip?: boolean;
  allowRemote?: boolean;
  maxSessions?: number;
  verbose?: boolean;
}

export interface ProxyCommandDeps {
  transport?: ProxyTransport;
  signal?: AbortSignal;
}

function parsePort(value: string): number {
  if (!/^\d+$/.test(value)) {
    throw new ProxyError('CONFIG_INVALID', `invalid port ${JSON.stringify(value)}`);
  }
  const port = Number.parseInt(value, 10);
  if (port < 1 || port > 65535) {
    throw new ProxyError('CONFIG_INVALID', `port must be between 1 and 65535, got ${port}`);
  }
  return port;
}

/** Parse `host:port`, `[ipv6]:port`, `port`, or `host` with a default port. */
export function parseEndpoint(
  value: string,
  defaultHost = '127.0.0.1',
  defaultPort?: number,
): ProxyEndpointParts {
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    throw new ProxyError('CONFIG_INVALID', 'endpoint must not be empty');
  }
  if (trimmed.startsWith('[')) {
    const close = trimmed.indexOf(']');
    if (close < 0) {
      throw new ProxyError('CONFIG_INVALID', `invalid IPv6 endpoint ${JSON.stringify(value)}`);
    }
    const host = trimmed.slice(1, close);
    const rest = trimmed.slice(close + 1);
    if (rest.startsWith(':')) return { host, port: parsePort(rest.slice(1)) };
    if (defaultPort === undefined) {
      throw new ProxyError('CONFIG_INVALID', `endpoint ${JSON.stringify(value)} is missing a port`);
    }
    return { host, port: defaultPort };
  }
  const colon = trimmed.lastIndexOf(':');
  if (colon < 0) {
    if (/^\d+$/.test(trimmed)) return { host: defaultHost, port: parsePort(trimmed) };
    if (defaultPort === undefined) {
      throw new ProxyError('CONFIG_INVALID', `endpoint ${JSON.stringify(value)} is missing a port`);
    }
    return { host: trimmed, port: defaultPort };
  }
  const host = trimmed.slice(0, colon) || defaultHost;
  return { host, port: parsePort(trimmed.slice(colon + 1)) };
}

function absolute(baseDir: string, path: string): string {
  return isAbsolute(path) ? path : resolve(baseDir, path);
}

export async function buildProxyConfig(
  options: ProxyCommandOptions,
  baseDir = process.cwd(),
): Promise<ProxyConfig> {
  if (!options.config && !options.version) {
    throw new ProxyError(
      'CONFIG_INVALID',
      'proxy requires --config <file> or --version <minecraft-version>',
    );
  }
  let raw: unknown = {};
  if (options.config) {
    const loaded = await loadProxyConfigFile(options.config);
    raw = loaded.config;
  }

  const overrides: ProxyConfigOverrides = {};
  if (options.listen) {
    const listen = parseEndpoint(options.listen, '127.0.0.1', 25566);
    overrides.listen = { host: listen.host, port: listen.port };
  }
  if (options.target) {
    const target = parseEndpoint(options.target, '127.0.0.1', 25565);
    overrides.upstream = { host: target.host, port: target.port };
  }
  if (options.version) overrides.version = options.version;
  if (options.journal) {
    overrides.recording = { path: absolute(baseDir, options.journal) };
  }
  if (options.rules) {
    overrides.rulesFile = absolute(baseDir, options.rules);
  }
  if (options.recording === 'off') {
    overrides.recording = { ...overrides.recording, enabled: false };
  } else if (options.recording) {
    overrides.recording = {
      ...overrides.recording,
      enabled: true,
      mode: options.recording,
    };
  }
  if (options.redact) {
    overrides.recording = { ...overrides.recording, redaction: options.redact };
  }
  if (options.gzip !== undefined) {
    overrides.recording = { ...overrides.recording, gzip: options.gzip };
  }
  if (options.allowRemote !== undefined) {
    overrides.safety = { ...overrides.safety, allowRemoteListen: options.allowRemote };
  }
  if (options.maxSessions !== undefined) {
    overrides.safety = { ...overrides.safety, maxSessions: options.maxSessions };
  }

  const merged = mergeProxyConfig(raw, overrides);
  return parseProxyConfig(merged);
}

function createLogger(level: ProxyConfig['logging']['level'], io: CliIo): ProxyLogger {
  const rank: Record<string, number> = { debug: 0, info: 1, warn: 2, error: 3, silent: 4 };
  const threshold = rank[level] ?? 1;
  const prefix = (name: string): string => `[${name}]`;
  return {
    debug: threshold <= 0 ? (message) => io.out(prefix('debug') + ' ' + message) : undefined,
    info: threshold <= 1 ? (message) => io.out(prefix('info') + ' ' + message) : undefined,
    warn: threshold <= 2 ? (message) => io.err(prefix('warn') + ' ' + message) : undefined,
    error: threshold <= 3 ? (message) => io.err(prefix('error') + ' ' + message) : undefined,
  };
}

async function stopProxy(proxy: WindowProxy, io: CliIo): Promise<void> {
  io.out('[info] stopping proxy');
  await proxy.stop();
  io.out('[info] proxy stopped');
}

export async function proxyCommand(
  options: ProxyCommandOptions,
  io: CliIo,
  deps: ProxyCommandDeps = {},
): Promise<number> {
  let config: ProxyConfig;
  try {
    config = await buildProxyConfig(options);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    io.err(`error: ${message}`);
    return error instanceof ProxyError && error.code === 'CONFIG_INVALID' ? 2 : 1;
  }

  const proxy = new WindowProxy({
    config,
    transport: deps.transport,
    baseDir: options.config ? dirname(resolve(options.config)) : process.cwd(),
    log: createLogger(config.logging.level, io),
  });

  try {
    const endpoint = await proxy.start();
    io.out(
      `listening on ${endpoint.host}:${endpoint.port} -> ${config.upstream.host}:${config.upstream.port} (${config.version})`,
    );
    if (config.recording.enabled) {
      io.out(`recording to ${config.recording.path} (mode=${config.recording.mode})`);
    } else {
      io.out('recording disabled');
    }
  } catch (error) {
    io.err(`error: ${error instanceof Error ? error.message : String(error)}`);
    await proxy.stop().catch(() => undefined);
    return 1;
  }

  if (deps.signal) {
    if (!deps.signal.aborted) {
      await new Promise<void>((resolvePromise) => {
        deps.signal!.addEventListener('abort', () => resolvePromise(), { once: true });
      });
    }
  } else {
    await new Promise<void>((resolvePromise) => {
      const done = (): void => {
        process.removeListener('SIGINT', done);
        process.removeListener('SIGTERM', done);
        resolvePromise();
      };
      process.once('SIGINT', done);
      process.once('SIGTERM', done);
    });
  }

  await stopProxy(proxy, io);
  return 0;
}
