# Releasing

Maligator ships as numbered alpha prereleases on npm. `@maligator/cli` is a small
Node.js launcher with exact-version optional dependencies on the native packages:

- `@maligator/cli-darwin-arm64`
- `@maligator/cli-linux-arm64`
- `@maligator/cli-linux-x64`

The launcher requires a supported host and its optional platform package. That package
holds the native CLI and the runtime packs it links applications against. The native
host and runtime use POSIX APIs. The alpha binaries are unsigned, and macOS artifacts
are not notarized. macOS builds target macOS 15 or newer. Linux builds target glibc 2.31
and kernel 5.10 or newer. CI checks compatibility on clean hosts.

## Versions and channels

`package.json` is the release version source of truth; `src/version.ts` is generated
and checked before building or publishing. Every prerelease is published explicitly
under the npm `alpha` dist-tag. The release automation does not attempt to change or
remove the registry's `latest` tag.

`release:build` stops with `MAL_COMPILER_UNAVAILABLE`: it doesn't build the CLI with the
current compiler, nor stage the runtime packs an installed CLI links against.

Prepare the next numeric alpha with `npm run version:alpha`. Write its release notes in
`docs/releases/<version>.md`, and run `npm run site:update` so the website shows the new
version. Commit that as `release: prepare alpha.<n>` and push that exact commit to
`main` before dispatching the workflow. The notes become the GitHub release body.

## Train the runtime profile

Runtime packs compile their C with the execution counts in
`runtime/profile/runtime.proftext`. Counts apply to a function until its control flow
changes, so a runtime change can leave some behind. A checkout compiles those functions
without counts. `node src/runtime-pack/prepare.ts --release` instead fails, and names
them for a default pack.

Train the counts of all three targets on CI and commit the merged file:

```shell
gh workflow run release-packages.yml --ref <branch> -f profile=true
gh run download <run-id> --name runtime-profile --dir runtime/profile
```

Each target builds its default pack instrumented, runs the programs listed in
[`scripts/clang-profiles.ts`](../scripts/clang-profiles.ts) on it and records every
function of the pack. To do the same for one host by hand:

```shell
node scripts/clang-profiles.ts train --output .cache/profiles/<rust-triple>.proftext
node scripts/clang-profiles.ts merge .cache/profiles/*.proftext
```

`merge` replaces the committed file with the targets it is given, so pass all three.

## Prepare the packages

Every package and release archive carries `LICENSE` and `THIRD_PARTY_NOTICES.md`.
Record the source and license of new packed files in
[`scripts/release-licenses.ts`](../scripts/release-licenses.ts). Run
`npm run generate:third-party-notices` after changing those records, toolchain pins,
`runtime/rust/Cargo.lock`, vendored code, or runtime ports from Node.js or libuv.
Extended CI checks that the notices cover each component and match the generated
document. Store license texts for toolchain inputs under
`runtime/vendor/toolchain-licenses` and licenses for crates that publish without
them under `runtime/vendor/crate-licenses`.

The `Prepare release packages` GitHub Actions workflow is the preferred packaging path.
Dispatch it on the exact release commit. It builds each of the three targets on a runner
of the target's platform, and assembles and packs them in one workspace. macOS builds
with the host's Apple clang. Linux builds through Zig, which links against the oldest
supported glibc.

Packing checks each compressed npm tarball against its package budget in
[`scripts/release.ts`](../scripts/release.ts). To investigate growth, run
`npm pack --dry-run --json` from the staged package under `dist/release/npm/`.
Use [`npm run bench:size`](benchmarking.md#executable-size) to see what production
applications link.

On each host the smoke matrix checks `run` and `test` with Intl enabled on a Node-only
`PATH`, then builds an application with the packaged runtime pack. The workflow retains
the validated tarballs, `packages.json` and the release archives
for seven days, and deletes the intermediate builds and workspace after the smoke matrix
passes.

Build the development archives and runner with the Zig version pinned in the
workflow. The Rust toolchain needs the target's standard library installed.

```shell
npm run release:prebuild-runtime -- --target aarch64-apple-darwin
```

The command writes to `.cache/prebuilt-runtime/<rust-triple>` unless you pass
`--out <directory>`. The manifest records the portable keys and each file's
SHA-256 digest and size.

## Create the GitHub release

Download the successful run's `maligator-<version>-packages` artifact into
`dist/release/packs` in a clean checkout. `release:create-github` then verifies the
commit and tarball checksums, creates the exact `v<package.json version>` tag and a
draft GitHub prerelease, and uploads every npm tarball, `packages.json`, the release
archives and `release-assets.json`, which lists the archives by digest. It verifies the
complete draft and publishes the GitHub release. Publishing the prerelease triggers the
separate `Publish npm alpha` workflow.

```shell
gh workflow run release-packages.yml --ref main
run_id="$(gh run list --workflow release-packages.yml --commit "$(git rev-parse HEAD)" --event workflow_dispatch --status success --limit 1 --json databaseId --jq '.[0].databaseId')"
version="$(node -p 'require("./package.json").version')"
gh run download "$run_id" --name "maligator-$version-packages" --dir dist/release/packs
npm run release:create-github -- --confirm "$(node -p "require('./package.json').version")"
```

## Publish to npm

The publish workflow only checks out the tagged commit, validates its ancestry and
exact version tag, downloads the prepared assets, rechecks their manifest and
checksums, and publishes through npm trusted publishing. It has `id-token: write`
permission but no stored npm token. `--trusted-publishing` is accepted only for the
matching tag in a GitHub Actions OIDC environment; local publishing continues to
require web authentication. If draft creation or asset verification fails, the
GitHub release remains unpublished and the npm workflow does not run.

If publishing fails after an immutable release is created, repair and push `main`,
then retry that same release without replacing its tag or assets:

```shell
release_tag="v$(node -p 'require("./package.json").version')"
gh workflow run npm-release.yml --ref main -f release_tag="$release_tag"
```

The retry path accepts only the exact version in `package.json`, checks that the
release is an immutable prerelease whose tag commit is contained in `main`, and
revalidates every downloaded tarball before publishing.

Once every package shows the version under the `alpha` dist-tag, close the issues the
release notes list as fixed.

## One-time repository setup

GitHub release immutability is a required repository setting. Once the draft is
published, GitHub then prevents replacement or deletion of its tag and assets. Enable
it with an administrative GitHub credential before the first release:

```shell
gh api --method PUT -H "X-GitHub-Api-Version: 2026-03-10" \
  repos/dirkdev98/maligator/immutable-releases
```

Before the first workflow release, configure every npm package once for repository
`dirkdev98/maligator`, workflow filename `npm-release.yml`, and the `npm publish`
permission. The CLI equivalent for each package is:

```shell
npm trust github @maligator/cli --repo dirkdev98/maligator --file npm-release.yml --allow-publish --yes
```

Repeat that command for the three `@maligator/cli-<platform>-<arch>` packages listed
above. npm protects this one-time trust change with 2FA; subsequent workflow
publishes use short-lived OIDC credentials and require neither an npm token nor an
OTP.

## Local fallback

The local single-target build remains available when the workflow cannot run:

```shell
npm run release:build -- --target aarch64-apple-darwin
npm run release:smoke
npm run release:pack -- --target aarch64-apple-darwin
git push origin main
npm run release:create-github -- --confirm "$(node -p "require('./package.json').version")"
```

`release:build` and `release:pack` default to `aarch64-apple-darwin` so a local
release only builds Apple Silicon macOS. Pass `-- --all-targets` for the complete
matrix or `-- --target <rust-triple>` for one explicit target. Build and pack must
use the same selection. `release:assemble` stages the launcher for a selection whose
targets were built separately and merged into `dist/release`, as the workflow does.
Packing a native-host target also installs the two tarballs into a clean temporary
project and verifies the installed launcher.

`release:publish` verifies every selected tarball against `packages.json`, publishes
the platform packages first, and publishes `@maligator/cli` last under the `alpha`
dist-tag. Each publish is a plain synchronous `npm publish` with the terminal's
stdin/stdout/stderr inherited, so enter the OTP directly when npm prompts. Build,
pack, and publish log per-target progress and elapsed time.
