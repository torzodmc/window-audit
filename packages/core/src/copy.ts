import { type ItemStack, itemsEqual } from '@window-audit/protocol';

export function cloneItem(item: ItemStack | null | undefined): ItemStack | null {
  if (!item) return null;
  return Object.freeze({ ...item });
}

export function cloneSlots(slots: ReadonlyArray<ItemStack | null>): Array<ItemStack | null> {
  return Object.freeze(slots.map((item) => cloneItem(item))) as Array<ItemStack | null>;
}

export function deepFreeze<T>(value: T, seen = new Set<unknown>()): T {
  if (value === null || typeof value !== 'object') return value;
  if (seen.has(value)) return value;
  seen.add(value);
  if (Array.isArray(value)) {
    for (const entry of value) deepFreeze(entry, seen);
  } else {
    for (const entry of Object.values(value as Record<string, unknown>)) deepFreeze(entry, seen);
  }
  return Object.freeze(value);
}

export function sameItem(a: ItemStack | null, b: ItemStack | null): boolean {
  return itemsEqual(a, b);
}
