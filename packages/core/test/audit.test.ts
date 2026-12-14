import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createJournalHeader, JournalWriter } from '@window-audit/journal';
import type { ItemStack, NormalizedRecord } from '@window-audit/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AuditClosedError,
  ReplayError,
  ReplayVersionMismatchError,
  replayJournal,
  replayRecords,
  UnsupportedVersionError,
  WaitForTimeoutError,
  WindowAudit,
  type WindowAuditOptions,
} from '../src/index.js';

const dirs: string[] = [];

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'wa-core-'));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const stone = (count = 1): ItemStack => ({ id: 1, count });
const dirt = (count = 1): ItemStack => ({ id: 3, count });
const diamond = (count = 1): ItemStack => ({ id: 264, count });

type InputRecord = NormalizedRecord | { kind: 'sessionEnd'; reason?: string };

function makeSlots(
  size: number,
  changes: Record<number, ItemStack | null> = {},
): Array<ItemStack | null> {
  const slots = new Array<ItemStack | null>(size).fill(null);
  for (const [slot, item] of Object.entries(changes)) {
    slots[Number(slot)] = item;
  }
  return slots;
}

class Harness {
  readonly audit: WindowAudit;
  seq = 0;
  clock = 0;
  readonly events: Array<{ type: string; payload: Record<string, unknown> }> = [];

  constructor(options: Partial<WindowAuditOptions> = {}) {
    this.audit = new WindowAudit({
      version: '1.21.4',
      now: () => this.clock,
      timers: 'manual',
      ...options,
    });
    const names = [
      'windowOpen',
      'windowClose',
      'slotUpdate',
      'clickSent',
      'clickSettled',
      'resync',
      'ghost',
    ] as const;
    for (const name of names) {
      this.audit.on(name, (payload) => {
        this.events.push({ type: name, payload: payload as unknown as Record<string, unknown> });
      });
    }
  }

  feed(record: InputRecord, t?: number): number {
    this.seq += 1;
    this.clock = t ?? this.clock + 10;
    this.audit.ingest({ ...record, seq: this.seq, t: this.clock } as never);
    return this.clock;
  }

  open(windowId = 2, type = 2, title = 'Chest'): void {
    this.feed({ kind: 'openWindow', windowId, type, titleRaw: null, titleText: title });
  }

  sizeOf(windowId = 2): number {
    return this.audit.snapshot(windowId)?.slotCount ?? 63;
  }

  content(
    stateId: number,
    changes: Record<number, ItemStack | null> = {},
    cursor: ItemStack | null = null,
    windowId = 2,
  ): void {
    this.feed({
      kind: 'content',
      windowId,
      stateId,
      items: makeSlots(this.sizeOf(windowId), changes),
      cursor,
    });
  }

  slot(stateId: number, slot: number, item: ItemStack | null, windowId = 2): void {
    this.feed({ kind: 'setSlot', windowId, stateId, slot, item });
  }

  click(
    options: {
      windowId?: number;
      stateId?: number;
      slot?: number;
      button?: number;
      mode?: number;
      changedSlots?: Array<{ location: number; item: ItemStack | null }>;
      cursorItem?: ItemStack | null;
    } = {},
  ): number {
    const windowId = options.windowId ?? 2;
    return this.feed({
      kind: 'click',
      windowId,
      stateId: options.stateId ?? this.audit.snapshot(windowId)?.stateId ?? 0,
      slot: options.slot ?? 13,
      button: options.button ?? 0,
      mode: options.mode ?? 0,
      changedSlots: options.changedSlots ?? [],
      cursorItem: options.cursorItem === undefined ? null : options.cursorItem,
    });
  }

  eventsOf<K extends string>(type: K): Array<Record<string, unknown>> {
    return this.events.filter((event) => event.type === type).map((event) => event.payload);
  }
}

describe('construction and version gate', () => {
  it('rejects Minecraft versions below 1.20', () => {
    for (const version of ['1.16.5', '1.19.4']) {
      expect(() => new WindowAudit({ version })).toThrow(UnsupportedVersionError);
      try {
        new WindowAudit({ version });
      } catch (error) {
        expect((error as Error).message).toBe(
          `window-audit supports Minecraft 1.20+ (state-ID protocol); got ${version}`,
        );
      }
    }
  });

  it('exposes the implicit player window', () => {
    const audit = new WindowAudit({ version: '1.20.4' });
    const player = audit.snapshot(0);
    expect(player).toBeDefined();
    expect(player?.open).toBe(true);
    expect(player?.slotCount).toBe(46);
    expect(player?.stateId).toBeNull();
    expect(player?.layout?.inventoryStart).toBe(9);
    expect(audit.windows()).toHaveLength(1);
  });
});

describe('window lifecycle and content', () => {
  it('opens a chest with a resolved layout and emits windowOpen', () => {
    const harness = new Harness();
    harness.open(2, 2, 'Storage');
    const snapshot = harness.audit.snapshot(2);
    expect(snapshot).toMatchObject({
      id: 2,
      open: true,
      provisional: false,
      initialized: false,
      slotCount: 63,
      stateId: 0,
      title: 'Storage',
    });
    expect(snapshot?.layout).toMatchObject({
      slotCount: 63,
      inventoryStart: 27,
      containerEnd: 27,
    });
    expect(harness.eventsOf('windowOpen')[0]).toMatchObject({
      windowId: 2,
      slotCount: 63,
      wasProvisional: false,
      stateId: 0,
    });
  });

  it('adopts the first content state and emits slot updates', () => {
    const harness = new Harness();
    harness.open();
    harness.content(7, { 13: stone(64) }, diamond(1));
    const snapshot = harness.audit.snapshot(2);
    expect(snapshot).toMatchObject({ initialized: true, stateId: 7 });
    expect(snapshot?.slots[13]).toEqual(stone(64));
    expect(snapshot?.cursor).toEqual(diamond(1));
    expect(snapshot?.serverSlots[13]).toEqual(stone(64));
    expect(harness.audit.resyncs()).toEqual([]);
    const updates = harness.eventsOf('slotUpdate');
    expect(updates).toContainEqual(
      expect.objectContaining({ slot: 13, source: 'content', stateId: 7 }),
    );
    expect(updates).toContainEqual(
      expect.objectContaining({ slot: -1, source: 'content', stateId: 7 }),
    );
  });

  it('applies set_slot updates, cursor updates and properties', () => {
    const harness = new Harness();
    harness.open();
    harness.content(0);
    harness.slot(1, 13, stone(3));
    harness.slot(1, -1, diamond(2));
    harness.feed({ kind: 'property', windowId: 2, property: 0, value: 42 });
    const snapshot = harness.audit.snapshot(2);
    expect(snapshot?.stateId).toBe(1);
    expect(snapshot?.slots[13]).toEqual(stone(3));
    expect(snapshot?.cursor).toEqual(diamond(2));
    expect(snapshot?.properties).toEqual({ 0: 42 });
    expect(harness.eventsOf('resync')).toEqual([]);
  });

  it('handles content before open by creating and later promoting a provisional window', () => {
    const harness = new Harness();
    harness.audit.ingest({
      kind: 'content',
      windowId: 3,
      stateId: 0,
      items: makeSlots(63, { 0: stone() }),
      cursor: null,
      seq: 1,
      t: 10,
    });
    expect(harness.audit.snapshot(3)).toMatchObject({
      provisional: true,
      open: false,
      initialized: true,
      slotCount: 63,
    });
    expect(harness.audit.diagnostics().some((d) => d.code === 'CONTENT_BEFORE_OPEN')).toBe(true);
    harness.feed(
      { kind: 'openWindow', windowId: 3, type: 2, titleRaw: null, titleText: 'Chest' },
      30,
    );
    expect(harness.audit.snapshot(3)).toMatchObject({
      provisional: false,
      open: true,
      slotCount: 63,
    });
    expect(harness.eventsOf('windowOpen')[0]).toMatchObject({ wasProvisional: true });
  });

  it('replaces a window opened with the same id', () => {
    const harness = new Harness();
    harness.open(2, 2, 'First');
    harness.open(2, 5, 'Second');
    expect(harness.eventsOf('windowClose')[0]).toMatchObject({ windowId: 2, reason: 'replaced' });
    expect(harness.audit.snapshot(2)?.slotCount).toBe(90);
    expect(harness.audit.snapshot(2)?.title).toBe('Second');
  });

  it('closes windows and abandons pending clicks on close', () => {
    const harness = new Harness();
    harness.open();
    harness.content(0, { 13: stone(64) }, null);
    harness.click({
      changedSlots: [{ location: 13, item: null }],
      cursorItem: stone(64),
    });
    harness.feed({ kind: 'closeWindow', windowId: 2 });
    const settled = harness.eventsOf('clickSettled');
    expect(settled).toHaveLength(1);
    expect(settled[0]).toMatchObject({
      outcome: 'abandoned',
      evidence: 'window-close',
      confidence: 'high',
    });
    expect(harness.audit.snapshot(2)).toMatchObject({ open: false });
    expect(harness.audit.pending()).toEqual([]);
    expect(harness.eventsOf('windowClose')[0]).toMatchObject({ reason: 'server-close' });
  });
});

describe('click prediction and settlement', () => {
  it('applies the packet prediction to the client model and emits clickSent', () => {
    const harness = new Harness();
    harness.open();
    harness.content(0, { 13: stone(64) });
    harness.click({
      changedSlots: [{ location: 13, item: null }],
      cursorItem: stone(64),
    });
    const snapshot = harness.audit.snapshot(2);
    expect(snapshot?.slots[13]).toBeNull();
    expect(snapshot?.cursor).toEqual(stone(64));
    expect(snapshot?.serverSlots[13]).toEqual(stone(64));
    expect(snapshot?.serverCursor).toBeNull();
    expect(snapshot?.pending).toHaveLength(1);
    const sent = harness.eventsOf('clickSent')[0]!;
    expect(sent).toMatchObject({
      windowId: 2,
      slot: 13,
      stateIdAtSend: 0,
      predictionSource: 'packet',
    });
    expect(sent.prediction).toEqual({
      changedSlots: [{ slot: 13, item: null }],
      cursor: stone(64),
    });
  });

  it('settles accepted on a matching full content update', () => {
    const harness = new Harness();
    harness.open();
    harness.content(0, { 13: stone(64) });
    const pendingId = harness.audit.pending()[0]?.id;
    harness.click({
      changedSlots: [{ location: 13, item: null }],
      cursorItem: stone(64),
    });
    harness.content(1, { 13: null }, stone(64));
    const settled = harness.eventsOf('clickSettled');
    expect(settled).toHaveLength(1);
    expect(settled[0]).toMatchObject({
      outcome: 'accepted',
      evidence: 'full-content-match',
      confidence: 'high',
      windowId: 2,
    });
    expect(settled[0]?.pendingId).toMatch(/^pc-\d+$/);
    expect(settled[0]?.pendingId).not.toBe(pendingId);
    expect(harness.audit.pending()).toEqual([]);
    expect(harness.audit.ghosts()).toEqual([]);
  });

  it('uses the per-window state when a click carries a larger global state counter', () => {
    const harness = new Harness();
    harness.open();
    harness.content(1, { 13: stone(64) });
    // Paper uses a global container state counter in serverbound clicks, while
    // window_items/set_slot expose the window-local counter. The raw click
    // state remains useful diagnostics metadata but must not gate settlement.
    harness.click({
      stateId: 8,
      changedSlots: [{ location: 13, item: null }],
      cursorItem: stone(64),
    });
    harness.slot(2, 13, null);
    expect(harness.eventsOf('clickSettled')).toHaveLength(1);
    expect(harness.eventsOf('clickSettled')[0]).toMatchObject({
      outcome: 'accepted',
      evidence: 'state-advance-match',
      confidence: 'medium',
    });
    expect(harness.audit.pending()).toEqual([]);
    expect(harness.audit.diagnostics().some((d) => d.code === 'STALE_CLICK_STATE')).toBe(true);
  });

  it('settles resynced when full content restores the pre-click values', () => {
    const harness = new Harness();
    harness.open();
    harness.content(0, { 13: stone(64) });
    harness.click({
      changedSlots: [{ location: 13, item: null }],
      cursorItem: stone(64),
    });
    harness.content(1, { 13: stone(64) }, null);
    expect(harness.eventsOf('clickSettled')[0]).toMatchObject({
      outcome: 'resynced',
      evidence: 'full-content-revert',
      confidence: 'high',
    });
    expect(harness.audit.snapshot(2)?.slots[13]).toEqual(stone(64));
  });

  it('settles accepted from a matching slot update and reports a cursor ghost', () => {
    const harness = new Harness();
    harness.open();
    harness.content(0, { 13: stone(64) });
    harness.click({
      changedSlots: [{ location: 13, item: null }],
      cursorItem: stone(64),
    });
    harness.slot(1, 13, null);
    expect(harness.eventsOf('clickSettled')[0]).toMatchObject({
      outcome: 'accepted',
      evidence: 'state-advance-match',
      confidence: 'medium',
    });
    const ghosts = harness.audit.ghosts();
    expect(ghosts).toHaveLength(1);
    expect(ghosts[0]).toMatchObject({
      windowId: 2,
      key: 'cursor',
      slot: null,
      clientItem: stone(64),
      serverItem: null,
      state: 'opened',
    });
    expect(ghosts[0]?.culpritPendingIds).toHaveLength(1);
  });

  it('settles resynced from a slot revert (place-click cursor divergence)', () => {
    const harness = new Harness();
    harness.open();
    harness.content(0, { 13: null }, stone(64));
    harness.click({
      changedSlots: [{ location: 13, item: stone(64) }],
      cursorItem: null,
    });
    expect(harness.audit.snapshot(2)?.cursor).toBeNull();
    harness.slot(1, 13, null);
    expect(harness.eventsOf('clickSettled')[0]).toMatchObject({
      outcome: 'resynced',
      evidence: 'state-advance-revert',
      confidence: 'medium',
    });
    expect(harness.audit.ghosts()[0]).toMatchObject({ key: 'cursor' });
  });

  it('times out empty predictions as ignored', () => {
    const harness = new Harness();
    harness.open();
    harness.content(0);
    const sentAt = harness.click({ changedSlots: [], cursorItem: null });
    expect(harness.audit.pending()).toHaveLength(1);
    harness.audit.advanceTo(sentAt + 3001);
    expect(harness.audit.pending()).toEqual([]);
    expect(harness.eventsOf('clickSettled')[0]).toMatchObject({
      outcome: 'ignored',
      evidence: 'noop-timeout',
      confidence: 'low',
    });
    expect(harness.audit.stats().byOutcome).toMatchObject({ ignored: 1, pending: 0 });
  });

  it('times out non-empty predictions as timed-out', () => {
    const harness = new Harness();
    harness.open();
    harness.content(0, { 13: null }, stone(64));
    const sentAt = harness.click({
      changedSlots: [{ location: 13, item: stone(64) }],
      cursorItem: null,
    });
    harness.audit.advanceTo(sentAt + 3000);
    expect(harness.audit.pending()).toHaveLength(1);
    harness.audit.advanceTo(sentAt + 3001);
    expect(harness.eventsOf('clickSettled')[0]).toMatchObject({
      outcome: 'timed-out',
      evidence: 'no-evidence',
      confidence: 'low',
    });
  });

  it('records late evidence after a timeout without changing the outcome', () => {
    const harness = new Harness();
    harness.open();
    harness.content(0, { 13: stone(64) });
    const sentAt = harness.click({
      changedSlots: [{ location: 13, item: null }],
      cursorItem: stone(64),
    });
    harness.audit.advanceTo(sentAt + 3001);
    harness.content(1, { 13: null }, stone(64));
    const settled = harness.eventsOf('clickSettled')[0];
    expect(settled).toMatchObject({ outcome: 'timed-out' });
    const snapshot = harness.audit.snapshot(2);
    expect(snapshot?.slots[13]).toBeNull();
    expect(snapshot?.cursor).toEqual(stone(64));
  });

  it('keeps client == server when prediction is off', () => {
    const harness = new Harness({ prediction: 'off' });
    harness.open();
    harness.content(0, { 13: stone(64) });
    harness.click({
      changedSlots: [{ location: 13, item: null }],
      cursorItem: stone(64),
    });
    expect(harness.audit.snapshot(2)?.slots[13]).toEqual(stone(64));
    expect(harness.audit.snapshot(2)?.cursor).toBeNull();
    expect(harness.eventsOf('clickSent')[0]).toMatchObject({
      prediction: null,
      predictionSource: 'none',
    });
    const sentAt = harness.clock;
    harness.audit.advanceTo(sentAt + 3001);
    expect(harness.eventsOf('clickSettled')[0]).toMatchObject({ outcome: 'timed-out' });
  });

  it('accepts a click intent registered by the mutator', () => {
    const harness = new Harness();
    harness.open();
    harness.content(0, { 13: stone(64) });
    const id = harness.audit.ingestClick({
      windowId: 2,
      slot: 13,
      button: 0,
      mode: 0,
      changedSlots: [{ location: 13, item: null }],
      cursorItem: stone(64),
    });
    expect(id).toMatch(/^pc-\d+$/);
    expect(harness.audit.pending()).toHaveLength(1);
    harness.content(1, { 13: null }, stone(64));
    expect(harness.eventsOf('clickSettled')[0]).toMatchObject({
      pendingId: id,
      outcome: 'accepted',
    });
  });

  it('diagnoses stale click state but still processes the click', () => {
    const harness = new Harness();
    harness.open();
    harness.content(3);
    harness.click({ stateId: 1, changedSlots: [], cursorItem: null });
    expect(harness.audit.pending()).toHaveLength(1);
    expect(harness.audit.diagnostics().some((d) => d.code === 'STALE_CLICK_STATE')).toBe(true);
  });
});

describe('resyncs', () => {
  it('detects full-content diffs, jumps, backwards and forced syncs', () => {
    const harness = new Harness();
    harness.open();
    harness.content(0);
    harness.content(1, { 5: dirt(2) });
    let resync = harness.audit.resyncs()[0]!;
    expect(resync.causes).toEqual(['full-content']);
    expect(resync.diff.changedCount).toBe(1);
    expect(resync.diff.slots[0]).toMatchObject({ slot: 5, before: null, after: dirt(2) });

    harness.content(5, { 5: dirt(2), 6: stone() });
    resync = harness.audit.resyncs()[1]!;
    expect(resync.causes).toContain('state-id-jump');
    expect(resync.causes).toContain('full-content');
    expect(resync).toMatchObject({ stateBefore: 1, stateAfter: 5 });

    harness.content(3, {});
    resync = harness.audit.resyncs()[2]!;
    expect(resync.causes).toContain('state-id-backwards');

    harness.content(3, {});
    resync = harness.audit.resyncs()[3]!;
    expect(resync.causes).toContain('forced-sync');
    expect(resync.diff.changedCount).toBe(0);
    expect(harness.audit.diagnostics().some((d) => d.code === 'STATE_ID_REGRESSION')).toBe(true);
  });

  it('resizes the server model when content length changes', () => {
    const harness = new Harness();
    harness.open();
    harness.content(0, { 40: stone(), 50: dirt() });
    harness.audit.ingest({
      kind: 'content',
      windowId: 2,
      stateId: 1,
      items: makeSlots(10, {}),
      cursor: null,
      seq: 100,
      t: 1000,
    });
    expect(harness.audit.snapshot(2)?.slotCount).toBe(10);
    expect(harness.audit.diagnostics().some((d) => d.code === 'SLOT_COUNT_CHANGED')).toBe(true);
    expect(harness.audit.resyncs()[0]?.diff.changedCount).toBe(2);
  });
});

describe('ghosts', () => {
  it('opens and resolves a cursor ghost when the server re-syncs', () => {
    const harness = new Harness();
    harness.open();
    harness.content(0, { 13: stone(64) });
    harness.click({
      changedSlots: [{ location: 13, item: null }],
      cursorItem: stone(64),
    });
    harness.slot(1, 13, null);
    const ghost = harness.audit.ghosts()[0]!;
    expect(ghost).toMatchObject({ key: 'cursor', state: 'opened', resolvedBy: null });

    harness.slot(2, -1, stone(64));
    expect(harness.audit.ghosts()).toEqual([]);
    const history = harness.audit.ghosts(2, { includeResolved: true });
    expect(history[0]).toMatchObject({ state: 'resolved', resolvedBy: 'server-sync' });
    expect(harness.eventsOf('ghost').at(-1)).toMatchObject({ state: 'resolved' });
  });

  it('opens a slot ghost when a prediction is never corrected', () => {
    const harness = new Harness();
    harness.open();
    harness.content(0, { 13: null });
    harness.click({
      changedSlots: [
        { location: 13, item: stone(64) },
        { location: 14, item: dirt(2) },
      ],
      cursorItem: null,
    });
    harness.slot(1, 13, stone(64));
    const ghosts = harness.audit.ghosts();
    expect(ghosts).toHaveLength(1);
    expect(ghosts[0]).toMatchObject({ key: 'slot:14', clientItem: dirt(2), serverItem: null });
  });

  it('skips ghost tracking for ignored window types', () => {
    const harness = new Harness({ ignoreWindowTypes: [2] });
    harness.open();
    harness.content(0, { 13: stone(64) });
    harness.click({
      changedSlots: [{ location: 13, item: null }],
      cursorItem: stone(64),
    });
    harness.slot(1, 13, null);
    expect(harness.audit.ghosts()).toEqual([]);
  });
});

describe('events, queries and waits', () => {
  it('isolates throwing listeners and records a diagnostic', () => {
    const audit = new WindowAudit({ version: '1.21.4', timers: 'manual' });
    audit.on('windowOpen', () => {
      throw new Error('listener boom');
    });
    expect(() => {
      audit.ingest({
        kind: 'openWindow',
        windowId: 2,
        type: 2,
        titleRaw: null,
        titleText: 'Chest',
        seq: 1,
        t: 0,
      });
    }).not.toThrow();
    expect(audit.diagnostics().some((d) => d.code === 'LISTENER_ERROR')).toBe(true);
    expect(audit.snapshot(2)?.open).toBe(true);
  });

  it('returns frozen copies from snapshot and query methods', () => {
    const harness = new Harness();
    harness.open();
    harness.content(0, { 13: stone() });
    const first = harness.audit.snapshot(2)!;
    const second = harness.audit.snapshot(2)!;
    expect(first.slots).not.toBe(second.slots);
    expect(Object.isFrozen(first)).toBe(true);
    expect(Object.isFrozen(first.slots)).toBe(true);
    expect(() => {
      (first.slots as Array<ItemStack | null>)[0] = stone(9);
    }).toThrow(TypeError);
    expect(harness.audit.windows().find((window) => window.id === 2)?.slotCount).toBe(63);
  });

  it('waitFor resolves immediately or after ingestion', async () => {
    const harness = new Harness();
    harness.open();
    await expect(harness.audit.waitFor(() => harness.audit.snapshot(2)?.slotCount)).resolves.toBe(
      63,
    );

    const initialized = harness.audit.waitFor((audit) =>
      audit.snapshot(2)?.initialized ? audit.snapshot(2) : null,
    );
    harness.content(0);
    await expect(initialized).resolves.toMatchObject({ id: 2, initialized: true });
  });

  it('waitForEvent filters future events and times out', async () => {
    const harness = new Harness();
    const open = harness.audit.waitForEvent('windowOpen', (event) => event.windowId === 5, {
      timeoutMs: 500,
    });
    harness.open(2);
    harness.open(5);
    await expect(open).resolves.toMatchObject({ windowId: 5 });

    await expect(
      harness.audit.waitForEvent('windowClose', () => true, { timeoutMs: 20 }),
    ).rejects.toBeInstanceOf(WaitForTimeoutError);
  });

  it('waitFor supports abort signals', async () => {
    const audit = new WindowAudit({ version: '1.21.4' });
    const controller = new AbortController();
    const waiting = audit.waitFor(() => null, { signal: controller.signal });
    controller.abort();
    await expect(waiting).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('ends idempotently and rejects further ingestion', () => {
    const audit = new WindowAudit({ version: '1.21.4' });
    audit.end();
    audit.end();
    expect(() =>
      audit.ingest({
        kind: 'openWindow',
        windowId: 2,
        type: 2,
        titleRaw: null,
        titleText: null,
        seq: 1,
        t: 0,
      }),
    ).toThrow(AuditClosedError);
  });

  it('tracks stats for raw and normalized ingestion', () => {
    const audit = new WindowAudit({ version: '1.21.4' });
    audit.ingestRaw(
      'open_window',
      {
        windowId: 2,
        inventoryType: 2,
        windowTitle: {
          type: 'compound',
          name: '',
          value: { text: { type: 'string', value: 'Chest' } },
        },
      },
      { dir: 'clientbound', seq: 1, t: 0 },
    );
    const stats = audit.stats();
    expect(stats.packets).toBe(1);
    expect(stats.byName).toEqual({ open_window: 1 });
    expect(stats.windowsOpened).toBe(1);
    expect(audit.snapshot(2)?.title).toBe('Chest');
  });

  it('treats malformed raw packets as strict errors or diagnostics', () => {
    const strict = new WindowAudit({ version: '1.21.4', strict: true });
    expect(() =>
      strict.ingestRaw('set_slot', { windowId: 2, stateId: 1, slot: 0 }, { dir: 'clientbound' }),
    ).toThrow(/missing required field "item"/);

    const lenient = new WindowAudit({ version: '1.21.4' });
    expect(() =>
      lenient.ingestRaw('set_slot', { windowId: 2, stateId: 1, slot: 0 }, { dir: 'clientbound' }),
    ).not.toThrow();
    expect(lenient.diagnostics().some((d) => d.code === 'MALFORMED_PACKET')).toBe(true);
    expect(() => lenient.ingestRaw('keep_alive', {}, { dir: 'clientbound' })).not.toThrow();
  });
});

describe('replay', () => {
  function nbtTitle(text: string) {
    return { type: 'compound', name: '', value: { text: { type: 'string', value: text } } };
  }

  async function writeFixture(): Promise<string> {
    const dir = await tempDir();
    const path = join(dir, 'fixture.jsonl');
    const writer = new JournalWriter({
      path,
      header: createJournalHeader({
        minecraftVersion: '1.21.4',
        requestedVersion: '1.21.4',
        protocolVersion: 769,
        generator: { name: '@window-audit/test', version: '0.1.0' },
        connection: { remote: null, local: null, username: 'FixtureBot' },
        journalId: 'fixture-1',
        createdAt: '2026-01-01T00:00:00.000Z',
      }),
    });
    const empty = { itemCount: 0 };
    const open = { windowId: 2, inventoryType: 2, windowTitle: nbtTitle('Chest') };
    writer.writePacket('clientbound', 'open_window', open, { seq: 1, t: 0 });
    writer.writePacket(
      'clientbound',
      'window_items',
      { windowId: 2, stateId: 0, items: new Array(63).fill(empty), carriedItem: empty },
      { seq: 2, t: 100 },
    );
    writer.writePacket(
      'serverbound',
      'window_click',
      {
        windowId: 2,
        stateId: 0,
        slot: 13,
        mouseButton: 0,
        mode: 0,
        changedSlots: [],
        cursorItem: empty,
      },
      { seq: 3, t: 200 },
    );
    writer.writeSession('close', { reason: 'fixture-end' }, { seq: 4, t: 3300 });
    await writer.close();
    return path;
  }

  it('replays packets deterministically and expires deadlines before records', async () => {
    const path = await writeFixture();
    const settled: Array<Record<string, unknown>> = [];
    const first = await replayJournal(path, {
      onEvent: (name, payload) => {
        if (name === 'clickSettled') settled.push(payload as Record<string, unknown>);
      },
    });
    expect(first.recordsProcessed).toBe(4);
    expect(first.header.minecraftVersion).toBe('1.21.4');
    expect(settled).toHaveLength(1);
    expect(settled[0]).toMatchObject({ outcome: 'ignored', evidence: 'noop-timeout' });
    expect(first.audit.snapshot(2)?.open).toBe(false);
    expect(first.audit.snapshot(2)?.slotCount).toBe(63);

    const second = await replayJournal(path);
    expect(JSON.stringify(second.audit.windows())).toBe(JSON.stringify(first.audit.windows()));
    expect(JSON.stringify(second.audit.resyncs())).toBe(JSON.stringify(first.audit.resyncs()));
    expect(JSON.stringify(second.diagnostics)).toBe(JSON.stringify(first.diagnostics));
  });

  it('rejects version mismatches and empty record sets', async () => {
    const path = await writeFixture();
    await expect(replayJournal(path, { version: '1.20.4' })).rejects.toBeInstanceOf(
      ReplayVersionMismatchError,
    );

    const header = createJournalHeader({
      minecraftVersion: '1.21.4',
      protocolVersion: 769,
    });
    expect(() => replayRecords([], { header })).toThrow(ReplayError);
  });
});
