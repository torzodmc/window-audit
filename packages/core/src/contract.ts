import { normalizePacket, type ProtocolCapabilities } from '@window-audit/protocol';
import type { WindowAudit } from './audit.js';
import { ProtocolError } from './errors.js';
import type { AuditRecord } from './types.js';

export const SUITE_PACKET_CONTRACT = 'suite.packet/1' as const;

export type SuiteDirection = 'c2s' | 's2c';
export type SuitePacketStream = 'observed' | 'effective' | 'synthetic';
export type SuiteProtocolState = 'handshake' | 'status' | 'login' | 'configuration' | 'play';

/**
 * Minimal structural form of a canonical suite/1 packet record.
 *
 * The local copy is intentional: window-audit stays installable on its own and
 * does not depend on a cross-repository package. Only the fields the
 * interpreter needs are typed; unknown fields are ignored.
 */
export interface SuitePacketRecord {
  v: typeof SUITE_PACKET_CONTRACT;
  seq: number;
  /** Milliseconds since the session started. */
  t: number;
  dir: SuiteDirection;
  state: SuiteProtocolState;
  name: string;
  id?: number;
  payload: unknown;
  stream: SuitePacketStream;
  origin?: string;
  replayable?: boolean;
}

const DIRECTIONS: Record<SuiteDirection, 'serverbound' | 'clientbound'> = {
  c2s: 'serverbound',
  s2c: 'clientbound',
};

const STATES = new Set<string>(['handshake', 'status', 'login', 'configuration', 'play']);
const STREAMS = new Set<string>(['observed', 'effective', 'synthetic']);

function envelopeProblem(value: unknown): string | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return 'record must be an object';
  }
  const record = value as Partial<SuitePacketRecord>;
  if (record.v !== SUITE_PACKET_CONTRACT) {
    return `expected v "${SUITE_PACKET_CONTRACT}"`;
  }
  if (!Number.isInteger(record.seq) || (record.seq as number) < 0) {
    return 'seq must be a non-negative integer';
  }
  if (typeof record.t !== 'number' || !Number.isFinite(record.t) || record.t < 0) {
    return 't must be a non-negative number';
  }
  if (record.dir !== 'c2s' && record.dir !== 's2c') {
    return 'dir must be "c2s" or "s2c"';
  }
  if (typeof record.state !== 'string' || !STATES.has(record.state)) {
    return `unknown state ${JSON.stringify(record.state)}`;
  }
  if (typeof record.name !== 'string' || record.name.length === 0) {
    return 'name must be a non-empty string';
  }
  if (!('payload' in record)) {
    return 'payload is required';
  }
  if (typeof record.stream !== 'string' || !STREAMS.has(record.stream)) {
    return `unknown stream ${JSON.stringify(record.stream)}`;
  }
  return null;
}

/** True when a value has a valid suite/1 packet envelope. */
export function isSuitePacketRecord(value: unknown): value is SuitePacketRecord {
  return envelopeProblem(value) === null;
}

/**
 * Convert one canonical suite/1 packet into the audit's normalized record.
 *
 * Returns null for packets the interpreter does not model (unknown names or
 * the wrong direction). Throws ProtocolError('MALFORMED_RECORD') for an invalid
 * envelope and ProtocolError('MALFORMED_PACKET') for an invalid payload.
 */
export function toAuditRecord(
  cap: ProtocolCapabilities,
  record: SuitePacketRecord,
): AuditRecord | null {
  const problem = envelopeProblem(record);
  if (problem) throw new ProtocolError('MALFORMED_RECORD', `suite/1 packet: ${problem}`);

  const normalized = normalizePacket(cap, DIRECTIONS[record.dir], record.name, record.payload);
  if (!normalized) return null;
  return { ...normalized, seq: record.seq, t: record.t };
}

/**
 * Ingest one canonical suite/1 packet into an audit.
 *
 * Returns false when the packet is not a window packet for this capability
 * set, or when it is an effective/synthetic record: those are interpreter
 * outputs and re-ingesting them would apply a state change twice.
 */
export function ingestSuiteRecord(
  audit: WindowAudit,
  cap: ProtocolCapabilities,
  record: SuitePacketRecord,
): boolean {
  const problem = envelopeProblem(record);
  if (problem) throw new ProtocolError('MALFORMED_RECORD', `suite/1 packet: ${problem}`);
  if (record.stream !== 'observed') return false;

  const normalized = normalizePacket(cap, DIRECTIONS[record.dir], record.name, record.payload);
  if (!normalized) return false;
  audit.ingest({ ...normalized, seq: record.seq, t: record.t });
  return true;
}
