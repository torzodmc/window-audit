import type {
  ClickSettledEvent,
  PendingOutcome,
  SettlementEvidence,
  WindowAudit,
  WindowSnapshot,
} from '@window-audit/core';
import { WaitForTimeoutError } from '@window-audit/core';
import { type ItemStack, itemsEqual, type ProtocolCapabilities } from '@window-audit/protocol';
import { MutatorError } from './errors.js';
import { type Rule, RuleEngine } from './rules.js';

export interface MutatorOptions {
  audit: WindowAudit;
  sendToServer?: (name: string, data: unknown) => void;
  now?: () => number;
  dryRun?: boolean;
  /** Refuse to click while any pending exists in the target window. */
  requireSettled?: boolean;
  /** Token-bucket rate; default 20 clicks/s. `0` disables limiting. */
  maxClicksPerSecond?: number;
  /** Include predicted changedSlots in outgoing click packets. Default false. */
  emitPrediction?: boolean;
  /** Default observation timeout: pending timeout (3s) + 1s. */
  settleTimeoutMs?: number;
  rules?: Rule[] | RuleEngine;
  session?: unknown;
  sleep?: (ms: number) => Promise<void>;
}

export interface ClickRequest {
  windowId?: number;
  slot: number;
  button: 0 | 1;
  mode?: 0 | 1 | 2 | 4 | 6;
  timeoutMs?: number;
}

export interface DragRequest {
  windowId?: number;
  button: 'left' | 'right' | 'middle';
  slots: number[];
  timeoutMs?: number;
}

export interface RawClickPacket {
  windowId: number;
  stateId?: number;
  slot: number;
  mouseButton: number;
  mode: number;
  changedSlots?: Array<{ location: number; item: ItemStack | null }>;
  cursorItem?: ItemStack | null;
}

export type MutatorOutcome = PendingOutcome | 'not-settled';

export interface MutatorResult {
  pendingId: string | null;
  windowId: number;
  outcome: MutatorOutcome;
  evidence: SettlementEvidence | null;
  latencyMs: number | null;
  packet: unknown;
}

const VALID_MODES = new Set([0, 1, 2, 4, 6]);
const DRAG_MASKS = { left: 1, right: 2, middle: 4 } as const;

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function encodeSlot(capabilities: ProtocolCapabilities, item: ItemStack | null): unknown {
  if (capabilities.itemShape === 'nbt') {
    if (!item) return { present: false };
    return {
      present: true,
      itemId: item.id,
      itemCount: item.count,
      ...(item.nbt === undefined ? {} : { nbtData: JSON.parse(item.nbt) }),
    };
  }
  if (!item) return { itemCount: 0 };
  return {
    itemCount: item.count,
    itemId: item.id,
    ...(item.components === undefined ? {} : { components: JSON.parse(item.components) }),
  };
}

function withCount(item: ItemStack, count: number): ItemStack | null {
  if (count <= 0) return null;
  return { ...item, count };
}

/**
 * 1.21.5+ replaced full-item click slots with `HashedSlot` (CRC32C component
 * hashes). window-audit cannot compute those hashes, so refuse to emit a
 * packet that the server would reject or silently correct.
 */
function assertExactClickPrediction(capabilities: ProtocolCapabilities): void {
  if (capabilities.exactClickPrediction) return;
  throw new MutatorError(
    'UNSUPPORTED_VERSION',
    `window-audit cannot build exact click packets for Minecraft ${capabilities.minecraftVersion}: ` +
      '1.21.5+ encodes changedSlots/cursorItem as HashedSlot component hashes. ' +
      'Action building is gated at 1.21.4; use raw replay or a hashed-safe action layer.',
  );
}

/**
 * Builds protocol-correct clicks/drags and registers each intent with the
 * analyzer *before* writing it to the wire. It never implements game rules.
 */
export class Mutator {
  readonly audit: WindowAudit;
  private readonly sendToServer?: (name: string, data: unknown) => void;
  private readonly now: () => number;
  private readonly dryRun: boolean;
  private readonly requireSettled: boolean;
  private readonly maxClicksPerSecond: number;
  private readonly emitPrediction: boolean;
  private readonly settleTimeoutMs: number;
  private readonly engine: RuleEngine;
  private readonly session: unknown;
  private readonly sleep: (ms: number) => Promise<void>;
  private gate: Promise<void> = Promise.resolve();
  private tokens: number;
  private lastRefill: number;

  constructor(options: MutatorOptions) {
    this.audit = options.audit;
    this.sendToServer = options.sendToServer;
    this.now = options.now ?? (() => Date.now());
    this.dryRun = options.dryRun ?? false;
    this.requireSettled = options.requireSettled ?? false;
    this.maxClicksPerSecond = options.maxClicksPerSecond ?? 20;
    if (!Number.isFinite(this.maxClicksPerSecond) || this.maxClicksPerSecond < 0) {
      throw new MutatorError('RATE_LIMITED', 'maxClicksPerSecond must be a non-negative number');
    }
    this.emitPrediction = options.emitPrediction ?? false;
    this.settleTimeoutMs = options.settleTimeoutMs ?? 4000;
    this.engine =
      options.rules instanceof RuleEngine ? options.rules : new RuleEngine(options.rules ?? []);
    this.session = options.session;
    this.sleep = options.sleep ?? defaultSleep;
    this.tokens = this.maxClicksPerSecond;
    this.lastRefill = this.now();
  }

  rules(): RuleEngine {
    return this.engine;
  }

  async click(request: ClickRequest): Promise<MutatorResult> {
    const mode = request.mode ?? 0;
    if (!VALID_MODES.has(mode)) {
      throw new MutatorError('INVALID_MODE', `click mode ${mode} is not supported`);
    }
    return this.perform({
      windowId: request.windowId,
      slot: request.slot,
      button: request.button,
      mode,
      timeoutMs: request.timeoutMs,
    });
  }

  shiftClick(request: Omit<ClickRequest, 'mode'>): Promise<MutatorResult> {
    return this.perform({
      windowId: request.windowId,
      slot: request.slot,
      button: request.button,
      mode: 1,
      timeoutMs: request.timeoutMs,
    });
  }

  hotbarSwap(
    request: Omit<ClickRequest, 'mode' | 'button'> & { hotbar: number },
  ): Promise<MutatorResult> {
    if (!Number.isInteger(request.hotbar) || request.hotbar < 0 || request.hotbar > 8) {
      throw new MutatorError('INVALID_MODE', `hotbar index must be 0..8, got ${request.hotbar}`);
    }
    return this.perform({
      windowId: request.windowId,
      slot: request.slot,
      button: request.hotbar,
      mode: 2,
      timeoutMs: request.timeoutMs,
    });
  }

  drop(
    request: Omit<ClickRequest, 'mode' | 'button' | 'slot'> & { slot?: number; all?: boolean },
  ): Promise<MutatorResult> {
    return this.perform({
      windowId: request.windowId,
      slot: request.slot ?? -999,
      button: request.all ? 1 : 0,
      mode: 4,
      timeoutMs: request.timeoutMs,
    });
  }

  /**
   * Expand a drag into start/add/end packets. Every phase gets its own pending
   * (as on the wire) and timeout.
   */
  async drag(request: DragRequest): Promise<MutatorResult[]> {
    assertExactClickPrediction(this.audit.capabilitiesView());
    const snapshot = this.resolveWindow(request.windowId);
    const mask = DRAG_MASKS[request.button];
    if (!mask) throw new MutatorError('INVALID_DRAG', `invalid drag button ${request.button}`);
    if (!Array.isArray(request.slots) || request.slots.length === 0) {
      throw new MutatorError('INVALID_DRAG', 'drag requires at least one slot');
    }
    if (request.slots.length > 64) {
      throw new MutatorError('INVALID_DRAG', 'drag cannot touch more than 64 slots');
    }
    const seen = new Set<number>();
    for (const slot of request.slots) {
      if (!Number.isInteger(slot) || slot < 0 || slot >= snapshot.slotCount) {
        throw new MutatorError(
          'INVALID_DRAG',
          `drag slot ${slot} is outside 0..${snapshot.slotCount - 1}`,
        );
      }
      if (seen.has(slot)) {
        throw new MutatorError('INVALID_DRAG', `drag slot ${slot} is repeated`);
      }
      seen.add(slot);
    }
    await this.waitForRateLimit(request.slots.length + 2);

    const stateId = this.stateIdFor(snapshot);
    const phases: Array<{ slot: number; button: number }> = [
      { slot: -999, button: mask },
      ...request.slots.map((slot) => ({ slot, button: 0 })),
      { slot: -999, button: 0 },
    ];
    const pendingIds: Array<string | null> = [];
    const packets: unknown[] = [];
    for (const phase of phases) {
      const packet = {
        windowId: snapshot.id,
        stateId,
        slot: phase.slot,
        mouseButton: phase.button,
        mode: 5,
        changedSlots: [],
        cursorItem: encodeSlot(this.audit.capabilitiesView(), snapshot.cursor),
      };
      pendingIds.push(this.registerIntent(packet, [], snapshot.cursor));
      packets.push(packet);
    }
    const waits = pendingIds.map((pendingId) =>
      pendingId ? this.armSettlement(pendingId, request.timeoutMs) : null,
    );
    if (!this.dryRun) {
      for (const packet of packets) this.send(packet);
    }
    const results: MutatorResult[] = [];
    for (let index = 0; index < phases.length; index += 1) {
      results.push(
        await this.finishResult(
          snapshot.id,
          pendingIds[index]!,
          packets[index],
          waits[index]!,
          request.timeoutMs,
        ),
      );
    }
    return results;
  }

  async creativeSet(request: { slot: number; item: ItemStack | null }): Promise<MutatorResult> {
    const snapshot = this.resolveWindow();
    this.assertSlot(snapshot, request.slot);
    const name = 'set_creative_slot';
    const data = {
      slot: request.slot,
      item: encodeSlot(this.audit.capabilitiesView(), request.item),
    };
    if (!this.dryRun) this.send(data, name);
    return {
      pendingId: null,
      windowId: snapshot.id,
      outcome: 'not-settled',
      evidence: null,
      latencyMs: null,
      packet: data,
    };
  }

  rawClick(packet: RawClickPacket): Promise<MutatorResult> {
    const snapshot = this.resolveWindow(packet.windowId);
    this.assertSlot(snapshot, packet.slot);
    const stateId = this.stateIdFor(snapshot);
    return this.perform({
      windowId: snapshot.id,
      slot: packet.slot,
      button: packet.mouseButton,
      mode: packet.mode,
      stateId,
      changedSlots: packet.changedSlots,
      cursorItem: packet.cursorItem,
    });
  }

  private async perform(input: {
    windowId?: number;
    slot: number;
    button: number;
    mode: number;
    timeoutMs?: number;
    stateId?: number;
    changedSlots?: Array<{ location: number; item: ItemStack | null }>;
    cursorItem?: ItemStack | null;
  }): Promise<MutatorResult> {
    assertExactClickPrediction(this.audit.capabilitiesView());
    const snapshot = this.resolveWindow(input.windowId);
    this.assertSlot(snapshot, input.slot);
    if (this.requireSettled && snapshot.pending.length > 0) {
      throw new MutatorError(
        'UNRESOLVED_PENDING',
        `window ${snapshot.id} already has ${snapshot.pending.length} pending click(s)`,
      );
    }
    const stateId = input.stateId ?? this.stateIdFor(snapshot);
    await this.waitForRateLimit(1);

    const projected = this.emitPrediction
      ? this.project(snapshot, input.slot, input.button, input.mode)
      : null;
    const changedSlots = projected?.changedSlots ?? input.changedSlots ?? [];
    const cursorItem =
      projected !== null ? projected.cursorItem : (input.cursorItem ?? snapshot.cursor);

    const packet = {
      windowId: snapshot.id,
      stateId,
      slot: input.slot,
      mouseButton: input.button,
      mode: input.mode,
      changedSlots: changedSlots.map((delta) => ({
        location: delta.location,
        item: encodeSlot(this.audit.capabilitiesView(), delta.item),
      })),
      cursorItem: encodeSlot(this.audit.capabilitiesView(), cursorItem),
    };
    const pendingId = this.registerIntent(packet, changedSlots, cursorItem);
    const wait = pendingId ? this.armSettlement(pendingId, input.timeoutMs) : null;
    if (!this.dryRun) this.send(packet);
    return this.finishResult(snapshot.id, pendingId, packet, wait, input.timeoutMs);
  }

  private registerIntent(
    packet: {
      windowId: number;
      stateId: number;
      slot: number;
      mouseButton: number;
      mode: number;
    },
    changedSlots?: Array<{ location: number; item: ItemStack | null }>,
    cursorItem?: ItemStack | null,
  ): string | null {
    const id = this.audit.ingestClick({
      windowId: packet.windowId,
      stateId: packet.stateId,
      slot: packet.slot,
      button: packet.mouseButton,
      mode: packet.mode,
      changedSlots: changedSlots ?? [],
      cursorItem: cursorItem === undefined ? null : cursorItem,
    });
    if (!id) {
      throw new MutatorError(
        'WINDOW_NOT_OPEN',
        `window ${packet.windowId} is not open; click intent was not registered`,
      );
    }
    return id;
  }

  private armSettlement(
    pendingId: string,
    timeoutMs = this.settleTimeoutMs,
  ): Promise<ClickSettledEvent | null> {
    return this.audit
      .waitForEvent('clickSettled', (event) => event.pendingId === pendingId, { timeoutMs })
      .catch((error: unknown) => {
        if (error instanceof WaitForTimeoutError) return null;
        throw error;
      });
  }

  private async finishResult(
    windowId: number,
    pendingId: string | null,
    packet: unknown,
    wait: Promise<ClickSettledEvent | null> | null,
    timeoutMs?: number,
  ): Promise<MutatorResult> {
    let settled: ClickSettledEvent | null = null;
    if (wait && !this.dryRun) settled = await wait;
    return {
      pendingId,
      windowId,
      outcome: settled ? settled.outcome : 'not-settled',
      evidence: settled ? settled.evidence : null,
      latencyMs: settled ? settled.latencyMs : null,
      packet,
    };
  }

  private resolveWindow(windowId?: number): WindowSnapshot {
    if (windowId !== undefined) {
      const snapshot = this.audit.snapshot(windowId);
      if (!snapshot || !snapshot.open) {
        throw new MutatorError('WINDOW_NOT_OPEN', `window ${windowId} is not open`);
      }
      return snapshot;
    }
    const open = this.audit.windows().filter((window) => window.open && window.id !== 0);
    if (open.length === 0) {
      throw new MutatorError('WINDOW_NOT_OPEN', 'no open container window; pass windowId');
    }
    if (open.length > 1) {
      throw new MutatorError(
        'WINDOW_AMBIGUOUS',
        `multiple open container windows (${open.map((window) => window.id).join(', ')}); pass windowId`,
      );
    }
    const snapshot = this.audit.snapshot(open[0]!.id);
    if (!snapshot) {
      throw new MutatorError('WINDOW_NOT_OPEN', `window ${open[0]!.id} disappeared`);
    }
    return snapshot;
  }

  private assertSlot(snapshot: WindowSnapshot, slot: number): void {
    if (slot === -999) return;
    if (!Number.isInteger(slot) || slot < 0 || slot >= snapshot.slotCount) {
      throw new MutatorError(
        'SLOT_OUT_OF_RANGE',
        `slot ${slot} is outside 0..${snapshot.slotCount - 1} (or -999)`,
      );
    }
  }

  private stateIdFor(snapshot: WindowSnapshot): number {
    const stateId = snapshot.stateId ?? 0;
    if (!Number.isInteger(stateId) || stateId < 0) {
      throw new MutatorError(
        'STALE_STATE',
        `window ${snapshot.id} has an invalid state id ${snapshot.stateId}`,
      );
    }
    return stateId;
  }

  /** Best-effort projection for modes 0/2/4; null means "do not predict". */
  private project(
    snapshot: WindowSnapshot,
    slot: number,
    button: number,
    mode: number,
  ): {
    changedSlots: Array<{ location: number; item: ItemStack | null }>;
    cursorItem: ItemStack | null;
  } | null {
    if (slot === -999) {
      if (mode === 4 && snapshot.cursor) {
        const next = button === 1 ? null : withCount(snapshot.cursor, snapshot.cursor.count - 1);
        return { changedSlots: [], cursorItem: next };
      }
      return null;
    }
    const target = snapshot.slots[slot] ?? null;
    if (mode === 0) {
      const changedSlots: Array<{ location: number; item: ItemStack | null }> = [];
      if (!itemsEqual(snapshot.cursor, target))
        changedSlots.push({ location: slot, item: snapshot.cursor });
      return { changedSlots, cursorItem: target };
    }
    if (mode === 2) {
      const inventoryStart = snapshot.layout?.inventoryStart;
      if (inventoryStart === undefined) return null;
      const hotbarSlot = inventoryStart + 27 + button;
      if (hotbarSlot < 0 || hotbarSlot >= snapshot.slotCount) return null;
      const hotbar = snapshot.slots[hotbarSlot] ?? null;
      const changedSlots: Array<{ location: number; item: ItemStack | null }> = [];
      if (!itemsEqual(hotbar, target)) changedSlots.push({ location: slot, item: hotbar });
      if (!itemsEqual(target, hotbar)) changedSlots.push({ location: hotbarSlot, item: target });
      return { changedSlots, cursorItem: snapshot.cursor };
    }
    if (mode === 4) {
      if (!target) return null;
      const next = button === 1 ? null : withCount(target, target.count - 1);
      if (itemsEqual(next, target)) return null;
      return {
        changedSlots: [{ location: slot, item: next }],
        cursorItem: snapshot.cursor,
      };
    }
    return null;
  }

  private send(packet: unknown, name = 'window_click'): void {
    if (this.dryRun) return;
    if (!this.sendToServer) {
      throw new MutatorError('NO_TRANSPORT', 'sendToServer is not configured and dryRun is false');
    }
    this.sendToServer(name, packet);
  }

  private async waitForRateLimit(count: number): Promise<void> {
    if (this.maxClicksPerSecond <= 0) return;
    const run = this.gate.then(async () => {
      for (let index = 0; index < count; index += 1) await this.takeToken();
    });
    this.gate = run.catch(() => undefined);
    await run;
  }

  private async takeToken(): Promise<void> {
    const rate = this.maxClicksPerSecond;
    const now = this.now();
    const elapsed = Math.max(0, now - this.lastRefill);
    this.lastRefill = now;
    this.tokens = Math.min(rate, this.tokens + (elapsed / 1000) * rate);
    if (this.tokens < 1) {
      const waitMs = Math.ceil(((1 - this.tokens) / rate) * 1000);
      await this.sleep(waitMs);
      const after = this.now();
      this.lastRefill = after;
      this.tokens = Math.min(rate, this.tokens + (waitMs / 1000) * rate);
    }
    this.tokens = Math.max(0, this.tokens - 1);
  }
}

/** True when both stacks are empty or structurally equal. */
export function sameItem(a: ItemStack | null, b: ItemStack | null): boolean {
  return itemsEqual(a, b);
}
