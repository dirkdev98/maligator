# Benchmarking

Use this reference when measuring a compiler or runtime change. Working authority and
verification policy live in [AGENTS.md](../AGENTS.md); correctness checks live in
[testing.md](testing.md). Inspect the command plan before a costly run and compare
matched workloads, output parity, source/toolchain identity, and repeated interleaved
pairs. A single pair or a zero exit code does not establish performance acceptance.
Replacing `bench/baseline.json` requires an explicitly authorized `--update`.

The `npm run bench` families are `javascript`, `javascript-v2`, `http`, and
`self-compile`. Default runs select `javascript` and `http`; `--full` selects all four.
Keep source-hosted DX
measurements (`npm run bench:dx -- --source`) separate from AOT self-compilation.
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

`bench:compiler-scale` writes `.cache/compiler-scale/report.json` by default.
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

`bench:performance -- portfolio --baseline REF` is the broad acceptance path. Its
versioned, fixed-weight portfolio delegates to app-batch, compiler-app, JavaScript,
HTTP, and self-compile owners. Missing families remain incomplete and are never
reweighted. A smaller related regression may be outweighed by a larger portfolio win,
but every regression remains visible and explicit per-family guardrails still apply.
Acceptance uses the fixed-weight geometric aggregate of family median cost ratios.
Its interval comes from deterministic paired resampling within each family, with
families resampled independently because sequential family runs do not share round
identities. Individual inconclusive family classifications therefore do not veto a
supported aggregate result. There is no minimum percentage gain: a positive
aggregate whose interval excludes zero can count, subject to the family regression
guardrails. Reports retain the estimator, seed, iteration count,
family contributions, assumptions, and a warning when the small number of pairs makes
bootstrap calibration weak; bootstrap iterations are not additional measurements.
One-pair runs remain screening evidence and cannot produce an acceptance decision.
Families run independently under their declared budgets. JavaScript uses the
production closed-compiled mode and HTTP uses one-second scenarios. Self-compile
builds each exact revision's production compiler once, with the self-compile profile
that revision pins, then runs the requested
interleaved pairs over one frozen baseline source graph and requires each revision's
native output to match its Node-hosted output. Self-compile instrumentation, owner,
and resource samples remain in the specialized command and
are not repeated inside portfolio samples. JavaScript and HTTP still use their full
benchmark snapshots, including their resource probes; their family budgets include
that work. Alternate modes and longer HTTP samples remain specialized diagnostics.
Families run in manifest order, so compiler-app, app-batch, JavaScript, and HTTP
usually provide broad preliminary evidence before the deliberately longer
self-compile acceptance tail. The default whole-portfolio budget includes three
warmed self-compile pairs; a smaller explicit budget may retain earlier family
results but must leave the portfolio incomplete.
The specialized benchmark commands remain available for their owning diagnostics;
the performance entrypoint supersedes them as the normal experiment and acceptance
workflow. None of these commands updates `bench/baseline.json`.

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
closed compiled bare and Express servers. `--full` adds the slower fully closed
self-compile family, built with the production native plan and the pinned
[self-compile profile](native-builds.md#clang-profiles), like the release CLI.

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
npm run bench -- self-compile --compare HEAD --runs 1 --max-pairs 1 --budget-seconds 600 --plan=json
```

Remove `--plan=json` to execute. `--runs` counts measured pairs; each comparison
also warms both sources. A self-compile snapshot includes a native build, a warmup
pair, the requested measured pairs, phase/counter/owner
instrumentation, and a resource pair. A one-pair comparison can therefore exceed
ten minutes. The plan reports this additional work explicitly. Each snapshot also
records the self-compiler executable and code-section sizes, and static counts from
the warmup pair's emitted C: root publication stores and clears, inactive-mask
publications, register stores of undefined, throw checks, and runtime call sites.

`--budget-seconds` bounds each comparison invocation, including preparation and
warmup. The runner stops its child process group at the deadline and allows a short
shutdown grace period before forcing termination. Exit 2 means failed or incomplete,
never a passing performance claim. Completed snapshots and pairs remain available;
single-family self-compile comparisons also checkpoint between stages. Resume with
the same command plus `--resume <run-directory>` and a fresh time budget. Comparisons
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

| Label                         | Work per distinct baseline                                                                                                                                            |
| ----------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `native-performance`          | Separate `javascript` and `javascript-v2` comparisons in closed-compiled and open-compiled modes, five initial pairs, up to seven pairs, 45-minute comparison budgets |
| `native-micro-performance`    | The 13 frozen micro kernels above, seven pairs, a 40-minute total build/run budget                                                                                    |
| `native-compiler-performance` | One source-only compiler program, two native captures built with `--program` pointing to it, then parser and shape slices with five pairs each                        |

For a merged change, dispatch `Native performance` with exact `baseline` and
`candidate` commits and select a `suite`. It runs one comparison against that
baseline, without the duplicate cumulative job.

Every family compares the candidate with `git merge-base HEAD PR_BASE_SHA` and,
when different, with `git merge-base HEAD origin/main` for cumulative stacked-PR
evidence. JavaScript and micro jobs have 55-minute ceilings; ordinary compiler jobs
have a 120-minute ceiling. Native compiler captures use 30-minute build budgets, the parser
slice has an eight-minute comparison budget, and the shape slice has a 25-minute
budget. Revision comparisons allow 30 minutes per native capture and full-input
measurement within a 260-minute job. Their Node comparisons use source-only captures
and continue independently if native preparation fails. The explicit memory-policy
comparison allows longer preparation and full-input measurement within a job capped
at 270 minutes. The compiler lane checks Node and Bun output on
the same frozen input and retains its build
events, captured source identities, output digests, resource logs, and partial reports. The
workflow uploads slice evidence before full-input comparisons, retains evidence even
on failure, preserves failing exit codes, and
does not update benchmark baselines. These checks complement the ordinary test
gate; use the raw variability and completeness records when assessing a change.
Classified metrics absent from any source/sample, such as native-build RSS on cache hits,
are listed under `unpairedMetrics` and excluded rather than treated as zero.
Captured source changes during execution invalidate resumption, even if later reverted.
Run `env:check` and inspect cache activity before each resume, since power and CPU
load can change between invocations.

On completion the runner removes both source copies and their dependencies while
retaining reports and snapshots. Interrupted runs, including incomplete HTTP GC
diagnostics, retain the source copies and self-compile scratch inside the run
directory for resumption. After confirming the run has stopped,
removing its directory discards only that run's evidence and scratch. Shared native
artifacts remain under normal cache management.

`npm run bench -- javascript --compare HEAD --ablate-core-family guarded-direct-call`
compares the normal compiler with a candidate that skips guarded direct-call
emission after plan selection. Discovery, admission, and budget charges stay fixed.

## Compiler policy overlays

Use `bench:policy` on macOS to score replacement compiler files against HEAD.
Pass `--base REF` to pin all three commands to the same commit as HEAD moves.
Each build starts from a Git archive and a cold Maligator cache.

```sh
npm run bench:policy -- evaluate --set training --output .cache/policy-search/head
npm run bench:policy -- evaluate --set training --output .cache/policy-search/candidate \
  --overlay src/compiler/core/core-optimization-policy.ts=/tmp/policy.ts
npm run bench:policy -- front
WASI_SDK_PATH=/path/to/wasi-sdk-34.0 npm run bench:policy -- judge --member MEMBER_ID
```

The training set runs both JavaScript fixtures and a fixed in-process Express
request count. The report records raw samples, medians, output digests, and
percentage changes from the base. It measures retired instructions in the program,
Node compiler, Clang, and linker, program peak memory footprint, generated C bytes,
and executable `__text` bytes. The Node, Clang, and linker counts make up compile
cost. Wall times are indicative. The report's total wall time covers the whole
evaluation, including both sides when they run together.

The base builds each workload three times to measure the spread in compile cost.
Each candidate builds once. For runtime, each side uses only its first binary. The
report records its first launch as `firstLaunch` and uses the repeat launches in
`runtime` for medians, deltas, and base spread. When both sides build in one
evaluation, the runner alternates base and candidate launches, starting with their
first launches. A saved base report supplies repeat samples for later comparisons.
Use `--samples N` to set the number of repeat launches per side (default 3) and
`--plan=json` to inspect a run.

Identical overlay paths and bytes reuse the saved result for the same base, host,
and measurement settings. The frontier considers valid training results only. It
compares equally weighted geometric means of the per-workload ratios to the base.
Training output must match the base after removing timing fields.

Judge selected members on the frozen self-compile graph and the website server.
The holdout uses the same cold builds and runtime sampling.
The emitted C and wire from each native self-compiler must match its Node-hosted
counterpart. The website build uses the real server with archived pages, plain
documentation, and generated Explorer bundles and WASM. The first holdout run
prepares the shared assets from the checkout's HEAD using the WASI SDK and Rust
`wasm32-wasip1` target. Later runs reuse the frozen assets by digest. Each sample
checks a fixed loopback request sequence against the base, then stops the server
to collect its counters.

## Short compiler macro-benchmarks

On battery, extract a few seconds of compiler work without running a full
self-compile. Both `--baseline` and optional `--candidate` accept a Git revision or an existing
source checkout; the candidate defaults to the current working tree:

```sh
npm run bench:compiler-macros -- --baseline HEAD --plan=json
npm run bench:compiler-macros -- --baseline HEAD --seconds 2 --pairs 3 --output .cache/compiler-macros
```

The runner exports both sources into temporary directories, overlays identical
benchmark fixtures, and removes the exports in `finally`. `roots` replays the 24
largest execution graphs captured by compiling the baseline accessor fixture;
`backedges` runs native backedge discovery on those same graphs. `accessors` walks
real Core storage, kernel columns, and opcode registry entries. `headers` compares
checked kind/descriptor/payload reads with the revision's header API when available.
`versions` queries fixed change domains from a parameterized Core traversal between
body edits; `versions-module` retains the module-scope traversal as a holdout.
`value-kinds` alternates number and string seeds in a fixed Core dependency chain,
consuming both kind masks and integer proofs.
`canonical-roots` replays move/phi cycles with unique and mixed external roots,
consuming the complete canonical mapping. `dominance` builds fresh CFG and dominator products for a fixed mix of single-block
and branched functions, consuming both parent links and dominance queries.
`errors` alternates valid instruction reads with caught invalid-ID failures, checking
the actual diagnostic text. `optimizer` runs
the Node compiler on the frozen baseline accessor graph, through runtime-image
serialization. `lowering` replays both backend realizations from sealed optimized Core;
its timer includes shared preparation and backend verification, with C and wire
checksums computed outside the timer. `flow` replays six analysis engines and four consumers per engine over unchanged Core functions,
starting each replay with cold transfer state. `flow-membership` warms stable
transfers, then appends unrelated functions between repeated consumer queries.
`constants` compacts a captured
compiler image with an unused trailing constant; `emission` renders that image.
`emission-io` also encodes UTF-8, hashes the complete output, and writes each unit;
its checksum must match across revisions. Revisions predating chunked sources
receive the shared writer as a fixture dependency and use their flat-source path.
`target-lowering` replays both backend realizations on either host from a frozen
source extraction of the baseline's execution-liveness module. Imports become unknown
global bindings and its three exported functions remain reachable; this measures the
backend on representative compiler control flow, rather than executing that module.
Setup and emitted-C/runtime-wire digest checks sit outside the lowering timer.

Every case except `optimizer` and `lowering` runs on Node and compiled native binaries.
Use `--cases roots,backedges` or `--hosts node` to narrow the selection.

Calibration runs only on the baseline and fixes the iteration count for both
revisions. One warmup per revision precedes alternating pairs. Timed regions
exclude startup and input parsing; native checks also match the Node checksum.
The executable macros require the same checksum across revisions; optimizer
output must remain deterministic within each revision because code-generation
decisions can change runtime-image bytes. The report records source and fixture
hashes, power state, raw samples, and output checksums. Preparation counts against `--budget-seconds` (default 600).
These slices diagnose mechanisms; full self-compile and CI acceptance remain
separate. No saved benchmark baseline is replaced.

For ordinary full self-compilation without the comparison workflow's diagnostic
passes, use `scripts/bench-quick.ts`. It accepts immutable Git revisions or existing
checkouts and records each revision's Node output oracle before native timing:

```sh
node scripts/bench-quick.ts --baseline REF --candidate HEAD --workload self-compile-node --pairs 3 --budget-seconds 900 --output .cache/self-node --plan=json
node scripts/bench-quick.ts --baseline REF --candidate HEAD --workload self-compile --pairs 3 --budget-seconds 1800 --output .cache/self-native
```

`self-compile-node` needs no native toolchain. Both modes freeze the same baseline
input, alternate fresh processes, and check every output against its revision's
Node oracle. Each child records its exit status and separate digests for the
ordered C units, wire image, normalized diagnostics, and optimizer decisions with
timings removed. Use the same immutable ref for both arms to measure A/A noise
with one compiler per host.

Read `manifest.json` for the frozen inputs, driver and revision identities,
toolchain, PGO, child environment, host limits, and cache policy. The timed child
invokes the compiler directly with fresh input and output state. The production
compiler build can reuse native build artifacts. Each sample records wall time,
user and system CPU time, and peak RSS. macOS also records retired instructions
and cycles when available. Diagnostic native children collect the runtime's
owner-isolate GC exit statistics after ordinary timing.

Add `--core-trace` to request an untimed primary Core trace per distinct revision
after timing. The manifest records the requested path and whether the driver wrote
it. Preparation, oracles, warmups, and diagnostics count against the budget.
Reports and exports stay under the requested output.

## Frozen primary workload set

Freeze the input once before recording the serial oracle. Keep that directory at
its original absolute path. The path is part of the emitted C and wire image.

```sh
npm run bench:quick -- --baseline INPUT_REF --workload self-compile-node --freeze-input .cache/primary-input
npm run bench:quick -- --baseline SERIAL_REF --workload self-compile-node --frozen-input .cache/primary-input --record-serial-oracle --core-probe --output .cache/primary-oracle
npm run bench:quick -- --baseline SERIAL_REF --candidate CANDIDATE_REF --workload self-compile --frozen-input .cache/primary-input --serial-oracle .cache/primary-oracle/oracle.json --serial-once --output .cache/primary-native
```

Select `--self-compile-case tiny`, `many-independent`, `one-dominant`, or
`closure-heavy` on both capture and reproduction to use a smaller graph.
The two generated CFG cases distribute the same kind of work over different
numbers of functions. The closure app exercises shared captured state. Every
case uses the self-compile driver's `compileEntrypoint` path.

The input manifest digests the source snapshot, installed dependency bytes and
generated inputs separately. The run manifest records the compiler source, driver
script and executable identities, build settings, toolchain and environment.
Each fresh process runs through C and wire output and shutdown. Hashing the
emitted files and checking the oracle happen after the process exits.

A serial oracle belongs to one workload at one frozen root. The explicit oracle
checks the C unit bytes in emission order, wire bytes, diagnostics, optimization
decisions and process exit. Use `--serial-once` for one reproduction on either host
or omit it to check every arm of a paired run against the same oracle. For a single
native reproduction, `--native-driver /path/to/driver` reuses a driver built earlier
and records its executable digest.

`--core-probe` adds a timing trace and a separate stale-answer probe on Node.
Use the uninstrumented run's wall time for replay. If an independent five-phase
sample is unavailable, estimate its primary time by applying the traced
five-phase share of Core time to the uninstrumented `optimizeCoreMs`.

```sh
npm run bench:primary-trace-verify -- .cache/primary-oracle/core-trace-baseline/primary.ndjson --run .cache/primary-oracle/core-trace-baseline/stdout.log
npm run bench:primary-replay -- TRACE.ndjson --probe PROBE.ndjson --reference-wall-ms WALL --reference-primary-ms PRIMARY
```

The verifier reads the driver's function count, phase visits, host, execution
mode and reuse policy alongside the trace. Phase visits distinguish a skipped
phase from a phase that finishes within one clock tick. Dispatcher sessions report the completing worker
(`worker: null` for owner work) and `reuse: "miss"` or `"hit"`. Worker records carry
`id`, `usefulSessions` and `usefulNs` from completed worker sessions.

Measure the installed CLI's source-to-linked-executable time with its own command.
The report records it under `installedBuild`. Pass `--native-cache-dir` pointing
to a new directory to measure a build with fresh Maligator caches.

```sh
npm run bench:quick -- --baseline SERIAL_REF --workload self-compile --frozen-input .cache/primary-input --installed-compiler /path/to/maligator --output .cache/primary-installed
```

## Focused compiler execution experiments

For a small compiler or runtime execution experiment, preserve a compiler before
editing and compare it with a later capture on the same frozen input:

```sh
npm run bench:self-compile-experiment -- capture .cache/compiler-base
# Edit the compiler or runtime, then capture the candidate.
npm run bench:self-compile-experiment -- capture .cache/compiler-candidate
npm run bench:self-compile-experiment -- compare .cache/compiler-base .cache/compiler-candidate --output .cache/compiler-pairs --workload parser --pairs 5 --budget-seconds 600 --plan=json
```

Remove `--plan=json` to execute. Each capture builds a production compiler. Select
`--workload shape` or `--workload full` for larger inputs, and `--host node` for a
separate Node-hosted comparison.
Pass `--bun /absolute/path/bun` to check and time Bun against the same frozen
Node oracle. The report records the executable digest and version; each reference
is one process observation, separate from the alternating native pairs.
For a nursery-size experiment, compare the same native capture in both roles and
pass `--candidate-nursery-max-bytes 67108864`; only candidate runs receive that cap.
Run a separate comparison with `--gc-memory` to retain synchronized ownership
samples and complete rows at the largest sampled managed occupancy and process
reservation. `--gc-memory-interval 256` samples every 256 pauses and each major
pause ending with an idle collector. This reduces heap walks while retaining
completed-cycle observations. Snapshot row counts are not collection counts.
Set `MAL_HEAP_CENSUS=1` on a native program to print `[heap-census]` lines on stderr
after every completed major collection and at exit: count and bytes per heap type
with their cell sizes, RAW buffers and free cells per size class. A layout change
saves memory only when a type moves to a smaller 16-byte size class and that class's
blocks stay well filled, which the free-cell counts show.
Those traced timings are diagnostic. Keep ordinary elapsed time, peak RSS and
pause costs separate, and do not sum overlapping reserve categories. Every timed
sample also records process CPU, which includes GC worker threads, and on macOS
the peak physical footprint, which excludes pages the collector released. The manual
Native performance workflow's `memory_policy` input runs both comparisons on the
full frozen compiler input, alongside its ordinary compiler controls.
Both Node compiler snapshots use the same source preparation. Native captures use
a fresh explicit module frontend because cached artifacts deliberately lose trusted
precise VM root maps on deserialization. This keeps their GC policy consistent.
The actual module graph must certify whole-program source closure; the certificate
is recorded with the capture rather than inferred from runtime settings.
They use closed development O2/no-LTO builds without instrumentation; this is an inner
loop, not the production-plan JavaScript/HTTP benchmark matrix.

Capture records HEAD plus a digest of pending changes, the tracked patch, exact
prepared source and binary hashes, lockfile, Node/host identity, and native build
plan/toolchain. Comparison refuses modified captures or different preparation,
dependencies, hosts, and native plans. Every run compiles the baseline capture's
input and must exactly match its revision's Node output oracle in both emitted C and stripped
runtime-image bytes. Runtime serialization and file writes count toward `writeMs`;
raw byte hashing happens after the measured compiler process exits. Capture schema 5
requires fresh captures using this protocol; its timings include serialization and
cannot be compared directly with historical C-only timings.

To measure code-generation changes, first capture `.cache/compiler-program`, then
capture both baseline and candidate with `--program .cache/compiler-program`.
Both host compilers compile that same frozen JavaScript source at the same path,
so the resulting native executables can still be checked against an exact Node
oracle. Each capture preserves the frozen source and its original manifest digest.
This isolates the speed of the generated native program; measuring a changed
compiler's own output still requires semantic benchmarks when emitted C differs.
The ordinary compiler performance workflow also captures each producer revision
without `--program` and compares those snapshots with `--host node`. These controls
measure the changed compiler's own planning and emission cost, while each revision's
output is checked against its own oracle. They run separately from the memory-policy
experiment, which uses one frozen compiler program throughout.
Dispatch with `compiler_program=revision` to build each native compiler from its own
revision. This includes producer changes in native timings as well as their generated
code's execution cost. That mode adds repeated full-input comparisons on both native
and Node hosts, with each revision checked against its own output oracle. The input
tree remains frozen to the baseline capture in both modes.

Warm comparisons require each capture's native output to match its own Node
output on the same frozen baseline input.
Different revisions may generate different code; semantic fixtures establish
observable behavior across revisions. This protocol adds a second Node oracle and
retains it in `oracle-candidate.json`. Use `--shared-oracle` only when identical
generated output across revisions is part of the experiment's contract.

For a guarded direct-call ablation, capture both compilers from one frozen program
source and pass `--ablate-core-family guarded-direct-call` only to the candidate
`capture`. This omits already selected guarded call plans during target lowering;
the timed compilers use the same ordinary evaluation policy and output oracle.
Use `--ablate-core-family priority-scheduling` to build a compiler with the
previous global-priority candidate order while leaving its timed evaluation
policy and budget limits unchanged.

The budget includes the oracle, two warmups, and all measured pairs. Only complete
pairs enter the elapsed-time summary; individual peak-RSS readings and raw resource
logs are retained on macOS/Linux. The time covers JavaScript input through C
emission, excluding capture/build and output-digest verification. A timeout stops
the worker process group and exits 2, retaining partial outputs and `report.json`
with `status: incomplete`. Other failures also exit 2. A completed run records
samples and variability without declaring a performance win. Output directories
must be new, and evidence remains until explicitly removed.

For current-tree diagnostics, `npm run bench:self-compile-profile -- --quick`
profiles the shape-analysis cone; omit `--quick` for full self-compilation.
Add `--compiler-profile` for source-site counters or `--timing-only` for an
uninstrumented run. Every mode uses a fresh certified whole-program frontend
and development O2/no-LTO code. The report records its closure certificate,
native plan, and toolchain. Native builds and child runs clear ambient `MAL_*`
and `NODE_*` overrides before applying the selected instrumentation. Completed
runs must match Node on the same prepared input, outside the timed interval.
Failed runs retain their scratch directory for diagnosis. Profile runs are diagnostics;
use the matched experiment workflow above for performance conclusions.

To judge whether workers could shorten the primary optimization loop, record a
primary trace by passing `MAL_CORE_PRIMARY_TRACE=<absolute path>` to
`bench/self-compile.mts`, then replay it against an uninstrumented serial reference:

```sh
npm run bench:primary-replay -- trace.ndjson --reference-wall-ms 77548 --reference-phases-ms 3324,1769,1424,5594,1658
```

The replay scales the trace's session times to the reference's five primary phase
times. It compares one to four participants for each worker model and schedule,
computes lower bounds and a sensitivity table, and decides stop, hold or proceed
against 5% of the reference wall time. Every cost is a named parameter, set with
`--set name=value`. The replay is deterministic and writes `replay.json` and
`replay.txt` under `.cache/core-primary-replay/`. Trace timings are diagnostic;
take the reference from uninstrumented serial runs.

Without more data the replay must treat every consult of a function inside a
worker's window as possibly stale. Set `MAL_CORE_PRIMARY_PROBE=1` together with the
trace to record, around each session, which shared cell answers, captured-cell
kinds and lexical slot writers it changed, and pass that trace with `--probe` so
retries count only consults that really change. The probe runs its own analyses,
so it costs time and memory but leaves the output unchanged.

Every schedule dispatches only inside the lookahead window, and the owner commits
in order. Fixed groups therefore interleave ownership or balance it by cost: a
participant that owned a contiguous range would wait for the window to reach it.
The dependency-aware schedule holds back each session a model would otherwise
rerun until the session that invalidates it commits. Only a probe or a recorded
run tells which sessions those are, so the verdict reports that schedule apart
from the speculative ones. `replay.txt` states each schedule's rule.

The isolated primary path measures worker costs and staleness on one thread.
`MAL_CORE_PRIMARY_ISOLATION=inline` runs each session on a private store rebuilt
from its function record, stages its program writes and publishes them at its
serial turn. `MAL_CORE_PRIMARY_ISOLATION=ahead:N` starts each attempt N turns early
against projected committed answers, revalidates every recorded read at its turn
and reruns the session serially on a mismatch. Output must match serial in every
mode. `bench:quick` selects the candidate arm's mode with `--primary-inline` or
`--primary-ahead N` and records per-session costs with `--primary-costs`; pass that
run's driver output to the replay with `--ahead-costs` to price the measured
attempts instead of the modeled ones. There the dependency-aware schedule runs
every attempt that fell back on the owner at its turn, which prices perfect
admission of the recorded attempts. Add `--primary-diagnose` to let each attempt
continue past the blockers it can survive and list every blocker per session in the
driver's primary costs, so each fallback category can be priced on its own and
together with the others. Blocked sessions still rerun serially.

The replay prices moving an attempt to a worker with assumed per-instruction and
per-fact costs. `bench:record-transport` measures them on a frozen input. Its
capture step compiles the case twice: a traced serial compile records the other
functions each session's static-cell proofs read, and an inline compile writes
every function record at its dispatch with the session's projected fact count.
The measure step sends one attempt at a time through a `node:worker_threads` port
in three ways: structured clone of the record objects, codec v1 packed into
transferred ArrayBuffers, and a body the worker already holds, which ships only a
revision check. Each returns the function's record and charges packing and
unpacking to the side that does them. `--proof-reads` also sends the bodies the
proofs read. Build `scripts/core-record-transport-measure.ts` to measure the native
host on the same capture. Each measure step writes `report.json` with per-side
distributions and fits, and one `transfer-costs-<path>.json` per path for the
replay's `--transfer-costs`. Set `factNs=0` there, because the measured costs
already include the facts.

```sh
npm run bench:record-transport -- capture .cache/primary-input --output .cache/record-transport
npm run bench:record-transport -- measure .cache/record-transport
node src/index.ts build scripts/core-record-transport-measure.ts --production --artifact .cache/record-transport-native
.cache/record-transport-native/bin/maligator .cache/record-transport
npm run bench:primary-replay -- trace.ndjson --reference-wall-ms WALL --reference-phases-ms A,B,C,D,E --ahead-costs driver.log --transfer-costs .cache/record-transport/maligator/transfer-costs-clone.json --set factNs=0
```

To see how far an input edit reaches through the primary loop, trace the same
frozen input before and after the edit and compare the traces with
`npm run bench:primary-trace-diff`. It matches sessions by source name and
occurrence, so shifted Core ids still pair, and reports changed session work,
refreshes, static-cell answers and, given the driver reports and C directories,
changed optimizer decisions and emitted units. Run `--help` for its inputs.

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
