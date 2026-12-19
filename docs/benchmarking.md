# Benchmarking

Use this reference when measuring a compiler or runtime change. Working authority and
verification policy live in [AGENTS.md](../AGENTS.md); correctness checks live in
[testing.md](testing.md). Inspect the command plan before a costly run and compare
matched workloads, output parity, source/toolchain identity, and repeated interleaved
pairs. A single pair or a zero exit code does not establish performance acceptance.
Replacing `bench/baseline.json` requires an explicitly authorized `--update`.

For application profiling, use [profiling.md](profiling.md).

Record an authorized complete baseline refresh on the development laptop with
`npm run bench -- --full --update`, on AC power. For a refresh on an allocated Linux
runner, dispatch [Full benchmark baseline](../.github/workflows/benchmark-baseline.yml)
from `main`. It measures every family with the canonical `--full --update` command and
retains the exact revision, runner identity, plan, log, snapshot, and updated baseline.
Download and review the successful run's artifact before committing its baseline;
the workflow does not push changes. A new baseline on a different host does not
establish a performance improvement against the previous host's results.
Snapshots measured on GitHub runners record `source.recorder: "github-actions"`,
and the website's benchmark history leaves them out so its series stays on one
workstation.

## Performance entry points

`bench:performance` is the public performance entrypoint. `gap` compiles each selected
diagnostic case independently, so adding an unselected case does not grow or invalidate
an existing case. Its reports under `.cache/performance/` include per-case compiler
artifact identity, image counts, generated-object measurements, executable size, and
cache outcomes. Use `--plan=json` before execution, `--category` or repeatable `--case`
for focused work, and `--preset confirm --case ID` for deeper selected evidence.

### Executable size

Run `npm run bench:size -- --plan=json` to inspect the fixtures, then
`npm run bench:size` from a checkout with dependencies installed. It builds
small programs using core JavaScript, Web APIs, or Node APIs and the existing bare and
Express HTTP benchmark servers in production mode. It reports file sizes in bytes
and uses `bun build --compile` for compatible fixtures when Bun is on `PATH`.

Each run writes a report under `.cache/bench-size/`. On macOS, it also writes
linker maps and ranks the retained, file-backed symbol bytes by input object and
Rust crate where the linker and symbol names provide that information. The file
sizes include headers, alignment, and other data outside those symbol totals.
On macOS, the command exits with an error if a link map contains a live symbol
from a component forbidden for that fixture. The report identifies the component,
object, and symbol. See the [fixture definitions](../scripts/binary-size.ts) for
the checked components.

Compare reports from the same target, toolchain, and absolute source directory.
The source directory can affect generated symbol names and link layout.

### C library calls

On macOS, `bench:ffi` compares C, Bun FFI, and Maligator FFI against the same
installed shared libraries. Inspect the selected cases and budget before building:

```sh
npm run bench:ffi -- --phase build --sqlite-prefix /opt/homebrew/opt/sqlite --blas-prefix /opt/homebrew/opt/openblas --output .cache/ffi-comparison --plan=json
npm run bench:ffi -- --phase build --sqlite-prefix /opt/homebrew/opt/sqlite --blas-prefix /opt/homebrew/opt/openblas --output .cache/ffi-comparison
npm run bench:ffi -- --phase measure --output .cache/ffi-comparison --budget-seconds 180 --plan=json
npm run bench:ffi -- --phase measure --output .cache/ffi-comparison --budget-seconds 180
```

The prefixes need `include/` and `lib/`. zstd, OpenSSL, and OpenBLAS default to their
`pkg-config` prefixes; override them with `--zstd-prefix`, `--crypto-prefix`, and
`--blas-prefix`.
Use a fresh output directory for each build and measurement. Keep the checkout
unchanged between phases. Repeat `--case MODE` to narrow the modes listed by the plan.

The runner freezes iteration counts after calibration, alternates caller order,
and checks outputs and library resolution. SQLite uses a shared adapter because
the runtimes can embed their own SQLite builds. Each timed adapter export forwards
one call, while zstd and EVP updates call their libraries directly. Both JavaScript
callers use exact BigInt values for `size_t` and pass Buffer views without caching
raw pointers. C and Maligator use matching optimization and linker flags; Bun uses
its own FFI JIT.

`--case blas-dot` returns double-precision dot products. `--case blas-axpy` updates
`y` in place with `y += alpha * x`. Sizes are vector element counts; patterns select
contiguous or strided storage. All callers use the same byte-span adapter around
CBLAS, including its bounds and alignment checks. The JavaScript callers lend
offset `Float64Array` views without copying numeric elements. The runner sets
OpenBLAS and OpenMP thread limits before loading libraries and verifies one BLAS
thread. Exact arithmetic inputs let each caller check every result, skipped stride
slot, and view boundary after timing. AXPY resets its output after warmup.

`--case blas-dot-copy` and `--case blas-dot-view` compare Maligator number-array
copies with const numeric `Float64Array` loans. Both call the same typed-pointer
adapter and perform the same CBLAS dot product. C and Bun use native vectors in
both cases. Input preparation stays outside timing. These modes share iteration
counts calibrated from Maligator's copy path to bound the slower representation;
other modes calibrate from C. This measures an input-representation choice.

`--case sqlite-text` binds reused text through `sqlite3_bind_text` with
`SQLITE_TRANSIENT`. Sizes are UTF-8 byte lengths, covering ASCII and Unicode input.
C and Bun prepare terminated bytes during setup; Maligator converts JavaScript
strings. The selected row's byte count and content hash are checked after timing.

`report.json` retains source and binary identities, latency samples, whole-process
CPU and peak RSS, executable and library sizes, power state, and free disk space.
Latency excludes setup, warmup, and output validation; resource counters include
them. A single round is indicative, and the report does not classify an optimization
or replace a saved baseline.

Use `--owner primordial-methods` to select the grouped primordial microbenchmarks.
Their catalog `methods` list records the methods exercised in each measured workload;
the result is a group workload offset, not an individual method cost. Case `features`
enable optional runtime components only where required, and plans and reports record
the resolved build configuration for each case. Run the date workloads with `TZ=UTC`.
For a bounded local survey, use
`TZ=UTC npm run bench:performance -- gap --owner primordial-methods --samples 5 --target-node-ms 20 --budget-seconds 3600 --plan=json`,
then remove `--plan=json` to execute the inspected selection.

Use `--owner protocols` for the streaming transport workloads: node:http, fetch,
node:net, TLS, HTTPS, WebSocket, and HTTP/2. Most cases run both ends over loopback
in the measured process. Fetch cases ending in `-child` or `-child-sequential`
start the same Node HTTP origin for each client runtime, outside the timed interval.
The async runner records CPU and peak RSS for the measured process. Bulk cases
report KiB as their unit to keep per-unit timing above the report's rounding.
The TLS cases inline the `tests/fixtures/tls` localhost certificates. The HTTP/2 case
enables the `regexp` feature because `node:http2` needs RegExp at startup. Compare
against both hosts with
`npm run bench:performance -- gap --owner protocols --bun /absolute/path/bun`.

Use `bench:performance -- experiment new ID [--from CASE] [--control CASE]` for ignored
scratch work. `experiment run ID` supports `smoke`, `verify`, and `confirm` presets;
promotion refuses collisions and does not add the new case to a default suite unless
`--preset survey` or `--preset quick` is explicit. `experiment remove ID` deletes only
that experiment. `case.mjs` is the only scratch source file and may import only the
committed runtime-gap case runner, keeping the scratch workload self-contained for
comparison and promotion.

Smoke and quick reports are screening evidence, not acceptance.
Pass `--bun /absolute/path/bun` to `bench:performance -- gap` to include Bun on
the same frozen work. Reports retain Bun's executable identity, rotate host order,
and separate kernel samples from process wall time. Bun's separate resource
probes use ordinary execution. Keep the selected workload and scale unchanged
when comparing a retained Maligator binary with a later revision.

Headline timing excludes diagnostics. RSS is process-wide; Maligator allocation and
collection deltas cover the measured window, while its GC pause and peak-live values
cover the separate resource process. Node allocation is sampled and is not directly
equivalent to Maligator's charged managed-heap bytes.

## Paired performance comparisons

Use a paired comparison for Maligator changes instead of reading a single delta
against the committed snapshot:

```sh
npm run bench -- javascript --compare HEAD --runs 5
npm run bench -- --changed --compare HEAD
```

`javascript` retains the original `javascript-v1` workload used on the website.
`javascript-v2` runs a separate single ES module, `bench/javascript-v2.mjs`, through
the same closed/open x compiled/interpreted matrix, with Node as its reference:

```sh
npm run bench -- javascript-v2 --runs 5 --plan=json
npm run bench -- javascript-v2 --mode closed-compiled --runs 5 --json-out .cache/bench-v2/snapshot.json
```

V2 reports total process wall time, including startup and shutdown, and twelve
individually timed, checksum-validated phases: records, dynamic objects, calls,
arrays, Maps/Sets, text, JSON, numbers/dates, binary data, iteration, async, and
allocation. Its final time is the measured script runtime, without phase weighting.
Fixed repetition counts determine the workload mix and must match across engines
and revisions. Both versions retain their measured samples in `samples`; snapshots
store v1 under `javascript` and v2 under `javascriptV2`. Default runs, the performance
portfolio, and website publication continue using v1. V2 comparisons require a
baseline revision containing the v2 runner and workload.

The runner exports the requested Git revision to a temporary directory, shares
dependencies when the lockfiles match, and otherwise installs the baseline with
`npm ci` from its own lockfile. It records both lockfile hashes, warms both trees,
and alternates the base/head execution order. A historical comparison includes
dependency changes as part of the revision. `--changed` maps the Git diff to the smallest relevant
benchmark lanes. It starts with the requested number of pairs and may collect up to
15 while a result remains uncertain. The JavaScript family runs one deterministic
ES module through the probed production native plan across the closed/open x
compiled/interpreted matrix and records the exact compiler, target, optimization
flags, LTO, and strip decisions in its snapshot. The HTTP family runs the fully
closed compiled bare and Express servers.

Every classified metric reports the paired median change and a bootstrapped 95%
confidence interval. Wall time and throughput have no minimum effect size: a
repeatable small gain can count when the interval excludes zero. p99 latency,
RSS, and GC pause metrics require 5%; binary size requires 0.5% and at least 32 KiB.
The outcomes are `improvement`, `regression`, `unchanged`, and `inconclusive`.
Exit 1 flags a classified regression; exit 2 means execution failed or was incomplete.
The classifier also operates on a single pair, whose bootstrap interval cannot
estimate run-to-run variability. Use repeated matched pairs before making a
performance claim. An inconclusive result remains evidence to inspect, not a passing
performance claim.

Raw reports are retained under `.cache/bench-comparisons/`. They include every
completed source snapshot and its checksums, configuration, native plan, resource
counters, and numeric samples. Each run has a directory containing `report.json`,
the original snapshots, and a log per snapshot. The report is written before work
starts and after each pair; `status` distinguishes `running`, `complete`,
`incomplete`, and `failed`. Failed and interrupted runs retain their evidence.
The base revision must contain the paired-runner support; use a recent checkpoint
when investigating older history.

For Express JavaScript profiles without sockets or HTTP parsing, run
`bench/http/express-in-process.cjs`. It calls the existing Express fixture through
`app.handle()`, checks response bodies and statuses on every request, and prints
JSON timings and response oracles. The mix is 60% routes, 20% JSON, and 20% forms.

```sh
node src/index.ts build bench/http/express-in-process.cjs --production \
  --config bench/http/express.config.mts --artifact .cache/express-in-process
EXPRESS_REQUESTS=100000 node bench/http/express-in-process.cjs
EXPRESS_REQUESTS=100000 .cache/express-in-process/bin/maligator
EXPRESS_IN_PROCESS_MODE=raw EXPRESS_REQUESTS=100000 .cache/express-in-process/bin/maligator
```

The default `parsed` mode supplies pre-parsed bodies; `raw` feeds JSON and form
payloads through in-memory Readable streams and the real body parsers. Neither
mode opens a listener. `EXPRESS_ADAPTER_CONTROL=1` measures the same request and
response adapters without Express; raw controls drain the body stream. Keep this
control separate rather than subtracting it from Express timings. Runs warm 10,000
requests before timing; alternate repeated production runs and compare identical
response oracles. `EXPRESS_DURATION_MS` extends a run for physical stack sampling.

Inspect all planned work before a time-sensitive experiment:

```sh
npm run bench -- javascript --compare HEAD --runs 1 --max-pairs 1 --budget-seconds 600 --plan=json
```

Remove `--plan=json` to execute. `--runs` counts measured pairs; each comparison
also warms both sources.

`--budget-seconds` bounds each comparison invocation, including preparation and
warmup. The runner stops its child process group at the deadline and allows a short
shutdown grace period before forcing termination. Exit 2 means failed or incomplete,
never a passing performance claim. Completed snapshots and pairs remain available.
Resume with the same command plus `--resume <run-directory>` and a fresh time budget. Comparisons
capture the baseline and candidate source, including dirty tracked files and
non-ignored untracked files, under the run directory before warmup. Installed
candidate dependencies are copied there; an identical baseline lockfile shares that
copy, while a different lockfile installs its own dependencies. Checkout edits can
continue during the run. Resume reuses the captured revisions and content, even if
the checkout or named baseline ref has moved; options and host identity must match.
Changes to captured source invalidate the run. Old reports without captured inputs
cannot resume.
Only complete pairs contribute metrics; a partial pair is retained but excluded.

### Bounded native runtime and compiler checks

`node scripts/native-micro-compare.ts --base REF --plan=json` describes a focused
comparison of the baseline compiler and the current checkout. Remove `--plan=json`
to execute, or select canonical kernels with repeated `--case ID` arguments:

```sh
node scripts/native-micro-compare.ts --base REF \
  --case stable-shape-properties --case heap-valued-projection \
  --pairs 7 --target-node-ms 80 --budget-seconds 2400 --plan=json
```

The default set contains six call, record, and allocation controls plus seven
property/root-publication probes. The runner archives the baseline under its new
`.cache/native-micro/` evidence directory and uses the same frozen fixture paths
for both compilers. It requires identical dependency lockfiles and native build
plans, records five in-process warmups per invocation, calibrates the shared work
scale against Node with a native timeout cap, and alternates seven measured pairs.
Each sample must match Node's case ID, scale, checksum, and operation count.

`report.json` preserves every sample and complete pair, paired median reduction
and median absolute deviation, source and fixture digests, native toolchain
identity, generated C and compiler artifact bytes, executable and ELF `.text`
bytes, build phases, and cache reuse. The command requires GNU-compatible `size`
for its section measurement. Build timings are single observations with recorded
cache state. They do not establish a build-time improvement. Logs, generated C,
and fixtures remain in the report directory; the disposable baseline archive and
source export are removed. Exit 2 marks failed or incomplete work, and a completed
report does not classify a performance win.

On Linux, `--diagnostics` also retains the exact timed production ELF, a symbol
companion copied before stripping, generated-function sizes, and disassembly.
It requires `llvm-nm-19` and `llvm-objdump-19`. A unique final-link cache key forces
that copy without changing production flags or discarding reusable generated
objects and runtime archives. Reapplying the recorded strip command must reproduce
the measured executable byte for byte; the companion's `.text` bytes and address
must also match. Function indices map symbols to the captured ProgramImage;
inlined or eliminated functions with no final symbol remain unattributed.

`--perf-pairs 3` adds separate counter samples after the ordinary timing pairs and
requires diagnostics. The runner probes PMU availability without changing kernel
policy or privileges. Unavailable counters are explicit, and every counter process
must pass the same output oracle. Counters include startup and five warmups, so
they are whole-process evidence rather than the timed kernel interval. Reports
preserve ordinary timing completeness separately from counter status. The micro
workflow enables both options and uploads one compressed executable bundle per
case, each capped at 31 MiB, alongside the reports and disassembly.

Same-repository pull requests can opt into the `Native performance` workflow with
these labels. Adding a label starts only that family; pushing a new head starts
every currently labeled family. Remove other family labels before a push when
only one family needs to run:

| Label                      | Work per distinct baseline                                                                                                                                            |
| -------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `native-performance`       | Separate `javascript` and `javascript-v2` comparisons in closed-compiled and open-compiled modes, five initial pairs, up to seven pairs, 45-minute comparison budgets |
| `native-micro-performance` | The 13 frozen micro kernels above, seven pairs, a 40-minute total build/run budget                                                                                    |

For a merged change, dispatch `Native performance` with exact `baseline` and
`candidate` commits and select a `suite`. It runs one comparison against that
baseline, without the duplicate cumulative job.

Every family compares the candidate with `git merge-base HEAD PR_BASE_SHA` and,
when different, with `git merge-base HEAD origin/main` for cumulative stacked-PR
evidence. JavaScript and micro jobs have 55-minute ceilings. These checks complement
the ordinary test gate. Use the raw variability and completeness records when
assessing a change.
Classified metrics absent from any source/sample, such as native-build RSS on cache hits,
are listed under `unpairedMetrics` and excluded rather than treated as zero.
Captured source changes during execution invalidate resumption, even if later reverted.
Run `env:check` and inspect cache activity before each resume, since power and CPU
load can change between invocations.

On completion the runner removes both source copies and their dependencies while
retaining reports and snapshots. Interrupted runs, including incomplete HTTP GC
diagnostics, retain the source copies inside the run
directory for resumption. After confirming the run has stopped,
removing its directory discards only that run's evidence and scratch. Shared native
artifacts remain under normal cache management.

`npm run bench -- javascript --compare HEAD --ablate-core-family guarded-direct-call`
compares the normal compiler with a candidate that skips guarded direct-call
emission after plan selection. Discovery, admission, and budget charges stay fixed.

## DX performance exercise

`npm run bench:dx -- <maligator-binary>` creates an isolated representative
Express, Drizzle, Valibot, SQLite, and TypeScript project whose application imports
a chain of local modules. It reports cold and warm `run` and `test` latency, a
`run` after a leaf edit, cold and cached `dev` startup, and a leaf-edit restart.
Development measurements check the application's served revision before and after
the edit; a compiler restart message alone cannot satisfy the check. Use
`--only run`, `--only test`, or `--only dev` for independent lanes, and
`--fresh-cache` to give the selected project a disposable empty user cache. The
generated project and optional fresh cache are removed afterward; `--keep` retains
the project. Add `--assets` after the binary to also `run` a program that reads a
100-file directory in place through `maligator:assets`.

Each sample also reports peak resident set sizes: the CLI process, which holds the
compiler and an in-process application, descendants running another executable,
such as the packaged development runner, and the whole process tree including
compiler workers. The script polls `ps` every 100 ms, so the peaks are lower bounds
and an application that exits between polls reports 0 MB. `--json-out PATH` keeps
every sample with its output and memory.

The exercise records measurements rather than enforcing machine-specific timing
thresholds. Performance changes should compare the same binary, host, and cache
scenario before and after the change.

The development driver rejects child exits while waiting for readiness and checks
the complete HTTP response body. Readiness is bounded to two minutes; shutdown
allows 1.5 seconds for SIGTERM before SIGKILL and waits for stdio to close within
five seconds. Retained diagnostics include final stdout and stderr. Run
`npm run test:unit:full-only -- --run tests/development-driver.test.ts` for the
controlled stale-revision, unfinished-response, early-exit, and ignored-SIGTERM cases.
