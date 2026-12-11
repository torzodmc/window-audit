import { type ItemStack, resolveCapabilities } from '@window-audit/protocol';

export type TestItem = ItemStack;

export function item(id: number, count = 1): ItemStack {
  return { id, count };
}

export const stone = (count = 1): ItemStack => item(1, count);
export const dirt = (count = 1): ItemStack => item(3, count);
export const diamond = (count = 1): ItemStack => item(264, count);
export const stick = (count = 1): ItemStack => item(280, count);

/** Build a fixed-size slot array with sparse overrides. */
export function slots(
  changes: Record<number, ItemStack | null> = {},
  size = 63,
): Array<ItemStack | null> {
  const result = new Array<ItemStack | null>(size).fill(null);
  for (const [slot, value] of Object.entries(changes)) {
    const index = Number(slot);
    if (!Number.isInteger(index) || index < 0 || index >= size) {
      throw new RangeError(`slot ${slot} is outside 0..${size - 1}`);
    }
    result[index] = value;
  }
  return result;
}

/** Anonymous-NBT chat component used by 1.20.3+ window titles. */
export function nbtTitle(text: string): unknown {
  return {
    type: 'compound',
    name: '',
    value: { text: { type: 'string', value: text } },
  };
}

/**
 * Convert a canonical item to the raw slot shape the target version expects.
 * Simple items only: NBT/components are kept as parsed JSON when present.
 */
export function encodeSlot(version: string, value: ItemStack | null): unknown {
  const capabilities = resolveCapabilities(version);
  if (capabilities.itemShape === 'nbt') {
    if (!value) return { present: false };
    return {
      present: true,
      itemId: value.id,
      itemCount: value.count,
      ...(value.nbt === undefined ? {} : { nbtData: JSON.parse(value.nbt) }),
    };
  }
  if (!value) return { itemCount: 0 };
  return {
    itemCount: value.count,
    itemId: value.id,
    ...(value.components === undefined ? {} : { components: JSON.parse(value.components) }),
  };
}

export function encodeSlots(version: string, values: ReadonlyArray<ItemStack | null>): unknown[] {
  return values.map((value) => encodeSlot(version, value));
}

const MENU_IDS: Record<string, number> = {
  'minecraft:generic_9x1': 0,
  'minecraft:generic_9x2': 1,
  'minecraft:generic_9x3': 2,
  'minecraft:generic_9x4': 3,
  'minecraft:generic_9x5': 4,
  'minecraft:generic_9x6': 5,
  'minecraft:generic_3x3': 6,
  'minecraft:crafter_3x3': 7,
  'minecraft:anvil': 8,
  'minecraft:beacon': 9,
  'minecraft:blast_furnace': 10,
  'minecraft:brewing_stand': 11,
  'minecraft:crafting': 12,
  'minecraft:furnace': 13,
  'minecraft:grindstone': 14,
  'minecraft:hopper': 15,
  'minecraft:lectern': 16,
  'minecraft:loom': 17,
  'minecraft:merchant': 18,
  'minecraft:shulker_box': 19,
  'minecraft:smithing': 20,
  'minecraft:smoker': 21,
  'minecraft:cartography_table': 22,
  'minecraft:stonecutter': 23,
};

/** Resolve a friendly menu name to the numeric id sent by 1.20+. */
export function menuId(type: number | string): number {
  if (typeof type === 'number') return type;
  const id = MENU_IDS[type];
  if (id === undefined) {
    throw new RangeError(
      `unknown menu type ${JSON.stringify(type)}; use a numeric id or one of ${Object.keys(MENU_IDS).join(', ')}`,
    );
  }
  return id;
}
