import type { NormalizedRecord } from '@window-audit/protocol';

/** A normalized packet plus the deterministic ordering/time metadata used by the audit. */
export type AuditRecord = (NormalizedRecord | { kind: 'sessionEnd'; reason?: string }) & {
  seq: number;
  t: number;
};

export type Direction = 'clientbound' | 'serverbound';

export type PendingOutcome = 'accepted' | 'ignored' | 'timed-out' | 'resynced' | 'abandoned';

export type SettlementEvidence =
  | 'state-advance-match'
  | 'state-advance-revert'
  | 'full-content-match'
  | 'full-content-revert'
  | 'noop-timeout'
  | 'no-evidence'
  | 'window-close';

export type ResyncCause = 'full-content' | 'state-id-jump' | 'state-id-backwards' | 'forced-sync';

export type PendingSource = 'packet' | 'none';

export interface ItemDelta {
  slot: number;
  item: import('@window-audit/protocol').ItemStack | null;
}

export interface Prediction {
  changedSlots: Map<number, import('@window-audit/protocol').ItemStack | null>;
  cursor?: import('@window-audit/protocol').ItemStack | null;
  empty: boolean;
}

export interface PendingClick {
  id: string;
  windowId: number;
  seq: number;
  sentAt: number;
  slot: number;
  button: number;
  mode: number;
  stateIdAtSend: number | null;
  /** Per-window server state at send time; may differ from the packet's global counter. */
  windowStateIdAtSend: number | null;
  predicted: Prediction | null;
  predictionSource: PendingSource;
  preSlots: Array<import('@window-audit/protocol').ItemStack | null>;
  preCursor: import('@window-audit/protocol').ItemStack | null;
  outcome: PendingOutcome | null;
  settledAt: number | null;
  evidence: SettlementEvidence | null;
  confidence: 'high' | 'medium' | 'low';
  lateEvidence: Array<{ at: number; kind: string; detail?: unknown }>;
}

export interface PendingClickView {
  id: string;
  windowId: number;
  slot: number;
  button: number;
  mode: number;
  stateIdAtSend: number | null;
  sentAt: number;
  ageMs: number;
  prediction: {
    changedSlots: Array<{ slot: number; item: import('@window-audit/protocol').ItemStack | null }>;
    cursor?: import('@window-audit/protocol').ItemStack | null;
  } | null;
  predictionSource: PendingSource;
}

export interface ResyncDiff {
  slots: Array<{
    slot: number;
    before: import('@window-audit/protocol').ItemStack | null;
    after: import('@window-audit/protocol').ItemStack | null;
  }>;
  cursor: {
    before: import('@window-audit/protocol').ItemStack | null;
    after: import('@window-audit/protocol').ItemStack | null;
  } | null;
  changedCount: number;
}

export interface ResyncRecord {
  id: string;
  windowId: number;
  seq: number;
  at: number;
  causes: ResyncCause[];
  contentKind: 'full' | 'slot';
  stateBefore: number | null;
  stateAfter: number | null;
  diff: ResyncDiff;
  pendingIds: string[];
}

export interface GhostRecord {
  ghostId: string;
  windowId: number;
  key: string;
  slot: number | null;
  state: 'opened' | 'updated' | 'resolved';
  clientItem: import('@window-audit/protocol').ItemStack | null;
  serverItem: import('@window-audit/protocol').ItemStack | null;
  culpritPendingIds: string[];
  openedAt: number;
  resolvedAt: number | null;
  resolvedBy: 'server-sync' | 'window-close' | null;
}

export interface Divergence {
  key: string;
  client: import('@window-audit/protocol').ItemStack | null;
  server: import('@window-audit/protocol').ItemStack | null;
}

export interface WindowSnapshot {
  id: number;
  type: unknown;
  title: string | null;
  titleRaw: unknown;
  open: boolean;
  provisional: boolean;
  initialized: boolean;
  slotCount: number;
  slots: Array<import('@window-audit/protocol').ItemStack | null>;
  cursor: import('@window-audit/protocol').ItemStack | null;
  serverSlots: Array<import('@window-audit/protocol').ItemStack | null>;
  serverCursor: import('@window-audit/protocol').ItemStack | null;
  stateId: number | null;
  layout: import('@window-audit/protocol').WindowLayout | null;
  properties: Record<number, number>;
  pending: PendingClickView[];
  ghosts: GhostRecord[];
  divergence: Divergence[];
  openedAt: number;
  closedAt: number | null;
}

export interface WindowSummary {
  id: number;
  type: unknown;
  title: string | null;
  open: boolean;
  provisional: boolean;
  slotCount: number;
  stateId: number | null;
  pendingCount: number;
  ghostCount: number;
  openedAt: number;
  closedAt: number | null;
}

export interface AuditStats {
  packets: number;
  byName: Record<string, number>;
  windowsOpened: number;
  windowsClosed: number;
  clicksSent: number;
  byOutcome: Record<PendingOutcome | 'pending', number>;
  resyncs: number;
  byCause: Record<ResyncCause, number>;
  ghostsOpened: number;
  ghostsResolved: number;
  diagnostics: number;
}

export interface Diagnostic {
  code: DiagnosticCode;
  message: string;
  seq: number;
  windowId?: number;
  packet?: { name: string; dir: Direction };
  detail?: unknown;
}

export type DiagnosticCode =
  | 'UNSUPPORTED_VERSION'
  | 'MALFORMED_PACKET'
  | 'CONTENT_BEFORE_OPEN'
  | 'OPEN_FOR_OPEN_WINDOW'
  | 'SET_SLOT_UNKNOWN_WINDOW'
  | 'CLICK_UNKNOWN_WINDOW'
  | 'STALE_CLICK_STATE'
  | 'STATE_ID_REGRESSION'
  | 'SLOT_COUNT_CHANGED'
  | 'DUPLICATE_CHANGED_SLOT'
  | 'LISTENER_ERROR'
  | 'JOURNAL_BUFFER_OVERFLOW'
  | 'NON_MONOTONIC_SEQ'
  | 'NON_MONOTONIC_TIME'
  | 'WAIT_FOR_TIMEOUT'
  | 'UNPREDICTABLE_CLICK'
  | 'WINDOW_CLOSE_PENDING';

export interface WindowOpenEvent {
  windowId: number;
  type: unknown;
  title: string | null;
  titleRaw: unknown;
  slotCount: number;
  layout: import('@window-audit/protocol').WindowLayout | null;
  stateId: number | null;
  wasProvisional: boolean;
  at: number;
  seq: number;
}

export interface WindowCloseEvent {
  windowId: number;
  reason: 'server-close' | 'replaced' | 'connection-end';
  at: number;
  seq: number;
}

export interface SlotUpdateEvent {
  windowId: number;
  slot: number;
  previous: import('@window-audit/protocol').ItemStack | null;
  item: import('@window-audit/protocol').ItemStack | null;
  source: 'set-slot' | 'content';
  stateId: number | null;
  at: number;
  seq: number;
}

export interface ClickSentEvent {
  pendingId: string;
  windowId: number;
  slot: number;
  button: number;
  mode: number;
  stateIdAtSend: number | null;
  prediction: {
    changedSlots: Array<{ slot: number; item: import('@window-audit/protocol').ItemStack | null }>;
    cursor?: import('@window-audit/protocol').ItemStack | null;
  } | null;
  predictionSource: PendingSource;
  at: number;
  seq: number;
}

export interface ClickSettledEvent {
  pendingId: string;
  windowId: number;
  outcome: PendingOutcome;
  evidence: SettlementEvidence | null;
  confidence: 'high' | 'medium' | 'low';
  latencyMs: number;
  at: number;
  seq: number;
}

export type ResyncEvent = ResyncRecord;

export interface GhostEvent {
  ghostId: string;
  windowId: number;
  slot: number | null;
  key: string;
  state: 'opened' | 'updated' | 'resolved';
  clientItem: import('@window-audit/protocol').ItemStack | null;
  serverItem: import('@window-audit/protocol').ItemStack | null;
  culpritPendingIds: string[];
  resolvedBy: 'server-sync' | 'window-close' | null;
  at: number;
}

export interface WindowAuditEvents {
  windowOpen: WindowOpenEvent;
  windowClose: WindowCloseEvent;
  slotUpdate: SlotUpdateEvent;
  clickSent: ClickSentEvent;
  clickSettled: ClickSettledEvent;
  resync: ResyncEvent;
  ghost: GhostEvent;
}

export interface WaitOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface ClickIntent {
  windowId: number;
  stateId?: number;
  slot: number;
  button: number;
  mode: number;
  changedSlots?: Array<{
    location: number;
    item: import('@window-audit/protocol').ItemStack | null;
  }>;
  cursorItem?: import('@window-audit/protocol').ItemStack | null;
  seq?: number;
  t?: number;
}
