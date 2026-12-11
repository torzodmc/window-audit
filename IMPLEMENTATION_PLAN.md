# Window Audit — Detailed Implementation Plan (1.20+)

**Status:** Draft v2 for approval
**Date:** 2026-12-10
**Target release:** `0.1.0`
**License:** MIT
**Repo (proposed):** `github.com/johnpauladattu2/window-audit`
**Scope decision:** Minecraft **1.20.0 and newer only** (state-ID protocol era).
Legacy ≤1.16.5 support is explicitly out of scope.

---

## 0. How to read this document

This is the build plan for **Window Audit**: an offline/live semantic analyzer for
Minecraft container windows, plus journaling, a CLI inspector, a mutator and a
recording proxy.

Everything that can be a contract is written as one: packet names, event names,
payload shapes, journal fields, rule schemas, classification rules. Implementation
and tests can be driven directly from this document.

**VERIFY** marks a protocol/library detail that must be confirmed by a spike or
unit test in Milestone 1 before dependent code relies on it.

Scope changes from the original brief:

- Removed: 1.8.9 / 1.16.5 / 1.17.1 fixtures, legacy action IDs, `transaction`
  acknowledgements, legacy click prediction heuristics, legacy cursor rules.
- Kept: everything in the state-ID era — windows, state IDs, pending clicks,
  resyncs, ghosts, journal, mutator, proxy, CLI.
- `rejected` is no longer a click outcome (modern protocol has no explicit
  rejection packet). A server refusing a click manifests as a content revert and
  is classified `resynced`, or as silence and classified `ignored`/`timed-out`.
- Versions below 1.20 throw `UnsupportedVersionError` with a clear message.

---

## 1. Executive summary

Deliver a TypeScript monorepo:

| Package | Purpose | Published |
| --- | --- | --- |
| `@window-audit/protocol` | Version capabilities, packet→semantic mapping, item canonicalization, layout | Yes |
| `@window-audit/journal` | JSONL schema, reader/writer, rotation, redaction, JSON value codec | Yes |
| `@window-audit/core` | `WindowAudit`: windows, state IDs, pending clicks, resyncs, ghosts, events, queries, `waitFor`, offline replay | Yes |
| `@window-audit/mutator` | Rule engine + programmatic click/drag/inject/patch API | Yes |
| `@window-audit/proxy` | Recording proxy, rules wiring, upstream auth | Yes |
| `@window-audit/cli` | `inspect`, `validate`, `proxy`, `replay` | Yes (bin) |
| `@window-audit/testkit` | Fixture builder, replay harness, assertions | No |

The analyzer never sends packets and contains no game-specific dupe logic.
Mutator/proxy are separate testing tools sharing the analyzer's model.

Acceptance (from the brief, 1.20+ scope):

1. Recorded fixtures reconstruct exact final slot and cursor state.
2. Clicks classified correctly as **accepted, ignored, timed-out, resynced**
   (plus `abandoned` for windows closed mid-flight).
3. All seven events and all six queries exist with stable payloads.
4. Full-content and state-ID resyncs are detected, with before/after diffs and
   causes (full-content, state-id-jump, state-id-backwards, forced-sync).
5. Ghost items are detected and resolved.
6. Fixture gates for **1.20.4, 1.21.1, 1.21.4**; compatibility path for all
   1.20.0–1.21.x.
7. CLI prints a readable window timeline; journal round-trips losslessly.
8. Public GitHub repo, green CI, README documents behavior and limits.

---

## 2. Goals / non-goals

### Goals

- Consume a packet stream (live or journal) and maintain a queryable model of every
  container window without callers parsing packets.
- Track per-window `stateId`, resetting on open, including anomalies.
- Track serverbound clicks as pending intents with the client's own predicted
  `changedSlots`/`cursorItem`, classify their outcome, and time them out.
- Detect resyncs with diff + cause classification.
- Detect ghost items (client model vs server-authoritative content) and resolution.
- Provide deterministic offline replay so fixtures are stable.
- Provide a thin, documented mineflayer adapter example. The analyzer is
  framework-agnostic; it is **not** a mineflayer plugin loaded by mineflayer's
  plugin loader (the workspace context is mineflayer, the library is standalone).

### Non-goals

- No transport/encryption/auth in the analyzer.
- No game-specific duplication/exploit logic.
- No legacy protocol support (<1.20), no cross-version translation.
- No world/entity/chat simulation (window title text extraction only).
- No online-mode client support in the proxy for 0.1 (upstream Microsoft auth is
  supported for testing; see §12.3).
- No exact server-state cloning via online replay (action replay is best-effort).

---

## 3. Locked decisions

| # | Decision | Choice | Why |
| --- | --- | --- | --- |
| D1 | Language | TypeScript 5.x, `strict`, `noUncheckedIndexedAccess` | Protocol field access and null item models are error-prone |
| D2 | Runtime | Node **>=22** | Current `minecraft-protocol` requires Node >=22; CI on 22 + 24 |
| D3 | Modules | Source ESM, dual ESM+CJS output via `tsup` | Console ecosystem is mixed |
| D4 | Repo | Single monorepo, pnpm workspaces | Atomic changes, one CI, one repo |
| D5 | Names | `@window-audit/*` | Product name; npm scope is an open item (§17) |
| D6 | Versions | All public packages share one version (`0.1.0`) | Simple initial release; Changesets before 1.0 |
| D7 | Tests | Vitest + V8 coverage + fast-check | Fast, TS-native, good property tests |
| D8 | Lint/format | Biome | One tool, fast |
| D9 | CLI | `commander` | Mature and familiar |
| D10 | Core deps | `minecraft-data`, `prismarine-windows` (layout only) | Version data and window layouts already exist |
| D11 | Proxy | `minecraft-protocol` `createServer` + `createClient`, manual forwarding | No `createProxyServer` exists; official example forwards packets manually |
| D12 | Journal | JSONL, one header line, optional gzip | Greppable, streamable, fixture-friendly |
| D13 | Fixture matrix | **1.20.4, 1.21.1, 1.21.4** | Covers pre-1.20.5 JSON/legacy item slots, 1.20.5+ registries/components, and modern 1.21.x |
| D14 | Prediction | Trust client `changedSlots`/`cursorItem`; allow `off` | No heuristics needed in state mode; the client already predicts |
| D15 | Outcomes | accepted / ignored / timed-out / resynced / abandoned | Matches modern protocol evidence; no fake rejection |
| D16 | Initial state ID | 0 on window open; `open_window` carries no state ID | Protocol schema confirms only id/type/title. VERIFY with fixtures |
| D17 | License | MIT | Ecosystem norm |

### Verified protocol facts (minecraft-data master, 2026-12-10)

- `minecraft-data` canonical names (stable for all targets): `open_window`,
  `close_window`, `window_items`, `set_slot`, `craft_progress_bar`,
  `window_click` (serverbound). The wiki's newer names (`container_set_content`,
  etc.) are aliases; **use minecraft-data names**.
- 1.20.4 and later `window_click` fields: `windowId, stateId, slot, mouseButton,
  mode, changedSlots, cursorItem`.
- 1.20.4 and later `window_items` fields: `windowId, stateId, items, carriedItem`;
  `set_slot` includes `stateId`.
- There is no clientbound `transaction` (confirm) packet in 1.20+.
- `open_window` fields: `windowId, inventoryType, windowTitle` in all targets;
  title is JSON string before 1.20.3 and `anonymousNbt` from 1.20.3.
- 1.20.5+ `inventoryType` values are registry IDs; the wire type is still varint.
- `window_click.changedSlots` is the vanilla client's own prediction — use it
  instead of simulating clicks.
- `minecraft-data("1.8.9")` aliases to 1.8.8 internally; irrelevant now, but the
  lesson is: resolve capabilities from data, never from the requested string.
- `minecraft-protocol` 1.68.0 supports 1.20.4, 1.20.6, 1.21.1, 1.21.4, 1.21.11,
  26.1, etc.; `minecraft-data` accepts patch aliases even when `supportedVersions`
  lists only one representative.

---

## 4. Repository layout

```
window-audit/
├─ .github/workflows/{ci,integration,release}.yml
├─ docs/
│  ├─ ADR/                      # 0001-monorepo.md, 0002-state-only.md, ...
│  ├─ journal-schema.md
│  ├─ rules-schema.md
│  └─ protocol-notes.md         # VERIFY log + packet shape evidence
├─ packages/
│  ├─ protocol/src/
│  │  ├─ index.ts
│  │  ├─ versions.ts            # supported range, alias resolution
│  │  ├─ capabilities.ts        # minecraft-data introspection
│  │  ├─ packets.ts             # normalized record extraction
│  │  ├─ items.ts               # canonical ItemStack/equality/fingerprint
│  │  ├─ layout.ts              # prismarine-windows adapter
│  │  ├─ titles.ts              # JSON/NBT title → text
│  │  └─ errors.ts
│  ├─ journal/src/{index,schema,codec,reader,writer,redact,validate}.ts
│  ├─ core/src/
│  │  ├─ index.ts
│  │  ├─ audit.ts               # facade
│  │  ├─ window.ts              # WindowState + models
│  │  ├─ pending.ts             # queue, deadline heap, settlement
│  │  ├─ resync.ts
│  │  ├─ ghosts.ts
│  │  ├─ emitter.ts             # typed safe emitter
│  │  ├─ queries.ts
│  │  ├─ waits.ts
│  │  ├─ replay.ts
│  │  ├─ clock.ts
│  │  ├─ types.ts
│  │  └─ errors.ts
│  ├─ mutator/src/{index,rules,actions,drag,validation,replay}.ts
│  ├─ proxy/src/{index,proxy,forward,config,recording,auth}.ts
│  ├─ cli/src/{index,commands/*,render.ts}
│  └─ testkit/src/{index,builder,replay,assert,timeline}.ts
├─ fixtures/
│  ├─ synthetic/{1.20.4,1.21.1,1.21.4}/<scenario>/{journal.jsonl,expected.json}
│  └─ recorded/{1.20.4,1.21.1,1.21.4}/<scenario>/...
├─ schemas/                     # JSON Schema: config, rules, expected, inspect
├─ scripts/
│  ├─ record-fixtures.ts
│  ├─ docker/                   # compose + server configs
│  └─ version.mjs
├─ templates/
├─ package.json
├─ pnpm-workspace.yaml
├─ tsconfig.base.json
├─ biome.json
├─ vitest.config.ts
├─ docker-compose.test.yml
├─ LICENSE
└─ README.md
```

Root scripts: `build` (pnpm -r), `typecheck` (tsc -b), `lint`/`format` (Biome),
`test`/`test:coverage` (Vitest), `test:integration` (compose), `fixtures:record`,
`cli` (tsx). Packages expose `types`/`import`/`require` and ship `dist` only.

---

## 5. Architecture

```
 raw journals ─► journal reader ─► protocol adapter ─► WindowAudit ◄─ queries/events
 (JSONL/.gz)     validation/codec    capabilities/items   state machine
                                                              ▲
 client ◄──────► proxy ── taps raw packets ──────────────────┘
                    ├─ journal writer (pre-mutation truth)
                    ├─ rules engine ─► mutate/drop/delay forward
                    └─ mutator script (programmatic actions)
```

- **Protocol** is pure: raw packet → normalized semantic record; no state.
- **Core** is deterministic and transport-free; accepts normalized records with
  seq/time, uses an injected clock. Live and offline share one path.
- **Journal** stores raw `{dir,name,data}` packets, not normalized records, so old
  journals can be reinterpreted. It depends only on the JSON codec.
- **Mutator** depends on core snapshots to pick state IDs/validate slots; core
  never depends on mutator.
- **Proxy** is the only transport-aware package: m-c-p sessions, journal, audit,
  rules.

Dependency graph (arrows = depends on):

```
journal      protocol
   ▲            ▲
   └─── core ───┘
          ▲
       mutator
          ▲
        proxy ──► cli
 testkit ──► all
```

No cycles. `core` must not import `minecraft-protocol`.

## 6. Protocol foundation

### 6.1 Supported version matrix

A version is **supported** when capability detection succeeds and it is ≥1.20.
Fixture-gated targets:

| Version | Protocol | `window_items` | Title | `window_click` | Items |
| --- | --- | --- | --- | --- | --- |
| 1.20.4 | 765 | stateId + items + carriedItem | NBT (1.20.3+) | stateId + changedSlots + cursorItem | id/count/NBT |
| 1.21.1 | 767 | same | NBT | same | id/count/NBT |
| 1.21.4 | 769 | same | NBT | same | id/count/components |

Compatible-but-not-fixture-gated: 1.20.0–1.20.6, 1.21.0–1.21.x (including
1.21.11/26.1 if minecraft-data resolves). Each is allowed when
`resolveCapabilities()` finds the state shape; `strictVersion:true` restricts to
the fixture matrix. Nightly integration may add 1.20.6/1.21.11 smoke runs without a
PR gate.

Not supported:

- `< 1.20.0` → `UnsupportedVersionError` with message:
  `"window-audit supports Minecraft 1.20+ (state-ID protocol); got <version>"`.
- Any version whose data lacks `window_click.stateId` or
  `window_items.stateId`.
- 1.17.0 is irrelevant (below 1.20) but also structurally unsupported.

Version resolution must go through minecraft-data first:

```ts
const mcData = minecraftData(version); // accepts patch aliases
const actual = mcData.version.minecraftVersion; // e.g. "1.20.4"
const protocol = mcData.version.version;        // e.g. 765
```

Never compare version strings for behavior; use capabilities. Never assume
`dataPaths` folder names equal version strings (1.20.4 data resolves to 1.20.3).

### 6.2 Capability detection

```ts
export interface ProtocolCapabilities {
  minecraftVersion: string;         // resolved, e.g. "1.20.4"
  requestedVersion: string;
  protocolVersion: number;          // 765
  mode: 'state';                    // legacy is rejected before this point
  hasCarriedItem: boolean;          // window_items.carriedItem
  hasChangedSlots: boolean;         // window_click.changedSlots
  windowTypeKind: 'varint' | 'registry';
  titleKind: 'json' | 'nbt';
  itemShape: 'nbt' | 'components';
  packets: {
    openWindow: 'open_window';
    closeWindow: 'close_window';
    content: 'window_items';
    setSlot: 'set_slot';
    property: 'craft_progress_bar';
    click: 'window_click';
    creativeSlot: 'set_creative_slot' | null;
  };
}

export function resolveCapabilities(version: string): ProtocolCapabilities;
```

Algorithm (tested against every fixture version):

1. Resolve `mcData(version)`; unknown → `UnsupportedVersionError`.
2. Parse `mcData.version.version`; if `< 120` → unsupported.
3. Read `mcData.protocol.play.toClient.types` / `.toServer.types`.
4. Extract packet schemas via `types['packet_' + name]`, then field names with a
   `fieldsOf(schema)` helper that handles every container form found across
   versions. **VERIFY** the helper against 1.20.4/1.21.1/1.21.4.
5. Require `window_click` fields to include `stateId` and `changedSlots`, and
   `window_items` fields to include `stateId`. If not → unsupported.
6. `hasCarriedItem = content fields include carriedItem`; `hasChangedSlots`
   likewise. Both should be true for 1.20+; record the values.
7. `titleKind = open_window.windowTitle type === 'anonymousNbt' ? 'nbt' : 'json'`.
8. `windowTypeKind = protocolVersion >= 766 ? 'registry' : 'varint'`.
9. `itemShape = protocolVersion >= 766 ? 'components' : 'nbt'`.
10. Freeze and cache by requested version.

Expose `audit.capabilities` for debugging. `resolveCapabilities` never returns a
legacy mode; there is no legacy code path.

### 6.3 Packet → semantic mapping

One raw packet becomes zero or more normalized records. Required fields are
validated; unknown fields are preserved only in the journal, not in events.

| Dir | Packet | Normalized record |
| --- | --- | --- |
| C→S? no, S→C | `open_window` | `{ kind:'openWindow', windowId, type, title, seq, t }` |
| S→C | `window_items` | `{ kind:'content', windowId, stateId, items, carriedItem, seq, t }` |
| S→C | `set_slot` | `{ kind:'setSlot', windowId, stateId, slot, item, seq, t }` |
| S→C | `craft_progress_bar` | `{ kind:'property', windowId, property, value, seq, t }` |
| S→C | `close_window` | `{ kind:'closeWindow', windowId, seq, t }` |
| C→S | `window_click` | `{ kind:'click', windowId, stateId, slot, button, mode, changedSlots, cursorItem, seq, t }` |
| C→S | `set_creative_slot` | `{ kind:'creativeSlot', slot, item, seq, t }` (journal + diagnostic in 0.1) |
| — | session end | `{ kind:'sessionEnd', reason, seq, t }` (added by replayer/proxy) |

Semantics:

- `set_slot.slot === -1` targets the cursor; the event uses `slot:-1`.
- `click.changedSlots[].location === -1` targets the cursor; prefer
  `click.cursorItem` for the final cursor prediction.
- Empty slots are normalized to `null` (id ≤ 0, count ≤ 0, or null).
- Malformed packets: diagnostic + skip; `strict:true` throws `ProtocolError`.
- Unknown packets are counted, not stored by the analyzer (journal may store them
  in all-mode).

### 6.4 Item canonicalization

```ts
export interface ItemStack {
  id: number;
  count: number;
  nbt?: string;        // canonical stable JSON (1.20.4)
  components?: string; // canonical stable JSON (1.20.5+)
}
```

- Empty: `null`, `itemId <= 0`, or count ≤ 0 → `null`.
- Field lookup: `id = raw.itemId ?? raw.item ?? raw.id`;
  `count = raw.itemCount ?? raw.count`; NBT/components are converted recursively.
- Canonicalization: sort object keys, encode Buffers as `{ $b64 }`, normalize
  arrays, drop `undefined`; store as a stable JSON string.
- Equality compares id, count, nbt, components; no metadata heuristics.
- `itemFingerprint(item)` = SHA-256 of stable JSON; `snapshotHash` = hash of
  `{ slots, cursor }` in slot order.
- Item stack limits for mutator projection: `mcData.items[id]?.stackSize ?? 64`
  (non-stackables 1 when data says so).
- 1.20.5+ component data is compared byte-for-byte after canonicalization; no
  semantic component interpretation.

### 6.5 Window layout

```ts
export interface WindowLayout {
  slotCount: number;
  inventoryStart: number;
  inventoryEnd: number;   // exclusive
  hotbarStart: number;
  craftingResultSlot: number; // -1 if none
  containerStart: 0;
  containerEnd: number;   // === inventoryStart normally
  requiresConfirmation: boolean;
}

export function resolveLayout(cap: ProtocolCapabilities, type: unknown): WindowLayout | null;
```

Implementation: `prismarine-windows(version).createWindow(id, type, title)` once per
`(version,type)`; read the fields above; cache. **VERIFY**:

- 1.20.4 numeric window types (e.g. chest=2) resolve.
- 1.20.5+ registry IDs resolve (chest/generic 9x3 vs 9x6 handled by slot count).
- Player inventory (window 0) resolves at construction.
- Furnace/crafting/hopper etc. return correct container ranges.

Fallbacks if prismarine-windows fails: layout table derived from
`mcData.windows` + standard formula (container slots, 27 inventory, 9 hotbar);
`layout:null` disables layout-dependent features but not queries. Mutator
click validation uses `slotCount` from content when layout is null.

Slot count:

- `window_items.items.length` is authoritative for the model when content arrives;
  resize the slot array and diagnose `SLOT_COUNT_CHANGED` if it differs.
- `open_window` has no slot count in 1.20+; use layout; until content arrives the
  snapshot has a layout-sized array of `null`s (`initialized:false`).

### 6.6 Title extraction

- `titleRaw` preserved exactly (JSON string or NBT object).
- `titleText` best-effort: JSON string → parse component → concatenate `text` and
  `extra[].text` (no full chat rendering); NBT → find `text`/`extra` recursively
  with depth limit 16.
- Never throw on malformed titles; fall back to `null` and keep `titleRaw`.

### 6.7 Diagnostics

Bounded ring (default 1000); `audit.diagnostics()` returns copies.

```ts
interface Diagnostic {
  code: DiagnosticCode; message: string; seq: number;
  windowId?: number; packet?: { name: string; dir: 'clientbound'|'serverbound' };
  detail?: unknown;
}
```

Codes:

```
UNSUPPORTED_VERSION      construction
MALFORMED_PACKET         required field missing/invalid; skipped
CONTENT_BEFORE_OPEN      content for a window id with no open yet (provisional)
OPEN_FOR_OPEN_WINDOW     open_window reuses an open id (closed as replaced)
SET_SLOT_UNKNOWN_WINDOW  set_slot before open/content
STALE_CLICK_STATE        click.stateId != window state at ingest
STATE_ID_REGRESSION      non-increasing state id (also a resync cause)
SLOT_COUNT_CHANGED       content length differs from model
UNPREDICTABLE_CLICK      prediction missing/empty while packet expected changes
CLICK_UNKNOWN_WINDOW     serverbound click for unknown/closed window
WINDOW_CLOSE_PENDING     pending abandoned due to close
LISTENER_ERROR           caught listener exception
JOURNAL_BUFFER_OVERFLOW  proxy writer dropped records
NON_MONOTONIC_SEQ/TIME   replay strictness
```

`strict:true` throws for `MALFORMED_PACKET` and non-monotonic journal inputs;
other diagnostics remain non-fatal.

---

## 7. Journal schema

### 7.1 Format

- **JSONL**, UTF-8, `\n`, no BOM, one JSON value per line.
- First line = header; then records; optional markers/session records.
- Optional gzip (`.jsonl.gz`), one member per file.
- Append-only. A file is never rewritten after close; `normalize` writes a new one.
- `t` = ms since session origin (float allowed), non-decreasing.
- `seq` = positive integer, strictly increasing within a journal chain.
- `schema = "window-audit.journal/1"`; reader accepts 1.x, rejects 2.x+.

### 7.2 Header (exact)

```ts
export interface JournalHeader {
  type: 'header';
  schema: 'window-audit.journal/1';
  journalId: string;                 // uuid v4
  createdAt: string;                 // ISO-8601
  minecraftVersion: string;          // resolved version, e.g. "1.20.4"
  requestedVersion: string;          // CLI/config input
  protocolVersion: number;
  generator: { name: string; version: string };
  direction: 'both' | 'clientbound' | 'serverbound';
  recording: 'containers' | 'all';
  connection: {
    remote: string | null;
    local: string | null;
    username: string | null;
  };
  redaction: { level: 'none'|'default'|'strict'; fields: string[] };
  time: { unit: 'ms'; origin: 'session-start'; epochMs: number | null };
  rotation: { enabled: boolean; sequence: number; maxBytes: number | null; maxDurationMs: number | null };
  previousJournalId: string | null;
  notes: string | null;
}
```

Containers-mode whitelist: `open_window`, `close_window`, `window_items`,
`set_slot`, `craft_progress_bar`, `window_click`, `set_creative_slot`, plus
`session`/`marker` records. All-mode is testing-only and documented as large/PII
risky.

### 7.3 Records (exact)

```ts
export type JournalRecord =
  | { type:'packet'; seq:number; t:number; dir:'clientbound'|'serverbound';
      name:string; data:JsonValue; meta?:Record<string,JsonValue> }
  | { type:'marker'; seq:number; t:number; label:string; data?:JsonValue }
  | { type:'session'; seq:number; t:number;
      action:'open'|'ready'|'close'|'error'; data?:JsonValue };
```

Example (1.20.4):

```json
{"type":"header","schema":"window-audit.journal/1","journalId":"8c2f...","createdAt":"2026-12-10T12:00:00.000Z","minecraftVersion":"1.20.4","requestedVersion":"1.20.4","protocolVersion":765,"generator":{"name":"@window-audit/proxy","version":"0.1.0"},"direction":"both","recording":"containers","connection":{"remote":"127.0.0.1:25565","local":"127.0.0.1:25566","username":"AuditBot"},"redaction":{"level":"default","fields":[]},"time":{"unit":"ms","origin":"session-start","epochMs":null},"rotation":{"enabled":true,"sequence":1,"maxBytes":67108864,"maxDurationMs":null},"previousJournalId":null,"notes":null}
{"type":"session","seq":1,"t":0,"action":"open","data":{"username":"AuditBot"}}
{"type":"packet","seq":2,"t":152.4,"dir":"clientbound","name":"open_window","data":{"windowId":2,"inventoryType":2,"windowTitle":{"type":"compound","name":"","value":{"text":{"type":"string","value":"Chest"}}}}}
{"type":"packet","seq":3,"t":153.1,"dir":"clientbound","name":"window_items","data":{"windowId":2,"stateId":0,"items":[{"itemId":0,"itemCount":0}],"carriedItem":{"itemId":0,"itemCount":0}}}
```

Rules:

- Packet `data` is exactly m-c-p's parsed event payload, JSON-codec encoded.
- Rules never alter recorded packets. Each rule application appends
  `{type:'marker',label:'rule:<id>',data:{direction,name,action}}`.
- `seq` is assigned at tap time (before mutation/forwarding); ties in `t` break by
  `seq`.
- Markers and sessions are analysis metadata, not packets; replay surfaces them but
  does not feed them to the analyzer.

### 7.4 JSON value codec

`encodeValue` / `decodeValue`:

| In-memory | JSON |
| --- | --- |
| `Buffer`/`Uint8Array` | `{ "$b64": "<base64>" }` |
| `bigint` | `{ "$n": "<decimal>" }` |
| `undefined` | omitted in objects, `null` in arrays |
| nested objects/arrays | recursive |

- Unknown `$`-key objects are preserved unless they are exactly `$b64`/`$n`.
- `stableStringify` sorts keys, encodes buffers; used for hashes/expected files.
- Core may compare canonical strings; it does not require revived Buffers.

### 7.5 Validation

Modes: `strict` (default) and `lenient`.

Strict checks:

1. First non-empty line is a valid header; schema major 1.
2. One header per file; multi-file chains match `previousJournalId`.
3. `seq` strictly increasing; `t` non-decreasing (≤1 ms jitter tolerated).
4. Record type/dir/name required; unknown fields ignored.
5. Rotation sequence contiguous when reading a manifest.
6. Gzip errors surface as `JournalReadError` with file/line.

Lenient: skips bad lines, returns warnings, still requires a header.

```ts
readJournal(path, opts?): Promise<{header, records, warnings}>
iterateJournal(path, opts?): AsyncIterable<JournalRecord>
validateJournal(path, opts?): Promise<ValidationReport>
```

### 7.6 Rotation and naming

- Directory mode (recommended): `journals/<sessionId>/journal-0001.jsonl`, … plus
  `manifest.json` written last (temp+rename) with `journalIds`, `files`,
  `createdAt`, `schema:'window-audit.manifest/1'`.
- Single-file mode: `--journal out.jsonl[.gz]` (no rotation).
- Defaults: directory mode 64 MiB rotation; single file no limit. Rotation is
  checked before writing a record, never splits a record.
- New file: new header, `sequence+1`, new `journalId`, `previousJournalId` set,
  same time origin (unless explicitly reset).
- `window-audit validate <dir>` validates the whole chain.

### 7.7 Redaction

- `default`: host parts of `connection.remote/local` → `host-<sha256[0:8]>`; ports
  kept; usernames kept.
- `strict`: usernames → `player-<hash8>`; both hosts hashed; marker data replaced
  with `{"$redacted":true}`; strings >1024 chars truncated.
- `none`: only explicit; warning.
- Redaction is applied by the writer. Committed fixtures use `default` or
  `strict`.

### 7.8 Schema versioning

- `/1` frozen at 0.1. Additive optional fields are minor; readers ignore unknowns.
- Breaking changes require `/2` + migration + `normalize`.
- Constants `JOURNAL_SCHEMA`, `HEADER_SCHEMA` exported and asserted in tests.

### 7.9 Fixtures

```
fixtures/{synthetic|recorded}/<version>/<scenario>/
  journal.jsonl[.gz]
  expected.json
  meta.json
```

`expected.json`:

```jsonc
{
  "schema": "window-audit.expected/1",
  "version": "1.21.1",
  "finalWindows": [{
    "id": 2, "open": false, "slotCount": 63,
    "slotsHash": "sha256:…", "cursorHash": "sha256:…",
    "stateId": 14, "activeGhosts": []
  }],
  "clicks": [
    { "id": "pc-41", "outcome": "accepted", "evidence": "state-advance-match" },
    { "id": "pc-44", "outcome": "ignored", "evidence": "noop-timeout" }
  ],
  "resyncs": [{ "windowId": 2, "causes": ["full-content"], "changedSlots": [12,13] }],
  "ghostsOpened": [{ "windowId": 2, "key": "slot:12", "resolvedBy": "server-sync" }],
  "stats": { "packets": 187, "warnings": 0 }
}
```

IDs are deterministic (`pc-<seq>`, `rs-<seq>`, `gh-<windowId>-<key>`), so tests can
assert outcomes by ID. `slots` may be included in full for review-heavy fixtures.

Scenario set (state-only; every version):

```
accepted-single          state advance, prediction matches one slot
accepted-multi           full content matches multi-slot prediction
accepted-cursor          cursor-only prediction accepted
ignored-noop             empty prediction, state never advances, timeout
timed-out                predicted change, no server update, timeout
resync-full-content      full content while open, diff
resync-jump              stateId jumps
resync-backwards         stateId regresses
forced-sync              full content, empty diff
ghost-slot               prediction never corrected, later ghost resolve
ghost-cursor             cursor divergence + resolve
window-replace           open while another open (replaced)
content-before-open      window_items precedes open_window
stale-click              click.stateId behind current
drag-chest               mode-5 phases journaled; classification per phase
creative-slot            set_creative_slot journaled (diagnostic-only)
```

## 8. Core semantics (the contract)

### 8.1 Public API

```ts
export interface WindowAuditOptions {
  version: string;                    // resolved capabilities; <1.20 throws
  pendingTimeoutMs?: number;          // default 3000
  prediction?: 'packet' | 'off';     // default 'packet'
  strict?: boolean;                   // default false
  now?: () => number;                 // default Date.now; replay injects virtual
  layoutResolver?: (type: unknown) => WindowLayout | null;
  ignoreWindowTypes?: Array<string | number>;
  historyLimit?: number;              // per-window resync/ghost history, default 1000
  logger?: { debug(...): void; warn(...): void; error(...): void };
}

export class WindowAudit {
  constructor(opts: WindowAuditOptions);
  readonly version: string;
  readonly capabilities: ProtocolCapabilities;

  ingestRaw(name: string, data: unknown,
            meta: { dir: 'clientbound'|'serverbound'; t?: number; seq?: number }): void;
  ingest(record: NormalizedRecord): void;
  end(reason?: string): void;

  on<K extends keyof WindowAuditEvents>(event: K, fn: (e: WindowAuditEvents[K]) => void): this;
  once<K extends keyof WindowAuditEvents>(event: K, fn: (e: WindowAuditEvents[K]) => void): this;
  off<K extends keyof WindowAuditEvents>(event: K, fn: (e: WindowAuditEvents[K]) => void): this;

  snapshot(windowId: number): WindowSnapshot | undefined;
  windows(): WindowSummary[];
  pending(windowId?: number): PendingClickView[];
  resyncs(windowId?: number): ResyncRecord[];
  ghosts(windowId?: number, opts?: { includeResolved?: boolean }): GhostRecord[];
  stats(): AuditStats;
  diagnostics(): Diagnostic[];
  capabilitiesView(): ProtocolCapabilities;

  waitFor<T>(predicate: (audit: WindowAudit) => T | null | undefined,
             opts?: WaitOptions): Promise<T>;
  waitForEvent<K extends keyof WindowAuditEvents>(event: K,
    filter?: (payload: WindowAuditEvents[K], audit: WindowAudit) => boolean,
    opts?: WaitOptions): Promise<WindowAuditEvents[K]>;
}

export interface WaitOptions { timeoutMs?: number; signal?: AbortSignal; }
```

`ingestRaw` adapts a raw packet then calls `ingest`; both synchronous. Public
payloads are frozen copies. `prediction:'off'` makes client model == server model
(no ghosts), documented.

### 8.2 Window model and lifecycle

```ts
interface WindowState {
  id: number;
  type: unknown;                 // registry id (1.20.5+) or numeric type
  titleRaw: unknown;             // JSON string or NBT object
  titleText: string | null;
  layout: WindowLayout | null;
  open: boolean;
  provisional: boolean;          // content arrived before open_window
  openedAt: number; closedAt: number | null;
  initialized: boolean;          // first authoritative content seen
  slots: Array<ItemStack|null>;         // client model
  cursor: ItemStack | null;
  serverSlots: Array<ItemStack|null>;   // server-authoritative model
  serverCursor: ItemStack | null;
  stateId: number;               // current, reset 0 on open
  lastStateId: number | null;    // last observed before current packet
  properties: Map<number, number>;
  pending: PendingClick[];       // FIFO
  resyncHistory: ResyncRecord[];
  ghostHistory: GhostRecord[];
  activeGhosts: Map<string, GhostRecord>; // 'slot:<n>' | 'cursor'
}
```

**Session start.** Window `0` (player inventory) exists immediately: `open:true`,
`initialized:false`, slots from layout (fallback 46 for 1.20.4, 46 for modern
inventory). No `windowOpen` event for window 0. If a server sends `open_window`
for id 0, diagnose `OPEN_FOR_OPEN_WINDOW` and still apply content.

**`open_window`:**

1. If the same id is already open → close it first with reason `replaced`
   (abandon pending, resolve ghosts, emit `windowClose`).
2. Create window: `open=true`, `initialized=false`, `stateId=0`,
   `lastStateId=null`, slots sized by layout (all `null`).
3. If a provisional window exists for this id, promote it: keep applied content as
   both models, `provisional=false`, emit `windowOpen` with `wasProvisional:true`,
   and do not reset state/content.
4. Emit `windowOpen` with type/title/layout/stateId; content may follow later.

**`close_window`:**

- `open=false`, `closedAt`; abandon all pending (`outcome:'abandoned'`,
  evidence `window-close`); resolve all ghosts (`resolvedBy:'window-close'`); emit
  `windowClose` reason `server-close`.
- Closed windows remain queryable via `snapshot()` until their id is reopened; a
  later open replaces the record (events/journal retain history).

**Content before open:** create a provisional window, apply content, mark
`provisional=true`, emit `slotUpdate` events. On matching `open_window`, promote
without re-applying. This handles servers that send `window_items` first (observed
in mineflayer's inventory handling).

**Session end:** close all windows with reason `connection-end`, abandon pending,
resolve ghosts, clear timers; further ingestion throws `AuditClosedError` unless
internal replay flag allows it.

### 8.3 State IDs

- `open_window` carries no state ID for all supported versions; initialize
  `stateId=0`, `lastStateId=null`. VERIFY with recorded fixtures.
- First content after open (`initialized=false`): adopt the packet's state ID as
  baseline, set `lastStateId=newStateId`, no anomaly.
- Later content (`window_items` or `set_slot` with stateId):
  - `delta = newStateId - lastStateId`:
    - `1` → normal.
    - `>1` → `state-id-jump`.
    - `<=0` → `state-id-backwards` (equal counts as non-increasing).
  - Adopt `newStateId` as truth even when anomalous; store
    `stateBefore/lastStateId` and `stateAfter/newStateId` on the resync record.
- Clicks carry `stateIdAtSend`:
  - If it differs from the window's current state at ingest → diagnostic
    `STALE_CLICK_STATE`; still process (never drop a journaled click).
  - A state ID of `0` is valid on a freshly opened window before content.
- No acknowledgements exist. Settlement is inferential and always exposes
  `evidence` + `confidence`.

### 8.4 Pending clicks

```ts
type PendingOutcome =
  | 'accepted' | 'ignored' | 'timed-out' | 'resynced' | 'abandoned';

type SettlementEvidence =
  | 'state-advance-match'
  | 'state-advance-revert'
  | 'full-content-match'
  | 'full-content-revert'
  | 'noop-timeout'
  | 'no-evidence'
  | 'window-close';

interface PendingClick {
  id: string;                    // `pc-<seq>`
  windowId: number;
  seq: number;
  sentAt: number;
  mode: number;
  button: number;
  slot: number;
  stateIdAtSend: number | null;
  predicted: {
    changedSlots: Map<number, ItemStack | null>;
    cursor?: ItemStack | null;  // undefined = cursor not predicted
    empty: boolean;
  } | null;
  predictionSource: 'packet' | 'none';
  preSlots: Array<ItemStack | null>; // baseline when this click was created
  preCursor: ItemStack | null;
  outcome: PendingOutcome | null;
  settledAt: number | null;
  evidence: SettlementEvidence | null;
  confidence: 'high' | 'medium' | 'low';
  lateEvidence: Array<{ at: number; kind: string; detail?: unknown }>;
}
```

**Creation** on serverbound `window_click` for a known open window:

1. Build prediction from `changedSlots` + `cursorItem` (or `null` if
   `prediction:'off'`). Canonicalize each location:
   - location ≥ 0 → slot delta (last write wins if duplicated; diagnose).
   - location -1 → cursor delta (prefer `cursorItem` when present).
   - `changedSlots` absent/empty and cursor unchanged → `empty:true`.
2. Apply prediction to the **client model** (`slots`/`cursor`); server model stays.
3. Snapshot `preSlots`/`preCursor` from the **server model** at creation time for
   revert detection.
4. Push pending FIFO and schedule a deadline (`sentAt + pendingTimeoutMs`).
5. Emit `clickSent` after the prediction is applied.

**Timeout:** when the virtual/real clock reaches the deadline:

- `predicted.empty` → `ignored` / `noop-timeout` / low confidence.
- otherwise → `timed-out` / `no-evidence` / low confidence.
- Remove from active queue; emit `clickSettled`; recompute ghosts.
- Late evidence (a later content packet or state advance) is appended to
  `lateEvidence`; terminal outcome never changes.

**Window close:** `abandoned` / `window-close` / high confidence.

**Terminal rule:** first terminal evidence wins. `accepted` requires a matching
prediction on content the server actually sent; silence alone never accepts.

### 8.5 Settlement algorithm (state mode)

Triggered by content packets (`window_items` or `set_slot`) whose state ID is
greater than a pending's `stateIdAtSend`, plus state anomalies.

Definitions:

- `candidates` = active pending in FIFO whose `stateIdAtSend` is non-null and
  `< incoming.stateId` (the server advanced past their snapshot).
- "Touched" = a slot key present in `predicted.changedSlots` or cursor prediction.
- "Match" = for every predicted key, incoming value equals the predicted value.
- "Revert" = for every predicted key, incoming value equals the pending's
  `preSlots`/`preCursor` value.

Algorithm for **full content** (`window_items`):

```
for p in candidates (FIFO):
  if p.predicted is null or not initialized content:
    continue                         // no evidence
  if match(p, incomingSlots, incomingCursor):
    settle accepted (full-content-match, high)
  else if revert(p, incomingSlots, incomingCursor):
    settle resynced (full-content-revert, high)
      evidence cause = resync causes from this packet
  else if prediction partially matches and the state advanced:
    // server applied the click but its result differs from our prediction
    settle accepted (state-advance-match, medium)
      lateEvidence: prediction-divergence + per-slot diff
  // pendings whose keys are untouched by a slot update remain active
```

For **slot update** (`set_slot`):

```
for p in candidates (FIFO):
  if p.predicted?.changedSlots.has(slot):
    actual = incoming.item
    if itemsEqual(actual, predictedValue): settle accepted (state-advance-match, medium)
    else if itemsEqual(actual, p.preSlots[slot]): settle resynced (state-advance-revert, medium)
    else: settle accepted (state-advance-match, medium) + divergence lateEvidence
    break                              // one event, one slot, one settlement
  else:
    continue                           // unrelated pending, keep waiting
```

Additional rules:

- If the incoming content has a state anomaly (jump/backwards) while candidates
  exist, append the anomaly cause to any `resynced` settlement and settle
  candidates whose predictions are contradicted; matches may still be accepted
  (the server did advance) with the anomaly recorded separately.
- A full content whose state ID is **not greater** than any pending's sent ID (e.g.
  backwards) still updates models; pendings settle `resynced` with cause
  `state-id-backwards` if their prediction is contradicted, otherwise they remain
  pending until timeout.
- A content packet that touches no predicted key does not settle any pending.
- Multiple pending clicks can be in flight; settlement is per-click, independent,
  and can arrive out of FIFO order only through timeouts. Events are emitted in
  settlement order (FIFO for same-packet settlements).
- If the prediction is `empty`, only timeout/ignored applies; state advances never
  retroactively accept a no-op click.
- `accepted` from `state-advance-match` with a divergent prediction is marked
  medium confidence and must include `lateEvidence`; tests assert this does not
  happen for full-content matches (high confidence only).

No `rejected` outcome exists. A server's refusal is visible as a revert
(`resynced`) or as silence (`ignored`/`timed-out`). README states this explicitly.

### 8.6 Resync detection and causes

```ts
type ResyncCause =
  | 'full-content' | 'state-id-jump' | 'state-id-backwards' | 'forced-sync';

interface ResyncRecord {
  id: string;                    // `rs-<seq>`
  windowId: number;
  seq: number;
  at: number;
  causes: ResyncCause[];         // ordered, primary first
  contentKind: 'full' | 'slot';
  stateBefore: number | null;
  stateAfter: number | null;
  diff: {
    slots: Array<{ slot: number; before: ItemStack|null; after: ItemStack|null }>;
    cursor: { before: ItemStack|null; after: ItemStack|null } | null;
    changedCount: number;
  };
  pendingIds: string[];
}
```

Causes:

1. **`full-content`** — `window_items` for an initialized, open window with a
   non-empty diff vs the pre-update server model.
2. **`forced-sync`** — same packet, empty diff (pure re-assertion).
3. **`state-id-jump`** — update state > `lastStateId + 1`.
4. **`state-id-backwards`** — update state ≤ `lastStateId` (after initialization).
5. Multiple causes are allowed; order: backwards → jump → full-content →
   forced-sync. `server-rejection` is legacy-only and removed.

Diff rules:

- `before` = server model immediately before the packet; `after` = after.
- Slot updates compare only the touched slot.
- Cursor included only when the packet carries cursor data (`carriedItem` or
  `slot === -1`); otherwise `cursor:null` and not counted.
- Content length changes resize the model; added slots diff from `null`, removed
  from their previous value; diagnose `SLOT_COUNT_CHANGED`.
- Diff is computed against the server model, never client model.

Emission order for a content packet:

1. Apply to server model; compute state anomaly.
2. Emit `slotUpdate` per changed slot (`source:'content'`).
3. Emit `resync` if causes.
4. Settle pending (§8.5).
5. Recompute ghosts (§8.7).
6. Internal tick.

Initial content after `open_window` is initialization, not a resync.

### 8.7 Ghost items (divergence)

Definition (exact):

> A **ghost** is a `(windowId, key)` pair (`key = 'slot:<n>' | 'cursor'`) whose
> **client model value differs from the server model value**, and the divergence
> is not fully explained by any active pending click's prediction for that key.

Lifecycle:

- Evaluated after every ingest, settlement, timeout, and close.
- New unexplained divergence opens a ghost: `ghostId = gh-<windowId>-<key>`,
  `state:'opened'`, culprits = active/settled pending clicks whose predictions
  touch the key and differ from the server value.
- Equal values on a subsequent authoritative update resolve it:
  `state:'resolved'`, `resolvedBy:'server-sync'`.
- Window close/end resolves all active ghosts with `resolvedBy:'window-close'`.
- Existing ghosts stay active while diverged even if a new pending prediction
  covers the key; pending explanation only gates opening new ghosts.
- Predictions `off` means client == server by construction, so no ghosts. Document.
- `ignoreWindowTypes` disables ghost tracking (and prediction) for matching windows
  (creative/plugin GUIs where the server does not validate).

```ts
interface GhostRecord {
  ghostId: string;
  windowId: number;
  key: string;                 // 'slot:12' | 'cursor'
  slot: number | null;         // null for cursor
  state: 'opened' | 'updated' | 'resolved';
  clientItem: ItemStack | null;
  serverItem: ItemStack | null;
  culpritPendingIds: string[];
  openedAt: number;
  resolvedAt: number | null;
  resolvedBy: 'server-sync' | 'window-close' | null;
}
```

`ghost` event payload: `{ ghostId, windowId, slot, key, state, clientItem,
serverItem, culpritPendingIds, resolvedBy, at }`.

Why ghosts exist: a server may silently ignore a click (plugin validation, stale
state, no-op) while the client keeps its optimistic prediction; the divergence
persists until an authoritative packet touches the key.

### 8.8 Events (exact payloads)

```ts
interface WindowOpenEvent {
  windowId: number; type: unknown; title: string | null; titleRaw: unknown;
  slotCount: number; layout: WindowLayout | null;
  stateId: number | null; wasProvisional: boolean; at: number; seq: number;
}
interface WindowCloseEvent {
  windowId: number; reason: 'server-close'|'replaced'|'connection-end';
  at: number; seq: number;
}
interface SlotUpdateEvent {
  windowId: number; slot: number;            // -1 = cursor
  previous: ItemStack | null; item: ItemStack | null;
  source: 'set-slot'|'content'|'prediction';
  stateId: number | null; at: number; seq: number;
}
interface ClickSentEvent {
  pendingId: string; windowId: number; slot: number; button: number; mode: number;
  stateIdAtSend: number | null;
  prediction: {
    changedSlots: Array<{ slot: number; item: ItemStack | null }>;
    cursor?: ItemStack | null;
  } | null;
  predictionSource: 'packet' | 'none';
  at: number; seq: number;
}
interface ClickSettledEvent {
  pendingId: string; windowId: number;
  outcome: PendingOutcome; evidence: SettlementEvidence | null;
  confidence: 'high'|'medium'|'low'; latencyMs: number; at: number;
}
interface ResyncEvent extends ResyncRecord {}
interface GhostEvent {
  ghostId: string; windowId: number; slot: number | null; key: string;
  state: 'opened'|'updated'|'resolved';
  clientItem: ItemStack | null; serverItem: ItemStack | null;
  culpritPendingIds: string[];
  resolvedBy: 'server-sync'|'window-close'|null; at: number;
}

interface WindowAuditEvents {
  windowOpen: WindowOpenEvent;
  windowClose: WindowCloseEvent;
  slotUpdate: SlotUpdateEvent;
  clickSent: ClickSentEvent;
  clickSettled: ClickSettledEvent;
  resync: ResyncEvent;
  ghost: GhostEvent;
}
```

Ordering per ingested record:

1. State mutation completes.
2. `slotUpdate` for changed slots ascending; cursor last with `slot:-1`.
3. Lifecycle event if applicable.
4. `resync` if applicable.
5. `clickSent` (serverbound click, after prediction is applied).
6. `clickSettled` in settlement order.
7. `ghost` events: cursor first, then slot order; opened/updated/resolved.
8. Internal tick for `waitFor`.

Prediction application also emits `slotUpdate` with `source:'prediction'` for
slots changed in the client model? **No** by default: to avoid flooding listeners
with speculative updates, prediction application is reflected in
`clickSent.prediction` and `snapshot()`, not as `slotUpdate`. `slotUpdate` is
reserved for authoritative content and cursor updates. Document in README.

Listeners are isolated: exceptions are caught, diagnosed as `LISTENER_ERROR`,
optionally logged, and never interrupt ingestion. Emission is synchronous.

### 8.9 Queries

- `snapshot(id)` returns a frozen deep copy:

  ```ts
  interface WindowSnapshot {
    id: number; type: unknown; title: string | null; titleRaw: unknown;
    open: boolean; provisional: boolean; initialized: boolean; slotCount: number;
    slots: Array<ItemStack | null>;          // client model
    cursor: ItemStack | null;                // client cursor
    serverSlots: Array<ItemStack | null>;    // server model
    serverCursor: ItemStack | null;
    stateId: number | null; layout: WindowLayout | null;
    properties: Record<number, number>;
    pending: PendingClickView[];
    ghosts: GhostRecord[];                   // active
    divergence: Array<{ key: string; client: ItemStack|null; server: ItemStack|null }>;
    openedAt: number; closedAt: number | null;
  }
  ```

  Closed windows stay queryable until the id is reopened; then the new state
  replaces the old record (events/journal retain history).

- `windows()` — summaries in insertion order:
  `{ id, type, title, open, provisional, slotCount, stateId, pendingCount,
  ghostCount, openedAt, closedAt }`.
- `pending(windowId?)` — active pending only:
  `{ id, windowId, slot, button, mode, stateIdAtSend, sentAt, ageMs, prediction,
  predictionSource }`. Settled clicks are available via events; no
  `pendingHistory` in 0.1.
- `resyncs(windowId?)` — retained history, ascending seq.
- `ghosts(windowId?, {includeResolved})` — active by default; include resolved
  from bounded history on request.
- `stats()`:

  ```ts
  interface AuditStats {
    packets: number; byName: Record<string, number>;
    windowsOpened: number; windowsClosed: number;
    clicksSent: number; byOutcome: Record<PendingOutcome|'pending', number>;
    resyncs: number; byCause: Record<ResyncCause, number>;
    ghostsOpened: number; ghostsResolved: number; diagnostics: number;
  }
  ```

- All results are copies; mutation never affects the audit.

### 8.10 `waitFor` / `waitForEvent`

- `waitFor(predicate)` evaluates immediately; `null`/`undefined` means "not
  matched"; any other value (including `false`, `0`, `''`) resolves.
- No match → registers an internal tick listener; re-evaluates after every
  ingest/settlement/timeout/close/ghost change. Listener removed on resolve.
- Timeout default 10 000 ms → `WaitForTimeoutError`; abort → `AbortError`
  (DOMException when available). Cleanup always.
- `waitForEvent(event, filter?)` resolves on the first matching future emission
  with the same timeout/abort semantics.
- Offline replay is synchronous; `waitFor` is for live or realtime replay.

### 8.11 Error taxonomy

```ts
class WindowAuditError extends Error { code: string; }
class UnsupportedVersionError extends WindowAuditError {}
class ProtocolError extends WindowAuditError {}
class JournalError extends WindowAuditError {}
class JournalReadError extends JournalError { file?: string; line?: number; }
class JournalWriteError extends JournalError {}
class AuditClosedError extends WindowAuditError {}
class WaitForTimeoutError extends WindowAuditError {}
class MutatorError extends WindowAuditError { details?: unknown; }
class ProxyConfigError extends WindowAuditError {}
```

Stable codes, asserted in tests. Library errors never print; CLI renders them.

### 8.12 Determinism, clocks, performance

- IDs are sequence-based (`pc-<seq>`, `rs-<seq>`, `gh-<windowId>-<key>`); no
  randomness in core. Journal IDs are generated by the writer.
- Core never calls `Date.now()` directly; it uses `now()`. `ingestRaw` uses
  `meta.t` when provided, else `now()`.
- Replay advances a virtual clock to each record's `t` and drains deadlines first.
- Packets are processed in `seq` order; ties in `t` break by seq. Non-monotonic seq
  is a strict error.
- Performance targets (Node 22/24, desktop): ≥50k simple packets/s; `snapshot()`
  <1 ms for 100 slots; 1M-packet replay <30 s; 10 windows × 100 slots + 1k
  resyncs <50 MB. Benchmarks in `packages/core/bench`; CI smoke only.
- No per-packet full-window copies: one baseline copy per pending click (`preSlots`
  array of immutable item refs) and streaming diffs. Slot maps are converted to
  sorted arrays in payloads only.

---

## 9. Offline replay

```ts
export interface ReplayOptions {
  version?: string;                 // default from header
  pendingTimeoutMs?: number;        // default 3000
  prediction?: 'packet' | 'off';
  strict?: boolean;                 // default true
  finalize?: 'end' | 'drain';       // default 'end'
  onRecord?: (rec: JournalRecord) => void;
  stopOnError?: boolean;            // default true
}

export interface ReplayResult {
  audit: ReplayAuditFacade;         // queries after completion
  header: JournalHeader;
  recordsProcessed: number;
  markers: Array<{ seq:number; t:number; label:string; data?:unknown }>;
  warnings: JournalWarning[];
  diagnostics: Diagnostic[];
  durationMs: number;               // virtual (last t - first t)
}

export async function replayJournal(path: string, opts?: ReplayOptions): Promise<ReplayResult>;
export function replayRecords(records: JournalRecord[], opts: ReplayOptions & { header: JournalHeader }): ReplayResult;
```

Algorithm:

1. Validate header/records (strict default). Version mismatch → error.
2. Virtual clock: before record `r`, advance to `r.t` and expire deadlines
   `< r.t` in (deadline, seq) order; timeout events get `at = deadline`.
3. Dispatch packets via `ingestRaw` with record `t`/`seq`; markers stored in
   `ReplayResult.markers`; sessions call `open`/`end`.
4. End:
   - `'end'` (default): `audit.end('journal-end')`; active pending → `abandoned`.
     Fixtures that need `timed-out` must include a closing record after
     `lastClick + timeout + 1`, or use `drain`.
   - `'drain'`: advance clock by `pendingTimeoutMs`, then end; pending become
     `timed-out`/`ignored`, deterministic.
5. Replay twice → identical serialized result (CI determinism test).

Honesty rules:

- Journals must be in causal order (proxy taps before forwarding). Reordered
  captures are best-effort; strict flags non-monotonic seq/time.
- The analyzer never synthesizes predictions from server packets; it uses
  journaled `window_click` records. Clientbound-only journals have windows/resyncs
  but no click outcomes (`clicks: []`).
- Expected files are generated once, reviewed/locked, and never updated in CI.

Testkit helpers:

```ts
const result = await replayJournal(fixture);
await expectFixtures(result, expectedJson); // prints field-level diffs
```

---

## 10. CLI inspector

Bin: `window-audit` (`@window-audit/cli`).

### 10.1 Commands

```
window-audit inspect <journal...> [options]
window-audit validate <journal...> [options]
window-audit replay <journal> --host <h> --port <p> --username <name> [options]
window-audit proxy [--config <file>] [options]
window-audit normalize <in> --out <file> [--redact default|strict]
```

`inspect`:

| Flag | Default | Meaning |
| --- | --- | --- |
| `--window <id>` | all | Filter timeline |
| `--json` | false | JSON summary |
| `--jsonl` | false | Events as JSONL |
| `--follow` | false | Tail live journal (200 ms poll) |
| `--prediction <mode>` | packet | `packet` / `off` |
| `--timeout <ms>` | 3000 | Pending timeout |
| `--no-color` | false | Disable ANSI |
| `--show-packets` | false | Include raw packet names |
| `--no-strict` | false | Relax journal validation |

`validate`: strict by default; prints file/line errors; exit 3 on failure.

`replay`: experimental online action replay (`--host/--port/--username/--speed/
--rules/--dry-run`).

`proxy`: config or flags (`--listen`, `--target`, `--version`, `--journal`,
`--rules`, `--recording`, `--redact`).

### 10.2 Human timeline

```
# journal  fixtures/recorded/1.21.1/accepted-single/journal.jsonl
# version  1.21.1 (767)  generator @window-audit/proxy 0.1.0
# range    0.000s .. 4.812s   187 records   0 warnings

[00:00.152] OPEN    #2 chest "Chest" slots=63 state=0
[00:00.154] SLOT    #2 13: empty -> 64x minecraft:stone (server content)
[00:01.204] CLICK   pc-41 #2 slot=13 btn=L mode=0 state=4
            predict 13: 64x stone -> empty, cursor <- 64x stone
[00:01.289] SLOT    #2 13: 64x stone -> empty (server)
[00:01.290] SETTLED pc-41 accepted (state-advance-match, +86ms, medium)
[00:02.010] RESYNC  #2 causes=full-content changed=2 state 5 -> 8
            slot 12: 1x dirt -> empty
            slot 13: 64x stone -> empty
[00:02.012] GHOST   gh-2-slot:14 opened  client=64x stone  server=empty  culprits=pc-41
[00:03.004] GHOST   gh-2-slot:14 resolved (server-sync)
[00:04.812] CLOSE   #2 server-close

# summary  windows=1 clicks=1 accepted=1 resyncs=1 ghosts=1/1 diagnostics=0
```

Rendering:

- Relative timestamps `mm:ss.mmm`; items as `<count>x <namespace:name>` when
  known, else `<count>x item#<id>`; NBT/components as `+nbt` suffix.
- Titles as extracted text, fallback `"<nbt>"`.
- Raw protocol slot indices, no UI-row translation.
- Colors: accepted green, ignored/timeout yellow, resync magenta, ghost cyan;
  `NO_COLOR` respected.
- JSON output: `{ schema:'window-audit.inspect/1', header, warnings, windows,
  pending, resyncs, ghosts, stats, diagnostics }`.

### 10.3 Exit codes

| Code | Meaning |
| --- | --- |
| 0 | success |
| 1 | runtime error |
| 2 | usage error |
| 3 | journal validation failed |
| 4 | fixture assertion failed |

SIGINT during follow/proxy flushes and exits 0. Errors print `error: <message>`;
stacks only with `--verbose`.

## 11. Mutator (`@window-audit/mutator`)

The mutator is the only component allowed to create client clicks. It is used by
the proxy (rules + scripts) and by online replay. It never implements game rules;
it builds protocol-correct clicks and lets the analyzer judge them.

### 11.1 Actions

```ts
export interface MutatorOptions {
  audit: WindowAudit;
  sendToServer: (name: string, data: unknown) => void;
  now?: () => number;
  dryRun?: boolean;
  requireSettled?: boolean;          // refuse while a pending exists in the window
  maxClicksPerSecond?: number;       // default 20; 0 disables
  emitPrediction?: boolean;          // default false; fill changedSlots if true
}

export interface ClickRequest {
  windowId?: number;                 // default: only open container window
  slot: number;                      // 0..slotCount-1 or -999
  button: 0 | 1;
  mode?: 0 | 1 | 2 | 4 | 6;         // default 0
  timeoutMs?: number;                // observation timeout
}

export interface DragRequest {
  windowId?: number;
  button: 'left' | 'right' | 'middle';
  slots: number[];                   // 1..64, distinct, in-window
  timeoutMs?: number;
}

export interface MutatorResult {
  pendingId: string | null;
  windowId: number;
  outcome: PendingOutcome | 'not-settled';
  evidence: SettlementEvidence | null;
  latencyMs: number | null;
  packet: unknown;
}

export class Mutator {
  constructor(opts: MutatorOptions);
  click(req: ClickRequest): Promise<MutatorResult>;
  shiftClick(req: Omit<ClickRequest,'mode'>): Promise<MutatorResult>;
  hotbarSwap(req: Omit<ClickRequest,'mode'|'button'> & { hotbar: 0..8 }): Promise<MutatorResult>;
  drop(req: Omit<ClickRequest,'mode'|'button'> & { all?: boolean }): Promise<MutatorResult>;
  drag(req: DragRequest): Promise<MutatorResult[]>;
  creativeSet(req: { slot: number; item: ItemStack | null }): Promise<MutatorResult>;
  rawClick(packet: RawClickPacket): Promise<MutatorResult>;
  rules(): RuleEngine;
}
```

Execution contract:

1. Resolve `windowId` (must identify exactly one open window unless given),
   validate window open and slot range (`0 ≤ slot < slotCount` or `-999`).
2. Read `stateId = snapshot.stateId ?? 0`. If `requireSettled` and active pending
   exists for that window → `MutatorError('UNRESOLVED_PENDING')`.
3. Build packet:
   ```ts
   {
     windowId, stateId, slot, mouseButton: button, mode,
     changedSlots: emitPrediction ? project(...) : [],
     cursorItem: snapshot.cursor
   }
   ```
   `project` is a best-effort projection using the current client model for modes
   0/2/4 only; modes 1/5/6 send empty `changedSlots` unless the caller provides
   one. This is test tooling; the server is authoritative. (Vanilla servers accept
   empty client predictions.)
4. Register the intent with the analyzer before sending via
   `audit.ingestClick(intent)` (returns `{ pendingId }`); the proxy's own tap is not
   involved for injected packets. This guarantees no race and a deterministic
   pending ID.
5. Send unless `dryRun`; await the matching `clickSettled` up to `timeoutMs`
   (default pending timeout + 1000). Return `not-settled` if the observation window
   expires without changing the analyzer's terminal state.
6. Rate limit with a token bucket per session.

Drag encoding (mode 5):

- start: `{ slot:-999, mouseButton:<mask>, mode:5 }` with mask `1=left`, `2=right`,
  `4=middle`.
- add: one packet per slot, `{ slot, mouseButton:0, mode:5 }`.
- end: `{ slot:-999, mouseButton:0, mode:5 }`.
- All phases use the same current `stateId`; legacy action IDs do not exist.
- **VERIFY** masks and phase shape against recorded 1.20.4/1.21.x drags; the
  analyzer groups phases only for diagnostics. Each phase is registered as a
  separate click intent (as it appears on the wire), so each gets its own pending
  and timeout.

Validation error codes:

```
WINDOW_NOT_OPEN / WINDOW_AMBIGUOUS
SLOT_OUT_OF_RANGE / INVALID_MODE / INVALID_DRAG
UNRESOLVED_PENDING / RATE_LIMITED / NO_TRANSPORT
STALE_STATE (stateId null/negative)
```

### 11.2 Rule engine (shared with proxy)

Rules mutate packets in flight. JSON rules are data; arbitrary functions exist
only in the programmatic API.

```ts
export interface Rule {
  id: string;                       // ^[a-z0-9][a-z0-9-_]*$
  enabled?: boolean;                // default true
  priority?: number;                // default 0, higher first
  match: {
    dir: 'clientbound' | 'serverbound' | '*';
    name: string | string[];
    where?: Condition;
  };
  when?: {
    windowId?: number;
    windowOpen?: boolean;
    pendingCount?: { min?: number; max?: number };
    stateId?: { eq?: number; gte?: number; lte?: number };
    first?: boolean;
    everyNth?: number;
  };
  actions: RuleAction[];
  limit?: number;
  stop?: boolean;
}

export type Condition =
  | { field: string; eq?: unknown; neq?: unknown; gt?: number; gte?: number;
      lt?: number; lte?: number; in?: unknown[]; exists?: boolean; matches?: string }
  | { all: Condition[] } | { any: Condition[] } | { not: Condition };

export type RuleAction =
  | { type: 'drop' }
  | { type: 'delay'; ms: number }
  | { type: 'patch'; set: Array<{ path: string; value: JsonValue }> }
  | { type: 'replace'; value: JsonValue }
  | { type: 'inject'; dir: 'clientbound'|'serverbound'; name: string; data: JsonValue }
  | { type: 'marker'; label: string; data?: JsonValue };
```

Example rules file:

```json
{
  "schema": "window-audit.rules/1",
  "rules": [
    {
      "id": "drop-content",
      "match": { "dir": "clientbound", "name": "window_items",
                 "where": { "windowId": { "eq": 2 } } },
      "when": { "windowOpen": true },
      "actions": [
        { "type": "drop" },
        { "type": "marker", "label": "dropped-content", "data": { "windowId": 2 } }
      ],
      "limit": 1
    },
    {
      "id": "delay-slot-updates",
      "match": { "dir": "clientbound", "name": "set_slot" },
      "actions": [{ "type": "delay", "ms": 250 }],
      "limit": 10
    }
  ]
}
```

Semantics:

- The analyzer and journal always see truth; rules apply after both, before
  forwarding. Delays hold the forwarding queue, not the ingest pipeline.
- Priority desc then file order; `stop:true` ends evaluation; `drop` ends
  forwarding. Counters (`first`, `everyNth`, `limit`) are per session and increment
  only on full matches.
- `patch` paths use `a.b[0].c`; objects are auto-created, array indices must
  exist; paths containing `__proto__`/`constructor`/`prototype` are rejected.
- `replace` keeps the packet name; schema validation is best-effort unless
  `strictRules` dry-runs the serializer.
- `inject` adds a `marker` record (`label:'inject'`) and a `meta.injected` flag.
- JSON conditions support only the listed operators; regexes compile once and are
  capped at 1k chars. No `eval`/`Function`.
- Programmatic rules may add `apply(ctx)`; they are never loaded from JSON.

Apply context: `{ dir, name, data, seq, audit, windowId, snapshot, session, rule,
matchCount }`.

### 11.3 Online replay pipeline (experimental in 0.1)

`window-audit replay` is **action replay**:

1. Read a journal; extract serverbound `window_click` records and clientbound
   open/close landmarks in seq order.
2. Connect to the target server (offline auth default), wait for windows.
3. For each recorded click, compare target window type/slot count and optionally
   `slotsHash` with the recorded pre-click state:
   - strict (default): abort on mismatch.
   - lenient: send if the slot exists; log divergence.
4. Send via `Mutator`, pacing by `--speed` (`1` preserves delays, `0` max rate).
5. Report sent clicks, outcomes, divergences, final snapshots.

Recorded state/action IDs are ignored; the new connection gets new state IDs.
Limitations documented: plugins/recipes/timing differ; this reproduces scenarios,
not server state.

---

## 12. Proxy and recording (`@window-audit/proxy`)

### 12.1 Forwarding model

Use m-c-p's official pattern (`createServer` + `createClient` + manual play packet
forwarding); there is no `createProxyServer` export.

```
srv = mc.createServer({ host, port, version, 'online-mode': false, keepAlive: false })
srv.on('login', client => {
  const target = mc.createClient({ host, port, version, username: client.username,
                                   auth: upstream.auth, keepAlive: false })
  client.on('packet', (data, meta) => {
    if (meta.state !== 'play') return;
    record('serverbound', meta.name, data);
    audit.ingestRaw(meta.name, data, { dir:'serverbound' });
    forwardQueue.push(() => rules.apply(...)).then(pkt => target.write(pkt.name, pkt.data));
  });
  target.on('packet', (data, meta) => {
    if (meta.state !== 'play') return;
    record('clientbound', meta.name, data);
    audit.ingestRaw(meta.name, data, { dir:'clientbound' });
    forwardQueue.push(() => rules.apply(...)).then(pkt => client.write(pkt.name, pkt.data));
  });
});
```

Rules:

- `keepAlive:false` on both legs so keep-alives are forwarded as normal packets;
  dropping them affects peer liveness (documented).
- Login/configuration states are handled by m-c-p per leg; only PLAY packets are
  forwarded/recorded. Both legs must use the same version (no translation).
- Compression is per-leg and automatic.
- One async forwarding chain per direction preserves order; delays/drops affect
  only their packet's position.
- Either side closing/erroring closes the peer once, flushes the journal, ends the
  audit (`connection-end`), and writes session close/error.
- Each client session gets its own `WindowAudit`, `JournalWriter`, rule counters,
  and mutator instance.

### 12.2 Config schema

`window-audit.config.json` (zod-validated; unknown keys rejected):

```jsonc
{
  "$schema": "./schemas/window-audit.config.schema.json",
  "listen": { "host": "127.0.0.1", "port": 25566 },
  "upstream": { "host": "127.0.0.1", "port": 25565, "auth": "offline" },
  "version": "1.21.1",
  "recording": {
    "enabled": true,
    "mode": "containers",
    "path": "journals/",
    "gzip": false,
    "redaction": "default",
    "rotation": { "maxBytes": 67108864, "maxDurationMs": null }
  },
  "inspection": {
    "pendingTimeoutMs": 3000,
    "prediction": "packet",
    "ignoreWindowTypes": []
  },
  "rulesFile": "window-audit.rules.json",
  "mutator": { "script": null },
  "logging": { "level": "info", "pretty": true },
  "safety": {
    "allowRemoteListen": false,
    "maxSessions": 8,
    "journalBufferRecords": 100000
  }
}
```

CLI flags override config; paths resolve relative to the config file.
`upstream.auth` is `offline` or `microsoft`; MSA username from `--username`/env and
the prismarine-auth cache.

### 12.3 Auth modes

| Mode | Listens | Upstream | Client auth | Status |
| --- | --- | --- | --- | --- |
| `offline` (default) | offline | offline, same username | any name | supported |
| `microsoft` | offline | MSA account | any name | supported for testing; upstream sees the bot account |
| `online-client` | online | encryption MITM | real identity | out of scope for 0.1 |

Requesting `online-client` throws a clear unsupported error. The proxy's purpose is
recording/testing, not transparent online service.

### 12.4 Recording behavior

- Header written on the first PLAY packet (or session open if username known);
  `t` origin is session start.
- Taps record **before** rules/forwarding. Containers whitelist per §7.2;
  all-mode is opt-in with PII/size warnings.
- Rotation via `JournalWriter`; shutdown flushes, updates manifest, writes session
  close. Crash leaves a readable prefix; `validate` reports a truncated tail.
- Buffer overflow (`safety.journalBufferRecords`): drop new queued records,
  increment `JOURNAL_BUFFER_OVERFLOW`, write a one-time
  `{type:'marker',label:'journal-overflow'}` when caught up. Never block
  forwarding indefinitely; documentation says recordings under overload are
  incomplete.
- Rule applications add markers; injections are marked, never packet records.

### 12.5 Session orchestration

- Per-session state machine: `connecting → login → play → closing → closed`.
- `WindowAudit` is created when the upstream reaches PLAY; `Mutator` right after,
  with `sendToServer = target.write`.
- Mutator script API:

  ```js
  // window-audit.mutator.mjs
  export default function setup({ mutator, audit, log, config }) {
    audit.on('windowOpen', async (e) => {
      if (e.windowId !== 2) return;
      log.info('running chest scenario');
      // sequential actions; do not overlap by default
    });
  }
  ```

  Scripts are arbitrary code (warned); exceptions fail the session, journal a
  session error, and log the stack.
- Safety: rate limits and `maxSessions` prevent runaway scripts.

### 12.6 Security

- Default bind loopback; non-loopback requires `safety.allowRemoteListen` plus a
  loud warning.
- No credentials in config/journal; MSA tokens in prismarine-auth cache. Redaction
  is on by default. No secrets in committed fixtures.
- JSON rules can't execute code; mutator scripts can — trust model documented.
- README disclaimer: testing tool, only use on servers you own/administer.

## 13. Testing strategy

### 13.1 Test layers

| Layer | Tool | Scope | Runs |
| --- | --- | --- | --- |
| Unit | Vitest | capabilities, item codec, layout, pending queue, settlement, prediction application, rules | every PR |
| Golden replay | Vitest + testkit | every fixture: final state, click outcomes, resyncs, ghosts | every PR |
| Property | fast-check | randomized content/click/time sequences and invariants | every PR |
| Journal fuzz | Vitest | truncated lines, wrong schema, bad seq/time, gzip corruption | every PR |
| CLI snapshot | Vitest | `inspect --no-color` output and `--json` shape | every PR |
| Build smoke | Node | `require()` + `import()` from built dist, CLI `--help` | every PR |
| Docker integration | Vitest + compose | real Paper servers + recorder | nightly/manual |
| Online replay smoke | Vitest | replay a 1.21.1 fixture against Paper (nightly) | nightly |

Coverage targets: `core` ≥90% lines/branches; `protocol` ≥85%; `journal` ≥90%;
`mutator`/`proxy` ≥80%; overall ≥85%. Do not chase 100% on branches that only
guard impossible protocol states.

### 13.2 Unit test matrix (minimum)

`protocol`:

- capabilities for 1.20.4/1.21.1/1.21.4 and at least 1.20.6/1.21.11: `mode`,
  `hasCarriedItem`, `hasChangedSlots`, `titleKind`, `windowTypeKind`, `itemShape`.
- version <1.20 throws `UnsupportedVersionError`; unknown version throws.
- item canonicalization: empty forms, 1.20.4 NBT, 1.20.5+ components, equality and
  fingerprint stability across key order.
- layout resolution: chest 27, chest 54, player inventory, crafting table,
  furnace, unknown type; fallback table; slot count mismatch handling.
- title extraction: JSON string, simple NBT text, styled component, garbage.
- malformed packet → diagnostic or strict throw.

`journal`:

- header validation; schema major rejection; unknown fields preserved.
- codec round-trip: buffers, bigints, nested NBT, `$b64` collision behavior.
- seq/time monotonicity; lenient vs strict; truncated tail.
- rotation by bytes and duration; manifest chain; header continuity id.
- redaction levels (hosts, usernames, marker data, truncation).
- gzip round-trip; corrupt gzip yields `JournalReadError` with file/line.
- writer backpressure/overflow marker (simulated slow stream).

`core`:

- state IDs: initialization baseline, +1, jump, backwards, equal ID, anomaly
  adoption, `STALE_CLICK_STATE`.
- pending creation: packet prediction applied to client model only; empty
  prediction; `prediction:'off'`; pending ID `pc-<seq>`.
- settlement: full-content match/revert/partial (divergence evidence), slot match/
  revert/unrelated, no settlement without state advance, multiple in-flight.
- timeouts: `ignored` for empty, `timed-out` otherwise, late evidence appended.
- lifecycle: window 0, open/close/replace, content before open, session end,
  pending abandoned, ghosts resolved.
- events: payload shapes, ordering, frozen, listener isolation.
- queries: copies, closed windows, histories, stats counters.
- waitFor: immediate match, match after tick, timeout, abort, cleanup.
- determinism: same fixture twice identical; seq-based IDs.

`mutator`:

- packet building (stateId from snapshot, cursorItem, empty changedSlots);
- drag phase expansion; validation codes; rate limit; dry run; settlement wait.
- rule conditions (`all`/`any`/`not`, gt/in/exists/regex), priorities, limit/
  first/everyNth, stop, patch paths, replace, inject markers, prototype pollution
  rejection.

`proxy`:

- config schema validation; flag overrides; path resolution; auth mode errors.
- forwarding order with delayed rules; close propagation; recording filter;
  journal header/session records; overflow diagnostics.
- two concurrent sessions isolated.

### 13.3 Golden fixture assertions

A fixture passes when:

1. Header parses and `minecraftVersion` matches the folder.
2. Replay produces expected final windows (open flags, slot hashes, cursor hashes,
   state IDs, active ghosts).
3. Click outcomes/evidence match in order; IDs match (`pc-<seq>`).
4. Resync records match on window, causes (order-insensitive set + primary),
   changed slot indices, state before/after.
5. Ghosts opened/resolved match on key, culprit IDs, resolution reason.
6. No unexpected diagnostics; expected warnings are listed explicitly.
7. Replay twice → identical serialized result.

Expected files are generated once by `UPDATE_EXPECTED=1 pnpm test` **only** for new
fixtures, then reviewed in the PR. CI never updates them. Failures print a
field-level diff (`window 2 slot 13: expected 64x minecraft:stone, got null`).

### 13.4 Synthetic fixture builder

`@window-audit/testkit` exposes a chainable builder that emits valid journal lines
using capabilities for the target version:

```ts
const j = journalFor('1.21.1')
  .header({ username: 'FixtureBot' })
  .openWindow({ windowId: 2, type: 'minecraft:generic_9x6', title: 'Chest' })
  .content({ windowId: 2, stateId: 0, slots: slots({ 13: stone(64) }) })
  .click({ windowId: 2, slot: 13, button: 0, mode: 0,
           changedSlots: [{ location: 13, item: null }],
           cursorItem: stone(64) })
  .content({ windowId: 2, stateId: 1, slots: slots({ 13: null }),
             cursor: stone(64) })
  .end();
```

Builder rules:

- Timestamps explicit (`at(ms)`), default +100 ms; `seq` deterministic.
- Items given canonically and converted to the version-specific raw shape
  (`itemId/itemCount/nbt` for 1.20.4, components for 1.20.5+).
- The builder fills only fields that exist in that version and is verified against
  m-c-p serializers in a dry-run test.
- Recorded fixtures are never rewritten by the builder; `normalize` is explicit.

### 13.5 Docker integration harness

`docker-compose.test.yml` services (pinned image digests):

| Service | Server | Port | Java | Fixture label |
| --- | --- | --- | --- | --- |
| `mc-1-20-4` | Paper 1.20.4 | 25574 | 17 | 1.20.4 |
| `mc-1-21-1` | Paper 1.21.1 | 25575 | 21 | 1.21.1 |
| `mc-1-21-4` | Paper 1.21.4 | 25576 | 21 | 1.21.4 |

Common env: `EULA=TRUE`, `ONLINE_MODE=FALSE`, `TYPE=PAPER`, `MEMORY=1G`,
`LEVEL_TYPE=FLAT`, `GENERATE_STRUCTURES=false`, `SEED=windowaudit`,
`SPAWN_PROTECTION=0`, `ENFORCE_WHITELIST=false`, `VIEW_DISTANCE=4`,
`SIMULATION_DISTANCE=4`, `DIFFICULTY=peaceful`, `ENABLE_RCON=false`.

Recorder (`scripts/record-fixtures.ts`):

1. Start server; wait for "Done" via log polling (bounded, retry 3× / 60 s).
2. Start our proxy (containers mode) pointing at it, journal into a temp dir.
3. Connect a bot (mineflayer dev dependency) through the proxy:
   - `/setblock ~ ~ ~ chest`, `/give` known items, open container.
   - Scripted clicks via `bot.clickWindow` (or direct protocol writes for drags)
     with fixed delays (120 ms), no movement.
   - Close, disconnect.
4. Stop proxy/server, copy journal to `fixtures/recorded/<version>/<scenario>/`,
   apply redaction, write `meta.json` (server build/digest), generate
   `expected.json` for review.
5. Scenarios are declarative (`scripts/scenarios/*.ts`), one per behavior.

Determinism/flakiness:

- Fixed seed, chest at `(0,100,0)`, pinned spawn.
- Containers-only recording removes world/entity noise.
- Docker unavailable → integration skips (never fails PRs).
- Nightly uploads journals/expected on failure (7-day artifacts).

### 13.6 Property-based invariants

Generate random valid sequences of open/content/set_slot/property/click/time/close
for a small window and assert:

- `slotCount` changes only via content resizing, with a diagnostic.
- Every click settles exactly once, no later than `timeout + 1` virtual ms.
- `accepted` never carries `no-evidence`; `full-content-match` implies high
  confidence.
- Resync causes are consistent with state deltas and diffs (backwards ⇒ `≤`,
  jump ⇒ `>1`, full-content ⇒ non-empty diff).
- Active ghost set equals recomputed divergence minus explained pending (internal
  oracle).
- Replaying the same sequence twice yields identical summaries.
- For scripts that never drop, total item count within the window is conserved.

### 13.7 Manual QA checklist (release)

- [ ] `pnpm install && pnpm build && pnpm test` on Windows + Linux (CI Linux;
      maintainer Windows).
- [ ] CLI inspect of each fixture is readable; no ANSI when redirected.
- [ ] Real 1.21.1 client through the proxy records a valid chest journal.
- [ ] Rule drop/delay/patch demo works against local Paper.
- [ ] README quickstart works verbatim in a clean temp dir.
- [ ] No secrets, IPs, or usernames in committed fixtures/logs.

---

## 14. CI, publishing, repo setup

### 14.1 GitHub repository

Repo (default assumption): `johnpauladattu2/window-audit`, **public**, MIT.
`gh` is not installed, so publishing uses the GitHub API/tooling available to the
agent (or `git push` with the user's credentials).

1. `git init -b main`; `.gitignore` (node_modules, dist, coverage, journals,
   `.env`, fixtures/temp); `.gitattributes` LF.
2. Commit scaffold (`chore: initial scaffold`), create repo, push.
3. Settings: description "Semantic Minecraft container-window analyzer, journal
   recorder and inspector"; topics `minecraft`, `minecraft-protocol`,
   `mineflayer`, `protocol`, `inventory`, `analysis`, `typescript`; squash-merge
   only; delete branches on merge; wiki/projects off.
4. Branch protection on `main`: require CI; 1 review for external contributions
   (solo maintainer may bypass; documented).
5. Release: annotated tag `v0.1.0`, GitHub Release with notes and build artifacts.

### 14.2 GitHub Actions

`ci.yml`:

```yaml
on: [push, pull_request]
jobs:
  test:
    strategy:
      matrix: { os: [ubuntu-latest, windows-latest], node: [22, 24] }
    steps:
      - checkout
      - pnpm/action-setup@v4 (version 9)
      - actions/setup-node@v4 (node-version, cache pnpm)
      - pnpm install --frozen-lockfile
      - pnpm lint
      - pnpm typecheck
      - pnpm test -- --coverage
      - pnpm build
      - node packages/cli/dist/index.js --help
      - node -e "require('./packages/core/dist/index.cjs')"
      - node --input-type=module -e "import('./packages/core/dist/index.js')"
```

`integration.yml`: nightly cron + `workflow_dispatch`; `docker compose up --wait`
servers; `pnpm test:integration`; upload artifacts on failure. PRs skip Docker.

`release.yml`: on tag `v*`; install/build/test, create GitHub Release with
generated notes, attach `dist` tarballs. npm publishing disabled by default; when
enabled (open question), use `NPM_TOKEN` + `--provenance` for `@window-audit/*`.

### 14.3 README requirements

1. Name + one-paragraph pitch + badges (CI, license, npm if published).
2. **What it is / is not** (analyzer; no dupe logic; testing tool disclaimer).
3. Feature list mirroring the brief.
4. Quickstart: install (Node ≥22), inspect bundled fixture, 20-line programmatic
   example, proxy demo.
5. Version matrix (§6.1) with fixture-verified stars; explicit 1.20+ requirement.
6. Journal schema summary + link to `docs/journal-schema.md`.
7. API reference: methods, events, payloads, outcome table, ghost definition.
8. Mutator/rules reference + security warning.
9. Proxy config reference + auth mode table.
10. CLI reference with examples and exit codes.
11. Fixtures/testing: replay, recordings, Docker harness.
12. Limitations: no explicit modern rejection, inference confidence, no online
    clients, action replay best-effort, registry layout caveats.
13. Contributing, license, acknowledgements (PrismarineJS).

Also: `CONTRIBUTING.md`, `CODE_OF_CONDUCT.md`, `SECURITY.md`, `CHANGELOG.md`
(Keep a Changelog), `docs/ADR/*.md`.

### 14.4 Versioning

- Pre-1.0: `0.x.y`; breaking changes bump minor.
- All public packages share one version; `scripts/version.mjs` updates
  package.json files + changelog links.
- Release checklist: fixtures green, nightly green, README reviewed, `npm pack
  --dry-run` per package, tag, release notes, optional npm publish.
- Post-1.0: Changesets.

---

## 15. Milestones and timeline

One focused implementer; estimates in working days including tests. Each milestone
ends with a PR, green CI, and a demo artifact.

| Milestone | Days | Deliverable | Exit criteria |
| --- | --- | --- | --- |
| **M0 — Scaffold** | 0.5 | Monorepo, strict TS, Biome, Vitest, CI skeleton, LICENSE, README stub, ADR-0001 | all scripts green; repo pushed |
| **M1 — Protocol + journal** | 1.5 | capabilities, packet adapter, item codec, layout, titles, journal reader/writer/rotation/redaction/codec | capability tests for 1.20.4/1.21.1/1.21.4; journal round-trip incl. gzip/rotation/redaction; VERIFY log complete |
| **M2 — Core windows + state** | 1.5 | window state, lifecycle, state IDs, content/set_slot/property, resync causes + diffs, events/queries skeleton | synthetic fixtures for open/content/jump/backwards/full/forced/replace/content-before-open green |
| **M3 — Pending + settlement** | 2 | pending queue, deadlines, packet predictions, full/slot settlement, timeouts, outcomes/evidence | accepted/ignored/timed-out/resynced/multi-pending/stale fixtures green for all targets |
| **M4 — Ghosts + waits + stats** | 1 | ghost lifecycle, divergence recompute, waitFor/waitForEvent, stats/diagnostics polish | ghost slot/cursor open/resolve fixtures; property tests; listener isolation |
| **M5 — Replay + CLI** | 1.5 | offline replay (virtual clock), replay result, `inspect`/`validate`, timeline render, JSON output | every fixture inspectable; CLI snapshots; deterministic double replay |
| **M6 — Mutator + proxy + recorder** | 2.5 | mutator actions/rules, proxy config/forwarding/auth, recording, Docker harness, first recorded fixtures | 1.21.1 client through proxy to Paper; journal valid; rule demo |
| **M7 — Docs + release** | 2 | full README/docs, nightly green, 0.1.0, GitHub release | acceptance checklist §18 passes; `v0.1.0` tagged |

**Total:** ~12.5 working days full scope. Analyzer-only preview
(`v0.1.0-alpha.1`) is achievable after M5 (~8 days); proxy/mutator could ship as
`0.2.0` if a faster first release is preferred (§17).

Critical path: M1 → M2 → M3 → M4 → M5. M6 can start once M3 stabilizes (mutator
needs snapshots; proxy needs journal).

---

## 16. Risks and mitigations

| Risk | Likelihood | Impact | Mitigation |
| --- | --- | --- | --- |
| Modern click inference wrong for plugin servers (no acks exist) | High | High | conservative evidence/confidence model; fixture-verify against Paper; expose `lateEvidence`; document that `accepted` is inferential |
| State ID behaviour differs (initial value, equal IDs, resets) | Medium | High | VERIFY with recorded fixtures; baseline adoption; anomalies recorded not fatal; expected files encode observed behaviour |
| 1.20.5+ registry window types break layout resolution | Medium | Medium | derive layouts from `mcData.windows` + slot-count fallback; layout-dependent mutator validation; fixtures for 1.21.4 |
| Client prediction (`changedSlots`) missing/empty in some clients/plugins | Medium | Medium | treat as empty prediction; `ignored` on timeout; `prediction:'off'` mode; never guess in state mode |
| minecraft-data packet shapes drift in future versions | Medium | Medium | capability introspection, not hardcoded paths; supported matrix gated; warn on compatible-only versions |
| Journal volume/PII | Low | Medium | containers mode default; rotation; redaction; docs warning |
| Buffer overflow drops records | Low | Medium | bounded queue + explicit marker/diagnostic; never silent |
| Docker integration flaky/slow | High | Low | nightly only; retries; artifacts; synthetic fixtures are the PR gate |
| Scope creep (proxy/mutator/online auth/replay) | High | High | milestone gating; core-first release option; online clients out of scope |
| npm scope unavailable | Medium | Low | GitHub-only 0.1; rename unscoped if npm desired |
| Windows path/CRLF issues | Low | Low | Windows CI; LF via `.gitattributes`; `node:path` |

---

## 17. Open questions for the user

Defaults chosen; the plan proceeds with them unless changed.

1. **GitHub owner/name/visibility.** Default: `johnpauladattu2/window-audit`,
   public.
2. **First-release scope.** Default: full plan including proxy + mutator at
   `v0.1.0` (M0–M7). Faster option: core+journal+CLI `v0.1.0` after M5, proxy and
   mutator as `v0.2.0`.
3. **npm publishing.** Default: GitHub only for 0.1. If npm: is the
   `@window-audit` scope available, or should packages be unscoped
   (`window-audit-core`, …)?
4. **Recording servers.** Default: Paper via Docker (1.20.4, 1.21.1, 1.21.4),
   offline mode, no credentials. Any specific server/plugins to exercise?
5. **Online-mode clients.** Default: out of scope; only upstream Microsoft auth.
6. **Mutator script language.** Default: plain `.mjs` scripts; TS scripts require
   `tsx` in dev only. Fine?

---

## 18. Acceptance checklist (traceability to the brief)

- [ ] Window map with ID, type, title, slot count, slot ranges, slots, cursor —
      §6.5, §8.2, `snapshot()`.
- [ ] State ID tracking (1.20+), anomalies, click-time state comparison — §8.3.
- [ ] Pending-click queue with predicted changed slots, timestamp, timeout,
      outcome — §8.4.
- [ ] Resync detection: full content, state jumps/backwards, forced sync,
      before/after diff — §8.6.
- [ ] Ghost-item detection + resolution — §8.7.
- [ ] Events `windowOpen`, `windowClose`, `slotUpdate`, `clickSent`,
      `clickSettled`, `resync`, `ghost` — §8.8.
- [ ] Queries `snapshot(id)`, `windows()`, `pending()`, `resyncs()`, `ghosts()`,
      `waitFor(condition)` — §8.9, §8.10.
- [ ] Optional CLI inspector timeline — §10.
- [ ] Fixture tests for 1.20.4, 1.21.1, 1.21.4 — §13.
- [ ] No packet sending in core; no game-specific dupe logic — §2, §5.
- [ ] Version-aware state-ID behavior; <1.20 rejected — §6.1, §8.3.
- [ ] Journal schema, mutator API, proxy/rules, Docker/CI/README/license — §7,
      §11, §12, §13, §14.
- [ ] Acceptance: exact slot/cursor reconstruction and
      accepted/ignored/timed-out/resynced classification — §13.3, §13.4.

---

## Appendix A — Worked protocol walkthroughs

### A.1 Accepted click with full-content match (1.21.1)

```
server → open_window { windowId:2, inventoryType:..., windowTitle:<nbt "Chest"> }
server → window_items { windowId:2, stateId:0, items:[... 63 slots ...],
                        carriedItem: empty }
client → window_click { windowId:2, stateId:0, slot:13, mouseButton:0, mode:0,
                        changedSlots:[{ location:13, item: empty }],
                        cursorItem: stone(64) }
analyzer: pending pc-41; client slot 13 = empty, cursor = stone(64)
server → window_items { windowId:2, stateId:1, items:[... slot 13 empty ...],
                        carriedItem: stone(64) }
analyzer: causes none (delta 1);
          match on slot 13 + cursor → pc-41 accepted
          (full-content-match, high); no ghost
```

### A.2 Reverted click → resynced (1.20.4)

```
client → window_click { stateId:4, slot:12, ..., changedSlots:[12 -> empty],
                        cursorItem: stone(64) }
analyzer: client slot 12 empty; pending pc-52
server → window_items { stateId:8, items:[... slot 12 still stone ...],
                        carriedItem: empty }
analyzer: causes ['state-id-jump','full-content']; state 4 -> 8;
          prediction reverted → pc-52 resynced (full-content-revert, high)
          client model overwritten → no ghost
```

### A.3 Ghost persistence and resolution (1.21.4)

```
client → window_click { stateId:8, slot:12, changedSlots:[12 -> empty], ... }
analyzer: client slot 12 empty; pending pc-60
(server ignores; sends nothing; state stays 8)
timeout 3000 ms → pc-60 timed-out; client slot 12 empty vs server stone,
  no pending explains it → ghost gh-2-slot:12 opened
server → set_slot { stateId:9, slot:12, item: stone(64) }
analyzer: client overwritten → ghost resolved (server-sync)
```

### A.4 Forced sync (1.21.1)

```
server → window_items { stateId:12, items:<identical to server model>,
                        carriedItem:<identical> }
analyzer: causes ['forced-sync'] (empty diff); resync record with changedCount 0;
          no slotUpdate events; pending unaffected
```

## Appendix B — Minimal journal example (1.20.4)

```jsonl
{"type":"header","schema":"window-audit.journal/1","journalId":"8c2f...","createdAt":"2026-12-10T12:00:00.000Z","minecraftVersion":"1.20.4","requestedVersion":"1.20.4","protocolVersion":765,"generator":{"name":"@window-audit/testkit","version":"0.1.0"},"direction":"both","recording":"containers","connection":{"remote":null,"local":null,"username":"FixtureBot"},"redaction":{"level":"none","fields":[]},"time":{"unit":"ms","origin":"session-start","epochMs":null},"rotation":{"enabled":false,"sequence":1,"maxBytes":null,"maxDurationMs":null},"previousJournalId":null,"notes":null}
{"type":"session","seq":1,"t":0,"action":"open"}
{"type":"packet","seq":2,"t":100,"dir":"clientbound","name":"open_window","data":{"windowId":2,"inventoryType":2,"windowTitle":{"type":"compound","name":"","value":{"text":{"type":"string","value":"Chest"}}}}}
{"type":"packet","seq":3,"t":110,"dir":"clientbound","name":"window_items","data":{"windowId":2,"stateId":0,"items":[{"itemId":1,"itemCount":64}],"carriedItem":{"itemId":0,"itemCount":0}}}
{"type":"packet","seq":4,"t":200,"dir":"serverbound","name":"window_click","data":{"windowId":2,"stateId":0,"slot":0,"mouseButton":0,"mode":0,"changedSlots":[{"location":0,"item":{"itemId":0,"itemCount":0}}],"cursorItem":{"itemId":1,"itemCount":64}}}
{"type":"packet","seq":5,"t":260,"dir":"clientbound","name":"window_items","data":{"windowId":2,"stateId":1,"items":[{"itemId":0,"itemCount":0}],"carriedItem":{"itemId":1,"itemCount":64}}}
{"type":"session","seq":6,"t":300,"action":"close","data":{"reason":"test"}}
```

## Appendix C — Glossary

| Term | Meaning |
| --- | --- |
| Server model | Last authoritative window content from clientbound packets |
| Client model | What a vanilla client displays after applying its click predictions |
| Pending click | A serverbound click not yet terminally classified |
| Settlement | Assigning a terminal outcome + evidence to a pending click |
| Resync | Authoritative re-establishment of content (full or state anomaly) |
| Ghost | Unexplained client/server divergence for a slot or cursor |
| State ID | Per-window monotonic integer (1.17.1+); resets on open; no explicit ack |
| Prediction | The client's own `changedSlots`/`cursorItem` from `window_click` |
| Container window | Any non-player window (chest, furnace, crafting, hopper, …) |

## Appendix D — References used for this plan

- minecraft-data packet schemas (master, fetched 2026-12-10) for 1.8/1.16.2/
  1.17.1/1.20.3/1.20.5/1.21.1 (used to establish that 1.17.1+ has `stateId`,
  `changedSlots`, `carriedItem`, and that no `transaction` packet exists in 1.20+).
- `minecraft-protocol` 1.68.0: Node ≥22, exports `createServer`/`createClient`,
  no `createProxyServer`; official proxy example forwards play packets manually.
- `prismarine-windows` for layout fields and click semantics.
- Minecraft Wiki Java Edition protocol page for packet naming context
  (minecraft-data names take precedence in code).

---

*End of plan.*

