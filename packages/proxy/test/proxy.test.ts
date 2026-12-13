import { EventEmitter } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readJournal } from '@window-audit/journal';
import type { Rule } from '@window-audit/mutator';
import { afterEach, describe, expect, it } from 'vitest';
import {
  type ProxyPacketMeta,
  type ProxyPeer,
  type ProxyServer,
  type ProxyTransport,
  parseProxyConfig,
  WindowProxy,
} from '../src/index.js';

const dirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'wa-proxy-run-'));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

class FakePeer extends EventEmitter {
  username?: string;
  state = 'login';
  socket = {
    remoteAddress: '127.0.0.1',
    remotePort: 50000,
    localAddress: '127.0.0.1',
    localPort: 25566,
  };
  writes: Array<{ name: string; data: unknown }> = [];
  ended = false;
  endReason?: string;

  constructor(username?: string) {
    super();
    this.username = username;
  }

  write(name: string, data: unknown): void {
    this.writes.push({ name, data });
  }

  end(reason?: string): void {
    if (this.ended) return;
    this.ended = true;
    this.endReason = reason;
    this.emit('end', reason);
  }

  packet(data: unknown, meta: ProxyPacketMeta): void {
    this.emit('packet', data, meta);
  }
}

class FakeServer extends EventEmitter {
  port = 25566;
  closed = false;
  clients: FakePeer[] = [];

  close(callback?: () => void): void {
    this.closed = true;
    callback?.();
  }
}

class FakeTransport implements ProxyTransport {
  readonly servers: FakeServer[] = [];
  readonly targets: FakePeer[] = [];

  createServer(options: Record<string, unknown>): ProxyServer {
    const server = new FakeServer();
    server.port = typeof options.port === 'number' && options.port > 0 ? options.port : 25566;
    this.servers.push(server);
    process.nextTick(() => server.emit('listening'));
    return server as unknown as ProxyServer;
  }

  createClient(options: Record<string, unknown>): ProxyPeer {
    const peer = new FakePeer(typeof options.username === 'string' ? options.username : undefined);
    peer.state = 'login';
    this.targets.push(peer);
    return peer as unknown as ProxyPeer;
  }

  get server(): FakeServer {
    const server = this.servers.at(-1);
    if (!server) throw new Error('no fake server');
    return server;
  }
}

/** Emulates a real listener bound to an ephemeral port. */
class EphemeralTransport extends FakeTransport {
  override createServer(options: Record<string, unknown>): ProxyServer {
    const server = super.createServer(options) as ProxyServer & {
      socketServer: { address(): { port: number } };
    };
    server.socketServer = { address: () => ({ port: 43210 }) };
    return server;
  }
}

const empty = { itemCount: 0 };
const stone = { itemCount: 64, itemId: 1 };
const nbtTitle = (text: string) => ({
  type: 'compound',
  name: '',
  value: { text: { type: 'string', value: text } },
});
const openPacket = {
  windowId: 2,
  inventoryType: 2,
  windowTitle: nbtTitle('Chest'),
};
const contentPacket = (stateId: number, slots: unknown[] = new Array(63).fill(empty)) => ({
  windowId: 2,
  stateId,
  items: slots,
  carriedItem: empty,
});
const clickPacket = (
  slot: number,
  changedSlots: Array<{ location: number; item: unknown }> = [],
) => ({
  windowId: 2,
  stateId: 0,
  slot,
  mouseButton: 0,
  mode: 0,
  changedSlots,
  cursorItem: empty,
});

async function settle(ms = 25): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

async function makeProxy(
  options: {
    recording?: boolean;
    mode?: 'containers' | 'all';
    rules?: Rule[];
    maxSessions?: number;
    version?: string;
  } = {},
): Promise<{
  proxy: WindowProxy;
  transport: FakeTransport;
  server: FakeServer;
  journalPath: string;
  config: ReturnType<typeof parseProxyConfig>;
}> {
  const dir = await tempDir();
  const config = parseProxyConfig({
    version: options.version ?? '1.21.4',
    recording: {
      enabled: options.recording ?? true,
      mode: options.mode ?? 'containers',
      path: dir,
      redaction: 'none',
    },
    safety: { maxSessions: options.maxSessions ?? 4 },
  });
  const transport = new FakeTransport();
  const proxy = new WindowProxy({ config, transport, rules: options.rules ?? [] });
  cleanups.push(async () => {
    await proxy.stop();
  });
  await proxy.start();
  return { proxy, transport, server: transport.server, journalPath: dir, config };
}

function connect(
  server: FakeServer,
  transport: FakeTransport,
  username: string,
): { client: FakePeer; target: FakePeer } {
  const client = new FakePeer(username);
  server.emit('login', client);
  server.emit('playerJoin', client);
  client.state = 'play';
  const target = transport.targets.at(-1);
  if (!target) throw new Error('target was not created');
  target.state = 'play';
  return { client, target };
}

const packetMeta = (name: string): ProxyPacketMeta => ({ name, state: 'play' });

describe('proxy forwarding and recording', () => {
  it('reports the bound port when listening on an ephemeral port', async () => {
    const dir = await tempDir();
    const config = parseProxyConfig({
      version: '1.21.4',
      listen: { host: '127.0.0.1', port: 0 },
      recording: { enabled: false, mode: 'containers', path: dir, redaction: 'none' },
      logging: { level: 'silent' },
    });
    const transport = new EphemeralTransport();
    const proxy = new WindowProxy({ config, transport, rules: [] });
    cleanups.push(async () => proxy.stop());

    const endpoint = await proxy.start();
    expect(endpoint.port).toBe(43210);
    expect(proxy.address?.port).toBe(43210);
  });

  it('records container packets before forwarding and analyzes clicks', async () => {
    const { proxy, transport, server } = await makeProxy();
    const { client, target } = connect(server, transport, 'AuditBot');
    target.packet(openPacket, packetMeta('open_window'));
    target.packet(contentPacket(0, [empty, empty, stone]), packetMeta('window_items'));
    target.packet({}, packetMeta('keep_alive'));
    client.packet(clickPacket(13), packetMeta('window_click'));
    await settle();

    expect(client.writes.map((entry) => entry.name)).toEqual([
      'open_window',
      'window_items',
      'keep_alive',
    ]);
    expect(target.writes.map((entry) => entry.name)).toEqual(['window_click']);

    client.end('test-done');
    await proxy.stop();

    expect(proxy.sessions()).toEqual([]);
    const info = proxy.historySessions()[0]!;
    expect(info.state).toBe('closed');
    expect(info.journalPath).toBeTruthy();
    const journal = await readJournal(info.journalPath!);
    expect(journal.header.minecraftVersion).toBe('1.21.4');
    expect(journal.header.recording).toBe('containers');
    expect(journal.header.connection.username).toBe('AuditBot');
    expect(journal.header.redaction.level).toBe('none');
    expect(journal.header.time.epochMs).toBeTypeOf('number');
    const names = journal.records
      .filter((record) => record.type === 'packet')
      .map((record) => (record.type === 'packet' ? record.name : ''));
    expect(names).toEqual(['open_window', 'window_items', 'window_click']);
    const actions = journal.records
      .filter((record) => record.type === 'session')
      .map((record) => (record.type === 'session' ? record.action : ''));
    expect(actions).toEqual(['open', 'close']);
    const click = journal.records.find(
      (record) => record.type === 'packet' && record.name === 'window_click',
    );
    expect(click).toMatchObject({ dir: 'serverbound' });
  });

  it('records keep-alives in all mode', async () => {
    const { proxy, transport, server } = await makeProxy({ mode: 'all' });
    const { target } = connect(server, transport, 'AllBot');
    target.packet(openPacket, packetMeta('open_window'));
    target.packet({}, packetMeta('keep_alive'));
    await settle();
    const path = proxy.historySessions()[0]!.journalPath!;
    await proxy.stop();
    const journal = await readJournal(path);
    const names = journal.records
      .filter((record) => record.type === 'packet')
      .map((record) => (record.type === 'packet' ? record.name : ''));
    expect(names).toEqual(['open_window', 'keep_alive']);
  });
});

describe('proxy rules and lifecycle', () => {
  it('applies delayed and dropped rules while preserving order', async () => {
    const rules: Rule[] = [
      {
        id: 'delay-open',
        match: { dir: 'clientbound', name: 'open_window' },
        actions: [{ type: 'delay', ms: 30 }],
      },
      {
        id: 'drop-items',
        match: { dir: 'clientbound', name: 'window_items' },
        actions: [{ type: 'drop' }],
      },
    ];
    const { transport, server } = await makeProxy({ recording: false, rules });
    const { client, target } = connect(server, transport, 'RuleBot');
    target.packet(openPacket, packetMeta('open_window'));
    target.packet(contentPacket(0), packetMeta('window_items'));
    target.packet({ windowId: 2, stateId: 1, slot: 13, item: empty }, packetMeta('set_slot'));
    await settle(80);
    expect(client.writes.map((entry) => entry.name)).toEqual(['open_window', 'set_slot']);
  });

  it('writes inject markers and forwards injected packets once', async () => {
    const rules: Rule[] = [
      {
        id: 'notify',
        match: { dir: 'serverbound', name: 'window_click' },
        actions: [
          { type: 'marker', label: 'saw-click' },
          { type: 'inject', dir: 'clientbound', name: 'system_chat', data: { content: 'hi' } },
        ],
      },
    ];
    const { proxy, transport, server } = await makeProxy({ rules });
    const { client, target } = connect(server, transport, 'InjectBot');
    client.packet(clickPacket(13), packetMeta('window_click'));
    await settle();
    expect(target.writes.map((entry) => entry.name)).toEqual(['window_click']);
    expect(client.writes).toEqual([{ name: 'system_chat', data: { content: 'hi' } }]);
    const path = proxy.historySessions()[0]!.journalPath!;
    await proxy.stop();
    const journal = await readJournal(path);
    expect(
      journal.records.some((record) => record.type === 'marker' && record.label === 'inject'),
    ).toBe(true);
    expect(
      journal.records.some((record) => record.type === 'packet' && record.name === 'system_chat'),
    ).toBe(false);
  });

  it('propagates closes in both directions', async () => {
    const { proxy, transport, server } = await makeProxy({ recording: false });
    const { client, target } = connect(server, transport, 'CloseBot');
    client.end('client-left');
    await settle();
    expect(target.ended).toBe(true);
    expect(target.endReason).toBe('client-left');
    expect(proxy.sessions()).toEqual([]);
    await proxy.stop();

    const second = await makeProxy({ recording: false });
    const pair = connect(second.server, second.transport, 'CloseBot2');
    pair.target.end('upstream-left');
    await settle();
    expect(pair.client.ended).toBe(true);
    expect(pair.client.endReason).toBe('upstream-left');
    await second.proxy.stop();
  });

  it('keeps concurrent sessions isolated', async () => {
    const { proxy, transport, server } = await makeProxy();
    const first = connect(server, transport, 'FirstBot');
    const second = connect(server, transport, 'SecondBot');
    expect(proxy.sessions()).toHaveLength(2);
    first.target.packet(openPacket, packetMeta('open_window'));
    second.target.packet(openPacket, packetMeta('open_window'));
    first.client.packet(clickPacket(1), packetMeta('window_click'));
    second.client.packet(clickPacket(2), packetMeta('window_click'));
    await settle();
    expect(first.target.writes).toHaveLength(1);
    expect(second.target.writes).toHaveLength(1);
    expect(first.target.writes[0]!.data).toMatchObject({ slot: 1 });
    expect(second.target.writes[0]!.data).toMatchObject({ slot: 2 });
    const journals = proxy.historySessions().map((info) => info.journalPath);
    expect(new Set(journals).size).toBe(2);
    first.client.end();
    second.client.end();
    await proxy.stop();
    expect(proxy.sessions()).toEqual([]);
  });

  it('enforces the session limit and records proxy-stop closes', async () => {
    const { proxy, transport, server } = await makeProxy({ maxSessions: 1 });
    const first = connect(server, transport, 'One');
    const rejected = new FakePeer('Two');
    server.emit('login', rejected);
    expect(rejected.ended).toBe(true);
    expect(proxy.sessions()).toHaveLength(1);
    await proxy.stop();
    expect(first.target.ended).toBe(true);
    expect(proxy.historySessions()[0]!.state).toBe('closed');
  });

  it('preflights Microsoft auth without a username', async () => {
    const previous = process.env.WINDOW_AUDIT_MSA_USERNAME;
    const previousMc = process.env.MC_USERNAME;
    delete process.env.WINDOW_AUDIT_MSA_USERNAME;
    delete process.env.MC_USERNAME;
    try {
      const config = parseProxyConfig({
        version: '1.21.4',
        upstream: { auth: 'microsoft' },
        recording: { enabled: false },
      });
      const proxy = new WindowProxy({ config, transport: new FakeTransport() });
      await expect(proxy.start()).rejects.toMatchObject({ code: 'AUTH_REQUIRED' });
    } finally {
      if (previous !== undefined) process.env.WINDOW_AUDIT_MSA_USERNAME = previous;
      if (previousMc !== undefined) process.env.MC_USERNAME = previousMc;
    }
  });
});
