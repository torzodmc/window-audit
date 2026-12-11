import { randomUUID } from 'node:crypto';
import { createWriteStream, existsSync, promises as fs, mkdirSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { finished } from 'node:stream/promises';
import { createGzip } from 'node:zlib';
import { encodeValue } from './codec.js';
import { JournalError, JournalWriteError } from './errors.js';
import { redactHeader, redactRecord } from './redact.js';
import {
  createJournalHeader,
  type JournalDirection,
  type JournalHeader,
  type JournalManifest,
  type JournalRecord,
  MANIFEST_SCHEMA,
  type RedactionLevel,
} from './schema.js';

export interface JournalWriterOptions {
  path: string;
  header: Omit<
    JournalHeader,
    'type' | 'schema' | 'journalId' | 'createdAt' | 'rotation' | 'previousJournalId'
  > &
    Partial<Pick<JournalHeader, 'journalId' | 'createdAt' | 'rotation' | 'previousJournalId'>>;
  gzip?: boolean;
  redaction?: RedactionLevel;
  rotation?: { maxBytes?: number; maxDurationMs?: number };
}

const DEFAULT_MAX_BYTES = 64 * 1024 * 1024;

type FileStream = ReturnType<typeof createWriteStream>;
type GzipStream = ReturnType<typeof createGzip>;

interface Sink {
  file: string;
  name: string;
  sequence: number;
  fileStream: FileStream;
  gzip: GzipStream | null;
  target: NodeJS.WritableStream;
  size: number;
  recordCount: number;
  startedAt: number;
  pending: number;
  ended: boolean;
  failed: Error | null;
  waiters: Set<() => void>;
  done: Promise<void>;
}

interface FileEntry {
  name: string;
  journalId: string;
  sequence: number;
}

function isSingleFilePath(path: string): boolean {
  const lower = path.toLowerCase();
  if (lower.endsWith('.jsonl') || lower.endsWith('.jsonl.gz')) return true;
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function encodeLine(value: unknown): string {
  const encoded = encodeValue(value);
  const json = JSON.stringify(encoded);
  if (json === undefined) {
    throw new JournalWriteError('JOURNAL_WRITE_INVALID', 'Journal value cannot be encoded as JSON');
  }
  return `${json}\n`;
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

function sequenceName(sequence: number, gzip: boolean): string {
  return `journal-${String(sequence).padStart(4, '0')}.jsonl${gzip ? '.gz' : ''}`;
}

/**
 * Append-only JSONL writer. In directory mode it rotates files and writes
 * `manifest.json` on close; in single-file mode it never rotates.
 */
export class JournalWriter {
  readonly path: string;
  private readonly directoryMode: boolean;
  private readonly directory: string;
  private readonly gzip: boolean;
  private readonly level: RedactionLevel;
  private readonly origin: number;
  private readonly sessionCreatedAt: string;
  private readonly maxBytes: number | null;
  private readonly maxDurationMs: number | null;
  private readonly sinks: Sink[] = [];
  private readonly files: FileEntry[] = [];
  private headerValue: JournalHeader;
  private current: Sink;
  private lastSeq = 0;
  private lastT = Number.NEGATIVE_INFINITY;
  private error: JournalWriteError | null = null;
  private closed = false;
  private closePromise: Promise<void> | null = null;

  constructor(opts: JournalWriterOptions) {
    if (!opts || typeof opts.path !== 'string' || opts.path.length === 0) {
      throw new JournalWriteError(
        'JOURNAL_WRITE_INVALID',
        'JournalWriter requires a non-empty path',
      );
    }
    this.path = opts.path;

    const singleFile = isSingleFilePath(opts.path);
    this.directoryMode = !singleFile;
    const lower = opts.path.toLowerCase();
    const inferredGzip = lower.endsWith('.gz');
    this.gzip = opts.gzip ?? inferredGzip;
    if (!this.directoryMode && this.gzip && !lower.endsWith('.gz')) {
      throw new JournalWriteError(
        'JOURNAL_WRITE_INVALID',
        `Compressed single-file journals must end in .jsonl.gz: ${opts.path}`,
        opts.path,
      );
    }

    this.level = opts.redaction ?? opts.header.redaction?.level ?? 'none';
    if (!['none', 'default', 'strict'].includes(this.level)) {
      throw new JournalWriteError(
        'JOURNAL_WRITE_INVALID',
        `Unknown redaction level ${JSON.stringify(this.level)}`,
        opts.path,
      );
    }

    const requestedRotation = opts.header.rotation;
    const rotation = {
      enabled: this.directoryMode,
      sequence: requestedRotation?.sequence ?? 1,
      maxBytes: this.directoryMode
        ? (opts.rotation?.maxBytes ?? requestedRotation?.maxBytes ?? DEFAULT_MAX_BYTES)
        : null,
      maxDurationMs: this.directoryMode
        ? (opts.rotation?.maxDurationMs ?? requestedRotation?.maxDurationMs ?? null)
        : null,
    };
    if (rotation.sequence <= 0 || !Number.isInteger(rotation.sequence)) {
      throw new JournalWriteError(
        'JOURNAL_WRITE_INVALID',
        'header.rotation.sequence must be a positive integer',
        opts.path,
      );
    }
    for (const [name, value] of [
      ['maxBytes', rotation.maxBytes],
      ['maxDurationMs', rotation.maxDurationMs],
    ] as const) {
      if (value !== null && (!Number.isFinite(value) || value < 0)) {
        throw new JournalWriteError(
          'JOURNAL_WRITE_INVALID',
          `rotation.${name} must be a non-negative number or null`,
          opts.path,
        );
      }
    }

    let baseHeader: JournalHeader;
    try {
      baseHeader = createJournalHeader({
        ...opts.header,
        journalId: opts.header.journalId,
        createdAt: opts.header.createdAt,
        rotation,
        previousJournalId: opts.header.previousJournalId,
      });
    } catch (error) {
      if (error instanceof JournalError) {
        throw new JournalWriteError(error.code, error.message, opts.path);
      }
      throw error;
    }

    this.headerValue = redactHeader(baseHeader, this.level);
    this.sessionCreatedAt = this.headerValue.createdAt;
    this.origin = Date.now();
    this.maxBytes = rotation.maxBytes;
    this.maxDurationMs = rotation.maxDurationMs;

    this.directory = this.directoryMode ? resolve(opts.path) : dirname(resolve(opts.path));
    try {
      mkdirSync(this.directory, { recursive: true });
    } catch (error) {
      throw new JournalWriteError(
        'JOURNAL_WRITE_IO',
        `Cannot create journal directory ${this.directory}: ${error instanceof Error ? error.message : String(error)}`,
        opts.path,
      );
    }

    try {
      this.current = this.openSink(this.headerValue.rotation.sequence, this.headerValue);
    } catch (error) {
      if (error instanceof JournalWriteError) throw error;
      throw new JournalWriteError(
        'JOURNAL_WRITE_IO',
        `Cannot open journal ${opts.path}: ${error instanceof Error ? error.message : String(error)}`,
        opts.path,
      );
    }
  }

  get header(): JournalHeader {
    return this.headerValue;
  }

  get seq(): number {
    return this.lastSeq;
  }

  private assertOpen(action: string): void {
    if (this.closed) {
      throw new JournalWriteError(
        'JOURNAL_WRITE_CLOSED',
        `Cannot ${action}: journal ${this.path} is already closed`,
        this.path,
      );
    }
    if (this.error) throw this.error;
  }

  private fail(error: unknown, file: string, sink?: Sink): void {
    if (sink) {
      if (sink.failed) return;
      sink.failed = error instanceof Error ? error : new Error(String(error));
      sink.pending = 0;
      this.notify(sink);
    }
    if (this.error) return;
    const message = error instanceof Error ? error.message : String(error);
    this.error = new JournalWriteError(
      'JOURNAL_WRITE_IO',
      `Failed writing journal ${file}: ${message}`,
      file,
    );
  }

  private notify(sink: Sink): void {
    for (const waiter of [...sink.waiters]) waiter();
  }

  private whenIdle(sink: Sink): Promise<void> {
    if (sink.failed) {
      return Promise.reject(this.error ?? sink.failed);
    }
    if (sink.pending === 0) {
      return this.error ? Promise.reject(this.error) : Promise.resolve();
    }
    return new Promise<void>((resolvePromise, rejectPromise) => {
      const check = (): void => {
        if (this.error) {
          sink.waiters.delete(check);
          rejectPromise(this.error);
        } else if (sink.failed) {
          sink.waiters.delete(check);
          rejectPromise(sink.failed);
        } else if (sink.pending === 0) {
          sink.waiters.delete(check);
          resolvePromise();
        }
      };
      sink.waiters.add(check);
      check();
    });
  }

  private openSink(sequence: number, header: JournalHeader): Sink {
    const name = this.directoryMode
      ? sequenceName(sequence, this.gzip)
      : (this.path.split(/[\\/]/).pop() ?? this.path);
    const fullPath = this.directoryMode ? join(this.directory, name) : resolve(this.path);
    const fileStream = createWriteStream(fullPath, { flags: 'w' });
    const gzipStream = this.gzip ? createGzip() : null;
    if (gzipStream) gzipStream.pipe(fileStream);

    const sink: Sink = {
      file: fullPath,
      name,
      sequence,
      fileStream,
      gzip: gzipStream,
      target: gzipStream ?? fileStream,
      size: 0,
      recordCount: 0,
      startedAt: Date.now(),
      pending: 0,
      ended: false,
      failed: null,
      waiters: new Set(),
      done: Promise.resolve(),
    };

    sink.done = finished(fileStream)
      .then(() => {
        this.notify(sink);
      })
      .catch((error: unknown) => {
        this.fail(error, fullPath, sink);
      });

    const onError = (error: Error): void => {
      this.fail(error, fullPath, sink);
      if (gzipStream) gzipStream.destroy();
      fileStream.destroy();
    };
    fileStream.on('error', onError);
    gzipStream?.on('error', onError);

    this.sinks.push(sink);
    this.files.push({ name: sink.name, journalId: header.journalId, sequence });
    this.writeLine(sink, encodeLine(header), false);
    return sink;
  }

  private writeLine(sink: Sink, line: string, isRecord: boolean): void {
    if (sink.failed) throw this.error ?? sink.failed;
    if (this.error) throw this.error;
    const bytes = Buffer.byteLength(line, 'utf8');
    sink.size += bytes;
    if (isRecord) sink.recordCount += 1;

    sink.pending += 1;
    let settled = false;
    const done = (error?: Error | null): void => {
      if (settled) return;
      settled = true;
      if (error) {
        this.fail(error, sink.file, sink);
        return;
      }
      if (!sink.failed) {
        sink.pending -= 1;
        this.notify(sink);
      }
    };
    try {
      sink.target.write(line, done);
    } catch (error) {
      done(error instanceof Error ? error : new Error(String(error)));
    }
  }

  private endSink(sink: Sink): void {
    if (sink.ended) return;
    sink.ended = true;
    try {
      if (sink.gzip) sink.gzip.end();
      else sink.fileStream.end();
    } catch (error) {
      this.fail(error, sink.file, sink);
    }
  }

  private rotate(): void {
    const previous = this.current;
    this.endSink(previous);

    const nextSequence = previous.sequence + 1;
    const nextHeader = cloneHeader(this.headerValue);
    nextHeader.journalId = randomUUID();
    nextHeader.createdAt = new Date().toISOString();
    nextHeader.previousJournalId = this.headerValue.journalId;
    nextHeader.rotation.sequence = nextSequence;
    this.headerValue = nextHeader;
    this.current = this.openSink(nextSequence, nextHeader);
  }

  private maybeRotate(lineBytes: number): void {
    if (!this.directoryMode) return;
    const sink = this.current;
    if (sink.recordCount === 0) return;

    const exceedsBytes = this.maxBytes !== null && sink.size + lineBytes > this.maxBytes;
    const exceedsDuration =
      this.maxDurationMs !== null && Date.now() - sink.startedAt >= this.maxDurationMs;
    if (exceedsBytes || exceedsDuration) this.rotate();
  }

  private append(record: JournalRecord): void {
    this.assertOpen('write record');
    const redacted = redactRecord(record, this.level);
    const line = encodeLine(redacted);
    this.maybeRotate(Buffer.byteLength(line, 'utf8'));
    const sink = this.current;
    this.writeLine(sink, line, true);
  }

  private nextSeq(requested: number | undefined): number {
    const seq = requested ?? this.lastSeq + 1;
    if (typeof seq !== 'number' || !Number.isInteger(seq) || seq <= 0) {
      throw new JournalWriteError(
        'JOURNAL_WRITE_INVALID',
        `seq must be a positive integer, got ${JSON.stringify(seq)}`,
        this.path,
      );
    }
    if (seq <= this.lastSeq) {
      throw new JournalWriteError(
        'JOURNAL_WRITE_SEQ_REGRESSION',
        `seq must strictly increase: got ${seq} after ${this.lastSeq} in ${this.path}`,
        this.path,
      );
    }
    return seq;
  }

  private nextTime(requested: number | undefined): number {
    if (requested === undefined) {
      const now = Date.now() - this.origin;
      return Math.max(now, this.lastT);
    }
    if (typeof requested !== 'number' || !Number.isFinite(requested)) {
      throw new JournalWriteError(
        'JOURNAL_WRITE_INVALID',
        `t must be a finite number of milliseconds, got ${JSON.stringify(requested)}`,
        this.path,
      );
    }
    if (requested < this.lastT) {
      throw new JournalWriteError(
        'JOURNAL_WRITE_TIME_REGRESSION',
        `t must be non-decreasing: got ${requested} after ${this.lastT} in ${this.path}`,
        this.path,
      );
    }
    return requested;
  }

  private commit(seq: number, t: number): void {
    this.lastSeq = seq;
    this.lastT = t;
  }

  writePacket(
    dir: 'clientbound' | 'serverbound',
    name: string,
    data: unknown,
    meta?: { seq?: number; t?: number; recordMeta?: Record<string, unknown> },
  ): void {
    this.assertOpen('write packet');
    if (dir !== 'clientbound' && dir !== 'serverbound') {
      throw new JournalWriteError(
        'JOURNAL_WRITE_INVALID',
        `Packet direction must be "clientbound" or "serverbound", got ${JSON.stringify(dir)}`,
        this.path,
      );
    }
    if (typeof name !== 'string' || name.length === 0) {
      throw new JournalWriteError(
        'JOURNAL_WRITE_INVALID',
        'Packet name must be a non-empty string',
        this.path,
      );
    }
    const seq = this.nextSeq(meta?.seq);
    const t = this.nextTime(meta?.t);
    const record: JournalRecord = { type: 'packet', seq, t, dir, name, data };
    if (meta?.recordMeta !== undefined) record.meta = meta.recordMeta;
    this.append(record);
    this.commit(seq, t);
  }

  writeMarker(label: string, data?: unknown, meta?: { seq?: number; t?: number }): void {
    this.assertOpen('write marker');
    if (typeof label !== 'string' || label.length === 0) {
      throw new JournalWriteError(
        'JOURNAL_WRITE_INVALID',
        'Marker label must be a non-empty string',
        this.path,
      );
    }
    const seq = this.nextSeq(meta?.seq);
    const t = this.nextTime(meta?.t);
    const record: JournalRecord = { type: 'marker', seq, t, label };
    if (data !== undefined) record.data = data;
    this.append(record);
    this.commit(seq, t);
  }

  writeSession(
    action: 'open' | 'ready' | 'close' | 'error',
    data?: unknown,
    meta?: { seq?: number; t?: number },
  ): void {
    this.assertOpen('write session record');
    if (!['open', 'ready', 'close', 'error'].includes(action)) {
      throw new JournalWriteError(
        'JOURNAL_WRITE_INVALID',
        'Session action must be one of open, ready, close, error',
        this.path,
      );
    }
    const seq = this.nextSeq(meta?.seq);
    const t = this.nextTime(meta?.t);
    const record: JournalRecord = { type: 'session', seq, t, action };
    if (data !== undefined) record.data = data;
    this.append(record);
    this.commit(seq, t);
  }

  private async flushSink(sink: Sink): Promise<void> {
    if (this.error) throw this.error;
    await this.whenIdle(sink);
    if (sink.gzip && !sink.ended) {
      await new Promise<void>((resolvePromise) => {
        const gzip = sink.gzip!;
        const finish = (): void => {
          gzip.off('error', finish);
          resolvePromise();
        };
        gzip.once('error', finish);
        gzip.flush(finish);
      });
    }
    await this.whenIdle(sink);
    if (!sink.ended && !sink.fileStream.destroyed) {
      await new Promise<void>((resolvePromise, rejectPromise) => {
        sink.fileStream.write('', (error?: Error | null) => {
          if (error) {
            this.fail(error, sink.file, sink);
            rejectPromise(error);
          } else {
            resolvePromise();
          }
        });
      });
    }
    if (this.error) throw this.error;
  }

  async flush(): Promise<void> {
    if (this.closed) {
      if (this.closePromise) await this.closePromise;
      return;
    }
    if (this.error) throw this.error;
    for (const sink of this.sinks) {
      if (sink === this.current) {
        if (!sink.ended) await this.flushSink(sink);
      } else {
        await sink.done;
      }
    }
    if (this.error) throw this.error;
  }

  private async writeManifest(): Promise<void> {
    if (!this.directoryMode) return;
    const manifest: JournalManifest = {
      schema: MANIFEST_SCHEMA,
      createdAt: this.sessionCreatedAt,
      journalIds: this.files.map((entry) => entry.journalId),
      files: this.files.map((entry) => entry.name),
    };
    const manifestPath = join(this.directory, 'manifest.json');
    const tempPath = join(this.directory, `.manifest-${randomUUID()}.tmp`);
    try {
      await fs.writeFile(tempPath, `${JSON.stringify(manifest)}\n`, 'utf8');
      await fs.rename(tempPath, manifestPath);
    } catch (error) {
      await fs.rm(tempPath, { force: true }).catch(() => undefined);
      throw new JournalWriteError(
        'JOURNAL_WRITE_IO',
        `Failed to write manifest ${manifestPath}: ${error instanceof Error ? error.message : String(error)}`,
        manifestPath,
      );
    }
  }

  private async doClose(): Promise<void> {
    this.endSink(this.current);
    await Promise.all(this.sinks.map((sink) => sink.done));
    if (this.error) throw this.error;
    await this.writeManifest();
  }

  async close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closed = true;
    this.closePromise = this.doClose();
    return this.closePromise;
  }
}
