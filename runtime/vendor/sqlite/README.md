# SQLite amalgamation

- Version: 3.54.1
- Release number: 3540100
- Upstream archive: https://sqlite.org/2026/sqlite-amalgamation-3540100.zip
- Archive SHA3-256: `92281c86e2957f9b9305890f9ac04204caa7b677cc868dc326d942689df28e30`
- `sqlite3.c` SHA-256: `0c657666d819f261cc4007526ad57e1669de9949df7a8ea847aa284a2bf0ee52`
- `sqlite3.h` SHA-256: `d6c84557261893439b341d2e6c35187ae3ea24fbfd843ad94616f72d89242b8c`
- Retrieved: 2026-11-10

Only the official `sqlite3.c` and `sqlite3.h` deliverables are vendored. SQLite
has dedicated both files to the public domain:
https://sqlite.org/copyright.html

Do not add the archive's shell or build-system sources here. The compiler embeds
this directory as a build asset and compiles `sqlite3.c` into the host archive;
generated applications never depend on a system-installed SQLite library.

## Compile-time options

`runtime/src/host/sqlite_options.h` holds the options. The runtime build forces it
into `sqlite3.c` with `-include` (see `runtimeLayout` in `src/runtime-build.ts`), and
`runtime/src/host/sqlite.c` includes it before `sqlite3.h`, so the amalgamation and
the host layer see the same API. The header is part of the runtime source digest, so
changing an option rebuilds the runtime archives on every target.

The set matches the SQLite that Node bundles, so `node:sqlite` programs get the same
virtual tables and SQL functions: FTS3 with the parenthesized query syntax, FTS5,
R*Tree with Geopoly, `dbstat`, the math and percentile functions, column metadata,
the session extension with the pre-update hook, and RBU. Options whose defaults
already match Node are not repeated. Compare the `ENABLE_*` entries of
`pragma_compile_options` with Node's when updating either.
