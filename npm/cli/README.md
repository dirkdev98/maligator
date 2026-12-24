# @maligator/cli

[Maligator](https://github.com/dirkdev98/maligator) is a lean ahead-of-time JavaScript
compiler and native runtime. It turns a JavaScript or erasable TypeScript entry point
into a standalone native executable.

This package is the npm launcher for the prebuilt Maligator CLI. The project is
pre-1.0; install prereleases through the `alpha` channel.

## Install

Install the current alpha globally:

```shell
npm install --global @maligator/cli@alpha
```

Or keep it in a project and invoke it through `npx`:

```shell
npm install --save-dev @maligator/cli@alpha
npx maligator --version
```

The npm launcher requires Node.js 22.15 or newer. The native CLI and applications
produced by it do not require Node.js.

## Quick start

From the root of an application project:

```shell
maligator init
maligator run -- first-argument "two words"
maligator test
maligator build --production
```

`maligator init` creates `maligator.build.ts`. If it cannot find an existing entry
point, it also writes a small program with an example test. `run` builds the application
and runs it, forwarding everything after `--`. `build` links a native executable and
prints its path.

Useful commands:

```text
maligator --help
maligator --version
maligator init
maligator build [entry] [--production] [--target rust-triple] [--config path]
maligator run [entry] [--config path] [-- args...]
maligator dev [entry] [--config path] [-- args...]
maligator test [path ...] [--run name] [--shuffle [seed]] [--repeat count] [--bail]
```

Run commands from the project root. Maligator does not search parent directories
for configuration.

Every command links against the runtime for this platform, which includes Intl and
Temporal and is installed with the CLI. `dev` keeps the compiler running between edits and starts a new process after
each successful rebuild. A failed build leaves the last working process running.

## Documentation

Use the [guides](https://maligator.ddv.tools/guides) for application workflows and
the [API reference](https://maligator.ddv.tools/api) for exact contracts.

- [Getting started](https://maligator.ddv.tools/guides/getting-started)
- [Development](https://maligator.ddv.tools/guides/development) and
  [TypeScript](https://maligator.ddv.tools/guides/typescript)
- [Application testing](https://maligator.ddv.tools/guides/testing)
- [Workers](https://maligator.ddv.tools/guides/workers)
- [Build configuration](https://maligator.ddv.tools/guides/build-configuration)
- [Embedded files](https://maligator.ddv.tools/guides/assets) and
  [HTTP](https://maligator.ddv.tools/guides/http)
- [Production](https://maligator.ddv.tools/guides/production)
- [CLI commands and flags](https://maligator.ddv.tools/api/cli)

The package ships types for configuration, runtime globals, and public `maligator:`
modules. Include `@maligator/cli` in `compilerOptions.types` when your TypeScript
project excludes the build file. Declarations do not enable optional runtime surfaces;
choose those in `maligator.build.ts`.

Every page has a Markdown counterpart. The
[public symbol index](https://maligator.ddv.tools/reference.json) provides signatures,
defaults, availability, and direct links.

The linker comes with the CLI, so builds need no compiler or other developer tools. A
build for another target adds that target's runtime package to your project. See [Set up
native builds](https://maligator.ddv.tools/guides/native-toolchain).

## Alpha support

Native packages cover macOS on Apple silicon and glibc-based Linux on arm64 and x64.
Windows is not supported.

There is no source-build fallback for the CLI package. The alpha binaries are
unsigned, and macOS binaries are not notarized. APIs, configuration, and supported
hosts may change before 1.0.

Please report problems through the
[Maligator issue tracker](https://github.com/dirkdev98/maligator/issues).
