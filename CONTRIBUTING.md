# Contributing

Thanks for taking the time to improve Window Audit.

## Setup

```bash
pnpm install
pnpm typecheck
pnpm test
pnpm build
```

Node >= 22, pnpm 10. The repo is a pnpm workspace; source is ESM TypeScript and
is built to ESM + CJS with tsup.

## Ground rules

- Keep `@window-audit/core` transport-free. It must not import
  `minecraft-protocol` or send packets.
- Use `minecraft-data` packet names and capability checks, not version strings.
- Every behavioral change needs a fixture or unit test. New fixtures are
  generated with `UPDATE_EXPECTED=1` and reviewed in the PR; CI never updates
  expected files.
- Keep public payloads deterministic and frozen. No `Date.now()` or randomness
  inside core; inject the clock.
- Listener failures must never interrupt ingestion.

## Fixtures

```
fixtures/{synthetic,recorded}/<version>/<scenario>/
  journal.jsonl[.gz]
  expected.json
  meta.json
```

`expected.json` is generated once and locked. If you change classification
logic, explain the diff in the PR. Synthetic fixtures are the PR gate; Docker
recordings are nightly.

## Pull requests

1. One logical change per PR.
2. `pnpm lint && pnpm typecheck && pnpm test` green.
3. Update `README.md`/`docs/` when behavior or schemas change.
4. Add an entry to `CHANGELOG.md` under "Unreleased".

## Commit style

Conventional commits are preferred: `feat(core): ...`, `fix(journal): ...`,
`docs: ...`, `test: ...`, `chore: ...`.

## Security

See [SECURITY.md](SECURITY.md). Do not open public issues for vulnerabilities.
