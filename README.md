# Window Audit

[![ci](https://github.com/torzodmc/window-audit/actions/workflows/ci.yml/badge.svg)](https://github.com/torzodmc/window-audit/actions/workflows/ci.yml)
[![license: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

Semantic Minecraft container-window analyzer, journal recorder and inspector for
**Minecraft Java 1.20+**. Window Audit turns raw protocol packets into a
queryable model of every open container: slots, cursor, state IDs, pending
clicks, resyncs and ghost items. It is deterministic, transport-free and works
identically live and from recorded `.jsonl` journals.

```ts
import { WindowAudit } from '@window-audit/core';

const audit = new WindowAudit({ version: '1.21.4' });

audit.on('windowOpen', (window) => {
  console.log(window.windowId, window.title, window.slotCount);
});

audit.on('clickSettled', (click) => {
  console.log(click.pendingId, click.outcome, click.evidence, click.latencyMs);
});

// Feed packets exactly as your client receives them.
audit.ingestRaw('open_window', packet, { dir: 'clientbound' });

const chest = audit.snapshot(2);
console.log(chest?.slots[13], chest?.cursor);
```

## What it is / is not

**Is:** a protocol-aware state machine for inventory windows. It observes
packets, models what a vanilla client would show, and explains what the server
did with each click.

**Is not:** a client, a proxy you aim at strangers, a dupe tool, or a source of
game-specific exploit logic. It never sends packets; the optional mutator and
proxy are testing tools. Only use them on servers you own or administer.

## Features

- Per-window model: ID, type, title, slot count, slot ranges, slots, cursor,
  state ID, properties.
- Pending-click queue with the client's own `changedSlots`/`cursorItem`
  prediction, deterministic deadlines and terminal outcomes.
- Outcomes: `accepted`, `ignored`, `timed-out`, `resynced`, `abandoned` with
  evidence and confidence. Modern Minecraft has no explicit click ack, so
  classification is inferential and always labelled.
- Resync detection: full content, forced sync, state-ID jumps and backwards
  state IDs, with before/after diffs.
- Ghost items: client/server divergence for a slot or the cursor, including the
  pending clicks that explain it and how it resolved.
- Seven typed events, six query methods, and `waitFor`/`waitForEvent`.
- Deterministic offline replay with a virtual clock.
- JSONL journal with gzip, rotation, redaction and a lossless JSON codec.
- CLI inspector, recording proxy, mutator actions and a JSON rule engine.

## Install

Node **>= 22** and pnpm 10:

```bash
git clone https://github.com/torzodmc/window-audit.git
cd window-audit
pnpm install
pnpm build
```

The repository root is an intentionally private pnpm workspace, not a single
installable package. Install the individual `@window-audit/*` packages from
release tarballs (or npm after publication), not the workspace root. Release and
CI jobs build and pack `protocol`, `journal`, `core`, `mutator`, `proxy`, and
`cli`; each package declares `publishConfig.access: public` and includes its MIT
license. For a local source checkout, use `pnpm cli` and workspace/file imports
after building. See [docs/RELEASE.md](docs/RELEASE.md) for the pack/install gate
and tagged-release contents.

## Quickstart

### Replay a bundled fixture

```bash
pnpm cli inspect fixtures/synthetic/1.21.4/accepted-single/journal.jsonl --no-color
```

### Live analyzer with mineflayer

```ts
import mineflayer from 'mineflayer';
import { WindowAudit } from '@window-audit/core';

const bot = mineflayer.createBot({ host: '127.0.0.1', username: 'AuditBot', version: '1.21.4' });
const audit = new WindowAudit({ version: '1.21.4' });

bot._client.on('packet', (data, meta) => {
  if (meta.state !== 'play') return;
  audit.ingestRaw(meta.name, data, { dir: meta.name === 'window_click' ? 'serverbound' : 'clientbound' });
});

audit.waitFor((a) => a.snapshot(2)?.initialized, { timeoutMs: 5000 })
  .then(() => console.log('chest content arrived'));
```

For a full bidirectional tap use the proxy below; a client only sees
clientbound packets unless you also tap its outgoing writes.

### Record a session

```bash
window-audit proxy --listen 127.0.0.1:25566 --target 127.0.0.1:25565 \
  --version 1.21.4 --journal journals/demo
```

## API

### `new WindowAudit(options)`

| Option | Default | Meaning |
| --- | --- | --- |
| `version` | required | Any resolvable 1.20+ version. Rejects older versions. |
| `pendingTimeoutMs` | `3000` | Deadline for unresolved clicks. |
| `prediction` | `packet` | `packet` uses the click's `changedSlots`; `off` keeps client == server. |
| `strict` | `false` | Throw on malformed/non-monotonic input. |
| `now` | `Date.now` | Injected clock (replay uses a virtual one). |
| `timers` | `real` | `manual` disables timers; replay calls `advanceTo`. |
| `historyLimit` | `1000` | Per-window resync/settled/ghost history cap. |
| `ignoreWindowTypes` | `[]` | Skip prediction/ghost tracking for these type ids. |

### Ingestion

- `ingestRaw(name, data, { dir, t?, seq? })`
- `ingest(record)` — normalized record plus `seq`/`t`
- `ingestClick(intent)` — register a mutator click before sending
- `end(reason?)` — close windows, abandon pending, stop accepting input

### Canonical suite/1 ingestion

`@window-audit/core` also accepts the cross-tool `suite.packet/1` record
directly. The adapter preserves `seq` and `t`, maps `c2s`/`s2c` to
serverbound/clientbound, and reuses the version's packet-name mapping:

```ts
import { ingestSuiteRecord, isSuitePacketRecord, WindowAudit } from '@window-audit/core';
import { resolveCapabilities } from '@window-audit/protocol';

const version = '1.21.4';
const cap = resolveCapabilities(version);
const audit = new WindowAudit({ version });

for await (const record of readSuiteJournal()) {
  if (!isSuitePacketRecord(record)) continue; // markers and footers
  ingestSuiteRecord(audit, cap, record);
}
```

`ingestSuiteRecord` returns `false` for packets the interpreter does not model
and for `effective`/`synthetic` records — those are interpreter outputs and
must not be applied twice. `toAuditRecord` exposes the one-record conversion
without ingesting.

### Events

| Event | When |
| --- | --- |
| `windowOpen` | `open_window`, or promotion of provisional content |
| `windowClose` | `close_window`, replacement, or connection end |
| `slotUpdate` | authoritative slot/cursor change (`slot: -1` is cursor) |
| `clickSent` | serverbound click after the client prediction is applied |
| `clickSettled` | terminal outcome (content, timeout, close) |
| `resync` | authoritative re-sync with causes and diff |
| `ghost` | divergence opened, updated, or resolved |

Listeners are isolated: a throwing listener is recorded as a diagnostic and
never interrupts ingestion.

### Queries

`snapshot(id)`, `windows()`, `pending(windowId?)`, `resyncs(windowId?)`,
`ghosts(windowId?, { includeResolved? })`, `stats()`, `diagnostics()`,
`capabilitiesView()`.

`waitFor(predicate, { timeoutMs, signal })` resolves the first non-null value;
`waitForEvent(event, filter?, opts?)` resolves the next matching event.

### Outcomes

| Situation | Outcome | Evidence | Confidence |
| --- | --- | --- | --- |
| Full content matches prediction | `accepted` | `full-content-match` | high |
| Full content restores pre-click value | `resynced` | `full-content-revert` | high |
| Slot update matches prediction | `accepted` | `state-advance-match` | medium |
| Slot update restores pre-click value | `resynced` | `state-advance-revert` | medium |
| No update, prediction was empty | `ignored` | `noop-timeout` | low |
| No update, prediction was non-empty | `timed-out` | `no-evidence` | low |
| Window closed while pending | `abandoned` | `window-close` | high |

`accepted` is never inferred from silence. A server refusing a click appears as
a revert (`resynced`) or as no update (`ignored`/`timed-out`) — there is no
rejection packet in 1.20+.

A **ghost** is a `(windowId, key)` pair whose client value differs from the
authoritative server value and is not explained by an active pending click.

## Journal

One header line, then packet/marker/session records, JSONL, optional gzip:

```json
{"type":"header","schema":"window-audit.journal/1","minecraftVersion":"1.21.4",...}
{"type":"packet","seq":2,"t":152.4,"dir":"clientbound","name":"open_window","data":{...}}
{"type":"packet","seq":3,"t":153.1,"dir":"clientbound","name":"window_items","data":{...}}
```

See [docs/journal-schema.md](docs/journal-schema.md). Journals store raw packets,
so old recordings can be reinterpreted as the analyzer evolves.

## Mutator and rules

The mutator builds protocol-correct clicks and waits for the analyzer's verdict:

```ts
const mutator = new Mutator({ audit, sendToServer: (name, data) => client.write(name, data) });
await mutator.click({ slot: 13, button: 0 });
await mutator.shiftClick({ slot: 13 });
```

Rules can patch/drop/delay/inject packets in flight. The analyzer and journal
always see the truth; rules only affect forwarding:

```json
{
  "schema": "window-audit.rules/1",
  "rules": [
    {
      "id": "drop-content",
      "match": { "dir": "clientbound", "name": "window_items" },
      "actions": [{ "type": "drop" }, { "type": "marker", "label": "dropped" }],
      "limit": 1
    }
  ]
}
```

See [docs/rules-schema.md](docs/rules-schema.md). JSON rules never execute code;
mutator scripts can — treat configs as trusted code.

## Proxy

`window-audit proxy --config window-audit.config.json` reads a zod-validated
config (listen host/port, upstream, version, recording, rules, mutator script).
The proxy binds loopback by default, records before mutation, forwards PLAY
packets in order, and supports offline downstream clients with offline or
Microsoft-authenticated upstreams. Online-mode clients are out of scope for 0.1.

## Versions

Fixture-gated: **1.20.4**, **1.21.1**, **1.21.4**. Other 1.20.x/1.21.x versions
are accepted for observation when `minecraft-data` resolves the state-ID packet
shapes. Anything below 1.20 throws `UnsupportedVersionError`.

**Exact action building is gated at 1.21.4.** 1.21.5+ changed
`window_click.changedSlots` and `cursorItem` to `HashedSlot` values carrying
CRC32C component hashes. Those versions still resolve for auditing, but the
mutator throws `UNSUPPORTED_VERSION` instead of emitting a packet the server
would reject or correct. Use raw replay or a hashed-safe action layer there.

## CLI

```text
window-audit inspect <journal...> [--window <id>] [--json] [--jsonl] [--follow]
window-audit validate <journal...>
window-audit replay <journal> --host <h> --port <p> --username <name>
window-audit proxy [--config <file>]
window-audit normalize <in> --out <file> [--redact default|strict]
```

Exit codes: `0` success, `1` runtime error, `2` usage error, `3` journal
validation failed, `4` fixture assertion failed.

## Limitations

- Modern click settlement is inferential; inspect `evidence`/`confidence`.
- Client predictions are trusted, not simulated. A client that lies produces a
  misleading prediction (and likely a ghost).
- Layout resolution depends on `minecraft-data`/`prismarine-windows`; unknown
  window types are still modeled by slot count but lose layout-only features.
- No legacy (<1.20) support, no cross-version translation, no online-mode
  downstream clients.
- No CRC32C component hasher. Exact click building is limited to 1.21.4; 1.21.5+
  is observational/raw-replay only.
- Online action replay reproduces scenarios, not exact server state.

## Development

```bash
pnpm install
pnpm lint
pnpm typecheck
pnpm test
pnpm build
pnpm cli --help
```

Live proxy tests against Paper (requires Docker):

```bash
docker compose -f docker-compose.test.yml up -d --wait
# PowerShell: $env:WINDOW_AUDIT_INTEGRATION = '1'
WINDOW_AUDIT_INTEGRATION=1 pnpm test:integration
docker compose -f docker-compose.test.yml down -v
```

Fixtures live in `fixtures/{synthetic,recorded}/<version>/<scenario>/`. PRs run
synthetic fixtures; Docker integration runs nightly. See
[docs/protocol-notes.md](docs/protocol-notes.md) for verified packet shapes.

## License

MIT © 2026 johnpauladattu2
