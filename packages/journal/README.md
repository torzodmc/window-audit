# `@window-audit/journal`

JSONL journal format for Window Audit: header line, then packet/marker/session
records. Node built-ins only, no runtime dependencies.

```ts
import { JournalWriter, createJournalHeader, readJournal } from '@window-audit/journal';

const writer = new JournalWriter({
  path: 'journals/demo.jsonl',
  header: {
    minecraftVersion: '1.21.4',
    protocolVersion: 769,
    connection: { remote: '127.0.0.1:25565', local: null, username: 'Bot' },
  },
  redaction: 'default',
});
writer.writePacket('clientbound', 'open_window', { windowId: 2 }, { seq: 1, t: 0 });
await writer.close();

const { header, records } = await readJournal('journals/demo.jsonl');
```

## Layout

- First line: `{ "type": "header", "schema": "window-audit.journal/1", ... }`.
- Records: `packet` (`seq`, `t`, `dir`, `name`, `data`), `marker`, `session`.
- UTF-8, LF terminated, append-only. `.jsonl.gz` is gzip; a directory enables
  rotation (`journal-0001.jsonl[.gz]`, `manifest.json`).
- `seq` strictly increases; `t` is non-decreasing milliseconds.
- `data` goes through a lossless codec: `Buffer`/`Uint8Array` ↔ `{$b64}`,
  `bigint` ↔ `{$n}`, `undefined` omitted in objects and `null` in arrays.
  Objects that look like wrappers are escaped with `{$obj}`.

## API

- `createJournalHeader(input)` — fill defaults and validate.
- `JournalWriter` — `writePacket`, `writeMarker`, `writeSession`, `flush`,
  `close`, `seq`. Directory paths rotate before exceeding `maxBytes` /
  `maxDurationMs`; single files never rotate.
- `readJournal(path)` — file, gzip file or directory; strict by default.
- `iterateJournal(path)` — streaming generator; returns the header.
- `validateJournal(path)` — never throws for bad content; returns a report.
- `redactHeader(header, level)` — `default` hashes hosts, `strict` also hashes
  usernames, redacts marker data and truncates long strings.
- `encodeValue` / `decodeValue` / `stableStringify`.

Full schema: [docs/journal-schema.md](../../docs/journal-schema.md).
