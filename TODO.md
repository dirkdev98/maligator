# Maligator roadmap

This is the sole project roadmap. It contains unfinished work only; completed work
belongs in commits, tests, generated reports, and benchmark baselines.

Each task has one owning section. Correctness, rooting, resource safety and
compatibility remain requirements independently of optimization payoff.

## Current priorities

Choose performance work from a repeated consumer and a bounded mechanism. Use
existing diagnostics only as needed to select a candidate; a broad admission audit
is not a prerequisite to independent work.

- Reduce repeated compiler work and product-emission peak memory on Node and the
  rebuilt native compiler. On the frozen shape workload, compare the remaining
  static property reads with array and Map/Set operations after computed reads hit
  the shared property cache.
- Remove a leading runtime-owned stream, allocation, string or collector cost in a
  representative application.
- Extend native specialization only where a current method, field, cursor or
  callback consumer can repay the extra proof and generated-code work.
- Keep actor, GUI and constrained-target features on their own product track.

Inventory and coverage ledgers record proved behavior; pending cells do not by
themselves commit the project to optimizing every API.

## Verification workflow

- [ ] Check that nightly differential discovery shards finish within budget across
      engine configurations and cases that use temporary files or loopback HTTP.

- [ ] Extend runtime-gap coverage for a selected Intl, promise or weak-collection
      consumer, separating conversion, traversal and checksum cost. Preserve
      input-scaling coverage.

- [ ] Keep a loop-carried 64-bit BigInt unboxed between iterations in the
      `bigint-hash-consumer` FNV-1a loop instead of boxing the wrapped product on every
      back edge; that box is the loop's one allocation per byte, since `BigInt(byte)`
      comes from the small-BigInt cache. It needs a 64-bit BigInt representation for
      phis whose inputs are wrapping results. Wider `BigInt(int32)` leaves still box.

- [ ] Diagnose the macOS node-fs-watch timeout with bounded phase evidence separating
      compilation, event delivery and teardown. Preserve watcher behavior and report an
      unreproduced or runner-only failure explicitly.

- [ ] Share the last 81 of 466 eval overlay objects between the realms-disabled and
      product-defaults eval runtimes, which a macOS remainder shard rebakes one after
      the other. Those units reach the locked Array species shortcut in
      `builtin_array.h`; leaving it out of overlay units, as `vm_ops.h` does for its
      locked fast paths, shares all 466 (scratch preprocessing). Gate it on eval compile
      throughput under product defaults, as the `vm_ops.h` gate was (+0.16%
      instructions).

- [ ] Cut selfhost-cli-check's product CLI build: 22.5 of 48 min on a
      runtime-changing push, mostly a binary cache miss and about 16 min of ThinLTO
      link. Running the checks as jobs after a shared CLI artifact saves only about
      3 min for one more runner and two more cache lines.

- [ ] Stop rebaking the eval compiler on every primordial catalog refresh. It embeds
      the catalog, so a refresh-only commit still rebakes it (about 46 s locally) while
      the generated runtime units stay cached. Measure whether the compiler can read the
      catalog from the runtime image instead.

- [ ] Give known operations stable slots if their shifts start to cost rebuilds. A
      node that gains or loses locked callable status (1 of the 68 refreshes since
      11-01) shifts later known-operation indices; only program-image data embeds them.

- [ ] Keep cold CI sanitizer shards under 20 min. Balanced, they still run about 20 min
      of tests plus 2-6 min of preparation when their cache line is gone or the
      runtime changed. Each eval flavour then recompiles most runtime units (218 of 244
      with realms off) at about 85% of the build jobs, so parallel preparations
      recover little. A cold first preparation runs Cargo beside the runtime C compile
      and the eval-compiler bake on half of the 4 jobs: 123 to 103 s locally for UBSan
      default-eval. Cargo is then the long pole, 94-99 s on 2 jobs against 64-71 s on
      4, while the C side's 2 jobs idle from about 70 s. Only a jobserver that Cargo
      and the C lanes share could hand those jobs over. Otherwise add a fourth shard.

- [ ] Bound the C function the boxed fact contract of `tests/local/indexed-operand-facts.mjs`
      compiles to: one function of 4.0-4.7 MB, against 117-150 KB in the ordinary
      image. It takes 74 s under local UBSan, 137-645 s under CI ASan and up to 2.3 GB
      RSS. Find the lowering that multiplies it.

- [ ] Measure guarded arithmetic continuations, long-key hashing and cold FFI probes in
      full application and compiler workloads. Include Node and rebuilt native compiler
      costs, binding stub compilation/linking, peak memory and generated size. Require
      repeated matched savings beyond the focused runtime-gap and extraction cases.

# Compiler and Core IR

## Core IR contract

Core SSA is the only optimizing middle end for development, testing, interpreted
execution, native execution, and production builds. Internal formats use a hard
cut-over: schema changes invalidate cached artifacts rather than introducing adapters
or compatibility paths.

Core owns all multi-instruction optimization decisions and their proof obligations.
Target lowering may validate and consume Core decisions, while VM and C emission
perform only local lowering from explicit target metadata.

Prefer existing SSA, dataflow, effect and representation proofs. Extend analysis
only for a named consumer whose expected repeated saving can justify discovery,
invalidation, retained memory and emitted-code costs. An analysis contract needs a
bounded consumer follow-up and explicit cost evidence; it is not a runtime win.

## Native SSA storage

Choose native specialization by repeated consumer benefit and total cost. Preserve
mutable-callee fallback, coercion and exception order, publication, roots and polls.
Compare additional compiler/build time with absolute runtime savings over plausible
executions, measuring both compiler hosts.

- [ ] Try proven scalar argument/result transport through one existing frameless helper
      chain where conversions survive optimized C. Reuse entry representations and
      preserve effect-free restart. Stop if the C compiler already removes the traffic;
      otherwise require repeated-chain and compiler-workload savings that repay planning
      and native build cost.

- [ ] Distribute existing parts of one oversized native function across bounded
      translation units using a shared transfer-struct declaration. Keep only a cold-build
      improvement after link cost, peak memory, binary size and representative execution
      are included on both compiler hosts.

- [ ] Bound the self-hosted compiler's cost of splitter text recovery before designing
      emitted read/write and control metadata. On the frozen Node self-compile the
      splitter takes about 1.5 s in place: 51 oversized functions scan 29 MB of C in
      0.8 s, mostly tokenizing and hashing identifiers into frame-local maps, and the
      module-initialization attempts cost under 0.1 s. Interning identifiers in
      JavaScript and prefiltering frame names both failed to beat V8's own string
      hashing. Migrate renderer and splitter together only if removing that work pays on
      both hosts while preserving split semantics, build time and size.

- [ ] Finish remaining legality-affecting renderer selection in explicit native
      plans; capture-owner and String-transform strategies now persist and validate.
      Exact String comparison and concatenation operand proofs now select direct
      kernels through boxed storage as well as physical String locals.
      Rendering may choose C syntax; semantic
      assumptions, specialization admission, and ownership obligations belong in
      planning and must retain validated fallbacks. Deferring incoming root
      publication to a probe's collecting slow path stays renderer-local: eager
      publication is always legal, and the deferral follows fixed render-form
      rules over plan facts rather than a planning choice.
      Fast-entry `calleeTry` selection now consumes typed call overrides and
      declines guarded or unavailable targets without borrowing canonical proofs.
- [ ] Preserve helper-owned state, handlers, resume entries and source certificates when
      retiring native entry paths. Extend reachable-edge consumption only for a selected
      surviving entry that removes measured work, with negative coverage for shared record
      storage and generic continuations.

- [ ] Measure residual isolate-local lookup in the checked-in worker/Tinypool workload on
      macOS, then prototype one hot state family carried through an existing activation.
      Keep only a worker-runtime gain with stable size and single-isolate controls,
      preserving thread ownership and teardown.

- [ ] Prove mutator/marker ordering for captured slots, then compare relaxed mutator loads
      and release stores on Linux x64 closure and self-compile workloads. Preserve atomic
      layout/publication and retain only a runtime win with collector and Apple Silicon
      controls.

## Compiled native output

Use representative compiled workloads to locate executed dispatch, allocation,
property and collection costs. Keep field facts bounded and consumer-driven;
static generated-code size and helper counts do not establish runtime cost.

- [ ] Inline more of self-compile's class-method calls. Accessor programs without a
      named read and with at most one element read now expand at their class-cell sites,
      and a site right after the class-cell load of its method takes that load's guard;
      the others keep one shared copy, since expanding them too grew `__text` 1.35%
      without a larger self-compile gain. Cross-call offers rank across callers by a
      static estimate of how often each site runs: its caller's entries, propagated
      through the call graph, times its block frequency. Guarded offers still rank after
      every array-iteration and exact one; letting them compete under the estimate is
      untried, and a guarded constructor that merges its consumer's method guard must
      then stay ahead of that method's own offer. The estimate sees no getters, generator
      resumptions or method names with more than four defining classes, and it rates
      nested loops over static tables at module initialization above the loop a kernel
      runs: both dominance kernels run 1% to 2% more instructions with it. Its top 100
      self-compile call sites overlap 37% with the recorded ones, against 89% when the
      recorded caller entries replace the estimated ones, so caller heat still has room.
      In the 256-block dominance kernel the guarded calls that matter are medium
      bodies (`successorAt` 57 units, `successorCount` 47) or sit outside loops in their
      callees (`exitOf`, `CoreControlEdges.to`), where no guess is offered, and
      `checkedId` behind `coreBlockId` (cost 13, or 9 with its throw moved out of line)
      stays about 33k direct calls per iteration. Sites outside loops in callers the
      small-method gate excludes and names with more than four defining classes stay
      generic too. Guarded direct calls alone
      don't pay: `mal_vm_call_cached` already saves all but about 10 instructions per
      call, and converting 354M calls made self-compile 0.5% slower with 3.6% more code.
      Inlining saves 99 to 137 per call on small bodies. Exact calls whose inlined body
      adds no Core code now leave the caller's expansion slots available. Also counting a
      callee binding load only the call reads as removed made forwarders such as
      `coreBlockId` free, moved self-compile by less than its noise, and broke the
      embedded eval compiler under mutable primordials (`Unavailable primordial
      descriptor` while evaluating `build-config-error.ts`); the cause is not traced.
      Guarded inlines keep the fallback call.

- [ ] Carry the leased Int32Array kind and predecessor index through CFG calls.
      Keep the block-indexed dominance table and check the view's current extent.
      Prove the packed ordinary-edge row bound at construction and consume it
      in both full and leaf Array entries.

- [ ] Support typed-array element reads in guarded class accessors and leaf direct
      entries before converting Core's int32 columns. On the same Core store,
      changing only the opcode column to a preallocated `Int32Array` raised the
      kernel's opcode read from 115 to 259 retired instructions and the store's
      checked opcode read from 144 to 395. The class accessor misses on a typed
      receiver and the leaf entry falls back to the full method. Preserve the
      `undefined` result for an invalid index or detached buffer. Reprice the
      actual readers before measuring growth and frozen self-compile.

- [ ] Widen body entries to the functions still on the ordinary entry: more than four
      parameters, readers of `arguments` beyond its length, rest or `new.target` readers,
      generators, async functions, class constructors and functions that already have
      typed direct entries. A rest parameter needs the arguments in memory anyway, and
      Express's `debug(...args)` already defers its array, so a body entry would save it
      little.

- [ ] Trace the hot `this` reads outside the entry block and in methods with typed
      direct entries before widening receiver proofs. A receiver-checked body entry
      that carried the caller's class-cell proof through straight-line reads retired
      only 0.36% fewer frozen self-compile instructions: calls, object stores and
      control-flow joins end the proof, so it covered 11.2M of 213.3M ordinary-`this`
      guard evaluations. Preserve revalidation when frame entry services another fiber.

- [ ] Widen the guarded accessor reads. Expanded accessor bodies admit Int32 keys and
      compared Numbers only and leave other Numbers to the call, so an Int32 key needs no
      typed entry there; programs with a named read or two element reads stay out of
      line and still decode a boxed key. Trace where hot element keys lose their int32
      representation: in the frozen one-file self-compile, 286.5M of 293.1M argument-key
      hits carried an int32 tag, but no caller had a proven int32 key. Typed-array
      element reads still fall back to the call. A macro for the per-site guard and call
      would shorten the C the splitter parses.

- [ ] Let the inliner take the callees Express runs most. Refused, in executions of a
      measured 20k-request run: callees that read or write their closure environment
      (433k: `parseurl` 135k guarded, the `done` closure in `processParams` 126k),
      callees over the 16-block or 48-instruction limit (`trimPrefix` 102k), callees
      with loops outside callback consumers and closures created in the caller (351k),
      try/catch (`getPathname` 129k; copied into the router's `next()` it gained 0.1%
      parsed and cost 0.45% to 0.9% raw, cause unknown) and closures over the callee's
      own locals (30k). Copying loops into every call that ran saved 0.57% on Express,
      but nothing static shows which larger callers pay for the copy. A
      closure-environment prototype read through the admitted closure's `creation_env`
      and lost 1.14%: it missed the capture-values display the callee's own body reads
      in one load and kept closures allocated, so a repeat should read at the capture
      index or resolve module scopes statically. Inlining a constructor call drops the
      number fact of a field read after it.

- [ ] Cut the callee-saved register saves of compiled entries, the largest part of call
      entry and exit (1.6% of self-compile's retired instructions, 2.3% of Express's).
      Two mechanisms measured below a 1% bar: outlining cold regions (-0.66% and -0.36%,
      +2 MB), and the `preserve_none` convention on compiled entries (+0.46% and -0.59%),
      because callers then spill and reload every value live across a call (the
      self-compiler's id cursor `next` went from 135 to 188 stack loads) and runtime C
      calling compiled code saves all ten register pairs. `preserve_none` also needs
      clang 19 or later (no GCC or Wasm), and with ASan Apple clang 21 miscompiles an
      ordinary function that uses x19 as its stack base pointer and calls
      `preserve_none` code. Six more `preserve_most` store and array helpers left all
      375 callee-saved store instructions in raw Express's 60 hottest generated functions
      in place. The static store helper also gained a frame around its former tail call.
      Reduce the values live across calls in the callers themselves.

- [ ] Extend the String method chain's guarded direct form to the guarded String sites
      it still misses (43 of 287 on Express: span exclusions, method loads in another
      block, and loads with several uses).

- [ ] Rank specialization discovery by how often code runs. The limit is the program's
      generated-code budget, which the cross-call phase draws on first; it runs out
      before compiler work does, after about 70% of the opportunities on Express.
      Function scans weigh their static score by the call-frequency estimate, at most
      one more loop level, but a uniform weight for every scan measured about the
      same on self-compile: the gain comes from ranking loop plans above direct entries
      more than from the estimate. Ranking by score times estimated entries outright
      moved Array cursors out of drivers entered once with long loops and ran 2.5% more
      instructions, because entries miss trip counts and the estimate rates 332 of the
      1,163 functions recorded at 2^13 or more entries below 2: methods named `get` or
      `add` that more than four classes define, getters, visitors reached through
      closures. About 31% of the admitted generated code still sits in functions the
      recorded self-compile never enters.

- [ ] Port the callee-summary refinement of direct calls into Core. The pass that
      applied a known callee's effect summary to its call (`refine-direct-call-effects`)
      was deleted in the Core cutover (85a77e814) and never ported; its fact kind is
      still declared but nothing creates it, so every call with a known target still
      invalidates all memory facts. Measured upper bound if every call were transparent:
      0.49% of self-compile and 0.06% of Express; non-call barriers (constructor and
      literal `defineProperty`, boxed binary ops that may call `valueOf`, computed-key
      loads, stores that could hit a setter) lose about 3.7 times more facts.

- [ ] Keep an inlined method's number result unboxed into its caller. An inlined
      `this.x * 2.5 + this.y` on a class-known receiver boxes its result because the
      inlined body's result check ends the region before the caller's `s +=`; letting
      number-record regions admit class-slot fields by their class cell did not help,
      and sharing one class-receiver check across loads was neutral on self-compile
      (1,539 of 26,951 class sites reuse a check; most repeated receivers have a call
      in between that may run JavaScript).

- [ ] Keep specializations when inlining resolves their call. A sort whose array
      argument becomes a literal after inlining resolves to the builtin
      `Array.prototype.sort`, which takes no numeric comparator kernel, and an inlined
      copy of a function drops its `Object.values` snapshot. The self-compile has one
      such builtin sort with a callback, so no current workload pays for either yet.

- [ ] Sink a returned private record to the `await` an async generator's `return expr`
      performs. Scalar replacement only materializes at a `return`, so such a record
      is now allocated with its stores intact, and a returned field read stays boxed.

- [ ] Serve call sites with a different argument signature without boxing. Region
      selection gives each function one scalar entry, chosen by call weight, and counts
      a missing argument as boxed. For `function scale(values, k = 1)`, `scale(values, 2)`
      takes the unboxed entry while `scale(values)` boxes its arguments and result, and
      so does `f("1")` next to `f(1)`. Loops inside the callee stay unboxed on both
      entries, so the cost is per call. Count competing signatures in a self-compile
      and in Express before choosing between a second entry and passing a missing
      argument as `undefined`.

- [ ] Dispatch callbacks stored in fields or passed on over the functions that reach
      them. Publishing a function makes its parameters opaque, so middleware calls such
      as `fn(req, res, next)`, `this.matchers[i](path)` and `next()` take runtime
      dispatch, and so do the disabled `debug` closures a module cell holds: about 22
      calls per request in the in-process Express census, 8 of them `debug`.

- [ ] Recognize built-ins read through an alias, such as `var isArray = Array.isArray`,
      once a workload calls them in a hot path. A static cell proof that requires an
      initialized read and the same built-in at every visible write lets the existing
      lowering handle direct calls and `.call` receivers, but Express calls aliased
      built-ins only about 2 times per request (`Array.isArray` 1.6,
      `hasOwnProperty` 0.4), `src` has none, and the change showed no measurable win
      while growing the native self-compiler's `__TEXT` by 48 KiB.

- [ ] Test bounded method target sets for one repeated Core-store receiver using existing
      provenance, target caps and incremental summaries. Track relevant property/prototype
      writes and retain open fallbacks. Stop if exactness needs whole-heap flow; require
      changed downstream scalar/effect decisions and runtime savings that repay
      Node/native analysis and generated-C cost.

- [ ] Cache inherited getters for more than two receiver layouts. Own getters such as
      `debug.enabled` and `app.router` already hit their getter rows; `req.fresh` reads
      through four receiver shapes that share one prototype, and its two-layout row
      refills about 0.2 times per request. A layout-keyed inherited-getter row removes
      those refills, but on in-process Express the gain stayed within run noise
      (−644 instructions per request, standard error 676), so wait for a workload
      that reads inherited getters through many shapes. A class getter read at a site
      that sees two classes falls back to a full string-key lookup on every read
      (about 1,750 instructions against 166 at a monomorphic row): rare here
      (self-compile 20k reads, Express 0.4 per request), but a cliff.

- [ ] Bring a guarded method inlined in a loop to the hand-inlined level. For
      `points[i].weight()` with `weight() { return this.x * 2 }`, the guarded inline
      takes about 85 retired instructions per element and `s += points[i].x * 2`
      about 34, because the direct field read lets the whole loop run as a numeric
      region while the inlined method keeps its method check and boxed field read.
      A loop with an early `return` keeps a boxed accumulator even after inlining,
      since guarded loop versioning needs a single exit. Expose the guarded field read
      and Number result to the loop consumer first; Express has no such hot loop.

- [ ] Make the remaining operations that end Express's leaf fast paths leaf code:
      `indexOf` and RegExp calls, and crypto calls, and check whether the
      64-instruction leaf limit, which `isstats` now exceeds, is set right. Leaf
      `instanceof`, `in`, Number coercions, `charCodeAt` and `str[i]`
      cut Express's fast-path misses from 865,644 to 297,465 per 10k requests; leaf
      loops (capped at 128 iterations) made the header scanners succeed but cost about
      2,400 instructions per request, so loops stay out.

- [ ] Cut what Express pays around a guarded method call. The hit itself is within
      its guard (about 10 instructions) of an exact body-entry call. Over
      `mal_vm_call_cached` it saves about 16 instructions into a strict callee, as all
      of Express's hot hinted targets are, and about 39 into a sloppy one, which is why
      recorded targets saved twice as much per call. The method load costs more: a
      prototype-method hit at a compact site takes about 24 instructions more than an
      own-slot hit, mostly the call into `mal_vm_property_try_load_static_after_own_slot`.
      Raw in-process Express sends about 185 static loads per request out of line, but
      only about 17 are inherited methods that feed a guarded call, so an inline
      inherited check at guarded sites alone would save under 0.35%. A sloppy
      target's hit calls `mal_vm_callee_this` out of line, 14 instructions more than a
      strict hit, although the target is known to be sloppy. `debug(...)` through
      `require('debug')('router')` cells makes about 7 generic calls per request into
      a sloppy closure; a guess for the closure a required factory returns would guard
      them. `app.handle` is still guessed wrong (1.0 per request); adding functions
      stored by `obj.name = function` to name guesses fixes it but grew self-compile's
      generated C by 0.5%. Class-method guesses stay limited to loops and small
      methods: admitting them everywhere grew it by 2.6%. A 2x cross-call budget
      inlined the two busiest misses with no Express gain and cost 7.6% more code.

- [ ] Extend the guarded construct inline to the class shapes it still refuses. A
      method call on a derived instance whose body branches after `super()` isn't
      inlined, because the consumer proof needs one straight path. When two
      derived instances are alive at once in one loop iteration, one of their
      receivers is still allocated per iteration.

## Interpreted development images

`run`, `test` and `dev` interpret development images, so interpreter dispatch and
compilation both contribute to developer-loop latency.

- [ ] Hoist pure loop-invariant constants in interpreted development images using existing
      Core loop facts and valid intrinsic identities. Keep fewer dispatches only when
      interpreted JavaScript and development runs improve after compilation, frame size
      and zero-trip/handler behavior are included. Hoisting memory-free values out of
      for-of loops (non-canonical, with iterator-close control) is sound but slowed the
      compiled javascript-v2 records phase five-fold; find the lost native specialization
      before retrying.

- [ ] Confirm the process-level benefit of keeping the Express app shaped.
      Copying `unlock` at 64 occupied slots moves every method to the table.
      `settings` is property 74. One extra slot-buffer growth and a cached
      `router` getter retain 79 data slots and serve 16.2 shaped reads per
      request. The warmed loop fell 0.53%, but whole-process estimates fell
      0.08% and 0.19% against a 0.3% target. Keep the wide-function restriction
      and check self-compiler text size before integrating.

## World-knowledge ladder

| Level             | Available knowledge                                                                   | Intended result                                                             |
| ----------------- | ------------------------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| Universal         | Ordinary open JavaScript semantics                                                    | Local SSA, escape, representation, shape, and effect optimization           |
| Epoch-guarded     | A recorded identity, shape, or semantic condition remains valid for an epoch          | One guard, unchecked operations, and an explicit generic twin               |
| Proof-specialized | Local identity, consumer, escape, effect, or representation facts narrow an operation | Direct lowering, scalar replacement, and bounded materialization            |
| Authority-closed  | Primordials and host authority are locked although runtime source may remain open     | Primordial identities become invariants and mutation fallbacks disappear    |
| Source-closed     | All source and externally callable entry points are known                             | Whole-program reachability, cross-call specialization, and output reduction |

These levels are cumulative facts consumed by one optimizer, not separate pipelines.
Runtime eval may remove source closure without invalidating authority closure.

- [ ] Extend guarded primordial consumers beyond the current Object, Date, Math and
      primitive-conversion admissions.
      Constructions keep their loaded form because entry snapshots and typed array
      regions consume it. Preserve bounded producer and privacy proofs when carrying
      those consumers through a guarded join.
      A loop a numeric region can take keeps its own entry speculation;
      admitting `GUARD_SEMANTIC_EPOCH` as a region entry guard would let it use both.
      Remaining realm-enabled consumers need their own identity, conversion, allocation
      and error-realm proof. Keep existing captured-callee Math kernels unless shared
      guarding removes enough work to repay copied code.

## Performance diagnosis and admission

- [ ] Measure a guarded lookup of `super.leaf` using the current prototype of the
      getter's home object. Compare with a direct inherited read after reparenting
      the home object and after replacing the superclass accessor.

- [ ] Measure how much of a hot eval-created closure's call cost remains in bytecode
      dispatch and how much goes to reading caller bindings. Compare with a function
      built by `Function` and an equivalent source closure before specializing either
      path. Keep writes after closure creation, receiver coercion and throws observable.

- [ ] Use existing profiles and admission reports to trace leading sites in one selected
      application or compiler workload to the first blocking boundary. Stop with a bounded
      experiment, expected removed work, compile/build costs and a decisive acceptance
      criterion; do not require exhaustive diagnostics before independent work.

- [ ] Find optimizer policy changes that carry from `bench:policy`'s training set to
      self-compile. Three evolved rounds over javascript-v1, javascript-v2 and Express
      found one robust gain: v2's six array-callback inlines in `arraysPhase` share a
      caller's 192-unit budget, and ranking them by benefit instead of size admits the
      hot `.filter()` callback (-2.5%, now the default). Every budget raise that sped up
      v2 slowed held-out self-compile by 0.8% to 7.9%, mostly through the extra
      optimization work the compiler then does on its own source, and ranking local plans
      by benefit per code unit kept self-compile flat but displaced split cursors. The
      training programs have 1k to 38k live instructions against self-compile's 675k, so
      a larger non-compiler training program comes first. The website server's generated
      C never changed under these decisions, so it can't judge them; replace it with a
      held-out program that responds. To separate code quality from the policy's own
      compile work, also judge self-compile with the candidate compiler building the base
      compiler's source. Judge first: ranking exact inlines with closed target sets ahead
      of other offers cut Express by 0.29% and v2 by 0.38% on training, with v1 flat.

## Callback specialization

- [ ] Test whether bounded loop cloning removes enough remaining exact-callback invocation
      cost from a fixed numeric TypedArray reduction. Numeric argument and accumulator
      transport already exist. Preserve callback arguments, floating-point order and
      buffer invalidation. First bound the saving against a same-order indexed control;
      retain only if repeated execution repays analysis and generated-code growth.

- [ ] Close the remaining gap in inlined Array callback loops and indexed `for` loops.
      A unit-stride index bounded by an exact Array length has a uint32 final update.
      Array methods snapshot that length and test each element at the time of its visit.
      Numeric reductions can carry their accumulator unboxed. For captured reader arrays,
      measure the remaining indexed load and sum after guarded reader dispatch. Reload a
      replaceable bound and receiver after the call. Preserve ordinary comparison and
      string concatenation when inputs change type.
      Measure the remaining method-identity and receiver guards on the eight-element
      loops. For holey `map`, isolate result allocation and callback work after the
      combined element probe.

## Compiler throughput and analysis scalability

- [ ] Bound aggregate work and retained state for analysis extensions, including
      discovery, rejected candidates and nested queries, with conservative fallback on
      exhaustion. Add only counters needed to prove limits and require end-to-end evidence
      before narrowing indexes or growing caches.

- [ ] Update the remaining whole-program captured-slot walks from the program-flow log,
      as the numeric captured-cell proof does. `coreClosedCapturedValueSlots` (call-target
      cell sets) and generator fusion's privacy index still visit every function after
      any body edit, reusing only per-function scans. Neither shows as its own owner in
      the self-compile owner sample, so price them before changing them.

- [ ] Make the analyses behind `value-kind-observation-folding` and
      `fold-static-property-reads` cheaper. No check without an analysis skips their
      candidates: every equality, `!`, typeof comparison and property read needs value
      kinds or a static value to decide. On the full Node self-compile the first spends
      0.27 of its 0.66 s building conditional value kinds, 0.20 s on local value kinds
      and 0.05 s on loop ranges. The second spends 0.56 of its 0.63 s in static-value
      queries; on the shape input all but 8 of its 17,659 queries miss. Global and
      captured cell proofs are rebuilt after every edit: 36,879 times for 95,962 cell
      queries, about 0.3 s. Invalidating a cell only when one of its accessors changes
      keeps 309 of those proofs, because the function being optimized reads the cells
      it queries, so its own edits drop them. Keeping proofs that read no other
      function's uses, a primitive constant or a cell without a single writer, until a
      writer changes keeps 4,804 (0.03 s). Most rebuilt proofs are object cells that
      scan every reader's property reads; caching each reader's scan and read keys by
      its body version is the remaining lever there. A lazy block-parameter fixpoint
      in conditional value kinds saves only about 0.2% of shape compile.

- [ ] Make program-flow re-solves cost what their dirty functions change. On the full
      Node self-compile `discoverProgramValueKindObservations` spends 0.8 s in the
      program value-kind solves of the first two cross-call waves, which evaluate
      17,238 and 7,749 functions of about 11,600, and 0.15 s building loop ranges for
      relational comparisons. A call-target re-solve that analyzes two functions
      still costs about 70 ms, a twentieth of the initial 1.4 s solve: it copies the
      cell, writer and reader maps, rebuilds tracked cells and both call graphs from
      every function and walks every return SCC. Summaries and reachability add their
      own whole-program passes, and each value-kind solve rebuilds its dependency
      graph, SCCs and promise callbacks from every call site.

- [ ] Maintain the structural CFG across edits instead of rebuilding it. On the
      frozen Node self-compile, functions build about 143k ordinary and exceptional
      structural CFGs (about 0.9 s, plus 0.55 s of control flows), and the per-block
      successor and predecessor arrays are the largest group of scavenge survivors
      (2.2 of 12.3 GB sampled). Only 7.7% of CFG commits change edge arguments alone,
      so reuse needs editors that patch the adjacency, or a CSR adjacency they can
      patch; the adjacency arrays have about 160 readers.

- [ ] Keep Core function store columns in typed arrays. The columns are growable JS
      arrays that scavenges copy and promote: 1.3 of 12.3 GB sampled survivors on the
      frozen Node self-compile. The kernel caches column references, so growth needs
      resizable buffers or a rebinding step, and reads past a column's logical length
      must still return `undefined` where callers rely on it.

- [ ] Measure a single numeric discriminator per target instruction, deriving names
      for diagnostics and readers that need them. Storing both fields cut frozen
      self-compile instructions by 0.2%, below the 0.7% landing threshold.

- [ ] Shrink the largest function in the native build of
      `tests/local/native-root-planner.js`: one generated C function of about 4 MiB.
      The test's build sits near its 600 s hook budget on Linux CI runners. Measure
      the share of clang time that unit takes before splitting it.

## Iteration and loop regions

An existing iterator cursor is not, by itself, permission to delete its language
object. Retained loop experiments preserve effects, authoritative state and fallback.

- [ ] Isolate the remaining Set traversal cost by reusing a constructed Set across
      numeric walks. Preserve iteration order when deleting and reinserting the next
      member, and compare the mutation cost with the same walk over an untouched Set.

- [ ] Keep loops nested in `for...of`, `for...in` and `try` canonical where it pays. The
      body of a `for...of` sits inside the iterator-close handler, so a nested loop has
      handler edges and gets no induction or indexed-loop plan. Removing the handler is
      sound where Core proves a fresh, private Array, String, Map or Set under locked
      primordials, since such an iterator has no `return` to call; that cut a nested
      summing loop from 95 to 78 retired instructions per element in a development
      build. In production the non-canonical loop already ran a dense numeric region.
      A fresh private collection covered none of the loops in the JavaScript benchmarks
      or Express, which iterate parameters and fields. Covering those needs a guarded
      loop copy without the handler, so keep this for a workload whose nested loops gain
      from canonical analysis beyond what the dense region gives.

- [ ] Give a named function expression its fast entry. Its unused self-binding still
      emits `LOAD_CALLEE`, which the fast entry declines, so
      `globalThis.f = function f(a) { return a + 1; }` gets none while the anonymous
      form does. Drop the dead load in Core or read the callee in the fast entry,
      whichever keeps the entry ABI unchanged.

- [ ] Give reverse loops (`length - 1` down to `>= 0`, `while (i--)`) a guarded int32
      counter and proven indexed reads once a profile shows their checks cost
      something. Loops advanced on several back edges and bounded by `length` already
      get the indexed-loop plan, and simple reverse numeric loops an `i64` counted
      region. The hottest reverse loop in native self-compile makes 14 million checked
      reads, about 0.02% of its instructions at best, and Express runs about 0.4 such
      iterations per request.

- [ ] Bound one typed-store side-exit experiment to core-to-execution or optimizer-queue
      and the corresponding compiler loop. First establish removable executed cost; then
      preserve already-committed stores and continuation state without generic OSR.
      Require end-to-end native self-compile benefit, Node-host planning controls, and
      acceptable code, frame and build costs.

## Source closure and generated-code profitability

- [ ] Attribute the packaged CLI's native text by compiler phase. Measure whether
      interpreting cold compiler code reduces the npm tarball and installed size
      while preserving common CLI and native self-compile performance.

- [ ] Identify one residual bytecode or metadata payload removable by the existing closure
      certificate in closed compiled app-batch/JavaScript images. Stop if required
      fallback or loader entries account for it. Preserve generic, interpreted, callback
      and debug paths, and require lower binary/build cost without new whole-program
      analysis or disproportionate compilation.

- [ ] Keep the env-only `process` installer when code checks `typeof process`.
      `readsOnlyProcessEnv` in the linker accepts only `process.env` reads, so a guard
      such as `typeof process !== "undefined" && process.env.X` installs the full
      `process` object. The env-only installer saves 133 KB on the website server. No
      current workload has only this guard; Express needs the full object anyway. Fix
      it when a program hits it.

- [ ] Cut the collector's per-cell costs that type information cannot reach. Earlier
      profiles put GC at 5.7% of native self-compile's instructions and 5.3% of raw
      in-process Express's. With concurrent marking and deferred-owner prefetch, a
      complete deferred sweep costs about 406 instructions per owner on the frozen
      full compiler and 280 on Express. RAW releases inside callbacks account for
      about 0.31% and 0.33% of process instructions respectively. Batching only those
      frees has little headroom. Express deferred about 441k objects and 30 arrays
      in 100k requests. The compiler deferred 16.4M Sets and 4.5M Maps.
      GC-managed Map and Set descriptors kept hash probes and small size classes
      intact and rooted live iterator storage. The full compiler changed -0.12% in
      retired instructions and raw Express +0.14% across three pairs each.
      Deferred owners fell from 45.9M to 27.1M. Set operations used 1.93% more
      instructions across nine pairs. The compiler stats-only pair spent 50.1%
      more time in GC pauses.
      Measure the full cost of allocating and finalizing Express object slots before
      changing their ownership. Distinguish array-buffer teardown from RAW release.
      A cross-block prefetch queue also missed on Express. On the separate frozen
      one-file workload, 75% of Maps and 83% of Sets held at most one entry. A tagged
      inline singleton cut deferred owners from 3.88M to 1.82M, but slowed Map and Set
      operations by 3% to 6% and raised total GC pause time.
      Object literals with conditional spreads start with one slot even when their
      maximum size is known. Some array literals grow beyond their initial length.
      Nearly every growing object site has a stable final size, but 98% of Express's
      grows come from its fake request and response objects. A real HTTP server builds
      these natively. Measure reservation there. Self-compile would gain about 0.18%
      from site-based object sizing. Array, Map and Set sizes depend on input.
      About 98% of card barriers see a young owner. Arrays that have never held a heap
      value now skip their element vectors during marking. Root scanning retains shape
      transition keys. The ordinary object tracer also visits shape keys per object, while
      the concurrent reader skips them. Earlier estimates put type-driven pretenuring,
      pointer-free layouts and barrier elision individually below 0.3%.

- [ ] Keep source built-ins from spending the application's transform budgets.
      Cross-call and specialization budgets are program-wide, so a large source
      built-in competes with the application for them. Importing `node:http2` into
      `tests/local/local-class-members.mjs` raises the cross-call candidates from 35
      to 265, and `counters` loses all three guarded method inlines to
      `generated-code-cost`. Rank candidates in an on-demand provider below the
      application's loops, or give provider modules their own budget, and measure
      on a real HTTP/2 client.

## Compiler infrastructure

- [ ] Shorten cold eval builds and cover the remaining runtime variants in native CI.
      Measure eval component preparation separately from fixture compilation. Extend
      declarations to CLI subprocesses with their own configurations, and to
      wire-only, profiling, and production builds. Measure restore size and time
      before sharing variants that only a non-owner shard publishes.

- [ ] Remove aggregate transport-size ceilings from root-compiler requests,
      dependency metadata, diagnostics, and thrown values. Preserve structured
      clone semantics, error identity, source validation, and cancellation while
      keeping queue reservations for backpressure.

- [ ] Extend the shared bytecode-operation and builtin descriptors to generate operand
      schemas, lowering completeness, effects, representation constraints, safepoint
      policy, and GC declarations. Adding an operation must not leave compiler, wire,
      native-C, interpreter, or runtime contracts inconsistent. Callback invocation
      semantics are owned by the callback work above, not a second descriptor set.

## Compiler measurement and diagnostics

- [ ] Fill accounting gaps for the selected optimization in existing reports: ordinary
      application time, Node/native compilation, C/link cost, peak memory and emitted
      size. Retain frozen inputs, identities, raw pairs and parity; keep profiled
      attribution separate from acceptance timings.

- [ ] Make existing source/compiler remarks identify the final admitted entry or decline
      reason needed by a selected investigation, including stripped-artifact sidecars
      where necessary. Keep remarks consistent with emission and distinguish static
      opportunities from executed or sampled counts.

- [ ] Keep self-compile's `--profile=compiler` reports below V8's string limit for
      readers. `summary.json` (458 MB) and `compiler.json` (340 MB) are written in
      chunks, but a reader that parses either whole is at 85% and 63% of the limit;
      write them as JSON Lines or drop the decisions repeated per finding. The
      compile-cache codec (src/compiler-profile-codec.ts) still stores every site's
      strings and chain in full, about 250 MB per self-compile profile image; intern
      them as the metadata sidecar does.

- [ ] Keep loop regions in `--profile=compiler` builds, or mark the census where they
      are off. The compiler-mode profile build plans no typed string loop regions, so
      its census reported 75 per-character reads and no region entries per Express
      request for header scanners that the production build already runs as typed
      loops, and pointed at the wrong fix.

- [ ] bench:size: surface a fixture's linker error instead of ENOENT from the
      link-map replay in scripts/binary-size.ts. Its forbidden-component check fails on
      main: serve, fetch and http-bare retain node_async_hooks.o
      (mal_async_define_resource_class, through timers and immediates), and express
      retains Rust backtrace and ring.

## Compiler acceptance policy

Start with an exercised consumer, the work a candidate removes, and a bounded pilot.
Stop when there is no admitted site, a decisive negative upper bound, or no plausible
repayment of added compilation and native-build cost. Focused correctness coverage
and repeated ordinary execution establish acceptance; profiles and simpler generated
C explain mechanisms rather than proving a speedup.

Compare complete application savings, Node/native compiler cost, downstream C/link
cost, peak memory and generated size. Extra compilation can be worthwhile when the
intended workload runs enough to repay its measured absolute cost; state that
breakeven assumption. Pure compiler-throughput work needs lower end-to-end time or
memory with preserved behavior, without a separate application speedup. Runtime
kernels need their owning semantic and lifetime proofs, not an invented Core change.

For throughput-only compiler refactors, preserve emitted C and runtime wire where
those outputs are in scope. Intentional optimizations can change generated output,
but Node/native hosts must agree within each checkpoint and observable behavior must
agree across checkpoints. Include discovery, rejected candidates, invalidation and
retained analysis state in compiler cost. Keep controls and unfavorable results;
record material memory, pause, size and build tradeoffs explicitly.

Preserve mutable/locked primordial, strict/sloppy, eval, Realm, suspension, OOM,
exception, rooting and mixed-execution contracts at their owning layer. Follow
[AGENTS.md](AGENTS.md), [testing](docs/testing.md) and
[benchmarking](docs/benchmarking.md) for focused checks, matched measurements and CI
acceptance. Baseline replacement remains an explicit action. Keep detailed evidence
and rejected experiment history outside this roadmap.

## Lint rules

`packages/lint-rules` reports costs the compiler cannot remove without changing what
the program observes; each rule's native example proves its cost.

- [ ] Find a lint rule for length-preallocated arrays that keep holes. Filling
      `new Array(n)` or `arr.length = n` in order stays dense and costs nothing, while
      one retained hole adds about 8% to `for...of`; `unicorn/no-new-array` reports
      the ordered fills too, 113 of them in this repository.

# Runtime safety and allocation

- [ ] Complete recoverable allocation failure for CELL, RAW, LOS, GC-internal,
      runtime-helper, and direct-native allocations. OOM must remain catchable without
      corruption, lost roots, recursive failure, or partial observable objects.

- [ ] Prototype GC-managed register/argument storage for suspended compiled generators in
      the JavaScript async workload. Preserve creation-time roots, resume/return/finally
      and OOM behavior, and retain only lower total allocation/finalization cost without
      worse pause, live-memory or build costs.

- [ ] Measure nonescaping mapped arguments with mutable primordials. Missing
      indices can resolve inherited accessors, and a replaced `Object.hasOwn` can
      retain the object. Price those guards against ordinary materialization.

- [ ] Prototype dense default indices for escaping unmapped arguments, with
      descriptor/delete transitions to ordinary properties. Preserve key order,
      freeze/seal and mapped aliases; require a checked-in repeated-call consumer to
      improve after memory and fallback costs, using call-arguments-escape as the
      mechanism control.

- [ ] Add explicit locale subsetting with deterministic configuration, cache identity and
      missing-data behavior. Measure residual locale-dependent bytes after existing
      service selection before choosing the provider implementation; do not claim savings
      from locale-independent tables.

# Strings and text

Keep content parity, physical encoding, allocation traffic, and retained memory
distinct when measuring text work.

## Focused performance work

- [ ] Pull 64-byte transfers across a worker port clearly ahead of Bun. Compiled,
      one million take 0.49 s worker to main and 0.53 s main to worker, against
      Bun's 0.52 s both ways and Node's 0.80 s. The receiver keeps up and spends its
      slack in the reactor's spin before parking. Profiles put the remaining cost in
      per-message serialization, the shared channel refcount line and the
      allocator's cross-thread free of the moved buffer. One million numbers take
      0.20 s (Bun 0.30 s) at 6 MB peak RSS. Darwin's adaptive unfair lock cut four
      million numbers from 0.86 to 0.64 s, but the poster then outran its receiver
      to 138 MB, so a cheaper announce needs backpressure on cheap messages first.

- [ ] Profile the remaining gap on public semver parsing. Strict x-ranges,
      comparators and hyphen ranges have complete plans. Loose forms use the
      general engine when the first ordered path cannot settle the captures.
      Version and range parsing saves 3% to 5%. Strict version parsing alone
      runs at 2.4x Node's instructions. An isolated one-capture route hit costs about
      1,297 instructions against Node's 789 and Bun's 641 after writing capture
      strings directly into the result. Profile the matcher and result property reads.

- [ ] Reuse one-unit strings above 0xFF. `mal_intrinsic_code_unit` caches units up to
      0xFF only, so `str[i]`, `charAt`, `for...of` and the String iterator allocate a
      new string for every other BMP character, and a surrogate pair always allocates.
      No current workload reads non-Latin-1 text by character; the mixed-text pipeline
      uses `charCodeAt`. Take this up with one that does, and compare a small
      direct-mapped cache with interning.

- [ ] Resolve the record-route regressions before accepting pure String scan lowering.
      The current same-source ordering experiment rejects moving subject admission ahead
      of builder guards: admitted short copies slowed in every pair. Emission-off parser
      controls retain the fresh-path gain but show mixed complex-path costs. Measure
      repeated record/list/query routes with matched layout before changing admission.

- [ ] Reduce option reads and callback dispatch in the two-field form parser.
      `normalizeParseOptions` takes about 2.6k instructions per call against
      Node's 0.38k and Bun's 0.49k, about 1.5% of an in-process form request. Its
      21 absent options each cost about 33 instructions more than an own-slot
      hit, the `utils.isRegExp` brand call about 0.36k, and rereading an option
      with no call in between about 0.28k. Answering missing rows in the inline
      static probe saved 5% and slowed reads of present options by 10%. A shared
      guard needs the native read region to answer missing rows from one admitted
      shape and prototype, and region formation to span the interleaved
      `defaults` reads. The two merges still cost about 5.0k instructions
      against Node's 2.1k. The generated loop already inlines the reducer on
      ordinary key arrays. Measure the six empty side-channel calls there and
      the two capturing `maybeMap` callbacks in `parseValues`. On the loopback
      Express form route, also profile media-type parsing in `content-type` and
      `type-is` alongside `qs`: together the first two took 8% of main-thread
      samples, and `qs` took 10.5%.

- [ ] Measure media-type parsing on both sides of the Express JSON handler.
      `type-is` and `content-type` took 8.0% of running main-thread samples across
      the request and response, versus 1.5% for JSON.parse and JSON.stringify together.
      Isolate the repeated parses with the route's actual headers. Sending a small
      head and body from one buffer gained 1.6% over eight fixed-count JSON pairs
      and lost 4.3% over four timed pairs.

- [ ] Reduce the cost of reading a small request body on a real IncomingMessage.
      With eight POSTs in flight, raw-body takes about 19.5k instructions above an
      empty handler that also drains the body (Node 24.9k, Bun 25.8k; sequential
      19.4k, Node 22.4k, Bun 52.6k). By part, AsyncResource's bound callback takes
      about 3.9k (Node 2.2k, Bun 1.1k), iconv-lite's decoder 6.3k (Node 9.2k, Bun
      3.4k), and raw-body's listeners about 1.6k (Node 4.2k). Profile the work for other
      sockets between a form's socket read and its response becoming ready.
      Even with dispatch and the first body push in one turn, the slowest 1%
      waited a median 3.99 ms to start parsing while 33 other responses became
      ready at 50 connections. Eight alternating form pairs lost 1.15% throughput and
      retired 0.38% more instructions per request. Sending finished responses
      immediately also cost more instructions on all three Express workloads.

- [ ] Bound remaining String and traversal costs before extending specialization:
      RegExp literal creation on short replacement misses and repeat scanning
      on hits (two matching bracket replacements cost about 0.41k extra
      instructions), the reused-RegExp receiver check and matcher call, trimmed slices, numeric
      template-string conversion and joining, escaping loop-capture owners, and
      generic `for...in` and entries-pair iteration. Use existing consumers and preserve
      protocol observation, identity and coercion order.

- [ ] Reduce remaining no-capture closure and per-iteration capture costs. A fully
      inlined reader can dispense with the loop environment. A guarded callback or a
      single read-only closure can materialize it where the closure is created.
      Measure scopes with sibling closures, writes after publication or exception
      handlers before extending that proof. Source-immutable leaf captures can copy
      values in open images. Extending value capture to escaping iteration bindings
      or cyclic initializers needs a repeated consumer. Preserve closure and
      captured-object identity, TDZ, exceptional initialization and mutation.

- [ ] Give closures a compact capture layout, then extend value copies to closures that
      create other closures. Copies now carry a full environment header and a layout
      pointer, which grows a closure from 48 to 96 bytes. Store the values right after
      the function object and let the GC find them through the function's definition.
      Hand-edited C for a `range(8)` iterator removed both environments and ran 8.4%
      faster with 4% fewer allocated bytes; the same copies in the current layout gained
      5.3% and allocated 4% more. Removing an environment saves about 9 ns, an estimated
      0.6% on Express and 1% on the self-compiler, and RSS doesn't move because
      environments die young. About half of the self-compiler's function environments
      hold only copyable captures; hoisted function declarations that read a later
      `const` block another 6.7%. Take this up with a workload where environment
      allocation dominates.

- [ ] Reduce stream construction cost. Constructing a Readable, Writable, Duplex or
      PassThrough and reading its high-water marks takes about 3,030, 2,980, 4,920 and
      3,830 instructions and 704, 576, 1,056 and 1,056 bytes (121, 117, 203 and 163 ns
      in an indicative run), against Node's 24, 21, 39 and 39 ns and Bun's 17, 42, 38
      and 48. Most of the rest fills fresh cells: a Readable allocates the instance, its
      listener table, its ReadableState and the state's `buffer` and `pipes` arrays, and
      `mal_object_set_fields` writing the state's and the stream's own data takes about
      a sixth of the time. Making `buffer` and `pipes` lazy needs VM support for own
      data that materializes on first access. The compiled `readableHighWaterMark` read
      still goes through the inline cache's static miss into a native getter.

- [ ] Close the rest of the node:stream per-chunk gap. The `node-stream-pipeline`,
      `-passthrough` and `-transform` runtime-gap cases take about 56, 94 and 106 ns
      and 1,665, 2,730 and 3,015 instructions per chunk, against Node's 24, 59 and 60
      ns and Bun's 51, 101 and 102. The native stream code left is spread over write,
      push, pipe and the flow loop without a single hot spot. Much of the rest sits in
      the VM: each chunk crosses two JavaScript-to-native calls at about 65
      instructions each, a compiled `chunk.length` read on a Buffer takes about 70
      through `mal_vm_property_try_load_length_static_remaining`, and
      `this.push(chunk)` spends about 50 trying Array.prototype.push first. Each
      stage's 'data' emit without listeners costs about 125. A pipe chunk the
      destination refuses cost about 8,500 instructions against 6,250 when last
      measured. Node skips the 'data' emit when `pipeOnData` is the only listener; the
      same eligibility checks cost more here than the emit they save. Own keys match
      Node for PassThrough; Readable, Writable and Duplex still add `_eventsCount` at
      construction, and Socket and IncomingMessage keep `pending`, the address fields,
      `headers` and `trailers` as own data where Node has getters.

- [ ] Reduce EventEmitter listener costs. One persistent string listener with one argument
      takes about 390 instructions and 12 ns per emit, against Node's 8 ns and Bun's 3;
      the rest is the compiled call into the native `emit`, the event key and `_events`
      lookups, the collector's native-frame bookkeeping and the call into the listener. A
      once() plus emit on a plain emitter takes about 2,310 instructions (Node 1,830, Bun
      1,210). About a fifth of it allocates the wrapper as a native function and adds its
      own `listener` through a slot growth and a generic define. Node 26's wrapper is
      named `wrapper`, owns a non-enumerable `prototype` before `listener` and is
      constructible; matching it without an allocation per once() needs a lazy `prototype`
      on native functions. raw-body's five adds and removes on an IncomingMessage take
      about 8.9k instructions (Node 4.3k, Bun 3.1k), mostly in `ee_add` and
      `ee_remove_one`, the generic call into the stream's `on` and `removeListener`, and
      resuming the stream for 'data'. Each add and remove also walks the isolate-local
      change hooks, about 3%. Node emitters own `Symbol(shapeMode)` and
      `Symbol(kCapture)`; ours keep kCapture on the prototype and tell shape mode by the
      table's prototype. Check changes against the raw-body POST and in-process Express
      workloads.

- [ ] Bound a later-preheader array-initialization experiment to existing
      constant/dominance facts and initialization-region fixtures. Reproduce the original
      multi-loop admission loss before changing it, then require useful
      repeated-allocation exposure and fewer executed property definitions with bounded
      planning and handler/fallback controls.

- [ ] Expose one CoreFunctionStore cursor's captured iterator/next protocol to existing
      guarded call and scalar-replacement passes. Require removal of repeated
      protocol/result work in native self-compile, bounded Node/native planning and C
      growth, and exact mutation, done/value, abrupt-close and fallback behavior.

- [ ] Compare current region ranking with one bounded exposure signal for repeated
      iterator/record work in native self-compile, keeping existing program and function
      caps. Include discovery/rejected-candidate work, displaced plans, generic twins and
      actual C/link/size cost; retain only a net compiler/application benefit rather than
      larger budgets.

- [ ] Resolve the root-order and value-kind obligations exposed when removing unused
      loadCallee, then make genuinely unobserved callee reads discardable at their owning
      layer. Preserve observable callee/arguments identity and require CommonJS/Express
      benefit with bounded inlining and compiler cost.

- [ ] Resolve finite method writes through proven closed module slots across instantiation
      and body functions, recording incremental dependencies on every contributing store.
      Require ES-module finite-call-target parity and real repeated-call benefit, with
      bounded solve work and conservative dynamic/escaping-store fallback.

- [ ] Use the existing complete mixed-text workload to select one leading construction,
      replacement, JSON or checksum-traversal cost, including rope rebuilding where
      exposed. Confirm through ordinary paired builds with full checksum and
      encoding/surrogate controls, rejecting work that merely shifts cost between
      construction and traversal.

- [ ] Close the HTTP/2 download gap. `http2-stream-download` takes about 664 ns and
      5.12k instructions per KiB, against Node's 613 ns and 5.89k and Bun's 660 ns and
      4.76k; the runtime-gap harness puts it at 1.11x Node. The case is latency-bound:
      the process uses 0.30 s of CPU for 0.36 s of wall time, because each 64 KiB window
      crosses loopback in one send and comes back as one WINDOW_UPDATE, so the two ends
      wait on each other. Flushing every 32 KiB overlaps those round trips and takes
      634 ns, but costs 13% more instructions. The windows and the WINDOW_UPDATE
      threshold already match Node's.

- [ ] Decide whether fetch() should run its client off the main thread.
      `fetch-keepalive-small` takes about 17.1 µs and 205k instructions per request,
      against Bun's 12.2 µs and 229k and Node's 50 µs. Bun's lead is parallelism: it
      uses 0.52 s of CPU for 0.22 s of wall time, where Maligator uses 0.27 s for 0.28 s.
      Per request, a reused connection still costs two probe reads, when it is pooled
      and when it is taken; the pooling one only closes a dirty connection early.

- [ ] Remove the remaining copies from the TLS read path. `tls-bulk-transfer` takes
      about 473 ns and 9.34k instructions per KiB, against Bun's 464 ns and 7.64k and
      Node's 774 ns and 10.5k. Most of the instruction gap to Bun is the cipher: Bun's
      BoringSSL negotiates AES-128-GCM under TLS 1.3 whatever the cipher list says, where
      Maligator and Node prefer AES-256-GCM. With AES-128-GCM pinned, Maligator took
      478 ns and 8.49k against Bun's 473 ns and 8.10k. Reading still copies each record
      three times, through rustls's deframer buffer, `take_received_plaintext` and
      `mal_tls_client_read_plaintext`, about 10% of samples. Rustls's unbuffered API
      decrypts in place, but has no unbuffered `Acceptor`, which the server's SNI
      selection relies on.

# ECMAScript correctness

## Modules and agents

- [ ] Finish dynamic-import resolution, import attributes and evaluation order across
      compiled, interpreted and runtime-loading paths. `text` and `bytes` imports
      resolve when the specifier and options are literals; computed options still load
      the JavaScript module. `import()` from eval code and computed specifiers need
      runtime loading of targets outside the static graph. Preserve top-level-await
      sibling scheduling and fulfillment/rejection order.

- [ ] Implement import-defer syntax and semantics. Integrate it with linking,
      evaluation state, cycles, and failure propagation.

- [ ] Implement AbstractModuleSource and source-phase imports. Preserve module identity
      and host loading boundaries across cached and uncached compilation.

- [ ] Let `require` and `import()` cross linked-image boundaries. A build still
      compiles one whole program for them, and `maligator test` one application image.
      The loader already aliases CommonJS registry entries and namespace slots;
      `import()` additionally needs the earlier image's module evaluation state.

- [ ] Cut the fixed cost per linked image (optimizer setup per program, wire
      publication in `frontend-cache.ts`), so `run` and `dev` can use finer application
      images without slowing clean builds.

- [ ] Give `node:test` and data modules a single owning image. A lazily loaded
      `node:test` provider is still copied into every image that reads `process` or
      `global`, and dependency images share that limitation.

- [ ] Profile calls across the application and C runtime boundary that LTO inlines
      on Express and JavaScript workloads. Measure whether header inlining improves
      non-LTO builds while preserving production performance and generated size.

- [ ] Measure whether the native CLI can also host standalone development images
      without a separate shipped runner. Preserve toolchain-free `run`, `dev` and
      `test` coverage and keep feature policy per image.

## Active correctness clusters

- [ ] Resolve Intl locale availability and matching per service from bundled data.
      Preserve requested-locale order, lookup and best-fit semantics, relevant Unicode
      extensions and observable option coercion. Provider fallback alone does not prove
      that a locale is supported.

- [ ] Finish Intl NumberFormat ranges and localized nonfinite/percent affixes; and DateTimeFormat
      exact style/component selection, calendar/time-zone options, fractional fields and
      interval parts. Keep reusable native plans and measure constructor cost,
      steady-state formatting and retained memory together.

- [ ] Generate decimal symbol data for the remaining locale/numbering-system
      combinations. Preserve per-service data selection and
      report actual fallback; do not substitute another language's punctuation.

- [ ] Cover the conservative stack scan's single-owner env walk with a regression
      test. A closure that keeps only its own scope, run after the enclosing scope
      dies, aborted with "attempted to shade a reclaimed cell" before e59c19f8 in a
      CLI `--production` build under `MAL_GC_STRESS=1` alone (verification hides it),
      even at 10 closures by 4 rounds by 50 allocations. The test harness's builds of
      the same program, production or not, keep a different stack layout and never
      reproduce it, so a harness fixture cannot guard the fix as it stands.

- [ ] Implement the shared HTMLDDA host value and its `typeof`, truthiness and
      equality semantics. The remaining Annex B String replacement cases need
      `$262.IsHTMLDDA`; creating an ordinary callable object would leave the
      language and optimizer contracts inconsistent.

- [ ] Validate RegExp literal Unicode properties independently of the compiler host's
      Unicode data. Meriyah uses the host RegExp constructor, which rejects Unicode 18
      script names on Node 26 even though the native backend accepts them. Preserve
      syntax early errors and self-hosted parsing without per-literal subprocesses.

- [ ] Fix remaining arguments-object legacy caller and parameter-expression behavior.
      Cover strict, sloppy, mapped, and unmapped forms.
      A statically declared sloppy function returning its mapped arguments can
      expose a `callee` value unequal to that function binding. The new identity
      assertion reproduces on `46b5043c` with compiled calls; investigate callee
      identity preservation separately from fresh descriptor initialization.

- [ ] Work class, compound-assignment, super, Proxy, and iterator-helper failures in
      descending shared-root-cause order. Keep each repaired cluster in the curated
      regression manifest.

- [ ] Preserve iterator [[Done]] semantics in positional destructuring: after a step
      reports done, later elements and a rest element still call `next()`. Keep abrupt
      completion and iterator closing correct around exhausted iterators. A frontend
      branch on the done register per element is correct but breaks the straight step
      corridor that entry-pair and dense pair virtualization match, and a done input on
      `ITERATOR_STEP` needs a fifth register in the 20-byte `MalInstruction`. Either
      teach those candidates the guarded shape or tie the done input to the done output.

- [ ] Decide whether a sloppy function's `caller` reports its active caller. Own
      `caller` and `arguments` hold null; V8 returns the calling sloppy function, which
      `arguments-object/10.6-13-a-2` and `-3` call through.

## Engine capabilities

- [ ] Work Intl from generated failure clusters covering supported values, locale
      negotiation, NumberFormat, DateTimeFormat, and interval collapsing. Keep
      data availability distinct from algorithmic correctness.

- [ ] Implement NumberFormat.formatRange and formatRangeToParts. ICU4X's decimal
      formatter has no number-range formatter. Pin CLDR range and approximation
      patterns and locale-specific unit-collapse data. Apply them after rounding
      both endpoints, preserving the source of each part.

- [ ] Complete event accessors. Browser storage and navigator services need an explicit
      host scope.

- [ ] Rank Node-specific gaps by observable use in packages, prioritizing long-running servers.
      Private symbols and V8 debug hooks have lower priority.

# Eval, Function, and Realms

## Realm correctness and runtime capabilities

- [ ] Decouple the baked eval compiler from the application's RegExp capability, so
      config resolution can accept `engine.eval: true` with `engine.regexp: false`
      (rejected today because the compiler shares the application's isolate). Remove
      the compiler cone's implicit RegExp dependencies or separate private compiler
      capabilities from application capabilities. Preserve the disabled public
      constructor, throwing regex methods, and omitted engine; cover native and
      interpreted compiler images.

- [ ] Implement module loading for ShadowRealm.prototype.importValue. Preserve
      wrapping, rejection, module identity, and cross-Realm error semantics.

- [ ] Fix residual cross-Realm cases selected from the committed Test262 verdict.
      Distinguish semantic builtin identity from exact per-Realm object identity.

- [ ] Accept erasable TypeScript syntax in runtime eval using a native
      blank-space-preserving stripper. Re-evaluate the compact implementation before
      selecting a larger dependency.

# Host architecture and transport

Engine objects own language semantics, API adapters own their public surfaces, and
the host owns DNS, sockets, TLS, clocks, entropy, cancellation, and reactor
completions.

## Active host work

- [ ] Make `regexp: false` hold. A build with it accepts regex literals in user code,
      and `node:http2` then fails at runtime with "Value is not a constructor". Reject
      the literals at build time, and keep host modules that need RegExp working or
      report them as needing the capability.

- [ ] Stop linking Ada and libc++ into programs that only hash. The digest installer
      shares node:crypto's `crypto_install`, whose stream and fetch support reaches
      `mal_url_*`, so `CRYPTO_DIGESTS_INSTALLER` now selects the URL parser. Without it,
      a closed production build on macOS failed to link, because ld64 resolves every
      symbol the single Rust archive member references. Split `crypto_install` so
      digests reach no URL code, then drop the installer from the URL parser set. If
      ld64 still needs Ada for the member, give the URL bindings their own crate so
      they load only when C code calls them.

- [ ] Finish H1 with bounded teardown for resolvers stuck in
      getaddrinfo, a public one-turn pump, embedder access to the wake source, and
      runtime-owned timer state.

- [ ] Run the HTTP codec fragmentation fuzz as a coverage-guided target when the CI
      toolchain ships libFuzzer, alongside the seeded corpus in `httptest`.

- [ ] Finish H3 connection pooling and the neutral streaming HTTP/1 client used by
      WinterTC fetch and Node adapters. Keep decompression policy above the host layer.

- [ ] Finish H4 sanitizer, fuzz, leak, symbol-size, and benchmark gates for optional
      Rustls. Keep TLS cancellation and teardown correct under GC stress and partial
      connection failure.

- [ ] Confirm SNI context matching against CVE-2026-48928 once details are published,
      and SQLite 3.53.3 against CVE-2026-69867.

- [ ] Compare persistent Linux epoll interests with the current one-shot registration on
      representative keep-alive HTTP traffic. Preserve cancellation, stale-token and
      fd-reuse safety and avoid idle spin; accept only lower end-to-end CPU or request
      latency with stable throughput and bounded registrations. On Darwin, keep a
      socket's kqueue write filter registered while writes are queued, as libuv does,
      instead of re-enabling a fired filter at the next wait; the reset attribution in
      `conn_close_io_failed` and the HTTP client's Darwin write path could then go.

- [ ] Let a single fs write over 512 MiB that needs a copy, an encoded string or a
      shared view, start when the blocking pool is idle. It can never reserve its
      footprint and fails with EAGAIN, where Node writes it.

- [ ] Print process warnings in Node's format, `(node:PID) Name: message` plus the
      `--trace-warnings` hint.

- [ ] node:sqlite: add `backup(sourceDb, path, options)`, stepping on the
      blocking-work pool, reporting progress through the macrotask drain and keeping
      `close()` safe while a step is in flight. Then Node 26's async `Database` and
      `Statement` with a worker queue per connection, `DatabaseSync.createModule`
      for JS virtual tables with cursor rooting across callbacks, and
      `enableLoadExtension`/`loadExtension` on dynamically linked targets (static and
      Wasm targets reject them).

## Embedded assets

- [ ] Let `EmbeddedFile.bytes()` view embedded storage in place. ArrayBuffers cannot
      borrow static memory yet, so each call copies the embedded bytes.

- [ ] Add `EmbeddedFile.stream()` once a consumer needs incremental reads; serving
      already writes embedded bytes from the host.

- [ ] Accept `maligator:assets` declarations in CommonJS modules. Only ES modules
      can declare assets today; a CommonJS application imports a small ES module
      that declares them.

## HTTP serving

- [ ] node:http: an unread, fully received request with no listeners keeps
      `readableEnded`, `destroyed` and `closed` false after its response finishes.
      Updating them cost Express GET routes about 2.5k instructions per request.

- [ ] Add route tables to `maligator:http` once a server API settles in WinterTC or a
      clear consumer pattern emerges. A literal table can compile to a native matcher
      that dispatches static files without entering JavaScript.

- [ ] Forward WebSocket upgrades in `proxy`, so a frontend's hot-reload socket can use
      the application's origin instead of the dev server's port.

- [ ] Let a stopping `dev` generation finish requests in progress before its isolate
      ends. Termination closes their connections today; the retained listener only
      queues requests that arrive after it.

- [ ] Retain listeners for applications on the development process runner (mutable
      primordials) by passing the sockets to each new process. Only supervised
      isolates keep their sockets across a restart now.

- [ ] fetch and WebSocket: honour an undici `dispatcher` whose `Agent` sets
      `connect.timeout`, `headersTimeout` and `bodyTimeout`. Maligator has no `undici`
      surface, and npm undici keeps an Agent's options behind a private symbol, so
      resolve `undici` to a small native module (Agent, setGlobalDispatcher,
      getGlobalDispatcher) that both read.

- [ ] node:http clientError: emit clientError once a response has started, which
      needs the transport to fail the request side without abandoning the response in
      flight. Node parses a pipelined request while the response before it is pending,
      so a bad request behind a good one reaches clientError before that response is
      written; Maligator answers the first request, then reports the second. The
      request's 'error' follows clientError, where Node emits it first, or not at all
      when the body error arrived in the head's read. When the peer ends inside a
      body after the response, Node also writes a 400 and emits 'clientError'.

- [ ] node:http clientError socket: half-close TLS sockets as plain ones do; they close
      once `end()` flushed. A write still queued when the socket closes calls back
      without an error, where Node passes one. A socket 'data' listener added before
      the first parse error also hears the rejected read in Node; check it here.

- [ ] node:http teardown: compare with Node and match. Without a clientError listener
      the socket's 'close' follows the request's 'error' and 'close'. The process stays
      alive after `server.close()` while a client response is unread or a paused
      request holds the connection. `writeHead` on a detached ServerResponse throws
      "not writable".

- [ ] https: emit `'connection'` on an `https.Server` for each accepted TCP socket, as
      Node does before the TLS handshake. It never fires today.

- [ ] WebSocket: cover the 300 s wait for the 101 response with a test, through a
      dispatcher with a short `headersTimeout` once that exists; only the 10 s connect
      window has one.

# WinterTC web platform

The target is the complete ECMA-429 server surface except WebAssembly.
`maligator:http` remains a Maligator extension and does not count as global fetch conformance.

## W1: semantic substrate and streaming boundary

- [ ] Complete DOMException stack, descriptors, serialization, Web IDL behavior, and
      integration into stream and fetch errors. Use shared exception construction.

- [ ] Complete AbortController and AbortSignal coercions, dependent-signal lifetime,
      and cancellation integration. Expand applicable WPT once fetch shares the path.

- [ ] Define global exception and rejection reporting, including reportError,
      microtask failures, and exactly-once uncaught reporting. Choose the ECMA-429
      server-global mechanism explicitly.

- [ ] Move byte streams to the spec's pendingPullIntos list. Read requests double as
      pull-into descriptors, plus one orphaned view per released reader, which covers
      every curated case. Convert respond()'s count as WebIDL [EnforceRange]: TypeError,
      with fractions truncated, where the runtime throws RangeError (Node 26 accepts -1
      and never settles the read). The remaining Streams WPT needs host support:
      `non-transferable-buffers.any.js` needs WebAssembly.Memory, the four
      garbage-collection files need a `/common/gc.js` hook, and `idlharness.any.js`
      needs the WebIDL harness. Keep active Streams WPT green under normal and
      GC-stress execution.

- [ ] Close the for-await gaps with Bun. Per element over 1M elements, compiled: an
      async generator takes 55 ns and 1,628 instructions against Node's 79 and about
      1,665 and Bun's 36 and about 1,306; a node:stream Readable takes 163 ns and
      4,479 instructions against Node's 241 and 6,595 and Bun's 133 and 2,744.
      Compiled for-await binds the intrinsic next() of async generators,
      ReadableStreams and node:stream Readables to the loop, so none makes a Promise
      per element. Left: the iterator result object per element, the compiled
      coroutine resume prologue and snapshot clear, node:stream's per-chunk Readable
      work (read(), push, 'readable' emission, nextTick jobs), and the check of the
      loop's next method each iteration, which costs other for-await loops about 8
      more instructions. Moving that check to GetAsyncIterator needs an IR register
      that survives the loop's suspensions; a conditional or shared helper inside the
      await op instead lost LTO inlining and cost 650 instructions per fetch-body
      round.

- [ ] Complete BodyInit validation, arbitrary stream bodies, asynchronous consumption,
      BYOB, tee, and remaining Request and Response properties, and curate
      `fetch/api/response/json.any.js`. Preserve single-use and cancellation behavior.

- [ ] Complete Blob, File and FormData Web IDL behavior and curate the applicable
      File API, XHR and Fetch WPT. Check byte ownership, lifetime and MIME behavior
      through the public APIs.

- [ ] Complete Headers Web IDL record conversion, descriptors, and
      Proxy-sensitive behavior. Expand applicable WPT with outbound fetch, starting with
      `fetch/api/headers/header-values-normalize.any.js`.

- [ ] Complete URL and URLSearchParams Web IDL behavior and broader WPT, starting with
      `url/url-origin.any.js` and `url/url-setters.any.js`.

- [ ] Add remaining TextDecoder labels and Web IDL details, and curate the
      encoding/streams WPT, starting with `encoding/api-invalid-label.any.js`,
      `encoding/encodeInto.any.js` and `encoding/textdecoder-streaming.any.js`. Use
      versioned encoding data and incremental state.

- [ ] Curate the compression WPT and match Node’s messages for corrupt input.

## W3: fetch and crypto

- [ ] Curate the WPT `fetch/api` tests that need a server, with a local stand-in for
      wptserve's handlers, and run them on the native fetch.

- [ ] Define server-runtime origin, credentials, cache, default User-Agent, and
      decompression policies. Document intentional Fetch divergences.

- [ ] Complete Crypto, CryptoKey, and SubtleCrypto with audited primitives and exact
      WebCrypto errors. Keep entropy at the engine-neutral host boundary.

## W4: compatibility closure

- [ ] Complete Console, timers, Performance, base64 (curate
      `html/webappapis/atob/base64.any.js`), global aliases, and remaining descriptors.
      Keep clocks and timer state isolate-owned.

- [ ] Complete EventTarget, event subclasses, MessageChannel, and MessagePort. Include
      listener options, entanglement, transfer, task delivery, reentrancy, and lifetime.

- [ ] Complete structured cloning for DataView, Blob, File, MessagePort transfer,
      active platform objects, properties, and Realm boundaries. Reuse compatible
      rules for actors.

- [ ] Expand to every applicable pinned ECMA-429 WPT and remove stale expected
      failures. Publish WebAssembly as the sole intentional exception.

# Node and ecosystem compatibility

- [ ] Reduce the 81-instruction warm dispatch of a native method on a watched
      prototype only together with a workload that pays. A receiver-identity row
      cut the 57-instruction lookup to 35 and buffer-frame-parser instructions by
      3.7%, but frame time stayed within 0.3% and raw Express (5.8 of 21.45
      watched calls hit) moved +0.21% (interval -0.33..+0.31%), so it was dropped.
- [ ] Profile dense byte-array conversion, short UTF-8 conversion and Buffer writes
      on routed requests. Dense byte arrays take about 186 CPU ns per conversion,
      against Node's 93 and Bun's 61. Short UTF-8 conversion and writes trail
      Node by about 54 and 93 ns respectively on the shared laptop.

- [ ] Measure query serialization and legacy URL parsing in a routed request that
      uses both. Profile the remaining cost of taking the enumerable key snapshot
      in `querystring.stringify` and rebuilding `href` in `url.parse`.

- [ ] Check synchronous small `randomBytes` calls on Linux. Compare short draws
      and mixed sizes across a refill with the same Node and Bun workload.

- [ ] Check the cost of successful `statSync` in module resolution. A warm file
      took 1,001 CPU ns against Node's 918 and Bun's 916. Resolving the Express
      server module graph made 819 stat calls, of which 499 found an entry.

- [ ] Match Node's coded error prototypes under reflection and explicit stack
      recapture. Node exposes a constructor getter, an internal brand symbol and an
      extra prototype for errors that hide internal frames. `Error.captureStackTrace`
      on a coded error preserves the code in its replacement stack. The separate
      `AssertionError` constructor also needs Node's coded `toString()` method.

- [ ] Match Node's invalid-argument diagnostic inspection, including custom inspect
      hooks and thrown-hook precedence. Buffer validators and copyBytesFrom currently
      use a generic formatter.

- [ ] Prototype one guarded numeric recurrence for the nonparameter task seed in the
      persistent Tinypool workload. Preserve zero-trip and coercion effects and retain
      boxed fallback; accept on complete task throughput after dispatch, both-host
      compilation and generated-size costs.

- [ ] Extend subprocess JSON IPC with Node's V8-compatible advanced serialization
      and socket/server handle transfer. Resolve forked JavaScript module paths
      within a compiled application in addition to separately built executables.
      Match the order of error, disconnect and close when the executable fails to launch.

- [ ] fs: use FSEvents to reduce file-descriptor use for large macOS watch sets, Linux
      recursive-watch symlink entries (Node reports their events and link-target
      changes as 'rename'), fs.openAsBlob, readdir's
      `encoding: "buffer"` and lchmod on macOS.

- [ ] Apply local bind and BlockList options to outbound sockets, including
      per-address bind and policy errors. Add dgram source-specific membership and
      collection of sockets that are never closed.

- [ ] node:http2: send ALTSVC and ORIGIN frames from `altsvc()` and `origin()`, and
      emit the client session's 'altsvc' and 'origin' events, and add received ORIGIN
      frames to `originSet`. Load it
      by computed name (`require(name)`, `import(name)`, `process.getBuiltinModule`)
      once its compiled size allows adding it to every program that imports
      `node:module`; until then those calls report it as missing.

- [ ] crypto: RSA keys above 8192 bits, signing with rsa-pss keys whose MGF1 hash
      differs from the message hash, the OpenSSL curves getCurves leaves out
      (brainpool, X448, Ed448), DSA, Ed448 and X448 key generation (the RustCrypto
      `dsa` crate is stable; `ed448-goldilocks` and `x448` are pre-releases), 'dh'
      KeyObjects (generateKeyPair('dh'), their PKCS#8 and SPKI encodings and
      crypto.diffieHellman over them) and `crypto.Certificate`. Ciphers: getCipherInfo
      for the legacy-provider ciphers (bf, cast, des, idea, rc2, rc4, seed), and key
      encryption with ciphers other than AES-CBC and DES-EDE3-CBC. Digests:
      signatures over the SHA-3, SHA-512/t, RIPEMD-160 and SM3 digests, the
      KECCAK-KMAC digests and OID digest names, SHA-3 and cSHAKE in subtle.digest,
      the DEP0198 warning for SHAKE without outputLength and Node's XOF errors from
      pbkdf2 and hkdf. ML-DSA in WebCrypto and generateKeyPair, with
      `SubtleCrypto.supports` (SimpleWebAuthn's post-quantum passkeys). Errors: the
      key argument names and type lists sign, verify and the RSA encrypt/decrypt
      functions report (`privateKey.key`, `KeyObject, CryptoKey, or URL`), and
      Node's code for certificate DER given as a public key.

- [ ] crypto: P-256 ECDH runs 5.7k/s sequential and 23k/s with 64 in flight against
      Node's 22.9k and 101k (Bun 23k and 216k); `createECDH().computeSecret` runs 6.1k
      against Node's 19.0k and Bun's 29.1k. What remains is RustCrypto's `primeorder`
      variable-base scalar multiplication, about 130 us, and ring exposes no
      static-key agreement. A fiat-crypto ladder with a signed 5-bit window measured
      65 us in a scratch crate, half of Node; aws-lc-rs's static
      `agreement::PrivateKey` with its assembly should reach Node at the cost of a C
      build. P-384 trails less: 2.06k and 8.0k against 2.4k and 8.8k.

- [ ] blocking pool: the main thread, not the four workers, bounds a server. A
      CPU-sized compute pool takes subtle P-256 sign at 64 in flight from 257k to
      430k/s (Node 195k, Bun 354k), but an HTTP server that stats and signs per request
      drops from 91-102k to 76-83k rps (Node 60-66k, Bun 77-80k), and a mixed in-process
      load from 103k to 90-96k at every size from 4 to 11: each idle worker costs the
      submitting thread a wakeup. A larger pool pays only once submissions stop waking
      idle workers, for example by batching wakeups per event-loop turn.

- [ ] crypto: ring's P-256 signer draws its nonce through getentropy, about 9% of sign
      time. ring seals `SecureRandom` and getrandom 0.2 honours a custom backend only
      on targets without an OS source, so the per-thread CTR_DRBG can't reach it
      without patching ring. It needs a ring release with a pluggable generator or
      another signer (see the P-256 ECDH item).

- [ ] crypto: P-256 paths that derive a public point from a scalar alone still
      multiply the base point without precomputed tables: `createECDH().setPrivateKey`
      runs 4.2k to 5.5k/s against Node's 85k and Bun's 115k, and `sign` with a digest
      other than SHA-256 on a P-256 key 2.6k to 2.8k against Node's 51k and Bun's 69k.
      ring derives a point only next to a given public key and signs only with its
      fixed digest. p256's `precomputed-tables` needs primeorder's `critical-section`
      or `std` feature for its lazily built table (about 25 KB of .bss); the no_std
      archive would need the `critical-section` crate. The same tables would speed up
      secp256k1 key generation.

- [ ] crypto: the free `crypto` global and node:crypto's random exports install the
      complete module: a production build of `console.log(crypto.randomUUID().length)`
      is 5,353,792 B against 2,688,544 B for one `createHash('sha256')`. Select a
      random-only installer for programs that only use `randomUUID`, `getRandomValues`,
      `randomBytes`, `randomInt` and `randomFill*`.

- [ ] crypto: AES-GCM on aarch64 runs 6,758-7,066 MiB/s over 1 MiB updates against
      Node's 7,589-7,611 and Bun's 7,399-7,510. The fused CTR kernel hands GHASH
      256-byte chunks; interleaving PMULL GHASH with the AES rounds, as OpenSSL's
      aes-gcm-armv8 does, is the next step. One 256 MiB CTR update runs 8,060-8,964
      against Bun's 10,136-10,611 while 1 MiB updates beat Bun, so the large-buffer gap
      is most likely the fresh output buffer's page faults, not the cipher.

- [ ] crypto: X509Certificate: OpenSSL-exact checkIssued (key identifiers and
      keyUsage), checkHost options, RSA-PSS verify, toLegacyObject's public-key
      fields, issuerCertificate, and the DEP0179/DEP0181 warnings of the Hash and Hmac
      constructors and DEP0031 of ECDH's setPublicKey.

- [ ] tls and https: Implement `setDefaultCACertificates` and Node's remaining
      `ERR_OSSL_*` codes for malformed credentials, such as BAD_DECRYPT for a legacy
      encrypted key passed without a passphrase (ERR_OSSL_UNSUPPORTED today). Trust
      a `pfx` file's CA certificates and list them as client CAs as Node does, and
      keep one `pfx` identity per key type. Accept `secureContext`, `secureOptions`,
      `ALPNProtocols` and an explicit `session` Buffer on HTTPS requests and Agents.
      Report `getSharedSigalgs()` on servers, report a sigalgs mismatch as the
      handshake-failure alert rather than ECONNRESET, and fail each handshake on a
      server whose version range rustls cannot satisfy instead of throwing at
      creation. ring offers no CBC, CCM or DHE suites and no P-521, X448, ffdhe or
      ML-KEM hybrid groups, while Node 26 negotiates X25519MLKEM768 by default.
      Support TLSSocket construction around an unconnected socket or a user-supplied
      Duplex. Include issuers found only in the trust store, public-key metadata,
      `ext_key_usage` and `infoAccess` in peer certificates. rootCertificates uses
      the system store rather than Node's NSS list, and no certificate compression
      is offered. Plain 'connection' listeners on a tls.Server see a TLSSocket where
      Node passes the raw socket. https.Server needs 'connection' and TLSSocket-like
      sockets for 'tlsClientError'.

- [ ] modules: make dynamic CommonJS wrapper `require` opt-in. Enable the runtime
      lookup and retain the builtin loader together when the option is selected.

- [ ] modules: createRequire with a computed specifier, or a base other than
      `import.meta.url`, resolves only what the module graph bundled from literal
      specifiers. A computed bare specifier in import.meta.resolve, including one
      produced by a package import pattern, needs a resolution recorded in that
      module's ahead-of-time image. Invalid package import targets, configurations and
      wildcard captures still differ from Node in their error codes or messages.

- [ ] modules: Node's syntax detection also runs an ambiguous file as ESM when a
      top-level `const` or `let` redeclares a CommonJS wrapper name (`require`,
      `module`, `exports`, `__filename`, `__dirname`). Maligator parses CommonJS
      without that wrapper, so such a file stays CommonJS.

- [ ] primordials: name `engine.primordials: "mutable"` in the "Cannot define
      locked primordial property" error. Locked primordials stay closed to new keys,
      so polyfills such as reflect-metadata only run with mutable primordials.

- [ ] undici as an npm package (apns2, the Elasticsearch client): its HTTP/2 path
      works. Its HTTP/1 parser ships only as WebAssembly: implement the WebAssembly
      JS API or resolve `undici` to a module backed by the native HTTP client.

- [ ] errors: use V8's TypeError messages for property reads on null or undefined
      ("Cannot read properties of undefined (reading 'x')") and for iterating a
      non-iterable ("x is not iterable"). Apps and libraries match on that text.

- [ ] toolchain: `maligator ffi --target <triple>` calls `inspectToolchain` directly
      instead of `nativeToolchainOptions`, so it never installs the pinned Zig and a
      consumer without Zig on `PATH` gets "Zig was not found on PATH".

- [ ] dns: resolveAny sends no query (ENOTIMP); decide whether to match Node 26's
      irregular cares_wrap output. resolve4/resolve6 still use getaddrinfo, so
      /etc/hosts applies and `ttl` is 0; route them through the record-query
      transport. dns.Resolver instances share the module's servers and lack the
      `timeout`/`tries` options and cancel(); queries send no EDNS0.

- [ ] zlib: the zip archive APIs.

- [ ] zlib: pass zlib's own data error messages ("incorrect header check"), as Node
      does, instead of "invalid compressed data". Decide whether the decoders-only
      installer should provide the Fetch members like the other zlib installers.

- [ ] Give Node Event instances a prototype-only `isTrusted` descriptor while
      preserving the required own accessor for the web conformance host.

- [ ] Implement worker_threads locks and navigator.locks with request/query,
      exclusive/shared modes, ifAvailable, steal and signal, using process-wide ownership
      and per-isolate grant delivery. Make markAsUntransferable also prevent ArrayBuffer
      transfer and transferToFixedLength with the required detach error.

- [ ] vm's SourceTextModule, SyntheticModule, measureMemory and DONT_CONTEXTIFY, and
      a live contextified global (contexts copy the sandbox's own enumerable
      properties in and changed globals back, so its prototype chain, getters and
      deletions do not reach the script), plus collection of realms whose sandboxes
      are gone.

- [ ] node:net: extend `BlockList` with bulk, CIDR, removal and JSON operations,
      and implement `SocketAddress`
      (lib/internal/socketaddress.js, `parse` through WHATWG URL parsing).
      util.throttle as Node 26 defines it. url.parse
      emits no DEP0169 warning, and ASCII hostnames skip Node's toASCII validation.

- [ ] node:stream: give the pipeline iterator for legacy Readables Node's
      async-generator brand, so `util.types.isGeneratorObject(source)` returns true.
      Node wraps them in `async function* fromReadable`. The runtime builds a plain
      object on %AsyncGeneratorPrototype%, because a generator object needs a compiled
      body. Compile the wrapper from a host-module helper, or let the VM run an async
      generator whose body is native.

- [ ] node:stream: match Node's Transform backpressure, pipe order and write chunks.
      A Transform or PassThrough completes each write once its push returns, where Node
      holds the write callback while the readable side holds its highWaterMark or
      more, so a paused Transform buffers without bound and its write() never returns
      false. The native pipe writes to its destinations before the stream's 'data'
      listeners, where Node's pipe() adds an ordinary 'data' listener in registration
      order: a listener added before pipe() runs after the destination's write, and
      `listenerCount('data')` counts one fewer. `_write` also receives a written
      Uint8Array or other byte view as is, where Node passes a Buffer over its memory.

- [ ] node:stream: add the legacy `Stream.prototype.pipe`, report `closed` as false on
      an open Hash (undefined today), match a used Cipheriv's own keys (7 string keys
      against Node's 8, and different symbols), and print the Readable async iterator
      as `[object Object]` like Node 26 instead of `[object AsyncIterator]`.

- [ ] node:stream: close the Readable async iteration gap. for await over the
      `node-stream-async-iterator` case takes about 183 ns and 4,930 instructions
      per 64 KiB Buffer chunk, against Bun's 137 ns and Node's 264. Over a
      read()-driven objectMode Readable it retires about 4,490 instructions per
      chunk, as Bun does. Readable.from over an array retires about 5,100 against
      Node's 4,050 and Bun's 3,225. Read and push bookkeeping take about a quarter
      of the samples, the promise protocol 15% and the emits 13%.

- [ ] Trace filesystem callback and Promise requests, TCP handles, connects,
      shutdowns and queued writes in async_hooks. Cover await continuations,
      Promise species and combinators. Report resource destruction, including
      GC-driven Promise destruction.
      perf_hooks reports no GC, http or dns entries and no loop idle time, since
      the reactor does not expose its wait time.

- [ ] Link the async_hooks tracing paths in timers, immediates, ticks and Promise
      reactions only into programs that can reach them, through hooks the
      `node:async_hooks` installer registers. A C define chosen from the reachable
      installers saved 960 bytes on the Linux website server, but it compiled a
      second C runtime for every program without async_hooks.

- [ ] Extend HTTPS transport with IPv6 DNS address selection. Forward session
      events through wrappers that delegate to
      `Agent.prototype.createConnection` and handle tickets arriving on idle
      sockets. `session` Buffers name tickets this process holds; portable
      Buffers need Rustls session serialization. Rustls consumes each TLS 1.3
      ticket once, keeps TLS 1.2 ticket renewal metadata private and trims
      trailing dots from wire SNI.

- [ ] Decide whether package resolution matches Node's `module-sync` condition, which
      Node enables alongside `import` and `require` now that `require()` loads ES
      modules. Test the general resolver rather than pinned dependency paths.

- [ ] Exercise postgres.js logical replication, prepared transactions, negotiated TLS,
      and primary or standby selection against a dedicated topology. Keep
      topology-dependent tests separate from the deterministic local baseline.

# Actors and SMP

## Actors

- [ ] Build rooted actor mailboxes and spawn, send, and receive semantics on fibers.
      Define message ordering, actor lifetime, roots, and teardown first.

- [ ] Integrate reduction-budget scheduling and prove a tight-loop actor cannot starve
      peers. Keep host completions and microtasks fairly observable.

- [ ] Copy actor messages with structured-clone semantics and support transferables.
      Preserve the no-cross-heap-pointer rule required by SMP.

- [ ] Add links, monitors, kill, cancellation, and deterministic teardown. Specify
      failure propagation without bypassing exception reporting.

## SMP

- [ ] Add work stealing only for work without isolate-local pointers. Measure fairness
      and cache effects before enabling it by default.

- [ ] Validate the x86_64 fiber switch on Linux. Retain ABI and sanitizer coverage.

## Native GUI and freestanding targets

- [ ] Drive a Rust GUI stack from a Maligator application through a C ABI. Validate
      lifecycle, wakeups, callbacks, rendering-loop integration, and shutdown.

- [ ] Build scheduler, reactor, and GC core without libc over a fixed arena. Make
      unsupported dynamic facilities fail explicitly.

- [ ] Add a poll or ISR backend and fixed-size fiber stacks for constrained targets.
      Keep backend selection separate from JavaScript semantics.

- [ ] Define the minimal-core capability profile using existing feature selection and
      source-closure certification. Verify omitted bytecode, Intl, web and host
      personalities are absent from linked output and unsupported features fail
      explicitly; record binary, resident-memory and build costs without requiring a
      runtime speedup.

## Generational GC workers

- [ ] Let the nursery and the major cadence grow with large live heaps. A minor runs
      after twice the live set of allocation, capped at 256 MiB, and a major once
      promotions since the last major reach its live size. On the full native
      self-compile (1.8 GB peak live, 312 collections, 13 to 15 majors), a 1 GiB cap
      with a fixed one-in-32 major cadence ran 184 to 190 collections and 8 majors:
      cycles -5.6%, wall time 82.4 to 78.9 s and GC pauses 6.6 to 5.4 s, but peak RSS
      4.7 to 6.0 GB. On the large input each knob alone saved about 2.7% of cycles, the
      fixed cadence alone also lowered peak RSS in one run, and a 64 MiB cap cost 2%.
      Derive both from the live heap so small heaps keep their footprint; small HTTP
      heaps never reach the cap. Also measure app-batch and an HTTP workload whose live
      set exceeds 128 MiB. Keep it at 3% or more on the full self-compile with less
      RSS growth than the fixed experiment.

- [ ] Stop stale native-stack words from keeping finished data alive. In
      `bench/javascript-v2.mjs`, a codegen change in the records phase left its 2,048
      records (about 280 KB) live through the only major collection and until exit:
      +1.5% peak RSS and +0.07 ms max pause, with identical allocation. Scrubbing the
      stack below `main` before the next phase did not release them, so the word sits
      in a frame that stays live across the `await`, such as the job loop or coroutine
      resume. Find that slot, then clear it or make the frame's roots precise.

- [ ] Validate native worker capacity under live constrained and nested CPU quotas.
      Synthetic v1/v2 mounted-path and visible-ancestor fixtures pass; hidden
      namespace ancestors cannot be inferred. Keep the inline capacity fallback.
- [ ] Decide whether the finalizers minors defer should move to the GC workers. The
      mutator runs them in allocation-paced safepoint steps, prefetching each owner's
      cell and first owned buffer a few owners ahead, since most of their cost is
      cache misses on owners last touched a nursery earlier. `MAL_GC_STATS` splits the
      steps by type (`deferred_<type>_*`). Measure the cost of the second cache miss
      on Map and Set payloads and hash slots behind the descriptor. Compare total
      pause time and minor survivor visits alongside deferred sweep time. Owned-only finalizers
      (strings, arrays, objects without prototype or captured-stack flags) could run on
      a worker once RAW buffers have a free path safe against the mutator's allocator,
      such as per-block remote free lists merged at safepoints, but the mutator would
      then reuse freed cells and buffers from the worker's cache. Map and Set storage
      pins, iterator unpins, ArrayBuffer and process accounting, stack-trace release,
      prototype invalidation, the coroutine, job and FinalizationRegistry pools, and
      host finalizers stay on the mutator. Require lower main-thread time without a
      total-CPU regression.

### Concurrent generational GC experiments

- [ ] Remove `MAL_GC_CONCURRENT_OBJECTS=0` and the edge-snapshot path once the Linux
      self-compile diagnostic accepts concurrent object marking as the default. The
      switch exists so one binary measures both protocols; afterwards objects and arrays
      reach helpers only through direct reads, and the paused-helper tests keep only
      their concurrent-read variants.
- [ ] Find why concurrent object marking raises the macOS peak footprint of a workload
      with large growing number arrays by 100-130 MB (about 12%) when Linux shows no
      difference. The managed heap and RAW accounting match at every cycle; the extra
      pages are libmalloc large regions holding the arrays, resident with helpers on and
      largely compressed or untouched with them off.
- [ ] Keep pointer-free arrays (`dense_pointer_free`) only if the Linux full self-compile
      shows lower main-thread GC time without higher process CPU or peak RSS; otherwise
      remove the bit. Nothing outside the collector reads it yet, though a loop over a
      pointer-free vector could skip per-element heap checks.
- [ ] Measure the cost of tracing shape keys per object with the existing minor drain
      order. The root scan already retains the keys through shape transitions. Removing
      the duplicate visits and tracing survivors in windows of 64 cut full self-compile
      minor pauses 17% across three local pairs, with peak RSS up 5.9%, but the Linux
      diagnostic showed minor pauses 6.42 to 6.35 s, total GC pauses -0.1 s, wall and
      CPU within noise and peak RSS 3% lower. Raw Express used 0.25% more instructions
      and spent 1.4% longer in GC pauses across five local pairs. Price the shape-key
      visits separately before changing traversal order or adding prefetch.
- [ ] Decide whether to retain the existing ephemeron pending index using a representative
      weak-cache workload and a no-weak-entry control, recording scan work, total CPU,
      pause time and bounded index memory. Remove or simplify the optimization if it
      cannot pay; preserve weak-cleanup SATB correctness independently.
