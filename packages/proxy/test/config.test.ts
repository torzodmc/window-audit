import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  loadProxyConfigFile,
  loadRulesFile,
  mergeProxyConfig,
  ProxyError,
  parseProxyConfig,
  resolveProxyPaths,
} from '../src/index.js';

const dirs: string[] = [];

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'wa-proxy-'));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('proxy config', () => {
  it('fills defaults for a minimal config', () => {
    const config = parseProxyConfig({ version: '1.21.4' });
    expect(config).toMatchObject({
      listen: { host: '127.0.0.1', port: 25566 },
      upstream: { host: '127.0.0.1', port: 25565, auth: 'offline', username: null },
      version: '1.21.4',
      recording: {
        enabled: true,
        mode: 'containers',
        path: 'journals',
        gzip: false,
        redaction: 'default',
        rotation: { maxBytes: 67108864, maxDurationMs: null },
      },
      inspection: { pendingTimeoutMs: 3000, prediction: 'packet', ignoreWindowTypes: [] },
      rulesFile: null,
      mutator: { script: null, maxClicksPerSecond: 20, requireSettled: false },
      logging: { level: 'info', pretty: true },
      safety: { allowRemoteListen: false, maxSessions: 8, journalBufferRecords: 100000 },
    });
  });

  it('rejects unknown keys, bad ports and unsupported versions', () => {
    expect(() => parseProxyConfig({ version: '1.21.4', nope: true })).toThrow(ProxyError);
    expect(() => parseProxyConfig({ version: '1.21.4', listen: { port: 70000 } })).toThrow(
      /listen.port/,
    );
    expect(() => parseProxyConfig({ version: '1.19.4' })).toThrow(/1.20\+/);
    expect(() =>
      parseProxyConfig({ version: '1.21.4', upstream: { auth: 'online-client' } }),
    ).toThrow(/not supported/);
  });

  it('refuses non-loopback listeners unless explicitly allowed', () => {
    expect(() => parseProxyConfig({ version: '1.21.4', listen: { host: '0.0.0.0' } })).toThrow(
      /non-loopback/,
    );
    const allowed = parseProxyConfig({
      version: '1.21.4',
      listen: { host: '0.0.0.0' },
      safety: { allowRemoteListen: true },
    });
    expect(allowed.listen.host).toBe('0.0.0.0');
  });

  it('merges CLI overrides without dropping nested defaults', () => {
    const merged = mergeProxyConfig(
      { version: '1.21.4', recording: { path: 'journals' } },
      {
        listen: { port: 30000 },
        recording: { gzip: true },
        rulesFile: 'rules.json',
      },
    );
    const config = parseProxyConfig(merged);
    expect(config.listen).toMatchObject({ host: '127.0.0.1', port: 30000 });
    expect(config.recording).toMatchObject({ path: 'journals', gzip: true });
    expect(config.rulesFile).toBe('rules.json');
  });

  it('resolves config-relative paths against the config directory', async () => {
    const dir = await tempDir();
    const path = join(dir, 'window-audit.config.json');
    await writeFile(
      path,
      JSON.stringify({
        version: '1.21.4',
        recording: { path: 'out' },
        rulesFile: 'rules.json',
        mutator: { script: 'scenario.mjs' },
      }),
      'utf8',
    );
    const loaded = await loadProxyConfigFile(path);
    expect(loaded.directory).toBe(resolve(dir));
    expect(loaded.config.recording.path).toBe(resolve(dir, 'out'));
    expect(loaded.config.rulesFile).toBe(resolve(dir, 'rules.json'));
    expect(loaded.config.mutator.script).toBe(resolve(dir, 'scenario.mjs'));

    const resolved = resolveProxyPaths(parseProxyConfig({ version: '1.20.4' }), dir);
    expect(resolved.recording.path).toBe(resolve(dir, 'journals'));
    expect(resolved.rulesFile).toBeNull();
  });

  it('reports unreadable and malformed config files', async () => {
    const dir = await tempDir();
    await expect(loadProxyConfigFile(join(dir, 'missing.json'))).rejects.toMatchObject({
      code: 'CONFIG_INVALID',
    });
    const bad = join(dir, 'bad.json');
    await writeFile(bad, '{not json', 'utf8');
    await expect(loadProxyConfigFile(bad)).rejects.toThrow(/invalid JSON/);
  });

  it('loads and validates rule files', async () => {
    const dir = await tempDir();
    const file = join(dir, 'rules.json');
    await writeFile(
      file,
      JSON.stringify({
        schema: 'window-audit.rules/1',
        rules: [
          {
            id: 'drop-items',
            match: { dir: 'clientbound', name: 'window_items' },
            actions: [{ type: 'drop' }],
          },
        ],
      }),
      'utf8',
    );
    const rules = await loadRulesFile(file);
    expect(rules).toHaveLength(1);
    expect(rules[0]?.id).toBe('drop-items');

    await expect(loadRulesFile(join(dir, 'missing.json'))).rejects.toMatchObject({
      code: 'RULES_LOAD_FAILED',
    });
    const invalid = join(dir, 'invalid.json');
    await writeFile(invalid, JSON.stringify({ schema: 'other', rules: [] }), 'utf8');
    await expect(loadRulesFile(invalid)).rejects.toThrow(/invalid rules file/);
  });
});
