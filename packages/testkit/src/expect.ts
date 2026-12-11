import { type ReplayOptions, type ReplayResult, replayJournal } from '@window-audit/core';
import type { JournalHeader } from '@window-audit/journal';
import { type ItemStack, snapshotHash } from '@window-audit/protocol';

export interface ExpectedWindow {
  id: number;
  open: boolean;
  slotCount: number;
  slotsHash: string;
  cursorHash: string;
  stateId: number | null;
  activeGhosts: string[];
  title?: string | null;
}

export interface ExpectedClick {
  id: string;
  outcome: 'accepted' | 'ignored' | 'timed-out' | 'resynced' | 'abandoned';
  evidence: string | null;
  confidence: 'high' | 'medium' | 'low';
}

export interface ExpectedResync {
  windowId: number;
  causes: string[];
  changedSlots: number[];
  stateBefore?: number | null;
  stateAfter?: number | null;
  contentKind?: 'full' | 'slot';
}

export interface ExpectedGhost {
  windowId: number;
  key: string;
  culpritPendingIds?: string[];
  resolvedBy: 'server-sync' | 'window-close' | null;
}

export interface ExpectedFixture {
  schema: 'window-audit.expected/1';
  version: string;
  finalWindows: ExpectedWindow[];
  clicks: ExpectedClick[];
  resyncs: ExpectedResync[];
  ghostsOpened: ExpectedGhost[];
  stats: { packets: number; warnings: number };
}

export interface FixtureEvent {
  type: string;
  payload: Record<string, unknown>;
}

export interface FixtureReplay {
  result: ReplayResult;
  events: FixtureEvent[];
  header: JournalHeader;
}

/**
 * Replay a journal, capturing analyzer events so settled click IDs and ghost
 * resolutions can be asserted alongside the post-replay model.
 */
export async function replayFixture(
  path: string,
  options: ReplayOptions = {},
): Promise<FixtureReplay> {
  const events: FixtureEvent[] = [];
  const result = await replayJournal(path, {
    ...options,
    onEvent: (type, payload) => {
      events.push({ type, payload: payload as Record<string, unknown> });
      options.onEvent?.(type, payload);
    },
  });
  return { result, events, header: result.header };
}

function hashFor(slots: ReadonlyArray<ItemStack | null>, cursor: ItemStack | null): string {
  return `sha256:${snapshotHash(slots, cursor)}`;
}

function eventInput(input: FixtureReplay | ReplayResult): FixtureReplay {
  if ('result' in input) return input;
  return { result: input, events: [], header: input.header };
}

/** Build a deterministic expectation object from a completed replay. */
export function expectedFromReplay(input: FixtureReplay | ReplayResult): ExpectedFixture {
  const { result, events, header } = eventInput(input);

  const windows: ExpectedWindow[] = [];
  for (const summary of result.audit.windows()) {
    const snapshot = result.audit.snapshot(summary.id);
    if (!snapshot) continue;
    windows.push({
      id: snapshot.id,
      open: snapshot.open,
      slotCount: snapshot.slotCount,
      slotsHash: hashFor(snapshot.slots, snapshot.cursor),
      cursorHash: `sha256:${snapshotHash([], snapshot.cursor)}`,
      stateId: snapshot.stateId,
      activeGhosts: snapshot.ghosts.map((ghost) => ghost.key).sort(),
      title: snapshot.title,
    });
  }

  const clicks: ExpectedClick[] = events
    .filter((event) => event.type === 'clickSettled')
    .map((event) => ({
      id: String(event.payload.pendingId),
      outcome: event.payload.outcome as ExpectedClick['outcome'],
      evidence: (event.payload.evidence as string | null) ?? null,
      confidence: event.payload.confidence as ExpectedClick['confidence'],
    }));

  const resyncs: ExpectedResync[] = result.audit.resyncs().map((record) => ({
    windowId: record.windowId,
    causes: [...record.causes],
    changedSlots: record.diff.slots.map((entry) => entry.slot).sort((a, b) => a - b),
    stateBefore: record.stateBefore,
    stateAfter: record.stateAfter,
    contentKind: record.contentKind,
  }));

  const ghostMap = new Map<string, ExpectedGhost>();
  for (const event of events) {
    if (event.type !== 'ghost') continue;
    const ghostId = String(event.payload.ghostId);
    const payload = event.payload;
    if (payload.state === 'opened' && !ghostMap.has(ghostId)) {
      ghostMap.set(ghostId, {
        windowId: Number(payload.windowId),
        key: String(payload.key),
        culpritPendingIds: (payload.culpritPendingIds as string[] | undefined) ?? [],
        resolvedBy: null,
      });
    } else if (payload.state === 'resolved') {
      const existing = ghostMap.get(ghostId);
      if (existing) {
        existing.resolvedBy = (payload.resolvedBy as ExpectedGhost['resolvedBy']) ?? null;
      }
    }
  }

  return {
    schema: 'window-audit.expected/1',
    version: header.minecraftVersion,
    finalWindows: windows,
    clicks,
    resyncs,
    ghostsOpened: [...ghostMap.values()],
    stats: {
      packets: result.audit.stats().packets,
      warnings: result.diagnostics.length,
    },
  };
}

export class FixtureAssertionError extends Error {
  readonly mismatches: string[];

  constructor(mismatches: string[]) {
    super(
      `fixture assertion failed (${mismatches.length} mismatch${mismatches.length === 1 ? '' : 'es'}):\n${mismatches
        .slice(0, 20)
        .join('\n')}`,
    );
    this.name = 'FixtureAssertionError';
    this.mismatches = mismatches;
  }
}

function json(value: unknown): string {
  return JSON.stringify(value);
}

function compareValue(
  mismatches: string[],
  path: string,
  expected: unknown,
  actual: unknown,
): void {
  if (json(expected) !== json(actual)) {
    mismatches.push(`${path}: expected ${json(expected)}, got ${json(actual)}`);
  }
}

/**
 * Assert replay output against a locked expectation. Reports field-level
 * mismatches (window hashes, click outcomes, resync causes, ghosts, stats).
 */
export function expectFixtures(
  input: FixtureReplay | ReplayResult,
  expected: ExpectedFixture,
): void {
  const { result, events } = eventInput(input);
  const actual = expectedFromReplay({ result, events, header: result.header });
  const mismatches: string[] = [];

  compareValue(mismatches, 'version', expected.version, actual.version);

  const expectedWindows = new Map(expected.finalWindows.map((window) => [window.id, window]));
  const actualWindows = new Map(actual.finalWindows.map((window) => [window.id, window]));
  for (const id of [...new Set([...expectedWindows.keys(), ...actualWindows.keys()])].sort(
    (a, b) => a - b,
  )) {
    const wanted = expectedWindows.get(id);
    const got = actualWindows.get(id);
    if (!wanted || !got) {
      mismatches.push(`window ${id}: ${wanted ? 'missing from replay' : 'unexpected in replay'}`);
      continue;
    }
    for (const field of ['open', 'slotCount', 'slotsHash', 'cursorHash', 'stateId'] as const) {
      compareValue(mismatches, `window ${id} ${field}`, wanted[field], got[field]);
    }
    compareValue(
      mismatches,
      `window ${id} activeGhosts`,
      [...wanted.activeGhosts].sort(),
      [...got.activeGhosts].sort(),
    );
  }

  if (expected.clicks.length !== actual.clicks.length) {
    mismatches.push(
      `clicks: expected ${expected.clicks.length} (${expected.clicks.map((click) => click.id).join(', ')}), got ${actual.clicks.length} (${actual.clicks.map((click) => click.id).join(', ')})`,
    );
  }
  for (let index = 0; index < Math.min(expected.clicks.length, actual.clicks.length); index += 1) {
    compareValue(mismatches, `clicks[${index}]`, expected.clicks[index], actual.clicks[index]);
  }

  if (expected.resyncs.length !== actual.resyncs.length) {
    mismatches.push(`resyncs: expected ${expected.resyncs.length}, got ${actual.resyncs.length}`);
  }
  for (
    let index = 0;
    index < Math.min(expected.resyncs.length, actual.resyncs.length);
    index += 1
  ) {
    const wanted = expected.resyncs[index]!;
    const got = actual.resyncs[index]!;
    compareValue(mismatches, `resyncs[${index}].windowId`, wanted.windowId, got.windowId);
    compareValue(
      mismatches,
      `resyncs[${index}].causes`,
      [...wanted.causes].sort(),
      [...got.causes].sort(),
    );
    compareValue(
      mismatches,
      `resyncs[${index}].changedSlots`,
      [...wanted.changedSlots].sort((a, b) => a - b),
      [...got.changedSlots].sort((a, b) => a - b),
    );
    if (wanted.stateBefore !== undefined) {
      compareValue(
        mismatches,
        `resyncs[${index}].stateBefore`,
        wanted.stateBefore,
        got.stateBefore,
      );
    }
    if (wanted.stateAfter !== undefined) {
      compareValue(mismatches, `resyncs[${index}].stateAfter`, wanted.stateAfter, got.stateAfter);
    }
  }

  const expectedGhosts = new Map(
    expected.ghostsOpened.map((ghost) => [`${ghost.windowId}:${ghost.key}`, ghost]),
  );
  const actualGhosts = new Map(
    actual.ghostsOpened.map((ghost) => [`${ghost.windowId}:${ghost.key}`, ghost]),
  );
  for (const key of [...new Set([...expectedGhosts.keys(), ...actualGhosts.keys()])].sort()) {
    const wanted = expectedGhosts.get(key);
    const got = actualGhosts.get(key);
    if (!wanted || !got) {
      mismatches.push(`ghost ${key}: ${wanted ? 'missing from replay' : 'unexpected in replay'}`);
      continue;
    }
    compareValue(mismatches, `ghost ${key} resolvedBy`, wanted.resolvedBy, got.resolvedBy);
    if (wanted.culpritPendingIds && got.culpritPendingIds) {
      compareValue(
        mismatches,
        `ghost ${key} culpritPendingIds`,
        [...wanted.culpritPendingIds].sort(),
        [...got.culpritPendingIds].sort(),
      );
    }
  }

  compareValue(mismatches, 'stats.packets', expected.stats.packets, actual.stats.packets);
  compareValue(mismatches, 'stats.warnings', expected.stats.warnings, actual.stats.warnings);

  if (mismatches.length > 0) throw new FixtureAssertionError(mismatches);
}
