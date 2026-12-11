import {
  canonicalizeItem,
  type ItemStack,
  itemFingerprint,
  itemsEqual,
  snapshotHash,
} from '@window-audit/protocol';
import { describe, expect, it } from 'vitest';

const legacyItem = (id: number, count: number, nbtData?: unknown) => ({
  present: true as const,
  itemId: id,
  itemCount: count,
  ...(nbtData === undefined ? {} : { nbtData }),
});

const modernItem = (
  id: number,
  count: number,
  options: {
    components?: unknown[];
    removeComponents?: unknown[];
  } = {},
) => ({
  itemCount: count,
  itemId: id,
  addedComponentCount: options.components?.length ?? 0,
  removedComponentCount: options.removeComponents?.length ?? 0,
  components: options.components ?? [],
  removeComponents: options.removeComponents ?? [],
});

describe('canonicalizeItem', () => {
  it('returns null for empty legacy slots', () => {
    expect(canonicalizeItem({ present: false })).toBeNull();
    expect(canonicalizeItem({ present: true, itemId: 0, itemCount: 1 })).toBeNull();
    expect(canonicalizeItem({ present: true, itemId: 5, itemCount: 0 })).toBeNull();
    expect(canonicalizeItem({ present: true, itemId: -1, itemCount: 2 })).toBeNull();
    expect(canonicalizeItem(null)).toBeNull();
    expect(canonicalizeItem(undefined)).toBeNull();
  });

  it('canonicalizes a legacy (1.20.4) item', () => {
    expect(canonicalizeItem(legacyItem(5, 12))).toEqual({ id: 5, count: 12 });
  });

  it('sorts NBT keys recursively and encodes buffers', () => {
    const item = canonicalizeItem(
      legacyItem(1, 1, {
        b: 1,
        a: { d: 2, c: 3 },
        blob: Buffer.from([1, 2, 3]),
      }),
    );

    expect(item).toEqual({
      id: 1,
      count: 1,
      nbt: '{"a":{"c":3,"d":2},"b":1,"blob":{"$b64":"AQID"}}',
    });
  });

  it('accepts item aliases used by synthetic fixtures', () => {
    expect(canonicalizeItem({ item: 4, count: 2 })).toEqual({ id: 4, count: 2 });
    expect(canonicalizeItem({ id: 4, count: 2 })).toEqual({ id: 4, count: 2 });
  });

  it('returns null for empty modern (1.20.5+) slots', () => {
    expect(canonicalizeItem({ itemCount: 0 })).toBeNull();
    expect(canonicalizeItem({ itemCount: 3, itemId: 0 })).toBeNull();
    expect(canonicalizeItem({ itemCount: 3, itemId: -2 })).toBeNull();
  });

  it('canonicalizes modern items with added components', () => {
    const item = canonicalizeItem(
      modernItem(7, 3, {
        components: [{ type: 'max_stack_size', data: 64 }],
      }),
    );

    expect(item).toEqual({
      id: 7,
      count: 3,
      components: '[{"data":64,"type":"max_stack_size"}]',
    });
  });

  it('records removed components separately from added components', () => {
    const item = canonicalizeItem(
      modernItem(9, 1, {
        components: [{ type: 'custom_name', data: { text: 'Named' } }],
        removeComponents: [{ type: 'max_stack_size' }],
      }),
    );

    expect(item).not.toBeNull();
    expect(JSON.parse(item?.components ?? 'null')).toEqual({
      added: [{ data: { text: 'Named' }, type: 'custom_name' }],
      removed: [{ type: 'max_stack_size' }],
    });
  });

  it('is insensitive to source key order for NBT and components', () => {
    const first = canonicalizeItem(legacyItem(1, 1, { a: 1, b: { c: 2, d: 3 } }));
    const second = canonicalizeItem(legacyItem(1, 1, { b: { d: 3, c: 2 }, a: 1 }));
    expect(first).toEqual(second);

    const modernFirst = canonicalizeItem(
      modernItem(2, 1, { components: [{ data: { b: 2, a: 1 }, type: 'x' }] }),
    );
    const modernSecond = canonicalizeItem(
      modernItem(2, 1, { components: [{ type: 'x', data: { a: 1, b: 2 } }] }),
    );
    expect(modernFirst).toEqual(modernSecond);
  });
});

describe('itemsEqual', () => {
  const base: ItemStack = { id: 1, count: 2, nbt: '{"a":1}', components: '[]' };

  it('compares nulls exactly', () => {
    expect(itemsEqual(null, null)).toBe(true);
    expect(itemsEqual(base, null)).toBe(false);
    expect(itemsEqual(null, base)).toBe(false);
  });

  it('compares every canonical field', () => {
    expect(itemsEqual(base, { ...base })).toBe(true);
    expect(itemsEqual(base, { ...base, id: 2 })).toBe(false);
    expect(itemsEqual(base, { ...base, count: 3 })).toBe(false);
    expect(itemsEqual(base, { ...base, nbt: '{"a":2}' })).toBe(false);
    expect(itemsEqual(base, { ...base, components: '["x"]' })).toBe(false);
    expect(itemsEqual(base, { ...base, components: undefined })).toBe(false);
  });
});

describe('itemFingerprint', () => {
  it('returns a stable sha256 hex digest', () => {
    const item = { id: 1, count: 2, nbt: '{"a":1,"b":2}' };
    const fingerprint = itemFingerprint(item);

    expect(fingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(itemFingerprint({ nbt: '{"a":1,"b":2}', count: 2, id: 1 })).toBe(fingerprint);
    expect(itemFingerprint(null)).toMatch(/^[0-9a-f]{64}$/);
    expect(itemFingerprint(null)).toBe(itemFingerprint(null));
  });

  it('changes when the item changes', () => {
    expect(itemFingerprint({ id: 1, count: 1 })).not.toBe(itemFingerprint({ id: 1, count: 2 }));
    expect(itemFingerprint({ id: 1, count: 1, nbt: '{"a":1}' })).not.toBe(
      itemFingerprint({ id: 1, count: 1, nbt: '{"a":2}' }),
    );
  });
});

describe('snapshotHash', () => {
  const sword: ItemStack = { id: 1, count: 1, nbt: '{"display":{"Name":"Sword"}}' };
  const apple: ItemStack = { id: 2, count: 5 };

  it('returns a stable sha256 hex digest', () => {
    const hash = snapshotHash([sword, null, apple], apple);
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(snapshotHash([sword, null, apple], apple)).toBe(hash);
  });

  it('is insensitive to item key order but sensitive to slot order', () => {
    const reordered: ItemStack = {
      nbt: '{"display":{"Name":"Sword"}}',
      count: 1,
      id: 1,
    };
    expect(snapshotHash([reordered, null, apple], apple)).toBe(
      snapshotHash([sword, null, apple], apple),
    );
    expect(snapshotHash([apple, null, sword], apple)).not.toBe(
      snapshotHash([sword, null, apple], apple),
    );
  });

  it('includes the cursor and distinguishes empty from one empty slot', () => {
    expect(snapshotHash([sword], null)).not.toBe(snapshotHash([sword], apple));
    expect(snapshotHash([], null)).not.toBe(snapshotHash([null], null));
  });
});
