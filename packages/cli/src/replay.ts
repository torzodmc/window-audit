import { VirtualClock, WindowAudit } from '@window-audit/core';
import { type JournalRecord, readJournal, stableStringify } from '@window-audit/journal';
import { Mutator, type Rule, RuleEngine } from '@window-audit/mutator';
import {
  type ItemStack,
  type NormalizedClick,
  normalizePacket,
  type ProtocolCapabilities,
  resolveCapabilities,
} from '@window-audit/protocol';
import {
  loadProtocolTransport,
  loadRulesFile,
  type ProxyPeer,
  type ProxyTransport,
} from '@window-audit/proxy';
import type { CliIo } from './inspect.js';
import { resolveJournalInput } from './paths.js';

export interface ReplayAction {
  seq: number;
  t: number;
  click: {
    windowId: number;
    slot: number;
    button: number;
    mode: number;
  };
  expected: {
    type: unknown;
    slotCount: number;
    title: string | null;
    stateId: number | null;
  } | null;
}

export interface ReplayCommandOptions {
  journal: string;
  host: string;
  port: number;
  username: string;
  speed?: number;
  rulesFile?: string;
  dryRun?: boolean;
  lenient?: boolean;
  timeoutMs?: number;
  verbose?: boolean;
}

export interface ReplayDeps {
  transport?: ProxyTransport;
  sleep?: (ms: number) => Promise<void>;
  loadRules?: (path: string) => Promise<Rule[]>;
  now?: () => number;
}

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

function isClickName(capabilities: ProtocolCapabilities, name: string): boolean {
  return name === 'window_click' || name === capabilities.packets.click;
}

/**
 * Extract click actions with the pre-click window shape from a journal. Old
 * window/state IDs are intentionally not replayed; only the shape is used for
 * matching the new connection.
 */
export function extractReplayActions(records: JournalRecord[], version: string): ReplayAction[] {
  const capabilities = resolveCapabilities(version);
  const clock = new VirtualClock(0);
  const audit = new WindowAudit({
    version,
    timers: 'manual',
    now: () => clock.now(),
  });
  const actions: ReplayAction[] = [];
  for (const record of records) {
    clock.advanceTo(record.t);
    audit.advanceTo(record.t);
    if (record.type !== 'packet') continue;
    if (record.dir !== 'serverbound' || !isClickName(capabilities, record.name)) {
      audit.ingestRaw(record.name, record.data, {
        dir: record.dir,
        seq: record.seq,
        t: record.t,
      });
      continue;
    }
    let normalized: NormalizedClick | null = null;
    try {
      const parsed = normalizePacket(capabilities, 'serverbound', record.name, record.data);
      normalized = parsed?.kind === 'click' ? parsed : null;
    } catch {
      normalized = null;
    }
    const snapshot = normalized ? audit.snapshot(normalized.windowId) : undefined;
    if (normalized) {
      actions.push({
        seq: record.seq,
        t: record.t,
        click: {
          windowId: normalized.windowId,
          slot: normalized.slot,
          button: normalized.button,
          mode: normalized.mode,
        },
        expected: snapshot
          ? {
              type: snapshot.type,
              slotCount: snapshot.slotCount,
              title: snapshot.title,
              stateId: snapshot.stateId,
            }
          : null,
      });
    }
    audit.ingestRaw(record.name, record.data, {
      dir: record.dir,
      seq: record.seq,
      t: record.t,
    });
  }
  try {
    audit.end('replay-extract');
  } catch {
    // already ended
  }
  return actions;
}

function sameType(a: unknown, b: unknown): boolean {
  try {
    return stableStringify(a) === stableStringify(b);
  } catch {
    return false;
  }
}

function findWindow(
  audit: WindowAudit,
  action: ReplayAction,
  lenient: boolean,
): { id: number; cursor: ItemStack | null; type: unknown; slotCount: number } | null {
  const expected = action.expected;
  if (action.click.windowId === 0) {
    const player = audit.snapshot(0);
    return player
      ? { id: 0, cursor: player.cursor, type: player.type, slotCount: player.slotCount }
      : null;
  }
  const candidates = audit
    .windows()
    .filter((window) => window.open && window.id !== 0)
    .map((summary) => audit.snapshot(summary.id))
    .filter((snapshot): snapshot is NonNullable<typeof snapshot> => snapshot !== undefined);
  if (!expected) {
    const fallback = candidates[0];
    return fallback
      ? {
          id: fallback.id,
          cursor: fallback.cursor,
          type: fallback.type,
          slotCount: fallback.slotCount,
        }
      : null;
  }
  const exact = candidates.find(
    (snapshot) =>
      snapshot.slotCount === expected.slotCount && sameType(snapshot.type, expected.type),
  );
  const chosen = exact ?? (lenient ? candidates[0] : undefined);
  return chosen
    ? {
        id: chosen.id,
        cursor: chosen.cursor,
        type: chosen.type,
        slotCount: chosen.slotCount,
      }
    : null;
}

async function waitForPlay(
  client: ProxyPeer,
  sleep: (ms: number) => Promise<void>,
  timeoutMs: number,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (client.state !== 'play') {
    if (Date.now() > deadline) {
      throw new Error(`timed out after ${timeoutMs}ms waiting for the server to enter play state`);
    }
    await sleep(50);
  }
}

export async function replayCommand(
  options: ReplayCommandOptions,
  io: CliIo,
  deps: ReplayDeps = {},
): Promise<number> {
  const sleep = deps.sleep ?? defaultSleep;
  const { header, records } = await readJournal(await resolveJournalInput(options.journal), {
    strict: true,
  });
  const actions = extractReplayActions(records, header.minecraftVersion);
  if (actions.length === 0) {
    io.out('no serverbound clicks found in journal');
    return 0;
  }

  const speed = options.speed ?? 1;
  if (!Number.isFinite(speed) || speed < 0) {
    io.err(`error: --speed must be a non-negative number (got ${options.speed})`);
    return 2;
  }
  const timeoutMs = options.timeoutMs ?? 5000;

  if (options.dryRun) {
    io.out(`# dry-run  ${actions.length} clicks from ${options.journal}`);
    let previous: number | null = null;
    for (const action of actions) {
      const wait =
        previous === null ? 0 : Math.round((action.t - previous) / Math.max(speed, 0.0001));
      previous = action.t;
      io.out(
        `[${action.seq}] +${wait}ms click #${action.click.windowId} slot=${
          action.click.slot
        } btn=${action.click.button} mode=${action.click.mode} expected=${
          action.expected
            ? `${String(action.expected.type)}/${action.expected.slotCount}`
            : 'unknown'
        }`,
      );
    }
    return 0;
  }

  const rules = options.rulesFile ? await (deps.loadRules ?? loadRulesFile)(options.rulesFile) : [];
  const engine = new RuleEngine(rules);
  const audit = new WindowAudit({
    version: header.minecraftVersion,
    timers: 'real',
    pendingTimeoutMs: timeoutMs,
  });
  const transport = deps.transport ?? (await loadProtocolTransport());
  let client: ProxyPeer;
  try {
    client = transport.createClient({
      host: options.host,
      port: options.port,
      version: header.minecraftVersion,
      username: options.username,
      auth: 'offline',
      keepAlive: true,
      hideErrors: true,
    });
  } catch (error) {
    io.err(
      `error: cannot connect to ${options.host}:${options.port}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    return 1;
  }

  let connectionError: Error | null = null;
  let ended = false;
  client.on('packet', (data, meta) => {
    if (!meta || meta.state !== 'play') return;
    try {
      audit.ingestRaw(meta.name, data, { dir: 'clientbound' });
    } catch (error) {
      connectionError = error instanceof Error ? error : new Error(String(error));
    }
  });
  client.on('error', (error) => {
    connectionError = error;
  });
  client.on('end', () => {
    ended = true;
  });

  const mutator = new Mutator({
    audit,
    maxClicksPerSecond: 0,
    settleTimeoutMs: timeoutMs,
    sendToServer: (name, data) => client.write(name, data),
  });

  let divergence = 0;
  let sent = 0;
  let previousT: number | null = null;
  try {
    await waitForPlay(client, sleep, 30_000);
    for (const action of actions) {
      if (connectionError) throw connectionError;
      if (ended) throw new Error('connection closed before replay finished');

      if (speed > 0 && previousT !== null) {
        const delay = Math.max(0, Math.round((action.t - previousT) / speed));
        if (delay > 0) await sleep(delay);
        if (connectionError) throw connectionError;
      }
      previousT = action.t;

      const live = findWindow(audit, action, options.lenient ?? false);
      if (!live) {
        divergence += 1;
        io.err(
          `divergence: no matching window for recorded #${action.click.windowId} (${
            action.expected
              ? `${String(action.expected.type)}/${action.expected.slotCount}`
              : 'unknown shape'
          })`,
        );
        if (!options.lenient) break;
        continue;
      }

      let click = action.click;
      if (rules.length > 0) {
        const result = engine.apply({
          dir: 'serverbound',
          name: 'window_click',
          seq: action.seq,
          data: {
            windowId: live.id,
            slot: click.slot,
            mouseButton: click.button,
            mode: click.mode,
          },
          audit,
        });
        if (result.delayMs > 0) await sleep(result.delayMs);
        if (result.drop) {
          io.out(`skipped click seq=${action.seq} (rule drop)`);
          continue;
        }
        if (result.data && typeof result.data === 'object') {
          const patched = result.data as Record<string, unknown>;
          if (typeof patched.slot === 'number') click = { ...click, slot: patched.slot };
          if (typeof patched.mouseButton === 'number') {
            click = { ...click, button: patched.mouseButton };
          }
          if (typeof patched.mode === 'number') click = { ...click, mode: patched.mode };
        }
      }

      const result = await mutator.rawClick({
        windowId: live.id,
        slot: click.slot,
        mouseButton: click.button,
        mode: click.mode,
        changedSlots: [],
        cursorItem: live.cursor,
      });
      sent += 1;
      const outcome = result.outcome;
      const detail = result.evidence ? `, ${result.evidence}` : '';
      io.out(
        `[${action.seq}] click #${live.id} slot=${click.slot} btn=${click.button} mode=${
          click.mode
        } -> ${outcome}${detail}`,
      );
    }
  } catch (error) {
    io.err(`error: ${error instanceof Error ? error.message : String(error)}`);
    try {
      client.end('replay-error');
    } catch {
      // already closed
    }
    return 1;
  }

  try {
    client.end('replay-done');
  } catch {
    // already closed
  }
  io.out(
    `# replay  actions=${actions.length} sent=${sent} divergences=${divergence} version=${header.minecraftVersion}`,
  );
  return divergence > 0 && !options.lenient ? 1 : 0;
}
