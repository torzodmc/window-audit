import { FIXTURE_VERSIONS, resolveCapabilities, resolveLayout } from '@window-audit/protocol';
import { describe, expect, it } from 'vitest';

const chest9x3 = {
  slotCount: 63,
  inventoryStart: 27,
  inventoryEnd: 63,
  hotbarStart: 54,
  craftingResultSlot: -1,
  containerStart: 0,
  containerEnd: 27,
  requiresConfirmation: true,
};

const chest9x6 = {
  slotCount: 90,
  inventoryStart: 54,
  inventoryEnd: 90,
  hotbarStart: 81,
  craftingResultSlot: -1,
  containerStart: 0,
  containerEnd: 54,
  requiresConfirmation: true,
};

const furnace = {
  slotCount: 39,
  inventoryStart: 3,
  inventoryEnd: 39,
  hotbarStart: 30,
  craftingResultSlot: 2,
  containerStart: 0,
  containerEnd: 3,
  requiresConfirmation: true,
};

const craftingTable = {
  slotCount: 46,
  inventoryStart: 10,
  inventoryEnd: 46,
  hotbarStart: 37,
  craftingResultSlot: 0,
  containerStart: 0,
  containerEnd: 10,
  requiresConfirmation: true,
};

const playerInventory = {
  slotCount: 46,
  inventoryStart: 9,
  inventoryEnd: 45,
  hotbarStart: 36,
  craftingResultSlot: 0,
  containerStart: 0,
  containerEnd: 9,
  requiresConfirmation: true,
};

describe('resolveLayout', () => {
  it.each(FIXTURE_VERSIONS)('resolves chest layouts for %s', (version) => {
    const cap = resolveCapabilities(version);

    expect(resolveLayout(cap, 2)).toEqual(chest9x3);
    expect(resolveLayout(cap, 5)).toEqual(chest9x6);
  });

  it.each(FIXTURE_VERSIONS)('resolves furnace, crafting, and player layouts for %s', (version) => {
    const cap = resolveCapabilities(version);

    expect(resolveLayout(cap, 14)).toEqual(furnace);
    expect(resolveLayout(cap, 12)).toEqual(craftingTable);
    expect(resolveLayout(cap, -1)).toEqual(playerInventory);
  });

  it('resolves the player inventory by its registry name too', () => {
    const cap = resolveCapabilities('1.21.4');
    expect(resolveLayout(cap, 'minecraft:inventory')).toEqual(playerInventory);
  });

  it('accepts string menu names', () => {
    const cap = resolveCapabilities('1.20.4');
    expect(resolveLayout(cap, 'minecraft:generic_9x3')).toEqual(chest9x3);
  });

  it('returns null for an unknown menu type without a slot count hint', () => {
    const cap = resolveCapabilities('1.20.4');
    expect(resolveLayout(cap, 9999)).toBeNull();
    expect(resolveLayout(cap, { unknown: true })).toBeNull();
  });

  it('uses the slot count hint to construct unknown container layouts', () => {
    const cap = resolveCapabilities('1.21.1');
    expect(resolveLayout(cap, 9999, 27)).toEqual({
      slotCount: 63,
      inventoryStart: 27,
      inventoryEnd: 63,
      hotbarStart: 54,
      craftingResultSlot: -1,
      containerStart: 0,
      containerEnd: 27,
      requiresConfirmation: true,
    });
  });

  it('ignores the hint for known menu types', () => {
    const cap = resolveCapabilities('1.21.4');
    expect(resolveLayout(cap, 2, 999)).toEqual(chest9x3);
  });

  it('caches resolved layouts per version, type, and hint', () => {
    const cap = resolveCapabilities('1.20.4');
    const first = resolveLayout(cap, 5);
    const second = resolveLayout(cap, 5);
    expect(second).toBe(first);
  });

  it('returns frozen layouts', () => {
    const layout = resolveLayout(resolveCapabilities('1.20.4'), 2);
    expect(layout).not.toBeNull();
    expect(Object.isFrozen(layout)).toBe(true);
  });
});
