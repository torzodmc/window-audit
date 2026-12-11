import { createHash } from 'node:crypto';

export interface ItemStack {
  id: number;
  count: number;
  nbt?: string;
  components?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Convert a value into a stable, JSON-safe tree: sorted object keys, Buffers
 * encoded as `{ $b64 }`, bigints as `{ $n }`, undefined dropped from objects
 * and encoded as null inside arrays, cycles replaced with null.
 */
function normalizeForJson(value: unknown, seen: WeakSet<object>): unknown {
  if (value === undefined) return undefined;
  if (value === null) return null;

  const kind = typeof value;
  if (kind === 'bigint') return { $n: (value as bigint).toString() };
  if (kind === 'number') return Number.isFinite(value as number) ? value : null;
  if (kind === 'string' || kind === 'boolean') return value;
  if (kind !== 'object') return null;

  if (Buffer.isBuffer(value)) return { $b64: value.toString('base64') };
  if (value instanceof Uint8Array) {
    return {
      $b64: Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString('base64'),
    };
  }

  if (Array.isArray(value)) {
    return value.map((entry) => {
      const normalized = normalizeForJson(entry, seen);
      return normalized === undefined ? null : normalized;
    });
  }

  if (seen.has(value as object)) return null;
  seen.add(value as object);

  const result: Record<string, unknown> = {};
  for (const key of Object.keys(value as Record<string, unknown>).sort()) {
    const normalized = normalizeForJson((value as Record<string, unknown>)[key], seen);
    if (normalized !== undefined) result[key] = normalized;
  }

  seen.delete(value as object);
  return result;
}

/**
 * Deterministic JSON used for NBT/components strings, fingerprints and
 * snapshot hashes. Object key order never affects the output.
 */
export function stableStringify(value: unknown): string {
  const normalized = normalizeForJson(value, new WeakSet());
  return JSON.stringify(normalized === undefined ? null : normalized);
}

function pickFiniteNumber(object: Record<string, unknown>, keys: readonly string[]): number | null {
  for (const key of keys) {
    const value = object[key];
    if (value === undefined || value === null) continue;
    if (typeof value !== 'number' || !Number.isFinite(value)) return null;
    return value;
  }
  return null;
}

/**
 * Canonicalize a raw minecraft-protocol slot into an ItemStack, or null for an
 * empty slot. Handles both the 1.20.4 shape (`present/itemId/itemCount/nbtData`)
 * and the 1.20.5+ shape (`itemCount/itemId/components/removeComponents`).
 */
export function canonicalizeItem(raw: unknown): ItemStack | null {
  if (!isRecord(raw)) return null;
  if (raw.present === false) return null;

  const id = pickFiniteNumber(raw, ['itemId', 'item', 'id']);
  if (id === null || id <= 0) return null;

  const count = pickFiniteNumber(raw, ['itemCount', 'count']);
  if (count === null || count <= 0) return null;

  const item: ItemStack = { id, count };

  const nbtRaw = raw.nbtData ?? raw.nbt;
  if (nbtRaw !== undefined && nbtRaw !== null) {
    item.nbt = stableStringify(nbtRaw);
  }

  if ('components' in raw || 'removeComponents' in raw || 'removedComponents' in raw) {
    const added = Array.isArray(raw.components) ? raw.components : [];
    const removedRaw = raw.removeComponents ?? raw.removedComponents;
    const removed = Array.isArray(removedRaw) ? removedRaw : [];
    item.components =
      removed.length > 0 ? stableStringify({ added, removed }) : stableStringify(added);
  }

  return item;
}

/** Exact structural equality; id, count, nbt and components all matter. */
export function itemsEqual(a: ItemStack | null, b: ItemStack | null): boolean {
  if (a === b) return true;
  if (a === null || b === null) return false;
  return a.id === b.id && a.count === b.count && a.nbt === b.nbt && a.components === b.components;
}

function sha256Hex(input: string): string {
  return createHash('sha256').update(input, 'utf8').digest('hex');
}

/** SHA-256 (hex) of the stable JSON form of the item, or of `null`. */
export function itemFingerprint(item: ItemStack | null): string {
  return sha256Hex(stableStringify(item));
}

/** SHA-256 (hex) of `{ slots, cursor }` in slot order using stable JSON. */
export function snapshotHash(
  slots: readonly (ItemStack | null)[],
  cursor: ItemStack | null,
): string {
  return sha256Hex(stableStringify({ slots, cursor }));
}
