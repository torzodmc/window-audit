import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { JournalHeader } from '../src/index.js';
import {
  createJournalHeader,
  decodeValue,
  encodeValue,
  iterateJournal,
  JOURNAL_SCHEMA,
  JournalReadError,
  JournalWriteError,
  JournalWriter,
  readJournal,
  redactHeader,
  stableStringify,
  validateJournal,
} from '../src/index.js';
import { parseJournalHeader } from '../src/schema.js';

const dirs: string[] = [];

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'wa-journal-'));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function headerInput(
  overrides: Record<string, unknown> = {},
): Parameters<typeof createJournalHeader>[0] {
  return {
    minecraftVersion: '1.21.4',
    requestedVersion: '1.21.4',
    protocolVersion: 769,
    generator: { name: '@window-audit/test', version: '0.1.0' },
    direction: 'both',
    recording: 'containers',
    connection: { remote: null, local: null, username: 'FixtureBot' },
    notes: null,
    ...overrides,
  } as Parameters<typeof createJournalHeader>[0];
}

function writerHeader(overrides: Record<string, unknown> = {}) {
  return {
    ...headerInput(overrides),
    journalId: 'journal-1',
    createdAt: '2026-01-01T00:00:00.000Z',
  } as ConstructorParameters<typeof JournalWriter>[0]['header'];
}

function packet(seq: number, t: number, data: unknown = { windowId: 2 }) {
  return {
    type: 'packet' as const,
    seq,
    t,
    dir: 'clientbound' as const,
    name: 'open_window',
    data,
  };
}

describe('JSON codec', () => {
  it('round-trips buffers, bigints, undefined and nested values', () => {
    const input = {
      buffer: Buffer.from('hello'),
      bytes: new Uint8Array([1, 2, 3]),
      big: 9007199254740993n,
      nested: { list: [1, undefined, { deep: true }], missing: undefined },
      text: 'hi',
    };
    const encoded = encodeValue(input) as Record<string, unknown>;
    expect(encoded).not.toHaveProperty('nested.missing');
    expect((encoded.nested as { list: unknown[] }).list[1]).toBeNull();
    expect(encoded.buffer).toEqual({ $b64: Buffer.from('hello').toString('base64') });
    expect(encoded.big).toEqual({ $n: '9007199254740993' });

    const decoded = decodeValue(encoded) as typeof input;
    expect(decoded.buffer).toEqual(Buffer.from('hello'));
    expect(decoded.bytes).toEqual(Buffer.from([1, 2, 3]));
    expect(decoded.big).toBe(9007199254740993n);
    expect(decoded.nested.list).toEqual([1, null, { deep: true }]);
  });

  it('escapes objects that collide with codec wrappers', () => {
    const collision = { $b64: 'not base64 data' };
    const encoded = encodeValue(collision);
    expect(encoded).toEqual({ $obj: { $b64: 'not base64 data' } });
    expect(decodeValue(encoded)).toEqual(collision);
  });

  it('stableStringify sorts keys recursively', () => {
    expect(stableStringify({ b: 1, a: { d: 2, c: [3, { z: 1, y: 2 }] } })).toBe(
      '{"a":{"c":[3,{"y":2,"z":1}],"d":2},"b":1}',
    );
    expect(stableStringify(undefined)).toBe('null');
    expect(stableStringify({ big: 1n })).toBe('{"big":{"$n":"1"}}');
  });
});

describe('header', () => {
  it('fills documented defaults', () => {
    const header = createJournalHeader({
      minecraftVersion: '1.20.4',
      protocolVersion: 765,
    });
    expect(header.type).toBe('header');
    expect(header.schema).toBe(JOURNAL_SCHEMA);
    expect(header.journalId).toMatch(/[0-9a-f-]{36}/);
    expect(Number.isNaN(Date.parse(header.createdAt))).toBe(false);
    expect(header.requestedVersion).toBe('1.20.4');
    expect(header.generator.name).toBe('@window-audit/journal');
    expect(header.direction).toBe('both');
    expect(header.recording).toBe('containers');
    expect(header.connection).toEqual({ remote: null, local: null, username: null });
    expect(header.redaction).toEqual({ level: 'none', fields: [] });
    expect(header.time).toEqual({ unit: 'ms', origin: 'session-start', epochMs: null });
    expect(header.rotation).toEqual({
      enabled: false,
      sequence: 1,
      maxBytes: null,
      maxDurationMs: null,
    });
    expect(header.previousJournalId).toBeNull();
    expect(header.notes).toBeNull();
  });

  it('rejects invalid headers', () => {
    expect(() => createJournalHeader({ minecraftVersion: '', protocolVersion: 769 })).toThrow(
      /minecraftVersion/,
    );
    expect(() =>
      createJournalHeader({
        minecraftVersion: '1.21.1',
        protocolVersion: 767,
        direction: 'sideways' as never,
      }),
    ).toThrow(/direction/);
    expect(() =>
      createJournalHeader({
        minecraftVersion: '1.21.1',
        protocolVersion: 767,
        schema: 'window-audit.journal/2' as never,
      }),
    ).toThrow(/major version 1/);
    expect(() =>
      parseJournalHeader({
        type: 'header',
        schema: 'window-audit.journal/1',
      }),
    ).toThrow(/journalId/);
  });
});

describe('writer and reader', () => {
  it('round-trips a plain journal with packets, markers and sessions', async () => {
    const dir = await tempDir();
    const path = join(dir, 'nested', 'demo.jsonl');
    const writer = new JournalWriter({ path, header: writerHeader() });
    writer.writeSession('open', { username: 'FixtureBot' }, { seq: 1, t: 0 });
    writer.writePacket(
      'clientbound',
      'open_window',
      { windowId: 2, payload: Buffer.from('abc'), big: 12n },
      { seq: 2, t: 10 },
    );
    writer.writeMarker('test-marker', { note: 'hello' }, { seq: 3, t: 11 });
    await writer.close();

    const result = await readJournal(path);
    expect(result.header.minecraftVersion).toBe('1.21.4');
    expect(result.header.journalId).toBe('journal-1');
    expect(result.records).toHaveLength(3);
    expect(result.records[1]).toMatchObject({ type: 'packet', seq: 2, t: 10, name: 'open_window' });
    const data = result.records[1] as { data: { payload: Buffer; big: bigint } };
    expect(data.data.payload).toEqual(Buffer.from('abc'));
    expect(data.data.big).toBe(12n);
    expect(result.records[2]).toMatchObject({ type: 'marker', label: 'test-marker' });
    expect(result.warnings).toEqual([]);
  });

  it('round-trips gzip and infers compression from the extension', async () => {
    const dir = await tempDir();
    const path = join(dir, 'demo.jsonl.gz');
    const writer = new JournalWriter({ path, header: writerHeader() });
    writer.writePacket('serverbound', 'window_click', { slot: 3 }, { seq: 1, t: 0 });
    await writer.close();

    const raw = await readFile(path);
    expect(raw.subarray(0, 2)).toEqual(Buffer.from([0x1f, 0x8b]));
    const result = await readJournal(path);
    expect(result.records).toHaveLength(1);
    expect(result.records[0]).toMatchObject({ name: 'window_click', dir: 'serverbound' });
  });

  it('rejects seq/time regressions and writes after close', async () => {
    const dir = await tempDir();
    const writer = new JournalWriter({ path: join(dir, 'demo.jsonl'), header: writerHeader() });
    writer.writePacket('clientbound', 'close_window', {}, { seq: 2, t: 10 });
    expect(() => writer.writePacket('clientbound', 'close_window', {}, { seq: 2, t: 11 })).toThrow(
      JournalWriteError,
    );
    expect(() => writer.writePacket('clientbound', 'close_window', {}, { seq: 3, t: 9 })).toThrow(
      /non-decreasing/,
    );
    await writer.close();
    await writer.close();
    expect(() => writer.writeMarker('late')).toThrow(/already closed/);
  });

  it('streams records and returns the header', async () => {
    const dir = await tempDir();
    const path = join(dir, 'demo.jsonl');
    const writer = new JournalWriter({ path, header: writerHeader() });
    writer.writePacket('clientbound', 'set_slot', { slot: 1 }, { seq: 1, t: 0 });
    writer.writePacket('clientbound', 'set_slot', { slot: 2 }, { seq: 2, t: 1 });
    await writer.close();

    const iterator = iterateJournal(path);
    const seen: number[] = [];
    for (;;) {
      const next = await iterator.next();
      if (next.done) {
        expect(next.value?.minecraftVersion).toBe('1.21.4');
        break;
      }
      seen.push(next.value.seq);
    }
    expect(seen).toEqual([1, 2]);
  });
});

describe('validation and malformed input', () => {
  async function rawJournal(lines: string[]): Promise<string> {
    const dir = await tempDir();
    const path = join(dir, 'raw.jsonl');
    await writeFile(path, `${lines.join('\n')}\n`, 'utf8');
    return path;
  }

  it('strict errors on malformed lines; lenient skips them', async () => {
    const header = createJournalHeader(headerInput());
    const path = await rawJournal([
      JSON.stringify(header),
      JSON.stringify(packet(1, 0)),
      'this is not json',
      JSON.stringify(packet(2, 1)),
    ]);

    await expect(readJournal(path)).rejects.toMatchObject({ code: 'JOURNAL_LINE_INVALID' });
    const lenient = await readJournal(path, { strict: false });
    expect(lenient.records.map((record) => record.seq)).toEqual([1, 2]);
    expect(lenient.warnings.some((warning) => warning.code === 'JOURNAL_LINE_INVALID')).toBe(true);
  });

  it('detects truncated final lines', async () => {
    const dir = await tempDir();
    const path = join(dir, 'raw.jsonl');
    const header = createJournalHeader(headerInput());
    await writeFile(path, `${JSON.stringify(header)}\n${JSON.stringify(packet(1, 0))}`, 'utf8');

    await expect(readJournal(path)).rejects.toMatchObject({ code: 'JOURNAL_TRUNCATED' });
    const lenient = await readJournal(path, { strict: false });
    expect(lenient.records).toHaveLength(1);
  });

  it('detects seq and time regressions across lines', async () => {
    const header = createJournalHeader(headerInput());
    const seqPath = await rawJournal([
      JSON.stringify(header),
      JSON.stringify(packet(2, 0)),
      JSON.stringify(packet(2, 1)),
    ]);
    await expect(readJournal(seqPath)).rejects.toMatchObject({ code: 'JOURNAL_SEQ_REGRESSION' });

    const timePath = await rawJournal([
      JSON.stringify(header),
      JSON.stringify(packet(1, 100)),
      JSON.stringify(packet(2, 50)),
    ]);
    await expect(readJournal(timePath)).rejects.toMatchObject({ code: 'JOURNAL_TIME_REGRESSION' });

    // Sub-millisecond jitter is tolerated with a warning.
    const jitterPath = await rawJournal([
      JSON.stringify(header),
      JSON.stringify(packet(1, 100.6)),
      JSON.stringify(packet(2, 100.1)),
    ]);
    const jitter = await readJournal(jitterPath);
    expect(jitter.records).toHaveLength(2);
    expect(jitter.warnings.some((warning) => warning.code === 'JOURNAL_TIME_JITTER')).toBe(true);
  });

  it('reports errors without throwing for validateJournal', async () => {
    const header = createJournalHeader(headerInput());
    const good = await rawJournal([JSON.stringify(header), JSON.stringify(packet(1, 0))]);
    const goodReport = await validateJournal(good);
    expect(goodReport).toMatchObject({ ok: true, records: 1 });
    expect(goodReport.header?.minecraftVersion).toBe('1.21.4');

    const bad = await rawJournal([JSON.stringify(header), '{oops']);
    const badReport = await validateJournal(bad);
    expect(badReport.ok).toBe(false);
    expect(badReport.errors[0]?.code).toBe('JOURNAL_LINE_INVALID');

    await expect(validateJournal(join(await tempDir(), 'missing.jsonl'))).rejects.toBeInstanceOf(
      JournalReadError,
    );
  });
});

describe('rotation', () => {
  it('rotates by bytes, links headers and writes a manifest', async () => {
    const dir = await tempDir();
    const journalDir = join(dir, 'journals');
    const writer = new JournalWriter({
      path: journalDir,
      header: writerHeader(),
      rotation: { maxBytes: 900 },
    });
    for (let index = 1; index <= 8; index += 1) {
      writer.writePacket(
        'clientbound',
        'window_items',
        { windowId: 2, stateId: index, padding: 'x'.repeat(120) },
        { seq: index, t: index * 10 },
      );
    }
    await writer.close();

    const manifest = JSON.parse(await readFile(join(journalDir, 'manifest.json'), 'utf8')) as {
      schema: string;
      files: string[];
      journalIds: string[];
    };
    expect(manifest.schema).toBe('window-audit.manifest/1');
    expect(manifest.files.length).toBeGreaterThan(1);
    expect(manifest.files).toEqual([...manifest.files].sort());
    expect(manifest.journalIds).toHaveLength(manifest.files.length);

    let previous: JournalHeader | null = null;
    for (const [index, file] of manifest.files.entries()) {
      const result = await readJournal(join(journalDir, file));
      expect(result.header.rotation.sequence).toBe(index + 1);
      expect(result.header.journalId).toBe(manifest.journalIds[index]);
      expect(result.header.previousJournalId).toBe(previous?.journalId ?? null);
      previous = result.header;
    }

    const all = await readJournal(journalDir);
    expect(all.records.map((record) => record.seq)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    expect(all.header.rotation.sequence).toBe(1);
  });
});

describe('redaction', () => {
  it('hashes hosts at default level and usernames at strict level', () => {
    const header = createJournalHeader(
      headerInput({
        connection: {
          remote: 'play.example.com:25565',
          local: '[::1]:50000',
          username: 'Steve',
        },
        notes: 'x'.repeat(2000),
      }),
    );

    const defaulted = redactHeader(header, 'default');
    expect(defaulted.connection.remote).toMatch(/^host-[0-9a-f]{8}:25565$/);
    expect(defaulted.connection.local).toMatch(/^\[host-[0-9a-f]{8}\]:50000$/);
    expect(defaulted.connection.username).toBe('Steve');
    expect(defaulted.notes).toHaveLength(2000);

    const strict = redactHeader(header, 'strict');
    expect(strict.connection.username).toMatch(/^player-[0-9a-f]{8}$/);
    expect(strict.notes).toHaveLength(1024);
    expect(strict.redaction.level).toBe('strict');

    // The input is untouched.
    expect(header.connection.username).toBe('Steve');
  });

  it('redacts records on write at strict level', async () => {
    const dir = await tempDir();
    const path = join(dir, 'strict.jsonl');
    const writer = new JournalWriter({
      path,
      header: writerHeader({
        connection: { remote: '10.0.0.1:25565', local: null, username: 'Steve' },
      }),
      redaction: 'strict',
    });
    writer.writeMarker('secret', { username: 'Steve', token: 'abc' }, { seq: 1, t: 0 });
    writer.writePacket(
      'serverbound',
      'window_click',
      { username: 'Steve', note: 'y'.repeat(5000) },
      { seq: 2, t: 1 },
    );
    await writer.close();

    const result = await readJournal(path);
    expect(result.header.redaction.level).toBe('strict');
    expect(result.header.connection.remote).toMatch(/^host-[0-9a-f]{8}:25565$/);
    expect(result.header.connection.username).toMatch(/^player-[0-9a-f]{8}$/);
    expect(result.records[0]).toMatchObject({ data: { $redacted: true } });
    const packetRecord = result.records[1] as {
      data: { username: string; note: string };
    };
    expect(packetRecord.data.username).toMatch(/^player-[0-9a-f]{8}$/);
    expect(packetRecord.data.note).toHaveLength(1024);
  });
});
