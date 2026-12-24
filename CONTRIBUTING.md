# Contributing

This guide covers working on Maligator itself: the compiler, the native runtime, and
the website. Application projects use the [guides](https://maligator.ddv.tools/guides)
instead, including `maligator test` for their own tests.

Bugs and rough edges are best reported as an
[issue](https://github.com/dirkdev98/maligator/issues) with a small reproducer, the
Maligator version, your `maligator.build.ts`, and the host you ran it on.

## Set up the checkout

Source tooling needs Node.js 24 or newer. Building the runtime from this checkout
needs a C23-capable C compiler and archiver, a C++ compiler, and Rustup. The
[native build reference](docs/native-builds.md#toolchain-discovery) describes how
these tools are selected. Native FFI integration checks also need `pkg-config`
and libuv headers and libraries.
Install them with `brew install pkgconf libuv` on macOS, or
`sudo apt-get install pkg-config libuv1-dev` on Debian and Ubuntu.

```shell
git clone https://github.com/dirkdev98/maligator.git
cd maligator
npm ci
npm run env:check -- --json
(cd runtime/rust && rustup show)
node ./src/index.ts doctor --verbose
```

`env:check` probes workspace, temporary, and cache writes plus loopback access. Fix a
reported capability failure before diagnosing product code. `rustup show` inside
`runtime/rust` installs and selects the pinned Rust toolchain.

The source CLI is `node ./src/index.ts`. It accepts the same commands as the
distributed `maligator` CLI and uses this checkout's runtime, while the working
directory stays the application project root:

```shell
node ./src/index.ts build path/to/entry.ts
```

## Verify a change

Run the tests that observe your change while editing, then type-check and lint once
after a cohesive piece of work:

```shell
npm run test:unit -- tests/platform-catalog.test.ts
npm run test:native -- <fixture>
npm run type-check
npm run lint:ci
```

Then push or open a pull request and let CI do the heavy work. Every pull request and
push runs the canonical check gate. Pushes to `main` also run the remaining native
coverage, Extended CI and the full Test262 corpus, which maintains its own baseline
and regression issue. There is no need to run those locally;
`npm run test:check -- --plan=json` shows what the gate covers without running it.
Unit commands run once by default; pass `-- --watch` for a watch loop.
[Verification](AGENTS.md#verification) lists the focused commands per purpose, and
[docs/testing.md](docs/testing.md) covers tiers, manifests, and where new tests belong.

## Repository layout

- `src/compiler`, `src/driver` and `src/store`: the compiler, which writes object files
  for macOS and Linux, the driver that schedules and links its jobs, and the record store.
- `src/cli-commands.ts`: installation-aware command orchestration.
- `src/native-build-context.ts`, `src/runtime-build.ts`: native build context and
  reusable runtime artifacts.
- `src/runtime-pack`: prepares the runtime pack a program links against and the runner of
  portable images, from the C in `runtime/pack`.
- `src/platform/catalog.ts` and `src/public-api.d.ts`: public modules, build
  configuration, and globals. The website reference is generated from them.
- `runtime`: the C runtime and its Rust crate.
- `runtime/profile/runtime.proftext`: the execution counts that runtime packs compile with.
- `packages`: packages that can be published on their own, such as the Oxlint plugin
  in `packages/lint-rules`. Each keeps its tests in its own `tests` directory.
- `tests`: unit and native integration coverage.
- `website`: the site at [maligator.ddv.tools](https://maligator.ddv.tools) and its
  documentation sources.

## Further reading

- [docs/native-builds.md](docs/native-builds.md): toolchain discovery,
  runtime packs, and the cache layout.
- [docs/testing.md](docs/testing.md), [docs/benchmarking.md](docs/benchmarking.md),
  and [docs/profiling.md](docs/profiling.md): test selection, performance comparisons,
  and application investigation.
- [website/README.md](website/README.md): generating and previewing the website.
- [docs/releasing.md](docs/releasing.md): preparing and publishing an alpha.

[AGENTS.md](AGENTS.md) is the working policy for coding agents in this repository. It
is also the most complete description of how changes here are verified, scoped, and
committed, so it is worth a read when working with or without an agent.
