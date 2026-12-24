Maligator writes machine code itself and links it with the runtime in its npm package, using a linker of its own. You need no compiler or other developer tools, unless the project calls [C libraries](/guides/c-libraries). Run `maligator doctor` to check that a project can build.

## Build for another target

```shell
maligator build --target x86_64-unknown-linux-gnu
```

The targets are `aarch64-apple-darwin`, `aarch64-unknown-linux-gnu` and `x86_64-unknown-linux-gnu`. Every platform builds for all three.

The runtime of another target is a package of its own, `@maligator/runtime-<platform>`, at the version of your CLI. The first build that needs it adds it to `devDependencies` with your project's package manager and says so. Commit the change, so later builds and CI find it: with `CI` set, a build only prints the command to run. An application with C libraries also needs a [compiler for its target](/guides/c-libraries).

Test the executable on the machine it's meant for.

## Build from a source checkout

`build --profile` and `ffi check --probe` compile a runtime of their own, so they need the CLI of a source checkout.

That CLI prepares the runtime itself, so the first build takes minutes. It needs a C23 compiler, a C++ compiler and [Rustup](https://rustup.rs), and Zig for a Linux target. Run `node ./src/index.ts doctor --verbose` to check them.
