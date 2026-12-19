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

The native harness shares frontend artifacts, generated objects and runtime
libraries. Local runs also reuse linked fixture binaries across files. In CI each
file owns its program links and private runner copies through
`MALIGATOR_LINK_SCRATCH_DIR`, so teardown releases them when the file finishes.
`buildBackendPairFromOneProgramImage` compiles one optimized image. Its native
half links a fixture binary and its interpreted half runs as MALW through a
development runner shared across files with the same configuration. Use that
helper for ordinary compiled/interpreted parity. Take the Node output a fixture
must match from `nodeReferenceOutput` in `tests/helpers/node-reference.ts`. A
synchronous child blocks Vitest's test and hook timeouts, so the helper bounds
each run and names the fixture when it fails or hangs. Custom C drivers,
the `$262` test host, exact embedded-interpreter/link behavior, and other native
boundary tests keep explicit binaries. Script-goal, profiled, and custom-type-stripper
fixtures retain their explicit frontend behavior.

For native production dispatch, use `buildNativeBinary` with `production: true`
and the CLI's resolved build config (`resolveBuildConfig({})` for product defaults).
Use `mainFile: HOST_MAIN` and `toolchainBridge: false` for the product host surface.
An ordinary fixture uses compiled output and the same full Core optimization as
a production CLI build. The harness skips build-policy checks so reduced-engine
fixtures can exercise runtime behavior. Choose runtime inputs to test dynamic
dispatch. For example, Core can expand a known array literal into positional
arguments before native spread dispatch. A fallback input at the same site
checks that the fixture reaches it.

Native tests in `tests/test-suite-native-loopback.txt` require permission to bind
an ephemeral loopback port. The Vitest wrapper probes `127.0.0.1:0` before those
selections and reports a sandbox error early when `listen(0)` is denied.

Use `npm run test:help` for tier policy and
`npm run test:check -- --list` (or another tier) to inspect exact stage commands
without executing them. `--plan=json` adds machine-readable CPU, approval, sandbox,
and user/npm/Cargo cache requirements. `npm run env:check -- --json` probes those
paths and loopback binding, then reports current CPU and active Maligator commands;
heavy work may be deferred when busy, without an execution lock. `-h`/`--help` is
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

| Behavior under test                                                                | Add coverage here                                                                                                                           |
| ---------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| Pure compiler, optimizer, serializer, planner, runner policy, or harness logic     | `tests/**/*.test.ts` outside `tests/native/`, in the Vitest `unit` project                                                                  |
| Generated C, VM/runtime behavior, host integration, backend parity, or GC lifetime | `tests/native/**/*.test.ts` with source fixtures in `tests/local/` or a named `tests/fixtures/` subtree                                     |
| ECMAScript behavior already represented upstream                                   | Rely on the full Test262 corpus; add the exact path to the check manifest only when it is a durable, high-signal regression                 |
| Small Test262 fuse coverage                                                        | Move a durable check path to `tests/test-suite-test262-smoke.txt`; smoke and check must remain disjoint                                     |
| Applicable upstream web behavior                                                   | Pin it in `tests/wpt/curated.json`, add exact expectations when necessary, and commit the unmodified source under `tests/wpt/fixtures/wpt/` |
| Host behavior not expressible by the curated WPT adapter                           | Add a native test, even when related WPT coverage also exists                                                                               |
| Sanitizer-sensitive native bug                                                     | Add a native fixture that can run through `npm run test:sanitize -- <file>`                                                                 |
| Shutdown, finalizer, or process leak                                               | Add focused opt-in coverage to `tests/native/leak.test.ts`                                                                                  |
| Product/compiler self-host transfer                                                | Add a `scripts/selfhost-*-check.ts` check and a fixture under `tests/fixtures/selfhost-*`                                                   |
| Slow milestone differential                                                        | Add or extend a focused `scripts/eval-*-check.ts` leaf command                                                                              |

Pure tests belong under `tests/`, not beside `src/`; unit and native discovery are
recursive and non-overlapping. A package under `packages/` keeps its tests in
`packages/<name>/tests/` and its native tests in `packages/<name>/tests/native/`, so
the package can be published on its own. A new native test enters the full tier by default.
Add it to a smoke or check manifest only when its signal and runtime fit that
tier's fixed budget. Add an unusually slow unit or subprocess integration test to
`tests/test-suite-unit-full-only.txt`; ordinary unit tests run in smoke/check.

Optimization regressions must establish that their fixture selects or executes the
intended path, then verify observable behavior and relevant fallback cases. Prefer
named function/plan identities and executed-path counters over incidental function
indices or generated text. Require a counter to be positive when it proves coverage;
assert exact counts only when the count itself is the contract, such as a handcrafted
cache probe sequence. Semantic output checks already verify loop results.

Native global setup prepares the shared eval runtimes before timed hooks, including
the web-disabled variant only when its fixture is selected. When a selected test runs
the CLI on the shared cache, it also prepares the shared `maligator run` runtime
through the CLI itself. Specialized runtimes
belong in preparation rather than consuming an execution timeout. Native Vitest tests
and hooks default to a 20-minute cold-build budget, because which file first builds a
runtime variant depends on scheduling and sharding. Child execution deadlines stay
bounded and scale for sanitizer and GC stress; distinguish runtime preparation,
fixture compilation, and execution in failure reports.

Do not guess when a regression plausibly belongs in more than one lane, such as
Test262 versus native or WPT versus native. Ask the user which acceptance boundary
they want before adding the test.

## Focused optimizer verification

When adding or changing a Core pass, check its integration contracts before the
normal gate:

```sh
npm run test:unit -- --run tests/core-pass-contracts.test.ts tests/core-optimizer-infrastructure.test.ts
```

Add the affected pass's existing unit file to that command, such as
`tests/core-memory-passes.test.ts` or `tests/rest-forwarding.test.ts`. These checks
cover registration uniqueness, analysis admission, profitability ownership, and
analysis invalidation without requiring a native build.

A planner, optimizer or host-object change reaches more unit files than the ones that
name it. Many unit tests round-trip images through `deserializeCompilerArtifact`, whose
storage validator recomputes every native plan and rejects a stale one, and
`tests/host-result-contracts.test.ts` covers how host results specialize the optimizer.
Before pushing such a change, run `npm run test:unit:fast`: the regular `tests/core-*`
and `tests/native-*` unit files plus the host result contracts.

Then run the fixture that observes the affected behavior. For example:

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

Product compiles skip the Core and execution IR verifiers; they never change the
output, only turn a compiler bug into a loud failure. The test runners and CI set
`MAL_VERIFY=1`, so every test compile verifies between stages. Set it yourself to verify
a CLI build or a benchmark run. For a compiler representation failure, use the product
CLI with `MAL_DEBUG=true`, which also verifies after every pass, and a self-contained
fixture. A raw Test262 file may require harness includes;
reproduce it through `scripts/test262.ts --filter <path> --variant strict --policy bail`
instead of assuming it can be built as a standalone program. Select the intended
dimensions with explicit `--backend` and `--mode` arguments.

## Host result contracts

Add results in [host-result-contracts.ts](../src/compiler/shared/host-result-contracts.ts).
Trace the installed callable through the native implementation and check every
normal exit. If the API returns a Promise, check how the runtime settles it.
Direct fulfillment stores the payload. Resolution can read and invoke its
`then` method.

Give each supported overload its successful result kinds. Use a selector for
argument-dependent results and leave the union in place when the caller cannot
prove the selector. Options read by queued work need a stability proof through
that read.

Set `integerRange` when every numeric completion in an overload is an exact safe
integer and excludes negative zero. Trace the final boxing as well as the
underlying C value. For argument-selected widths, use the widest successful
width when the caller supplies an unknown value. Record why a numeric outcome
can fall outside this domain when it has no range.

Use `onTrue` and `onFalse` for implications of a predicate's Boolean result.
Use `onReturn` for validation before normal return and `onFulfill` when the
runtime can return a Promise that rejects invalid inputs. Check the original
operand in the implementation. A coercion may accept values of many different
kinds even when its converted value has a single kind. Use an unavailable
reason when an otherwise applicable API supplies no input implication.
A brand fact describes the object's native kind. Property identity, storage
ownership and bounds require separate proofs.

Describe invocation behavior in
[host-invocation-contracts.ts](../src/compiler/shared/host-invocation-contracts.ts).
Trace the native body, including validation failures, property access, argument
conversion, and callbacks. List argument requirements for a narrower overload and
give a reason for the remaining cases. Record retention and mutation separately.
A concrete reason for an entirely broad installer or member belongs in
[host-invocation-dispositions.ts](../src/compiler/shared/host-invocation-dispositions.ts).
The installed API checks read that inventory without loading it in the compiler.
A return identity needs its own proof, especially for views over existing storage.
The compiler keeps the generic call bridge's exception, collection, and scheduling
effects. A borrowing call can preserve a private allocation's fields across the
bridge because other fibers cannot access the allocation.

Use `initialContents` for packed arrays and guaranteed own record fields. Trace
every successful allocation and store, including option-selected overloads.
Declare a fixed array length only when every successful result has that length.
An array brand alone requires a `contentsUnavailable` reason when elements or
density depend on the caller, mutable host state, or user code. Use an argument
projection for a returned field that holds the original input object.

The compiler consumes these facts while the result stays private. Element
specialization needs an independent bounds proof, such as the taken edge of a
counted loop over the same array's length. Writes and escapes widen the facts.
An own native field can be read-only, so a recorded initial value does not
license a specialized store or a post-write value.
For a nullable producer such as `RegExp.prototype.exec`, normal-result facts
keep the property access's original exception path.
A fulfilled result also needs proof that another observer cannot receive and
modify its payload before the access. Test an ordinary loop or field consumer
alongside an access that loses the proof through an escape, write, or wider bound.

Connect the contract to an installer-backed binding or a proved member lookup.
Use the captured installer identity for nested exports and aliases. For an object
created after startup, verify the allocator and its method registration. Source
wrappers need provenance from the module resolver before they can supply facts.
Check the installed inventory and add an optimized-output test for the ordinary
call path in [host-result-contracts.test.ts](../tests/host-result-contracts.test.ts).
Pair it with an executable case that preserves the relevant call, suspension,
or failure. Include a replacement or uncertain receiver when member identity
is part of the proof.

## Tiers

| Tier  | Command              | Policy                                 | Intended use                                                                                     |
| ----- | -------------------- | -------------------------------------- | ------------------------------------------------------------------------------------------------ |
| Smoke | `npm run test:smoke` | Bail, 20s warm / 15m cold at 4 workers | Minimal compiler, packaged development, Test262, and WPT capability proof                        |
| Check | `npm run test:check` | Bail                                   | All regular unit tests, curated wire/normal standards, and disjoint normal/UBSan native coverage |
| Full  | `npm run test:full`  | Bail, unbounded                        | Self-hosting, remaining partitioned native coverage, standards, collectors, and leaks            |

Smoke and check own disjoint unit selections: the small
`tests/test-suite-unit-smoke.txt` manifest is the capability proof and check derives
the complete regular-unit complement. `test:check` excludes every entry in
`tests/test-suite-unit-full-only.txt`; select those slower tests explicitly when
relevant, or through the full gate.

The full gate runs the self-hosted frontend, native-build, and CLI checks before
the broad native and standards matrices. The native-build check requires the
self-hosted compiler's serialized native plans and emitted C to match the Node-hosted
compiler byte for byte, then runs each self-hosted binary normally and under GC stress. The much slower whole-compiler
differential follows the regular check matrix, before the remaining exhaustive
lanes. This keeps fast self-host transfer failures high in the fail-fast order.

The standalone smoke fuse measures its cumulative stages and fails if they exceed
20 seconds on a warm four-worker run. It allows fifteen minutes when the reusable
native or Test262 cache roots are missing. Cold CI must build separate development
and eval-enabled Test262 runtimes before reaching WPT.
Both limits scale inversely when fewer than four workers are selected and stay
fixed above four workers. The cumulative
check and full gates always use the scaled cold smoke completion budget because
preceding benchmark work can evict an exact artifact while leaving the coarse cache
roots intact. The fuse does not kill a native build in progress because terminating
an npm wrapper can orphan compiler descendants. Both budgets include cache
population rather than silently excluding it from the measurement.

Smoke and check compile their standards selections to cached MalW and execute
them in reusable standard runtimes. Full reruns the complete Test262 corpus and
curated WPT set through the authoritative compiled/normal path, then applies GC
stress only to representative curated selections. Manifest validation rejects
overlap, unknown paths, omissions from the curated WPT set, and duplicate stage
invocations.

Native coverage is also deliberately non-Cartesian. The explicit
`tests/test-suite-native-sanitizer.txt` manifest owns files with elevated C/Rust UB
risk: allocator and GC lifetime, suspended or re-entrant work, untrusted byte and
buffer boundaries, interpreter memory access, and native FFI services. Those files
run under UBSan on macOS and ASan+UBSan elsewhere. Sanitizer runs enable
`MAL_GC_AT_EXIT=1` so VM teardown is exercised and leak detection checks allocations
that survive cleanup. Every other authored native test runs once in the ordinary
native dimension. The standalone sanitizer runner defaults to at most two Vitest
workers; gates cap the test-process pool and divide child build jobs across the files
that can run concurrently. Files whose dominant check already
applies maximal GC stress and verification remain in the normal dimension instead
of multiplying both expensive instruments.
Smoke, check, and full retain a complete disjoint partition, so semantic API
breadth is not recompiled under a sanitizer without an ownership-risk reason. A test
belongs in both dimensions only through an explicit focused command for a
mode-sensitive regression. Compiler-semantic native matrices run in the normal
dimension, and exhaustive call-profile matrices run in the full normal lane; focused
Core suites and smaller native fixtures cover those operations in the developer gate.

Native GC worker races use a separate focused ThreadSanitizer lane on supported
macOS/Linux toolchains: `npm run test:tsan -- tests/native/gc.test.ts`. It instruments
the C runtime with `MAL_TSAN=1` and has a distinct build identity. TSan cannot be
combined with ASan or UBSan, and the ordinary sanitizer manifest does not replace
this race check. Extended CI runs it on the collector's core suites.

`runToStdout` starts with a 20-second default child deadline. Sanitizer
instrumentation and maximal GC stress (`MAL_GC_STRESS=1`) each multiply it by three;
combined runs receive 180 seconds because both costs apply. An explicit child
deadline uses the same factors. Outer test and CI job budgets remain separate.

## GitHub Actions

Pull requests and pushes to `main` run the canonical check tier on Linux x64 and the
smoke tier on macOS ARM. The macOS gate also verifies isolate ownership after Worker
joins. The active `main` gate finishes while the newest push waits; newer pushes
replace its pending successor. Pull request updates cancel superseded runs. The
Linux quality lane runs first. Standards and the native shards start once it
passes, using each runner's four-worker budget:

```sh
npm run test:check -- --workers 4 --lane quality
npm run test:check -- --workers 4 --lane standards
npm run test:check -- --workers 4 --lane native --shard 1/2     # and 2/2
npm run test:check -- --workers 4 --lane sanitizer --shard 1/4  # and 2/4, 3/4, 4/4
```

`quality` includes type-check, lint, and both unit selections. `native` and `sanitizer`
run their owning dimensions; `standards` includes Test262 and WPT. Each lane records
its excluded coverage and cannot stand in for the complete gate. `--shard INDEX/COUNT`
divides a selected lane's test files by the recorded wall time in
`tests/test-suite-durations.json`. Add `--shard-weights` with one relative weight
per shard when a runner becomes available later. Native global setup builds every optional eval
runtime a shard's files need (perf counters, disabled realms, locked primordials,
product defaults) before any test starts, and after a runtime or compiler change each
one takes minutes. The table therefore also records each preparation's wall time, and
files linked by a shared preparation stay on one shard while their own time fits a
shard's share, so only that shard pays for it. Stages without test files, such as the
macOS leak audit, stay whole and carry their own recorded duration. Every entry holds
two durations: a typical one for pushes that find the native compile cache and eval
runtimes warm, and a rebuild one for pushes whose compiler or runtime change rebuilds
them, which slows files unevenly. A plan cannot tell which kind of push it serves, so
it balances both at once. The table holds separate Linux and macOS weights because
the hosts differ in relative cost, and separate sanitizer weights because the
sanitizers slow files unevenly; a file takes its weight from the most specific table
that recorded it, and other hosts use Linux's. It only affects balance; refresh it
from downloaded run logs of recent passing runs with
`node scripts/test-suite-durations.ts <log>...`, which records each median as the
typical duration and each longest observation as the rebuild one. Include runs whose
compiler change rebuilt the compiled fixtures and whose runtime or primordial catalog
change rebaked the eval runtimes, or the rebuild durations stay close to the typical
ones. Leave out the weekly cold run, which also rebuilds the runtime libraries. Each
shard keeps its own cache of compiled fixtures, so a refresh that moves files between
shards costs their next run a rebuild of the moved fixtures. The
`Linux check` job requires all jobs to succeed, then combines their retained reports only when source, environment,
selections, and executed stages match the current canonical plan exactly. A sharded
lane must contribute every shard, each matching the planner's shard selection, and
their files must partition each canonical stage. Missing, duplicate, failed, or
incomplete reports fail aggregation.
`--lane compiler` and `--lane rust` select those full-tier dimensions when authorized;
selecting a lane absent from a tier fails before execution. Partial smoke selections
never publish the full smoke cache stamp.

Use the manual [Linux diagnostic workflow](../.github/workflows/linux-diagnostic.yml)
for reviewed scratch programs that need the CI toolchain. Package `run.sh` and its
inputs in a gzip tar archive, then supply its base64 encoding and compressed SHA-256
digest. The workflow verifies the archive before extraction, runs from `main` with
read-only repository permissions, bounds execution, and retains the bundle and logs
as `linux-diagnostic-<run>-<attempt>`. The entry point receives its directory through
`DIAGNOSTIC_DIR`; keep generated evidence beneath `.cache/linux-diagnostic`.

The native-remainder workflow runs on pushes to `main`, Saturdays at 02:43 UTC,
and manual dispatch. Linux x64 and macOS ARM each run separate native and
sanitizer shards with a three-hour limit per job. For a push, a Linux job gives CI
smoke time to claim a macOS runner before submitting the last sanitizer shard.
GitHub queues that shard until a macOS runner frees up. The slot check is bounded so
a delayed or superseded CI run cannot hold up the remainder.

```sh
npm run test:native:remainder -- --workers 4 --lane native --shard 1/3
npm run test:native:remainder -- --workers 4 --lane sanitizer --shard 1/2
```

This derives the remaining native files from the same manifests as the full gate,
without repeating check's fixtures, quality, or standards. macOS also runs its leak
audit in the normal dimension. The runner completes every selected stage to collect
failures and retains source-bound reports for fourteen days. These reports remain
partial full-tier evidence. The shard plan determines which jobs install libuv
for the FFI close suite and which Linux jobs start PostgreSQL 17 and enable the
live postgres.js suites. Scheduled and explicitly dispatched runs have their own
queues so a push cannot replace them while they wait.

Extended CI also runs on pushes to `main` and manual dispatch. Its slow-unit job
prepares the compiled Test262 runtime before Vitest, keeping cold native compiler
builds outside the execution-contract hook budget. The contract still exercises
compiled, interpreted and wire backends. Independent Linux jobs exercise the full-only unit manifest, Wasm build and parity, the self-hosted
native-build and CLI checks, the self-hosted compiler differential, and compiled WPT. One job runs the
short checks in sequence: the self-hosted frontend, strip and wire differentials,
Rust runtime tests, the focused Test262 and WPT GC dimensions, and the GC helper
race check under ThreadSanitizer. The slow-unit and
Wasm jobs install WASI SDK 34. Compiler logs, CLI acceptance records, parity output, and
standards reports remain tied to the tested revision. The full Test262 corpus runs in
its own workflow after CI; these jobs do not update either baseline.

The **Primordial catalog** workflow runs on manual dispatch and on pushes to `main`
that change more than tests, prose or benchmark data. Four
Linux shards capture every descriptor inventory mode of the newest `main` and compare the
digests with the recorded Linux audit. A changed graph, or a dispatch with `force`, adds
four macOS shards and a job that regenerates the catalog and its generated files from
both captures, runs the catalog unit tests, commits the refresh to `main` and dispatches
CI for it. Runs queue instead of cancelling each other. A refresh of an older revision
is rebased onto `main`, and the queued run captures whatever changed since. Captures are
retained for fourteen days. Linux captures cannot see a change that only the macOS
runtime installs, such as a platform-specific host constant, so such a change needs a
`force` dispatch. [Inventory captures](#inventory-captures) covers the same steps
locally.

Linux jobs run on Ubuntu 26.04 with its Clang 21. The workflows use four workers per
Linux job and three macOS workers
to match the hosted CPU allocations. External actions are pinned to immutable commit
SHAs; local setup actions install Node 26, the repository-pinned Rust toolchain, and
the platform compiler before running `env:check`.

CI caches npm downloads, the pinned Test262 corpus, and the content-addressed native
actions a job built: Rust runtime libraries, eval-compiler overlay objects, runtime C
objects and the archives linked from them, generated C objects, the Wasm runtime's Rust library, objects, archive
and link, and the Test262 input index. Eval-compiler bakes travel with them. The
packaged CLI and native self-host check reuse a portable wire keyed by the eval
compiler sources and the bootstrap compiler that produces it. The ThinLTO cache
rides along after the bakes, newest entries first, because a production link
otherwise recompiles every module. The Rust sources rarely change
while every native job otherwise rebuilds each Cargo feature set with fat LTO. The
overlay partitions functions into translation units: image indices live in separate
link-table units, so a compiler edit recompiles the units it touches. Test fixtures
emit the same C until the compiler
changes what they compile to, so their objects survive most commits as well.
`scripts/ci-native-cache.ts` moves only those entries. The Rust libraries, runtime
objects and archives, overlay objects and bakes are the same for every job of a lane,
so each lane (sanitizer or ordinary, per platform) keeps them in one shared snapshot:
every job restores it, and one job per lane saves it (the first Linux native and
sanitizer check shards, the macOS smoke job, and the first macOS remainder sanitizer
shard). Each job also restores the newest snapshot of its own line, which holds only
what the shared snapshot lacks: fixture objects, Wasm stages, ThinLTO entries, the
linked product CLI, and the library variants peculiar to that job. The owner
compares against the shared snapshot it just exported, so libraries over the
shared budget can still fit in its job line. On `main`, a job saves its line when
the set changed, within 3 GiB. Bakes
and actions the job read come first, followed by the member objects of the runtime
and eval archives it used. An archive hit skips those object lookups, but a later C
edit can reuse the unchanged members. Next come ThinLTO entries in a line or other
recent bakes in a shared snapshot, then older actions. A job that succeeded read
everything its next run needs, so its snapshots keep only what it read or built:
the previous job's reads, bakes of earlier compiler revisions and, where the file
system records reads as on Linux, ThinLTO entries no link read are dropped. A job
that restored the linked product CLI keeps its recent ThinLTO entries for the next
link. A failed job keeps unread entries, so the run after it starts warm. The export
log reports the bytes in each group and stage, and how much of the ThinLTO cache the
job read and wrote. The newest compressed snapshot of every line and lane has to fit the repository's cache
allowance: when it does not, GitHub evicts whole lines and their jobs start cold.
After saving, a job deletes every older snapshot of its line: GitHub evicts the least
recently used entries, and a superseded snapshot counts as used when it was saved or
restored, so keeping it would evict the newest snapshot of a line that runs less
often. Overlapping runs of one line each save one, so the job removes them all, not
only the one it restored, once it has confirmed its replacement exists. Cancelled
runs save nothing.
A restored action that no longer matches is simply never read; the weekly
native-remainder run stays cold so cache identity defects still surface. Native linked binaries, frontend artifacts, Zig outputs, and
the managed cache are not stored: a test binary is tens of megabytes, and a developer
cache can exceed the repository's 10 GB Actions allowance.
Gate reports are retained on success and failure for seven days,
including their tested source identity. The standards lane alone prepares the
Test262 corpus. Release workflows remain separate.

Every push to `main` whose CI run passes also runs the complete compiled/normal
Test262 corpus in the Test262 workflow, started after CI so its jobs never queue the
gate. Four jobs each run both language variants over an interleaved quarter of the
corpus (`scripts/test262.ts --shard INDEX/COUNT`) and check it against the committed
baseline. A report job then merges the four combined reports with
`scripts/test262-merge.ts`, which refuses a missing, repeated or overlapping quarter,
into the same complete report a full run writes, and retains it for fourteen days.
The shard jobs restore the standards lane's native cache line without saving their
own, because that lane prepares the same eval-enabled runtime, and use every runner
core instead of the default half. For push-triggered runs the report job maintains
one open issue named `Automated Test262 regressions` that lists every current
regression. It closes the issue after the next regression-free run and never
reopens a closed one: a later regression opens a new issue. It also commits
`scripts/test262.json` when the complete report has no regressions and newly passing
tests, as long as the tested revision is still `main`. Regressions are never accepted
into the baseline. Manually dispatched runs check the existing baseline without
changing it or touching the issue.

A run is named after the commit it tested, because a run started after CI records the
`main` of that moment as its head, and the report job annotates it with the regression
and improvement counts. `npm run ci:status -- <sha>` uses both to report a pushed
commit's push runs, Test262 included, in one view.
If a required run was cancelled or skipped, the commit's coverage is incomplete.

## Worker budgets

Use `npm run test:check -- --workers 4` to set a total allocation, or set
`MALIGATOR_WORKERS=4` for focused commands. The default is half the
CPUs reported by `os.availableParallelism()`, with a minimum of one; explicit
allocations are capped at the available CPUs. `--workers` overrides the environment
default for the gate. Plans and reports record the effective budget and each stage's
test workers, child, shared and preparation build jobs.

Unit Vitest uses up to the full test-worker budget. Build-heavy native selections
run one test process per two workers, rounded up, and divide the build jobs evenly
between them: a four-worker selection runs two test processes with two build jobs
each, while one selected file can use all four build jobs. A job the division leaves
over goes to a pool the processes share, so a three-worker macOS runner runs two test
processes with one build job each, and a batch of compiles takes the third job while
it is free. A batch never waits for a shared job, and global preparation uses the
full budget before any test process starts. This keeps the process that owns a
shared runtime build from compiling on one core while every other core waits on its
artifact lock. A macOS sanitizer remainder shard that restores neither a shared
nor a job snapshot passes `--sanitizer-workers 1` and keeps every build job in its
one test process.
Native global setup and Test262 runtime preparation can use the full budget.
Serial WPT and self-hosted checks can also use the full build
allocation. Cargo compiles Rust tests before running the Rust test pool.
Native global setup prepares the shared eval compiler and default harness runtime
before timed fixture builds. It prepares both the ordinary runtime and the
`MAL_PERF_STATS=1` variant so a test can enable counters regardless of shard
composition. If the lane already enables counters, setup prepares the instrumented
variant once. The smoke lane skips native prewarming.
`MAL_BUILD_JOBS` and `CARGO_BUILD_JOBS` can lower a build pool further; neither can
raise it above the inherited allocation. Resource controls survive canonical
environment cleaning without retaining ambient runtime modes.

The allocation limits managed test and build pools; CPU affinity and quotas remain
operating-system limits. Changing worker counts does not change
artifact identities or permit reuse of previous test verdicts.

## Reports

Each test-suite execution prints a retained machine-readable report at
`.cache/mal-build/test-suite/runs/<run-id>/report.json`. In-progress reports are updated
in that run directory; completed reports are retained across subsequent runs. The
latest report is also published atomically at `report-<tier>[-<lane>].json` for discovery.
Native-remainder runs use `report-full-native-remainder[-<lane>].json` so they never
replace the latest complete full-gate report.
Reports record the Git revision, dirty state, a content digest of tracked and
non-ignored untracked files, host/Node/compiler versions, exact selection, completion,
and verdict. The source is captured before and after execution; changed content
returns a failure and cannot establish acceptance. Git checkout roots are required.
Reports record exact stage wall times,
exit status, and native fixture spans for frontend work, C/Rust artifacts, generated
objects, linking, and execution, including cache hit/miss counts and the 20 slowest
spans. Vitest forks write process-local JSONL while running, so telemetry does not
serialize the native suite; reports count the contributing processes explicitly.
Test verdicts and program output are still always recomputed. Test262 build work and
materialized runners live under `<shared-cache>/work/test262`; repository `.cache`
contains reports and retained failure evidence only. Native fixture, WPT, and
self-hosted gate materializations likewise use process-scoped shared-cache work roots.

Generated-object telemetry records each generated C unit and driver independently:
source bytes, compile wall and CPU time, peak compiler RSS when the host exposes it,
object bytes, and shared-cache hit or miss. The enclosing native phases report the
parallel C-to-object wall time and final-link wall time separately; a cache hit has no
compile-resource sample rather than attributing cached work to the current build.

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
that requires normal and GC-stress execution on the compiled and interpreted
backends; it is not part of the routine full gate. `test:full:report` completes
every full-gate stage even if an earlier stage fails. Test262 writes
dimension-specific strict, sloppy, and combined reports under
`.cache/mal-build/test262*/`.

`npm run test262:prepare` publishes the pinned corpus under
`<shared-cache>/test262-corpora/<revision>` and its parsed metadata in the shared
artifact store. All Maligator checkouts using that revision share the corpus;
metadata reuse also requires matching parser code, YAML dependency contents, and
index format. The index contains source digests and frontmatter, with no test
results or source-text copies. Workers load and verify only their assigned batches.
Every selected test still executes on every run. Modified corpus snapshots are
rejected, and an existing snapshot is never reset underneath another reader.
The normal cache lease and pruning rules protect these inputs during execution.

Canonical report commands remove ambient runtime overrides from `MAL_*` and
`T262_*`, plus `WPT_ROOT`, Node injection, sanitizer, allocator and dynamic-loader
dimensions before starting. Resource allocations remain: `MALIGATOR_WORKERS`,
`MAL_BUILD_JOBS`, `MAL_SANITIZER_WORKERS`, Cargo and other worker-pool limits.
Test262 also preserves `T262_COMPILE_WORKERS` and `T262_OBJCACHE`.
Partial selections cache their compiled batch objects by default. A
complete corpus defaults to bounded per-worker scratch because retaining both
strict and sloppy object sets can consume tens of GiB while the command is active;
set `T262_OBJCACHE=1` explicitly to retain them when sufficient disk is available.
After each partial pass, Maligator trims that strictness/backend object-cache
dimension to 1 GiB by least-recent use, removing an object's manifest and bytes
as one entry. ProgramImages remain in their independently bounded compiler-generation
cache.
Explicit toolchain overrides such as `CC`, `CFLAGS`, and `RUSTFLAGS` remain
supported and are part of native cache identity. Use explicit `--backend` and
`--mode` arguments when requesting non-default Test262 dimensions.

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
independent 20-minute and six-minute deadlines. Batch process deadlines include
the per-test budgets and a fixed shutdown allowance.

Harness files execute in order as separate global scripts in the test's realm before
the test is instantiated. Their declarations and directives do not become part of
the test's source or module scope. This contract is the same for compiled,
interpreted, wire, cached-batch, and single-test fallback execution.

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
sets its `[[CanBlock]]` to false. Skipped tests carry their reason in `skips`, and
combined skips remain visible in the total inventory. The site's percentage is
`PASSED / (PASSED + FAILED + SKIPPED)`; it does not remove skips from the denominator.
An ordinary check exits nonzero for regressions from previously passing files;
known baseline failures can therefore coexist with a successful gate.

Pure runner contracts run in the unit lane. The native runner integration contract
is full-only and can be selected with
`npm run test:unit:full-only -- --run tests/test262-execution.test.ts`.

## Full standards policy

The full gate uses these deliberately non-Cartesian standards dimensions:

| Selection                   | Backend  | Runtime mode                      |
| --------------------------- | -------- | --------------------------------- |
| Complete Test262 corpus     | Compiled | Normal                            |
| GC high-risk strict/default | Wire     | `MAL_GC_STRESS=1 MAL_GC_VERIFY=1` |
| GC sloppy eval/environment  | Wire     | `MAL_GC_STRESS=1 MAL_GC_VERIFY=1` |
| Complete curated WPT set    | Compiled | Normal                            |
| WPT smoke cross-section     | Wire     | `MAL_GC_STRESS=1 MAL_GC_VERIFY=1` |

Wire executions cache compiler artifacts but always execute every selected test
in a fork-isolated standard runtime. The full gate additionally runs the macOS leak
audit. Native sanitizer coverage is already part of the disjoint smoke/check/full
partition. "Full WPT" means every test in the pinned server-runtime curated corpus,
not the complete browser WPT repository.

The Test262 GC dimensions preserve collection at every gated safepoint in the
selected program. While that program invokes runtime compilation, the self-hosted
compiler uses `MAL_EVAL_GC_STRESS_INTERVAL=1000`; native fixtures inherit the same
cadence from the harness `STRESS_ENV`, and the dedicated native root-safety test
uses it too. This avoids thousands of full heap verifications per eval without
weakening stress once the generated entry starts executing.

A process grants at most two GC helper threads at once, fewer on a host with fewer
spare CPUs. `MAL_GC_HELPERS=N` lowers that bound, and `0` leaves all marking to the
collecting thread. The harness `STRESS_ENV` sets `MAL_GC_HELPERS=1`: one helper still
marks beside the collecting thread and the mutator, while a binary that collects at
every safepoint leaves the rest of a shared runner to the tests beside it. Races among
several helpers stay with unstressed runs, including the GC suite's helper fixtures,
which Extended CI also runs under ThreadSanitizer.

Test262 stores one integrity-checked, backend-neutral ProgramImage for each
source, corpus revision, strictness, semantic configuration, and compiler identity.
Compiled batches emit native C from that artifact; wire runs derive MALW from the
same artifact and use the shared runtime-image store. A warm run therefore skips
parsing, semantic analysis, optimization, and lowering without caching a test
verdict or execution output. Corrupt or stale artifacts are removed and rebuilt.

The Test262 GC spine is risk-based rather than a second semantic regression pass.
Its manifest names async/suspended frames, iterator cleanup, eval/private/super
environments, realm wrappers, detachable/resizable backing stores, weak and
finalization edges, re-entrant callbacks, and Rust-backed RegExp/Intl/Temporal
handles. Default cases run once under strict parsing; a separate three-case sloppy
manifest pays for the second frontend only where eval/environment semantics differ.
The broader smoke+check stress matrix remains available on demand as
`npm run test262:gc:broad`; run it after changing the collector or root contracts
and before deliberately revising the spine.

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

Unit and native discovery are recursive. New `selfhost-*-check.ts` and
`eval-*-check.ts` scripts must be registered in `scripts/test-suite.ts`; suite
startup fails when one is present but unregistered, so a full-gate check cannot
be added silently. Test262 manifests reject empty or unknown selections. WPT
expectations and the committed fixture tree are validated against the complete
curated manifest before partial selections are applied.

## Supervisor integration

`npm run selfhost:cli` builds and exercises the packaged compiler outside the
checkout with Node absent from its PATH. It covers build/cache restoration, run,
dev replacement, application tests and native worker packaging. For focused
supervisor checks against an explicitly selected existing binary, use
`npm run selfhost:cli -- --cli /absolute/path/maligator --supervisor-only`.
This skips the bootstrap and production build checks. It exercises toolchain-free
run and dev with locked primordials, and uses the native tools for the mutable
runner. It checks served dev revisions, last-good behavior, cached test-watch reruns,
failed-file selection and concurrent isolated tests. It prints the selected binary's digest
and saves command/watch evidence under `.cache/selfhost-cli/<pid>`; the caller
must establish which source produced that binary.

Use `npm run selfhost:cli -- --cli /absolute/path/maligator --large-inputs-only`
for the large-input matrix. It exercises source and UTF-8 data reads, development
and production builds, toolchain-free run and test, dev and test-watch edits,
cache restoration, profiles and streamed C output. The normal packaged-CLI check
includes this matrix and uses native tools for the Express scenario with mutable
primordials. Subprocesses and readiness checks have deadlines. Reports record the
size and digest of temporary C dumps.

## Diagnostic artifacts

Keep run evidence in a task-scoped directory under `.cache/`. Remove disposable
builds and superseded outputs after review; retain only evidence supporting a result
or an unresolved failure. Commit reusable fixtures and tools, not raw profiles,
experiment journals, or historical timing snapshots.

The repository's Vitest and sanitizer wrappers own one temporary directory per
invocation and remove it on success, failure, or handled interruption. Locally it lives
under `test-tmp/` in the Maligator cache base directory, beside the layout generations
`cache clear --all` removes, so a crashed run leaves its scratch in one known place; on
CI it uses the runner's temporary directory. Fixtures stay outside every project so
module resolution cannot reach the repository's `package.json` or `node_modules`. Use `--keep-artifacts` to retain generated
sources and binaries for diagnosis; the runner prints the path.
Reports and the shared build cache remain outside that disposable directory.

Each native test file owns nested scratch for temporary files and default harness
outputs. Cleanup runs after that file's teardown, so completed files do not accumulate
storage throughout a shard. `--keep-artifacts` retains these directories too.
Artifact stores inside the runner's temporary directory check staged bytes against a
per-store limit before writing. Set `MAL_TEST_CACHE_MAX_BYTES` to change the default
4 GiB limit for fixtures that build larger caches. The shared build cache has its own
maintenance budget.

## Cache ownership

Maligator bounds its shared user-cache artifacts without touching project source,
committed baselines, or user output. Shared Test262 snapshots are rebuildable cache
entries; pruning retains the two most recently used corpus revisions.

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

Maintenance runs beside other commands, including long-running `dev` and `run`
processes in other projects. It never removes an entry used in the last hour (ten
minutes on a nearly full volume) or scratch that belongs to a running process, and a
read that races removal before it pins a path sees a cache miss. Artifact-store blobs,
frontend images, and worker manifests live in versioned directories outside older
sweepers' managed families. Publication pins keep a manifest and its backing files
available to a concurrent sweep until its next inventory. Development rebuilds keep
the last good generation pinned until it is replaced and its application has stopped.
Generations that share a path keep its pin until the last consumer has stopped. Test
sessions release pins after closing the images they retire. Other commands hold
paths through process exit so a linker or runner can still open them.
Linked binaries use a shorter recency window: each native test links its own, about 100 MB, and a source change makes a
tree's earlier ones unreachable, so maintenance evicts them least recently used first,
before other actions, once they have been unused for two minutes. Rerunning a test
file soon after keeps its binaries; relinking one costs about half a second. A process
removes its own scratch, such as the development runners it links under
`work/local-runner/<pid>-…`, when it exits or a termination signal ends it. Scratch
left behind by a killed or crashed process is removed by every maintenance run and
prune, regardless of the budget. The sweep also reclaims temporary publication files
left by finished publishers. The linker's ThinLTO cache and
[Zig's local cross-build cache](native-builds.md#cache-layout) are managed families.
Zig's local outputs are eligible when no cross build holds their lease.

Inspect usage, the budget and the last maintenance with `maligator cache status`;
preview or apply reclamation with `maligator cache prune --dry-run` and
`maligator cache prune`. Explicit prune targets the budget's prune-back size and
normally considers entries unused for at least one day. Above twice the target it
applies the per-family retention floors immediately, which prevents a burst of
content-addressed artifacts from filling the disk. Eligible Rust work and Rust library
artifacts are pruned after compiler work and other action artifacts, so stable Cargo
products survive when the target can be met from shorter-lived entries. Use
`--max-gb`, `--min-age-days`, and `--verbose` to tune or audit an explicit prune.

Build, test, standards, benchmark, and quality commands hold process leases, which
`maligator cache status` lists. Stale lease files are removed only after confirming
their process is gone, and test verdicts are never cached. Cache hits touch their
artifact directory so retention follows actual reuse. `maligator cache clear --all`
removes every Maligator cache-layout generation, refuses to run while a command holds
a lease, and retains no readers for old formats.
WPT removes its per-run native scratch tree on exit; pass
`--keep-artifacts` only when debugging generated sources or binaries.

## Differential fuzzing

The [nightly workflow](../.github/workflows/fuzz.yml) replays open fuzz issues
while it compares deterministic JavaScript programs under Node and a production
Maligator build. A different value, or a production build or run that fails where Node
completes, triggers production interpreted and development builds that classify
it. Each case records labeled values and the configurations that agree. The
workflow keeps the observations and incomplete stages in its artifacts.
A crash signal in a production build or run is a finding like a different value.
SIGKILL, SIGTERM, SIGINT and SIGHUP come from the runner, such as the OOM killer,
so they count as infrastructure.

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
runs in the interpreter. Other cases also time the hot loop before and after the
transition. A short pass records the original observations. Node calibrates each phase toward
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
  records, a short bounded loop and a nested helper call, enough to cross Core's
  inline limit. Half the time some of these statements instead call distinct small
  helpers that Core inlines one by one, and at the largest sizes their inlines pass
  Core's per-caller budget for generated code. Independently, half the time the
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
  literal shapes than Core inlines candidates for or a cache row keeps layouts of;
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
a third of cases keep a single operation for the same reason. Newer forms come from
choices drawn after all others: half the time they replace the first operation's
innermost read context, the innermost read context of each operation after it, the
call path or the consumer, but only when that isn't plain, so the plain shares stay as
they were. A read that draws a context can nest up to three more around it, each less
likely than the last, unless its operation depends on its receiver or frame. A shape
such as `read in try-finally inside class-method` names the layers from the operation
outward. The work stays under the slowdown bars on its own, so a slowdown points at
the operation or its shape. Reduction drops the operations, shape choices, nesting
layers, helper calls and mixed representations a disagreement or slowdown doesn't
need, and shrinks scaffolding and receiver sites to the smallest size that still shows
it. Issue titles and signatures name every operation that remains. Plain
single-operation findings keep the signatures of cases filed before shapes existed;
any other shape adds its label to the signature and to the issue title.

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

Run the replay command in the issue from a trusted checkout with full main
history. It regenerates and checks the recorded source. Performance replays
use `--perf --iterations BEFORE,AFTER` to confirm at the original loop counts.
A manual dispatch accepts `scope`, `cases`, `seed_base` and `dry_run`. The
default `discover` scope only looks for new cases and closes nothing; `full`
also replays open issues and checks CLI replay across configurations. Replay
installs the native toolchain only when an issue is open. Each batch builds its selected
eval runtime configurations before starting the case budget. Discovery groups cases that
need the same eval runtime on one shard and fills the remaining capacity with ordinary
cases. The summary lists cases
the batch deadline cut short. Engine timeouts still fail the batch or produce findings.
Keep dry run enabled
to preview issue decisions. The summary shows family coverage and
the largest measurable screen ratios. Each shard's JSONL artifact retains
the case seed, build times, phase timings and confirmation samples.

### Build cache edits

Run the edit lane to check cache invalidation across deterministic changes to a
mixed ESM, CommonJS, and TypeScript project.

```sh
npm run fuzz -- edits --seed 42
npm run fuzz -- edits --cases 300 --minutes 60
```

Each step builds through a retained frontend session and through a fresh session
with an empty cache. A new compiler process also opens the warm cache periodically.
The lane compares wire bytes, the ordered runtime artifacts, and diagnostics.
It also builds each step natively through the retained session and with an empty
cache, and reports the first emitted C translation unit that differs. The native
render store (`MAL_NATIVE_RENDER_STORE`) gets its own arm: each step keys and emits
the program with a store that earlier steps filled, in this process and
periodically in a new one, damages the newest segment on the damaged-record edits,
and compares every unit with the same image emitted without the store.
It runs successful builds through the development wire runner and compares their
output and exit status. The lane builds the runner once, or uses the existing
development wire runner passed to `--wire-runner PATH`.

The edits cover module and package resolution, changes to shared bindings and
closures, top-level suspension, lazy built-in loading, source locations, errors,
and damaged cache records. An upgrade changes the frontend identity used by the
image caches. The lane also changes a custom TypeScript stripper's output while
its input file stays unchanged. The focused unit test exercises the frontend
comparisons without starting the native runner.

The output directory under `.cache/fuzz` contains a JSONL record per seed and a
summary. A batch increments the seed after each sequence and stops at the first
limit it reaches. Use the replay command in a finding to run its reduced list of
edit steps. Use `--steps 0` to build the initial project by itself.

## Manual Diagnostics

These investigation tools are intentionally not gates because they require a
fixture, answer an exploratory question, or analyze an existing cache:

```sh
node scripts/diff-compiled.ts tests/local/constant_fold.js --stress
node scripts/diff-script.ts tests/local/constant_fold.js --strict --stress
node scripts/test262-code-stats.ts --variant both --limit 30
node scripts/test262-failure-clusters.ts --report <variant-report.json>
```

`test262-failure-clusters` ranks the committed baseline's failures by directory,
feature and, given detailed variant reports, shared failure message. Use it to pick
correctness work instead of hand-maintained counts.

## Inventory captures

To see whether a local change alters the descriptor graph, capture every mode and
compare it with the recorded audit for the host target:

```sh
node scripts/primordial-inventory.ts --all .cache/primordial-inventory
node scripts/primordial-inventory-audit.ts --check .cache/primordial-inventory
```

A single mode or `--shard=INDEX/COUNT` replaces `--all` for a partial capture. A
complete capture on the catalog target (macOS ARM) regenerates the catalog as the
workflow does. Generation rejects captures whose source digest differs from the
checkout, so capture and regenerate before any other edit:

```sh
node scripts/generate-primordial-catalog.ts .cache/primordial-inventory
node scripts/generate-static-value-coverage.ts
npm run test:unit -- --run tests/primordial-catalog.test.ts
```

Generated C and program images embed catalog node indices, so generation keeps the
numbering of the checkout's committed catalog: new nodes take the next indices and a
removed node leaves an unavailable row, which generation counts. A refresh then
recompiles only the generated units that use what changed. `--renumber` numbers the
nodes without unavailable rows, which recompiles every generated unit once.

`configurations.json` keeps a separate audit per platform and architecture. Importing
a target's captures records its audit without regenerating the catalog, and keeps the
audits of other targets:

```sh
node scripts/primordial-inventory-audit.ts .cache/primordial-inventory
```
