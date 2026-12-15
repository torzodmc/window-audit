# Release and packaging

The root workspace is private. Publish and consume these packages independently:

- `@window-audit/protocol`
- `@window-audit/journal`
- `@window-audit/core`
- `@window-audit/mutator`
- `@window-audit/proxy`
- `@window-audit/cli`
- `@window-audit/testkit` remains private to the development workspace.

## Verify a release

```sh
pnpm install --frozen-lockfile
pnpm lint
pnpm typecheck
pnpm test
pnpm build
for package in protocol journal core mutator proxy cli; do
  pnpm --dir "packages/$package" pack --pack-destination release
done
cd release && sha256sum *.tgz > SHA256SUMS.txt
```

`pnpm pack` rewrites `workspace:*` dependencies to the package version. When the
packages are not yet on npm, test the complete set with local overrides so pnpm
does not try to resolve the sibling `0.1.0` packages from the registry.

## Local install smoke evidence (2026-12-15)

All six workspace tarballs plus `packet-journal`, `packet-mutator`, and
`@torzodmc/protocol-proxy` were installed into a clean temporary project with
local tarball overrides. Runtime imports passed for:

- `packet-journal` (`createRecorder`/`attach` exports)
- `packet-mutator` (`createProfile('1.21.4')`)
- `@torzodmc/protocol-proxy` (`createProxy`)
- `@window-audit/core` (`WindowAudit`)
- `@window-audit/protocol` (`resolveCapabilities('1.21.4').protocolVersion === 769`)
- `@window-audit/cli` (`--help` rendered the command list)

The same smoke project also imported `@torzodmc/suite-contracts` successfully.
Every workspace tarball includes `dist/`, its package manifest, and the MIT
license. Protocol and journal packages also include their package READMEs.

No npm publication is claimed by this document. CI packs on every push and the
tagged release workflow uploads the six tarballs and their checksums.
