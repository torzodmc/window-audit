# Changelog

All notable changes are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses
semantic versioning.

## [Unreleased]

## [0.1.0] - 2026-12-10

### Added

- `@window-audit/protocol`: 1.20+ capabilities, packet normalization, canonical
  items, layouts and title extraction.
- `@window-audit/journal`: JSONL schema, lossless codec, reader/writer, gzip,
  rotation, redaction and validation.
- `@window-audit/core`: deterministic window model, state IDs, pending clicks,
  settlement evidence, resyncs, ghosts, events, queries, `waitFor`, offline
  replay.
- `@window-audit/cli`: `inspect`, `validate`, `proxy`, `replay`, `normalize`.
- `@window-audit/mutator`: click/drag builder and JSON rule engine.
- `@window-audit/proxy`: recording proxy with ordered forwarding and offline or
  Microsoft upstream auth.
- Fixtures for 1.20.4, 1.21.1 and 1.21.4.

[Unreleased]: https://github.com/johnpauladattu2/window-audit/compare/v0.1.0...HEAD
[0.1.0]: https://github.com/johnpauladattu2/window-audit/releases/tag/v0.1.0
