# Testing

Start with the [direct lanes](#direct-lanes) for the behavior you changed and
[test placement](#test-placement) when adding coverage.
[AGENTS.md](../AGENTS.md#verification) owns when to use focused checks, local gates,
and CI. This reference owns runner selection, flags, and evidence formats.
Performance commands live in [benchmarking.md](benchmarking.md); application
profiling lives in [profiling.md](profiling.md).

## Direct Lanes

Run the command that observes your change; these are independent examples:

```sh
npm run test:unit -- tests/platform-catalog.test.ts
npm run test:unit:full-only -- tests/toolchain.test.ts
npm run test:native -- tests/native/rest-forwarding.test.ts
npm run test:sanitize -- tests/native/gc.test.ts
npm run test:tsan -- tests/native/gc.test.ts
npm run test262:regressions
npm run test:wpt -- --test url/url-tojson.any.js --mode normal
```

Unit commands run once by default; add `--watch` for an explicit watch loop.
The regular unit project excludes application fixtures and the slow tests listed in
`tests/test-suite-unit-full-only.txt`; use `test:unit:full-only` to run one of
those directly. Bare `npm run test:unit` selects every regular unit file, and bare
`npm test` selects both unit and native projects; neither is a focused check.

To run one file on Linux x64 from macOS, which executes the generated x64 code, start
Docker or OrbStack, set `MALIGATOR_DRIVER_PACK` to a prepared
`x86_64-unknown-linux-gnu` `pack.json`, and run
`scripts/test-linux-x64.sh tests/compiler/cli-language.test.ts`. Add `-t` and a test
name to narrow the run. The first run installs the Linux toolchain and dependencies,
which later runs reuse.

The existing `run` and `--run` forms also work. `npm run test:rust` compiles the
feature-complete crate and belongs to the full tier. `npm run test262:prepare` is
the only Test262 command that clones, fetches, or checks out the pinned full
corpus. All execution commands consume that shared snapshot read-only and name
this preparation command when it is absent. A modified snapshot must be restored
before it can be used. The full Test262 corpus runs on CI after every push to `main`;
run targeted filters and manifests locally.

To evaluate a corpus update, prepare its immutable commit with
`npm run test262:prepare -- --corpus <commit>`, then pass the same `--corpus` to a
filtered runner invocation. The Test262 workflow accepts `corpus_revision` for a
complete CI comparison against the current HEAD baseline without changing the
default pin or baseline. Reports identify the tested corpus revision and tree.
Review changed, added and removed tests before advancing the default pin in
`src/test262/constants.ts` and importing the complete CI report with
`npm run test262:update-baseline -- --from-report <report>`. Commit the pin and
imported baseline together. Candidate selection cannot write a baseline.

When upstream corpus updates leave related generated expectations on older Unicode
data, `src/test262/corpus-compositions.ts` registers an immutable composition. Preparation
fetches its pinned Test262 and generator commits into a private Git repository, overlays
only the declared generated subtrees, and verifies the resulting tree and commit before
publishing the clean snapshot. Base-only historical tests and the Test262 harness remain
intact. Select the registered derived commit with the same `--corpus` option; reports and
caches identify the complete composed tree rather than either upstream parent.

The native harness builds fixtures through the pack driver. A native output links
against the pack, and a portable output runs through the pack's portable runner. Use
`buildBackendPairFromOneProgramImage` in `src/test-harness.ts` to compile the same
fixture separately for native and portable execution. Use `nodeReferenceOutput`
in `tests/helpers/node-reference.ts` for the expected output. The harness reports
unsupported build settings and compiler diagnostics at the fixture. A native fixture
can supply a C entry point through `mainFile`. It links against the pack and can use
the runtime's C interfaces.

Native tests in `tests/test-suite-native-loopback.txt` require permission to bind
an ephemeral loopback port. The Vitest wrapper probes `127.0.0.1:0` before those
selections and reports a sandbox error early when `listen(0)` is denied.

Use `npm run test:help` for tier policy and
`npm run test:check -- --list` (or another tier) to inspect exact stage commands
without executing them. `--plan=json` adds machine-readable CPU, approval, sandbox,
and user/npm/Cargo cache requirements. `npm run env:check -- --json` probes those
paths and loopback binding, then reports current CPU and active Maligator commands
from their leases. Use `node ./src/index.ts cache status` for artifact inventory or sizes.
Heavy work may be deferred when busy, without an execution lock. `-h`/`--help` is
also side-effect-free on the Test262 and WPT runners.

## Node test suites

`maligator run path/to/suite.mjs` runs suites that import `node:test`. CommonJS suites can require its callable test function.
Suite callbacks collect synchronously, and tests run sequentially with promise
completion, context assertions, assertion plans, cleanup hooks and explicit
timeouts. Failures set the process exit code; an unresolved test is cancelled
when the host event loop becomes idle.

Callback completion, nested tests, concurrent execution and asynchronous suite
collection report `ERR_NOT_IMPLEMENTED`. Node's test discovery, mocking,
snapshots and reporter APIs are outside this runner's supported surface.

## Test Placement

| Behavior under test                                                                  | Add coverage here                                                                                                                           |
| ------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------- |
| Pure compiler, optimizer, serializer, planner, runner policy, or harness logic       | `tests/**/*.test.ts` outside `tests/native/`, in the Vitest `unit` project                                                                  |
| Compiled code, VM/runtime behavior, host integration, backend parity, or GC lifetime | `tests/native/**/*.test.ts` with source fixtures in `tests/local/` or a named `tests/fixtures/` subtree                                     |
| ECMAScript behavior already represented upstream                                     | Rely on the full Test262 corpus; add the exact path to the check manifest only when it is a durable, high-signal regression                 |
| Small Test262 fuse coverage                                                          | Move a durable check path to `tests/test-suite-test262-smoke.txt`; smoke and check must remain disjoint                                     |
| Applicable upstream web behavior                                                     | Pin it in `tests/wpt/curated.json`, add exact expectations when necessary, and commit the unmodified source under `tests/wpt/fixtures/wpt/` |
| Host behavior not expressible by the curated WPT adapter                             | Add a native test, even when related WPT coverage also exists                                                                               |
| Sanitizer-sensitive native bug                                                       | Add a native fixture that can run through `npm run test:sanitize -- <file>`                                                                 |
| Shutdown, finalizer, or process leak                                                 | Add focused opt-in coverage to `tests/native/leak.test.ts`                                                                                  |
| Commands of an installed CLI                                                         | Add a check to `scripts/selfhost-cli-check.ts`; what it builds belongs in `tests/poc/installed-cli.test.ts`                                 |

Pure tests belong under `tests/`, not beside `src/`; unit and native discovery are
recursive and non-overlapping. Compiler tests live in `tests/compiler`, and those of the
driver and its store in `tests/poc`. The ones in `tests/test-suite-unit-full-only.txt` run
one at a time with `npm run test:unit:full-only -- tests/poc/<file>`, the others with
`npm run test:unit -- tests/poc/<file>`. A package under `packages/` keeps its tests in
`packages/<name>/tests/` and its native tests in `packages/<name>/tests/native/`, so the
package can be published on its own. A new native test enters the full tier by default.
Add it to a smoke or check manifest only when its signal and runtime fit that tier's
fixed budget. Add an unusually slow unit or subprocess integration test to
`tests/test-suite-unit-full-only.txt`. Ordinary unit tests run in smoke/check.
Keep subprocess tests in the regular lane when they are fast and independent of a
runtime pack. Tests that link an executable in the Vitest process run in the full-only
lane, whose separate processes prevent Linux from inheriting another linker's write
descriptor.

Optimization regressions must establish that their fixture selects or executes the
intended path, then verify observable behavior and relevant fallback cases. Prefer
executed-path counters over instruction order or register numbers. Require a counter to
be positive when it proves coverage; assert exact counts only when the count itself is
the contract, such as a handcrafted cache probe sequence. Semantic output checks already
verify loop results.

Native global setup resolves the driver's runtime pack before timed hooks. CI provides
the manifest. Local Vitest checks the pack identity against the current sources,
target, toolchain and build options. A matching pack uses its own verified files
without opening the original runtime archives. A fixture compiles inside its own
test or hook so its diagnostics reach that file. Darwin arm64
uses a UBSan pack and Linux x86-64 uses an ASan+UBSan pack. The packs instrument runtime
C. Both native and portable programs execute against that runtime. Fixtures that opt
into compile-time performance counters use their own pack variant. Compiled code relies
on conservative stack scanning. Native Vitest tests and hooks default to a 20-minute
cold-build budget, because which file first builds a runtime variant depends on
scheduling and sharding. Child execution deadlines stay bounded and scale for sanitizer
and GC stress; distinguish runtime preparation, fixture compilation, and execution in
failure reports.

Do not guess when a regression plausibly belongs in more than one lane, such as
Test262 versus native or WPT versus native. Ask the user which acceptance boundary
they want before adding the test.

The native runners prepare the base and selected profiling packs before they start
the test processes. See [Worker budgets](#worker-budgets) for the controls.

## Focused compiler verification

Run the native fixture that observes the affected behavior.

```sh
npm run test:native -- tests/native/rest-forwarding.test.ts
npm run test:native -- tests/native/stack-object.test.ts tests/native/allocation-sinking.test.ts
```

Choose the relevant command, rather than running every example. Those fixtures
exercise backend parity and GC stress themselves. Add a focused
`npm run test:sanitize -- <file>` when changing C memory ownership or root lifetime.
`rest-forwarding` and `stack-object` currently belong to the full-tier native
complement; a successful `test:check` alone does not exercise them. Use
`npm run test:check -- --plan=json` or a tier's `--list` to inspect actual selection.
After cohesive work, batch type-check and lint, then rely on CI's complete check result
for the pushed checkpoint instead of running the gate locally. Without push authority,
report which focused lanes ran and what remains for CI. Focused full-tier fixtures
still run when relevant; a check pass does not replace them.

`npm run type-check` uses the pinned native TypeScript compiler. It stores incremental
state in `.cache/type-check/` so the build guest can reuse it across source syncs.
`npm run lint:ci` checks generated outputs, lint rules, and formatting.

A raw Test262 file may require harness includes; reproduce it through
`scripts/test262.ts --filter <path> --variant strict --policy bail` instead of assuming
it can be built as a standalone program. Select the intended dimensions with explicit
`--backend` and `--mode` arguments.

## Tiers

| Tier  | Command              | Policy                                 | Intended use                                                                                     |
| ----- | -------------------- | -------------------------------------- | ------------------------------------------------------------------------------------------------ |
| Smoke | `npm run test:smoke` | Bail, 20s warm / 15m cold at 4 workers | Minimal compiler, Test262, and WPT capability proof                                              |
| Check | `npm run test:check` | Bail                                   | All regular unit tests, curated normal-mode standards, and disjoint normal/UBSan native coverage |
| Full  | `npm run test:full`  | Bail, unbounded                        | Self-hosting, remaining partitioned native coverage, standards, collectors, and leaks            |

Smoke and check own disjoint unit selections: the small
`tests/test-suite-unit-smoke.txt` manifest is the capability proof and check derives
the complete regular-unit complement. `test:check` excludes every entry in
`tests/test-suite-unit-full-only.txt`; select those slower tests explicitly when
relevant, or through the full gate.

The standalone smoke fuse measures its cumulative stages and fails if they exceed 20
seconds on a warm four-worker run. It allows fifteen minutes when the runtime pack or
Test262 caches are missing. Both limits scale inversely when fewer than four workers are
selected and stay fixed above four workers. The cumulative check and full gates always
use the scaled cold smoke completion budget because preceding benchmark work can evict
an exact artifact while leaving the coarse cache roots intact. The fuse does not kill a
native build in progress because terminating an npm wrapper can orphan compiler
descendants. Both budgets include cache population. A lane without smoke stages skips
the smoke cache fingerprint and fuse.

Smoke and check compile their standards selections and run them on the target's runtime
pack. Full reruns the complete Test262 corpus and curated WPT set through the
authoritative compiled/normal path, then applies GC stress only to representative
curated selections. Manifest validation rejects overlap, unknown paths, omissions from
the curated WPT set, and duplicate stage invocations.

Native coverage is also deliberately non-Cartesian. The explicit
`tests/test-suite-native-sanitizer.txt` manifest owns files with elevated C/Rust UB
risk: allocator and GC lifetime, suspended or re-entrant work, untrusted byte and
buffer boundaries, portable image execution, and native FFI services. Those files
run under UBSan on macOS and ASan+UBSan on Linux. Sanitizer runs enable
`MAL_GC_AT_EXIT=1` so VM teardown is exercised and leak detection checks allocations
that survive cleanup. Assertion builds check runtime operations against their compiler
rows for collection, program entry, exceptions, observed operand uses and result
allocation. A violation aborts with a message beginning `maligator runtime contract:`.
Every other authored native test runs once in the ordinary
native dimension. The sanitizer runner and suite planner use the same
[worker allocation](#worker-budgets). Files whose dominant check already
applies maximal GC stress and verification remain in the normal dimension instead
of multiplying both expensive instruments.
Smoke, check, and full retain a complete disjoint partition, so semantic API
breadth is not recompiled under a sanitizer without an ownership-risk reason. A test
belongs in both dimensions only through an explicit focused command for a
mode-sensitive regression. Compiler-semantic native matrices run in the normal
dimension, and exhaustive call-profile matrices run in the full normal lane; smaller
native fixtures cover those operations in the developer gate.

Native GC worker races use a separate focused ThreadSanitizer lane on supported
macOS/Linux toolchains: `npm run test:tsan -- tests/native/gc.test.ts`. It instruments
the C runtime with `MAL_TSAN=1` and has a distinct build identity. TSan cannot be
combined with ASan or UBSan, and the ordinary sanitizer manifest does not replace
this race check. Extended CI runs it on the collector's core suites.

`runToStdout`, and `withServer` for the port its server prints, start with a 20-second
default child deadline. Sanitizer instrumentation and maximal GC stress
(`MAL_GC_STRESS=1`) each multiply it by three; combined runs receive 180 seconds
because both costs apply. An explicit child deadline uses the same factors. Outer test
and CI job budgets remain separate.

## GitHub Actions

Pull requests and pushes to `main` run the canonical check tier on Linux x64 and
Linux ARM64, the smoke tier on macOS ARM, and the full tier's [driver lane](#driver-lane)
on all three. The macOS gate also verifies isolate ownership after Worker joins. The
active `main` gate finishes while the newest push waits; newer pushes replace its pending
successor. Pull request updates cancel superseded runs. Linux quality, standards and native
shards start together, using each runner's four-worker budget:

```sh
npm run test:check -- --workers 4 --lane quality
npm run test:check -- --workers 4 --lane standards
npm run test:check -- --workers 4 --lane native --shard 1/2     # and 2/2
npm run test:check -- --workers 4 --lane sanitizer --shard 1/4  # and 2/4, 3/4, 4/4
```

`quality` includes type-check, lint, and both unit selections. `native` and `sanitizer`
run their owning dimensions; `standards` includes Test262 and WPT. Each lane records its
excluded coverage and cannot stand in for the complete gate. `--shard INDEX/COUNT`
divides a selected lane's test files by the recorded wall time in
`tests/test-suite-durations.json`. Add `--shard-weights` with one relative weight per
shard when a runner becomes available later. CI prepares the target's runtime pack
before the Linux lanes and macOS smoke. Stages without test files, such as the macOS
leak audit, stay whole and carry their own recorded duration.
Every entry holds a typical duration and a long one, for a push that rebuilt the runtime
pack. The table holds separate Linux and macOS weights because the hosts differ in
relative cost, and separate sanitizer weights because the sanitizers slow files
unevenly; a file takes its weight from the most specific table that recorded it, and
other hosts use Linux's. It only affects balance; refresh it from downloaded run logs of
recent passing runs with `node scripts/test-suite-durations.ts <log>...`, which records
each median as the typical duration and each longest observation as the long one.
Include runs that rebuilt the runtime pack. Leave out the weekly cold run, which also
rebuilds the runtime libraries. A `Linux check` job per architecture requires all jobs to succeed, then
combines their retained reports only when source, environment, selections, and executed
stages match the current canonical plan exactly. A sharded lane must contribute every
shard, each matching the planner's shard selection, and their files must partition each
canonical stage. Missing, duplicate, failed, or incomplete reports fail aggregation.
`--lane compiler`, `--lane rust` and `--lane driver` select those full-tier dimensions
when authorized; selecting a lane absent from a tier fails before execution. Partial
smoke selections never publish the full smoke cache stamp.

Use the manual [Linux diagnostic workflow](../.github/workflows/linux-diagnostic.yml)
for reviewed scratch programs that need the CI toolchain. Package `run.sh` and its
inputs in a gzip tar archive, then supply its base64 encoding and compressed SHA-256
digest. The workflow verifies the archive before extraction, runs from `main` with
read-only repository permissions, bounds execution, and retains the bundle and logs
as `linux-diagnostic-<run>-<attempt>`. The entry point receives its directory through
`DIAGNOSTIC_DIR`; keep generated evidence beneath `.cache/linux-diagnostic`.

CI runs the Linux x64 and ARM64 native remainder on pushes to `main`. Its
`Linux remainder coverage` job requires each normal and sanitizer lane to pass.
The standalone Native remainder workflow runs on Saturdays at 02:43 UTC and on
manual dispatch. It prepares its packs cold on Saturdays and accepts a `cold` flag
on manual dispatch.

Darwin remainder covers a named `main` revision across three shards that balance native,
UBSan and leak audit work. The scheduler checks the newest `main` revision at minute 43
of each hour. It dispatches only when no run is active, the last dispatch was at least
an hour earlier, and the revision has no run at that commit or a descendant. For a
manual check, dispatch Darwin remainder on `main` with the full commit SHA. Smoke and
driver verification run on every push. Set the repository variable
`MALIGATOR_MACOS_RUNNER` to select an ARM runner label for these jobs. The default is
`macos-15`.

```sh
npm run test:native:remainder -- --workers 4 --lane native --shard 1/4
npm run test:native:remainder -- --workers 4 --lane sanitizer --shard 1/3
npm run test:native:remainder -- --workers 3 --lane remainder --shard 1/3
```

The same manifests supply the full gate and remainder. Shards retain source-bound
reports for fourteen days and complete every selected stage to collect failures. The
shard plan determines which jobs install libuv for FFI and which Linux jobs start
PostgreSQL 17 for the live postgres.js suites. The Darwin failure summary links the
commit range since the last green hourly run. `ci:status` reports Darwin remainder
coverage separately from the per-push verdict.

CI, Darwin remainder and Primordial catalog retry a failed main-branch run once when
every failed or cancelled job has GitHub's hosted-runner admission error. Test failures,
unrelated cancellations, pull requests and release packaging never trigger this retry.
A run with a newer one on `main` isn't retried, since GitHub would cancel the waiting run
of the newer commit in its favor.

CI calls Extended CI on pushes to `main`, after the Linux x64 base pack job has
finished. Extended CI also accepts manual dispatch. Its Linux jobs run the slow
units, the installed CLI check, compiled WPT and the npm program corpus.
The slow unit shards cover the full-only files outside the driver lane, plus pack
relocation after fresh fixture preparation. Independent quick checks cover Rust runtime
tests, third-party notices, focused Test262 and WPT GC coverage, and the GC helper race
under ThreadSanitizer. The full Test262 corpus
runs in its own workflow beside CI; these jobs do not update either baseline.

The **Primordial catalog** workflow runs on manual dispatch and on pushes to `main`
that change more than tests, prose or benchmark data. Four Linux shards capture every
descriptor inventory mode of the newest `main` and compare the digests with the
recorded Linux audit. A changed graph, or a dispatch with `force`, adds four macOS
shards and a job that regenerates the catalog and its generated files from both
captures, runs the catalog unit tests, commits the refresh to `main` and dispatches CI
for it. Runs queue instead of cancelling each other. A refresh of an older revision is
rebased onto `main`, and the queued run captures whatever changed since. Captures are
retained for fourteen days. Linux captures cannot see a change that only the macOS
runtime installs, such as a platform-specific host constant, so such a change needs a
`force` dispatch. The captures under `contracts/primordials/` are the generators' input.

To see what a change does to the graph, run `node scripts/primordial-inventory.ts full`,
or another of the modes in `scripts/primordial-inventory-config.ts`. It writes the
capture to `.cache/primordial-inventory/`, or to the directory given after the mode.

Linux jobs run on Ubuntu 26.04 with its Clang 21. The workflows use four workers per
Linux job and three macOS workers
to match the hosted CPU allocations. External actions are pinned to immutable commit
SHAs; local setup actions install Node 26, the repository-pinned Rust toolchain, and
the platform compiler before running `env:check`.

CI caches npm downloads, the pinned Test262 corpus, and the runtime pack's Rust
libraries, C objects and archives. `scripts/ci-native-cache.ts` keeps one shared
snapshot per lane and platform, and a snapshot per job line with what the shared one
lacks. After saving, a job deletes older snapshots of its line, because GitHub evicts
the least recently used entry. The weekly native-remainder run stays cold so cache
identity defects still surface. Test binaries and the managed cache are not stored: a
developer cache can exceed the repository's 10 GB Actions allowance. Gate reports are
retained on success and failure for seven days, including their tested source identity.
The standards lane alone prepares the Test262 corpus. Release workflows remain separate.

Every push to `main` starts the complete compiled/normal corpus in the Test262 workflow
beside CI. Each shard runs both language variants for its assigned files and compares
them against the committed baseline. The report job merges the reports and checks the
raw inventories against the pinned corpus with `scripts/test262-audit.ts`. Missing or
overlapping coverage, mismatched inputs and regressions each fail the workflow. The
report annotates the run with regression and improvement counts, and keeps the merged
report for fourteen days. Refresh the Test262 scheduling weights from raw inventory
files with `node scripts/test262-durations.ts <inventory.jsonl>...`. A manually dispatched
run has its own concurrency group per ref.

The Publish Test262 results workflow joins a successful CI push run and an audited
Test262 push report for the same SHA. While that revision is still `main`, it maintains
the `Automated Test262 regressions` issue and imports newly passing tests into
`scripts/test262.json` when the report has zero regressions. Branch dispatches cannot
publish.

`npm run ci:status -- <sha>` reports the commit's push workflows on `main`, including
Test262. A successful catalog refresh dispatch without push runs reports CI-only
coverage with exit code 3. Test262 reports are matched by the push SHA or, for
CI-triggered records, by the tested SHA in the run title. The report job supplies the
regression and improvement counts. With `--wait`, the status command rechecks workflow
summaries every 15 seconds subject to GitHub's rate limits. It uses conditional requests
between polls and shows completed job details when it prints the verdict.
If a required run was cancelled or skipped, the commit's coverage is incomplete.

### Driver lane

The driver lane holds the full-only unit tests that build executables with the driver
against a prepared runtime pack: the entries of `tests/test-suite-unit-full-only.txt`
that match a glob pattern in `tests/test-suite-unit-driver.txt`, so a new test under
`tests/poc/` joins the lane without a second registration. The full tier runs them as
a stage of their own instead of in the full-only stage. CI runs the lane on each host
a pack targets, in three shards per host. The allocation differential file is split by
case location. Each shard checks its filtered cases against Vitest's live collection,
then runs them alongside its share of the other files. The same selection command
reproduces a driver shard locally.

```sh
lines=$(node scripts/test-suite-driver-cases.ts select 1/3)
npm run test:full -- --policy complete --lane driver --shard 1/3 --driver-case-lines "$lines"
```

Refresh the allocation case weights with
`node scripts/test-suite-driver-cases.ts refresh VITEST_JSON...` using Vitest JSON
reports that contain the allocation differential cases.

Before the lane, the local `runtime-pack` action prepares the host's pack with
`src/runtime-pack/prepare.ts` and exports its manifest as `MALIGATOR_DRIVER_PACK`. On Linux
it also installs the pinned Zig and Rust target so the lane can prepare Linux packs and
link ELF executables. The lane runs driver behavior on each supported host. Tests for
Mach-O placement and patching run on macOS, where the action also prepares the UBSan pack
for the runtime-boundary test.

During one invocation, tests that use the native driver share its executable and
build store by compiler, linker and pack identity. The self-build test makes a fresh
Node-hosted reference so it can compare two independent driver builds.

`Linux check` combines the check tier only, so it neither waits for the driver jobs
nor reads their reports, and their artifacts are named apart from its
`linux-<arch>-*-reports` pattern. Each driver job's result stands on its own. Its
source-bound report is retained for fourteen days as
`driver-<host>-reports-<run>-<attempt>`.

The runtime-pack action restores prepared packs with their content-addressed runtime
libraries. Each cache line is scoped to the runner image, target and variants it
prepares. The pack preparer recomputes its identity from the current inputs and verifies
every file of a matching pack before using it. Linux also restores pinned Zig and its
global library cache. Each Linux CI architecture prepares the normal and sanitizer
base packs separately from their variants. A main push prepares each pack once
for the check and remainder lanes. Pull requests prepare the check selection.
Linux standards use the normal base artifact. Linux driver shards also use the native
variant group that supplies the locked eval pack. Shards consume the packs and archive
identities installed in the native cache from their own run. The unit tier audits
the workflow's artifact selection against the files in each lane. Declare indirect
Driver requirements in `scripts/test-stage-packs.ts`, along with the private-store
preparations the tests exercise. The full Test262 shards prepare their own realms
and runtime-compiler variant.

## Worker budgets

Use `npm run test:check -- --workers 4` to set a total allocation, or set
`MALIGATOR_WORKERS=4` for focused commands. The default is half the
CPUs reported by `os.availableParallelism()`, with a minimum of one; explicit
allocations are capped at the available CPUs. `--workers` overrides the environment
default for the gate. Plans and reports record the effective budget and each stage's
test workers, child, shared and preparation build jobs.

Unit Vitest uses up to the full test-worker budget. The native and sanitizer wrappers
resolve their base and selected fixture packs before launching Vitest, with the
whole build budget available for preparation. The pack preparer validates and reuses
a matching cache entry. A missing pack builds before the fixture compiler deadline
starts. If a fixture requests an unplanned variant, its build reports the missing
variant immediately. The gate and standalone wrappers then use up to one process per worker,
capped by the number of selected files. A plan describes this allocation after
preparation and leaves the cache untouched.

Use `node scripts/native-test-pack.ts --lane sanitizer --list -- <files>` to list the
pack variants for a sanitizer selection. Omit `--list` to prepare them and return the
manifest paths. Use `--lane native` for ordinary fixture packs.

To supply a pack explicitly, set `MALIGATOR_RUNTIME_PACK` for the dimension you run.
Use `MALIGATOR_SANITIZER_RUNTIME_PACK` for sanitizer stages in a mixed gate and
`MALIGATOR_DRIVER_PACK` as a fallback for normal native fixtures.

Native stages without pack preparation or a supplied pack run one process per two
workers, rounded up. GitHub Actions sanitizer jobs also use that split when they
restore neither native cache snapshot. Each test process gets an equal whole share
of build jobs. A single file gets the whole budget, and a native batch can take any
leftover job from the shared pool without waiting for it.

Use `--sanitizer-workers 1` in a gate, or `MAL_SANITIZER_WORKERS=1` in the focused
runner, to give all build jobs to one process when fixture-specific runtime packs
need a cold build. A macOS sanitizer remainder shard uses this setting when it
restores neither a shared nor a job snapshot.

Self-hosted checks can also use the full build allocation. WPT runs up to one
program per worker and divides build jobs among the active slots after runtime
preparation. Reports follow manifest order. With `--policy bail`, WPT stops starting
programs on the first observed abort and lets active programs finish. The report ends
at the first aborting result in manifest order. Cargo compiles Rust tests before
running the Rust test pool.
The smoke lane skips prewarming and uses the CI-prepared manifest when supplied.
Linux pack preparation uses the pinned Zig. The CI-prepared manifest is also
available to the standards lane.
`MAL_BUILD_JOBS` and `CARGO_BUILD_JOBS` can lower a build pool further; neither can
raise it above the inherited allocation. Resource controls survive canonical
environment cleaning without retaining ambient runtime modes.

The allocation limits managed test and build pools; CPU affinity and quotas remain
operating-system limits. Changing worker counts does not change
artifact identities or permit reuse of previous test verdicts.

## Reports

Each test-suite execution prints a retained machine-readable report at
`.cache/mal-build/test-suite/runs/<run-id>/report.json`. In-progress reports are updated
in that run directory; completed reports are retained across subsequent runs. The latest
report is also published atomically at `report-<tier>[-<lane>].json` for discovery.
By default, stage logs are saved beside the report and linked by its `outputPath`
fields. Failures print a short excerpt and the stage log path. Pass `--full-output`
to stream the complete stage output. GitHub Actions streams it in the job log.
Native-remainder runs use `report-full-native-remainder[-<lane>].json` so they never
replace the latest complete full-gate report. Reports record the Git revision, dirty
state, a content digest of tracked and non-ignored untracked files, host/Node/compiler
versions, exact selection, completion, and verdict. The source is captured before and
after execution; changed content returns a failure and cannot establish acceptance. Git
checkout roots are required. Reports record exact stage wall times, exit status, and
native fixture spans for building and running, including the 20 slowest spans. Vitest
forks write process-local JSONL while running, so telemetry does not serialize the
native suite; reports count the contributing processes explicitly. Test verdicts and
program output are recomputed. Test262 keeps the pack and its runner in the shared
cache. Each invocation uses a temporary compiler store shared by its workers and removes
the store and generated products when it finishes. Each case imports its harness files
as separate global scripts, so the compiler reads their bodies as it resolves the
imports.

## Policies

The suite and standards runners accept two policies:

- `bail` stops scheduling work after the first unexpected failure and is the
  default for `test:smoke`, `test:check`, and `test:full`.
- `complete` traverses the selected corpus, writes complete reports, and returns
  nonzero after reporting failures.

Use completion commands when coverage numbers matter. They run complete selections
and belong on CI, where the Test262 workflow runs the authoritative corpus after every
push to `main`; run them locally only when explicitly asked:

```sh
npm run test262:report
npm run test:wpt:report
npm run test:wpt:matrix-report
npm run test:full:report
```

`test262:report` runs the authoritative compiled/normal corpus without updating
the committed baseline. `test:wpt:report` runs every currently curated WPT in
compiled/normal mode. `test:wpt:matrix-report` remains an explicit diagnostic
that runs every mode a test declares, normal and GC stress, on the compiled and
interpreted backends; it is not part of the routine full gate. `test:full:report` completes
every full-gate stage even if an earlier stage fails. Test262 writes
dimension-specific strict, sloppy, and combined reports and the raw inventory under
`.cache/mal-build/test262*/`, or under `--report-dir <dir>`.

`npm run test262:prepare` publishes the pinned corpus under
`<shared-cache>/test262-corpora/<revision>` and its parsed metadata in the shared
artifact store. All Maligator checkouts using that revision share the corpus;
metadata reuse also requires matching parser code, YAML dependency contents, and
index format. The index contains source digests and frontmatter. Each worker verifies the input
digest before compiling its assigned test. The driver compiles the usable strict
and sloppy Script variants or the Module variant. The Test262 pack runs the harness
includes as separate scripts and reports the phase and constructor of an uncaught
exception. For async cases it also checks the harness's `$DONE` output. Modified corpus snapshots are
rejected, and an existing snapshot is never reset underneath another reader.
The normal cache lease and pruning rules protect these inputs during execution.

Canonical report commands remove ambient runtime overrides from `MAL_*` and
`T262_*`, plus `WPT_ROOT`, Node injection, sanitizer, allocator and dynamic-loader
dimensions before starting. Resource allocations remain: `MALIGATOR_WORKERS`,
`MAL_BUILD_JOBS`, `MAL_SANITIZER_WORKERS`, Cargo and other worker-pool limits.
Explicit toolchain overrides such as `CC`, `CFLAGS`, and `RUSTFLAGS` remain
supported and are part of native cache identity. Test262's `--backend compiled`
uses portable images and one shared runner executable. Use `--backend native` to
diagnose the same selection with per-test machine-code executables. Select
`--mode gc-stress` to enable GC stress and verification. Code totals count emitted
families across test and harness code, with operation counts populated for portable
images.

Plain `npm run test262` and `npm run test262:report` are non-mutating gates. They
load `scripts/test262.json` from the resolved HEAD commit, so an uncommitted baseline
update cannot hide regressions on the next run. Reports record that commit and the
baseline content digest. `--baseline <file>` explicitly selects a frozen comparison
file for reproductions. Single-variant checks return nonzero on regressions under
both `bail` and `complete`; intentional variant skips are not regressions.

The Test262 workflow commits improvement-only baseline refreshes itself.
`npm run test262:update-baseline` explicitly replaces `scripts/test262.json` for an
intentional change. It requires a full canonical compiled/normal run with complete
policy; partial, single-variant, custom-baseline, and instrumented updates are rejected
before work. Take that run from CI instead of running the corpus locally: download the
workflow's combined report (the `test262-report-<run>` artifact), confirm the run's
tested revision, and apply the report with:

```bash
npm run test262:update-baseline -- --from-report .cache/results/report-compiled-normal-combined.json
```

This prepares the pinned corpus index without compiling or executing tests. Import
requires complete compiled/normal results for every pinned test, a matching HEAD
baseline digest, consistent totals and skip reasons, and no regressions. An
intentional change that drops a passing test names each one with a repeated
`--accept-regression <test>`; an unnamed regression, or a named test that did not
regress in the report, still rejects the import. The combined
report does not record the compiler revision, so take the source identity from the
run that produced it.

### Test262 verdicts and counts

The combined verdict counts test files, not executions. A default script must pass
both strict and sloppy execution; `onlyStrict`, `noStrict`, and module tests require
their designated execution only. Raw scripts run once without forced strictness or
source changes; raw modules retain the module parse goal. A failed required variant
makes the file fail. Intentional variant omissions do not count as failures.

Normal Test262 execution has a two-minute per-test deadline. GC-stress and Guard Malloc use
independent 20-minute and six-minute deadlines. Compiling one case has its own
three-minute deadline. When a deadline expires, the runner kills the case's process
group or replaces its worker, and the key gets `TIMEOUT`.

Harness files execute in order as separate global scripts in the test's realm before
the test is instantiated. Their declarations and directives do not become part of
the test's source or module scope. This contract is the same for portable images
and native executables.

Negative tests require the declared error type at the declared semantic phase.
Entry parsing and early errors are `parse`; loading invalid dependencies and
linking errors are `resolution`. Compiler implementation errors are failures, not
expected language rejections. Runtime exception types come from native completion
records containing the thrown object's constructor name, not its printed stack or
message. Async success additionally requires normal completion and the success
sentinel; an uncaught throw still fails after `$DONE()`.

The Atomics tests need more of a host than a single VM. `$262.agent` starts every
agent as a thread with its own VM, and the drivers run an event loop after the test
body so timers and `Atomics.waitAsync` deadlines settle. Like the d8 and SpiderMonkey
shells, the main agent can block, except in `CanBlockIsFalse` tests, where the driver
sets its `[[CanBlock]]` to false. The host provides no `$262.IsHTMLDDA`, so a test
tagged with that feature runs but can't pass: the missing hook reads as `undefined`,
which such tests often accept too. Skipped tests carry their reason in `skips`, and
combined skips remain visible in the total inventory. The site's percentage is
`PASSED / (PASSED + FAILED + SKIPPED)`; it does not remove skips from the denominator.
An ordinary check exits nonzero when a file regresses from a baseline pass;
known baseline failures can therefore coexist with a successful gate.

### Test262 inventory and audit

A run plans every selected file in both language variants. Each key (corpus, path,
strictness, goal, backend, mode and policy) gets exactly one row in the raw inventory,
`report-<backend>-<mode>-inventory-<selection>.jsonl`, next to the folded reports. The
combined report keeps schema 3 and adds the inventory digest, the plan digest, the
frozen inputs (corpus, baseline digest, runner and compiler identity, pack, host and
policy) and the counts: eligible keys equal executed keys plus skips by reason plus
`UNKNOWN` plus `NOT_RUN`.

The plan (`src/test262/plan.ts`) is frozen before the first case starts and follows
from the corpus metadata, the selection and the policy alone. It lists every key with
its expectation, its skip reason and its shard. The runner dispatches from it, and the
audit builds it again from the pinned corpus, so a report can't justify its own gaps.

A row records the expected and observed phase and error, a reproducer, and, unless
it passed or was skipped, the layer that decided it (`parse`, `early-error`,
`resolution`, `emit`, `verifier`, `link`, `runtime`, `timeout`, `crash` or
`harness`) and an owner from the rule table in `src/test262/owners.ts`.

| Verdict            | Meaning                                                     |
| ------------------ | ----------------------------------------------------------- |
| `PASSED`           | The observed phase and error match the test's expectation   |
| `FAILED`           | A language result differs from the expectation              |
| `COMPILE_FAILED`   | The frontend rejected valid code                            |
| `UNSUPPORTED`      | The compiler cannot emit a construct the test uses          |
| `COMPILER_CRASHED` | The compiler threw, or the verifier rejected its output     |
| `TIMEOUT`          | The compile or run deadline expired                         |
| `CRASHED`          | The process died by a signal or without a completion record |
| `HARNESS_ERROR`    | The runner could not stage, link or start the case          |
| `SKIPPED`          | The policy omits the variant; the row names the reason      |
| `NOT_RUN`          | A `bail` run stopped before the case started                |
| `UNKNOWN`          | The case lost its process or worker on both attempts        |

Workers take cases from one queue that holds both variants, and each case builds in
its own directory with its own entry and output, so verdicts depend neither on order
nor on worker count; `--shuffle <seed>` permutes the queue to check that. A compiler
exception replaces the worker after its case. Only a failed spawn, a lost worker or a
kill the runner did not send reruns a case: once, alone, in a fresh worker, with both
attempts kept in the row. `--measure` records each execution's peak RSS through
`/usr/bin/time -l` and splits the listed families into test and harness code.

A run is complete when every key has a row and none is `NOT_RUN`. Only a complete
report lists transitions, every change of a file's folded verdict against the
baseline with its layer and owner, and legacy failures, baseline failures that still
fail. A `bail` run that stops writes `complete: false` and exits nonzero.

`scripts/test262-audit.ts` checks combined reports with their inventories against that
plan and the baseline. It fails on an incomplete run, an inventory that does not match
its digest, a missing, duplicate or unplanned key, a key in another shard than
planned, a skip or expectation the plan does not have, a pass without the planned
evidence, a fold or count that does not follow from the rows, any `UNKNOWN`,
`NOT_RUN`, `HARNESS_ERROR` or `TIMEOUT`, a missing or repeated shard, and frozen inputs
that differ beyond host and worker count. `--reference` also compares with an earlier
accepted inventory, which catches a policy change that skips a key or changes its goal.
Every run audits its own report before it checks regressions.

The audit covers the whole pinned corpus unless told otherwise. For a partial run, pass
the selection it was meant to have:

```sh
node scripts/test262-audit.ts --reference <inventory.jsonl> <combined.json>...
node scripts/test262-audit.ts --manifest tests/test-suite-test262-smoke.txt <combined.json>
```

Verdict classification, the queue, the fold, the audit and the merge run in the unit
lane. `tests/test262-worker.test.ts` builds and runs real cases through a case worker
in the full-only lane: the flag, include, async, blocking and negative-phase rules,
isolation between consecutive cases, and realms and agents on both backends.

## Full standards policy

The full gate uses these deliberately non-Cartesian standards dimensions:

| Selection                   | Backend     | Runtime mode                      |
| --------------------------- | ----------- | --------------------------------- |
| Complete Test262 corpus     | Compiled    | Normal                            |
| GC high-risk strict/default | Compiled    | `MAL_GC_STRESS=1 MAL_GC_VERIFY=1` |
| GC sloppy eval/environment  | Compiled    | `MAL_GC_STRESS=1 MAL_GC_VERIFY=1` |
| Complete curated WPT set    | Compiled    | Normal                            |
| WPT smoke cross-section     | Interpreted | `MAL_GC_STRESS=1 MAL_GC_VERIFY=1` |

The full gate additionally runs the macOS leak audit. Native sanitizer coverage is
already part of the disjoint smoke/check/full partition. "Full WPT" means every test in
the pinned server-runtime curated corpus, not the complete browser WPT repository.

The Test262 GC dimensions preserve collection at every gated safepoint in the selected
program. While that program invokes runtime compilation, the runtime compiler uses
`MAL_EVAL_GC_STRESS_INTERVAL=1000`; native fixtures inherit the same cadence from the
harness `STRESS_ENV`, and the dedicated native root-safety test uses it too. This avoids
thousands of full heap verifications per eval without weakening stress once the
generated entry starts executing.

A process grants at most two GC helper threads at once, fewer on a host with fewer
spare CPUs. `MAL_GC_HELPERS=N` lowers that bound, and `0` leaves all marking to the
collecting thread. The harness `STRESS_ENV` sets `MAL_GC_HELPERS=1`: one helper still
marks beside the collecting thread and the mutator, while a binary that collects at
every safepoint leaves the rest of a shared runner to the tests beside it. Races among
several helpers stay with unstressed runs, including the GC suite's helper fixtures,
which Extended CI also runs under ThreadSanitizer.

The Test262 GC spine is risk-based rather than a second semantic regression pass. Its
manifest names async/suspended frames, iterator cleanup, eval/private/super
environments, realm wrappers, detachable/resizable backing stores, weak and finalization
edges, re-entrant callbacks, and Rust-backed RegExp/Intl/Temporal handles. Default cases
run once under strict parsing; a separate three-case sloppy manifest pays for a second
parse only where eval/environment semantics differ. The broader smoke+check stress
matrix remains available on demand as `npm run test262:gc:broad`; run it after changing
the collector or root contracts and before deliberately revising the spine.

"Complete native coverage" means every authored `tests/native/**/*.test.ts` file
in its owning normal or sanitizer-primary dimension, the Rust runtime unit suite
with the `tls` and `zlib` features enabled, and the explicitly targeted collector and leak lanes. It
does not mean a Cartesian product of every native file with every backend and GC
build configuration; tests declare or drive their relevant dimensions.

## Maintaining Selections

- Smoke and check manifests must be deterministic, duplicate-free, and disjoint.
- Curate the Test262 regression manifests manually. Baseline updates, full-suite
  reports, and newly passing tests must never add or remove entries automatically.
- `npm run test262:regressions` unions the Test262 smoke and check manifests, so
  the direct lane covers the same curated set as the cumulative check tier.
- Every Test262 manifest path must exist in the pinned corpus; missing paths fail.
- Test262 checkout and cache revisions must match `TEST262_METADATA.revision`.
  Run `npm run test262:prepare` to populate the shared pinned corpus and input index;
  never vendor upstream Test262 files. To advance the corpus, update that revision
  deliberately, import a complete CI report for it with the approved baseline-update
  command, and commit the resulting `scripts/test262.json` change.
- WPT smoke/check manifests are disjoint curated subsets; the full tier reruns
  compiled/normal across the complete curated set and GC stress on the smoke
  cross-section.
- Keep smoke to a broad semantic cross-section. Add a Test262 path to check only
  when the failure mode is costly, cross-cutting, recurrent, or otherwise more
  valuable than ordinary full-corpus coverage; novelty alone is not a reason.
- Keep expected failures out of smoke unless the expectation mechanism itself is under test.
- Inspect the changed tier's plan and measure its affected stages when changing
  manifests; confirm the complete tier budget at the acceptance checkpoint.

Unit and native discovery are recursive. Register new `selfhost-*-check.ts` scripts
in `scripts/test-suite-plan.ts`. Suite startup fails if a self-hosted check is
unregistered. Test262 manifests reject empty or unknown selections. WPT
expectations and the committed fixture tree are validated against the complete
curated manifest before partial selections are applied.

## Installed CLI

`npm run selfhost:cli` builds the CLI with itself, lays it out as npm does, with the
runtime package in its `node_modules`, and runs it from a temporary directory with an
empty home and nothing on PATH. It covers what a user does with an installation: a
starter project, `run` and its interruption, `test` and its reports, `dev` and
`test --watch` through edits and failures, an Express application and very large inputs.
At the end no process, scratch directory or cache lease may be left.
`tests/poc/installed-cli.test.ts` covers what an installed CLI builds. It builds that CLI
too, unless `MALIGATOR_TEST_CLI` names the native executable of an installation.

Commands have deadlines, and their arguments, exit and output go to
`.cache/selfhost-cli/<pid>`. While working on one of the checks, pass
`-- --cli /absolute/path/maligator` to use an installation that is already built. The
host's runtime package has to be in its `node_modules`, and the caller knows which source
produced it.

## Diagnostic artifacts

Keep run evidence in a task-scoped directory under `.cache/`. Remove disposable
builds and superseded outputs after review; retain only evidence supporting a result
or an unresolved failure. Commit reusable fixtures and tools, not raw profiles,
experiment journals, or historical timing snapshots.

The repository's Vitest and sanitizer wrappers own one temporary directory per
invocation and remove it on success, failure, or handled interruption. Locally it lives
under `test-tmp/` in the Maligator cache base directory. Local runs sweep scratch from
exited wrappers in the background. A directory without an owner tag becomes eligible
after a day. On CI the wrapper uses the runner's temporary directory. Fixtures
stay outside every project so module resolution cannot reach the repository's
`package.json` or `node_modules`. Use `--keep-artifacts` to retain binaries for diagnosis.
The runner prints the path, and future runs preserve marked directories. Reports and
the shared build cache remain outside the disposable directory.

Each native test file owns nested scratch for temporary files and default harness
outputs. Cleanup runs after that file's teardown, so completed files do not accumulate
storage throughout a shard. `--keep-artifacts` retains these directories too.
Artifact stores inside the runner's temporary directory check staged bytes against a
per-store limit before writing. Set `MAL_TEST_CACHE_MAX_BYTES` to change the default
4 GiB limit for fixtures that build larger caches. The shared build cache has its own
maintenance budget.

## Cache ownership

The [shared user cache](native-builds.md#cache-layout) contains the artifact families
this version writes and the metadata it uses to coordinate access and track usage.
The sweep applies each owned family's retention policy and leaves coordination
metadata to its own lifecycle. Shared Test262 snapshots are rebuildable cache entries.
Pruning retains the two most recently used corpus revisions.

Commands keep the cache within a budget on their own. When a command ends it compares
the last measured size plus the bytes it published since against the budget, which
costs a free-space query and two small reads, never a scan. When the cache is over
budget, was last measured a day ago, or its volume has less than 10 GiB free, the
command starts `maligator cache maintain` detached and at low priority, so nobody waits
for the scan. A process checks the same way each time it has published another 64 MiB,
so test workers, which hold no lease, start maintenance while they link. A volume short
of space also starts maintenance when a command begins.
The budget is 20 GiB, pruned back to 15 GiB. With at least 200 GiB available to the
cache (free space plus its own size) it is 100 GiB, pruned back to 40 GiB.
`MALIGATOR_CACHE_MAX_GB` fixes the limit and prunes back to three quarters of it;
`MALIGATOR_CACHE_MAINTENANCE=off` turns automatic maintenance off. CI runners
(`CI=true`) skip it, since they are discarded after each job and save their cache
explicitly.

Maintenance runs beside other commands, including long-running `dev` and `run` processes
in other projects. Entries subject to the recent-use window get an hour of protection
(ten minutes on a nearly full volume). Cached programs get two minutes, and reader
pins keep them available for as long as a command uses them. The sweep also reclaims
scratch and temporary publication files from finished processes. Zig's local outputs
are eligible when no cross build holds their lease.

Entries outside the current cache families and metadata are unowned, as is anything
the user cache's `compiler-store/` holds beside the store's own areas. They count
toward the cache size and expire after 30 days without use, even within budget. Over
budget, idle entries inside visible unowned directories go first, oldest first, once
the recent-use window has passed. Files and dot entries beside owned directories get
the full 30-day grace period. A store outside the user cache counts what else its
directory holds and never removes it.

Inspect usage, the budget and the last maintenance with `maligator cache status`;
preview or apply reclamation with `maligator cache prune --dry-run` and
`maligator cache prune`. Explicit prune targets the budget's prune-back size and
normally considers owned entries unused for at least one day. Above twice the target it
applies the per-family retention floors immediately, which prevents a burst of
content-addressed artifacts from filling the disk. Eligible Rust work and Rust library
artifacts are pruned after compiler work and other action artifacts, so stable Cargo
products survive when the target can be met from shorter-lived entries. Use
`--max-gb`, `--min-age-days`, and `--verbose` to tune or audit an explicit prune.

Build, test, standards, benchmark, and quality commands hold process leases, which
`maligator cache status` lists. Stale lease files are removed only after confirming
their process is gone, and test verdicts are never cached. Cache hits touch their
artifact directory so retention follows actual reuse. `maligator cache clear --all`
removes every Maligator cache-layout generation, refuses to run while a command holds a
lease, and retains no readers for old formats. WPT removes its per-run native scratch
tree on exit; pass `--keep-artifacts` only when debugging binaries.

## Program corpus

`npm run corpus` builds one small program per popular npm package from
`tests/corpus/programs` and `tests/corpus/popular/programs`, and the applications in
`tests/corpus/larger/programs`, and
compares their output and exit status with Node.js. It installs the pinned packages under
`.cache/corpus` without running their scripts. `--only` selects
programs, `--explain-linking` prints what makes a program link every component, and a path
tests an installed CLI instead of this checkout. Programs build with default settings; the
few that need another one are listed in `scripts/corpus.ts`. A program that cannot work is in
`tests/corpus/known-differences.json` with the error it must stop on and the reason, which
the website's compatibility page shows. Extended CI runs the corpus on Linux x64.

## Differential fuzzing

The [nightly workflow](../.github/workflows/fuzz.yml) replays open fuzz issues while it
compares deterministic JavaScript programs under Node and a production Maligator build.
A different value, or a production build or run that fails where Node completes,
triggers an interpreted portable image and a development build that classify it. Each
case records labeled values and the configurations that agree. The workflow keeps the
observations and incomplete stages in its artifacts. A crash signal in a production
build or run is a finding like a different value. SIGKILL, SIGTERM, SIGINT and SIGHUP
come from the runner, such as the OOM killer, so they count as infrastructure.

Each program builds in its own directory. Cases that replace a built-in method
or override an array's iterator use `engine.primordials: "mutable"`. They restore
the method after each scenario so calibration and measurement start with the
original built-ins. The replay result and shard report include the build config.

Print a seed or replay it across all configurations.

```sh
npm run --silent fuzz -- --seed 42 > case.mjs
npm run fuzz -- replay --seed 42
```

Single-file cases print as JavaScript. A module case prints a JSON object mapping
each filename to its source. Its digest covers the sorted filenames and contents,
including the entry, CommonJS modules and JSON inputs. Sloppy-mode operations
live in `.cjs` modules so their functions retain mapped arguments and sloppy
receiver binding when the ESM entry calls them. To run either kind under Node,
write the files to a new directory.

```sh
npm run --silent fuzz -- --seed 683129967 --directory fuzz-case
node fuzz-case/case.mjs
```

Programs that evaluate source through `eval`, `Function`, or `node:vm` run for
correctness. Discovery draws them less often because dynamically compiled code
runs through the portable executor. Other cases also time the hot loop before and after
the transition. A short pass records the original observations. Node calibrates each phase toward
3 ms, up to 262144 iterations. Both engines then start with fresh case state
and run the same counts, checking the amplified loop's observations as well.
Setup, the transition, output and process startup fall outside the timers.
Promise cases time each operation through settlement of both branches and its
queued microtask. They record completion order and settled values. An early exit
from an async generator includes its awaited cleanup in the phase timing. Stream
cases await the collecting pipeline or read the iterator to completion before
recording its chunks. Most cases combine two or three operations from different
families, each with its own read site and shape, in each iteration of the one measured
loop, behind the same call path. Only the first operation's state changes between
phases, and each operation's observations carry its own label.

Each case also draws a shape around its operations, so the measured code reads more
like an application than a benchmark:

- the statement or expression context `read()` evaluates the operation in, such as
  control flow, a labeled block left early through `break`, a `while (true)` loop left
  through `break` from a nested `if`, exception handling, object literals,
  destructuring, a default parameter, an inherited getter reached through `super`, an
  early `return` from nested loops of a helper, closures that share a mutable binding,
  nested blocks whose closures capture the bindings an inner block shadows, a
  `for (;;)` loop left through a labeled `break` from a `switch` inside it, an
  `if`/`else if` chain over a counter, `var` bindings assigned before their
  declaration and read after a loop by a closure, a function that a block calls before
  declaring it, a named function expression that recurses through its own name, or a
  block that declares a new class whose method evaluates the operation, or a read
  function that first runs deterministic scaffolding: branches over a counter, local
  records, a short bounded loop and a nested helper call, enough to cross the compiler's
  inline limit. Half the time some of these statements instead call distinct small
  helpers that the compiler inlines one by one, and at the largest sizes their inlines
  pass its budget per caller. Independently, half the time the
  scaffolding moves values between representations the way application code does: a
  double accumulator with fractional steps folded back into the integer checksum, a
  value that is an integer on some passes and a fraction or `-0` on others, a local
  record whose shape depends on the counter, a closure created and called inside the
  loop, a template literal compared to a string and a record thrown and caught on some
  passes. A read can also pass its result through two calls, with a `finally` block on
  both the return and throw paths, through nested `catch` blocks whose inner one
  rethrows on some passes to an outer one that counts them, or through a thrown record
  that a `catch` clause destructures;
- the call path from the measured loop to `read()`, such as helper frames, a recursive
  helper or two mutually recursive helpers that take turns reading, a call site that
  varies its receiver or alternates between a base method and its override, a static
  method that calls a private one, a helper that reads a static field of a class, a
  getter on a long-lived object, a method of one that updates a private field through a
  private getter and setter, an arrow picked from an object of handlers by a computed
  key, an object literal method with a computed key, a getter that the middle class of a
  three-level hierarchy overrides, a class field initializer of an object constructed
  per read, an instance constructed per read whose constructor body assigns the read's
  value and other fields, which the caller reads back directly or through a prototype
  method, including one whose field initializers first give those fields defaults and
  one that a helper keeps in a local and reads a field of before calling the method, an
  instance of a derived class constructed per read whose constructor reads after `super`
  returns, including one that runs code with effects before the call, which the caller
  reads back directly or through a method the base class defines, a default parameter
  initializer, including one in a destructured parameter, a template tag, an optional or
  spread call, a helper that gathers extra arguments into a rest parameter, a helper
  whose block calls a function it declares further down, a named function expression
  that recurses through its own name, a closure created per read, including one whose
  captured binding changes before it runs and one kept in a small ring and called two
  reads later, an arrow from a table that calls such a closure, so one read passes two
  closure paths, a private method reached through a `#field in` brand check, a site that
  alternates between two helpers that read in different statement contexts, a call site
  picked by the previous read's result, a helper that runs the same kind of scaffolding
  before it reads, or a method call site that cycles through more classes and object
  literal shapes than the compiler inlines candidates for or a cache row keeps layouts of;
- for asynchronous operations, a call through an await loop, a `try` with an awaited
  `finally`, two async frames, or a promise chain that calls `read()`. The phase
  records how often execution resumes on the chosen path;
- optional cheap work between reads that feeds an observed checksum, such as object
  and array literals, string concatenation, a stack, or a small object allocated per
  read and stored into long-lived holders, which keeps both garbage collectors and
  their write barriers busy while the operation runs;
- a consumer that folds every successful result into another observed checksum, the
  way callers branch on a value's type, truthiness or identity, or tally the types in a
  record that gains and deletes keys and that `for`-`in` walks;
- the form of the measured loop, such as a countdown, a loop unrolled by two, a
  `do`-`while` that groups consecutive reads at two call sites and skips the second
  with `continue` on some passes, nested loops left through labeled `break` and
  `continue`, a `switch` that falls through into a second read site, indices drained
  from a generator, a `for` loop whose update uses the comma operator, pairs of reads
  whose second site sits in a `try` whose `finally` advances the index or in a
  `catch` clause whose parameter binds the index, a state machine whose last site
  picks the next of two read sites, a dispatch loop that interprets a fixed op list to
  pick the next of three read sites, or a loop inside a `try` whose `finally` records
  how far it got, each running the same reads in the same order;
- expressions evaluated after the reads, feeding another observed value whose
  checksum records which branches, short circuits and destructuring defaults ran,
  whether a later operand saw an earlier operand's side effect, the length of a
  string carried through template literals, logical, bitwise and exponent assignments
  on numbers derived from the result, object spread and rest over the form's own
  records, `in` and `instanceof` checks against the form's own records and class, a
  `switch (true)` over the result's view that falls through into nested conditionals,
  and optional member, element and call steps through a chain of the form's own
  records whose links go missing at different depths;
- state carried from one iteration to later ones, such as an accumulator, a ring
  buffer, a value whose representation switches, a record that gains or loses an own
  property midway through each phase, a record whose fields take logical assignments,
  or the previous iteration's record, sometimes `undefined`, read through optional
  chaining.

A shape evaluates the operation once and passes its value or exception through
unchanged. Consumers, expressions, carried state and call paths that route by the
result inspect results only in ways that never run user code, such as `typeof` and a
primitive's value, and never feed them back to an operation. A result that differs
between runs or engines, such as a clock, a random number or a function's source text,
reaches them only through its `typeof`, so every observed checksum stays
deterministic. The case observes what the plain shape observes: a `for` loop that
calls `read()` directly, which returns the operation. Operations that mention `this`,
`arguments` or `eval` skip contexts that move the operation into another function and
call paths that call `read()` with another receiver. Each shape choice keeps its plain
option half the time, and the async path, expressions and carried state three quarters
of the time, so a case usually wraps its operation in a few kinds of code, and plain
or near-plain cases, where a slow operation shows its full ratio, keep a share. About
a third of cases keep a single operation for the same reason. Some cases replace the
first operation's innermost read context, the call path or the consumer with another
non-plain form. A read that draws a context can nest up to three more around it, each
less likely than the last, unless its operation depends on its receiver or frame. A shape
such as `read in try-finally inside class-method` names the layers from the operation
outward. The work stays under the slowdown bars on its own, so a slowdown points at
the operation or its shape. Reduction drops the operations, shape choices, nesting
layers, helper calls and mixed representations a disagreement or slowdown doesn't
need, and shrinks scaffolding and receiver sites to the smallest size that still shows
it. Issue titles and signatures name every operation that remains and include the label
for a non-plain shape.

Named bounds in the [generator](../scripts/fuzz/generator.ts) limit how big a program
gets: operations per case, scaffolding statements per helper, receiver types per call
site and read layers around one operation. Each bound has a current step, which the
generator draws within, and a fixed ceiling that a later step may reach but never
pass. The fuzzer looks for disagreements and slowdowns in code that reads like an
application, so a slowdown must stay attributable to what the case runs and a case
must stay fast enough for a few hundred per run; it is not a benchmark suite.

The [built-in manifest](../scripts/fuzz/builtins/manifest.ts) pairs ECMA-262 members
with receivers and argument roles. The same seed selects a member, its inputs and the
inputs that change after warmup. Mutating operations that need fresh inputs recreate
them on each call. The harness records the final result, exception type, coercion or
callback trace, and any selected argument or receiver state after the loop.

The [coverage test](../tests/fuzz.test.ts) walks Node's own property descriptors from
the standard globals and the intrinsic prototypes reached through iterators and
functions. It checks each callable, getter and setter against the generated operations
and the manifest's reasoned exclusions. Keep host extensions and members missing from
the Node oracle identified in the manifest.

Filesystem cases use a private temporary directory and remove it after the last scenario.
They record file contents, byte sizes and sorted names. HTTP cases bind to a loopback
port and wait for the response and server closure inside each iteration. A Buffer case
can write through a view and record both the view and its backing bytes. Compression cases
compare the decompressed bytes because valid encoders can produce different streams.
String results record UTF-16 code units so a lone surrogate stays distinguishable from a
replacement character.

Each phase has a production/Node bar: 1.8x for the warm phase before the transition,
the steady state of an unchanged program, and 2.8x for the phase after it. A ratio at
the bar screens the phase for four fresh pairs with alternating execution order.
Each Node sample must reach 1 ms. All four ratios must reach the bar, and each
engine's longest sample must be within 1.5x of its shortest, unless the fastest
production sample still reaches the bar against the slowest Node sample. Below the
bar, the slowest production sample must likewise stay under it against the fastest
Node sample when the samples spread wider; the 1 ms Node minimum applies only to
claiming a slowdown. A confirmed phase with matching observations can file a
`fuzz-perf` issue. The title names the transition, and the
timing table identifies the warm phase before it and the phase after it. Replay
closes it when all four ratios fall below the bar under the same measurement rules. For an eval-enabled case,
replay checks the original and amplified observations at the recorded counts. Agreement
can close an existing slowdown issue without a timing comparison. A disagreement during
performance replay goes through the correctness issue workflow. Reconciliation files
every new confirmed correctness finding first, then files confirmed slowdowns until
eight `fuzz-perf` issues are open. Closing a recovered slowdown frees a slot in the same run.
Before closing an issue, reconciliation posts the replay results, the relevant commits
since the last recorded failure and a link to the replay run.

Run the replay command in the issue from a trusted checkout with full main history. It
regenerates and checks the recorded source. Performance replays use `--perf --iterations
BEFORE,AFTER` to confirm at the original loop counts. A manual dispatch accepts `scope`,
`cases`, `seed_base` and `dry_run`. The default `discover` scope only looks for new
cases and closes nothing; `full` also replays open issues and checks CLI replay across
configurations. Replay installs the native toolchain only when an issue is open. Each
batch builds its selected eval runtime packs before starting the case budget. Discovery
groups cases that need the same eval runtime pack on one shard and fills the remaining
capacity with ordinary cases. The summary lists cases the batch deadline cut short.
Engine timeouts still fail the batch or produce findings. Keep dry run enabled to
preview issue decisions. The summary shows family coverage and the largest measurable
screen ratios. Each shard's JSONL artifact retains the case seed, build times, phase
timings and confirmation samples.

The register allocator has a fuzzer of its own. It generates seeded programs that keep
more values live than there are registers, across calls with up to twelve arguments,
recursion, closures over mutable locals, handlers around throwing callees and allocation
in loops. Each program builds in-process through the driver as an executable with
allocated registers, a spill-only executable, with an arm64 pack a narrow one of either
kind, and a portable image, and each must print what Node prints and exit alike, also
under `MAL_GC_STRESS` with `MAL_GC_VERIFY`, where a collection overwrites every frame
word that the code says it no longer needs. A narrow executable has the few registers of
x64 and garbage in every register that an operation of the machine may change, so it
finds lowering that is right only by what ARM64 leaves alone. A mismatch is reduced
while it persists, and the run directory under `.cache/regalloc-fuzz/` keeps its seed
with the original and reduced programs. `--print` shows the program of a seed, and
`tests/poc/regalloc-fuzz.test.ts` keeps a fixed sample in the driver lane.

```sh
node bench/poc/regalloc-fuzz/run.ts --seed 42 --count 200
```

A program that ends by itself has one right answer, which the engine that runs the tests
also gives. The running differential writes such programs, runs each there and as the
records that the frontend makes of it before any optimization, and compares what both
record, throw and return. Run it after a change to the parser, the binder or the lowering.

```sh
node --experimental-vm-modules scripts/frontend-running.ts --seed 42 --goal suspending
```

The goals are `function`, `suspending` for generators and `async` functions, `module`,
`commonjs`, `script` and `eval` for the text of an indirect `eval`; without `--goal` it takes
turns. A finding is reduced using source ranges from the parser and saved with the seed and
both traces under `.cache/frontend-running/`. The run exits with 1. [`frontend-running.test.ts`](../tests/compiler/frontend-running.test.ts)
keeps a fixed sample of each goal in the unit tests. The records come from an evaluator in
the tests, so the optimizer and native code are left to other suites.

A build after an edit takes over functions and records from the previous version of a
module, and a stale one never shows in a clean build. The edit differential looks for
those. It writes modules, edits each a few times and compiles every version in the
session that has the previous one, on a new worker that only has what was stored of it,
and from nothing. All three must give the same outline, code and errors. Run it after a
change to what a build reuses, or to what the code of a function depends on.

```sh
node scripts/frontend-edit-differential.ts --seed 42 --seconds 45
node scripts/frontend-edit-differential.ts --from src/compiler,tests/local
```

`--from` edits the sources in those directories instead of written modules. A finding
names the worker with the other answer and the first place that differs, such as
`session $.outline.families[].body`, and the run exits with 1. The report under
`.cache/frontend-edits/` has the seed, both answers and the versions of the module,
reduced for as long as the difference stays. Turn the versions into a case of
[`edit-locality.test.ts`](../tests/compiler/edit-locality.test.ts) with the fix.
[`edit-locality-edits.test.ts`](../tests/compiler/edit-locality-edits.test.ts)
keeps a fixed sample in the unit tests.

## Manual Diagnostics

These investigation tools are intentionally not gates because they require a
fixture, answer an exploratory question, or analyze an existing cache:

```sh
node scripts/diff-compiled.ts tests/local/constant_fold.js --stress
node scripts/test262-failure-clusters.ts --report <variant-report.json>
```

`test262-failure-clusters` ranks the committed baseline's failures by directory,
feature and, given detailed variant reports, shared failure message. Use it to pick
correctness work instead of hand-maintained counts.

## Inventory captures

To regenerate the catalog in `contracts/primordials/`, capture the primordial
descriptor graph for each mode on the current platform, then audit the captures.

```sh
node scripts/primordial-inventory.ts --all <captures>
node scripts/primordial-inventory-audit.ts --check <captures>
node scripts/generate-primordial-catalog.ts <captures>
```

Generation orders nodes by ID. A node number refers to a row in that catalog.
