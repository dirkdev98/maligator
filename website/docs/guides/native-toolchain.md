Maligator writes machine code itself and links it with the runtime in its npm package. You need a linker, not a C compiler.

## Install the linker

On macOS, install Apple's command-line tools:

```shell
xcode-select --install
```

On Linux, install LLD from your distribution and check that `ld.lld` is on `PATH`.

## Build for another target

```shell
maligator build --target x86_64-unknown-linux-gnu
```

The targets are `aarch64-apple-darwin`, `aarch64-unknown-linux-gnu` and `x86_64-unknown-linux-gnu`. A Linux target links with `ld.lld` on any host. The npm package holds the runtime for its own platform, so building for another target needs a CLI from a source checkout. Test the executable on the machine it's meant for.

## Build from a source checkout

The CLI in a checkout prepares the runtime itself, so the first build takes minutes. That needs a C23 compiler, a C++ compiler and [Rustup](https://rustup.rs), and Zig for a Linux target. Run `node ./src/index.ts doctor --verbose` to check them.

[C libraries](/guides/c-libraries), mutable built-ins, `engine.realms` and `build --profile` also need a checkout.
