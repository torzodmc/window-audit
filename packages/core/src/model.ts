import type { ItemStack, ProtocolCapabilities, WindowLayout } from '@window-audit/protocol';
import { resolveLayout } from '@window-audit/protocol';
import type { GhostRecord, PendingClick, ResyncRecord } from './types.js';

export interface WindowInternal {
  id: number;
  type: unknown;
  titleRaw: unknown;
  titleText: string | null;
  layout: WindowLayout | null;
  open: boolean;
  provisional: boolean;
  openedAt: number;
  closedAt: number | null;
  initialized: boolean;
  slots: Array<ItemStack | null>;
  cursor: ItemStack | null;
  serverSlots: Array<ItemStack | null>;
  serverCursor: ItemStack | null;
  stateId: number | null;
  lastStateId: number | null;
  properties: Map<number, number>;
  pending: PendingClick[];
  settled: PendingClick[];
  resyncHistory: ResyncRecord[];
  ghostHistory: GhostRecord[];
  activeGhosts: Map<string, GhostRecord>;
}

export function createWindow(
  id: number,
  options: {
    type?: unknown;
    titleRaw?: unknown;
    titleText?: string | null;
    layout?: WindowLayout | null;
    open?: boolean;
    provisional?: boolean;
    openedAt: number;
    initialized?: boolean;
    slots?: Array<ItemStack | null>;
    stateId?: number | null;
  },
): WindowInternal {
  const slots = options.slots
    ? [...options.slots]
    : new Array(options.layout?.slotCount ?? 0).fill(null);
  return {
    id,
    type: options.type ?? null,
    titleRaw: options.titleRaw ?? null,
    titleText: options.titleText ?? null,
    layout: options.layout ?? null,
    open: options.open ?? false,
    provisional: options.provisional ?? false,
    openedAt: options.openedAt,
    closedAt: null,
    initialized: options.initialized ?? false,
    slots,
    cursor: null,
    serverSlots: [...slots],
    serverCursor: null,
    stateId: options.stateId === undefined ? 0 : options.stateId,
    lastStateId: null,
    properties: new Map(),
    pending: [],
    settled: [],
    resyncHistory: [],
    ghostHistory: [],
    activeGhosts: new Map(),
  };
}

export function createPlayerWindow(
  capabilities: ProtocolCapabilities,
  now: number,
): WindowInternal {
  const layout = resolveLayout(capabilities, -1);
  return createWindow(0, {
    type: 'minecraft:inventory',
    titleRaw: null,
    titleText: null,
    layout,
    open: true,
    provisional: false,
    openedAt: now,
    slots: new Array(layout?.slotCount ?? 46).fill(null),
    stateId: null,
  });
}

export function getSlot(window: WindowInternal, slot: number): ItemStack | null {
  if (slot < 0 || slot >= window.slots.length) return null;
  return window.slots[slot] ?? null;
}

export function getServerSlot(window: WindowInternal, slot: number): ItemStack | null {
  if (slot < 0 || slot >= window.serverSlots.length) return null;
  return window.serverSlots[slot] ?? null;
}

export function resizeWindow(window: WindowInternal, count: number): void {
  if (window.slots.length === count) return;
  if (count < window.slots.length) {
    window.slots = window.slots.slice(0, count);
    window.serverSlots = window.serverSlots.slice(0, count);
  } else {
    while (window.slots.length < count) window.slots.push(null);
    while (window.serverSlots.length < count) window.serverSlots.push(null);
  }
}
