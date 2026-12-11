import { createHash } from 'node:crypto';
import { JournalError } from './errors.js';
import type { JournalHeader, JournalRecord, RedactionLevel } from './schema.js';

const HASH_LENGTH = 8;
const MAX_STRING_LENGTH = 1024;

function sha8(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex').slice(0, HASH_LENGTH);
}

function hashHost(host: string): string {
  return `host-${sha8(host)}`;
}

export function redactHostPort(value: string | null): string | null {
  if (value === null) return null;

  // [IPv6]:port
  const bracketed = /^\[([^\]]+)\](?::(\d+))?$/.exec(value);
  if (bracketed?.[1] !== undefined) {
    const suffix = bracketed[2] === undefined ? '' : `:${bracketed[2]}`;
    return `[${hashHost(bracketed[1])}]${suffix}`;
  }

  const colon = value.lastIndexOf(':');
  if (colon > 0) {
    const port = value.slice(colon + 1);
    if (/^\d+$/.test(port)) return `${hashHost(value.slice(0, colon))}:${port}`;
  }

  return hashHost(value);
}

function truncateString(value: string): string {
  return value.length > MAX_STRING_LENGTH ? value.slice(0, MAX_STRING_LENGTH) : value;
}

function redactRecordValue(value: unknown, strict: boolean): unknown {
  if (typeof value === 'string') {
    return strict ? truncateString(value) : value;
  }
  if (Array.isArray(value)) {
    return value.map((entry) => redactRecordValue(entry, strict));
  }
  if (value instanceof Uint8Array) return value;
  if (typeof value === 'object' && value !== null) {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      if (strict && key === 'username' && typeof entry === 'string') {
        out[key] = `player-${sha8(entry)}`;
      } else {
        out[key] = redactRecordValue(entry, strict);
      }
    }
    return out;
  }
  return value;
}

function cloneHeader(header: JournalHeader): JournalHeader {
  return {
    ...header,
    generator: { ...header.generator },
    connection: { ...header.connection },
    redaction: { level: header.redaction.level, fields: [...header.redaction.fields] },
    time: { ...header.time },
    rotation: { ...header.rotation },
  };
}

/**
 * Return a new header with connection data redacted for the requested level.
 * When `level` is omitted, the header's own declared level is used.
 */
export function redactHeader(header: JournalHeader, level?: RedactionLevel): JournalHeader {
  const effective = level ?? header.redaction.level;
  if (!['none', 'default', 'strict'].includes(effective)) {
    throw new JournalError(
      'JOURNAL_REDACTION_INVALID',
      `Unknown redaction level ${JSON.stringify(effective)}; expected none, default or strict`,
    );
  }

  const out = cloneHeader(header);
  out.redaction.level = effective;
  if (effective === 'none') return out;

  out.connection.remote = redactHostPort(out.connection.remote);
  out.connection.local = redactHostPort(out.connection.local);

  if (effective === 'strict') {
    if (out.connection.username !== null) {
      out.connection.username = `player-${sha8(out.connection.username)}`;
    }
    if (out.notes !== null) out.notes = truncateString(out.notes);
  }

  return out;
}

/** Redact a record before encoding. Only strict changes record contents. */
export function redactRecord(record: JournalRecord, level: RedactionLevel): JournalRecord {
  if (level !== 'strict') return record;

  if (record.type === 'marker' && record.data !== undefined) {
    return {
      ...record,
      data: { $redacted: true },
    };
  }

  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(record)) {
    out[key] = redactRecordValue(value, true);
  }
  return out as unknown as JournalRecord;
}
