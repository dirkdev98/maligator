# Engine-only WebAssembly

Maligator can build a synchronous engine reactor for `wasm32-wasip1`, using WASI SDK
34.0 and the Rust toolchain pinned in `runtime/rust/rust-toolchain.toml`. The compiler
has no Wasm output yet, so `wasm:build` stops with `MAL_COMPILER_UNAVAILABLE`.

Install [WASI SDK](https://github.com/WebAssembly/wasi-sdk/releases/tag/wasi-sdk-34),
set `WASI_SDK_PATH` to its extracted directory, and install the pinned Rust target:

```sh
export WASI_SDK_PATH=/path/to/wasi-sdk-34.0-your-platform
cd runtime/rust
rustup target add wasm32-wasip1
```

The C compiler must use LLVM 23 or newer. Earlier LLVM versions can exhaust memory
in the WebAssembly irreducible-control-flow pass for large generated functions. LLVM 23 includes the
[reachability fix](https://github.com/llvm/llvm-project/commit/0a76568db07ec7f5469aa189e10283980e609ef6).
The SDK release is pinned together with its runtime notices in
`runtime/vendor/wasi-sdk/COPYRIGHT`, since its binary archives omit those files.

From the repository root, after the environment and activity checks in `AGENTS.md`:

```sh
npm run wasm:doctor
npm run wasm:build -- --entry tests/fixtures/wasm/entry.mts --output .cache/wasm/fixture.wasm
```

The doctor compiles and runs a small C23 reactor. Use `--config` to select a build
config for the reactor.

The default reactor profile has locked primordials and RegExp enabled. The build
requires eval, realms, Intl and Temporal to be disabled. It rejects embedded
assets, host module imports and direct references to host globals such as
`fetch` and `process`. Computed global access reads the reactor's own global
object.

The build shares the normal compiler, feature derivation, cache leases and verified
artifact store. Its source, C object, archive, Rust library and link stages have
separate producer identities. Source generation includes the entrypoint, module
goals and resolved edges, compiler implementation and resolved parser bundle.
Equivalent checkouts share generated C; programs using `import.meta` or CommonJS
retain their observable module paths in the identity.

C objects include their source, headers and generated `.inc` files, normalized
runtime paths, command flags and toolchain identity. A change to one runtime C
body does not invalidate every other object. Linking keys include the ordered
input digests and complete link recipe. Changes to logging or timeouts do not
invalidate these artifacts; changes to output behavior not expressed by the recipe
require a stage protocol bump.

Compatible Rust feature builds reuse a locked Cargo target under `work/wasm-rust`.
The target identity includes Rust sources, manifests, toolchain and build options;
each feature selection publishes its own immutable library. Build worker counts
do not affect artifact identity. Successful action scratch is removed, while failed
builds retain command logs under `work/wasm`. No source patching is used.
The default maximum linear memory is 256 MiB, including a 16 MiB C stack. General
stackful scheduling, native process APIs and Wasm threads are unsupported.

## Embedding ABI, version 1

Instantiate the module with WASI preview-1 imports and initialize its reactor before
calling `mal_wasm_init`. Browser consumers bundle a WASI shim; Node checks use
`node:wasi`. Filesystem preopens are unnecessary. The TypeScript `WasmEngine` in
`src/wasm-embedding.ts` handles allocation, memory-view refresh, output ownership,
status decoding and disposal.

An entry installs named functions on `globalThis`. Each call accepts one UTF-8 string
argument and returns a value converted to a UTF-8 string.

| Export                                                | Contract                                                                                                      |
| ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `mal_wasm_abi_version()`                              | Returns 1.                                                                                                    |
| `mal_wasm_init()`                                     | Executes the compiled entry once; returns status.                                                             |
| `malloc(bytes)`, `free(pointer)`                      | Caller-owned input buffers in linear memory.                                                                  |
| `mal_wasm_call(name, nameLength, input, inputLength)` | Calls the named global with a string; returns an engine-owned output pointer.                                 |
| `mal_wasm_output_length()`                            | Output byte length, without a trailing NUL.                                                                   |
| `mal_wasm_status()`                                   | 0 success, 1 JavaScript exception, 2 invalid state/diagnostic conversion failure, 3 allocation or size limit. |
| `mal_wasm_release()`                                  | Frees output; the next call also releases the previous output.                                                |
| `mal_wasm_collection_count()`                         | Collection counter when runtime GC statistics are enabled.                                                    |
| `mal_wasm_dispose()`                                  | Releases output and VM state.                                                                                 |

Inputs must point to valid, caller-allocated buffers until the call returns. Names
are 1–256 bytes, input is at most 512 KiB, and output is at most 8 MiB. Refresh all
typed-array views after allocation or calls because memory growth can detach earlier
views. Copy the output before releasing it. A trap or unrecoverable allocation
failure requires a fresh instance. Recoverable JavaScript exceptions leave the
engine usable for subsequent calls.

Runtime portability preserves the main fiber's GC roots and lifecycle while omitting
native stack switching. Optional process-CPU profiling, POSIX signal controls and
page-release hints are unavailable. Normal GC, stress collection and verification
remain active. The tests exercise errors, recovery, limits and actual collections.
