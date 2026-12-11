import { type ItemStack, itemsEqual } from '@window-audit/protocol';
import type { PendingClick, PendingClickView, Prediction } from './types.js';

export interface ContentView {
  slots: ReadonlyArray<ItemStack | null>;
  cursor: ItemStack | null;
}

export interface PredictionInput {
  changedSlots: ReadonlyArray<{ location: number; item: ItemStack | null }>;
  /** The packet's final cursor; `undefined` means the field was absent. */
  cursorItem?: ItemStack | null;
}

export function buildPrediction(
  input: PredictionInput,
  currentCursor: ItemStack | null,
  onDuplicate: (location: number) => void,
): Prediction {
  const changedSlots = new Map<number, ItemStack | null>();
  let cursorFromDelta: ItemStack | null | undefined;

  for (const delta of input.changedSlots) {
    if (delta.location === -1) {
      cursorFromDelta = delta.item;
      continue;
    }
    if (changedSlots.has(delta.location)) onDuplicate(delta.location);
    changedSlots.set(delta.location, delta.item);
  }

  // `cursorItem` is always present on 1.20+ and is the final cursor; an explicit
  // null means "cursor is empty" and must win over a -1 changedSlots entry.
  const cursor = input.cursorItem !== undefined ? input.cursorItem : cursorFromDelta;
  const empty =
    changedSlots.size === 0 && (cursor === undefined || itemsEqual(cursor, currentCursor));

  return { changedSlots, cursor, empty };
}

export function predictionTouches(pending: PendingClick, slot: number): boolean {
  if (!pending.predicted) return false;
  if (slot === -1) return pending.predicted.cursor !== undefined;
  return pending.predicted.changedSlots.has(slot);
}

export function predictionMatches(pending: PendingClick, content: ContentView): boolean {
  const predicted = pending.predicted;
  if (!predicted || predicted.empty) return false;
  for (const [slot, item] of predicted.changedSlots) {
    if (!itemsEqual(content.slots[slot] ?? null, item)) return false;
  }
  if (predicted.cursor !== undefined && !itemsEqual(content.cursor, predicted.cursor)) {
    return false;
  }
  return true;
}

export function predictionReverts(pending: PendingClick, content: ContentView): boolean {
  const predicted = pending.predicted;
  if (!predicted || predicted.empty) return false;
  for (const slot of predicted.changedSlots.keys()) {
    if (!itemsEqual(content.slots[slot] ?? null, pending.preSlots[slot] ?? null)) return false;
  }
  if (predicted.cursor !== undefined && !itemsEqual(content.cursor, pending.preCursor)) {
    return false;
  }
  return true;
}

export function applyPrediction(
  clientSlots: Array<ItemStack | null>,
  clientCursor: ItemStack | null,
  prediction: Prediction,
): { cursor: ItemStack | null } {
  for (const [slot, item] of prediction.changedSlots) {
    if (slot >= 0 && slot < clientSlots.length) clientSlots[slot] = item;
  }
  return { cursor: prediction.cursor === undefined ? clientCursor : prediction.cursor };
}

export function toPendingView(pending: PendingClick, now: number): PendingClickView {
  return {
    id: pending.id,
    windowId: pending.windowId,
    slot: pending.slot,
    button: pending.button,
    mode: pending.mode,
    stateIdAtSend: pending.stateIdAtSend,
    sentAt: pending.sentAt,
    ageMs: Math.max(0, now - pending.sentAt),
    prediction: pending.predicted
      ? {
          changedSlots: [...pending.predicted.changedSlots.entries()]
            .sort(([a], [b]) => a - b)
            .map(([slot, item]) => ({ slot, item })),
          ...(pending.predicted.cursor === undefined ? {} : { cursor: pending.predicted.cursor }),
        }
      : null,
    predictionSource: pending.predictionSource,
  };
}

export function toClickPredictionView(prediction: Prediction | null): {
  changedSlots: Array<{ slot: number; item: ItemStack | null }>;
  cursor?: ItemStack | null;
} | null {
  if (!prediction) return null;
  return {
    changedSlots: [...prediction.changedSlots.entries()]
      .sort(([a], [b]) => a - b)
      .map(([slot, item]) => ({ slot, item })),
    ...(prediction.cursor === undefined ? {} : { cursor: prediction.cursor }),
  };
}
