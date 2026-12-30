# Benchmarking

Use this reference when measuring a compiler or runtime change. Working authority and
verification policy live in [AGENTS.md](../AGENTS.md); correctness checks live in
[testing.md](testing.md). Inspect the command plan before a costly run and compare
matched workloads, output parity, source/toolchain identity, and repeated interleaved
pairs. A single pair or a zero exit code does not establish performance acceptance.
Replacing `bench/baseline.json` requires an explicitly authorized `--update`.

For application profiling, use [profiling.md](profiling.md).

To screen a change, run `npm run bench:quick`. In about a minute it compares the checkout
with its last commit, or with the revision or checkout that `--baseline` names, on two
workloads: the compiler on Node.js building an Express application, and a production
executable processing a fixed dataset. It takes longer when a runtime still has to
compile. The report of each workload goes to `.cache/bench-quick/`. Its few pairs are
indicative; confirm a result with the comparisons below.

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
configuration, executable size, driver stages, subprocess wall time, process CPU
time, and peak RSS. The CPU and RSS figures cover the compiler process and its
threads. Tool subprocesses have their own resource usage. Use `--plan=json` before execution, `--category` or repeatable `--case`
for focused work, and `--preset confirm --case ID` for deeper selected evidence.

The JavaScript benchmark's compiled modes build native executables. Its interpreted
modes run portable images. Open mode uses mutable primordials and realms, with eval
disabled. Bench snapshots record the configuration and the build measurements for each
mode. Use `--compare REF --mode MODE` to compare revisions with the same workload and
named mode. Each revision builds with its own compiler, so inspect its recorded
configuration when comparing across compiler generations.

`portfolio` compares the checkout with `--baseline REF` over a fixed, weighted set of
workloads and decides about them together: the two of `bench:quick`, and the `javascript`,
`http` and `self-compile` families of `npm run bench`. `--family ID` runs some of them,
which gives evidence for those families and no decision.

### Frontend work

Use `npm run bench:frontend -- <tiny|compiler|express|prettier|wide|dominant|edit> --plan=json`
to inspect one cold instrumented build. `edit` traces a cold build and two edits of a
large class in one session. Omit `--plan=json` to run it. The default
uses one helper and a fresh store with persistence off. `--workers 0` runs compile
jobs on the coordinator. Keep the worker policy fixed when comparing counts.
Compare grammar entries, parsed and reused bodies, and peak resident source size.
Timings and peak resident source size depend on job scheduling.

For the compiler workload, pass `--compiler-input DIR` to hold the compiled checkout
fixed across measurements. For Prettier, pass `--prettier-input DIR` with the
self-host fixture's `prettier-cli.mjs` and installed dependencies. Use `--output FILE`
to set the report location. Otherwise the result goes to `.cache/poc/results/frontend/`.
Each successful run writes a fresh result with its source identity, host, timing, and
trace. `--revision SHA` asserts the instrumented checkout's Git revision. On a
mirror without Git metadata, supply `--source-identity FILE` captured on the
source checkout before syncing it.

```sh
mkdir -p .cache
node --input-type=module -e 'import { captureSourceIdentity } from "./bench/poc/source-identity.ts"; console.log(JSON.stringify(captureSourceIdentity(process.cwd())))' > .cache/frontend-source.json
```

### Other runtimes and the previous release

`bench:applications` runs the same programs on Node.js, Bun, this revision and the CLI
of the previous release. Every host has to give Node's output, and the host order
rotates between samples:

```sh
npm run bench:applications -- --bun /absolute/path/bun \
  --previous /path/to/project/node_modules/.bin/maligator --plan=json
```

The workloads are both JavaScript benchmarks, Express in process and over HTTP
keep-alive, the startup of Hello world and of Express, and three compilations: an
Express application, a graph of small modules, and the CLI itself. `--workload ID`
selects some of them. Pass the installed native CLI with `--cli` to include it in the
compilations, and freeze the CLI it compiles with `--compile-input`.

The report under `.cache/bench-applications/` holds every sample, the medians, and the
paired ratio of this revision to each other host with its 95% interval. Collector
figures come from a run of their own. Peak RSS is that of the largest single process.

The previous release builds with its own cache under `.cache/performance/`, so its first
run also compiles its runtime. A build of it is stopped once its processes hold 6 GiB
together, and the report then says that it went over the limit. It doesn't build the
CLI, which takes it more memory than that.

`bench:performance -- gap --previous CLI` adds the previous release's binaries to the
diagnostic cases in the same way.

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

`self-compile` measures the CLI building itself from its own sources, as a release does.
The CLI on Node.js builds the executable first. Then the executable and the CLI on
Node.js take turns building it again, each without a compiler cache, and the run fails
unless every build has the same bytes. The snapshot records the median wall time of both,
and their peak RSS on macOS:

```sh
npm run bench -- self-compile
npm run bench -- self-compile --compare HEAD --runs 5
```

The runner exports the requested Git revision to a temporary directory, shares
dependencies when the lockfiles match, and otherwise installs the baseline with `npm ci`
from its own lockfile. It records both lockfile hashes, warms both trees, and alternates
the base/head execution order. A historical comparison includes dependency changes as
part of the revision. `--changed` maps the Git diff to the smallest relevant benchmark
lanes. It starts with the requested number of pairs and may collect up to 15 while a
result remains uncertain. The JavaScript family runs one deterministic ES module in the
closed and open modes, compiled and interpreted, and records the target and runtime pack
in its snapshot. The HTTP family runs the fully closed compiled bare and Express
servers. For paired HTTP runs, use revisions whose production build supports
`--name` and writes the named executable under `.cache/mal-build/production/`. The
self-compile family builds the CLI with itself.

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
app=$(node src/index.ts build bench/http/express-in-process.cjs --production \
  --config bench/http/express.config.mts --name express-in-process)
EXPRESS_REQUESTS=100000 node bench/http/express-in-process.cjs
EXPRESS_REQUESTS=100000 "$app"
EXPRESS_IN_PROCESS_MODE=raw EXPRESS_REQUESTS=100000 "$app"
```

The default `parsed` mode supplies pre-parsed bodies; `raw` feeds JSON and form
payloads through in-memory Readable streams and the real body parsers. Neither
mode opens a listener. `EXPRESS_ADAPTER_CONTROL=1` measures the same request and
response adapters without Express; raw controls drain the body stream. Keep this
control separate rather than subtracting it from Express timings. Runs warm 10,000
requests before timing; alternate repeated production runs and compare identical
response oracles. `EXPRESS_DURATION_MS` extends a run for physical stack sampling.

For Markdown CLI profiles, build [md2html.mjs](../bench/markdown/md2html.mjs)
with `maligator build --production`. Run the same script with Node.js or Bun
and pass the same render count as the first argument on each runtime. Compare
the HTML checksum and front-matter fields before comparing timings.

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

### Native performance workflow

Same-repository pull requests can opt into the `Native performance` workflow with
the `native-performance` label. Adding the label starts the comparison and pushing a
new head repeats it: separate `javascript` and `javascript-v2` comparisons in
closed-compiled and open-compiled modes, five initial pairs, up to seven pairs and
45-minute comparison budgets.

For a merged change, dispatch `Native performance` with exact `baseline` and
`candidate` commits. It runs one comparison against that baseline, without the
duplicate cumulative job.

Every family compares the candidate with `git merge-base HEAD PR_BASE_SHA` and, when
different, with `git merge-base HEAD origin/main` for cumulative stacked-PR evidence.
The jobs have 55-minute ceilings. These checks complement the ordinary test gate. Use
the raw variability and completeness records when assessing a change. Classified metrics
absent from any source/sample, such as build RSS when the build was reused, are listed
under `unpairedMetrics` and excluded rather than treated as zero. Captured source
changes during execution invalidate resumption, even if later reverted. Run `env:check`
and inspect cache activity before each resume, since power and CPU load can change
between invocations.

On completion the runner removes both source copies and their dependencies while
retaining reports and snapshots. Interrupted runs, including incomplete HTTP GC
diagnostics, retain the source copies inside the run
directory for resumption. After confirming the run has stopped,
removing its directory discards only that run's evidence and scratch. Shared native
artifacts remain under normal cache management.

## Developer workflow benchmark

Use `npm run bench:dx -- <cli> [second-cli]`. Each CLI can be a native executable,
`--source` to run the current checkout with Node, `--source=/path/to/checkout` to
run another checkout, or an installed `node_modules/.bin/maligator`. An installed
launcher selects its platform binary for workflow timings. The launcher row measures
`--version` through the launcher minus the same call to that binary and verifies that
both report the same version.
The order of those two calls alternates between samples.

The benchmark creates temporary Express, Drizzle, Valibot, SQLite, and TypeScript
projects outside the checkout. Each side gets a physical copy of the fixture's
installed dependencies. Each cold scenario starts with a new project and user
cache. Warm commands reuse the corresponding cold run's caches. The project uses
the default `maligator.build.ts`.
The source CLI uses a prepared runtime pack outside the timed samples.

- `--only run` selects cold, unchanged, and one-module-edited `run` samples.
- `--only config` selects unchanged `run` with a config that imports a local module
  and reads the environment.
- `--only test` selects unchanged `test app.test.mts`.
- `--only dev` selects cold startup to the first correct HTTP response and the
  median and p95 of 50 edits. Each edit is timed from the write to a response with
  the new revision. HTTP probes start every 5 ms while waiting.
- `--only hello` selects `init` through Hello, Maligator output in an empty project.
- `--only launcher` selects npm launcher overhead.

Omit `--only` to measure the daily workflows. `--pairs <n>` defaults to five samples
per CLI. Comparisons alternate A/B and B/A within each workflow. Extra arguments
for the respective CLI's `run`, `dev`, and `test` calls can be passed as JSON
arrays, for example `--only run --b-args '["--jobs", "1"]'`.

For scheduling comparisons, use the cold `run` row and hold persistence fixed.
For store comparisons, use the other `run` rows and hold scheduling fixed. Pass
each side's flags through `--a-args` and `--b-args` using the selected CLIs' syntax.

Use `--only sequence` for the large-graph six-build sequence. It compares a cold
build and five cumulative edits in fresh driver processes with independent
stores. In this lane, `--source` selects the checkout's compiler driver and a
binary path must point to a native driver. For example, compare the source
driver with its store on and off at one participant:

```sh
npm run bench:dx -- --source --source --only sequence \
  --a-args '["--workers","0","--persist","full"]' \
  --b-args '["--workers","0","--persist","off"]'
```

The sequence checks each timed product against Node on a fixed input. It
replays the sequence on the fixture's full input set with the driver's brief
trace to report checks, bytes, worker starts and links. Wall-time samples
run without trace serialization. Put each host's baseline first when comparing
revisions. The trace report flags compile-time losses over 5% between two source
drivers or between two native drivers.

The table reports median wall time, process-tree CPU time from `time` where
supported, and median peak process-tree RSS. RSS is a lower bound from 100 ms
`ps` snapshots and the largest process reported by `time`. Launcher RSS covers
the launch through Node and the binary. Paired ratios report B/A with the median
and range of successful pairs. CLI failures are shown with their diagnostics.
Unexpected output from a successful command fails the benchmark.

The JSON report keeps every measured sample, including each development edit,
and defaults to `.cache/bench-dx/`. Set its path with `--json-out <file>`. The
benchmark removes its temporary projects and caches unless you pass `--keep`.

The development driver bounds readiness to two minutes and reads the full
response body. Shutdown gives SIGTERM 1.5 seconds before SIGKILL and waits for
stdio close within five seconds. Run
`npm run test:unit:full-only -- tests/development-driver.test.ts` for the
controlled stale-revision, unfinished-response, early-exit, and ignored-SIGTERM cases.
