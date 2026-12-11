import { randomUUID } from 'node:crypto';
import { JournalError } from './errors.js';

export const JOURNAL_SCHEMA = 'window-audit.journal/1';
export const MANIFEST_SCHEMA = 'window-audit.manifest/1';

export const DEFAULT_GENERATOR = {
  name: '@window-audit/journal',
  version: '0.1.0',
} as const;

export type JournalDirection = 'both' | 'clientbound' | 'serverbound';
export type JournalRecording = 'containers' | 'all';
export type RedactionLevel = 'none' | 'default' | 'strict';

export interface JournalHeader {
  type: 'header';
  schema: 'window-audit.journal/1';
  journalId: string;
  createdAt: string;
  minecraftVersion: string;
  requestedVersion: string;
  protocolVersion: number;
  generator: { name: string; version: string };
  direction: JournalDirection;
  recording: JournalRecording;
  connection: { remote: string | null; local: string | null; username: string | null };
  redaction: { level: RedactionLevel; fields: string[] };
  time: { unit: 'ms'; origin: 'session-start'; epochMs: number | null };
  rotation: {
    enabled: boolean;
    sequence: number;
    maxBytes: number | null;
    maxDurationMs: number | null;
  };
  previousJournalId: string | null;
  notes: string | null;
}

export type JournalRecord =
  | {
      type: 'packet';
      seq: number;
      t: number;
      dir: 'clientbound' | 'serverbound';
      name: string;
      data: unknown;
      meta?: Record<string, unknown>;
    }
  | { type: 'marker'; seq: number; t: number; label: string; data?: unknown }
  | {
      type: 'session';
      seq: number;
      t: number;
      action: 'open' | 'ready' | 'close' | 'error';
      data?: unknown;
    };

export interface JournalManifest {
  schema: 'window-audit.manifest/1';
  createdAt: string;
  journalIds: string[];
  files: string[];
}

const DIRECTIONS = new Set<JournalDirection>(['both', 'clientbound', 'serverbound']);
const RECORDINGS = new Set<JournalRecording>(['containers', 'all']);
const REDACTION_LEVELS = new Set<RedactionLevel>(['none', 'default', 'strict']);
const SESSION_ACTIONS = new Set(['open', 'ready', 'close', 'error']);

function invalid(message: string): never {
  throw new JournalError('JOURNAL_HEADER_INVALID', message);
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function nullableString(value: unknown, field: string): string | null {
  if (value === null) return null;
  if (typeof value !== 'string') invalid(`${field} must be a string or null`);
  return value;
}

function finiteNumber(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    invalid(`${field} must be a finite number`);
  }
  return value;
}

function positiveInteger(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) {
    invalid(`${field} must be a positive integer`);
  }
  return value;
}

/** Returns the numeric schema major, or null when the string is not a journal schema. */
export function journalSchemaMajor(schema: unknown): number | null {
  if (typeof schema !== 'string') return null;
  const match = /^window-audit\.journal\/(\d+)(?:\.\d+)*$/.exec(schema);
  if (!match?.[1]) return null;
  return Number.parseInt(match[1], 10);
}

function assertSchemaVersion(schema: unknown): void {
  const major = journalSchemaMajor(schema);
  if (major === null) {
    throw new JournalError(
      'JOURNAL_SCHEMA_UNSUPPORTED',
      `Invalid journal schema ${JSON.stringify(schema)}; expected "${JOURNAL_SCHEMA}"`,
    );
  }
  if (major !== 1) {
    throw new JournalError(
      'JOURNAL_SCHEMA_UNSUPPORTED',
      `Unsupported journal schema ${JSON.stringify(schema)}; this reader supports major version 1 (2.x+ requires a migration)`,
    );
  }
}

/**
 * Parse and structurally validate a header read from disk.
 * Any 1.x schema is accepted, but the returned object keeps its original schema string.
 */
export function parseJournalHeader(value: unknown): JournalHeader {
  if (!isObject(value)) invalid('Journal header must be a JSON object');
  if (value.type !== 'header') invalid('First non-empty journal line must have type "header"');
  assertSchemaVersion(value.schema);

  if (!nonEmptyString(value.journalId)) invalid('header.journalId must be a non-empty string');
  if (!nonEmptyString(value.createdAt) || Number.isNaN(Date.parse(value.createdAt))) {
    invalid('header.createdAt must be an ISO-8601 timestamp');
  }
  if (!nonEmptyString(value.minecraftVersion)) {
    invalid('header.minecraftVersion must be a non-empty string');
  }
  if (!nonEmptyString(value.requestedVersion)) {
    invalid('header.requestedVersion must be a non-empty string');
  }
  if (
    typeof value.protocolVersion !== 'number' ||
    !Number.isInteger(value.protocolVersion) ||
    value.protocolVersion < 0
  ) {
    invalid('header.protocolVersion must be a non-negative integer');
  }

  if (!isObject(value.generator)) invalid('header.generator must be an object');
  if (!nonEmptyString(value.generator.name) || !nonEmptyString(value.generator.version)) {
    invalid('header.generator.name and header.generator.version must be strings');
  }

  if (typeof value.direction !== 'string' || !DIRECTIONS.has(value.direction as JournalDirection)) {
    invalid(`header.direction must be one of ${[...DIRECTIONS].join(', ')}`);
  }
  if (typeof value.recording !== 'string' || !RECORDINGS.has(value.recording as JournalRecording)) {
    invalid(`header.recording must be one of ${[...RECORDINGS].join(', ')}`);
  }

  if (!isObject(value.connection)) invalid('header.connection must be an object');
  nullableString(value.connection.remote, 'header.connection.remote');
  nullableString(value.connection.local, 'header.connection.local');
  nullableString(value.connection.username, 'header.connection.username');

  if (!isObject(value.redaction)) invalid('header.redaction must be an object');
  if (
    typeof value.redaction.level !== 'string' ||
    !REDACTION_LEVELS.has(value.redaction.level as RedactionLevel)
  ) {
    invalid(`header.redaction.level must be one of ${[...REDACTION_LEVELS].join(', ')}`);
  }
  if (
    !Array.isArray(value.redaction.fields) ||
    !value.redaction.fields.every((f) => typeof f === 'string')
  ) {
    invalid('header.redaction.fields must be an array of strings');
  }

  if (!isObject(value.time)) invalid('header.time must be an object');
  if (value.time.unit !== 'ms') invalid('header.time.unit must be "ms"');
  if (value.time.origin !== 'session-start') invalid('header.time.origin must be "session-start"');
  if (value.time.epochMs !== null && typeof value.time.epochMs !== 'number') {
    invalid('header.time.epochMs must be a number or null');
  }

  if (!isObject(value.rotation)) invalid('header.rotation must be an object');
  if (typeof value.rotation.enabled !== 'boolean')
    invalid('header.rotation.enabled must be boolean');
  positiveInteger(value.rotation.sequence, 'header.rotation.sequence');
  if (value.rotation.maxBytes !== null) {
    finiteNumber(value.rotation.maxBytes, 'header.rotation.maxBytes');
    if ((value.rotation.maxBytes as number) < 0) invalid('header.rotation.maxBytes must be >= 0');
  }
  if (value.rotation.maxDurationMs !== null) {
    finiteNumber(value.rotation.maxDurationMs, 'header.rotation.maxDurationMs');
    if ((value.rotation.maxDurationMs as number) < 0) {
      invalid('header.rotation.maxDurationMs must be >= 0');
    }
  }

  nullableString(value.previousJournalId, 'header.previousJournalId');
  nullableString(value.notes, 'header.notes');

  return value as unknown as JournalHeader;
}

export type CreateJournalHeaderInput = Partial<JournalHeader> & {
  minecraftVersion: string;
  requestedVersion?: string;
  protocolVersion: number;
};

/** Build a complete header, filling every optional field with its documented default. */
export function createJournalHeader(input: CreateJournalHeaderInput): JournalHeader {
  if (!isObject(input)) invalid('createJournalHeader input must be an object');
  if (!nonEmptyString(input.minecraftVersion)) {
    invalid('createJournalHeader requires a non-empty minecraftVersion');
  }
  if (
    typeof input.protocolVersion !== 'number' ||
    !Number.isInteger(input.protocolVersion) ||
    input.protocolVersion < 0
  ) {
    invalid('createJournalHeader requires a non-negative integer protocolVersion');
  }
  if (input.type !== undefined && input.type !== 'header') {
    invalid('createJournalHeader type must be "header"');
  }
  if (input.schema !== undefined) assertSchemaVersion(input.schema);

  const journalId = input.journalId ?? randomUUID();
  if (!nonEmptyString(journalId)) invalid('header.journalId must be a non-empty string');

  const createdAt = input.createdAt ?? new Date().toISOString();
  if (!nonEmptyString(createdAt) || Number.isNaN(Date.parse(createdAt))) {
    invalid('header.createdAt must be an ISO-8601 timestamp');
  }

  const requestedVersion = input.requestedVersion ?? input.minecraftVersion;
  if (!nonEmptyString(requestedVersion)) {
    invalid('header.requestedVersion must be a non-empty string');
  }

  const generator = {
    name: input.generator?.name ?? DEFAULT_GENERATOR.name,
    version: input.generator?.version ?? DEFAULT_GENERATOR.version,
  };
  if (!nonEmptyString(generator.name) || !nonEmptyString(generator.version)) {
    invalid('header.generator must contain string name and version');
  }

  const direction = input.direction ?? 'both';
  if (!DIRECTIONS.has(direction)) {
    invalid(`header.direction must be one of ${[...DIRECTIONS].join(', ')}`);
  }

  const recording = input.recording ?? 'containers';
  if (!RECORDINGS.has(recording)) {
    invalid(`header.recording must be one of ${[...RECORDINGS].join(', ')}`);
  }

  const connection = {
    remote: input.connection?.remote ?? null,
    local: input.connection?.local ?? null,
    username: input.connection?.username ?? null,
  };
  nullableString(connection.remote, 'header.connection.remote');
  nullableString(connection.local, 'header.connection.local');
  nullableString(connection.username, 'header.connection.username');

  const level = input.redaction?.level ?? 'none';
  if (!REDACTION_LEVELS.has(level)) {
    invalid(`header.redaction.level must be one of ${[...REDACTION_LEVELS].join(', ')}`);
  }
  const fields = input.redaction?.fields ?? [];
  if (!Array.isArray(fields) || !fields.every((f) => typeof f === 'string')) {
    invalid('header.redaction.fields must be an array of strings');
  }

  const epochMs = input.time?.epochMs ?? null;
  if (epochMs !== null && (typeof epochMs !== 'number' || !Number.isFinite(epochMs))) {
    invalid('header.time.epochMs must be a finite number or null');
  }

  const rotation = {
    enabled: input.rotation?.enabled ?? false,
    sequence: input.rotation?.sequence ?? 1,
    maxBytes: input.rotation?.maxBytes ?? null,
    maxDurationMs: input.rotation?.maxDurationMs ?? null,
  };
  if (typeof rotation.enabled !== 'boolean') invalid('header.rotation.enabled must be boolean');
  positiveInteger(rotation.sequence, 'header.rotation.sequence');
  for (const field of ['maxBytes', 'maxDurationMs'] as const) {
    const value = rotation[field];
    if (value !== null) {
      if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
        invalid(`header.rotation.${field} must be a non-negative number or null`);
      }
    }
  }

  const previousJournalId = input.previousJournalId ?? null;
  nullableString(previousJournalId, 'header.previousJournalId');
  const notes = input.notes ?? null;
  nullableString(notes, 'header.notes');

  return {
    type: 'header',
    schema: JOURNAL_SCHEMA,
    journalId,
    createdAt,
    minecraftVersion: input.minecraftVersion,
    requestedVersion,
    protocolVersion: input.protocolVersion,
    generator,
    direction,
    recording,
    connection,
    redaction: { level, fields: [...fields] },
    time: { unit: 'ms', origin: 'session-start', epochMs: epochMs ?? null },
    rotation,
    previousJournalId,
    notes,
  };
}

/** Validate a record's shape. Unknown extra fields are ignored. */
export function parseJournalRecord(value: unknown): JournalRecord {
  if (!isObject(value))
    throw new JournalError('JOURNAL_RECORD_INVALID', 'Record must be an object');
  if (!['packet', 'marker', 'session'].includes(String(value.type))) {
    throw new JournalError(
      'JOURNAL_RECORD_INVALID',
      `Unknown record type ${JSON.stringify(value.type)}; expected packet, marker or session`,
    );
  }
  if (typeof value.seq !== 'number' || !Number.isInteger(value.seq) || value.seq <= 0) {
    throw new JournalError('JOURNAL_RECORD_INVALID', 'record.seq must be a positive integer');
  }
  if (typeof value.t !== 'number' || !Number.isFinite(value.t)) {
    throw new JournalError('JOURNAL_RECORD_INVALID', 'record.t must be a finite number');
  }

  switch (value.type) {
    case 'packet': {
      if (value.dir !== 'clientbound' && value.dir !== 'serverbound') {
        throw new JournalError(
          'JOURNAL_RECORD_INVALID',
          'packet.dir must be "clientbound" or "serverbound"',
        );
      }
      if (!nonEmptyString(value.name)) {
        throw new JournalError('JOURNAL_RECORD_INVALID', 'packet.name must be a non-empty string');
      }
      if (value.meta !== undefined && !isObject(value.meta)) {
        throw new JournalError(
          'JOURNAL_RECORD_INVALID',
          'packet.meta must be an object when present',
        );
      }
      break;
    }
    case 'marker': {
      if (!nonEmptyString(value.label)) {
        throw new JournalError('JOURNAL_RECORD_INVALID', 'marker.label must be a non-empty string');
      }
      break;
    }
    case 'session': {
      if (typeof value.action !== 'string' || !SESSION_ACTIONS.has(value.action)) {
        throw new JournalError(
          'JOURNAL_RECORD_INVALID',
          'session.action must be one of open, ready, close, error',
        );
      }
      break;
    }
  }

  return value as JournalRecord;
}

/** Validate a parsed manifest object. */
export function parseJournalManifest(value: unknown): JournalManifest {
  const invalidManifest = (message: string): never => {
    throw new JournalError('JOURNAL_MANIFEST_INVALID', message);
  };
  if (!isObject(value)) invalidManifest('manifest must be a JSON object');
  const manifest = value as Record<string, unknown>;
  if (manifest.schema !== MANIFEST_SCHEMA) {
    invalidManifest(`manifest.schema must be "${MANIFEST_SCHEMA}"`);
  }
  if (typeof manifest.createdAt !== 'string') {
    invalidManifest('manifest.createdAt must be a string');
  }
  if (!Array.isArray(manifest.files) || manifest.files.length === 0) {
    invalidManifest('manifest.files must be a non-empty array');
  }
  const files = manifest.files as unknown[];
  if (!files.every((file) => nonEmptyString(file))) {
    invalidManifest('manifest.files must contain only non-empty strings');
  }
  if (!Array.isArray(manifest.journalIds) || manifest.journalIds.length !== files.length) {
    invalidManifest('manifest.journalIds must be an array with one id per file');
  }
  const journalIds = manifest.journalIds as unknown[];
  if (!journalIds.every((id) => nonEmptyString(id))) {
    invalidManifest('manifest.journalIds must contain only non-empty strings');
  }
  return value as unknown as JournalManifest;
}
