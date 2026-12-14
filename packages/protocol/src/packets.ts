import type { ProtocolCapabilities } from './capabilities.js';
import { ProtocolError } from './errors.js';
import { canonicalizeItem, type ItemStack } from './items.js';
import { extractTitleText } from './titles.js';

export type Direction = 'clientbound' | 'serverbound';

export interface NormalizedOpenWindow {
  kind: 'openWindow';
  windowId: number;
  type: unknown;
  titleRaw: unknown;
  titleText: string | null;
}

export interface NormalizedCloseWindow {
  kind: 'closeWindow';
  windowId: number;
}

export interface NormalizedContent {
  kind: 'content';
  windowId: number;
  stateId: number;
  items: Array<ItemStack | null>;
  cursor: ItemStack | null;
}

export interface NormalizedSetSlot {
  kind: 'setSlot';
  windowId: number;
  stateId: number;
  slot: number;
  item: ItemStack | null;
}

export interface NormalizedProperty {
  kind: 'property';
  windowId: number;
  property: number;
  value: number;
}

export interface NormalizedClick {
  kind: 'click';
  windowId: number;
  stateId: number;
  slot: number;
  button: number;
  mode: number;
  changedSlots: Array<{ location: number; item: ItemStack | null }>;
  cursorItem: ItemStack | null;
}

export interface NormalizedCreativeSlot {
  kind: 'creativeSlot';
  slot: number;
  item: ItemStack | null;
}

export type NormalizedRecord =
  | NormalizedOpenWindow
  | NormalizedCloseWindow
  | NormalizedContent
  | NormalizedSetSlot
  | NormalizedProperty
  | NormalizedClick
  | NormalizedCreativeSlot;

function malformed(packet: string, detail: string): ProtocolError {
  return new ProtocolError('MALFORMED_PACKET', `Malformed ${packet} packet: ${detail}`);
}

function payloadObject(packet: string, data: unknown): Record<string, unknown> {
  if (typeof data !== 'object' || data === null || Array.isArray(data)) {
    throw malformed(packet, 'payload must be an object');
  }
  return data as Record<string, unknown>;
}

function hasOwn(object: Record<string, unknown>, key: string): boolean {
  return Object.hasOwn(object, key);
}

function requireField(packet: string, object: Record<string, unknown>, key: string): void {
  if (!hasOwn(object, key)) {
    throw malformed(packet, `missing required field "${key}"`);
  }
}

function requireNumber(packet: string, object: Record<string, unknown>, key: string): number {
  const value = object[key];
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw malformed(packet, `field "${key}" must be a finite number`);
  }
  return value;
}

function requireArray(packet: string, object: Record<string, unknown>, key: string): unknown[] {
  const value = object[key];
  if (!Array.isArray(value)) {
    throw malformed(packet, `field "${key}" must be an array`);
  }
  return value;
}

/**
 * Map one raw minecraft-protocol packet payload to a semantic record.
 *
 * Unknown packet names and known names in the wrong direction return null.
 * Missing or malformed required fields throw ProtocolError('MALFORMED_PACKET').
 * Packet names come from the capabilities object, not version strings.
 */
export function normalizePacket(
  cap: ProtocolCapabilities,
  dir: Direction,
  name: string,
  data: unknown,
): NormalizedRecord | null {
  if (dir !== 'clientbound' && dir !== 'serverbound') {
    throw new ProtocolError('MALFORMED_PACKET', `Unknown packet direction: ${String(dir)}`);
  }

  const packets = cap.packets;

  if (name === packets.openWindow) {
    if (dir !== 'clientbound') return null;
    const payload = payloadObject(name, data);
    const windowId = requireNumber(name, payload, 'windowId');
    const type = requireNumber(name, payload, 'inventoryType');
    requireField(name, payload, 'windowTitle');
    const titleRaw = payload.windowTitle;
    return {
      kind: 'openWindow',
      windowId,
      type,
      titleRaw,
      titleText: extractTitleText(titleRaw),
    };
  }

  if (name === packets.closeWindow) {
    if (dir !== 'clientbound') return null;
    const payload = payloadObject(name, data);
    return {
      kind: 'closeWindow',
      windowId: requireNumber(name, payload, 'windowId'),
    };
  }

  if (name === packets.content) {
    if (dir !== 'clientbound') return null;
    const payload = payloadObject(name, data);
    const windowId = requireNumber(name, payload, 'windowId');
    const stateId = requireNumber(name, payload, 'stateId');
    // Empty slots canonicalize to null; the public ItemStack[] shape mirrors
    // the plan's semantic records while retaining null entries at runtime.
    const items = requireArray(name, payload, 'items').map((item) =>
      canonicalizeItem(item),
    ) as ItemStack[];

    let cursor: ItemStack | null;
    if (hasOwn(payload, 'carriedItem')) {
      cursor = canonicalizeItem(payload.carriedItem);
    } else if (cap.hasCarriedItem) {
      throw malformed(name, 'missing required field "carriedItem"');
    } else {
      cursor = null;
    }

    return { kind: 'content', windowId, stateId, items, cursor };
  }

  if (name === packets.setSlot) {
    if (dir !== 'clientbound') return null;
    const payload = payloadObject(name, data);
    requireField(name, payload, 'item');
    return {
      kind: 'setSlot',
      windowId: requireNumber(name, payload, 'windowId'),
      stateId: requireNumber(name, payload, 'stateId'),
      slot: requireNumber(name, payload, 'slot'),
      item: canonicalizeItem(payload.item),
    };
  }

  if (name === packets.property) {
    if (dir !== 'clientbound') return null;
    const payload = payloadObject(name, data);
    return {
      kind: 'property',
      windowId: requireNumber(name, payload, 'windowId'),
      property: requireNumber(name, payload, 'property'),
      value: requireNumber(name, payload, 'value'),
    };
  }

  if (name === packets.click) {
    if (dir !== 'serverbound') return null;
    const payload = payloadObject(name, data);
    const changedSlotsRaw = requireArray(name, payload, 'changedSlots');
    const hashedClick = cap.clickSlotShape === 'hashed';
    const changedSlots = changedSlotsRaw.map((entry, index) => {
      const label = `changedSlots[${index}]`;
      if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
        throw malformed(name, `${label} must be an object`);
      }
      const slot = entry as Record<string, unknown>;
      // On 1.21.5+, empty option<HashedSlot> values decode as undefined. The
      // suite/1 canonical JSON encoder omits undefined object fields, so an
      // omitted item is the canonical representation of an empty hashed slot.
      if (!hashedClick) requireField(name, slot, 'item');
      return {
        location: requireNumber(name, slot, 'location'),
        item: canonicalizeItem(slot.item),
      };
    });

    if (!hashedClick) requireField(name, payload, 'cursorItem');

    return {
      kind: 'click',
      windowId: requireNumber(name, payload, 'windowId'),
      stateId: requireNumber(name, payload, 'stateId'),
      slot: requireNumber(name, payload, 'slot'),
      button: requireNumber(name, payload, 'mouseButton'),
      mode: requireNumber(name, payload, 'mode'),
      changedSlots,
      cursorItem: canonicalizeItem(payload.cursorItem),
    };
  }

  if (packets.creativeSlot !== null && name === packets.creativeSlot) {
    if (dir !== 'serverbound') return null;
    const payload = payloadObject(name, data);
    requireField(name, payload, 'item');
    return {
      kind: 'creativeSlot',
      slot: requireNumber(name, payload, 'slot'),
      item: canonicalizeItem(payload.item),
    };
  }

  return null;
}
