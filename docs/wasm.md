# Engine-only WebAssembly

The runtime compiles for `wasm32-wasip1` as a synchronous engine reactor, using WASI SDK
34.0 and the Rust toolchain pinned in `runtime/rust/rust-toolchain.toml`. The compiler
writes no Wasm, so `wasm:build` stops with `MAL_COMPILER_UNAVAILABLE`. `wasm:doctor`
checks the toolchain.

Install [WASI SDK](https://github.com/WebAssembly/wasi-sdk/releases/tag/wasi-sdk-34),
set `WASI_SDK_PATH` to its extracted directory, and install the pinned Rust target:

```sh
export WASI_SDK_PATH=/path/to/wasi-sdk-34.0-your-platform
cd runtime/rust
rustup target add wasm32-wasip1
```

The C compiler must use LLVM 23 or newer. Earlier LLVM versions can exhaust memory in
the WebAssembly irreducible-control-flow pass for large functions. LLVM 23 includes the
[reachability
fix](https://github.com/llvm/llvm-project/commit/0a76568db07ec7f5469aa189e10283980e609ef6).
The SDK release is pinned together with its runtime notices in
`runtime/vendor/wasi-sdk/COPYRIGHT`, since its binary archives omit those files.

From the repository root, after the environment and activity checks in `AGENTS.md`:

```sh
npm run wasm:doctor
```

The doctor compiles and runs a small C23 reactor.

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
