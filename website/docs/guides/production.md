Build a native executable, then launch the reported path directly. The runtime is included; the target machine does not need Node.js or your source tree.

## Build

```shell
maligator build --production
```

The build links your program with the runtime from the npm package. See [Set up native builds](/guides/native-toolchain) for the linker.

Every build compiles the same way. `--production` records the intent, which your program reads from [execution](/api/process#execution).

The output name comes from `outputName`, the unscoped package name, or the project directory. The executable is `.cache/mal-build/production/<name>`, and the command prints its path.

## Create a deployable artifact

```shell
maligator build --production --artifact dist/my-app
```

The destination must be absent or empty, so remove an earlier artifact first. The artifact appears there complete; a build that fails or is interrupted leaves the destination as it was. The result contains:

```text
my-app/
  artifact.json
  LICENSE
  SHA256SUMS
  THIRD_PARTY_NOTICES.md
  bin/
    <application>
```

`artifact.json` records version, target, production status, size, and SHA-256 identity. Copy or archive the complete directory. It needs neither your project nor Maligator where it runs. The notices belong with the executable, because it contains that software.

Configuration environment reads happen at build time. Runtime arguments and environment values belong to the launched application; they do not change the captured [execution context](/api/process#execution).

## Build for another target

```shell
maligator build --production --target x86_64-unknown-linux-gnu
```

The npm package holds the runtime for its own platform only, so [another target](/guides/native-toolchain#build-for-another-target) needs a source checkout. Test the executable on its intended host.

## Compile with more threads

The coordinator compiles alone by default. Set `--production --compile-concurrency 2` or `3` for a fixed number of compiler participants, or use `--compile-auto` to start helpers when enough work is queued. Use `--persist` to reuse compiler records across invocations.

Keep the source, config and Maligator version with your release. See [CLI build options](/api/cli#build) for exact flags.
