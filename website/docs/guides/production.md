Build a native executable, then launch the reported path directly. The runtime is included; the target machine does not need Node.js or your source tree.

## Build

```shell
maligator build --production
```

The build links your program with the runtime from the npm package. It needs [no other tools](/guides/native-toolchain).

Every build compiles the same way. `--production` records the intent, which your program reads from [execution](/api/process#execution).

The output name comes from `outputName`, the unscoped package name, or the project directory. The executable is `.cache/mal-build/production/<name>`, or `.cache/mal-build/development/<name>` without `--production`, and the command prints its path.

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

The first build for [another target](/guides/native-toolchain#build-for-another-target) adds that target's runtime to your `devDependencies`. Test the executable on its intended host.

## Build on a shared machine

A build uses every CPU core and the compiler records in the [user cache](/api/cli#cache). `--jobs 2` bounds the cores, and `--no-cache` compiles everything again. Neither changes the executable.

Keep the source, config and Maligator version with your release. See [CLI build options](/api/cli#build) for exact flags.
