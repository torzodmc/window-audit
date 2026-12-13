import { WindowAudit } from '@window-audit/core';
import type { ItemStack } from '@window-audit/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Mutator, MutatorError } from '../src/index.js';

const stone = (count = 1): ItemStack => ({ id: 1, count });
const dirt = (count = 1): ItemStack => ({ id: 3, count });

class Harness {
  readonly audit: WindowAudit;
  seq = 0;
  clock = 0;

  constructor(version = '1.21.4') {
    this.audit = new WindowAudit({
      version,
      now: () => this.clock,
      timers: 'manual',
    });
  }

  feed(record: Record<string, unknown>): number {
    this.seq += 1;
    this.clock += 10;
    this.audit.ingest({ ...record, seq: this.seq, t: this.clock } as never);
    return this.clock;
  }

  open(windowId = 2, type = 2): void {
    this.feed({ kind: 'openWindow', windowId, type, titleRaw: null, titleText: 'Chest' });
  }

  content(
    stateId: number,
    changes: Record<number, ItemStack | null> = {},
    cursor: ItemStack | null = null,
    windowId = 2,
  ): void {
    const size = this.audit.snapshot(windowId)?.slotCount ?? 63;
    const items = new Array<ItemStack | null>(size).fill(null);
    for (const [slot, item] of Object.entries(changes)) items[Number(slot)] = item;
    this.feed({ kind: 'content', windowId, stateId, items, cursor });
  }
}

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

function setup(
  options: {
    version?: string;
    send?: (name: string, data: unknown) => void;
    dryRun?: boolean;
    emitPrediction?: boolean;
    requireSettled?: boolean;
    maxClicksPerSecond?: number;
    settleTimeoutMs?: number;
    sleep?: (ms: number) => Promise<void>;
    now?: () => number;
  } = {},
): { harness: Harness; sent: Array<{ name: string; data: any }>; mutator: Mutator } {
  const harness = new Harness(options.version);
  harness.open();
  harness.content(0, { 13: dirt(2), 27: stone(64) }, stone(64));
  const sent: Array<{ name: string; data: any }> = [];
  const mutator = new Mutator({
    audit: harness.audit,
    dryRun: options.dryRun,
    emitPrediction: options.emitPrediction,
    requireSettled: options.requireSettled,
    maxClicksPerSecond: options.maxClicksPerSecond ?? 0,
    settleTimeoutMs: options.settleTimeoutMs ?? 5,
    sleep: options.sleep,
    now: options.now,
    sendToServer:
      options.send ??
      ((name, data) => {
        sent.push({ name, data });
      }),
  });
  cleanups.push(() => harness.audit.end());
  return { harness, sent, mutator };
}

describe('Mutator packet building', () => {
  it('builds a version-shaped click packet with no prediction by default', async () => {
    const { harness, sent, mutator } = setup();
    const result = await mutator.click({ slot: 13, button: 0 });
    expect(result.outcome).toBe('not-settled');
    expect(result.pendingId).toMatch(/^pc-\d+$/);
    expect(result.windowId).toBe(2);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.name).toBe('window_click');
    expect(sent[0]!.data).toMatchObject({
      windowId: 2,
      stateId: 0,
      slot: 13,
      mouseButton: 0,
      mode: 0,
      changedSlots: [],
      cursorItem: { itemCount: 64, itemId: 1 },
    });
    expect(harness.audit.pending()).toHaveLength(1);
    expect(harness.audit.pending()[0]).toMatchObject({
      id: result.pendingId,
      windowId: 2,
      slot: 13,
      stateIdAtSend: 0,
      prediction: { changedSlots: [], cursor: stone(64) },
      predictionSource: 'packet',
    });
  });

  it('encodes 1.20.4 NBT-shaped slots', async () => {
    const { sent, mutator } = setup({ version: '1.20.4', emitPrediction: true });
    await mutator.click({ slot: 13, button: 0 });
    expect(sent[0]!.data.changedSlots).toEqual([
      { location: 13, item: { present: true, itemId: 1, itemCount: 64 } },
    ]);
    expect(sent[0]!.data.cursorItem).toEqual({ present: true, itemId: 3, itemCount: 2 });
  });

  it('projects a left-click swap when emitPrediction is enabled', async () => {
    const { harness, sent, mutator } = setup({ emitPrediction: true });
    await mutator.click({ slot: 13, button: 0 });
    expect(sent[0]!.data.changedSlots).toEqual([
      { location: 13, item: { itemCount: 64, itemId: 1 } },
    ]);
    expect(sent[0]!.data.cursorItem).toEqual({ itemCount: 2, itemId: 3 });
    expect(harness.audit.snapshot(2)?.slots[13]).toEqual(stone(64));
    expect(harness.audit.snapshot(2)?.cursor).toEqual(dirt(2));
  });

  it('projects mode 2 hotbar swaps through the layout', async () => {
    const { sent, mutator } = setup({ emitPrediction: true });
    await mutator.hotbarSwap({ slot: 13, hotbar: 0 });
    const data = sent[0]!.data;
    expect(data.mode).toBe(2);
    expect(data.mouseButton).toBe(0);
    expect(data.changedSlots).toEqual(
      expect.arrayContaining([
        { location: 13, item: { itemCount: 0 } },
        { location: 54, item: { itemCount: 2, itemId: 3 } },
      ]),
    );
    expect(data.cursorItem).toEqual({ itemCount: 64, itemId: 1 });
  });

  it('builds shift-click, drop and creative-set packets', async () => {
    const { sent, mutator } = setup();
    await mutator.shiftClick({ slot: 13, button: 0 });
    await mutator.drop({ slot: 13, all: true });
    await mutator.creativeSet({ slot: 5, item: stone(3) });
    expect(sent.map((entry) => entry.name)).toEqual([
      'window_click',
      'window_click',
      'set_creative_slot',
    ]);
    expect(sent[0]!.data).toMatchObject({ mode: 1, mouseButton: 0, slot: 13 });
    expect(sent[1]!.data).toMatchObject({ mode: 4, mouseButton: 1, slot: 13 });
    expect(sent[2]!.data).toEqual({
      slot: 5,
      item: { itemCount: 3, itemId: 1 },
    });
  });

  it('expands drags into start/add/end phases with a shared state id', async () => {
    const { harness, sent, mutator } = setup();
    harness.content(1, {}, stone(64));
    const results = await mutator.drag({ button: 'left', slots: [13, 14] });
    expect(results).toHaveLength(4);
    expect(sent.map((entry) => entry.data)).toMatchObject([
      { slot: -999, mouseButton: 1, mode: 5, stateId: 1 },
      { slot: 13, mouseButton: 0, mode: 5, stateId: 1 },
      { slot: 14, mouseButton: 0, mode: 5, stateId: 1 },
      { slot: -999, mouseButton: 0, mode: 5, stateId: 1 },
    ]);
    expect(harness.audit.pending()).toHaveLength(4);
    expect(sent[0]!.data.cursorItem).toEqual({ itemCount: 64, itemId: 1 });
  });

  it('refuses exact clicks on 1.21.5+ hashed-slot versions', async () => {
    const { sent, mutator } = setup({ version: '1.21.5' });

    await expect(mutator.click({ slot: 13, button: 0 })).rejects.toMatchObject({
      code: 'UNSUPPORTED_VERSION',
    });
    await expect(mutator.drag({ button: 'left', slots: [13] })).rejects.toMatchObject({
      code: 'UNSUPPORTED_VERSION',
    });
    expect(sent).toEqual([]);
  });

  it('returns not-settled immediately in dry-run mode', async () => {
    const { sent, mutator } = setup({ dryRun: true });
    const result = await mutator.click({ slot: 13, button: 0, timeoutMs: 5 });
    expect(result.outcome).toBe('not-settled');
    expect(result.latencyMs).toBeNull();
    expect(sent).toEqual([]);
  });
});

describe('Mutator validation and limits', () => {
  it('rejects missing and ambiguous windows', async () => {
    const harness = new Harness();
    const mutator = new Mutator({ audit: harness.audit, dryRun: true });
    cleanups.push(() => harness.audit.end());
    await expect(mutator.click({ slot: 0, button: 0 })).rejects.toMatchObject({
      code: 'WINDOW_NOT_OPEN',
    });
  });

  it('reports ambiguous windows when windowId is omitted', async () => {
    const { harness, mutator } = setup();
    harness.open(3, 2);
    await expect(mutator.click({ slot: 0, button: 0 })).rejects.toMatchObject({
      code: 'WINDOW_AMBIGUOUS',
    });
  });

  it('validates slots, modes and pending barriers', async () => {
    const { harness, mutator } = setup({ requireSettled: true });
    await expect(mutator.click({ slot: 999, button: 0 })).rejects.toMatchObject({
      code: 'SLOT_OUT_OF_RANGE',
    });
    await expect(
      mutator.click({ slot: 0, button: 0, mode: 3 as unknown as 0 }),
    ).rejects.toMatchObject({ code: 'INVALID_MODE' });

    await mutator.click({ slot: 13, button: 0, timeoutMs: 5 });
    expect(harness.audit.pending()).toHaveLength(1);
    await expect(mutator.click({ slot: 13, button: 0 })).rejects.toMatchObject({
      code: 'UNRESOLVED_PENDING',
    });
  });

  it('validates drag requests', async () => {
    const { harness, mutator } = setup();
    await expect(mutator.drag({ button: 'left', slots: [13, 13] })).rejects.toMatchObject({
      code: 'INVALID_DRAG',
    });
    await expect(mutator.drag({ button: 'left', slots: [13, 999] })).rejects.toMatchObject({
      code: 'INVALID_DRAG',
    });
    await expect(mutator.drag({ button: 'left', slots: [] })).rejects.toMatchObject({
      code: 'INVALID_DRAG',
    });
    expect(harness.audit.pending()).toEqual([]);
  });

  it('requires a transport unless dryRun is set', async () => {
    const harness = new Harness();
    harness.open();
    harness.content(0);
    const mutator = new Mutator({ audit: harness.audit });
    cleanups.push(() => harness.audit.end());
    await expect(mutator.click({ slot: 0, button: 0 })).rejects.toBeInstanceOf(MutatorError);
    await expect(mutator.click({ slot: 0, button: 0 })).rejects.toMatchObject({
      code: 'NO_TRANSPORT',
    });
  });

  it('rate limits with a token bucket', async () => {
    let clock = 0;
    const sleeps: number[] = [];
    const { mutator } = setup({
      maxClicksPerSecond: 1,
      now: () => clock,
      sleep: async (ms) => {
        sleeps.push(ms);
        clock += ms;
      },
    });
    await mutator.click({ slot: 13, button: 0 });
    await mutator.click({ slot: 13, button: 0 });
    expect(sleeps).toHaveLength(1);
    expect(sleeps[0]).toBeGreaterThanOrEqual(1000);
  });

  it('settles accepted when the transport sends matching content', async () => {
    const { harness, mutator } = setup();
    const live = new Mutator({
      audit: harness.audit,
      emitPrediction: true,
      maxClicksPerSecond: 0,
      sendToServer: () => {
        harness.clock += 100;
        const predicted = harness.audit.snapshot(2)!;
        harness.feed({
          kind: 'content',
          windowId: 2,
          stateId: 1,
          items: predicted.slots.map((item) => item),
          cursor: dirt(2),
        });
      },
    });
    const result = await live.click({ slot: 13, button: 0, timeoutMs: 500 });
    expect(result.outcome).toBe('accepted');
    expect(result.evidence).toBe('full-content-match');
    expect(mutator).toBeDefined();
  });
});
