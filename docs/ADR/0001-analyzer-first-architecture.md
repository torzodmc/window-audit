# ADR-0001: Analyzer-first architecture

- Status: accepted
- Date: 2026-12-10

## Context

Minecraft 1.20 replaced the legacy transaction/confirmation flow with state IDs.
There is no click rejection packet: clients infer what happened from the next
authoritative content or slot update, and plugins can resync windows at any time.
Testing container behavior therefore needs a model of client and server state,
not a list of packets.

## Decision

1. **Transport-free core.** `@window-audit/core` only ingests normalized packet
   data. It never opens sockets, sends packets, or imports a protocol client.
   This makes live analysis, offline replay, and tests use the same state machine.
2. **Raw journals.** `@window-audit/journal` stores pre-mutation packets with a
   versioned header. Recordings remain useful when classification improves.
3. **Inference is explicit.** Pending clicks settle as `accepted`, `ignored`,
   `timed-out`, `resynced`, or `abandoned`, always with evidence and confidence.
   `accepted` is never guessed from silence.
4. **Optional transport layers.** `@window-audit/proxy` and
   `@window-audit/mutator` are separate packages. They may send packets, but the
   analyzer and journal never depend on them and always see the original traffic.
5. **Version capabilities, not branches.** Packet names, item shapes, title
   encoding, and layouts come from `minecraft-data` capability introspection.
   Versions below 1.20 are rejected because the state-ID protocol is required.
6. **Determinism.** Core takes an injected clock; offline replay uses a virtual
   clock, and every query returns copies that callers cannot mutate.

## Consequences

- The same fixture can be replayed on any machine and compared field by field.
- Settlement changes are reviewed as fixture diffs instead of hidden in network
  code.
- Live proxy behavior can diverge from a vanilla client only in forwarding
  (rules), never in what the journal records.
- Supporting a new 1.20+/1.21+ version is primarily a capability and fixture
  task, not a rewrite.

## Alternatives considered

- **Packet sniffer only.** Rejected: cannot explain pending clicks, resyncs, or
  ghosts.
- **Fork a bot/client.** Rejected: mixes transport, auth, and game logic into the
  analyzer and makes offline replay non-deterministic.
- **Store normalized state in journals.** Rejected: loses information when
  inference or packet shapes change.
