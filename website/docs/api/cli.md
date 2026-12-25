Run commands from your application project root. Relative entries and config paths resolve there. Maligator looks for the build config in that directory. [Embedded asset specifiers](/guides/assets) resolve from their declaring modules. Unknown options, missing values, and unexpected positional arguments are errors.

Use `maligator --help` to list commands and `maligator --version` to see the installed version. Put `--help` after a command or subcommand to see its options and defaults, as in `maligator build --help` or `maligator ffi check --help`.

## init {#init}

```shell
maligator init
```

Creates `maligator.build.ts` and uses an existing entry or writes a starter. A project that has a build config keeps it and gets no starter. Sets up missing package and TypeScript options, reports what it created, updated, or skipped, and prints commands to run, watch, and test the project. See [Getting started](/guides/getting-started).

## doctor {#doctor}

```shell
maligator doctor [--verbose] [--target rust-triple]
```

Reports whether the project can build: the linker, the runtimes, the cache, the build config, the C compiler and each configured [C library](/guides/c-libraries). Every part takes one line, which says what to do when it is missing. Exits with status 1 when the project can't build; a missing part that this project doesn't use is `optional`.

In a source checkout it also reports the tools that prepare the runtime, and `--verbose` adds their paths, versions, target capabilities and probe-cache status. `--target` checks a build for another target. See [toolchain setup](/guides/native-toolchain).

## build {#build}

```shell
maligator build [entry] [--config path] [--name name]
  [--target rust-triple] [--production] [--artifact directory]
  [--jobs count] [--no-cache] [--profile] [--verbose]
```

Compiles a native executable. Stdout contains the executable path, or the artifact directory when you pass `--artifact`. Progress goes to stderr. An explicit entry overrides `config.entry`, and `--name` overrides `outputName`. Without either name, uses the unscoped package name or project directory. The executable is `.cache/mal-build/<mode>/<name>` in the project root, where the mode is `production` with `--production` and `development` without it, or `.cache/mal-build/<mode>/<rust-triple>/<name>` for a target other than the host.

A program the compiler rejects fails with exit status 1 and one `file:line:column: message` line per diagnostic on stderr, and publishes no executable. Diagnostic paths are relative to the package root.

| Flag                   | Behavior                                                                                                                                               |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `--target`             | `aarch64-apple-darwin`, `aarch64-unknown-linux-gnu` or `x86_64-unknown-linux-gnu`. Defaults to the host.                                               |
| `--production`         | Record production intent in `execution` and write to `production/`. Required by `--artifact`.                                                          |
| `--artifact`           | Write a deployable directory. Requires `--production` and an absent or empty destination.                                                              |
| `--profile`            | Link the sampling runtime. Needs a source checkout. See the [profiling reference](https://github.com/dirkdev98/maligator/blob/main/docs/profiling.md). |
| `--jobs`, `--no-cache` | See [compiler records and cores](#compile).                                                                                                            |
| `--verbose`            | Report the build outcome, its time, source bytes read, helpers and links.                                                                              |

To time a complete build from process entry through exit, use `/usr/bin/time -p maligator build [entry]`. The verbose driver time starts after runtime-pack lookup and module loading.

Use `engine.primordials` to choose locked or mutable built-ins and `engine.regexp`, `engine.temporal`, and `engine.intl` to choose [language components](/guides/build-configuration#select-features-and-host-apis).

Artifacts include the executable in `bin/`, a manifest, checksums, and license files. See [Build for production](/guides/production#create-a-deployable-artifact).

Builds link against a runtime pack prepared for the target. `@maligator/runtime-<platform>` has the packs of one target, for every choice of `engine.primordials`, `engine.realms` and `engine.eval`. The CLI depends on the runtime of its own platform, and a build for another target [adds the one it needs](/guides/native-toolchain#build-for-another-target). The CLI in a source checkout prepares packs from the checkout's runtime sources instead and reuses them from the user cache, so only the first build after a runtime change compiles the runtime.

`MALIGATOR_RUNTIME_PACK` names a prepared `pack.json` to link against instead; the manifest must exist and match the target, primordial policy and runtime variant, including profiling and sanitizers. With `engine.eval: true`, use a realms pack with the runtime compiler component from the same compiler revision. Other builds use a pack without that component.

## run {#run}

```shell
maligator run [entry] [--config path] [--jobs count] [--no-cache] [--verbose] [-- args...]
```

Compiles the entry like `build` and then becomes the application: it keeps the process id, environment, working directory and standard streams, and gets the arguments after `--`. Exit status and signals are therefore the application's own. A program that does not compile starts nothing. Nothing is written to the project except under `.cache`; the user cache holds the executable while the application runs. A config is optional when you pass the entry explicitly.

## Compiler records and cores {#compile}

`build`, `run`, `dev` and `test` share what they compile through the user cache, so a command compiles only what changed since any of them last did. An unchanged application is not linked again either. The output is the same with an empty cache.

| Flag             | Behavior                                                                                                                                                     |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `--jobs <count>` | Compile and link with at most this many CPU cores. The default is every core; compiler threads start only for enough work. The output does not depend on it. |
| `--no-cache`     | Compile everything again, without reading or keeping compiler records.                                                                                       |

## dev {#dev}

```shell
maligator dev [entry] [--config path] [--jobs count] [--no-cache]
  [--status] [--verbose] [-- args...]
```

Builds the entry and runs it as a child process with the current directory and terminal streams. Everything after `--` reaches the application unchanged. The compiler stays active and rebuilds when an observed input changes. A successful rebuild restarts the process. A compile error prints its source location and leaves the last successful process running.

The build config is loaded again when it, or a file it imports, changes. Editing the application never runs it again.

`--status` streams generation states on stderr. `--verbose` includes the watched root and driver build summary. Ctrl+C and SIGTERM stop the watcher and application. See [development](/guides/development) for readiness and restarts.

## test {#test}

```shell
maligator test [path ...] [--config path] [--run name]
  [--shuffle [seed]] [--repeat count] [--timeout milliseconds] [--bail]
  [--isolate] [--concurrency count] [--jobs count] [--no-cache]
  [--watch] [--watch-failed] [--status] [--verbose]
```

Discovers application tests, builds them with the native driver, and reports their results. Import test registration and assertions from `maligator:test`. See [Test an application](/guides/testing) for discovery, watch and isolation.

## cache {#cache}

```shell
maligator cache status
maligator cache prune [--max-gb number] [--min-age-days number]
  [--dry-run] [--verbose]
maligator cache clear --all
```

The cache keeps itself within a budget: after a command, Maligator trims it in the background once it passes 20 GiB, back to 15 GiB. On a volume with at least 200 GiB available to the cache the limit is 100 GiB, trimmed back to 40 GiB. `MALIGATOR_CACHE_MAX_GB` fixes the limit and `MALIGATOR_CACHE_MAINTENANCE=off` turns the background trim off; CI runners (`CI=true`) skip it. Maintenance normally protects entries used within the last hour. Below 10 GiB of free disk space, it can trim below the normal budget and protects the last ten minutes instead. Active command scratch remains protected.

`status` reports Maligator-owned cache usage, the budget and the last trim. `prune` removes eligible stale, rebuildable entries right away. Its default target is the budget's trim-back size and its minimum age is 1 day; protections can leave more than the target. Use `--dry-run` to inspect candidates and `--verbose` for each entry. `clear --all` explicitly removes rebuildable cache entries. See [Troubleshooting](/guides/troubleshooting#inspect-cache-usage).

The user cache lives in `~/Library/Caches/maligator` on macOS and `$XDG_CACHE_HOME/maligator` (default `~/.cache/maligator`) on Linux. `MALIGATOR_CACHE_DIR` replaces that directory. Project outputs live under `.cache/mal-build` in the project root; removing it keeps the reusable user cache.

## ffi setup {#ffi-setup}

```shell
maligator ffi setup
```

Downloads the Zig release that compiles [C libraries](/guides/c-libraries) in programs for Linux into the user cache. It prints the source, size and SHA-256 digest before the download, and installs only an archive with that digest. Run it once per machine; it downloads nothing when the release is already there. A build with the npm package never downloads it. The command needs `curl` and `tar`, and `xz` on Linux. Programs for macOS use Apple's compiler instead.

## ffi inspect {#ffi-inspect}

```shell
maligator ffi inspect <library> [--json] [--config path] [--target rust-triple]
```

Finds a C library declared under `ffi` in the build config, reads its headers with the target's Clang, and reports how each declaration maps to JavaScript. Declarations that cannot map list the fact they need, and the report suggests facts that make more of them bind, in contract syntax. Needs the [target's C compiler](/guides/c-libraries).

| Flag       | Behavior                                                                                                 |
| ---------- | -------------------------------------------------------------------------------------------------------- |
| `--json`   | Print discovery, structured C declarations, accepted facts, mapped signatures, gaps and suggested facts. |
| `--target` | Read the headers for another target.                                                                     |

The JSON `model` contains the extracted functions, records, typedefs, enums and macros,
including types that cannot bind and system types needed to resolve them. Declaration
tables are arrays. Enum values and integer macro values are decimal strings, preserving
integers that JavaScript numbers cannot represent exactly. Type objects retain their
`kind`, pointer qualifiers and typedef names; `library` distinguishes library types from
transitive system types. The `facts` field carries the accepted contract facts.

Header extraction decodes clang's AST declaration by declaration, so a large included
system header does not require one large string. Source files decode by line and
cached models store declarations separately too. An individual declaration, source
line or documentation block remains subject to the native runtime's string limit.

## ffi types {#ffi-types}

```shell
maligator ffi types [--out path] [--config path] [--target rust-triple]
```

Writes TypeScript declarations for every library under `ffi`: one `declare module "maligator:ffi/<name>"` block each, with the header documentation. The default file is `maligator-ffi.d.ts` in the project root. Builds warn when that file differs from the libraries' headers and facts; run `ffi types` again then. The file records a digest of its declarations, so reformatting it does not trigger the warning.

## ffi check {#ffi-check}

```shell
maligator ffi check [library] [--json] [--update] [--out path]
  [--config path] [--target rust-triple] [--probe test-path]
  [--probe-timeout milliseconds]
```

Checks C declarations and accepted facts against `maligator-ffi.lock.json` in the
project root. A missing snapshot or a change exits with status 1 and reports the
differences. Without a library name, checks every configured library and reports
libraries removed from the configuration.

Run `--update` after reviewing the headers and facts to accept the current snapshot.
Commit the lockfile with the contract. Snapshots are separate for each target; updating
one target preserves the others. Naming a library updates only that library. `--out`
selects another lockfile, and `--json` prints the report as JSON.

The snapshot follows the C types used by exports and facts, including typedefs,
record fields, constants and helper declarations. It catches changes such as `short`
becoming `int` even when both map to TypeScript `number`. A type or function fact can
cite header documentation with `evidence: [{ kind: "function", name: "release" }]`.
The check records the cited declaration's cleaned documentation, including documented
members, and shows changes to that text. Citation kinds are `function`, `typedef`,
`struct`, `union`, `enum` and `macro`. Missing declarations or documentation are errors,
including with `--update`.

Uncited comments, source locations and declarations outside the checked surface do
not affect the snapshot. Citations identify text for the contract author to review.
The snapshot describes declarations; application tests exercise the library's behavior.

`--probe test-path` runs the project's selected Maligator tests with native sanitizers,
which needs a CLI from a source checkout:
UBSan on macOS and ASan+UBSan elsewhere. At least one test must pass. With `--update`,
acceptance waits for the probe to succeed and for its configuration, C inputs,
compiled test dependencies and existing lockfile to remain unchanged. Probes run on
the host, so `--target` cannot be combined with `--probe`.

`--probe-timeout` bounds the child process, including a blocking C call; the default
is 30000 milliseconds. Compilation runs before this deadline. A JSON report under
`.cache/ffi-check/` retains the selected sanitizer, input and executable identities,
test summary and captured output. `--json` includes this report and its path.

Header code and configured C sources receive sanitizer flags. Use an instrumented
build of a prebuilt library to check its internals. Run these checks in CI alongside
the application's tests; builds do not run them automatically.
