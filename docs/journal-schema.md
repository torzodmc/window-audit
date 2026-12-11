# Journal schema (`window-audit.journal/1`)

A journal is UTF-8 JSONL: one JSON value per line, `\n` terminated, optional
gzip. The first line is a header; every later line is a record. Files are
append-only and never rewritten after close.

## Header

```jsonc
{
  "type": "header",
  "schema": "window-audit.journal/1",
  "journalId": "uuid-v4",
  "createdAt": "2026-12-10T12:00:00.000Z",
  "minecraftVersion": "1.21.4",
  "requestedVersion": "1.21.4",
  "protocolVersion": 769,
  "generator": { "name": "@window-audit/proxy", "version": "0.1.0" },
  "direction": "both",
  "recording": "containers",
  "connection": { "remote": "127.0.0.1:25565", "local": "127.0.0.1:25566", "username": "AuditBot" },
  "redaction": { "level": "default", "fields": [] },
  "time": { "unit": "ms", "origin": "session-start", "epochMs": null },
  "rotation": { "enabled": true, "sequence": 1, "maxBytes": 67108864, "maxDurationMs": null },
  "previousJournalId": null,
  "notes": null
}
```

`minecraftVersion` is the version resolved by `minecraft-data` (for example a
requested `1.20.4` resolves to its own data). `t` is milliseconds since
`time.origin`; `seq` is a strictly increasing positive integer across a rotation
chain.

## Records

```jsonc
{ "type": "packet", "seq": 2, "t": 152.4, "dir": "clientbound",
  "name": "open_window", "data": { "windowId": 2, "inventoryType": 5, "windowTitle": {} } }

{ "type": "marker", "seq": 7, "t": 200, "label": "rule:drop-content",
  "data": { "dir": "clientbound", "name": "window_items" } }

{ "type": "session", "seq": 1, "t": 0, "action": "open", "data": { "username": "AuditBot" } }
```

- `data` for packets is exactly the parsed packet object from
  `minecraft-protocol`, passed through the lossless JSON codec below.
- `marker` annotates analysis events (rule applications, injections, journal
  overflow). Markers are surfaced by replay but not fed to the analyzer.
- `session` actions: `open`, `ready`, `close`, `error`.
- `recording: "containers"` limits packets to window-related names:
  `open_window`, `close_window`, `window_items`, `set_slot`,
  `craft_progress_bar`, `window_click`, `set_creative_slot`, plus markers and
  sessions. `"all"` records every PLAY packet and is testing-only (large, may
  contain player data).

## JSON codec

| In memory | JSON |
| --- | --- |
| `Buffer` / `Uint8Array` | `{ "$b64": "<base64>" }` |
| `bigint` | `{ "$n": "<decimal>" }` |
| `undefined` | omitted in objects, `null` in arrays |
| nested values | recursive |

Objects whose only special key is exactly `$b64` or `$n` are decoded back;
other `$`-prefixed keys are preserved verbatim. `stableStringify` sorts keys
recursively and is used for hashes and expected fixtures.

## Rotation

Directory mode writes `journal-0001.jsonl[.gz]`, `journal-0002…`, and a
`manifest.json` (temp file + rename):

```json
{
  "schema": "window-audit.manifest/1",
  "createdAt": "2026-12-10T12:00:00.000Z",
  "files": ["journal-0001.jsonl", "journal-0002.jsonl"],
  "journalIds": ["…", "…"]
}
```

Rotation happens before a record would exceed `maxBytes` (default 64 MiB in
directory mode) or `maxDurationMs`. A new file gets a new header with
`rotation.sequence + 1`, a new `journalId`, and `previousJournalId` pointing at
the previous file. A line is never split.

## Validation

Strict (default): one valid header, schema major 1, strictly increasing `seq`,
non-decreasing `t` (1 ms tolerance), contiguous rotation order, readable gzip.
Lenient: bad lines become warnings and are skipped; a header is still required.

## Redaction

- `none` — no changes.
- `default` — hash host parts of `connection.remote`/`local` to
  `host-<sha256[0:8]>`, keep ports and usernames.
- `strict` — hash hosts and usernames (`player-<sha256[0:8]>`), replace marker
  data with `{"$redacted":true}`, truncate strings over 1024 characters.

This tool does not log credentials or tokens. Committed fixtures are recorded
with `default` or `strict`.
