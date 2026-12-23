<img src="website/mascot.webp" alt="The Maligator mascot" width="112" align="right">

# Maligator

An ahead-of-time JavaScript compiler and native runtime. Maligator compiles JavaScript
and erasable TypeScript to machine code and links it with its runtime into a standalone
executable. Configure language features such as eval and Intl. Builds link supported Web
APIs and Node.js modules by use.

Maligator is an experimental alpha. Check
[compatibility](https://maligator.ddv.tools/compatibility) before relying on a Web
API, Node.js module, or language feature.

## Install

```shell
npm install --global @maligator/cli@alpha
```

Prebuilt packages cover macOS 15 or newer on Apple silicon and glibc-based Linux on
arm64 and x64.
The npm launcher needs Node.js 20 or newer; the CLI itself and the executables it
builds do not.

## Quick start

From the root of an application project:

```shell
maligator init
maligator run
maligator build --production
```

`init` creates `maligator.build.ts` and, when no entry point exists yet, a starter
`src/index.ts`. `run` builds the application and runs it. `build` produces a native
executable and prints its path. See [Getting
started](https://maligator.ddv.tools/guides/getting-started) for the full walkthrough.

## Linker

The npm platform package includes the prebuilt runtime. Builds link your program against
it, with Apple's `ld` on macOS and `ld.lld` on Linux. Install Apple's command-line tools
or LLD first. See [Set up native
builds](https://maligator.ddv.tools/guides/native-toolchain) for the linker and for
other targets.

## Documentation

The [documentation](https://maligator.ddv.tools/docs) has task guides and an API
reference with signatures, defaults, and failure behavior. Good places to start:

- [Develop an application](https://maligator.ddv.tools/guides/development) and
  [test it](https://maligator.ddv.tools/guides/testing).
- [Configure a build](https://maligator.ddv.tools/guides/build-configuration) and
  [build for production](https://maligator.ddv.tools/guides/production).
- [Run tasks in workers](https://maligator.ddv.tools/guides/workers) and
  [serve HTTP](https://maligator.ddv.tools/guides/http).
- [Read and write files](https://maligator.ddv.tools/guides/files).
- [Troubleshooting](https://maligator.ddv.tools/guides/troubleshooting) and the
  [CLI reference](https://maligator.ddv.tools/api/cli).

Every page has a Markdown copy, and the
[public symbol index](https://maligator.ddv.tools/reference.json) lists every symbol
with its signature and availability.

## Contributing

[CONTRIBUTING.md](CONTRIBUTING.md) covers setting up the checkout, running the
compiler from source, and verifying a change. Coding agents follow
[AGENTS.md](AGENTS.md).

## License

[MIT](LICENSE)
