# Native builds

How `maligator build` turns a compiled program into a native executable, and how its
caches stay correct. Application-facing setup lives in the
[native toolchain guide](https://maligator.ddv.tools/guides/native-toolchain); this
page is for working on the build pipeline itself.

## Installations

The source-built CLI (`node ./src/index.ts`) resolves its runtime tree from its own
module installation, not from the working directory, and prepares runtime packs from it.
An installed CLI has no runtime sources and reads the packs of an installed
[runtime package](#packaged-runtime). In both cases the working directory is the application
project root for config, entries and output caches. Asset specifiers resolve from their
declaring modules.
`npm run selfhost:cli` exercises an installed CLI outside the checkout without Node.js.

## Packaged runtime

`@maligator/runtime-<platform>` holds the runtime packs of one target: one per
combination of primordial policy, realms and the runtime compiler
([`src/runtime-package.ts`](../src/runtime-package.ts)). Its `runtime.json` names the
pack of each variant. The host's package comes with the CLI, and
`maligator build --target` adds another target's to the project. The CLI uses only the
packages of its own version. A profiled or sanitizer build has no pack there and stops
with an error. `MALIGATOR_RUNTIME_PACK` names another `pack.json`.

## Toolchain discovery

Preparing a runtime pack uses the compiler that `doctor` reports. `CC` and `CXX`
override it. The Linux packs compile with the pinned Zig, from `ZIG` or the user cache.
`maligator ffi setup` downloads that Zig to the user cache and verifies the archive's
pinned SHA-256 before extraction. Neither preparing a Linux pack nor building with an
installed CLI downloads it.

Local runtime builds compile translation units with the selected C compiler and collect
them into static archives with `ar`. The Rust build uses the toolchain selected by
`runtime/rust/rust-toolchain.toml` and compiles the Ada URL parser with C++. When the C
runtime has to compile too, Cargo runs in the background beside it, and both stay within
`MAL_BUILD_JOBS`. The C compile takes three eighths of the limit, at least one job, and
Cargo the rest through a jobserver it shares with rustc and the build scripts' C
compiles. When the C compile finishes, Cargo receives its jobs, up to
`CARGO_BUILD_JOBS`.

Clang compiles the units of the engine layer to LLVM bitcode. The pack compiles that
bitcode as one unit with `runtime/pack/pack_main.c`, whose functions generated code
calls, so that calls between them can be inlined. A unit with a constructor stays in the
engine archive: it registers a component, and a program should link it only when it uses
that component. Sanitizer packs and packs that train the profile keep all units apart.

Native test fixtures compile each product in a Node process with the coordinator
doing the compiler work. The native runners prepare the base packs and the
[engine and profiling variants used by the selected files](../scripts/native-test-pack-selection.ts)
with the full build budget before starting the test workers. This puts a cold
profiling build outside the fixture's 240-second compiler deadline. See
[Worker budgets](testing.md#worker-budgets).

The C toolchain probe requires the C23 keywords, `#embed` and `__builtin_assume`
used by the runtime.

`NativeBuildContext` (`src/native-build-context.ts`) freezes discovery, features,
installation roots, environment and cache root, so every archive of one pack uses the
same input.

Applications start in the runtime pack's own `main`. It applies the host installers the
program needs and drives the event loop when one of them attached it. A native test
fixture can link a C driver from `runtime/` instead. Fixtures built with realms use
`host_main.c`, which starts the program the same way and adds `$262` when
`MAL_TEST262` is set.

## C library bindings

Bindings compile against the headers in the runtime pack's `include/ffi`, which its
manifest lists with their digests, so a checkout and an installation compile them the
same way. [`src/ffi/compiler.ts`](../src/ffi/compiler.ts) picks the compiler: Apple's
Clang and SDK for macOS, and the pinned Zig for Linux, with the arguments the pack's
runtime compiled with. On macOS it asks `xcode-select -p` for a developer directory
before it starts `cc` or `xcrun`, whose shims open an installation dialog without one.

A Linux distribution's own directories, such as `/usr/include/<triplet>` and
`/usr/lib/<triplet>`, are missing from pkg-config's answers and unknown to Zig. A build
for the machine itself searches them last, so that the headers of the pack's glibc win
from the distribution's. Its archives can need functions that glibc lacks; only then does
the program link the machine's own glibc
([`src/ffi/glibc.ts`](../src/ffi/glibc.ts)). A build for another target refuses these
directories.

A later build starts no process for a library that didn't change. What Clang and
pkg-config answered is stored with the files that decided the answer
([`src/ffi/recorded.ts`](../src/ffi/recorded.ts)), and a build compares those files
instead of asking again:

- For the compiler: the places `PATH`, `CC` or `ZIG` name, the program and the SDK, by
  their stat identity.
- For headers and C sources: the content of every file read, and every place on the
  include path that was searched without a match, since a header there would come first.
- For pkg-config: the program, its environment variables, and every `.pc` file the
  package and its requirements read or could have read first.

An answer whose inputs can't be listed isn't stored, such as a `__has_include` whose
argument is a macro or a header that expands `__TIME__`. Compiled bindings are keyed by
the same contents, the compiler and its arguments.

## Cross builds

An explicit `build --target <rust-triple>` links against the runtime pack prepared
for that target. A source checkout prepares the selected pack automatically. The
arm64 and x86-64 Linux packs build the runtime with Zig. Cross-built executables live under
`.cache/mal-build/<mode>/<rust-triple>/`, where the mode is `production` or
`development`; `maligator run` remains a native-host command.

## Runtime packs

An application links against a prepared runtime pack: the runtime's machine objects and
a `pack.json` that lists the link inputs and flags. Prepare one and print its
`pack.json` with:

```shell
node src/runtime-pack/prepare.ts                                    # Darwin arm64, on an Apple silicon Mac
node src/runtime-pack/prepare.ts --target aarch64-unknown-linux-gnu # arm64 Linux
node src/runtime-pack/prepare.ts --target x86_64-unknown-linux-gnu  # x86-64 Linux
node src/runtime-pack/prepare.ts --sanitizer ubsan                  # Darwin UBSan
node src/runtime-pack/prepare.ts --target x86_64-unknown-linux-gnu --sanitizer asan
```

`--realms --runtime-compiler` adds the runtime compiler component to a pack, in
`lib/libmal_runtime_compiler.a`. It is the compiler frontend as native code for the
pack's target, and the executor that runs the portable images it compiles `eval` code
to. A build with `engine.eval: true` selects a pack with the component and links it;
every other build selects a pack without one. The build rejects a component that another
compiler revision prepared, or whose built-ins came from other sources than the ones
the build compiles.

The driver compiles the frontend with `--product component`, which writes an archive of
the program's family objects instead of linking them. Its symbols and its section of
definition rows have names of their own (`src/driver/component.ts`), so a program may
contain the same modules as the compiler, or be the compiler. The process numbers the
component's functions after the program's on the first `eval`, and each isolate that
calls `eval` then creates the state they need. Until then a program pays for the
component only with the size of its executable. The component doesn't publish exact
roots, which would nearly double its code, so while it runs a collection scans the stack
conservatively, also in a program built with `--precise-roots`.

The component also carries the built-ins implemented in TypeScript as portable images,
so an eval-enabled program compiles only those it imports by name. At runtime, the first
request for an available embedded built-in evaluates its image, once per isolate.
Native dependencies still have to be linked.

The component compiles eval code in a private realm of the running process, so it needs
a realms-enabled pack. A program that leaves `engine.realms` off still runs on that pack,
and its image adds the `shadow_realm_disabled` installer row so no realm creates
`%ShadowRealm%`. An installed CLI reads that pack from its
[runtime package](#packaged-runtime).

Each isolate keeps the plans it compiled, so a repeated `eval` or `Function` with the
same source and context binds a cached plan instead of compiling again. The cache
holds at most 64 plans and 4 MiB, or 1/16 of the heap limit when that is smaller,
and it drops its plans when the heap runs over its limit. `MAL_EVAL_PLAN_CACHE=off`
disables it, a number sets the plan limit, and `MAL_EVAL_PLAN_CACHE_STATS=1` prints
its counters as JSON on stderr when the isolate ends. Compiled code counts toward the
heap limit until its last closure dies, and `process.memoryUsage()` reports it in
`heapTotal` and `heapUsed`, as Node does.

The Linux sanitizer packs compile runtime C with Zig and link Clang's compiler-rt
runtime statically: ASan with UBSan, or ThreadSanitizer. Install the target's Linux
compiler-rt archives alongside Clang. When preparing such a pack on macOS, set
`MALIGATOR_LINUX_COMPILER_RT_DIR` to the Linux compiler-rt library directory.

A pack compiles the runtime C sources with the execution counts in
`runtime/profile/runtime.proftext`, which the pack's identity covers. The counts need
an `llvm-profdata` of the compiler's LLVM major version: Xcode's for a macOS pack, and
for a Linux pack the one of Zig's Clang. Without it the pack compiles without counts,
as do sanitizer packs. [Releasing](releasing.md#train-the-runtime-profile) describes how
to train them and how a release checks them.

Each pack lives under `<user-cache>/maligator/v1/runtime-packs/<identity>/`, and
preparation reuses the pack whose identity matches the sources and toolchain. The
identity covers the digest of each runtime archive and of the engine's bitcode, so
archives record no member dates or owners, the bitcode records no build directory, and
the Rust build maps the checkout, Cargo home and toolchain directories out of its panic
locations and debug info.

`pack.json` records the size and SHA-256 of every file a link reads from the pack,
including the glibc stubs. Preparation checks them before it reuses a pack and
replaces a damaged one. Before reusing a product or linking, the driver verifies the
pack files and names any missing or damaged file. It can reuse digests for files
with unchanged identities recorded in the current boot, which goes for the program's
sources and manifests too: a build reads only those whose identity changed or was taken
too soon after a write to tell a later one apart. Before accepting a cached executable or
publishing a build, it rechecks the verified identities of the manifest, pack files and
inputs. A change at that point leaves the previous executable and cache head in place.

`maligator build` and `maligator run` take their pack from the CLI's installation
(`runtimePack` in [`src/cli-commands.ts`](../src/cli-commands.ts)). The CLI in a
checkout prepares the target's pack this way, so the first build after a runtime
change compiles the pack and later builds reuse it. `MALIGATOR_RUNTIME_PACK` names a
prepared `pack.json` instead, such as one a CI step prepared or one shipped beside an
installed CLI.

The Linux pack compiles for the versioned glibc target and the baseline CPU in
[`src/runtime-target.ts`](../src/runtime-target.ts), which `pack.json` records as
`glibc` and `cpu`. It needs the
pinned Zig, from `ZIG` or the user cache, and the Rust standard library for the
target. Preparation copies the startup object, C++ runtime and glibc link stubs
that Zig would link, so the linker can write a PIE for the glibc loader. Pack archives
must contain ELF objects for the target. Preparation removes the bitcode sections
from Rust's prebuilt compiler-builtins objects and rejects other LLVM bitcode.

The macOS pack carries text-based stubs of `libSystem` and `libc++` with only the names
its objects import, so a link needs no SDK. Preparation reads those names from the
installed SDK and fails when a system library doesn't export one. Objects that this
machine's C compiler makes, such as C bindings, link against copies of the SDK's own
stubs ([`src/apple-sdk.ts`](../src/apple-sdk.ts)).

## Linker

Every link, on every host and for every target, runs one pinned build of LLD, with its
ELF and Mach-O drivers and no link-time optimizer ([`linker/`](../linker)). A checkout
downloads it into `.cache/linker` and checks its digest. The digest is part of a
product's cache key.

`src/linker-release.ts` pins the LLVM source and the digest of each host's build. To
change either, raise its build number, run the release workflow's linker jobs, and
publish what they upload:

```shell
node scripts/linker.ts                                            # this host's linker, in dist/linker
gh workflow run release-packages.yml --ref <branch> -f linker=true # all three
```

## Products and placement

A native product is an executable: the program's object files linked against a runtime
pack. The driver builds portable images for a prebuilt runner. Tests compare execution
through the portable executor with native code:

```shell
npm run driver -- build entry.ts --product portable -o entry.image
node src/runtime-pack/runner.ts --pack <pack.json>
```

The second command prints the runner. Start the image with `<runner> entry.image
[arguments...]`.

Production placement links the whole executable again, so its bytes don't depend on
earlier builds. `maligator build` uses it. Development placement reserves room for code
and the data each function uses for names, strings and object literals. It patches an
edit into a copy of the previous executable and links again when the edit cannot fit or
the patch cannot resolve a reference. `maligator dev`, `run` and `test` use it on macOS
when the project has no C libraries, and `run` and `test` only with the cache on.

## Builtin lookup

Use a literal specifier in a `process.getBuiltinModule` call in your application
source to link the complete builtin. Runtime lookup returns the complete linked
module, or `undefined` when the module is unavailable. A computed specifier also
reaches the built-ins implemented in TypeScript: a program without runtime eval links
all of them, and an eval-enabled program loads them from its
[runtime compiler component](#runtime-packs). Handing `process.getBuiltinModule`,
`createRequire` or a loader it makes to other code counts as a computed specifier
too, whether the program passes, stores, exports or re-exports it. The compiler
recognizes a `createRequire` from a static or dynamic import of `node:module`, from
`process.getBuiltinModule` and from the `require` of a CommonJS module.

A loader from `createRequire` links a file of the program only where the module that
makes the loader also calls it, with a constant path. Export a function that loads the
file rather than the loader itself.

Without runtime eval, a computed name in a CommonJS module's own `require` links
nothing, since packages often probe for optional dependencies that way. The call
reaches only what the program links already. Call `createRequire(__filename)` for a
loader that resolves any built-in by a computed name.

The compiler can link a smaller installer when every use of a host module is a
static export read. Passing the module object to other code, enumerating it, or
reading computed members keeps its complete surface. The `node:module` API can
load fresh builtins through `createRequire`.

## Language components

Temporal and the Intl services are compiled into every runtime archive. A program links
one only when the engine policy allows it and the program can reach it. The driver
selects a component from the globals and members the program uses
(`src/driver/image/installers.ts`, `src/compiler/member-installers.ts`), and realm
initialization installs it before the primordials lock
(`runtime/src/language_components.h`). Runtime eval and a global object that the
compiler loses sight of keep every component the engine policy allows.

A call such as `value[key]()` keeps the services that the locale methods of its possible
receivers use, as far as its possible keys can name them. With `engine.intl.enabled: false`,
those methods use the locale-insensitive behaviour ECMA-402 allows. In any
other program without the service they throw a TypeError that names it: the compiler saw no
use, for example because code obtained the method by a computed name and called it
elsewhere.

The driver also selects optional intrinsic families such as Date and Map. A
closed program with locked primordials and runtime eval and realms disabled can
omit families its source and host installers cannot reach. For example, filesystem
Stats retains Date because it produces Date objects. A linked Date keeps the
bundled timezone database. Code that can observe the global object by an unknown
key keeps the complete intrinsic surface.

### Locale data

The Rust archive holds no locale data. A pack has it as files under `intl/`, one per group
of services that read the same data and per language, with `und` files for what belongs
to no language, such as the root collation and digits. `runtime/intl-data` writes them
from ICU4X's data crates, which its `Cargo.lock` pins, and from the CLDR tables beside its
source. Pack preparation generates the files from those inputs and fails if a data marker
the runtime asks for is missing. See
[`intl_data_markers.rs`](../runtime/rust/src/intl_data_markers.rs) for the required markers.

A link that includes an Intl service selects the files of its services and of
`engine.intl.languages`, checks them against `intl/index.json` and puts them in one
constant object, `mal_intl_data`. The manifest of a pack lists only the index, so a build
opens no file of a language or service that the program doesn't link, and a program
without Intl opens none. The product records the digest of the selected data: other data
links the product again and leaves the compiled code as it is, and a damaged file fails
the build before it replaces the executable. The runtime reads the data in place through
ICU4X's buffer provider (`runtime/rust/src/intl_data.rs`).

To look at the files, run `node scripts/generate-intl-data.ts <new directory>`.

ICU4X follows a newer CLDR release than Node.js and leaves some data out, such as patterns
for any combination of the fields of a date, names in the forms of `DisplayNames` and the
currencies' plural names. These come out of CLDR instead, from the release that Node.js
formats with. The `scripts/generate-intl-*.ts` scripts write them from the JSON files of
that release (`CLDR_RELEASE` in `scripts/cldr-records.ts`) as tables of text records, in
which a locale holds only what differs from its parent. `DateTimeFormat` chooses its
pattern at run time out of CLDR's, as ICU does (`runtime/rust/src/intl_date_patterns.rs`).

`tests/native/intl-date-matrix.test.ts` and `intl-names-matrix.test.ts` compare dates and
names with the answers that `node scripts/record-intl-matrix.ts date names` recorded. The
`tests/local/intl-*-matrix.differences.json` files list where they differ and why.

`Intl.supportedValuesOf` is a component of its own, which a program links when it mentions
it. `scripts/generate-intl-supported-values.ts` takes its lists from Node.js.

### The global object

The compiler follows the global object and `Intl` from where a program obtains them to
what it reads. Every declaration records what it does with them and with the values that
other code passes to it (`src/compiler/value-flow.ts`), as part of its module's record. A
build joins those records from the declarations that let one of the objects out
(`src/compiler/global-reach.ts`). A build that changes none of the modules the previous
answer rests on keeps that answer. Otherwise it searches again. A program keeps every
global once it stores the object in a data structure, enumerates it, reads it by a name it
computes or passes it to code the compiler can't see.

A non-strict function that is called without a receiver gets the global object as `this`.
Following every such function would keep every global in most CommonJS programs, so an
unbound `this` counts for the names it reads and writes, as in `this.Buffer`. A computed
read such as `this[name]` finds only the globals that the program keeps for another
reason. Read the global from `globalThis` instead.

With `MALIGATOR_DRIVER_PACK` set to the target's manifest,
`npm run driver -- build entry.ts -o app --trace installers.json --trace-installers`
names the function, position and use that selected each component. With `MALIGATOR_TRAP_LEFT_OUT=1`, native
builds make programs that abort where they use a global or an Intl service that the link
left out. Run a test suite with it to check the selection.

## Engine policy and eval

`engine.regexp` and `engine.eval: false` or `"compile-check"` use the same runtime pack.
The compiler records the policy in the image header (`MalEnginePolicy` in
`runtime/src/vm.h`), and the isolate started from that image enforces it. Without
RegExp, `%RegExp%` is not installed and every way to create a RegExp object throws a
TypeError. Without eval, eval and the Function constructors throw an EvalError. The
RegExp engine still links by use.

`engine.eval: true` links the realms pack that carries the
[runtime compiler component](#runtime-packs) instead. Code compiled at run time
carries no host manifest, so an eval-enabled link keeps every language component the
engine policy allows.

The component also loads modules from the disk: `src/compiler/module-loader.ts` resolves,
compiles and links them with the resolver of the build (`src/compiler/packages.ts`), and
`runtime/pack/module_loader.c` reads files and creates the modules. It has file and path
operations of its own, because a Node module that it imported would link into every
program with eval. The image of the program lists the packages its modules come from, and
the header of the loader describes how a file on the disk finds them.

## Rust archive

Packs build Rust with thin LTO and eight codegen units, which is faster on several cores
than the manifest's fat LTO. The linker's unused-section flag (`-dead_strip` or
`--gc-sections`) keeps the Rust functions and data the C runtime references. On ELF
targets, runtime C builds use `-ffunction-sections -fdata-sections` for per-function
removal.

A pack carries Ada and ring beside the Rust archive, and the linker keeps what the
program's installers reference. Ada's static initializers and ring's assembly objects
can stay live once their archives enter the link.

On macOS, Ada links the system's libc++. For Linux, it uses libc++ and libc++abi code
that Zig compiled without exceptions. This keeps the parser's allocation and thread-safe
initialization support without linking the exception runtime.

## Cache layout

Maligator keeps reusable inputs separate from project outputs:

```text
<user-cache>/maligator/v1/artifact-store-v3/actions/     producer/action result manifests
<user-cache>/maligator/v1/artifact-store-v3/blobs/sha256/ immutable content-addressed outputs
<user-cache>/maligator/v1/compiler-store/                the compiler's records, objects and product heads
<user-cache>/maligator/v1/runtime-packs/                 prepared runtime packs
<user-cache>/maligator/v1/portable-runners/              prepared runners for portable images
<user-cache>/maligator/v1/toolchains/                    tool identity and capability probes
<user-cache>/maligator/v1/work/                          disposable compiler/Cargo scratch
<user-cache>/maligator/v1/zig/local/                     Zig cross-build objects and manifests
<user-cache>/maligator/v1/zig/global/                    Zig's shared runtime and libraries
<user-cache>/maligator/v1/programs/                      executables `run`, `dev`, `test` and computed configs start
<project>/.cache/mal-build/production/                   executables `build --production` links
<project>/.cache/mal-build/development/                  executables `build` links without it
<project>/.cache/mal-build/test/                         entries of test programs
<project>/.cache/mal-build/definitions/                  entries of configs and contracts that compute their value
```

The shared cache contains the artifact families this version writes and the metadata
that coordinates cache access. Other entries at the cache root count toward the
same budget and follow the [unowned entry policy](testing.md#cache-ownership).

The user cache lives under `~/Library/Caches` on macOS and under
`$XDG_CACHE_HOME` (default `~/.cache`) on Linux.
`MALIGATOR_CACHE_DIR` replaces `<user-cache>/maligator` as a whole. Cache keys include
relevant source content, producer protocol, normalized feature config, target, the
identity of the tools that produce the artifact, build environment, and exact compile
or Cargo arguments. A C object depends only on the C compiler, so toolchains that
differ in their C++, archive or link tools share compiled objects. Package semver is
recorded as metadata, not used as a blanket invalidation key.

## The record store

The compiler keeps a content-addressed record per module, function and object in
`compiler-store`, which every command shares; `--no-cache` uses a temporary store
instead. An edit compiles again only what its input records changed. A key covers the
compiler's own sources, so another version never reads old records. With
`MALIGATOR_DRIVER_PACK` set, run
`npm run driver -- build entry.ts -o app --store .cache/store --persist full --trace trace.json`
to see what the build reused. Use `--persist keys` to compute keys without writing
records or `--persist off` to build without the store.

Embedded asset snapshots and their compressed copies share the store's blob area
and cache budget. Builds keep their selected blobs available through publication.
If a later build needs a blob that was pruned or damaged, it recreates it from
the asset.

## Compiler helpers

The coordinator starts helper threads once queued work outweighs their startup, up to
what `--jobs`, the cores and the memory allow. Output doesn't depend on the number of
helpers.

## Runtime artifacts

C and Rust outputs are published as immutable blobs only after compilation succeeds; an
atomic action manifest makes the result visible. Runtime GC stress/verification flags
are execution inputs and reuse the same binary. Build-affecting sanitizer, GC, feature,
target, and toolchain dimensions get distinct action keys. Within those dimensions, each
runtime C object is keyed by its actual preprocessed input, and compilation consumes
that captured input. A runtime source change during preprocessing aborts the build
before publishing objects, so concurrent edits cannot pair a cache key with different
compiler input. Feature changes recompile only translation units whose code changed. The
native Rust archive is keyed by its sources, target, tools and build environment, not by
the feature configuration, so every configuration shares it. Final products include
the linked runtime and can also link system libraries or shared C libraries declared
by the application. Test verdicts and benchmark measurements always come from a run.

A restore writes each cached output to a file of its own, and a link reads its own
copies of the objects and archives it links, so neither a running program nor a linker
reads a blob that eviction can pull from under it. On macOS, files of a few megabytes
and up are APFS clones, which share their blocks with the blob until either is written,
so a restored binary takes no extra disk space and a link copies only its small inputs.
Compile and link scratch under `work/` is named after the process that made it, so
maintenance removes what a killed build leaves behind.

Removing `.cache/mal-build` forces project output materialization without discarding
reusable artifacts. `maligator cache status` and `maligator cache prune --dry-run`
inspect the user cache; `maligator cache clear --all` is an intentional full reset.
Normal identity changes invalidate affected actions automatically.

Preparing a Linux pack leases the shared Zig local cache while using it. Pruning evicts
the oldest eligible entries in `zig/local/o` first and invalidates the local manifests
together, since Zig can otherwise treat a missing object as a cache hit. Zig regenerates
the manifests during subsequent builds. The global cache keeps the libraries that cross
targets reuse.
