import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { WindowAudit } from '@window-audit/core';
import { createJournalHeader, JournalWriter } from '@window-audit/journal';
import { Mutator, type Rule, type RuleApplyResult, RuleEngine } from '@window-audit/mutator';
import { resolveCapabilities } from '@window-audit/protocol';
import { loadRulesFile, type ProxyConfig, resolveFrom } from './config.js';
import { ProxyError, SessionError } from './errors.js';
import type { ProxyPacketMeta, ProxyPeer, ProxyServer, ProxyTransport } from './transport.js';

export interface ProxyLogger {
  debug?(message: string, detail?: unknown): void;
  info?(message: string, detail?: unknown): void;
  warn?(message: string, detail?: unknown): void;
  error?(message: string, detail?: unknown): void;
}

export interface WindowProxyOptions {
  config: ProxyConfig;
  /** Base directory for relative rules/script paths. */
  baseDir?: string;
  transport?: ProxyTransport;
  rules?: Rule[];
  log?: ProxyLogger;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  onSession?: (session: ProxySessionInfo) => void;
}

export type ProxySessionState = 'login' | 'play' | 'closing' | 'closed';

export interface ProxySessionInfo {
  id: number;
  username: string | null;
  remote: string | null;
  startedAt: number;
  version: string;
  state: ProxySessionState;
  journalPath: string | null;
}

export interface ProxyEndpoint {
  host: string;
  port: number;
}

const CONTAINER_PACKETS = new Set([
  'open_window',
  'close_window',
  'window_items',
  'set_slot',
  'craft_progress_bar',
  'window_click',
  'set_creative_slot',
]);

const LEVEL_ORDER: Record<string, number> = { debug: 0, info: 1, warn: 2, error: 3, silent: 4 };

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

export async function loadProtocolTransport(): Promise<ProxyTransport> {
  const loaded = (await import('minecraft-protocol')) as unknown as {
    default?: {
      createServer(options: Record<string, unknown>): ProxyServer;
      createClient(options: Record<string, unknown>): ProxyPeer;
    };
    createServer?: ProxyTransport['createServer'];
    createClient?: ProxyTransport['createClient'];
  };
  const mc = loaded.default ?? loaded;
  if (typeof mc.createServer !== 'function' || typeof mc.createClient !== 'function') {
    throw new ProxyError(
      'LISTEN_FAILED',
      'minecraft-protocol did not expose createServer/createClient',
    );
  }
  return {
    createServer: (options) => mc.createServer!(options),
    createClient: (options) => mc.createClient!(options),
  };
}

interface Session {
  info: ProxySessionInfo;
  client: ProxyPeer;
  target: ProxyPeer | null;
  state: ProxySessionState;
  startedAt: number;
  seq: number;
  lastJournalT: number;
  audit: WindowAudit | null;
  mutator: Mutator | null;
  writer: JournalWriter | null;
  engine: RuleEngine;
  chain: Record<'clientbound' | 'serverbound', Promise<void>>;
  closePromise: Promise<void> | null;
  clientEnded: boolean;
  targetEnded: boolean;
  journalBuffered: number;
  overflowed: boolean;
  flushing: Promise<void> | null;
  scriptStarted: boolean;
}

/**
 * Recording proxy for window audit sessions. Taps record raw packets before
 * rules/forwarding; one audit, journal writer, rule engine and mutator per
 * client session.
 */
export class WindowProxy {
  private readonly options: WindowProxyOptions;
  private readonly config: ProxyConfig;
  private readonly baseDir: string;
  private readonly log: Required<ProxyLogger>;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly sessionsById = new Map<number, Session>();
  private readonly history: ProxySessionInfo[] = [];
  private nextSessionId = 0;
  private server: ProxyServer | null = null;
  private transport: ProxyTransport | null = null;
  private rules: Rule[] = [];
  private started = false;
  private endpoint: ProxyEndpoint | null = null;

  constructor(options: WindowProxyOptions) {
    this.options = options;
    this.config = options.config;
    this.baseDir = options.baseDir ?? process.cwd();
    const sink = options.log ?? {};
    const threshold = LEVEL_ORDER[this.config.logging.level] ?? 1;
    const make =
      (level: keyof ProxyLogger, rank: number) =>
      (message: string, detail?: unknown): void => {
        if (rank < threshold) return;
        sink[level]?.(message, detail);
      };
    this.log = {
      debug: make('debug', 0),
      info: make('info', 1),
      warn: make('warn', 2),
      error: make('error', 3),
    };
    this.now = options.now ?? (() => Date.now());
    this.sleep = options.sleep ?? defaultSleep;
  }

  async start(): Promise<ProxyEndpoint> {
    if (this.started) throw new ProxyError('ALREADY_STARTED', 'proxy is already running');
    const { config } = this;

    if (config.upstream.auth === 'microsoft' && this.microsoftUsername() === null) {
      throw new ProxyError(
        'AUTH_REQUIRED',
        'upstream.auth is "microsoft" but no username was configured; set upstream.username or WINDOW_AUDIT_MSA_USERNAME',
      );
    }

    this.transport = this.options.transport ?? (await loadProtocolTransport());
    if (this.options.rules) {
      this.rules = this.options.rules;
    } else if (config.rulesFile) {
      this.rules = await loadRulesFile(config.rulesFile);
    }
    const transport = this.transport;

    const server = transport.createServer({
      host: config.listen.host,
      port: config.listen.port,
      version: config.version,
      'online-mode': false,
      keepAlive: false,
      motd: 'window-audit recording proxy',
      maxPlayers: config.safety.maxSessions,
    });
    this.server = server;

    server.on('login', (client) => this.handleLogin(client));
    server.on('playerJoin', (client) => this.handlePlayerJoin(client));
    server.on('error', (error) => {
      this.log.error(`listener error: ${error.message}`, error);
    });

    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        reject(new ProxyError('LISTEN_FAILED', 'timed out waiting for proxy listener'));
      }, 10_000);
      const done = (): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      };
      const failed = (error: Error): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(new ProxyError('LISTEN_FAILED', `proxy listener failed: ${error.message}`, error));
      };
      server.once('listening', done);
      server.once('error', failed);
    });

    this.started = true;
    // minecraft-protocol does not expose `.port`; read the bound socket so an
    // ephemeral (`listen.port: 0`) proxy reports its real port instead of 0.
    const address = server.socketServer?.address();
    const boundPort =
      typeof address === 'object' && address !== null
        ? address.port
        : (server.port ?? config.listen.port);
    if (!Number.isInteger(boundPort) || boundPort <= 0) {
      this.started = false;
      await this.closeServer(server);
      this.server = null;
      throw new ProxyError('LISTEN_FAILED', 'proxy listener did not report a bound port');
    }
    this.endpoint = { host: config.listen.host, port: boundPort };
    this.log.info(`listening on ${config.listen.host}:${boundPort} for ${config.version}`);
    return this.endpoint;
  }

  async stop(): Promise<void> {
    if (!this.started) return;
    this.started = false;

    // Close sessions before the listener. server.close() waits for open client
    // sockets, so closing it first deadlocks whenever a client is still
    // attached (for example after a failed login).
    await this.closeAllSessions('proxy-stop', 5_000);

    const server = this.server;
    this.server = null;
    if (server) await this.closeServer(server);

    // A client may have completed login while the listener was closing.
    await this.closeAllSessions('proxy-stop', 2_000);
    this.endpoint = null;
  }

  /** Close the listener, but never let a stuck socket block shutdown. */
  private async closeServer(server: ProxyServer): Promise<void> {
    await new Promise<void>((resolve) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const finish = (): void => {
        if (settled) return;
        settled = true;
        if (timer !== undefined) clearTimeout(timer);
        resolve();
      };
      timer = setTimeout(finish, 5_000);
      try {
        server.close(finish);
      } catch {
        finish();
      }
    });
  }

  /** Close every live session, but never let a stuck flush block shutdown. */
  private async closeAllSessions(reason: string, timeoutMs: number): Promise<void> {
    const sessions = [...this.sessionsById.values()];
    if (sessions.length === 0) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      Promise.allSettled(sessions.map((session) => this.closeSession(session, reason))).then(
        () => undefined,
      ),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
      }),
    ]);
    if (timer !== undefined) clearTimeout(timer);
  }

  sessions(): ProxySessionInfo[] {
    return [...this.sessionsById.values()].map((session) => ({ ...session.info }));
  }

  historySessions(): ProxySessionInfo[] {
    return this.history.map((info) => ({ ...info }));
  }

  get address(): ProxyEndpoint | null {
    return this.endpoint;
  }

  private microsoftUsername(): string | null {
    const configured = this.config.upstream.username;
    const env = process.env.WINDOW_AUDIT_MSA_USERNAME ?? process.env.MC_USERNAME ?? null;
    return configured ?? (env && env.length > 0 ? env : null);
  }

  private handleLogin(client: ProxyPeer): void {
    if (this.sessionsById.size >= this.config.safety.maxSessions) {
      this.log.warn('rejecting client: proxy session limit reached');
      try {
        client.end('proxy session limit reached');
      } catch {
        // already closed
      }
      return;
    }

    const id = ++this.nextSessionId;
    const username = client.username ?? null;
    const remote = socketLabel(client);
    const startedAt = this.now();
    const engine = new RuleEngine(this.rules);

    const writer = this.createWriter(id, username, remote, client, startedAt);
    const info: ProxySessionInfo = {
      id,
      username,
      remote,
      startedAt,
      version: this.config.version,
      state: 'login',
      journalPath: writer ? writer.path : null,
    };
    const session: Session = {
      info,
      client,
      target: null,
      state: 'login',
      startedAt,
      seq: writer ? 1 : 0,
      lastJournalT: 0,
      audit: null,
      mutator: null,
      writer,
      engine,
      chain: { clientbound: Promise.resolve(), serverbound: Promise.resolve() },
      closePromise: null,
      clientEnded: false,
      targetEnded: false,
      journalBuffered: 0,
      overflowed: false,
      flushing: null,
      scriptStarted: false,
    };
    this.sessionsById.set(id, session);
    this.history.push(info);
    this.options.onSession?.({ ...info });

    if (writer) {
      try {
        writer.writeSession(
          'open',
          {
            proxy: '@window-audit/proxy',
            version: this.config.version,
            upstream: { host: this.config.upstream.host, port: this.config.upstream.port },
          },
          { seq: 1, t: 0 },
        );
      } catch (error) {
        this.failSession(session, error);
        return;
      }
    }

    client.on('packet', (data, meta) => this.handlePacket(session, 'serverbound', data, meta));
    client.on('end', (reason?: string) => {
      session.clientEnded = true;
      void this.closeSession(session, reason ?? 'client-end');
    });
    client.on('close', () => {
      session.clientEnded = true;
      void this.closeSession(session, 'client-end');
    });
    client.on('error', (error) => {
      this.log.error(`client error: ${error.message}`, error);
      this.failSession(session, error);
    });

    this.log.info(`session ${id} login: ${username ?? '<unknown>'} from ${remote ?? '<unknown>'}`);
  }

  private handlePlayerJoin(client: ProxyPeer): void {
    const session = [...this.sessionsById.values()].find((entry) => entry.client === client);
    if (!session || session.target) return;
    if (session.state === 'closing' || session.state === 'closed') return;
    if (!this.transport) return;

    const upstream = this.config.upstream;
    const isMicrosoft = upstream.auth === 'microsoft';
    const username = isMicrosoft ? this.microsoftUsername() : (client.username ?? 'AuditBot');
    const options: Record<string, unknown> = {
      host: upstream.host,
      port: upstream.port,
      version: this.config.version,
      username,
      auth: isMicrosoft ? 'microsoft' : 'offline',
      keepAlive: false,
      hideErrors: true,
    };
    if (isMicrosoft) {
      options.onMsaCode = (code: { user_code?: string; verification_uri?: string }) => {
        this.log.info(
          `Microsoft sign-in required: ${code.verification_uri ?? 'https://microsoft.com/link'} code ${code.user_code ?? '?'}`,
        );
      };
    }

    let target: ProxyPeer;
    try {
      target = this.transport.createClient(options);
    } catch (error) {
      this.failSession(
        session,
        new SessionError(
          `cannot connect upstream: ${error instanceof Error ? error.message : String(error)}`,
          error,
        ),
      );
      return;
    }
    session.target = target;
    session.info.state = 'play';
    session.state = 'play';
    this.log.info(
      `session ${session.info.id} connecting upstream ${upstream.host}:${upstream.port}`,
    );

    target.on('packet', (data, meta) => this.handlePacket(session, 'clientbound', data, meta));
    target.on('end', (reason?: string) => {
      session.targetEnded = true;
      void this.closeSession(session, reason ?? 'upstream-end');
    });
    target.on('close', () => {
      session.targetEnded = true;
      void this.closeSession(session, 'upstream-end');
    });
    target.on('error', (error) => {
      this.log.error(`upstream error: ${error.message}`, error);
      this.failSession(session, error);
    });
  }

  private handlePacket(
    session: Session,
    dir: 'clientbound' | 'serverbound',
    data: unknown,
    meta: ProxyPacketMeta,
  ): void {
    if (session.state === 'closing' || session.state === 'closed') return;
    if (!meta || meta.state !== 'play') return;
    const target = session.target;
    if (!target || session.client.state !== 'play' || target.state !== 'play') return;

    const absoluteT = this.now();
    const seq = ++session.seq;
    const relativeT = this.relativeT(session, absoluteT);
    const record = this.config.recording.mode === 'all' || CONTAINER_PACKETS.has(meta.name);

    if (record && session.writer) {
      this.writeJournal(session, (writer) =>
        writer.writePacket(dir, meta.name, data, { seq, t: relativeT }),
      );
    }

    const audit = this.ensureAudit(session);
    if (audit) {
      try {
        audit.ingestRaw(meta.name, data, { dir, seq, t: absoluteT });
      } catch (error) {
        this.failSession(session, error);
        return;
      }
    }

    let result: RuleApplyResult;
    try {
      result = session.engine.apply({
        dir,
        name: meta.name,
        data,
        seq,
        audit: audit ?? undefined,
        session: session.info.id,
      });
    } catch (error) {
      this.failSession(session, error);
      return;
    }

    for (const marker of result.markers) {
      this.writeJournal(session, (writer) =>
        writer.writeMarker(marker.label, marker.data, {
          seq: ++session.seq,
          t: this.relativeT(session, this.now()),
        }),
      );
    }
    for (const injection of result.injections) {
      this.writeJournal(session, (writer) =>
        writer.writeMarker(
          'inject',
          { dir: injection.dir, name: injection.name, data: injection.data },
          { seq: ++session.seq, t: this.relativeT(session, this.now()) },
        ),
      );
    }

    if (result.drop) return;
    const peer = (destination: 'clientbound' | 'serverbound'): ProxyPeer | null =>
      destination === 'clientbound' ? session.client : session.target;
    const writes: Array<{ peer: ProxyPeer; name: string; data: unknown }> = [
      { peer: peer(dir)!, name: meta.name, data: result.data },
      ...result.injections.map((injection) => ({
        peer: peer(injection.dir)!,
        name: injection.name,
        data: injection.data,
      })),
    ];
    this.enqueue(session, dir, async () => {
      if (result.delayMs > 0) await this.sleep(result.delayMs);
      if (session.state === 'closing' || session.state === 'closed') return;
      for (const write of writes) {
        write.peer.write(write.name, write.data);
      }
    });
  }

  private ensureAudit(session: Session): WindowAudit | null {
    if (session.audit) return session.audit;
    if (session.state === 'closing' || session.state === 'closed') return null;
    let audit: WindowAudit;
    try {
      audit = new WindowAudit({
        version: this.config.version,
        pendingTimeoutMs: this.config.inspection.pendingTimeoutMs,
        prediction: this.config.inspection.prediction,
        ignoreWindowTypes: this.config.inspection.ignoreWindowTypes,
        logger: {
          debug: (message, detail) => this.log.debug(message, detail),
          warn: (message, detail) => this.log.warn(message, detail),
          error: (message, detail) => this.log.error(message, detail),
        },
      });
    } catch (error) {
      this.failSession(session, error);
      return null;
    }
    session.audit = audit;
    const target = session.target;
    const mutator = new Mutator({
      audit,
      maxClicksPerSecond: this.config.mutator.maxClicksPerSecond,
      requireSettled: this.config.mutator.requireSettled,
      sendToServer: (name, data) => {
        if (session.state === 'closing' || session.state === 'closed') return;
        target?.write(name, data);
      },
    });
    session.mutator = mutator;
    this.log.debug(`session ${session.info.id}: analyzer ready`);
    this.runScript(session, audit, mutator);
    return audit;
  }

  private runScript(session: Session, audit: WindowAudit, mutator: Mutator): void {
    if (session.scriptStarted || !this.config.mutator.script) return;
    session.scriptStarted = true;
    const scriptPath = resolveFrom(this.baseDir, this.config.mutator.script);
    invokeScript(scriptPath, {
      mutator,
      audit,
      config: this.config,
      log: {
        debug: (message: string, detail?: unknown) => this.log.debug(`[script] ${message}`, detail),
        info: (message: string, detail?: unknown) => this.log.info(`[script] ${message}`, detail),
        warn: (message: string, detail?: unknown) => this.log.warn(`[script] ${message}`, detail),
        error: (message: string, detail?: unknown) => this.log.error(`[script] ${message}`, detail),
      },
    }).catch((error) => this.failSession(session, error));
  }

  private createWriter(
    id: number,
    username: string | null,
    remote: string | null,
    client: ProxyPeer,
    startedAt: number,
  ): JournalWriter | null {
    if (!this.config.recording.enabled) return null;
    const { recording } = this.config;
    const stamp = new Date(startedAt).toISOString().replace(/[:.]/g, '-');
    const slug = (username ?? 'session').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 32);
    const path = join(recording.path, `${stamp}-${slug}-${id}`);
    const capabilities = resolveCapabilities(this.config.version);
    try {
      return new JournalWriter({
        path,
        gzip: recording.gzip,
        redaction: recording.redaction,
        rotation: {
          maxBytes: recording.rotation.maxBytes ?? undefined,
          maxDurationMs: recording.rotation.maxDurationMs ?? undefined,
        },
        header: createJournalHeader({
          minecraftVersion: capabilities.minecraftVersion,
          requestedVersion: this.config.version,
          protocolVersion: capabilities.protocolVersion,
          generator: { name: '@window-audit/proxy', version: '0.1.0' },
          direction: 'both',
          recording: recording.mode,
          connection: {
            remote,
            local: socketLabel(client, true),
            username,
          },
          redaction: { level: recording.redaction, fields: [] },
          time: { unit: 'ms', origin: 'session-start', epochMs: startedAt },
          notes: `proxy session ${id}`,
        }),
      });
    } catch (error) {
      this.log.error(
        `session ${id}: cannot open journal: ${error instanceof Error ? error.message : String(error)}`,
      );
      return null;
    }
  }

  private writeJournal(session: Session, write: (writer: JournalWriter) => void): void {
    const writer = session.writer;
    if (!writer || session.state === 'closing' || session.state === 'closed') return;
    if (session.journalBuffered >= this.config.safety.journalBufferRecords) {
      if (!session.overflowed) {
        session.overflowed = true;
        this.log.warn(
          `session ${session.info.id}: journal buffer limit reached; recording is incomplete`,
        );
      }
      return;
    }
    try {
      write(writer);
      session.journalBuffered += 1;
      if (session.journalBuffered >= 128) this.scheduleFlush(session);
    } catch (error) {
      this.failSession(session, error);
    }
  }

  private scheduleFlush(session: Session): void {
    if (session.flushing) return;
    const writer = session.writer;
    if (!writer) return;
    session.flushing = writer
      .flush()
      .then(() => {
        session.journalBuffered = 0;
        if (session.overflowed && session.state !== 'closed' && session.writer) {
          session.overflowed = false;
          try {
            session.writer.writeMarker(
              'journal-overflow',
              { note: 'recording incomplete; buffer limit was reached' },
              { seq: ++session.seq, t: this.relativeT(session, this.now()) },
            );
          } catch {
            // writer is closing
          }
        }
      })
      .catch((error) => {
        this.failSession(session, error);
      })
      .finally(() => {
        session.flushing = null;
      });
  }

  private relativeT(session: Session, absoluteT: number): number {
    session.lastJournalT = Math.max(session.lastJournalT, absoluteT - session.startedAt);
    return session.lastJournalT;
  }

  private enqueue(
    session: Session,
    dir: 'clientbound' | 'serverbound',
    task: () => Promise<void>,
  ): void {
    const next = session.chain[dir].then(task).catch((error) => {
      this.failSession(session, error);
    });
    session.chain[dir] = next;
  }

  private failSession(session: Session, error: unknown): void {
    const message = error instanceof Error ? error.message : String(error);
    this.log.error(`session ${session.info.id}: ${message}`, error);
    void this.closeSession(session, 'session-error', error);
  }

  private closeSession(session: Session, reason: string, error?: unknown): Promise<void> {
    if (session.closePromise) return session.closePromise;
    session.state = 'closing';
    session.info.state = 'closing';
    session.closePromise = (async () => {
      const writer = session.writer;
      if (writer) {
        try {
          if (error !== undefined) {
            writer.writeSession(
              'error',
              {
                reason,
                message: error instanceof Error ? error.message : String(error),
              },
              { seq: ++session.seq, t: this.relativeT(session, this.now()) },
            );
          }
          writer.writeSession(
            'close',
            { reason },
            { seq: ++session.seq, t: this.relativeT(session, this.now()) },
          );
        } catch (writeError) {
          this.log.warn(
            `session ${session.info.id}: cannot write close record: ${
              writeError instanceof Error ? writeError.message : String(writeError)
            }`,
          );
        }
        try {
          await writer.flush();
          await writer.close();
        } catch (closeError) {
          this.log.warn(
            `session ${session.info.id}: journal close failed: ${
              closeError instanceof Error ? closeError.message : String(closeError)
            }`,
          );
        }
      }

      try {
        session.audit?.end(error === undefined ? reason : 'session-error');
      } catch {
        // audit already ended
      }

      if (!session.clientEnded) {
        session.clientEnded = true;
        try {
          session.client.end(reason);
        } catch {
          // already closed
        }
      }
      if (session.target && !session.targetEnded) {
        session.targetEnded = true;
        try {
          session.target.end(reason);
        } catch {
          // already closed
        }
      }

      session.state = 'closed';
      session.info.state = 'closed';
      this.sessionsById.delete(session.info.id);
      this.log.info(`session ${session.info.id} closed (${reason})`);
    })();
    return session.closePromise;
  }
}

function socketLabel(client: ProxyPeer, local = false): string | null {
  const socket = client.socket;
  if (!socket) return null;
  const address = local ? socket.localAddress : socket.remoteAddress;
  const port = local ? socket.localPort : socket.remotePort;
  if (!address) return null;
  return port === undefined ? address : `${address}:${port}`;
}

interface ScriptContext {
  mutator: Mutator;
  audit: WindowAudit;
  config: ProxyConfig;
  log: Required<ProxyLogger>;
}

async function invokeScript(path: string, context: ScriptContext): Promise<void> {
  let loaded: { default?: unknown };
  try {
    loaded = (await import(pathToFileURL(path).href)) as { default?: unknown };
  } catch (error) {
    throw new ProxyError(
      'SCRIPT_LOAD_FAILED',
      `cannot load mutator script ${path}: ${error instanceof Error ? error.message : String(error)}`,
      error,
    );
  }
  const setup = loaded.default;
  if (typeof setup !== 'function') {
    throw new ProxyError(
      'SCRIPT_LOAD_FAILED',
      `mutator script ${path} must default-export a setup function`,
    );
  }
  await (setup as (context: ScriptContext) => unknown)(context);
}
