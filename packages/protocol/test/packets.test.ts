import {
  canonicalizeItem,
  type NormalizedContent,
  normalizePacket,
  type ProtocolCapabilities,
  ProtocolError,
  resolveCapabilities,
} from '@window-audit/protocol';
import { describe, expect, it } from 'vitest';

const cap204 = resolveCapabilities('1.20.4');
const cap211 = resolveCapabilities('1.21.1');
const cap214 = resolveCapabilities('1.21.4');
const cap2111 = resolveCapabilities('1.21.11');

const legacyItem = (id: number, count: number, nbtData?: unknown) => ({
  present: true as const,
  itemId: id,
  itemCount: count,
  ...(nbtData === undefined ? {} : { nbtData }),
});

const legacyEmpty = { present: false as const };

const modernItem = (
  id: number,
  count: number,
  options: { components?: unknown[]; removeComponents?: unknown[] } = {},
) => ({
  itemCount: count,
  itemId: id,
  addedComponentCount: options.components?.length ?? 0,
  removedComponentCount: options.removeComponents?.length ?? 0,
  components: options.components ?? [],
  removeComponents: options.removeComponents ?? [],
});

const nbtTitle = {
  type: 'compound',
  name: '',
  value: { text: { type: 'string', name: '', value: 'Chest' } },
};

function expectMalformed(run: () => unknown): void {
  expect(run).toThrowError(ProtocolError);
  try {
    run();
  } catch (error) {
    expect((error as ProtocolError).code).toBe('MALFORMED_PACKET');
  }
}

describe('normalizePacket', () => {
  describe('clientbound', () => {
    it('normalizes open_window with an NBT title', () => {
      const record = normalizePacket(cap204, 'clientbound', 'open_window', {
        windowId: 2,
        inventoryType: 2,
        windowTitle: nbtTitle,
      });

      expect(record).toEqual({
        kind: 'openWindow',
        windowId: 2,
        type: 2,
        titleRaw: nbtTitle,
        titleText: 'Chest',
      });
    });

    it('normalizes open_window with a JSON title below 1.20.3', () => {
      const cap = {
        ...cap204,
        titleKind: 'json',
      } as ProtocolCapabilities;

      const record = normalizePacket(cap, 'clientbound', 'open_window', {
        windowId: 3,
        inventoryType: 5,
        windowTitle: '{"text":"Storage","color":"gray"}',
      });

      expect(record).toEqual({
        kind: 'openWindow',
        windowId: 3,
        type: 5,
        titleRaw: '{"text":"Storage","color":"gray"}',
        titleText: 'Storage',
      });
    });

    it('normalizes close_window', () => {
      expect(normalizePacket(cap204, 'clientbound', 'close_window', { windowId: 11 })).toEqual({
        kind: 'closeWindow',
        windowId: 11,
      });
    });

    it('normalizes 1.20.4 window_items with empty slots and NBT', () => {
      const record = normalizePacket(cap204, 'clientbound', 'window_items', {
        windowId: 2,
        stateId: 7,
        items: [legacyEmpty, legacyItem(1, 64, { display: { Name: 'Sword' } }), legacyItem(2, 3)],
        carriedItem: legacyItem(5, 1),
      });

      expect(record).toEqual({
        kind: 'content',
        windowId: 2,
        stateId: 7,
        items: [
          null,
          { id: 1, count: 64, nbt: '{"display":{"Name":"Sword"}}' },
          { id: 2, count: 3 },
        ],
        cursor: { id: 5, count: 1 },
      });
    });

    it('normalizes 1.21.x window_items with components', () => {
      const rawComponentItem = modernItem(4, 2, {
        components: [{ type: 'custom_name', data: { text: 'Named' } }],
        removeComponents: [{ type: 'max_stack_size' }],
      });
      const record = normalizePacket(cap214, 'clientbound', 'window_items', {
        windowId: 6,
        stateId: 12,
        items: [{ itemCount: 0 }, rawComponentItem],
        carriedItem: { itemCount: 0 },
      }) as NormalizedContent;

      expect(record.kind).toBe('content');
      expect(record.windowId).toBe(6);
      expect(record.stateId).toBe(12);
      expect(record.items[0]).toBeNull();
      expect(record.items[1]).toEqual(canonicalizeItem(rawComponentItem));
      expect(record.cursor).toBeNull();
    });

    it('normalizes set_slot including the cursor slot (-1)', () => {
      expect(
        normalizePacket(cap211, 'clientbound', 'set_slot', {
          windowId: 2,
          stateId: 8,
          slot: 12,
          item: modernItem(1, 1, { components: [{ type: 'max_stack_size', data: 16 }] }),
        }),
      ).toEqual({
        kind: 'setSlot',
        windowId: 2,
        stateId: 8,
        slot: 12,
        item: {
          id: 1,
          count: 1,
          components: '[{"data":16,"type":"max_stack_size"}]',
        },
      });

      expect(
        normalizePacket(cap204, 'clientbound', 'set_slot', {
          windowId: 2,
          stateId: 9,
          slot: -1,
          item: legacyEmpty,
        }),
      ).toEqual({ kind: 'setSlot', windowId: 2, stateId: 9, slot: -1, item: null });
    });

    it('normalizes craft_progress_bar', () => {
      expect(
        normalizePacket(cap204, 'clientbound', 'craft_progress_bar', {
          windowId: 4,
          property: 2,
          value: 150,
        }),
      ).toEqual({ kind: 'property', windowId: 4, property: 2, value: 150 });
    });
  });

  describe('serverbound', () => {
    it('normalizes window_click with changed slots and cursor item', () => {
      const record = normalizePacket(cap204, 'serverbound', 'window_click', {
        windowId: 2,
        stateId: 9,
        slot: 12,
        mouseButton: 1,
        mode: 0,
        changedSlots: [
          { location: 12, item: legacyItem(1, 1) },
          { location: -1, item: legacyItem(5, 2) },
        ],
        cursorItem: legacyItem(5, 2),
      });

      expect(record).toEqual({
        kind: 'click',
        windowId: 2,
        stateId: 9,
        slot: 12,
        button: 1,
        mode: 0,
        changedSlots: [
          { location: 12, item: { id: 1, count: 1 } },
          { location: -1, item: { id: 5, count: 2 } },
        ],
        cursorItem: { id: 5, count: 2 },
      });
    });

    it('accepts empty changed slot entries and an empty cursor', () => {
      expect(
        normalizePacket(cap204, 'serverbound', 'window_click', {
          windowId: 2,
          stateId: 0,
          slot: 0,
          mouseButton: 0,
          mode: 5,
          changedSlots: [{ location: 0, item: legacyEmpty }],
          cursorItem: legacyEmpty,
        }),
      ).toEqual({
        kind: 'click',
        windowId: 2,
        stateId: 0,
        slot: 0,
        button: 0,
        mode: 5,
        changedSlots: [{ location: 0, item: null }],
        cursorItem: null,
      });
    });

    it('normalizes set_creative_slot', () => {
      expect(
        normalizePacket(cap204, 'serverbound', 'set_creative_slot', {
          slot: 36,
          item: legacyItem(1, 64),
        }),
      ).toEqual({ kind: 'creativeSlot', slot: 36, item: { id: 1, count: 64 } });
    });

    it('normalizes modern set_creative_slot items', () => {
      const raw = modernItem(3, 1, { components: [{ type: 'damage', data: 10 }] });
      expect(
        normalizePacket(cap214, 'serverbound', 'set_creative_slot', { slot: 5, item: raw }),
      ).toEqual({ kind: 'creativeSlot', slot: 5, item: canonicalizeItem(raw) });
    });

    it('treats omitted optional hashed click items as empty on 1.21.5+', () => {
      expect(
        normalizePacket(cap2111, 'serverbound', 'window_click', {
          windowId: 1,
          stateId: 5,
          slot: 0,
          mouseButton: 0,
          mode: 0,
          changedSlots: [{ location: 0 }],
        }),
      ).toEqual({
        kind: 'click',
        windowId: 1,
        stateId: 5,
        slot: 0,
        button: 0,
        mode: 0,
        changedSlots: [{ location: 0, item: null }],
        cursorItem: null,
      });
    });
  });

  describe('dispatch and validation', () => {
    it('returns null for unknown packet names', () => {
      expect(normalizePacket(cap204, 'clientbound', 'player_info', {})).toBeNull();
      expect(normalizePacket(cap204, 'serverbound', 'chat_message', {})).toBeNull();
    });

    it('returns null for known packet names in the wrong direction', () => {
      expect(
        normalizePacket(cap204, 'serverbound', 'open_window', {
          windowId: 2,
          inventoryType: 2,
          windowTitle: nbtTitle,
        }),
      ).toBeNull();
      expect(
        normalizePacket(cap204, 'clientbound', 'window_click', {
          windowId: 2,
          stateId: 1,
          slot: 0,
          mouseButton: 0,
          mode: 0,
          changedSlots: [],
          cursorItem: legacyEmpty,
        }),
      ).toBeNull();
    });

    it('dispatches through capability packet names instead of hardcoding', () => {
      const custom = {
        ...cap204,
        packets: { ...cap204.packets, openWindow: 'custom_open_window' },
      } as unknown as ProtocolCapabilities;

      expect(
        normalizePacket(custom, 'clientbound', 'custom_open_window', {
          windowId: 1,
          inventoryType: 1,
          windowTitle: nbtTitle,
        }),
      ).toMatchObject({ kind: 'openWindow', windowId: 1, type: 1, titleText: 'Chest' });
    });

    it('throws MALFORMED_PACKET for a non-object payload', () => {
      expectMalformed(() => normalizePacket(cap204, 'clientbound', 'close_window', null));
      expectMalformed(() => normalizePacket(cap204, 'clientbound', 'close_window', []));
      expectMalformed(() => normalizePacket(cap204, 'clientbound', 'close_window', 'x'));
    });

    it.each([
      [
        'open_window missing windowTitle',
        'clientbound',
        'open_window',
        { windowId: 2, inventoryType: 2 },
      ],
      [
        'open_window string inventoryType',
        'clientbound',
        'open_window',
        { windowId: 2, inventoryType: 'chest', windowTitle: nbtTitle },
      ],
      ['close_window string id', 'clientbound', 'close_window', { windowId: '2' }],
      [
        'window_items missing stateId',
        'clientbound',
        'window_items',
        { windowId: 2, items: [], carriedItem: legacyEmpty },
      ],
      [
        'window_items non-array items',
        'clientbound',
        'window_items',
        { windowId: 2, stateId: 1, items: {}, carriedItem: legacyEmpty },
      ],
      [
        'window_items missing carriedItem',
        'clientbound',
        'window_items',
        { windowId: 2, stateId: 1, items: [] },
      ],
      ['set_slot missing item', 'clientbound', 'set_slot', { windowId: 2, stateId: 1, slot: 3 }],
      [
        'set_slot non-number slot',
        'clientbound',
        'set_slot',
        { windowId: 2, stateId: 1, slot: '3', item: legacyEmpty },
      ],
      [
        'craft_progress_bar string value',
        'clientbound',
        'craft_progress_bar',
        { windowId: 2, property: 0, value: '1' },
      ],
      [
        'window_click missing changedSlots',
        'serverbound',
        'window_click',
        {
          windowId: 2,
          stateId: 1,
          slot: 0,
          mouseButton: 0,
          mode: 0,
          cursorItem: legacyEmpty,
        },
      ],
      [
        'window_click non-array changedSlots',
        'serverbound',
        'window_click',
        {
          windowId: 2,
          stateId: 1,
          slot: 0,
          mouseButton: 0,
          mode: 0,
          changedSlots: {},
          cursorItem: legacyEmpty,
        },
      ],
      [
        'window_click null changed slot entry',
        'serverbound',
        'window_click',
        {
          windowId: 2,
          stateId: 1,
          slot: 0,
          mouseButton: 0,
          mode: 0,
          changedSlots: [null],
          cursorItem: legacyEmpty,
        },
      ],
      [
        'window_click changed slot without location',
        'serverbound',
        'window_click',
        {
          windowId: 2,
          stateId: 1,
          slot: 0,
          mouseButton: 0,
          mode: 0,
          changedSlots: [{ item: legacyEmpty }],
          cursorItem: legacyEmpty,
        },
      ],
      [
        'window_click changed slot without item',
        'serverbound',
        'window_click',
        {
          windowId: 2,
          stateId: 1,
          slot: 0,
          mouseButton: 0,
          mode: 0,
          changedSlots: [{ location: 0 }],
          cursorItem: legacyEmpty,
        },
      ],
      [
        'window_click missing cursorItem',
        'serverbound',
        'window_click',
        {
          windowId: 2,
          stateId: 1,
          slot: 0,
          mouseButton: 0,
          mode: 0,
          changedSlots: [],
        },
      ],
      ['set_creative_slot missing item', 'serverbound', 'set_creative_slot', { slot: 0 }],
    ])('throws MALFORMED_PACKET for %s', (_name, dir, packet, data) => {
      expectMalformed(() =>
        normalizePacket(cap204, dir as 'clientbound' | 'serverbound', packet, data),
      );
    });
  });
});
