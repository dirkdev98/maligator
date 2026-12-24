# Toolchain licenses

The Zig pin in `src/toolchain-fetch.ts` selects the distribution that supplies
these texts.

| File | Upstream source |
| --- | --- |
| `zig.txt` | `LICENSE` |
| `libcxx.txt` | `lib/libcxx/LICENSE.TXT` |
| `libcxxabi.txt` | `lib/libcxxabi/LICENSE.TXT` |
| `libunwind.txt` | `lib/libunwind/LICENSE.TXT` |
| `musl.txt` | `lib/libc/musl/COPYRIGHT` |
| `glibc-notices.txt` | `lib/libc/glibc/LICENSES` |
| `glibc-link-exception.txt` | Linking exception in `lib/libc/glibc/stdlib/atexit.c` |
| `glibc-abi-note-exception.txt` | Linking exception in `lib/libc/glibc/csu/abi-note.S` |
| `glibc-lgpl-2.1.txt` | `COPYING.LIB` from the glibc release that sets the Linux ABI floor |

The LLVM pin in `src/linker-release.ts` selects `lld/LICENSE.TXT`, copied as
`lld.txt`.

The Rust pin in `runtime/rust/rust-toolchain.toml` selects the release tag for
`Rust-MIT`, `Rust-APACHE`, and `Rust-COPYRIGHT`. Their upstream paths are
`LICENSE-MIT`, `LICENSE-APACHE`, and `COPYRIGHT`.

`Rust-std-dependencies` collects the license files from `rust-src` for standard
library dependencies linked into `libmal_rust.a`, and the Unicode and Crossbeam
copyright notices from the distribution's `COPYRIGHT-library.html`. Identical
texts list all their source paths. Recheck the archive members and the installed
`rust-src` when changing the Rust pin.
