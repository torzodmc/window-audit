import {
  type ItemStack,
  itemsEqual,
  type NormalizedRecord,
  normalizePacket,
  type ProtocolCapabilities,
  UnsupportedVersionError as ProtocolUnsupportedVersionError,
  resolveCapabilities,
  resolveLayout,
  type WindowLayout,
} from '@window-audit/protocol';
import { type Clock, RealClock } from './clock.js';
import { cloneItem, cloneSlots, deepFreeze } from './copy.js';
import { SafeEmitter } from './emitter.js';
import {
  AuditClosedError,
  ProtocolError,
  UnsupportedVersionError,
  WaitForTimeoutError,
} from './errors.js';
import {
  createPlayerWindow,
  createWindow,
  getServerSlot,
  getSlot,
  resizeWindow,
  type WindowInternal,
} from './model.js';
import {
  applyPrediction,
  buildPrediction,
  type ContentView,
  predictionMatches,
  predictionReverts,
  toClickPredictionView,
  toPendingView,
} from './pending.js';
import type {
  AuditRecord,
  AuditStats,
  ClickIntent,
  Diagnostic,
  DiagnosticCode,
  Direction,
  GhostEvent,
  GhostRecord,
  PendingClick,
  PendingClickView,
  PendingOutcome,
  ResyncCause,
  ResyncRecord,
  SettlementEvidence,
  SlotUpdateEvent,
  WaitOptions,
  WindowAuditEvents,
  WindowCloseEvent,
  WindowOpenEvent,
  WindowSnapshot,
  WindowSummary,
} from './types.js';

export interface WindowAuditOptions {
  version: string;
  pendingTimeoutMs?: number;
  prediction?: 'packet' | 'off';
  strict?: boolean;
  now?: () => number;
  /** Replay uses manual timers; live sessions use real timers. */
  timers?: 'real' | 'manual';
  layoutResolver?: (type: unknown, slotCountHint?: number) => WindowLayout | null;
  ignoreWindowTypes?: Array<string | number>;
  historyLimit?: number;
  logger?: {
    debug?(msg: string, meta?: unknown): void;
    warn?(msg: string, meta?: unknown): void;
    error?(msg: string, meta?: unknown): void;
  };
}

const DEFAULT_PENDING_TIMEOUT = 3000;
const DEFAULT_HISTORY_LIMIT = 1000;
const DEFAULT_DIAGNOSTIC_LIMIT = 1000;
const DEFAULT_WAIT_TIMEOUT = 10_000;

function abortError(): Error {
  if (typeof DOMException !== 'undefined')
    return new DOMException('The operation was aborted', 'AbortError');
  const error = new Error('The operation was aborted');
  error.name = 'AbortError';
  return error;
}

export class WindowAudit {
  readonly version: string;
  readonly capabilities: ProtocolCapabilities;
  readonly pendingTimeoutMs: number;
  readonly prediction: 'packet' | 'off';

  private readonly clock: Clock;
  private readonly strict: boolean;
  private readonly timers: 'real' | 'manual';
  private readonly historyLimit: number;
  private readonly layoutResolver?: (type: unknown, slotCountHint?: number) => WindowLayout | null;
  private readonly ignoreWindowTypes: Set<string>;
  private readonly logger?: WindowAuditOptions['logger'];

  private readonly windowsById = new Map<number, WindowInternal>();
  private readonly emitter: SafeEmitter<WindowAuditEvents>;
  private readonly timersById = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly diagnosticsRing: Diagnostic[] = [];
  private readonly statsState: AuditStats;
  private readonly pendingIdCounts = new Map<string, number>();

  private sequence = 0;
  private lastSeq = Number.NEGATIVE_INFINITY;
  private lastT = Number.NEGATIVE_INFINITY;
  private ended = false;
  private currentPacket: { name: string; dir: Direction } | null = null;

  constructor(options: WindowAuditOptions) {
    let capabilities: ProtocolCapabilities;
    try {
      capabilities = resolveCapabilities(options.version);
    } catch (error) {
      if (error instanceof ProtocolUnsupportedVersionError) {
        throw new UnsupportedVersionError(options.version);
      }
      throw error;
    }
    this.capabilities = capabilities;
    this.version = this.capabilities.minecraftVersion;
    this.pendingTimeoutMs = options.pendingTimeoutMs ?? DEFAULT_PENDING_TIMEOUT;
    this.prediction = options.prediction ?? 'packet';
    this.strict = options.strict ?? false;
    this.timers = options.timers ?? 'real';
    this.historyLimit = options.historyLimit ?? DEFAULT_HISTORY_LIMIT;
    this.layoutResolver = options.layoutResolver;
    this.ignoreWindowTypes = new Set((options.ignoreWindowTypes ?? []).map(String));
    this.logger = options.logger;
    this.clock = options.now ? { now: options.now } : new RealClock();
    this.emitter = new SafeEmitter<WindowAuditEvents>((event, error) => {
      this.addDiagnostic(
        'LISTENER_ERROR',
        `listener for ${String(event)} threw`,
        error instanceof Error ? { message: error.message } : { error: String(error) },
      );
      this.logger?.error?.('listener threw', { event, error });
    });
    this.statsState = {
      packets: 0,
      byName: {},
      windowsOpened: 0,
      windowsClosed: 0,
      clicksSent: 0,
      byOutcome: {
        accepted: 0,
        ignored: 0,
        'timed-out': 0,
        resynced: 0,
        abandoned: 0,
        pending: 0,
      },
      resyncs: 0,
      byCause: {
        'full-content': 0,
        'state-id-jump': 0,
        'state-id-backwards': 0,
        'forced-sync': 0,
      },
      ghostsOpened: 0,
      ghostsResolved: 0,
      diagnostics: 0,
    };

    const playerWindow = createPlayerWindow(this.capabilities, this.clock.now());
    this.windowsById.set(0, playerWindow);
  }

  // -------------------------------------------------------------------------
  // Ingestion
  // -------------------------------------------------------------------------

  ingestRaw(name: string, data: unknown, meta: { dir: Direction; t?: number; seq?: number }): void {
    this.assertOpen();
    const seq = meta.seq ?? ++this.sequence;
    if (meta.seq !== undefined) this.sequence = Math.max(this.sequence, meta.seq);
    const t = meta.t ?? this.clock.now();
    this.statsState.packets += 1;
    this.statsState.byName[name] = (this.statsState.byName[name] ?? 0) + 1;

    let normalized: NormalizedRecord | null;
    try {
      normalized = normalizePacket(this.capabilities, meta.dir, name, data);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (this.strict) {
        throw error instanceof ProtocolError
          ? error
          : new ProtocolError('MALFORMED_PACKET', message);
      }
      this.addDiagnostic('MALFORMED_PACKET', `${name}: ${message}`, data, undefined, {
        name,
        dir: meta.dir,
      });
      return;
    }
    if (!normalized) return;

    const record = { ...normalized, seq, t } as AuditRecord;
    this.currentPacket = { name, dir: meta.dir };
    try {
      this.applyRecord(record);
    } finally {
      this.currentPacket = null;
    }
  }

  ingest(record: AuditRecord): void {
    this.assertOpen();
    this.statsState.packets += 1;
    this.applyRecord(record);
  }

  private applyRecord(record: AuditRecord): void {
    if (
      !record ||
      typeof record !== 'object' ||
      typeof (record as { kind?: unknown }).kind !== 'string'
    ) {
      throw new ProtocolError('MALFORMED_RECORD', 'ingest() requires a normalized record');
    }
    const seq = record.seq;
    const t = record.t;
    if (!Number.isFinite(seq) || !Number.isFinite(t)) {
      throw new ProtocolError('MALFORMED_RECORD', 'record seq and t must be finite numbers');
    }
    if (seq <= this.lastSeq) {
      this.addDiagnostic('NON_MONOTONIC_SEQ', `record seq ${seq} after ${this.lastSeq}`);
      if (this.strict) throw new ProtocolError('NON_MONOTONIC_SEQ', `non-monotonic seq: ${seq}`);
    }
    if (t < this.lastT - 1) {
      this.addDiagnostic('NON_MONOTONIC_TIME', `record t ${t} after ${this.lastT}`);
      if (this.strict) throw new ProtocolError('NON_MONOTONIC_TIME', `non-monotonic time: ${t}`);
    }
    this.lastSeq = Math.max(this.lastSeq, seq);
    this.lastT = Math.max(this.lastT, t);
    this.sequence = Math.max(this.sequence, seq);

    this.processRecord(record);
    this.emitter.tick();
  }

  private processRecord(record: AuditRecord): void {
    switch (record.kind) {
      case 'openWindow':
        this.handleOpenWindow(record, record.seq, record.t);
        return;
      case 'closeWindow':
        this.handleCloseWindow(record.windowId, record.seq, record.t, 'server-close');
        return;
      case 'content':
        this.handleContent(record, record.seq, record.t);
        return;
      case 'setSlot':
        this.handleSetSlot(record, record.seq, record.t);
        return;
      case 'property':
        this.handleProperty(record.windowId, record.property, record.value);
        return;
      case 'click':
        this.handleClick(record, record.seq, record.t);
        return;
      case 'creativeSlot':
        // 0.1 journals creative slots but does not model them.
        return;
      case 'sessionEnd':
        this.end(record.reason ?? 'connection-end');
        return;
      default:
        return;
    }
  }

  end(reason = 'connection-end'): void {
    if (this.ended) return;
    this.ended = true;
    const at = this.clock.now();
    for (const window of this.windowsById.values()) {
      if (window.pending.length > 0) {
        for (const pending of [...window.pending]) {
          this.settlePending(pending, 'abandoned', 'window-close', 'high', at, pending.seq);
        }
      }
      if (window.activeGhosts.size > 0) {
        this.resolveAllGhosts(window, 'window-close', at);
      }
      if (window.open || window.provisional) {
        window.open = false;
        window.provisional = false;
        window.closedAt = at;
        if (window.id !== 0) {
          this.statsState.windowsClosed += 1;
          const payload: WindowCloseEvent = Object.freeze({
            windowId: window.id,
            reason: 'connection-end',
            at,
            seq: this.sequence,
          });
          this.emitter.emit('windowClose', payload);
        }
      }
    }
    for (const timer of this.timersById.values()) clearTimeout(timer);
    this.timersById.clear();
    this.emitter.tick();
  }

  // -------------------------------------------------------------------------
  // Packet handlers
  // -------------------------------------------------------------------------

  private handleOpenWindow(
    record: Extract<NormalizedRecord, { kind: 'openWindow' }> & { seq: number; t: number },
    seq: number,
    t: number,
  ): void {
    const { windowId, type, titleRaw, titleText } = record;
    if (windowId === 0) {
      this.addDiagnostic(
        'OPEN_FOR_OPEN_WINDOW',
        'server sent open_window for the implicit player inventory (window 0); metadata ignored',
        record,
        windowId,
      );
      return;
    }

    const existing = this.windowsById.get(windowId);
    if (existing?.open) {
      this.closeWindowInternal(existing, 'replaced', seq, t);
    }

    if (existing?.provisional) {
      existing.type = type;
      existing.titleRaw = titleRaw;
      existing.titleText = titleText;
      const layout = this.resolveWindowLayout(type);
      if (layout) existing.layout = layout;
      existing.open = true;
      existing.provisional = false;
      existing.openedAt = t;
      existing.closedAt = null;
      this.statsState.windowsOpened += 1;
      const payload: WindowOpenEvent = Object.freeze({
        windowId,
        type,
        title: titleText,
        titleRaw,
        slotCount: existing.slots.length,
        layout: existing.layout,
        stateId: existing.stateId,
        wasProvisional: true,
        at: t,
        seq,
      });
      this.emitter.emit('windowOpen', payload);
      return;
    }

    const layout = this.resolveWindowLayout(type);
    const window = createWindow(windowId, {
      type,
      titleRaw,
      titleText,
      layout,
      open: true,
      provisional: false,
      openedAt: t,
      stateId: 0,
    });
    this.windowsById.set(windowId, window);
    this.statsState.windowsOpened += 1;
    const payload: WindowOpenEvent = Object.freeze({
      windowId,
      type,
      title: titleText,
      titleRaw,
      slotCount: window.slots.length,
      layout,
      stateId: 0,
      wasProvisional: false,
      at: t,
      seq,
    });
    this.emitter.emit('windowOpen', payload);
  }

  private handleCloseWindow(
    windowId: number,
    seq: number,
    t: number,
    reason: 'server-close',
  ): void {
    const window = this.windowsById.get(windowId);
    if (!window) return;
    if (window.provisional) {
      window.provisional = false;
      window.open = false;
      window.closedAt = t;
      return;
    }
    this.closeWindowInternal(window, reason, seq, t);
  }

  private closeWindowInternal(
    window: WindowInternal,
    reason: 'server-close' | 'replaced' | 'connection-end',
    seq: number,
    t: number,
  ): void {
    if (!window.open && !window.provisional) return;
    for (const pending of [...window.pending]) {
      this.settlePending(pending, 'abandoned', 'window-close', 'high', t, seq);
    }
    this.resolveAllGhosts(window, 'window-close', t);
    window.open = false;
    window.provisional = false;
    window.closedAt = t;
    if (window.id !== 0) {
      this.statsState.windowsClosed += 1;
      const payload: WindowCloseEvent = Object.freeze({
        windowId: window.id,
        reason,
        at: t,
        seq,
      });
      this.emitter.emit('windowClose', payload);
    }
  }

  private handleContent(
    record: Extract<NormalizedRecord, { kind: 'content' }> & { seq: number; t: number },
    seq: number,
    t: number,
  ): void {
    const { windowId, stateId, items, cursor } = record;
    let window = this.windowsById.get(windowId);

    if (!window || (!window.open && !window.provisional)) {
      if (window && window.closedAt !== null) {
        // A later window can reuse an id; content may precede its open packet.
        this.windowsById.delete(windowId);
      }
      const provisional = createWindow(windowId, {
        type: null,
        titleRaw: null,
        titleText: null,
        layout: null,
        open: false,
        provisional: true,
        openedAt: t,
        initialized: false,
        slots: new Array(items.length).fill(null),
      });
      this.windowsById.set(windowId, provisional);
      window = provisional;
      this.addDiagnostic(
        'CONTENT_BEFORE_OPEN',
        `content for window ${windowId} arrived before open_window`,
        record,
        windowId,
      );
    }

    const wasInitialized = window.initialized;
    const stateBefore = window.stateId;
    const causes: ResyncCause[] = [];

    if (!wasInitialized) {
      window.initialized = true;
      window.stateId = stateId;
      window.lastStateId = stateId;
    } else {
      const delta = stateId - (window.stateId ?? 0);
      if (delta < 0) {
        causes.push('state-id-backwards');
        this.addDiagnostic(
          'STATE_ID_REGRESSION',
          `window ${windowId} state ${stateId} after ${window.stateId}`,
          record,
          windowId,
        );
      } else if (delta > 1) {
        causes.push('state-id-jump');
      } else if (delta === 0) {
        // A full re-send with the same state is not a normal click update.
        causes.push('state-id-backwards');
      }
      window.lastStateId = window.stateId;
      window.stateId = stateId;
    }

    const previousCount = window.slots.length;
    const countChanged = previousCount !== items.length;
    if (countChanged && wasInitialized) {
      this.addDiagnostic(
        'SLOT_COUNT_CHANGED',
        `window ${windowId} content has ${items.length} slots, model had ${previousCount}`,
        record,
        windowId,
      );
    }

    const beforeSlots = window.serverSlots.slice();
    const beforeCursor = window.serverCursor;
    resizeWindow(window, items.length);

    const changedSlots: Array<{ slot: number; before: ItemStack | null; after: ItemStack | null }> =
      [];
    const maxSlots = Math.max(beforeSlots.length, items.length);
    for (let slot = 0; slot < maxSlots; slot += 1) {
      const before = beforeSlots[slot] ?? null;
      const after = items[slot] ?? null;
      if (!itemsEqual(before, after)) changedSlots.push({ slot, before, after });
      if (slot < items.length) {
        window.serverSlots[slot] = after;
        window.slots[slot] = after;
      }
    }
    window.serverCursor = cursor;
    window.cursor = cursor;
    const cursorChanged = !itemsEqual(beforeCursor, cursor);

    for (const change of changedSlots) {
      this.emitSlotUpdate(
        windowId,
        change.slot,
        change.before,
        change.after,
        'content',
        stateId,
        seq,
        t,
      );
    }
    if (cursorChanged) {
      this.emitSlotUpdate(windowId, -1, beforeCursor, cursor, 'content', stateId, seq, t);
    }

    if (wasInitialized) {
      causes.push(changedSlots.length > 0 || cursorChanged ? 'full-content' : 'forced-sync');
      const diffSlots = changedSlots.map((change) => ({
        slot: change.slot,
        before: cloneItem(change.before),
        after: cloneItem(change.after),
      }));
      const diffCursor = cursorChanged
        ? { before: cloneItem(beforeCursor), after: cloneItem(cursor) }
        : null;
      this.recordResync(window, seq, t, causes, 'full', stateBefore, stateId, {
        slots: diffSlots,
        cursor: diffCursor,
        changedCount: diffSlots.length + (diffCursor ? 1 : 0),
      });
    }

    this.settleForContent(
      window,
      { slots: window.serverSlots, cursor: window.serverCursor },
      causes,
      seq,
      t,
    );
    this.registerLateEvidence(window, stateId, t);
    this.recomputeGhosts(window, seq, t);
  }

  private handleSetSlot(
    record: Extract<NormalizedRecord, { kind: 'setSlot' }> & { seq: number; t: number },
    seq: number,
    t: number,
  ): void {
    const { windowId, stateId, slot, item } = record;
    const window = this.windowsById.get(windowId);
    if (!window || (!window.open && !window.provisional)) {
      this.addDiagnostic(
        'SET_SLOT_UNKNOWN_WINDOW',
        `set_slot for window ${windowId} before open or after close`,
        record,
        windowId,
      );
      return;
    }

    const wasInitialized = window.initialized;
    const stateBefore = window.stateId;
    const causes: ResyncCause[] = [];

    if (!wasInitialized) {
      window.initialized = true;
      window.stateId = stateId;
      window.lastStateId = stateId;
    } else {
      const delta = stateId - (window.stateId ?? 0);
      if (delta < 0) {
        causes.push('state-id-backwards');
        this.addDiagnostic(
          'STATE_ID_REGRESSION',
          `window ${windowId} state ${stateId} after ${window.stateId}`,
          record,
          windowId,
        );
      } else if (delta > 1) {
        causes.push('state-id-jump');
      }
      // Equal state ids are normal for consecutive set_slot packets belonging
      // to the same server-side click batch; only a full content re-send with
      // an equal id is treated as a backward anomaly.
      window.lastStateId = window.stateId;
      window.stateId = stateId;
    }

    if (slot === -1) {
      const before = window.serverCursor;
      const after = item;
      window.serverCursor = after;
      window.cursor = after;
      if (!itemsEqual(before, after)) {
        this.emitSlotUpdate(windowId, -1, before, after, 'set-slot', stateId, seq, t);
      }
      if (causes.length > 0) {
        this.recordResync(window, seq, t, causes, 'slot', stateBefore, stateId, {
          slots: [],
          cursor: { before: cloneItem(before), after: cloneItem(after) },
          changedCount: itemsEqual(before, after) ? 0 : 1,
        });
      }
      this.settleForSlot(window, -1, after, causes, seq, t);
    } else {
      if (slot < 0) {
        this.addDiagnostic(
          'MALFORMED_PACKET',
          `negative slot ${slot} in set_slot`,
          record,
          windowId,
        );
        return;
      }
      if (slot >= window.slots.length) {
        this.addDiagnostic(
          'SLOT_COUNT_CHANGED',
          `set_slot for slot ${slot} beyond model size ${window.slots.length}`,
          record,
          windowId,
        );
        resizeWindow(window, slot + 1);
      }
      const before = getServerSlot(window, slot);
      const after = item;
      window.serverSlots[slot] = after;
      window.slots[slot] = after;
      if (!itemsEqual(before, after)) {
        this.emitSlotUpdate(windowId, slot, before, after, 'set-slot', stateId, seq, t);
      }
      if (causes.length > 0) {
        this.recordResync(window, seq, t, causes, 'slot', stateBefore, stateId, {
          slots: itemsEqual(before, after)
            ? []
            : [{ slot, before: cloneItem(before), after: cloneItem(after) }],
          cursor: null,
          changedCount: itemsEqual(before, after) ? 0 : 1,
        });
      }
      this.settleForSlot(window, slot, after, causes, seq, t);
    }

    this.registerLateEvidence(window, stateId, t);
    this.recomputeGhosts(window, seq, t);
  }

  private handleProperty(windowId: number, property: number, value: number): void {
    const window = this.windowsById.get(windowId);
    if (!window) return;
    window.properties.set(property, value);
  }

  private handleClick(
    record: Extract<NormalizedRecord, { kind: 'click' }> & { seq: number; t: number },
    seq: number,
    t: number,
  ): PendingClick | null {
    const { windowId, stateId, slot, button, mode } = record;
    const window = this.windowsById.get(windowId);
    if (!window || !window.open) {
      this.addDiagnostic(
        'CLICK_UNKNOWN_WINDOW',
        `click for window ${windowId} which is not open`,
        record,
        windowId,
      );
      return null;
    }
    if (window.stateId !== null && stateId !== window.stateId) {
      this.addDiagnostic(
        'STALE_CLICK_STATE',
        `click state ${stateId} while window state is ${window.stateId}`,
        record,
        windowId,
      );
    }

    const prediction =
      this.prediction === 'off'
        ? null
        : buildPrediction(
            {
              changedSlots: record.changedSlots,
              cursorItem: record.cursorItem,
            },
            window.cursor,
            (location) => {
              this.addDiagnostic(
                'DUPLICATE_CHANGED_SLOT',
                `changedSlots contains location ${location} more than once`,
                record,
                windowId,
              );
            },
          );

    const preSlots = window.serverSlots.slice();
    const preCursor = window.serverCursor;
    const id = this.allocatePendingId(`pc-${seq}`);
    const pending: PendingClick = {
      id,
      windowId,
      seq,
      sentAt: t,
      slot,
      button,
      mode,
      stateIdAtSend: stateId,
      windowStateIdAtSend: window.stateId,
      predicted: prediction,
      predictionSource: prediction ? 'packet' : 'none',
      preSlots,
      preCursor,
      outcome: null,
      settledAt: null,
      evidence: null,
      confidence: 'low',
      lateEvidence: [],
    };

    if (prediction) {
      const applied = applyPrediction(window.slots, window.cursor, prediction);
      window.cursor = applied.cursor;
    }

    window.pending.push(pending);
    this.statsState.clicksSent += 1;
    this.statsState.byOutcome.pending += 1;
    this.scheduleTimeout(pending);

    const payload = Object.freeze({
      pendingId: pending.id,
      windowId,
      slot,
      button,
      mode,
      stateIdAtSend: stateId,
      prediction: toClickPredictionView(prediction),
      predictionSource: pending.predictionSource,
      at: t,
      seq,
    });
    this.emitter.emit('clickSent', payload);
    return pending;
  }

  /**
   * Register a click intent synchronously (used by the mutator before the packet
   * is sent). Returns the pending id, or null if the window is not open.
   */
  ingestClick(intent: ClickIntent): string | null {
    this.assertOpen();
    const window = this.windowsById.get(intent.windowId);
    if (!window || !window.open) {
      this.addDiagnostic(
        'CLICK_UNKNOWN_WINDOW',
        `click intent for window ${intent.windowId} which is not open`,
        intent,
        intent.windowId,
      );
      return null;
    }
    const seq = intent.seq ?? ++this.sequence;
    this.sequence = Math.max(this.sequence, seq);
    const t = intent.t ?? this.clock.now();
    const record = {
      kind: 'click' as const,
      windowId: intent.windowId,
      stateId: intent.stateId ?? window.stateId ?? 0,
      slot: intent.slot,
      button: intent.button,
      mode: intent.mode,
      changedSlots: intent.changedSlots ?? [],
      cursorItem: intent.cursorItem === undefined ? window.cursor : intent.cursorItem,
      seq,
      t,
    };
    const pending = this.handleClick(record, seq, t);
    this.emitter.tick();
    return pending?.id ?? null;
  }

  // -------------------------------------------------------------------------
  // Settlement
  // -------------------------------------------------------------------------

  private settleForContent(
    window: WindowInternal,
    content: ContentView,
    causes: ResyncCause[],
    seq: number,
    t: number,
  ): void {
    const backwards = causes.includes('state-id-backwards');
    const candidates = window.pending.filter((pending) => {
      if (pending.predicted === null || pending.predicted.empty) return false;
      if (backwards) return true;
      return pending.windowStateIdAtSend === null || pending.windowStateIdAtSend < window.stateId!;
    });
    if (candidates.length === 0) return;

    for (const pending of candidates) {
      if (pending.outcome !== null) continue;
      if (!pending.predicted || pending.predicted.empty) continue;
      if (predictionMatches(pending, content)) {
        this.settlePending(pending, 'accepted', 'full-content-match', 'high', t, seq);
        continue;
      }
      if (predictionReverts(pending, content)) {
        this.settlePending(pending, 'resynced', 'full-content-revert', 'high', t, seq);
        continue;
      }
      this.settlePending(pending, 'accepted', 'state-advance-match', 'medium', t, seq);
      this.recordDivergence(pending, content, t);
    }
  }

  private settleForSlot(
    window: WindowInternal,
    slot: number,
    actual: ItemStack | null,
    causes: ResyncCause[],
    seq: number,
    t: number,
  ): void {
    const backwards = causes.includes('state-id-backwards');
    const candidates = window.pending.filter((pending) => {
      if (pending.predicted === null || pending.predicted.empty) return false;
      if (slot === -1) {
        if (pending.predicted.cursor === undefined) return false;
      } else if (!pending.predicted.changedSlots.has(slot)) {
        return false;
      }
      if (backwards) return true;
      return pending.windowStateIdAtSend === null || pending.windowStateIdAtSend < window.stateId!;
    });
    if (candidates.length === 0) return;

    const pending = candidates[0];
    if (!pending || pending.outcome !== null) return;
    const predicted =
      slot === -1
        ? (pending.predicted!.cursor ?? null)
        : (pending.predicted!.changedSlots.get(slot) ?? null);
    if (itemsEqual(actual, predicted)) {
      this.settlePending(pending, 'accepted', 'state-advance-match', 'medium', t, seq);
      return;
    }
    const previous = slot === -1 ? pending.preCursor : (pending.preSlots[slot] ?? null);
    if (itemsEqual(actual, previous)) {
      this.settlePending(pending, 'resynced', 'state-advance-revert', 'medium', t, seq);
      return;
    }
    this.settlePending(pending, 'accepted', 'state-advance-match', 'medium', t, seq);
    this.recordDivergence(pending, { slots: [], cursor: actual }, t, slot);
  }

  private recordDivergence(
    pending: PendingClick,
    content: ContentView,
    t: number,
    onlySlot?: number,
  ): void {
    if (!pending.predicted) return;
    const diverged: Array<{ slot: number; predicted: ItemStack | null; actual: ItemStack | null }> =
      [];
    for (const [slot, item] of pending.predicted.changedSlots) {
      if (onlySlot !== undefined && slot !== onlySlot) continue;
      const actual = content.slots[slot] ?? null;
      if (!itemsEqual(actual, item)) diverged.push({ slot, predicted: item, actual });
    }
    if (diverged.length > 0) {
      pending.lateEvidence.push({
        at: t,
        kind: 'prediction-divergence',
        detail: { slots: diverged },
      });
    }
  }

  private registerLateEvidence(window: WindowInternal, stateId: number, t: number): void {
    for (const pending of window.settled) {
      if (pending.outcome !== 'timed-out' && pending.outcome !== 'ignored') continue;
      if (pending.windowStateIdAtSend !== null && pending.windowStateIdAtSend >= stateId) continue;
      if (pending.lateEvidence.some((entry) => entry.kind === 'content-after-settlement')) continue;
      if (!pending.predicted || pending.predicted.empty) continue;
      const content = { slots: window.serverSlots, cursor: window.serverCursor };
      if (predictionMatches(pending, content) || predictionReverts(pending, content)) {
        pending.lateEvidence.push({
          at: t,
          kind: 'content-after-settlement',
          detail: { stateId, matched: predictionMatches(pending, content) },
        });
      }
    }
  }

  private settlePending(
    pending: PendingClick,
    outcome: PendingOutcome,
    evidence: SettlementEvidence | null,
    confidence: 'high' | 'medium' | 'low',
    at: number,
    triggerSeq: number,
    silentAbandon = false,
  ): void {
    if (pending.outcome !== null) return;
    const window = this.windowsById.get(pending.windowId);
    if (!window) return;
    pending.outcome = outcome;
    pending.settledAt = at;
    pending.evidence = evidence;
    pending.confidence = confidence;
    const index = window.pending.indexOf(pending);
    if (index >= 0) window.pending.splice(index, 1);
    window.settled.push(pending);
    if (window.settled.length > this.historyLimit) window.settled.shift();
    this.statsState.byOutcome.pending = Math.max(0, this.statsState.byOutcome.pending - 1);
    this.statsState.byOutcome[outcome] += 1;
    this.clearTimer(pending.id);

    if (silentAbandon) return;
    const payload = Object.freeze({
      pendingId: pending.id,
      windowId: pending.windowId,
      outcome,
      evidence,
      confidence,
      latencyMs: Math.max(0, at - pending.sentAt),
      at,
      seq: triggerSeq,
    });
    this.emitter.emit('clickSettled', payload);
  }

  private scheduleTimeout(pending: PendingClick): void {
    if (this.timers === 'manual') return;
    const deadline = pending.sentAt + this.pendingTimeoutMs;
    const delay = Math.max(0, deadline - this.clock.now());
    const timer = setTimeout(() => this.fireTimeout(pending.id, deadline), delay);
    timer.unref?.();
    this.timersById.set(pending.id, timer);
  }

  private fireTimeout(pendingId: string, deadline: number): void {
    this.timersById.delete(pendingId);
    for (const window of this.windowsById.values()) {
      const pending = window.pending.find((entry) => entry.id === pendingId);
      if (!pending) continue;
      this.timeoutPending(window, pending, deadline);
      this.recomputeGhosts(window, pending.seq, deadline);
      this.emitter.tick();
      return;
    }
  }

  private timeoutPending(window: WindowInternal, pending: PendingClick, at: number): void {
    if (pending.outcome !== null) return;
    if (pending.predicted?.empty) {
      this.settlePending(pending, 'ignored', 'noop-timeout', 'low', at, pending.seq);
    } else {
      this.settlePending(pending, 'timed-out', 'no-evidence', 'low', at, pending.seq);
    }
  }

  /**
   * Replay entry point: expire deadlines strictly before `time`. Pendings that
   * expire are settled at their exact deadline, not at the record time.
   */
  advanceTo(time: number): void {
    let expired = false;
    for (;;) {
      const due: Array<{ window: WindowInternal; pending: PendingClick; deadline: number }> = [];
      for (const window of this.windowsById.values()) {
        for (const pending of window.pending) {
          const deadline = pending.sentAt + this.pendingTimeoutMs;
          if (deadline < time) due.push({ window, pending, deadline });
        }
      }
      if (due.length === 0) break;
      due.sort((a, b) => a.deadline - b.deadline || a.pending.seq - b.pending.seq);
      const first = due[0]!;
      if (first.pending.outcome !== null) continue;
      this.timeoutPending(first.window, first.pending, first.deadline);
      this.recomputeGhosts(first.window, first.pending.seq, first.deadline);
      expired = true;
    }
    if (expired) this.emitter.tick();
  }

  // -------------------------------------------------------------------------
  // Resync records
  // -------------------------------------------------------------------------

  private recordResync(
    window: WindowInternal,
    seq: number,
    t: number,
    causes: ResyncCause[],
    contentKind: 'full' | 'slot',
    stateBefore: number | null,
    stateAfter: number | null,
    diff: ResyncRecord['diff'],
  ): ResyncRecord {
    const record: ResyncRecord = {
      id: `rs-${seq}`,
      windowId: window.id,
      seq,
      at: t,
      causes: [...new Set(causes)],
      contentKind,
      stateBefore,
      stateAfter,
      diff,
      pendingIds: window.pending.map((pending) => pending.id),
    };
    window.resyncHistory.push(record);
    if (window.resyncHistory.length > this.historyLimit) window.resyncHistory.shift();
    this.statsState.resyncs += 1;
    for (const cause of record.causes) this.statsState.byCause[cause] += 1;
    this.emitter.emit('resync', this.cloneResync(record));
    return record;
  }

  private cloneResync(record: ResyncRecord): ResyncRecord {
    const cloned: ResyncRecord = {
      ...record,
      causes: [...record.causes],
      diff: {
        slots: record.diff.slots.map((entry) => ({
          slot: entry.slot,
          before: cloneItem(entry.before),
          after: cloneItem(entry.after),
        })),
        cursor: record.diff.cursor
          ? {
              before: cloneItem(record.diff.cursor.before),
              after: cloneItem(record.diff.cursor.after),
            }
          : null,
        changedCount: record.diff.changedCount,
      },
      pendingIds: [...record.pendingIds],
    };
    return deepFreeze(cloned);
  }

  // -------------------------------------------------------------------------
  // Ghosts
  // -------------------------------------------------------------------------

  private recomputeGhosts(window: WindowInternal, seq: number, t: number): void {
    if (this.isIgnoredType(window.type)) {
      if (window.activeGhosts.size > 0) this.resolveAllGhosts(window, 'server-sync', t);
      return;
    }
    const divergences = this.computeDivergence(window);
    const activeKeys = new Set(divergences.map((entry) => entry.key));

    for (const [key, ghost] of [...window.activeGhosts]) {
      if (!activeKeys.has(key)) {
        const resolved: GhostRecord = {
          ...ghost,
          state: 'resolved',
          resolvedAt: t,
          resolvedBy: 'server-sync',
        };
        window.activeGhosts.delete(key);
        this.replaceGhostHistory(window, resolved);
        this.statsState.ghostsResolved += 1;
        this.emitGhost(window.id, resolved, t, seq);
      }
    }

    for (const divergence of divergences) {
      if (this.isDivergenceExplained(window, divergence.key)) continue;
      const existing = window.activeGhosts.get(divergence.key);
      if (existing) {
        if (
          !itemsEqual(existing.clientItem, divergence.client) ||
          !itemsEqual(existing.serverItem, divergence.server)
        ) {
          existing.clientItem = cloneItem(divergence.client);
          existing.serverItem = cloneItem(divergence.server);
          existing.state = 'updated';
          existing.culpritPendingIds = this.findCulprits(window, divergence.key, divergence.server);
          this.emitGhost(window.id, existing, t, seq);
        }
        continue;
      }
      const record: GhostRecord = {
        ghostId: `gh-${window.id}-${divergence.key}`,
        windowId: window.id,
        key: divergence.key,
        slot: divergence.key === 'cursor' ? null : Number(divergence.key.slice('slot:'.length)),
        state: 'opened',
        clientItem: cloneItem(divergence.client),
        serverItem: cloneItem(divergence.server),
        culpritPendingIds: this.findCulprits(window, divergence.key, divergence.server),
        openedAt: t,
        resolvedAt: null,
        resolvedBy: null,
      };
      window.activeGhosts.set(record.key, record);
      window.ghostHistory.push(record);
      if (window.ghostHistory.length > this.historyLimit) window.ghostHistory.shift();
      this.statsState.ghostsOpened += 1;
      this.emitGhost(window.id, record, t, seq);
    }
  }

  private isDivergenceExplained(window: WindowInternal, key: string): boolean {
    for (const pending of window.pending) {
      if (!pending.predicted) continue;
      if (key === 'cursor') {
        if (pending.predicted.cursor === undefined) continue;
        const client = window.cursor;
        if (itemsEqual(pending.predicted.cursor, client)) return true;
      } else {
        const slot = Number(key.slice('slot:'.length));
        if (!pending.predicted.changedSlots.has(slot)) continue;
        if (
          itemsEqual(pending.predicted.changedSlots.get(slot) ?? null, window.slots[slot] ?? null)
        ) {
          return true;
        }
      }
    }
    return false;
  }

  private findCulprits(window: WindowInternal, key: string, server: ItemStack | null): string[] {
    const culprits: string[] = [];
    const all = [...window.pending, ...window.settled];
    for (const pending of all) {
      if (!pending.predicted) continue;
      if (key === 'cursor') {
        if (pending.predicted.cursor === undefined) continue;
        if (!itemsEqual(pending.predicted.cursor, server)) culprits.push(pending.id);
      } else {
        const slot = Number(key.slice('slot:'.length));
        if (!pending.predicted.changedSlots.has(slot)) continue;
        if (!itemsEqual(pending.predicted.changedSlots.get(slot) ?? null, server)) {
          culprits.push(pending.id);
        }
      }
    }
    return [...new Set(culprits)];
  }

  private computeDivergence(window: WindowInternal): Array<{
    key: string;
    client: ItemStack | null;
    server: ItemStack | null;
  }> {
    const result: Array<{ key: string; client: ItemStack | null; server: ItemStack | null }> = [];
    if (!itemsEqual(window.cursor, window.serverCursor)) {
      result.push({ key: 'cursor', client: window.cursor, server: window.serverCursor });
    }
    const count = Math.max(window.slots.length, window.serverSlots.length);
    for (let slot = 0; slot < count; slot += 1) {
      const client = window.slots[slot] ?? null;
      const server = window.serverSlots[slot] ?? null;
      if (!itemsEqual(client, server)) result.push({ key: `slot:${slot}`, client, server });
    }
    return result;
  }

  private resolveAllGhosts(
    window: WindowInternal,
    resolvedBy: 'server-sync' | 'window-close',
    t: number,
  ): void {
    for (const [key, ghost] of [...window.activeGhosts]) {
      const resolved: GhostRecord = { ...ghost, state: 'resolved', resolvedAt: t, resolvedBy };
      window.activeGhosts.delete(key);
      this.replaceGhostHistory(window, resolved);
      this.statsState.ghostsResolved += 1;
      this.emitGhost(window.id, resolved, t, this.sequence);
    }
  }

  private replaceGhostHistory(window: WindowInternal, record: GhostRecord): void {
    const index = window.ghostHistory.findIndex((entry) => entry.ghostId === record.ghostId);
    if (index >= 0) window.ghostHistory[index] = record;
    else window.ghostHistory.push(record);
  }

  private emitGhost(windowId: number, record: GhostRecord, t: number, seq: number): void {
    const payload: GhostEvent = Object.freeze({
      ghostId: record.ghostId,
      windowId,
      slot: record.slot,
      key: record.key,
      state: record.state,
      clientItem: cloneItem(record.clientItem),
      serverItem: cloneItem(record.serverItem),
      culpritPendingIds: [...record.culpritPendingIds],
      resolvedBy: record.resolvedBy,
      at: t,
      seq,
    });
    this.emitter.emit('ghost', payload);
  }

  // -------------------------------------------------------------------------
  // Events helper
  // -------------------------------------------------------------------------

  private emitSlotUpdate(
    windowId: number,
    slot: number,
    previous: ItemStack | null,
    item: ItemStack | null,
    source: 'set-slot' | 'content',
    stateId: number | null,
    seq: number,
    t: number,
  ): void {
    const payload: SlotUpdateEvent = Object.freeze({
      windowId,
      slot,
      previous: cloneItem(previous),
      item: cloneItem(item),
      source,
      stateId,
      at: t,
      seq,
    });
    this.emitter.emit('slotUpdate', payload);
  }

  // -------------------------------------------------------------------------
  // Queries
  // -------------------------------------------------------------------------

  snapshot(windowId: number): WindowSnapshot | undefined {
    const window = this.windowsById.get(windowId);
    if (!window) return undefined;
    const snapshot: WindowSnapshot = {
      id: window.id,
      type: window.type,
      title: window.titleText,
      titleRaw: window.titleRaw,
      open: window.open,
      provisional: window.provisional,
      initialized: window.initialized,
      slotCount: window.slots.length,
      slots: cloneSlots(window.slots),
      cursor: cloneItem(window.cursor),
      serverSlots: cloneSlots(window.serverSlots),
      serverCursor: cloneItem(window.serverCursor),
      stateId: window.stateId,
      layout: window.layout,
      properties: Object.fromEntries(window.properties),
      pending: window.pending.map((pending) =>
        deepFreeze(toPendingView(pending, this.clock.now())),
      ),
      ghosts: this.cloneGhosts([...window.activeGhosts.values()]),
      divergence: this.computeDivergence(window).map((entry) =>
        Object.freeze({
          key: entry.key,
          client: cloneItem(entry.client),
          server: cloneItem(entry.server),
        }),
      ),
      openedAt: window.openedAt,
      closedAt: window.closedAt,
    };
    return deepFreeze(snapshot);
  }

  windows(): WindowSummary[] {
    return [...this.windowsById.values()].map((window) =>
      deepFreeze({
        id: window.id,
        type: window.type,
        title: window.titleText,
        open: window.open,
        provisional: window.provisional,
        slotCount: window.slots.length,
        stateId: window.stateId,
        pendingCount: window.pending.length,
        ghostCount: window.activeGhosts.size,
        openedAt: window.openedAt,
        closedAt: window.closedAt,
      }),
    );
  }

  pending(windowId?: number): PendingClickView[] {
    const now = this.clock.now();
    const result: PendingClickView[] = [];
    for (const window of this.windowsById.values()) {
      if (windowId !== undefined && window.id !== windowId) continue;
      for (const pending of window.pending) {
        result.push(deepFreeze(toPendingView(pending, now)));
      }
    }
    return result.sort((a, b) => a.sentAt - b.sentAt || a.id.localeCompare(b.id));
  }

  resyncs(windowId?: number): ResyncRecord[] {
    const result: ResyncRecord[] = [];
    for (const window of this.windowsById.values()) {
      if (windowId !== undefined && window.id !== windowId) continue;
      for (const record of window.resyncHistory) result.push(this.cloneResync(record));
    }
    return result.sort((a, b) => a.seq - b.seq);
  }

  ghosts(windowId?: number, opts?: { includeResolved?: boolean }): GhostRecord[] {
    const includeResolved = opts?.includeResolved ?? false;
    const result: GhostRecord[] = [];
    for (const window of this.windowsById.values()) {
      if (windowId !== undefined && window.id !== windowId) continue;
      if (includeResolved) result.push(...window.ghostHistory);
      else result.push(...window.activeGhosts.values());
    }
    return this.cloneGhosts(result);
  }

  stats(): AuditStats {
    return deepFreeze({
      ...this.statsState,
      byName: { ...this.statsState.byName },
      byOutcome: { ...this.statsState.byOutcome },
      byCause: { ...this.statsState.byCause },
    });
  }

  diagnostics(): Diagnostic[] {
    return this.diagnosticsRing.map((diagnostic) => deepFreeze({ ...diagnostic }));
  }

  capabilitiesView(): ProtocolCapabilities {
    return this.capabilities;
  }

  // -------------------------------------------------------------------------
  // Async helpers
  // -------------------------------------------------------------------------

  waitFor<T>(
    predicate: (audit: WindowAudit) => T | null | undefined,
    opts?: WaitOptions,
  ): Promise<T> {
    const timeoutMs = opts?.timeoutMs ?? DEFAULT_WAIT_TIMEOUT;
    return new Promise<T>((resolve, reject) => {
      let finished = false;
      let timer: ReturnType<typeof setTimeout> | undefined;

      const cleanup = () => {
        finished = true;
        offTick();
        if (timer) clearTimeout(timer);
        opts?.signal?.removeEventListener('abort', onAbort);
      };
      const check = () => {
        if (finished) return;
        let value: T | null | undefined;
        try {
          value = predicate(this);
        } catch (error) {
          cleanup();
          reject(error);
          return;
        }
        if (value !== null && value !== undefined) {
          cleanup();
          resolve(value);
        }
      };
      const onAbort = () => {
        if (finished) return;
        cleanup();
        reject(abortError());
      };
      const offTick = this.emitter.onTick(check);

      if (opts?.signal?.aborted) {
        cleanup();
        reject(abortError());
        return;
      }
      opts?.signal?.addEventListener('abort', onAbort, { once: true });
      timer = setTimeout(() => {
        if (finished) return;
        cleanup();
        reject(new WaitForTimeoutError(timeoutMs));
      }, timeoutMs);

      check();
    });
  }

  waitForEvent<K extends keyof WindowAuditEvents>(
    event: K,
    filter?: (payload: WindowAuditEvents[K], audit: WindowAudit) => boolean,
    opts?: WaitOptions,
  ): Promise<WindowAuditEvents[K]> {
    const timeoutMs = opts?.timeoutMs ?? DEFAULT_WAIT_TIMEOUT;
    return new Promise<WindowAuditEvents[K]>((resolve, reject) => {
      let finished = false;
      let timer: ReturnType<typeof setTimeout> | undefined;

      const cleanup = () => {
        finished = true;
        this.emitter.off(event, onEvent);
        if (timer) clearTimeout(timer);
        opts?.signal?.removeEventListener('abort', onAbort);
      };
      const onEvent = (payload: WindowAuditEvents[K]) => {
        if (finished) return;
        let matches = true;
        try {
          matches = filter ? filter(payload, this) : true;
        } catch (error) {
          cleanup();
          reject(error);
          return;
        }
        if (!matches) return;
        cleanup();
        resolve(payload);
      };
      const onAbort = () => {
        if (finished) return;
        cleanup();
        reject(abortError());
      };

      if (opts?.signal?.aborted) {
        reject(abortError());
        return;
      }
      this.emitter.on(event, onEvent);
      opts?.signal?.addEventListener('abort', onAbort, { once: true });
      timer = setTimeout(() => {
        if (finished) return;
        cleanup();
        reject(new WaitForTimeoutError(timeoutMs));
      }, timeoutMs);
    });
  }

  /** @internal Emitter access for the replay/CLI event taps. */
  on<K extends keyof WindowAuditEvents>(
    event: K,
    fn: (payload: WindowAuditEvents[K]) => void,
  ): this {
    this.emitter.on(event, fn);
    return this;
  }

  once<K extends keyof WindowAuditEvents>(
    event: K,
    fn: (payload: WindowAuditEvents[K]) => void,
  ): this {
    this.emitter.once(event, fn);
    return this;
  }

  off<K extends keyof WindowAuditEvents>(
    event: K,
    fn: (payload: WindowAuditEvents[K]) => void,
  ): this {
    this.emitter.off(event, fn);
    return this;
  }

  // -------------------------------------------------------------------------
  // Internals
  // -------------------------------------------------------------------------

  private resolveWindowLayout(type: unknown): WindowLayout | null {
    if (this.layoutResolver) return this.layoutResolver(type);
    try {
      return resolveLayout(this.capabilities, type);
    } catch {
      return null;
    }
  }

  private isIgnoredType(type: unknown): boolean {
    if (this.ignoreWindowTypes.size === 0) return false;
    if (type === null || type === undefined) return false;
    return this.ignoreWindowTypes.has(String(type));
  }

  private allocatePendingId(base: string): string {
    const count = (this.pendingIdCounts.get(base) ?? 0) + 1;
    this.pendingIdCounts.set(base, count);
    return count === 1 ? base : `${base}-${count}`;
  }

  private clearTimer(pendingId: string): void {
    const timer = this.timersById.get(pendingId);
    if (timer) {
      clearTimeout(timer);
      this.timersById.delete(pendingId);
    }
  }

  private cloneGhosts(records: ReadonlyArray<GhostRecord>): GhostRecord[] {
    return records.map((record) =>
      deepFreeze({
        ...record,
        clientItem: cloneItem(record.clientItem),
        serverItem: cloneItem(record.serverItem),
        culpritPendingIds: [...record.culpritPendingIds],
      }),
    );
  }

  private addDiagnostic(
    code: DiagnosticCode,
    message: string,
    detail?: unknown,
    windowId?: number,
    packet?: { name: string; dir: Direction },
  ): void {
    const diagnostic: Diagnostic = {
      code,
      message,
      seq: this.sequence,
      ...(windowId === undefined ? {} : { windowId }),
      ...(packet ? { packet } : this.currentPacket ? { packet: this.currentPacket } : {}),
      ...(detail === undefined ? {} : { detail }),
    };
    this.diagnosticsRing.push(diagnostic);
    if (this.diagnosticsRing.length > DEFAULT_DIAGNOSTIC_LIMIT) this.diagnosticsRing.shift();
    this.statsState.diagnostics += 1;
  }

  private assertOpen(): void {
    if (this.ended) throw new AuditClosedError();
  }
}
