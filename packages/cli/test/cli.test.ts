import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { readJournal } from '@window-audit/journal';
import { journalFor } from '@window-audit/testkit';
import { afterEach, describe, expect, it } from 'vitest';
import { runCli } from '../src/cli.js';
import { buildProxyConfig, parseEndpoint } from '../src/proxy.js';
import { extractReplayActions } from '../src/replay.js';

const dirs: string[] = [];

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'wa-cli-'));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

interface Captured {
  out: (text: string) => void;
  err: (text: string) => void;
  outLines: string[];
  errLines: string[];
  text(): string;
  error(): string;
}

function capture(): Captured {
  const outLines: string[] = [];
  const errLines: string[] = [];
  return {
    out: (text) => {
      outLines.push(text);
    },
    err: (text) => {
      errLines.push(text);
    },
    outLines,
    errLines,
    text: () => outLines.join('\n'),
    error: () => errLines.join('\n'),
  };
}

async function writeFixture(dir: string): Promise<string> {
  const path = join(dir, 'journal.jsonl');
  const builder = journalFor('1.21.4')
    .openWindow({ windowId: 2, type: 2, title: 'Chest' })
    .content({
      windowId: 2,
      stateId: 0,
      slots: { 13: { id: 1, count: 64 } },
    })
    .click({
      windowId: 2,
      slot: 13,
      changedSlots: [{ location: 13, item: null }],
      cursorItem: { id: 1, count: 64 },
    })
    .content({
      windowId: 2,
      stateId: 1,
      slots: { 13: null },
      cursor: { id: 1, count: 64 },
    })
    .marker('checkpoint', { note: 'two' })
    .end();
  await builder.write(path);
  return path;
}

describe('window-audit inspect', () => {
  it('prints a human timeline with a summary', async () => {
    const dir = await tempDir();
    const path = await writeFixture(dir);
    const io = capture();
    const code = await runCli(['inspect', path, '--no-color'], io);
    expect(code).toBe(0);
    expect(io.text()).toContain('# version  1.21.4 (769)');
    expect(io.text()).toContain('[00:00.000] OPEN');
    expect(io.text()).toContain('SLOT');
    expect(io.text()).toContain('SETTLED');
    expect(io.text()).toContain('# summary');
  });

  it('prints JSON with the documented schema and filters windows', async () => {
    const dir = await tempDir();
    const path = await writeFixture(dir);
    const io = capture();
    const code = await runCli(['inspect', path, '--json', '--no-color'], io);
    expect(code).toBe(0);
    const summary = JSON.parse(io.outLines.at(-1)!);
    expect(summary.schema).toBe('window-audit.inspect/1');
    expect(summary.header.minecraftVersion).toBe('1.21.4');
    expect(summary.windows).toHaveLength(1);
    expect(summary.windows[0]).toMatchObject({ id: 2, title: 'Chest' });
    expect(summary.stats.byOutcome.accepted).toBe(1);
    expect(summary.warnings).toEqual([]);

    const filtered = capture();
    expect(await runCli(['inspect', path, '--json', '--window', '99'], filtered)).toBe(0);
    const filteredSummary = JSON.parse(filtered.outLines.at(-1)!);
    expect(filteredSummary.windows).toEqual([]);
    expect(filteredSummary.resyncs).toEqual([]);
  });

  it('supports JSONL events, packet lines and multiple journals', async () => {
    const dir = await tempDir();
    const first = await writeFixture(dir);
    const secondBuilder = journalFor('1.20.4')
      .openWindow({ windowId: 3, type: 2, title: 'Barrel' })
      .content({ windowId: 3, stateId: 0, slots: {} })
      .end();
    const second = join(dir, 'second.jsonl');
    await secondBuilder.write(second);

    const jsonl = capture();
    expect(await runCli(['inspect', first, '--jsonl', '--show-packets', '--no-color'], jsonl)).toBe(
      0,
    );
    const lines = jsonl.outLines.map((line) => JSON.parse(line));
    expect(lines[0].schema).toBe('window-audit.inspect-event/1');
    expect(lines.some((line) => String(line.event).includes('PKT'))).toBe(true);
    expect(lines.at(-1).schema).toBe('window-audit.inspect-summary/1');

    const multiple = capture();
    expect(await runCli(['inspect', first, second, '--json', '--no-color'], multiple)).toBe(0);
    const summary = JSON.parse(multiple.outLines.at(-1)!);
    expect(summary.journals).toHaveLength(2);
    expect(
      summary.journals.map(
        (entry: { header: { minecraftVersion: string } }) => entry.header.minecraftVersion,
      ),
    ).toEqual(['1.21.4', '1.20.4']);
  });

  it('returns a runtime error for a missing journal', async () => {
    const dir = await tempDir();
    const io = capture();
    expect(await runCli(['inspect', join(dir, 'missing.jsonl'), '--no-color'], io)).toBe(1);
    expect(io.error()).toContain('error:');
  });
});

describe('window-audit validate and normalize', () => {
  it('validates good journals and exits 3 for bad ones', async () => {
    const dir = await tempDir();
    const path = await writeFixture(dir);
    const good = capture();
    expect(await runCli(['validate', path], good)).toBe(0);
    expect(good.text()).toContain('ok');

    const badPath = join(dir, 'bad.jsonl');
    await writeFile(badPath, '{"schema":"window-audit.journal/1"}\nnot-json\n', 'utf8');
    const bad = capture();
    expect(await runCli(['validate', badPath], bad)).toBe(3);
    expect(bad.text()).toContain('failed');

    const missing = capture();
    expect(await runCli(['validate', join(dir, 'nope')], missing)).toBe(3);
    expect(missing.text()).toContain('JOURNAL_READ_ERROR');

    const json = capture();
    expect(await runCli(['validate', path, '--json'], json)).toBe(0);
    const report = JSON.parse(json.outLines.at(-1)!);
    expect(report.schema).toBe('window-audit.validate/1');
    expect(report.journals[0].ok).toBe(true);
  });

  it('normalizes with strict redaction and preserves records', async () => {
    const dir = await tempDir();
    const input = await writeFixture(dir);
    const output = join(dir, 'normalized.jsonl');
    const io = capture();
    expect(await runCli(['normalize', input, '--out', output, '--redact', 'strict'], io)).toBe(0);
    expect(io.text()).toContain('redaction=strict');
    const journal = await readJournal(output);
    expect(journal.header.redaction.level).toBe('strict');
    expect(journal.header.connection.username).toMatch(/^player-/);
    expect(journal.records.filter((record) => record.type === 'packet')).toHaveLength(4);
    expect(journal.records.some((record) => record.type === 'marker')).toBe(true);
  });

  it('rejects a non-jsonl output path', async () => {
    const dir = await tempDir();
    const input = await writeFixture(dir);
    const io = capture();
    expect(await runCli(['normalize', input, '--out', join(dir, 'out')], io)).toBe(2);
    expect(io.error()).toContain('.jsonl');
  });
});

describe('window-audit replay extras', () => {
  it('extracts clicks with the pre-click window shape', async () => {
    const dir = await tempDir();
    const path = await writeFixture(dir);
    const { header, records } = await readJournal(path);
    const actions = extractReplayActions(records, header.minecraftVersion);
    expect(actions).toHaveLength(1);
    expect(actions[0]).toMatchObject({
      click: { windowId: 2, slot: 13, button: 0, mode: 0 },
      expected: { type: 2, slotCount: 63, title: 'Chest' },
    });
  });

  it('supports dry-run without connecting', async () => {
    const dir = await tempDir();
    const path = await writeFixture(dir);
    const io = capture();
    const code = await runCli(
      [
        'replay',
        path,
        '--host',
        '127.0.0.1',
        '--port',
        '25565',
        '--username',
        'ReplayBot',
        '--speed',
        '0',
        '--dry-run',
      ],
      io,
    );
    expect(code).toBe(0);
    expect(io.text()).toContain('# dry-run  1 clicks');
    expect(io.text()).toContain('slot=13');
  });
});

describe('window-audit proxy config', () => {
  it('parses endpoints', () => {
    expect(parseEndpoint('127.0.0.1:25566')).toEqual({ host: '127.0.0.1', port: 25566 });
    expect(parseEndpoint('25566')).toEqual({ host: '127.0.0.1', port: 25566 });
    expect(parseEndpoint('[::1]:25566')).toEqual({ host: '::1', port: 25566 });
    expect(parseEndpoint('example.com', '127.0.0.1', 25565)).toEqual({
      host: 'example.com',
      port: 25565,
    });
    expect(() => parseEndpoint('127.0.0.1:0')).toThrow(/port/);
    expect(() => parseEndpoint('missing-port')).toThrow(/port/);
  });

  it('builds flag-only configs and applies overrides', async () => {
    const config = await buildProxyConfig({
      version: '1.20.4',
      listen: '0.0.0.0:30000',
      target: 'localhost:25570',
      journal: 'journals',
      recording: 'all',
      redact: 'strict',
      allowRemote: true,
    });
    expect(config.version).toBe('1.20.4');
    expect(config.listen).toEqual({ host: '0.0.0.0', port: 30000 });
    expect(config.upstream).toMatchObject({ host: 'localhost', port: 25570 });
    expect(config.recording).toMatchObject({
      enabled: true,
      mode: 'all',
      path: resolve('journals'),
      redaction: 'strict',
    });

    await expect(buildProxyConfig({})).rejects.toThrow(/--config|--version/);
    await expect(buildProxyConfig({ version: '1.19.4' })).rejects.toThrow(/1.20\+/);
  });

  it('loads a config file and resolves paths from the file directory', async () => {
    const dir = await tempDir();
    const file = join(dir, 'window-audit.config.json');
    await writeFile(
      file,
      JSON.stringify({
        version: '1.21.1',
        listen: { host: '127.0.0.1', port: 25566 },
        recording: { path: 'journals' },
      }),
      'utf8',
    );
    const config = await buildProxyConfig({ config: file, journal: 'override' });
    expect(config.version).toBe('1.21.1');
    expect(config.recording.path).toBe(resolve('override'));
    const content = await readFile(file, 'utf8');
    expect(content).toContain('journals');
  });
});

describe('window-audit usage errors', () => {
  it('returns 2 for unknown commands and options', async () => {
    const io = capture();
    expect(await runCli(['nope'], io)).toBe(2);
    const bad = capture();
    expect(await runCli(['inspect', 'x', '--prediction', 'nope'], bad)).toBe(2);
  });
});
