# @window-audit/protocol

Pure adapter layer for Minecraft **1.20+** container windows. It turns raw
`minecraft-protocol` packet payloads into semantic records, canonicalizes item
stacks, resolves window layouts, and extracts title text.

No packet transport, no state tracking, no `minecraft-protocol` dependency.

## Supported versions

Versions below 1.20 (protocol < `SUPPORTED_MIN_PROTOCOL` = 763) throw
`UnsupportedVersionError`. Any 1.20+ version that minecraft-data resolves and
that exposes the state-ID packet shape is accepted. The fixture-gated versions
are exported as `FIXTURE_VERSIONS`: `1.20.4`, `1.21.1`, `1.21.4`.

| Version | Protocol | Title | Items           | Menu type |
| ------- | -------- | ----- | --------------- | --------- |
| 1.20.4  | 765      | NBT   | id/count/NBT    | varint    |
| 1.21.1  | 767      | NBT   | id/count/components | registry |
| 1.21.4  | 769      | NBT   | id/count/components | registry |

`titleKind` switches to `nbt` at protocol 765 (1.20.3), and `itemShape` /
`windowTypeKind` switch to `components` / `registry` at protocol 766 (1.20.5).

## API

```ts
import {
  resolveCapabilities,
  isSupportedVersion,
  canonicalizeItem,
  itemsEqual,
  itemFingerprint,
  snapshotHash,
  resolveLayout,
  extractTitleText,
  normalizePacket,
  ProtocolError,
  UnsupportedVersionError,
} from '@window-audit/protocol';

const cap = resolveCapabilities('1.21.4'); // frozen, cached
const lay = resolveLayout(cap, 2);         // generic 9x3
const rec = normalizePacket(cap, 'clientbound', 'window_items', rawPacketData);
```

- `resolveCapabilities(version)` / `isSupportedVersion(version)` — capability
  detection through minecraft-data (packet names, state-ID fields, title/item
  kind). Frozen objects are cached per requested version.
- `canonicalizeItem(raw)` — `{ id, count, nbt?, components? }` or `null` for an
  empty slot. Handles the 1.20.4 `{ present, itemId, itemCount, nbtData }`
  shape and the 1.20.5+ `{ itemCount, itemId, components, removeComponents }`
  shape.
- `itemsEqual(a, b)` — exact comparison of id, count, nbt, components.
- `itemFingerprint(item)` / `snapshotHash(slots, cursor)` — SHA-256 hex of
  stable JSON (sorted keys, buffers as `{ "$b64": ... }`).
- `resolveLayout(cap, type, slotCountHint?)` — `WindowLayout` from
  prismarine-windows for a numeric menu/registry id, menu name, or `-1` for the
  player inventory. Unknown types need a container slot hint; otherwise
  `null`.
- `extractTitleText(raw)` — best-effort JSON/NBT chat-component text; `null`
  for malformed or text-free titles, never throws.
- `normalizePacket(cap, dir, name, data)` — semantic record for `open_window`,
  `close_window`, `window_items`, `set_slot`, `craft_progress_bar`,
  `window_click`, `set_creative_slot`. Unknown packets and wrong-direction
  names return `null`; malformed payloads throw
  `ProtocolError('MALFORMED_PACKET')`.

## Verified protocol notes

- minecraft-data packet names are stable: `open_window`, `close_window`,
  `window_items`, `set_slot`, `craft_progress_bar`, `window_click`,
  `set_creative_slot`.
- `open_window` carries `windowId`, `inventoryType`, `windowTitle`; the title
  is JSON before 1.20.3 and anonymous NBT from 1.20.3.
- `window_items` carries `windowId`, `stateId`, `items[]`, `carriedItem`.
  `set_slot` carries `windowId`, `stateId`, `slot`, `item`.
- `set_slot.slot === -1` targets the cursor; `window_click` uses
  `changedSlots[].location === -1` for the cursor and also sends `cursorItem`.
- On 1.21.5+, click slots are `option<HashedSlot>`. An empty option decodes as
  `undefined`, which canonical suite/1 JSON omits from objects; the normalizer
  maps an omitted hashed `changedSlots[].item` or `cursorItem` to `null`.
  Full-item-era packets still require both fields.
- 1.20.4 empty slots are `{ present: false }`; 1.20.5+ empty slots are
  `{ itemCount: 0 }`.
- 1.20.4 NBT lives in `nbtData`; 1.20.5+ components are `components` plus
  `removeComponents` (stored as exact stable JSON, removed entries included).
- Menu ids come from prismarine-windows: `2` = generic 9x3, `5` = generic 9x6,
  `12` = crafting table, `14` = furnace, `-1` = player inventory. Do not
  hardcode these in callers; resolve once and cache.
