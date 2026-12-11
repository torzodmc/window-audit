# Protocol notes (verified)

Verified against `minecraft-data` master (2026-12-10) and
`minecraft-protocol` 1.68.0 for 1.20.4 (765), 1.21.1 (767) and 1.21.4 (769).

## Packet names

`minecraft-data` uses stable names across the supported range:

| Semantic | Packet | Direction |
| --- | --- | --- |
| Open window | `open_window` | clientbound |
| Close window | `close_window` | clientbound |
| Full content | `window_items` | clientbound |
| Single slot | `set_slot` | clientbound |
| Property | `craft_progress_bar` | clientbound |
| Click | `window_click` | serverbound |
| Creative slot | `set_creative_slot` | serverbound |

The wiki's newer names (`container_set_content`, `container_set_slot`, …) are
aliases; code uses `minecraft-data` names.

## Fields

- `open_window`: `windowId`, `inventoryType` (numeric menu type), `windowTitle`.
  No `stateId` and no slot count on 1.20+.
- `window_items`: `windowId`, `stateId`, `items[]`, `carriedItem`.
- `set_slot`: `windowId`, `stateId`, `slot` (`-1` = cursor), `item`.
- `window_click`: `windowId`, `stateId`, `slot`, `mouseButton`, `mode`,
  `changedSlots[{location,item}]` (`location -1` = cursor), `cursorItem`.
- `craft_progress_bar`: `windowId`, `property`, `value`.
- There is no clientbound `transaction`/confirm packet on 1.20+.

## Item shapes

- 1.20.4 (protocol 765): `{ present: boolean, itemId?, itemCount?, nbtData? }`;
  empty is `{ present: false }`.
- 1.20.5+ (protocol 766+): `{ itemCount, itemId?, addedComponentCount?,
  removedComponentCount?, components?, removeComponents? }`; empty is
  `{ itemCount: 0 }`.

Canonical items keep `count`, `id`, and either stable-JSON NBT or components.
Components include removed components so equality is exact.

## Titles

- 1.20–1.20.2: JSON chat component string.
- 1.20.3+: anonymous NBT. `extractTitleText` walks `text`/`extra` with a depth
  limit and never throws.

## Layouts

`prismarine-windows@2.10.0` accepts numeric menu types and returns slot counts
and ranges:

| Numeric type | Window | Slots |
| --- | --- | --- |
| `-1` | player inventory | 46 |
| `2` | generic 9x3 | 63 |
| `5` | generic 9x6 | 90 |
| `13` | furnace | 39 |
| `12` | crafting table | 46 |

Ranges are 0-based; `inventoryEnd` is exclusive. Unknown types return `null`
and the model still tracks slots from `window_items`.

## State IDs

- `open_window` has no state ID; the analyzer starts at `0`.
- First content adopts the server's state ID as baseline.
- `state-id-jump`: delta > 1.
- `state-id-backwards`: delta < 0, or delta == 0 for a full `window_items`
  re-send.
- Consecutive `set_slot` packets may share a state ID within one click batch;
  equal IDs are not treated as backwards for slot updates.
- Clicks carry the state ID they were built against. A mismatch is diagnosed as
  `STALE_CLICK_STATE` but never dropped.

## Settlement evidence

Modern servers send no ack. The analyzer classifies a click only from content
that actually arrived:

1. Full content exactly matches the prediction → `accepted` / high.
2. Full content restores the pre-click values → `resynced` / high.
3. A slot update matches the prediction → `accepted` / medium.
4. A slot update restores the pre-click value → `resynced` / medium.
5. No evidence by the deadline → `ignored` (empty prediction) or `timed-out`.

A server refusal is therefore a revert or silence, never a `rejected` outcome.

## Libraries

- `minecraft-protocol` exports `createServer`/`createClient`; there is no
  `createProxyServer`. Its proxy example forwards PLAY packets manually.
- Node >= 22 is required (m-c-p 1.68.0).
- `minecraft-data("1.20.4")` resolves the 1.20.4 data set; never compare folder
  names to requested versions.
