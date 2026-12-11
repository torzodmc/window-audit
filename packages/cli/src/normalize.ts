import { JournalWriter, type RedactionLevel, readJournal } from '@window-audit/journal';
import type { CliIo } from './inspect.js';
import { resolveJournalInput } from './paths.js';

export interface NormalizeOptions {
  input: string;
  out: string;
  redact?: Extract<RedactionLevel, 'default' | 'strict'>;
}

export async function normalizeCommand(options: NormalizeOptions, io: CliIo): Promise<number> {
  const lower = options.out.toLowerCase();
  if (!lower.endsWith('.jsonl') && !lower.endsWith('.jsonl.gz')) {
    io.err(`error: --out must end in .jsonl or .jsonl.gz (got ${options.out})`);
    return 2;
  }

  const { header, records } = await readJournal(await resolveJournalInput(options.input), {
    strict: true,
  });
  const level = options.redact ?? 'default';
  const writer = new JournalWriter({
    path: options.out,
    gzip: lower.endsWith('.gz'),
    redaction: level,
    header,
  });

  try {
    for (const record of records) {
      switch (record.type) {
        case 'packet':
          writer.writePacket(record.dir, record.name, record.data, {
            seq: record.seq,
            t: record.t,
            recordMeta: record.meta,
          });
          break;
        case 'marker':
          writer.writeMarker(record.label, record.data, { seq: record.seq, t: record.t });
          break;
        case 'session':
          writer.writeSession(record.action, record.data, { seq: record.seq, t: record.t });
          break;
        default:
          break;
      }
    }
    await writer.flush();
  } finally {
    await writer.close();
  }

  io.out(`wrote ${records.length} records to ${options.out} (redaction=${level})`);
  return 0;
}
