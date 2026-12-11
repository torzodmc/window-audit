import { createReadStream, promises as fs, type Stats } from 'node:fs';
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { createGunzip } from 'node:zlib';
import { decodeValue } from './codec.js';
import { JournalError, JournalReadError } from './errors.js';
import {
  type JournalHeader,
  type JournalManifest,
  type JournalRecord,
  parseJournalHeader,
  parseJournalManifest,
  parseJournalRecord,
} from './schema.js';

export interface JournalWarning {
  file?: string;
  line?: number;
  code: string;
  message: string;
}

export interface ReadJournalOptions {
  strict?: boolean;
  maxLineBytes?: number;
}

export interface ReadJournalResult {
  header: JournalHeader;
  records: JournalRecord[];
  warnings: JournalWarning[];
}

interface NormalizedOptions {
  strict: boolean;
  maxLineBytes: number;
}

interface JournalFileRef {
  path: string;
  name: string;
}

interface ResolvedInput {
  files: JournalFileRef[];
  manifest?: JournalManifest;
}

interface RawLine {
  line: number;
  text?: string;
  tooLarge: boolean;
  terminated: boolean;
}

export const DEFAULT_MAX_LINE_BYTES = 64 * 1024 * 1024;
const JOURNAL_FILE_PATTERN = /^journal-\d+\.jsonl(?:\.gz)?$/;

function normalizeOptions(options?: ReadJournalOptions): NormalizedOptions {
  const maxLineBytes = options?.maxLineBytes ?? DEFAULT_MAX_LINE_BYTES;
  if (!Number.isFinite(maxLineBytes) || maxLineBytes <= 0) {
    throw new JournalError('JOURNAL_OPTIONS_INVALID', 'maxLineBytes must be a positive number');
  }
  return { strict: options?.strict !== false, maxLineBytes };
}

function missingFile(file: string): JournalReadError {
  return new JournalReadError('JOURNAL_FILE_MISSING', `Journal file not found: ${file}`, file);
}

function isWithin(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
}

function manifestFailure(error: unknown, file: string): JournalReadError {
  const message = error instanceof Error ? error.message : String(error);
  return new JournalReadError(
    'JOURNAL_MANIFEST_INVALID',
    `Invalid journal manifest at ${file}: ${message}`,
    file,
  );
}

async function resolveManifestFile(
  dir: string,
  name: string,
  manifestPath: string,
): Promise<JournalFileRef> {
  const full = resolve(dir, name);
  if (!isWithin(dir, full) || full.split(sep).length < 2) {
    throw new JournalError(
      'JOURNAL_MANIFEST_INVALID',
      `Manifest file entry escapes the journal directory: ${JSON.stringify(name)}`,
    );
  }
  try {
    const stat = await fs.stat(full);
    if (!stat.isFile()) throw new Error('not a regular file');
  } catch (error) {
    const suffix = error instanceof Error ? `: ${error.message}` : '';
    throw new JournalError(
      'JOURNAL_FILE_MISSING',
      `Manifest ${manifestPath} references missing file ${JSON.stringify(name)}${suffix}`,
    );
  }
  return { path: full, name };
}

async function listJournalFiles(dir: string): Promise<JournalFileRef[]> {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  const names = entries
    .filter((entry) => entry.isFile() && JOURNAL_FILE_PATTERN.test(entry.name))
    .map((entry) => entry.name)
    .sort();
  return names.map((name) => ({ path: join(dir, name), name }));
}

async function resolveInput(
  inputPath: string,
  options: NormalizedOptions,
  warnings: JournalWarning[],
): Promise<ResolvedInput> {
  let stat: Stats;
  try {
    stat = await fs.stat(inputPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw missingFile(inputPath);
    const message = error instanceof Error ? error.message : String(error);
    throw new JournalReadError(
      'JOURNAL_READ_ERROR',
      `Cannot access journal ${inputPath}: ${message}`,
      inputPath,
    );
  }

  if (stat.isFile()) return { files: [{ path: inputPath, name: basename(inputPath) }] };
  if (!stat.isDirectory()) {
    throw new JournalReadError(
      'JOURNAL_READ_ERROR',
      `Journal path is neither a file nor a directory: ${inputPath}`,
      inputPath,
    );
  }

  const manifestPath = join(inputPath, 'manifest.json');
  let manifest: JournalManifest | undefined;
  try {
    const text = await fs.readFile(manifestPath, 'utf8');
    manifest = parseJournalManifest(JSON.parse(text));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      manifest = undefined;
    } else if (options.strict) {
      throw manifestFailure(error, manifestPath);
    } else {
      const failure = manifestFailure(error, manifestPath);
      warnings.push({
        file: failure.file,
        line: failure.line,
        code: failure.code,
        message: `${failure.message}; falling back to sorted journal-*.jsonl files`,
      });
      manifest = undefined;
    }
  }

  if (manifest) {
    const files: JournalFileRef[] = [];
    try {
      for (const name of manifest.files) {
        files.push(await resolveManifestFile(inputPath, name, manifestPath));
      }
    } catch (error) {
      if (options.strict) {
        if (error instanceof JournalReadError) throw error;
        throw manifestFailure(error, manifestPath);
      }
      const message = error instanceof Error ? error.message : String(error);
      warnings.push({
        file: manifestPath,
        code: 'JOURNAL_MANIFEST_INVALID',
        message: `${message}; falling back to sorted journal-*.jsonl files`,
      });
      manifest = undefined;
    }
    if (manifest && files.length > 0) return { files, manifest };
  }

  const files = await listJournalFiles(inputPath);
  if (files.length === 0) {
    throw new JournalReadError(
      'JOURNAL_FILE_MISSING',
      `No journal files (journal-*.jsonl or journal-*.jsonl.gz) found in ${inputPath}`,
      inputPath,
    );
  }
  return { files, manifest };
}

function readFailure(error: unknown, file: string, line: number, gzip: boolean): JournalReadError {
  const message = error instanceof Error ? error.message : String(error);
  if (error instanceof JournalReadError) return error;
  if ((error as NodeJS.ErrnoException).code === 'ENOENT') return missingFile(file);
  if (gzip) {
    return new JournalReadError(
      'JOURNAL_GZIP_ERROR',
      `Failed to decompress gzip journal ${file}:${line}: ${message}`,
      file,
      line,
    );
  }
  return new JournalReadError(
    'JOURNAL_READ_ERROR',
    `Failed to read journal ${file}:${line}: ${message}`,
    file,
    line,
  );
}

async function* readRawLines(file: string, maxLineBytes: number): AsyncGenerator<RawLine> {
  const gzip = file.toLowerCase().endsWith('.gz');
  try {
    const stat = await fs.stat(file);
    if (!stat.isFile()) {
      throw new JournalReadError('JOURNAL_READ_ERROR', `Not a regular file: ${file}`, file);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw missingFile(file);
    throw readFailure(error, file, 1, false);
  }

  const fileStream = createReadStream(file);
  let stream: NodeJS.ReadableStream = fileStream;
  let gunzip: ReturnType<typeof createGunzip> | undefined;
  if (gzip) {
    gunzip = createGunzip();
    fileStream.on('error', (error) => gunzip?.destroy(error));
    fileStream.pipe(gunzip);
    stream = gunzip;
  }

  let line = 0;
  let carry: Buffer[] = [];
  let carryLength = 0;
  let skipping = false;

  try {
    for await (const chunkValue of stream) {
      const chunk = Buffer.isBuffer(chunkValue) ? chunkValue : Buffer.from(String(chunkValue));
      let start = 0;
      while (start <= chunk.length) {
        const newline = chunk.indexOf(10, start);
        if (newline === -1) {
          if (!skipping) {
            const part = chunk.subarray(start);
            if (part.length > 0) {
              carry.push(part);
              carryLength += part.length;
              if (carryLength > maxLineBytes) {
                skipping = true;
                carry = [];
                carryLength = 0;
              }
            }
          }
          break;
        }

        line += 1;
        if (skipping) {
          skipping = false;
          yield { line, tooLarge: true, terminated: true };
        } else {
          const part = chunk.subarray(start, newline);
          if (carryLength + part.length > maxLineBytes) {
            yield { line, tooLarge: true, terminated: true };
          } else {
            const bytes =
              carryLength === 0 ? part : Buffer.concat([...carry, part], carryLength + part.length);
            yield { line, text: bytes.toString('utf8'), tooLarge: false, terminated: true };
          }
          carry = [];
          carryLength = 0;
        }
        start = newline + 1;
      }
    }

    if (skipping || carryLength > 0) {
      line += 1;
      if (skipping || carryLength > maxLineBytes) {
        yield { line, tooLarge: true, terminated: false };
      } else {
        const bytes = Buffer.concat(carry, carryLength);
        yield { line, text: bytes.toString('utf8'), tooLarge: false, terminated: false };
      }
    }
  } catch (error) {
    throw readFailure(error, file, line + 1, gzip);
  } finally {
    gunzip?.destroy();
    fileStream.destroy();
  }
}

function headerError(error: unknown, file: string, line: number): JournalReadError {
  if (error instanceof JournalError) {
    const code =
      error.code === 'JOURNAL_SCHEMA_UNSUPPORTED' ? error.code : 'JOURNAL_HEADER_INVALID';
    return new JournalReadError(
      code,
      `Invalid journal header at ${file}:${line}: ${error.message}`,
      file,
      line,
    );
  }
  const message = error instanceof Error ? error.message : String(error);
  return new JournalReadError(
    'JOURNAL_HEADER_INVALID',
    `Invalid journal header at ${file}:${line}: ${message}`,
    file,
    line,
  );
}

function decodeRecord(record: JournalRecord): JournalRecord {
  if (record.type === 'packet' && record.meta !== undefined) {
    const meta = decodeValue(record.meta);
    return { ...record, data: decodeValue(record.data), meta: meta as Record<string, unknown> };
  }
  if ('data' in record) {
    return { ...record, data: decodeValue(record.data) } as JournalRecord;
  }
  return record;
}

function issue(
  warnings: JournalWarning[],
  code: string,
  message: string,
  file?: string,
  line?: number,
): void {
  warnings.push({ file, line, code, message });
}

async function* iterateChain(
  inputPath: string,
  options: NormalizedOptions,
  warnings: JournalWarning[],
): AsyncGenerator<JournalRecord, JournalHeader | undefined> {
  const { files, manifest } = await resolveInput(inputPath, options, warnings);

  let resultHeader: JournalHeader | undefined;
  let previousHeader: JournalHeader | undefined;
  let lastSeq: number | undefined;
  let lastT: number | undefined;

  for (let fileIndex = 0; fileIndex < files.length; fileIndex += 1) {
    const ref = files[fileIndex]!;
    let fileHeader: JournalHeader | undefined;
    let skipFile = false;

    try {
      for await (const raw of readRawLines(ref.path, options.maxLineBytes)) {
        if (raw.tooLarge) {
          const message = `Line ${raw.line} in ${ref.path} exceeds maxLineBytes (${options.maxLineBytes} bytes)`;
          if (options.strict) {
            throw new JournalReadError('JOURNAL_LINE_TOO_LARGE', message, ref.path, raw.line);
          }
          issue(warnings, 'JOURNAL_LINE_TOO_LARGE', message, ref.path, raw.line);
          continue;
        }

        let text = raw.text ?? '';
        if (raw.line === 1) text = text.replace(/^\uFEFF/, '');
        if (text.trim() === '') continue;

        if (!fileHeader) {
          let parsed: unknown;
          try {
            parsed = JSON.parse(text);
          } catch (error) {
            const failure = headerError(error, ref.path, raw.line);
            if (resultHeader === undefined || options.strict) throw failure;
            issue(warnings, failure.code, failure.message, failure.file, failure.line);
            skipFile = true;
            break;
          }

          let header: JournalHeader;
          try {
            header = parseJournalHeader(parsed);
          } catch (error) {
            const failure = headerError(error, ref.path, raw.line);
            if (resultHeader === undefined || options.strict) throw failure;
            issue(warnings, failure.code, failure.message, failure.file, failure.line);
            skipFile = true;
            break;
          }

          if (previousHeader) {
            if (header.previousJournalId !== previousHeader.journalId) {
              const message =
                `Rotation chain mismatch at ${ref.path}:${raw.line}: previousJournalId is ` +
                `${JSON.stringify(header.previousJournalId)}, expected ${JSON.stringify(previousHeader.journalId)}`;
              if (options.strict) {
                throw new JournalReadError('JOURNAL_CHAIN_MISMATCH', message, ref.path, raw.line);
              }
              issue(warnings, 'JOURNAL_CHAIN_MISMATCH', message, ref.path, raw.line);
            }
            if (manifest) {
              const expectedSequence = previousHeader.rotation.sequence + 1;
              if (header.rotation.sequence !== expectedSequence) {
                const message =
                  `Rotation sequence gap at ${ref.path}:${raw.line}: sequence is ` +
                  `${header.rotation.sequence}, expected ${expectedSequence}`;
                if (options.strict) {
                  throw new JournalReadError(
                    'JOURNAL_ROTATION_SEQUENCE',
                    message,
                    ref.path,
                    raw.line,
                  );
                }
                issue(warnings, 'JOURNAL_ROTATION_SEQUENCE', message, ref.path, raw.line);
              }
            }
          }

          if (manifest) {
            const expectedId = manifest.journalIds[fileIndex];
            if (expectedId !== header.journalId) {
              const message =
                `Manifest journal id mismatch at ${ref.path}:${raw.line}: file header has ` +
                `${JSON.stringify(header.journalId)}, manifest expects ${JSON.stringify(expectedId)}`;
              if (options.strict) {
                throw new JournalReadError('JOURNAL_MANIFEST_INVALID', message, ref.path, raw.line);
              }
              issue(warnings, 'JOURNAL_MANIFEST_INVALID', message, ref.path, raw.line);
            }
          }

          fileHeader = header;
          resultHeader ??= header;
          previousHeader = header;
          continue;
        }

        if (!raw.terminated) {
          const message =
            `Journal file ${ref.path} ends with an unterminated line ${raw.line}; ` +
            'the file is truncated (missing final newline)';
          if (options.strict) {
            throw new JournalReadError('JOURNAL_TRUNCATED', message, ref.path, raw.line);
          }
          issue(warnings, 'JOURNAL_TRUNCATED', message, ref.path, raw.line);
        }

        let parsed: unknown;
        try {
          parsed = JSON.parse(text);
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error);
          const message = `Invalid JSON at ${ref.path}:${raw.line}: ${detail}`;
          if (options.strict) {
            throw new JournalReadError('JOURNAL_LINE_INVALID', message, ref.path, raw.line);
          }
          issue(warnings, 'JOURNAL_LINE_INVALID', message, ref.path, raw.line);
          continue;
        }

        let record: JournalRecord;
        try {
          record = parseJournalRecord(parsed);
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error);
          const message = `Invalid record at ${ref.path}:${raw.line}: ${detail}`;
          if (options.strict) {
            throw new JournalReadError('JOURNAL_RECORD_INVALID', message, ref.path, raw.line);
          }
          issue(warnings, 'JOURNAL_RECORD_INVALID', message, ref.path, raw.line);
          continue;
        }

        try {
          record = decodeRecord(record);
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error);
          const message = `Cannot decode record value at ${ref.path}:${raw.line}: ${detail}`;
          if (options.strict) {
            throw new JournalReadError('JOURNAL_VALUE_INVALID', message, ref.path, raw.line);
          }
          issue(warnings, 'JOURNAL_VALUE_INVALID', message, ref.path, raw.line);
          continue;
        }

        if (lastSeq !== undefined && record.seq <= lastSeq) {
          const message =
            `Sequence regression at ${ref.path}:${raw.line}: seq ${record.seq} is not greater ` +
            `than previous seq ${lastSeq}`;
          if (options.strict) {
            throw new JournalReadError('JOURNAL_SEQ_REGRESSION', message, ref.path, raw.line);
          }
          issue(warnings, 'JOURNAL_SEQ_REGRESSION', message, ref.path, raw.line);
          continue;
        }

        if (lastT !== undefined) {
          if (record.t < lastT - 1) {
            const message =
              `Time regression at ${ref.path}:${raw.line}: t ${record.t} is more than 1ms ` +
              `before previous t ${lastT}`;
            if (options.strict) {
              throw new JournalReadError('JOURNAL_TIME_REGRESSION', message, ref.path, raw.line);
            }
            issue(warnings, 'JOURNAL_TIME_REGRESSION', message, ref.path, raw.line);
            continue;
          }
          if (record.t < lastT) {
            issue(
              warnings,
              'JOURNAL_TIME_JITTER',
              `Tolerated sub-millisecond time jitter at ${ref.path}:${raw.line}: t ${record.t} after ${lastT}`,
              ref.path,
              raw.line,
            );
          }
        }

        lastSeq = record.seq;
        lastT = record.t;
        yield record;
      }
    } catch (error) {
      const failure = readFailure(error, ref.path, 1, ref.path.toLowerCase().endsWith('.gz'));
      if (resultHeader === undefined || options.strict) throw failure;
      issue(warnings, failure.code, failure.message, failure.file, failure.line);
    }

    if (!fileHeader && !skipFile) {
      const message = `Missing journal header in ${ref.path}: the first non-empty line must be a header`;
      if (resultHeader === undefined || options.strict) {
        throw new JournalReadError('JOURNAL_HEADER_MISSING', message, ref.path, 1);
      }
      issue(warnings, 'JOURNAL_HEADER_MISSING', message, ref.path, 1);
    }
  }

  if (!resultHeader) {
    throw new JournalReadError(
      'JOURNAL_HEADER_MISSING',
      `No journal header found in ${inputPath}`,
      inputPath,
    );
  }
  return resultHeader;
}

/** Read a journal (file, gzip file or rotated directory) into memory. */
export async function readJournal(
  path: string,
  opts?: ReadJournalOptions,
): Promise<ReadJournalResult> {
  const options = normalizeOptions(opts);
  const warnings: JournalWarning[] = [];
  const records: JournalRecord[] = [];
  const iterator = iterateChain(path, options, warnings);

  let header: JournalHeader | undefined;
  for (;;) {
    const next = await iterator.next();
    if (next.done) {
      header = next.value;
      break;
    }
    records.push(next.value);
  }

  if (!header) {
    throw new JournalReadError(
      'JOURNAL_HEADER_MISSING',
      `No journal header found in ${path}`,
      path,
    );
  }
  return { header, records, warnings };
}

/** Stream records one at a time; the generator's return value is the header. */
export async function* iterateJournal(
  path: string,
  opts?: ReadJournalOptions,
): AsyncGenerator<JournalRecord, JournalHeader | undefined> {
  return yield* iterateChain(path, normalizeOptions(opts), []);
}
