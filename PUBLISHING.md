# Publishing Guide

codegraph publishes three top-level npm packages:

- `@lzehrung/codegraph`: the product package (CLI, MCP server, installer, viewer assets) and a convenience re-export of the library surface
- `@lzehrung/codegraph-core`: the slim TypeScript library install without MCP/CLI/viewer assets
- `@lzehrung/codegraph-native`: the required native Tree-sitter meta package plus per-platform binary packages

The main package depends on the native package as a regular dependency. For the runtime requirement and the missing-addon failure, see [Installation](./docs/installation.md#requirements).

## Local Release Commands

The local release scripts remain available for package-scoped maintenance and recovery:

```powershell
npm run release:patch
npm run release:minor
npm run release:major
npm run release:resume

npm run publish:patch
npm run publish:minor
npm run publish:major
npm run publish:resume
```

`release:*` detects changed packages, prepares the root changelog from fragments when the root package changes, updates versions and the lockfile, runs the local release checks, commits, tags, and pushes. `publish:*` also publishes from the local checkout.

These commands do not provide the full cross-platform certification evidence chain. Use the GitHub `release` workflow for a normal public release; use local publishing only for deliberate recovery with all target artifacts already collected.

You can force a package-scoped local release with `--package`:

```powershell
npm run publish:patch -- --package root
npm run release:minor -- --package @lzehrung/codegraph-native
```

## GitHub Release Workflow

Use the manually triggered `release` GitHub Actions workflow for a complete certified release. Select `release_type=patch|minor|major`. The native packages follow it unless `native_release_type` names another one. Versions before 3.19.1 install any newer 2.x addon, so an addon that they cannot load needs the next major version. The workflow publishes the certified packages, then builds, smokes, and attaches the standalone preview assets.

The plan job merges every `changes/unreleased/*.md` fragment into the next root-version section and updates the comparison links in a separate artifact, leaving source fragments untouched. Every pull request adds a fragment, so the section lists all changes since the previous release. `Breaking` notes come first, followed by `Added`, `Changed`, `Deprecated`, `Removed`, `Fixed`, `Security`, `Documentation`, and `Internal`; entries within each section sort by filename using code-unit order.

After certification and package publication, the release version commit includes those exact prepared notes and deletes their fragments. The `v<version>` GitHub Release body is that same section from the prepared changelog, followed by the list of published packages. Failed certification leaves the source branch unchanged.

A matching release section that is already prepared is preserved when there are no fragments, or when its text equals the entire rendered fragment set; the latter case consumes those fragments on resume. An empty fragment set without that matching release section is an error; add release notes before preparing a new version. To preview the next changelog locally without changing source files or consuming fragments:

```powershell
npm run release:prepare-changelog -- patch --output temp/release-changelog/CHANGELOG.md
```

Replace `patch` with `minor` or `major` when needed. Without `--output` (or when it names `CHANGELOG.md` itself), this optional local command updates `CHANGELOG.md` and deletes the consumed fragments. Certified staging checks that the transferred notes exactly match the source fragments before consuming them. `npm run changes:check` validates fragment formatting, epoch records, and the empty `[Unreleased]` section, and fails on a branch that adds or edits no fragment (see [CONTRIBUTING.md](CONTRIBUTING.md#change-records)).

Local release preparation validates the notes before changing versions, then persists planned
versions before consuming fragments. A stop partway through fragment deletion leaves only a subset,
which cannot prove the prepared section: restore the consumed fragments from the release's source
revision before resuming. Do not add new notes during recovery.

The workflow uses this immutable byte flow:

1. Plan the source revision and root/native versions, then prepare the release changelog artifact.
2. Build all native target directories. Native matrix jobs use `fail-fast: false` and retry artifact upload/download after transient GitHub artifact-service errors such as DNS `ENOTFOUND`.
3. Build the root package, then run `npm pack` exactly once for each target package, the native meta package, and the root package.
4. Store those tarballs under `temp/release-candidates/packages/`.
5. Record every relative path, package identity, target, SHA-256 digest, and size in `release-candidate-manifest.json`; write the matching `SHA256SUMS`.
6. Run production security and fixture hermeticity from planned source in parallel with native compilation. Package smoke and checked-in release semantic gates still consume the packed candidates.
7. Merge the gate outputs into `CertificationReportV1`.
8. Revalidate every candidate checksum and required report row before the first registry write.
9. Publish the tarball paths from the manifest, without rebuilding or repacking.
10. Commit the versions and prepared changelog with consumed fragment deletions, tag the release, and attach the same tarballs, manifest, checksums, package summary, and certification report to the GitHub Release.

A single native-target flake does not cancel the other target builds. After a failed run, use **Re-run failed jobs** on the same Actions run so successful native artifacts are reused; do not start a new release unless the planned source revision moved.

### Standalone release assets

The `release` workflow invokes `standalone-release` automatically after the certified package release and `v<version>` GitHub Release exist. `standalone-release` remains manually dispatchable with an existing release tag for deliberate recovery or reruns.

It downloads the certified package assets from that release, then builds and verifies these self-contained preview assets:

```text
codegraph-win32-x64.zip
codegraph-win32-arm64.zip
codegraph-darwin-x64.tar.gz
codegraph-darwin-arm64.tar.gz
codegraph-linux-x64.tar.gz
codegraph-linux-arm64.tar.gz
install.ps1
install.sh
SHA256SUMS
```

Each archive contains a target-matching Node.js runtime, the built CLI, production dependencies, matching native packages, the bundled skill, licenses/notices, relative launchers, and `manifest.json`. The manifest records `schemaVersion: 1`, `channel: "standalone-preview"`, version, target, native suffix, Node version, source revision, and per-file SHA-256 records.
The Linux standalone archives bundle glibc Node and GNU native targets. The bootstrap rejects musl hosts.

The standalone matrix assembles archives from the released immutable package candidates plus a target-matching Node runtime. Five targets run versioned installation plus `version` and `doctor`; `win32-arm64` receives structural bundle verification only.

Only archives that pass their matrix gate are uploaded as `standalone-smoked-*`. The aggregation job copies those exact archives without rebuilding, adds `install.sh` and `install.ps1` from the tagged source revision, and generates one combined `SHA256SUMS`.

The standalone publish job attaches that post-smoke artifact to the existing GitHub Release. It does not rebuild or repackage standalone assets after smoke. Package publication happens first; if standalone assembly fails, the published packages remain available while the overall `release` workflow reports the standalone failure.

The bootstrap scripts follow the [standalone install](./docs/installation.md#install-the-standalone-preview) flow and reject unsafe archive entries. For a same-version root, bundled Node verifies both roots and requires exact target, native suffix, source revision, Node version, and per-file path, size, and SHA-256 manifest matches before reuse; a mismatch leaves the launcher and install manifest unchanged. They install under a versioned root, atomically replace the launcher and manifest with rollback, retain the previous version, and record channel, target, release URL, archive hash, verification method, and previous/current versions.

Checksums prove integrity only after the release download is trusted. Until signing or attestation is wired into this channel, retain the `standalone-preview` label and do not describe the assets as signed.

The package smoke runner installs local candidate tarballs into a fresh temporary directory outside the checkout. Runtime rows compare installed file paths, sizes, and SHA-256 hashes with the certified tarball contents, then verify root/native imports, `version`, `doctor`, a native symbol parse, and a stdio MCP initialize/list-tools/search exchange.

Windows x64, Linux x64 (glibc and musl) and macOS ARM64 ship the stdio connector beside the addon. Both Linux x64 packages use the same statically linked executable. Each of these package rows must complete the exchange with the connector required, then again with it disabled. The other runtime rows require the Node bridge.

Linux musl rows execute inside matching-architecture Alpine containers. Standalone smoke uses the bundled runtime and requires the connector on Windows x64, glibc Linux x64 and macOS ARM64.

### Native CPU baseline

Release and source CI run `node scripts/check-native-cpu-baseline.mjs --addon <addon> --build-dir <cargo-build-directory>` with Rust's `llvm-tools-preview`. The guard rejects non-baseline instructions, undecodable C/C++ code, and IR/LTO; it skips only validated COFF short imports, proven COFF jump-table data, and Mach-O data directives. Runtime-dispatched Rust SIMD stays outside the C-only check. PR CI also runs parse/query smokes under SandyBridge emulation.

A native addon release is required to ship CPU-baseline fixes; rebuilding only the CLI or repackaging an existing addon does not replace its machine code.

### Native certification classes

- Runtime: `win32-x64-msvc`, `linux-x64-gnu`, `linux-arm64-gnu`, `linux-x64-musl`, `linux-arm64-musl`, `darwin-x64`, and `darwin-arm64`.
- Structural: `win32-arm64-msvc`.

`win32-arm64-msvc` is inspected but never loaded by the current workflow. Its reviewed exception is owned and expiry-bounded in `scripts/certification/native-target-exceptions.json`; when it expires, certification fails until a matching runtime host is added or the exception is reviewed again.

A structural result proves archive checksum, package identity, target naming, and required files only. It must never be described as runtime-certified.

### Publish authorization

Publishing waits for every required package row plus security, semantics, and hermeticity. Missing, failed, stale-revision, wrong-version, expired-exception, size, or checksum evidence stops the job before `npm publish` is invoked.

Normal `publish-certified` runs use npm trusted publishing: the protected `npm-prod` environment requires approval, and npm accepts the job's GitHub Actions OIDC identity only for configured `lzehrung/codegraph` `release.yml` publishers. It publishes the certified tarballs to `https://registry.npmjs.org` with public access and carries no npm publishing token.

### First public npm release

npm requires a package to exist before it accepts a trusted-publisher configuration. The one-time bootstrap dispatch selects `bootstrap_public_npm` and uses an expiring, scope-restricted `NPM_BOOTSTRAP_TOKEN` environment secret after all certification gates pass.

After that release, configure `lzehrung/codegraph` `release.yml` as an `npm publish` trusted publisher for every package, remove the secret, and remove the bootstrap path. Do not select the bootstrap input for routine releases.

## Package Roles

- `@lzehrung/codegraph`
  - Publishes `dist/`, the CLI, MCP docs/skill/viewer assets, and depends on `@lzehrung/codegraph-core`.
  - Loads `@lzehrung/codegraph-native` (required).
- `@lzehrung/codegraph-core`
  - Publishes the staged library `dist/` subset (no MCP SDK, installer-only deps, or viewer/skill assets).
  - Versions with the root package and is packed/published whenever root is released.
- `@lzehrung/codegraph-native`
  - Publishes the meta package.
  - Resolves and loads the correct per-platform binary package.

## Manual Native Staging

Use these when you need to inspect or customize the native publish flow manually.

These steps do not produce `CertificationReportV1` and do not establish that published bytes equal certified candidates. Do not use direct manual publishing as the normal release path.

1. Build the JS package and the local native workspace addon:

```powershell
npm run build
```

`npm run build` rebuilds `dist/` and requires the native workspace build to succeed when Cargo is available. Use `npm run build:native` to rebuild the native addon and, on supported hosts, the stdio connector without rebuilding `dist/`, or to fail fast when Rust is missing; see [source checkout](./docs/installation.md#use-a-source-checkout).

2. Create the per-target npm package directories:

```powershell
npm run native:create-npm-dirs
```

3. For a local smoke check, stage the binary you just built:

```powershell
npm run native:stage-local
```

This is not enough for a publish. For a native release, collect CI artifacts for every target in `packages/codegraph-native/npm/<target>/`.

4. Verify that every supported target package has a staged binary:

```powershell
npm run native:check-artifacts
```

The supported target set is read from `packages/codegraph-native/package.json` `napi.targets`. Publishing now fails if any supported target is missing, so the native meta package cannot accidentally publish with only the platform that built the release.

5. Sync the native meta package so its `optionalDependencies` reference every supported binary package:

```powershell
npm run native:sync-meta
```

6. Publish the staged per-platform binary packages:

```powershell
npm run publish:native:targets
```

7. Publish the native meta package:

```powershell
npm run publish:native:meta
```

8. Publish the root package:

```powershell
npm publish
```

The root package should be published last so its native dependency points at the final native meta version.

## Windows Native Cache Validation

Before publishing a cache-enabled release:

- package both `win32-x64-msvc` and `win32-arm64-msvc` target artifacts;
- run `npm run test:native` on Windows, including the live-process source-rename integration test;
- install the packed root package into a synthetic or disposable prefix and confirm `codegraph doctor` reports `native.origin.mode` as `cache`;
- verify a cache-loaded process remains healthy while its synthetic package source is renamed;
- verify a global update succeeds while a cache-enabled MCP process remains alive;
- verify the old process reports restart required and a new process reports the new version and cache key;
- state the one-time stop-update-restart requirement in the first cache-enabled release notes.

Do not claim updates are universally lock-free. The supported claim is that codegraph no longer maps the npm-owned native addon; antivirus, backup tools, and stale npm retirement paths can still cause `EBUSY`.

## Release Notes

- `@lzehrung/codegraph` and `@lzehrung/codegraph-native` version independently.
- `src/native/binding-loader.ts` loads a local workspace binary directly, caches installed Windows binaries, and uses the installed native package directly on other platforms or as a safe fallback.
- If the cache is unavailable, codegraph records the cache error and preserves the existing native package fallback.
