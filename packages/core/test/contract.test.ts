import { resolveCapabilities } from '@window-audit/protocol';
import { describe, expect, it } from 'vitest';
import {
  ingestSuiteRecord,
  isSuitePacketRecord,
  ProtocolError,
  SUITE_PACKET_CONTRACT,
  type SuitePacketRecord,
  toAuditRecord,
  WindowAudit,
} from '../src/index.js';

const cap = resolveCapabilities('1.21.4');
const emptySlot = (): Record<string, unknown> => ({ itemCount: 0 });

function packet(overrides: Partial<SuitePacketRecord> = {}): SuitePacketRecord {
  return {
    v: SUITE_PACKET_CONTRACT,
    seq: 1,
    t: 0,
    dir: 's2c',
    state: 'play',
    name: cap.packets.openWindow,
    payload: { windowId: 3, inventoryType: 2, windowTitle: { text: 'Vault' } },
    stream: 'observed',
    origin: 'server',
    replayable: false,
    ...overrides,
  };
}

function newAudit(): WindowAudit {
  return new WindowAudit({ version: '1.21.4', timers: 'manual', now: () => 0 });
}

const contentPayload = (): Record<string, unknown> => {
  const items: unknown[] = Array.from({ length: 27 }, emptySlot);
  items[0] = { itemId: 1, itemCount: 5 };
  return { windowId: 3, stateId: 4, items, carriedItem: emptySlot() };
};

describe('suite/1 packet adapter', () => {
  it('ingests a canonical open window and content stream', () => {
    const instance = newAudit();
    try {
      expect(ingestSuiteRecord(instance, cap, packet())).toBe(true);
      expect(
        ingestSuiteRecord(
          instance,
          cap,
          packet({
            seq: 2,
            t: 10,
            name: cap.packets.content,
            payload: contentPayload(),
          }),
        ),
      ).toBe(true);

      const snapshot = instance.snapshot(3);
      expect(snapshot?.initialized).toBe(true);
      expect(snapshot?.stateId).toBe(4);
      expect(snapshot?.slots[0]).toMatchObject({ id: 1, count: 5 });
      expect(instance.stats().packets).toBe(2);
    } finally {
      instance.end();
    }
  });

  it('maps c2s to serverbound and preserves seq and t', () => {
    const record = toAuditRecord(
      cap,
      packet({
        dir: 'c2s',
        seq: 9,
        t: 123.5,
        name: cap.packets.click,
        payload: {
          windowId: 3,
          stateId: 4,
          slot: 0,
          mouseButton: 0,
          mode: 0,
          changedSlots: [],
          cursorItem: emptySlot(),
        },
      }),
    );
    expect(record).toMatchObject({ kind: 'click', windowId: 3, stateId: 4, seq: 9, t: 123.5 });
  });

  it('returns null for packets the interpreter does not model', () => {
    expect(toAuditRecord(cap, packet({ name: 'not_a_window_packet' }))).toBeNull();
  });

  it('returns null when the direction does not match the packet', () => {
    const record = toAuditRecord(cap, packet({ dir: 's2c', name: cap.packets.click, payload: {} }));
    expect(record).toBeNull();
  });

  it('rejects invalid envelopes instead of guessing', () => {
    expect(() => toAuditRecord(cap, packet({ v: 'suite.packet/2' as never }))).toThrow(
      ProtocolError,
    );
    expect(() => toAuditRecord(cap, packet({ seq: -1 }))).toThrow(/seq/);
    expect(() => toAuditRecord(cap, packet({ t: Number.NaN }))).toThrow(/t /);
    expect(() => toAuditRecord(cap, packet({ state: 'invalid' as never }))).toThrow(/state/);
    expect(() => toAuditRecord(cap, packet({ stream: 'guess' as never }))).toThrow(/stream/);

    expect(isSuitePacketRecord(packet())).toBe(true);
    expect(isSuitePacketRecord({ ...packet(), stream: undefined })).toBe(false);
    expect(isSuitePacketRecord({ ...packet(), v: 'suite.packet/2' })).toBe(false);
  });

  it('surfaces malformed payloads', () => {
    expect(() =>
      toAuditRecord(cap, packet({ payload: { inventoryType: 2, windowTitle: { text: 'Vault' } } })),
    ).toThrow(/windowId/);
  });

  it('skips effective and synthetic records to avoid double-applying state', () => {
    const instance = newAudit();
    try {
      expect(ingestSuiteRecord(instance, cap, packet({ stream: 'effective' }))).toBe(false);
      expect(ingestSuiteRecord(instance, cap, packet({ stream: 'synthetic' }))).toBe(false);
      expect(instance.stats().packets).toBe(0);
    } finally {
      instance.end();
    }
  });
});
