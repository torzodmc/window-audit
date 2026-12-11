import type { JournalHeader, JournalRecord, JournalWarning } from '@window-audit/journal';
import { readJournal } from '@window-audit/journal';
import { WindowAudit } from './audit.js';
import { VirtualClock } from './clock.js';
import { ReplayError, ReplayVersionMismatchError } from './errors.js';
import type { Diagnostic } from './types.js';

export interface ReplayMarker {
  seq: number;
  t: number;
  label: string;
  data?: unknown;
}

export interface ReplayOptions {
  version?: string;
  pendingTimeoutMs?: number;
  prediction?: 'packet' | 'off';
  strict?: boolean;
  finalize?: 'end' | 'drain';
  onRecord?: (record: JournalRecord) => void;
  onEvent?: (event: string, payload: unknown) => void;
  stopOnError?: boolean;
}

export interface ReplayResult {
  audit: WindowAudit;
  header: JournalHeader;
  recordsProcessed: number;
  markers: ReplayMarker[];
  warnings: JournalWarning[];
  diagnostics: Diagnostic[];
  /** Virtual duration: last record t minus first record t. */
  durationMs: number;
}

export async function replayJournal(path: string, opts: ReplayOptions = {}): Promise<ReplayResult> {
  const { header, records, warnings } = await readJournal(path, { strict: opts.strict ?? true });
  return replayRecords(records, { ...opts, header, warnings });
}

export function replayRecords(
  records: JournalRecord[],
  opts: ReplayOptions & { header: JournalHeader; warnings?: JournalWarning[] },
): ReplayResult {
  const headerVersion = opts.header.minecraftVersion;
  if (opts.version && opts.version !== headerVersion) {
    throw new ReplayVersionMismatchError(opts.version, headerVersion);
  }

  const clock = new VirtualClock(0);
  const audit = new WindowAudit({
    version: headerVersion,
    pendingTimeoutMs: opts.pendingTimeoutMs,
    prediction: opts.prediction,
    strict: opts.strict ?? true,
    now: () => clock.now(),
    timers: 'manual',
  });

  if (opts.onEvent) {
    const forward =
      (event: string) =>
      (payload: unknown): void => {
        opts.onEvent?.(event, payload);
      };
    audit.on('windowOpen', forward('windowOpen'));
    audit.on('windowClose', forward('windowClose'));
    audit.on('slotUpdate', forward('slotUpdate'));
    audit.on('clickSent', forward('clickSent'));
    audit.on('clickSettled', forward('clickSettled'));
    audit.on('resync', forward('resync'));
    audit.on('ghost', forward('ghost'));
  }

  const markers: ReplayMarker[] = [];
  const warnings = [...(opts.warnings ?? [])];
  const stopOnError = opts.stopOnError ?? true;
  let processed = 0;
  let firstT: number | null = null;
  let lastT = 0;

  for (const record of records) {
    opts.onRecord?.(record);
    if (firstT === null) firstT = record.t;
    lastT = Math.max(lastT, record.t);
    clock.advanceTo(record.t);
    audit.advanceTo(record.t);

    try {
      switch (record.type) {
        case 'packet':
          audit.ingestRaw(record.name, record.data, {
            dir: record.dir,
            t: record.t,
            seq: record.seq,
          });
          break;
        case 'marker':
          markers.push({
            seq: record.seq,
            t: record.t,
            label: record.label,
            ...(record.data === undefined ? {} : { data: record.data }),
          });
          break;
        case 'session':
          if (record.action === 'close' || record.action === 'error') {
            audit.end(record.action === 'error' ? 'session-error' : 'session-close');
          }
          break;
        default:
          break;
      }
      processed += 1;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (stopOnError) {
        if (error instanceof Error) throw error;
        throw new ReplayError('REPLAY_FAILED', message);
      }
      warnings.push({ code: 'REPLAY_RECORD_FAILED', message, line: record.seq });
    }
  }

  if (records.length === 0) {
    throw new ReplayError('EMPTY_JOURNAL', 'journal contained no records');
  }

  if (opts.finalize === 'drain') {
    const bound = lastT + (opts.pendingTimeoutMs ?? 3000) + 1;
    clock.advanceTo(bound);
    audit.advanceTo(bound);
  }
  audit.end('journal-end');

  return {
    audit,
    header: opts.header,
    recordsProcessed: processed,
    markers,
    warnings,
    diagnostics: audit.diagnostics(),
    durationMs: firstT === null ? 0 : lastT - firstT,
  };
}

export type { JournalHeader, JournalRecord, JournalWarning };
