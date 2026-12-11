# Rules schema (`window-audit.rules/1`)

Rules mutate packets **in flight**. The journal and analyzer always see the
original packet; rules run afterwards and only affect what is forwarded.

```json
{
  "schema": "window-audit.rules/1",
  "rules": [
    {
      "id": "drop-first-content",
      "enabled": true,
      "priority": 10,
      "match": {
        "dir": "clientbound",
        "name": "window_items",
        "where": { "windowId": { "eq": 2 } }
      },
      "when": { "windowOpen": true },
      "actions": [
        { "type": "drop" },
        { "type": "marker", "label": "dropped-content", "data": { "windowId": 2 } }
      ],
      "limit": 1,
      "stop": true
    }
  ]
}
```

## Rule

| Field | Meaning |
| --- | --- |
| `id` | Unique, `^[a-z0-9][a-z0-9-_]*$` |
| `enabled` | Default `true` |
| `priority` | Higher first; ties by file order |
| `match.dir` | `clientbound`, `serverbound`, `*` |
| `match.name` | Packet name or list of names |
| `match.where` | Optional condition tree |
| `when` | Optional analyzer-state guards |
| `actions` | One or more actions (in order) |
| `limit` | Max matches per session |
| `stop` | Stop evaluating later rules for this packet |

`when` guards: `windowId`, `windowOpen`, `pendingCount:{min,max}`,
`stateId:{eq,gte,lte}`, `first`, `everyNth`.

## Conditions

```jsonc
{ "field": "windowId", "eq": 2 }
{ "all": [ { "field": "stateId", "gte": 4 }, { "field": "windowId", "eq": 2 } ] }
{ "any": [ ... ] }
{ "not": { ... } }
```

Operators: `eq`, `neq`, `gt`, `gte`, `lt`, `lte`, `in`, `exists`, `matches`
(regex, max 1024 chars). Dot paths are allowed (`connection.username`). No
prototype paths.

## Actions

| Action | Effect |
| --- | --- |
| `{ "type": "drop" }` | Do not forward the packet |
| `{ "type": "delay", "ms": 250 }` | Hold forwarding for `ms` |
| `{ "type": "patch", "set": [{ "path": "a.b[0]", "value": 1 }] }` | Patch fields |
| `{ "type": "replace", "value": {…} }` | Replace the whole packet body |
| `{ "type": "inject", "dir": "clientbound", "name": "...", "data": {…} }` | Send an extra packet |
| `{ "type": "marker", "label": "…", "data": {…} }` | Journal annotation only |

`patch` creates missing object containers; array indices must already exist.
Forbidden path segments: `__proto__`, `constructor`, `prototype`. `replace`
keeps the packet name. Injected packets get a `meta.injected` flag and an
`inject` marker; they are not journaled as real packets.

JSON rules cannot execute arbitrary code. Programmatic rules may add
`apply(ctx)`, and mutator scripts are plain JavaScript — treat them as trusted
code.
