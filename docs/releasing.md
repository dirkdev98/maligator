# Releasing

Maligator ships as numbered alpha prereleases on npm, in packages of one exact version:

- `@maligator/cli` is a small Node.js launcher. The packages of the platforms are its
  optional dependencies.
- `@maligator/cli-darwin-arm64`, `@maligator/cli-linux-arm64` and
  `@maligator/cli-linux-x64` hold the native CLI and the linker. Each depends on the
  runtime of its own platform.
- `@maligator/runtime-darwin-arm64`, `@maligator/runtime-linux-arm64` and
  `@maligator/runtime-linux-x64` hold the runtime packs that applications link. Any host
  can install them, since every host builds for every target.

The GitHub release also has an archive per platform with the CLI, the linker and the
runtime, for machines without npm. The native host and runtime use POSIX APIs. The alpha
binaries are unsigned, and macOS artifacts are not notarized. macOS builds target macOS 15
or newer. Linux builds target glibc 2.31 and kernel 5.10 or newer. CI checks compatibility
on clean hosts.

## Versions and channels

`package.json` is the release version source of truth; `src/version.ts` is generated
and checked before building or publishing. Every prerelease is published explicitly
under the npm `alpha` dist-tag. The release automation does not attempt to change or
remove the registry's `latest` tag.

Prepare the next numeric alpha with `npm run version:alpha`. Write its release notes in
`docs/releases/<version>.md`, and run `npm run site:update` so the website shows the new
version. Commit that as `release: prepare alpha.<n>` and push that exact commit to
`main` before dispatching the workflow. The notes become the GitHub release body.

## Train the runtime profile

Runtime packs compile their C with the execution counts in
`runtime/profile/runtime.proftext`. Counts apply to a function until its control flow
changes, so a runtime change can leave some behind. A checkout compiles those functions
without counts. `release:build` instead fails, and names them for a default pack.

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

Dispatch the `Prepare release packages` GitHub Actions workflow on the exact release
commit. It publishes nothing. Its steps, which also run by hand:

1. `release:build` prepares every runtime pack of a target with the trained profile and
   compiles the CLI with the compiler of the checkout. The CLI and the packs take
   `/maligator` for the checkout's directory, so they are the same from every checkout.
   macOS compiles the runtime with the host's Apple clang, and Linux through Zig, for the
   oldest supported glibc.
2. `release:assemble` stages the launcher beside the packages of the targets.
3. `release:pack` packs the npm tarballs and the archives, and lists them in
   `packages.json`. It fails on a package above its size limit in
   [`scripts/release.ts`](../scripts/release.ts), a file that names a path of the build
   machine, one file twice in what one machine installs, or a file without a license.
4. `release:check` compares the packed files with `packages.json`, in the order in which
   npm gets them.

Everything after that tests the packed files, installed from a registry on the same
machine:

- `release:smoke` installs them with npm, pnpm, Yarn and Bun and works in a new project.
  It also builds the CLI with itself, alone and with compiler helpers, which has to give
  the released file, and runs both suites of an
  [installed CLI](testing.md#installed-cli) on the packed files.
- `release:clean-machine` works with the archive and the npm package where nothing else
  is installed. Linux runs in a container with the oldest supported glibc and no network,
  and accounts for every program that starts and every file that opens. macOS runs in a
  sandbox without a network or Xcode.
- `release:combinations` builds one program for every target and engine setting and runs
  the ones for the host. The workflow then requires the hosts' programs to be the same.

To investigate a package's growth, look at its staged directory under `dist/release/npm/`.
Use [`npm run bench:size`](benchmarking.md#executable-size) to see what production
applications link. The workflow retains the packed files for seven days as one artifact,
which only exists when every check passed.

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

Repeat that command for the `@maligator/cli-<platform>` and `@maligator/runtime-<platform>`
packages listed above. npm only accepts it for a package that exists, so publish the first
version of a new package with web authentication. npm protects this one-time trust change with 2FA; subsequent workflow
publishes use short-lived OIDC credentials and require neither an npm token nor an
OTP.

## Local fallback

A single target can be built and released from a checkout when the workflow cannot run:

```shell
npm run release:build -- --target aarch64-apple-darwin
npm run release:pack -- --target aarch64-apple-darwin
npm run release:smoke
npm run release:clean-machine
git push origin main
npm run release:create-github -- --confirm "$(node -p "require('./package.json').version")"
```

`release:build` and `release:pack` default to `aarch64-apple-darwin` so a local
release only builds Apple Silicon macOS. Pass `-- --all-targets` for the complete
matrix or `-- --target <rust-triple>` for one explicit target. Build and pack must
use the same selection. `release:build` stages the launcher too. `release:assemble` does
that for targets that were built separately and merged into `dist/release`, as the
workflow does. Building the Linux packs with their profile needs the `llvm-profdata` of
the LLVM release that Zig has.

`release:publish` verifies every selected tarball against `packages.json` and publishes
each package after the ones it depends on, `@maligator/cli` last, under the `alpha`
dist-tag. Each publish is a plain synchronous `npm publish` with the terminal's
stdin/stdout/stderr inherited, so enter the OTP directly when npm prompts. Build,
pack, and publish log per-target progress and elapsed time.
