# Native builds

How `maligator build` turns a compiled program into a native executable, and how its
caches stay correct. Application-facing setup lives in the
[native toolchain guide](https://maligator.ddv.tools/guides/native-toolchain); this
page is for working on the build pipeline itself.

## Installations

The source-built CLI (`node ./src/index.ts`) resolves its runtime tree and eval
compiler from its own module installation, not from the working directory. The
distributed product CLI instead embeds and materializes those resources, so it is
self-contained. In both cases the working directory remains the application project
root for config, entries, and output caches. Asset specifiers resolve from their
declaring modules. The command layer passes absolute installation paths to native
stages so they can find runtime files independently of the application.

The self-hosted CLI embeds the runtime C sources and Rust crate in `runtime`, with a
prebuilt eval compiler in `compilerWire` (`src/product-builder.ts`). It materializes
these resources when the command needs them. A local native link requests the
compiler wire when it enables eval. `npm run selfhost:cli` exercises a copied CLI
outside the checkout without Node.js.

## Packaged runtime

Each npm platform package includes runtime archives and runners for the default
development flavour, with locked primordials and realms disabled. The launcher
passes the platform package's `runtime-libraries` directory to the native CLI and
its compiler workers. Portable keys cover the sources, target and ABI baseline,
native flags, and pinned Zig producer.

The CLI verifies SHA-256 digests before using packaged files. It executes a matching
runner directly. A local development link can import matching archives under its
local cache keys. Production imports the machine-code Rust, Ada and ring archives
using a separate key for the Rust sources and target ABI. The CLI embeds the C
sources so production builds can compile the C archives with the selected
compiler's LTO settings and optimize across the generated application and its
runtime. Linking the packaged machine-code C archives increases the instruction
count and reduces Express throughput.

Missing or mismatched files fall back to local builds. A local build with
`engine.eval: true` builds the eval component from the compiler wire. Use
`MALIGATOR_PREBUILT_RUNTIME_DIR` to test a different runtime directory and
`--verbose` to see which archives a command uses.

## Toolchain discovery

Native builds use the compiler and capability checks shown by `doctor`. `CC` and
`CXX` override compiler selection. When the default C toolchain cannot build a
production executable, the CLI tries Zig and then installs its pinned Zig release
in the user cache. A build for an explicit `--target` compiles through Zig in
development and production alike, so it uses Zig from `ZIG` or `PATH`, or else
installs the pinned release the same way. `doctor` and `doctor --target <triple>`
report whether the next build will download Zig. The installer verifies the
archive's pinned SHA-256 before extraction.

Local runtime builds compile translation units with the selected C compiler and
collect them into static archives with `ar`. A prebuilt Rust archive skips Rustup
and Cargo discovery. A local Rust build uses the toolchain selected by
`runtime/rust/rust-toolchain.toml` and compiles the Ada URL parser with C++.
When the C runtime has to compile too, Cargo runs in the background beside it and the
eval compiler bake, and both stay within `MAL_BUILD_JOBS`. The C compile takes three
eighths of the limit, at least one job, and Cargo the rest through a jobserver it
shares with rustc and the build scripts' C compiles. When the C compile finishes,
Cargo receives its jobs, up to `CARGO_BUILD_JOBS`.

The C toolchain probe requires the C23 keywords, `#embed` and `__builtin_assume`
used by the runtime.

Discovery, normalized feature booleans, build plan, installation roots, environment
snapshot, and cache root are frozen into one `NativeBuildContext`
(`src/native-build-context.ts`). The C archive, Rust archive, and final linker consume
that same context. The final linker returns a typed result containing the executable
path, exact artifact bundle, and context, so callers such as size tracking cannot
accidentally resolve and measure a different build.

Applications that need the event loop link `host_main.c`. It applies the image's
host installers and drives the loop. This includes applications with a Node or Web
personality and applications that use workers or filesystem I/O without one.
Synchronous applications can link the smaller `test262_main.c` driver.

## Cross builds

An explicit `build --target <rust-triple>` links against the runtime pack prepared
for that target. A source checkout prepares the selected pack automatically. The
arm64 and x86-64 Linux packs build the runtime with Zig.
Linking against a prepared Linux pack needs `ld.lld`. Cross-built executables live under
`.cache/mal-build/production/<rust-triple>/`; `maligator run` remains a native-host
command.

## Runtime packs

The new compiler links an application against a prepared runtime pack: the runtime's
machine objects and a `pack.json` that lists the link inputs and flags. Prepare one
and print its `pack.json` with:

```shell
node bench/poc/pack/prepare.ts                                     # Darwin arm64, on an Apple silicon Mac
node bench/poc/pack/prepare.ts --target aarch64-unknown-linux-gnu   # arm64 Linux
node bench/poc/pack/prepare.ts --target x86_64-unknown-linux-gnu    # x86-64 Linux
node bench/poc/pack/prepare.ts --sanitizer ubsan                   # Darwin UBSan
node bench/poc/pack/prepare.ts --target x86_64-unknown-linux-gnu --sanitizer asan
```

`--realms --runtime-compiler` adds the runtime compiler component to a pack. It is
the compiler frontend built as a portable image, with the executor that runs it, in
`lib/libmal_runtime_compiler.a`. A build with `engine.eval: true` selects a pack with
the component and links it; every other build selects a pack without one. The
component also carries the built-ins implemented in TypeScript as portable images,
so an eval-enabled program compiles only those it imports by name. The first
`import()`, `require` or `getBuiltinModule` that names another one evaluates it in
the program's realm, once per isolate. The build rejects a component that another
compiler revision prepared, or whose built-ins came from other sources than the ones
the build compiles. The component compiles
eval code in a private realm of the running process, so it needs a realms-enabled
pack. A program that leaves `engine.realms` off still runs on that pack, and its
image adds the `shadow_realm_disabled` installer row so no realm creates
`%ShadowRealm%`. An installed CLI reads that pack from `runtime-libraries/eval/`.

Each isolate keeps the plans it compiled, so a repeated `eval` or `Function` with the
same source and context binds a cached plan instead of compiling again. The cache
holds at most 64 plans and 4 MiB, or 1/16 of the heap limit when that is smaller,
and it drops its plans when the heap runs over its limit. `MAL_EVAL_PLAN_CACHE=off`
disables it, a number sets the plan limit, and `MAL_EVAL_PLAN_CACHE_STATS=1` prints
its counters as JSON on stderr when the isolate ends. Compiled code counts toward the
heap limit until its last closure dies, and `process.memoryUsage()` reports it in
`heapTotal` and `heapUsed`, as Node does.

The x86-64 Linux sanitizer pack compiles runtime C with Zig and links Clang's
compiler-rt ASan+UBSan runtime statically. Install the x86-64 Linux compiler-rt
archives alongside Clang. When preparing the pack on macOS, set
`MALIGATOR_LINUX_ASAN_RUNTIME_DIR` to the Linux compiler-rt library directory.

Each pack lives under `<user-cache>/maligator/v1/poc-runtime-packs/<identity>/`, and
preparation reuses the pack whose identity matches the sources and toolchain. The
identity covers the digest of each runtime archive, so archives record no member
dates or owners, and the Rust build maps the checkout, Cargo home and toolchain
directories out of its panic locations and debug info.

`pack.json` records the size and SHA-256 of every file a link reads from the pack,
including the glibc stubs. Preparation checks them before it reuses a pack and
replaces a damaged one. Before reusing a product or linking, the driver verifies the
pack files and names any missing or damaged file. It can reuse digests for files
with unchanged identities recorded in the current boot. Before accepting a cached
executable or publishing a build, it rechecks the verified identities of the manifest
and pack files. A change at that point leaves the previous executable and cache head
in place.

`maligator build` and `maligator run` take their pack from the CLI's installation
(`runtimePack` in [`src/cli-commands.ts`](../src/cli-commands.ts)). The CLI in a
checkout prepares the target's pack this way, so the first build after a runtime
change compiles the pack and later builds reuse it. `MALIGATOR_RUNTIME_PACK` names a
prepared `pack.json` instead, such as one a CI step prepared or one shipped beside an
installed CLI.

The Linux pack compiles like the release runtime archives in
[`src/prebuilt-runtime.ts`](../src/prebuilt-runtime.ts): Zig's versioned glibc target
and the baseline CPU, which `pack.json` records as `glibc` and `cpu`. It needs the
pinned Zig, from `ZIG` or the user cache, and the Rust standard library for the
target. Preparation copies the startup object, C++ runtime and glibc link stubs
that Zig would link, so `ld.lld` can link a PIE for the glibc loader. Pack archives
must contain ELF objects for the target. Preparation removes the bitcode sections
from Rust's prebuilt compiler-builtins objects and rejects other LLVM bitcode.

The driver can also write a Linux PIE directly with `--link standalone`. First
prepare a template with `node src/driver/standalone/prepare.ts --pack <pack.json>`.
Pass `--installers` to match the application's installer set when it uses a subset
of the pack. The writer rejects imports outside the template's fixed exports and
reports any arm64 call that exceeds the branch instruction's range.

## Build modes

Development builds use `-O2`, keep symbols, and do not use LTO. They are intended for
normal iteration and useful native crash diagnostics.

A development build links the dependency images `run` loads plus one application
image instead of one whole program. Each image gets a relocatable native overlay that
depends only on that image, and the binary splices the embedded images at startup, so
an application edit recompiles only the application's objects. `run` and `dev` split
the application further, into images of a few modules each, so an edit recompiles only
its own image, and the images that import it only when its exported names change.

Images link the way modules do. An image publishes the bindings of the modules later
images import, and the loader aliases each import to that slot while it splices
(`runtime/src/module_links.c`). So an import stays a live binding and a namespace object
is shared between images. An image evaluates only after the images before it have
settled, top-level await included. A dependency edit that keeps its exported names leaves
the application image cached. Note that `require` and `import()` across an image boundary
still compile one whole program. Code does not optimize across images,
so measure throughput separately from whole-program development builds.
Embedded assets and each image's bytes go in units of their own, so
an asset edit and an application edit never recompile each other's objects. A build with
`MALIGATOR_DEVELOPMENT_FRAGMENTS=0` links one whole program instead. Worker roots
always link their whole-program images behind the compiled worker registry.

`maligator build --production` still uses `-O2`, adds compile/archive/link LTO when
the selected toolchain passes the LTO probe, and strips native symbols after linking
when the host strip probe succeeds. ThinLTO links keep a code generation cache under
the Maligator cache through whichever form the linker accepts: `ld64`'s
`-cache_path_lto`, lld's `--thinlto-cache-dir`, or the LLVM gold plugin's `cache-dir`
option that GNU ld and gold use. Unsupported LTO or stripping emits a warning and
continues with a valid `-O2` executable. Missing required C2x or C++ link capability
is a hard error. Stripping does not remove Maligator's own JavaScript source-position
tables. ThinLTO compilation uses relative input names so LLVM's module hashes can
match across scratch directories.

When the toolchain probe finds a backend job limit, ThinLTO uses the native build
job budget from `MAL_BUILD_JOBS`. Other linkers use their default. Changing the job
budget keeps compiled objects and linked binaries reusable.

### Clang profiles

Production builds compile the handwritten runtime with clang profile-guided
optimization. `runtime/profile/runtime.proftext` holds counts from the benchmark
programs in LLVM's text format, which every LLVM release reads. A build converts it
with the `llvm-profdata` of the selected clang's release, checks that the runtime's
compiler reads the result, and caches both outcomes. A Zig cross build looks for the
`llvm-profdata` of the LLVM release Zig bundles, such as `llvm-profdata-22`. Without such a tool, or when
the check fails, the runtime compiles as it would without a profile; `doctor` lists
the missing tool.

An application's own profile, from `build --pgo`, replaces the runtime's and covers
its generated units as well. It is converted and checked the same way, but a profile
the compiler cannot read fails the build, because the application asked for it.
`build --pgo-generate` instruments the runtime and the generated units together.

Clang names a static function's profile record after the file it compiles. The
runtime compiles each preprocessed source under a name derived from its logical
path, the same in every installation. Generated files carry the executable's name,
so a profiled build compiles each generated unit from a copy named after its unit
id. Functions edited since training keep their static heuristics until the profile
is retrained.

`MAL_RUNTIME_PROFILE=off` builds without the runtime's profile, for comparisons.
`MAL_RUNTIME_PROFILE=generate` instruments only the runtime of a production build,
and its binaries write counts to `LLVM_PROFILE_FILE` when they exit through `exit(3)`.
`node scripts/clang-profiles.ts train runtime` builds and runs the training programs
this way and rewrites the profile. The `Runtime profile` workflow does that weekly on
Linux and macOS and commits the merged profile to `main`; dispatch it to refresh the
profile before a release.

The product CLI and the self-compile benchmark program, which runs the same
compiler, have profiles of their own. They are too large to commit with every
refresh, so each release trains them and attaches them as gzipped LLVM text, and
`profile/profiles.json` pins the assets of the newest release by SHA-256. A release
builds its CLI with the profile the previous release attached, and benchmarks build
the self-compile program with its pinned profile; neither trains first, so a
measurement depends only on the checked-out revision. Each download lands in the
user cache once, and `doctor` in a source checkout reports and fetches missing ones.
`node scripts/clang-profiles.ts train self-compile|cli --output <file>` trains one
locally.

## Builtin lookup

Use a literal specifier in a `process.getBuiltinModule` call in your application
source to link the complete builtin. Runtime lookup returns the complete linked
module, or `undefined` when the module is unavailable. A computed specifier also
reaches the built-ins implemented in TypeScript: a program without runtime eval links
all of them, and an eval-enabled program loads them from its
[runtime compiler component](#runtime-packs). Handing `process.getBuiltinModule`,
`createRequire` or a loader it makes to other code counts as a computed specifier
too, whether the program passes, stores, exports or re-exports it, or reads it back
through one of its methods such as `valueOf`. The compiler recognizes a
`createRequire` from a static or dynamic import of `node:module`, from
`process.getBuiltinModule` and from the `require` of a CommonJS module.

Without runtime eval, a computed name in a CommonJS module's own `require` links
nothing, since packages often probe for optional dependencies that way. The call
reaches only what the program links already. Call `createRequire(__filename)` for a
loader that resolves any built-in by a computed name.

The compiler can link a smaller installer when every use of a host module is a
static export read. Passing the module object to other code, enumerating it, or
reading computed members keeps its complete surface. The `node:module` API can
load fresh builtins through `createRequire`.

## Development runner

`run`, `dev`, and `test` skip toolchain discovery when a packaged runner matches
the configuration and the project has no C bindings. `test --watch` can use the
same runner to host test applications. Mutable primordials need a local runner.
When shipped Rust archives match the host, the local build compiles only C.
The linked-binary cache gives projects
with the same runtime flavour and toolchain one executable. The runner resolves
installers by name so it can use different host and language components in each
image. It links Ada and the C++ runtime so it can load images that parse URLs. Each
image records its own RegExp and eval policy. A runner for `engine.eval: true` also
links the eval compiler. Compiler defines that change native code enter the cache key.

The shared runner loads C bindings from cached shims before it loads any images.
Building a shim needs Clang. Set `CC` to its executable if the CLI cannot find it.
Each shim links its library and supplies an installer to the runner.
Its cache key covers the contract, headers, library sources and files, compiler, and
FFI runtime interface. If a library needs the executable link, Maligator links the
project's libraries together in a local runner. `maligator ffi check` reports the
reason. Executables produced by `build` link their bindings directly.

## Language components

Temporal and the Intl services are compiled into every runtime archive. A program
links one only when the engine policy allows it and the program can reach it: the
compiler lists the component's installer in the image's host manifest
(`src/compiler/frontend/engine-components.ts`), that reference links the component's
own translation unit, and realm initialization installs each selected component
before the primordials lock (`runtime/src/language_components.h`). Runtime eval, a
global object handed to unknown code, and every image of a linked development build
retain all allowed components; a member read by an unknown key retains Temporal and
the services behind the locale-sensitive methods. Without a component, those methods
use the locale-insensitive behaviour ECMA-402 allows. Drivers that load wire images,
such as the development runner, link every component their engine policy allows,
since those images name components only by installer name.

The same manifest selects optional intrinsic families such as Date and Map. A
closed program with locked primordials and runtime eval and realms disabled can
omit families its source and host installers cannot reach. For example, filesystem
Stats retains Date because it produces Date objects. A linked Date keeps the
bundled timezone database. Code that can observe the global object by an unknown
key keeps the complete intrinsic surface.

## Engine policy and eval

`engine.regexp` and `engine.eval: false` or `"compile-check"` leave the C runtime
archive unchanged, so those configurations of a flavour share one archive. The
compiler records the policy in the image header (`MalEnginePolicy` in
`runtime/src/vm.h`), and the isolate started from that image enforces it. Without
RegExp, `%RegExp%` is not installed and every way to create a RegExp object throws a
TypeError. Without eval, eval and the Function constructors throw an EvalError. The
RegExp engine still links by use.

`engine.eval: true` links the realms pack that carries the
[runtime compiler component](#runtime-packs) instead. Code compiled at run time
carries no host manifest, so an eval-enabled link keeps every language component the
engine policy allows.

## Rust archive

Native builds select one Rust archive. Fixed images whose providers can run
without Rust's standard library use the `no_std` archive. Rustls I/O, Argon2 and
Temporal's TZif provider use the full archive. Drivers that resolve installers
by name, eval and realms also use the full archive. Release packages keep ICU
data in the full archive. A source build can include ICU in the `no_std` archive.

The Rust release profile uses fat LTO with one codegen unit to share code across
providers. The linker's unused-section flag (`-dead_strip` or `--gc-sections`)
then keeps the Rust functions and data the C runtime references. Where that
flag works on ELF targets, runtime C builds use `-ffunction-sections
-fdata-sections` for per-function removal.

Native builds publish Ada and ring beside the Rust archive. A link from fixed
images selects Ada and its C++ runtime from the application and worker installer
lists. Shared runners and linked development builds that resolve installers by name
include Ada. Ada's static initializers and ring's assembly objects can stay live
once their archives enter the link.

A host build of Ada on macOS links system libc++, and Zig supplies its own libc++.
The npm packages ship the libc++ and libc++abi archives Zig compiled Ada against,
because those headers call routines an older system libc++ lacks.

Linux prefers LLD when the compiler can use it. GNU ld can require both
components before discarding unused sections, so its fallback links both.
Without the host personality, that fallback uses a static C++ runtime when the
capability probe succeeds. For ordinary Zig Linux builds, Ada uses libc++ and
libc++abi code compiled without exceptions. This keeps the parser's allocation
and thread-safe initialization support without linking the exception runtime.
Wasm builds compile only the configured features.

## Cache layout

Maligator keeps reusable inputs separate from project outputs:

```text
<user-cache>/maligator/v1/artifact-store-v3/actions/     producer/action result manifests
<user-cache>/maligator/v1/artifact-store-v3/blobs/sha256/ immutable content-addressed outputs
<user-cache>/maligator/v1/compiler-store/                the new compiler's records, objects and product heads
<user-cache>/maligator/v1/frontend-v3/                  serialized VM and compiler images
<user-cache>/maligator/v1/linked-images-v3/             references to linked frontend and test images
<user-cache>/maligator/v1/poc-runtime-packs/             runtime packs prepared for the new compiler
<user-cache>/maligator/v1/thinlto/                       the linker's ThinLTO code generation cache
<user-cache>/maligator/v1/toolchains/                    tool identity and capability probes
<user-cache>/maligator/v1/work/                          disposable compiler/Cargo scratch
<user-cache>/maligator/v1/zig/local/                     Zig cross-build objects and manifests
<user-cache>/maligator/v1/zig/global/                    Zig's shared runtime and libraries
<project>/.cache/mal-build/production/                   executables `build` and `run` link
```

The user cache follows the platform convention (`~/Library/Caches` on macOS,
`$XDG_CACHE_HOME` or `~/.cache` on Linux, and LocalAppData on Windows);
`MALIGATOR_CACHE_DIR` replaces `<user-cache>/maligator` as a whole. Cache keys include
relevant source content, producer protocol, normalized feature config, target, the
identity of the tools that produce the artifact, build environment, and exact compile
or Cargo arguments. A C object depends only on the C compiler, so toolchains that
differ in their C++, archive or link tools share compiled objects. Package semver is
recorded as metadata, not used as a blanket invalidation key.

`maligator build --print` writes generated C to stdout and stops before native
compilation, linking, or artifact publication. Add `--production` to inspect the
optimized program. A subsequent build can reuse that frontend cache.

Parallel compiler roots hand off generated artifacts through an owned temporary
directory, keeping their byte size out of worker message budgets. After the workers
join, the parent verifies sizes and digests and restores the images before releasing
the files. Returned images remain usable after the compilation closes.

Normal builds restore cached VM definitions before generated-C emission, skipping
unchanged graph, semantic, optimization, allocation, and lowering work while
preserving native-code metadata. The frontend verifies file contents when the
build needs an image and recompiles if that check fails. Cache validation includes the resolver's file-kind
and package-identity observations, so newly preferred paths invalidate a warm build
without reparsing an unchanged graph. Owner and worker observations must still agree
when compiled images are published. An ordinary production build can reuse emitted
C for the same compiler images, worker entries, and asset snapshots. Build producers
still run and assets are collected before source reuse, so an asset-only edit reaches
the executable. Generated units and the driver use independently content-addressed
objects, which avoid repeated C compilation. The product CLI writes each root's
generated units before emitting the next root or preparing native runtime artifacts.
Only file identities and unit metadata remain live during runtime preparation.
Development overlays cache each unit's C source separately from its metadata. Total generated output can
exceed the host engine's string limit without serializing one aggregate string
or expanding C source through JSON escaping. A generated unit (including the eval
compiler overlay) is keyed by its expanded body plus the expanded header
declarations that body can reach, so a runtime header edit only recompiles units
that use what changed. Intrinsic slots are declared in every build for the same
reason: eval-enabled feature sets that share a realm layout share one overlay.
Pragmas, emitted definitions, and anything the slicer cannot classify are always
part of the key. Debug builds and large preprocessed inputs stream a hash of the
whole expansion instead. A memo keyed by the raw unit and header contents means a
warm build never preprocesses its units. Embedded bytes (assets, and the
images of a development build) live in header-free units keyed by their text and the
embedded files' content digests. These units are never preprocessed: an expansion
spells each byte out as a C literal, multiplying its processing and storage cost.
An asset or image object is reused until its bytes change.
The product CLI stages content-addressed asset snapshots alongside its generated
C, so embedding them uses the same relative file names in each build directory.

Definitions are assigned to deterministic, edit-local hash partitions with a soft
scheduling target. An indivisible definition may exceed it. Native functions
above the compilation cost budget retain their bytecode entry; this budget does
not reject valid programs or data. Generated source, cache restoration, printing
and hashing use chunks rather than aggregate strings. A function's
partition key names its source file relative to the project directory, so a project
compiled from another location keeps its units. Code and data units remain separate,
and worker count affects only scheduling. Application functions (project sources
outside `node_modules`) get their own code units, so an edit to an application
function body leaves the dependency objects cached. Compiled bodies are named after
their partition keys and read every image index (function, global, string, BigInt
and template) from a link table in separate data units, so adding or removing a
function recompiles only the code units that hold the changed functions. Small
builds partition link tables together to limit object count. Large builds group
link tables by code partition and place cross-unit call targets in separate units
so ThinLTO recompiles fewer callers after local indices change. Normal output
reports frontend, generated-C, toolchain, and native cache hit/miss status plus the
final executable path.

C and Rust outputs are published as immutable blobs only after compilation succeeds;
an atomic action manifest makes the result visible. Runtime GC stress/verification
flags are execution inputs and reuse the same binary. Build-affecting sanitizer, GC,
feature, backend, optimization, target, and toolchain dimensions get distinct action
keys. Within those dimensions, each runtime C object is keyed by its actual
preprocessed input, and compilation consumes that captured input. A runtime source
change during preprocessing aborts the build before publishing objects, so concurrent
edits cannot pair a cache key with different compiler input. Feature changes recompile
only translation units whose code changed. The native Rust archive is keyed by its
sources, target, tools and build environment, not by the feature configuration, so
every configuration shares it. Final products stay statically linked and
self-contained. Test/program verdicts and benchmark measurements are always executed
and are never cache entries.

A restore writes each cached output to a file of its own, and a link reads its own
copies of the objects and archives it links, so neither a running program nor a linker
reads a blob that eviction can pull from under it. On macOS, files of a few megabytes
and up are APFS clones, which share their blocks with the blob until either is
written, so a restored binary takes no extra disk space and a link copies only its
small inputs. Compile and
link scratch under `work/` is named after the process that made it, so maintenance
removes what a killed build leaves behind.

Removing `.cache/mal-build` forces project output materialization without discarding
reusable artifacts. `maligator cache status` and `maligator cache prune --dry-run`
inspect the user cache; `maligator cache clear --all` is an intentional full reset.
Normal identity changes invalidate affected actions automatically.

Set `MALIGATOR_LINK_SCRATCH_DIR` to a caller-owned directory when building a
disposable batch of programs. Each program's final link is reusable within the
batch. Remove the directory after its readers finish to release those links and
private runner copies. Compiled objects, runtime libraries and reusable runner
actions stay in the shared cache.

Cross builds lease the shared Zig local cache while using it. Pruning evicts
the oldest eligible entries in `zig/local/o` first and invalidates the local
manifests together, since Zig can otherwise treat a missing object as a cache
hit. Zig regenerates the manifests during subsequent builds. The global cache
keeps the libraries that cross targets reuse.
