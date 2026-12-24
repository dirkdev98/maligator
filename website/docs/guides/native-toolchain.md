Maligator writes machine code itself and links it with the runtime in its npm package, using a linker of its own. You need no compiler or other developer tools, unless the project calls [C libraries](/guides/c-libraries). Run `maligator doctor` to check that a project can build.

## Build for another target

```shell
maligator build --target x86_64-unknown-linux-gnu
```

The targets are `aarch64-apple-darwin`, `aarch64-unknown-linux-gnu` and `x86_64-unknown-linux-gnu`. The npm package holds the runtime for its own platform, so building for another target needs a CLI from a source checkout. Test the executable on the machine it's meant for.

## Build from a source checkout

The CLI in a checkout prepares the runtime itself, so the first build takes minutes. That needs a C23 compiler, a C++ compiler and [Rustup](https://rustup.rs), and Zig for a Linux target. Run `node ./src/index.ts doctor --verbose` to check them.

Mutable built-ins, `engine.realms` and `build --profile` also need a checkout.
