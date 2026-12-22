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

- [ ] Find what kept `node-tls-server.test.ts`'s Node reference run open on macOS.
      On 2026-12-12 it hung the macOS remainder native 1/3 shard from 23:11 until the
      180-minute job limit. `nodeReferenceOutput` now bounds such a run, and on
      2026-12-18 it cut the same hang in the same shard at 60 s after the reference
      printed its first line. Twenty-five Node runs in unit-lane tests still call
      `execFileSync` directly.

- [ ] Check that nightly differential discovery shards finish within budget across
      engine configurations and cases that use temporary files or loopback HTTP.

- [ ] Extend runtime-gap coverage for a selected Intl, promise or weak-collection
      consumer, separating conversion, traversal and checksum cost. Preserve
      input-scaling coverage.

- [ ] Share the last 81 of 466 eval overlay objects between the realms-disabled and
      product-defaults eval runtimes, which a macOS remainder shard rebakes one after
      the other. Those units reach the locked Array species shortcut in
      `builtin_array.h`; leaving it out of overlay units, as `vm_ops.h` does for its
      locked fast paths, shares all 466 (scratch preprocessing). Gate it on eval compile
      throughput under product defaults, as the `vm_ops.h` gate was (+0.16%
      instructions).

- [ ] Cut selfhost-cli-check's product CLI build by confirming production cache
      reuse in Extended CI after the next snapshot save. Check that equivalent
      inputs restore the linked CLI and a small runtime C edit reuses unchanged
      generated objects and ThinLTO modules. Large builds now group link tables by
      code unit; replays of a mixed runtime and compiler range project the job at
      23-26 min against 34.9. Confirm that on the first mixed push after the new
      snapshot saves, separately from the one-time snapshot migration.

- [ ] Give known operations stable slots if their shifts start to cost rebuilds. A
      node that gains or loses locked callable status (1 of the 68 refreshes since
      11-01) shifts later known-operation indices; only program-image data embeds them.

- [ ] Keep cold Linux CI sanitizer shards under 20 min. Use the per-fixture telemetry
      to measure generated C compilation and execution on a cold four-shard run.
      A cold first preparation splits the build jobs between Cargo and the C runtime
      plus eval compiler bake. Measure whether a shared jobserver can pass idle C
      slots to Cargo once the C side finishes.

- [ ] Verify the balanced macOS sanitizer split on the uncached weekly run. Cold
      runtime pushes finish the Native remainder in about 40 min and warm ones in
      about 27; check that the weekly run stays under 45 min.

- [ ] Bound the C function the boxed fact contract of `tests/local/indexed-operand-facts.mjs`
      compiles to: one function of 4.0-4.7 MB, against 117-150 KB in the ordinary
      image. It takes 74 s under local UBSan, 137-645 s under CI ASan and up to 2.3 GB
      RSS. Find the lowering that multiplies it.

- [ ] Exit with status 13 and Node's unsettled top-level await warning when the event
      loop drains while the entry module still awaits. Maligator exits 0, so a fixture
      that hangs on a lost callback passes its exit check and fails later as truncated
      output, as the node:tls server fixture did.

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

- [ ] Give async functions and generators private root registers under precise roots
      (Wasm). `nativePrivateRootRegisters` excludes resumable functions, so every traced
      register lives in the shadow frame and each cache hit in `o.a.b.c` before an
      `await` writes it. Native builds scan their C stacks and already keep these values
      in locals. Publish incoming private roots before the first suspension allocates
      its state, treat each resume label as a join with nothing published, and keep
      borrowed outputs rooted. Count the emitted root stores on a Wasm workload first.

- [ ] Check that a compiled async function or generator keeps a receiver its caller
      boxed under precise roots. Ordinary functions hold `this_value` in a rooted slot
      when they read `this` across a safepoint; a resumable function holds it only in its
      C argument until its frame exists. Reproduce with a sloppy async function called
      on a primitive that collects before reading `this`.

## Compiled native output

Use representative compiled workloads to locate executed dispatch, allocation,
property and collection costs. Keep field facts bounded and consumer-driven;
static generated-code size and helper counts do not establish runtime cost.

- [ ] Link what a program reaches through an object the compiler can't name. A sloppy
      function's `this` can be the global object, so `(function () { return this })().Map`
      reads undefined unless the program names `Map` elsewhere. A `process` from
      `require(name)` with a name known only at run time lacks
      `allowedNodeEnvironmentFlags`. Following every sloppy `this` would link every
      global into most CommonJS programs.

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

- [ ] Convert Core's int32 columns to `Int32Array` together with typed-array element
      reads in guarded class accessors and leaf direct entries, and judge the pair
      on frozen self-compile. On the same Core store, changing only the opcode column
      to a preallocated `Int32Array` raised the kernel's opcode read from 115 to 259
      retired instructions and the store's checked opcode read from 144 to 395: the
      class accessor misses on a typed receiver and the leaf entry falls back to the
      full method. An unlikely `Int32Array` branch in `mal_class_accessor_element`
      cut typed accessor reads by 45% (direct) and 62% (checked), but on its own it
      slowed direct plain-Array accessor reads by 1.58% against a 1.04% same-binary
      spread, with fewer instructions: clang gives the inlined Array callers a
      callee-save pair and a larger frame. Preserve the `undefined` result for an
      invalid index or detached buffer.

- [ ] Widen body entries to the functions still on the ordinary entry: readers of
      `arguments` beyond its length, rest or `new.target` readers,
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

- [ ] Inline calls into closures created in another scope, such as `api.get()` on the
      object a sibling IIFE returns, when the getter reads a live capture. A guarded
      closure inline needs every owner the callee captures on the caller's own chain,
      so these calls stay out of line. A copy can read each captured slot through the
      callee's creation environment (`loadClosureCaptured(closure)`), which is the
      callee's own read when it has no scope of its own, so the template guard alone
      proves it. Call targets and value kinds must first resolve through such a load:
      without them, a copied call through a captured function loses its known target
      and fast entry. Target plans that keep, compact or alias captured slots must count
      it as a reader, and verify-execution needs the Core verifier's rule: the owner on
      the template's static chain, and a base that is the template's creation or is
      dominated by its guard.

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

- [ ] Project a constant `at` index from rest parameters and from literals whose
      elements may be objects. Core could rewrite `xs.at(-1)` on a rest parameter to
      `xs[xs.length - 1]` and let the existing rest scalarization take over; neither
      the self-compile nor Express calls `at` on a rest parameter. Virtual state
      stops `[x, x + 1].at(-1)` at `x + 1`, which may call `valueOf` while cell 0 may
      hold an object; count such sites before lifting that.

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

- [ ] Answer absent optional fields at own-slot property sites without leaving the
      generated probe. Plain records that omit an optional field are the largest
      property IC slow path in native self-compile: 81% of the shared-stub probes,
      and the stub plus its missing row are 1.7% of a production sample. Recording
      one absent layout on the own-slot row, registered like an exact missing row,
      cut about 81 instructions per absent read (a 20M-read loop: 3,138M to 1,894M)
      but left self-compile instructions flat (+0.49% over 5 pairs), because the
      read still pays the out-of-line dispatch and the rows tier. Only an inline
      absent check in the emitted probe removes the rest.

- [ ] Answer class getters at own-slot property sites without the stub. A site
      whose row holds own slots for some receivers and reads a prototype getter for
      others (`program.generation` in `core-ir-provenance.ts`,
      `this.#program.primaryTrace` and `.generation` in `core-analysis-manager.ts`)
      probes the shared stub, misses and calls the getter through
      `mal_vm_op_load_property_ic_static_miss` on every read: about 5M reads in the
      quick self-compile profile, 0.4-0.55M per site. A getter layout on the
      own-slot row, registered like an exact missing row, would make those one
      guarded call.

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

- [ ] Carry both receiver proofs when guarded constructs overlap. Constructing
      two derived instances before consuming either still allocates one receiver
      per iteration, with direct field reads as well as with method calls.

- [ ] Keep the generic indexed store fallback off the hot path of a dense numeric
      loop region. Once clang inlines `mal_vm_indexed_fast_store_index` into the
      function holding the region, it can hoist the fallback's prototype-dependency
      bookkeeping into the loop. A kernel storing `values[i] * k` into an array ran 84
      more instructions per call (6.87G to 7.54G) after an unrelated change altered
      clang's inlining, with identical generated C for the loop. Marking the emitted
      fallback call `noinline` removed about 70% of that in a one-run probe. Measure
      a cold out-of-line fallback on the dense store kernels and self-compile before
      keeping it.

## Interpreted development images

`run`, `test` and `dev` interpret development images, so interpreter dispatch and
compilation both contribute to developer-loop latency.

- [ ] Cut the fixed cost of an extra development application image. The DX fixture's
      hash partition compiles eight more images than one whole-application image:
      +6.1% `run` cold, +5.9% `dev` cold, +2.3% `run` hot and +2.8% `dev` cached
      instructions. Cold growth is mostly `optimize core ir`, because every image gets
      the full development budgets; a proportional cross-call budget below 1,024 live
      instructions removes 40% of it, while also scaling the specialization budget
      drops the iterator cursor plans small development programs rely on. Warm, an
      in-process `run` no longer checks each wire's digest in JavaScript and pins an
      entry's wires with one journal append, so each extra image costs about 0.42 M
      instructions reading, hashing and decoding it in `applications.load`, plus one
      `lstat`. Keep a change that brings the partition to +2% cold and +1% warm without
      changing what an edit recompiles.

- [ ] Start a CLI process's first automatic collection as a minor. The first automatic
      collection is always a major (`collection_index == 0` in `runtime/src/gc.c`). A
      warm DX `run` reaches its 4 MB first increment inside `readManifest` and spends
      about 15 M instructions (3.7% of 408 M) on that incremental major, and
      `releaseMemory` forces another one after prepare (7.8 M). Keep a change that
      drops warm `run` 2% with identical output and cold `run` within 1%.

- [ ] Verify each development wire once on a cached `dev` start. `dev` prepares in the
      compiler service, which has no `applications`, so it hashes every wire in
      JavaScript and the main isolate's loader hashes them again: about 12 M for the DX
      app's 22 wires. The service needs to know its consumer loads in process, and a
      loader rejection needs a verified re-prepare, as `run` retries with verified
      files. Keep a change that drops cached `dev` 1% with identical output.

- [ ] Let a signal stop the cold dependency planning before the worker batch.
      SIGINT or SIGTERM to the CLI pid ends a cold DX `run` within 30 ms while the
      dependency workers run and after them, and at once before the first signal
      listener. Between that listener and the batch start (about 420 to 700 ms) it
      waits up to 230 ms: `compileDependencyFragments` builds island graphs, derives
      chunk plans and chunk graphs without a checkpoint, and `planDependencyChunks`
      alone takes about 160 ms for the largest island. Gate: 100 ms in every phase.

- [ ] Cut the cold dependency compile in Core. After the resolver fix, a cold DX `run`
      retires 81 B (CLI 9.4 B, 12 dependency images 71.9 B). Images compile only their
      own modules, with no shared providers, about 50 M fixed per image, and no
      repeated work worth 5% in the image split. Optimize Core IR is 46.8 B, 58% of
      the tree, at 20-40 M per function. valibot and drizzle-orm are 37.7 B, and the
      app imports a handful of their exports. A shim re-exporting three valibot names
      still costs 12.7 of 12.8 B, because unread module-scope functions are compiled.
      Either drop unread module-scope functions from dependency images, so an image
      compiles what its importers can reach (keyed by the imported names), or make the
      development primary loop cheaper per function. Smaller and repeated: workers
      parse every module the CLI already parsed (2.1 B), and chunk planning runs
      semantic analysis over each island (2.0 B). Gate: cold `run` and `dev` tree
      -5%, warm `run` and the leaf edit within 1%.

- [ ] Remove the remaining module-evaluation work from native CLI startup.
      `maligator --version` retires about 121 M instructions: 76.5 M before the entry
      module runs and 44 M evaluating the CLI graph. Together they are 29% of a warm DX
      `run`, its largest fixed cost next to `applications.load` (24%). Lazy opcode tables
      plus lazy builtin result maps measured -1.5% to -2.5%, under the 5% gate.
      `builtinOperations` itself stays eager because `core-local-passes.ts` and
      `compiler-facts.ts` derive maps from it at module evaluation.

- [ ] Build the host contract tables in the `dev` compiler worker while it idles after
      start. They are built on first use, so the first leaf edit after `maligator dev`
      starts pays what worker start used to: DX `dev` leaf edit rose 0.4% to 1.1%.
      Gate: the `dev` leaf edit back to its earlier count with the cached `dev` start
      unchanged.

- [ ] Close the remaining gap between a cold and a warm long-running `maligator run`.
      After the compile heap's release a cold DX `dev-app.mts` server holds 181 MB RSS
      and a 95 MB footprint against 98 MB and 57.5 MB warm (Node 110 MB RSS). About
      45 MB is compiler `__TEXT` the compile ran (clean, outside the footprint), about
      14 MB small-zone `malloc` pages the compile freed, and the rest partly filled
      heap blocks. Keep a change that brings the cold footprint within 10 MB of warm
      with cold `run` instructions within 1%.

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

- [ ] Pass rest arguments as cheaply as the previous compiler. Ten million calls to a
      function with a rest parameter retire 4.75 G instructions natively against 0.26 G,
      and 23.1 G against 1.9 G as a portable image. `String.raw` with literal segments
      builds its template and calls the builtin instead of concatenating, at about four
      times the instructions on both.

- [ ] Create closures as cheaply as the previous compiler. A program that creates
      closures in a loop retires 58M instructions natively against 41M, and 169M against
      89M as a portable image, and a closure over one variable takes about 32 bytes more.

- [ ] Work through the checks that native tests mark with `expectMissingOptimization`.
      Each names an optimization the compiler lacks; the program's behaviour is asserted
      beside it. Restore the optimization and assert the check directly, or delete the
      check once the optimization measures under its gate.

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

- [ ] Find 0.1 to 0.8 s more in the primary worker pilot before building replicas.
      Shipping each committed session's edited body as an ordered delta (10,774 of
      12,593 sessions) instead of a full replica refresh, with the owner forwarding
      worker-encoded deltas, lifts the four-participant largest-ready-first replay to
      3.35, 3.44 and 3.80 s against per-pair gates of 3.65, 3.54 and 3.61 s; with the
      owner re-encoding every delta it saves 2.87 to 3.32 s. Read journals cost 33 ms
      to encode and 41 ms to take in. Owner re-verification (0.71 s) is the largest
      remaining charge.

- [ ] Give static-cell attempts a data form. They are the only primary attempts that
      cannot commit from bytes: 5,984 of 12,593 on the frozen self-compile, 8.7 s of
      11.2 s attempt time. Most of their state is already plain data: memo lookups only
      check that the committed memo lacks a key, cell reads are write counts per cell,
      budgets are numbers, and 96% rescan their own function and clear the memo, so
      publication is the own memo, the scan and counters. The work is in the replayed
      parts: name the four foreign reads (allocation, writer fact, computed key,
      constant field) by function, instruction and property, since their results are
      already compared as text; encode use walks for the join's rewalk (46% of these
      attempts); and resolve charged visit records, which are shared objects, by memo
      key. Attempts that do round-trip average 10.7 KB (p95 36 KB, max 838 KB), mostly
      the optimized record, and decode in 156 µs on Node.

- [ ] Lower and render each function family on one compiler participant. A model of
      the frozen self-compile saves 6.2 to 12.5 s with four participants against a 3.6
      s gate, with native clone transport, ordered joins, a 5% to 15% bandwidth
      stretch and a serial owner floor of 5.3 s charged. Lowering alone or rendering
      alone misses at native transport rates, because 355 MB of native plans then
      cross a port. It needs owner joins in function order for shape and property
      layouts, constant relocation, captures and native entries, and pass-0 fast-try
      proofs exposed by callee-first position. On the native driver a participant
      isolate starts in 2 to 9 ms with the compiler graph. Installing a quarter of the
      frozen self-compile's 12,517 Core records (25.6 MB codec v1) by structured clone
      takes 0.49 s, and the context and shared tables 0.11 s; the owner spends 0.30 s
      of that serializing. Each participant adds 0.25 to 0.56 GB of peak footprint
      (1.6 GB owner alone, 2.9 GB with three participants). Native workers reject
      `resourceLimits`. Preparation and both target lowerings run as family jobs
      (`core-target-family-job.ts`) that read plain per-family rows and frozen shared
      tables and join by function index; profile builds keep them on the owner, since
      per-site profile facts write the identity-keyed `instructionSites`. A Node
      worker helper that rebuilt half the frozen self-compile's families from Core
      records and lowered them for both targets wrote the same bytes but added 1.3 s
      and 0.7 s to the two lowering phases: cloning the lowered functions back (150
      and 161 MB) took 1.2 to 1.4 s per round against 0.9 to 1.0 s of lowering moved,
      so a participant has to render the families it lowers and return C and wire
      bytes. It still needs resident records from primary-session commits, since a
      sealed program lends none, and the recipe table as numeric columns, since its
      storage is keyed by the table object. Native verification checks a direct
      entry's `unreachableCopies.source` against the owner's plan object, so the owner
      rebinds it by function and entry ID at the join. Image construction runs as
      family jobs too: owner pre-passes number files, literal shapes and property
      caches over both targets and give each family rows keyed by instruction
      position; a job converts both bodies, materializes portable suspension cleanup
      and builds the native plan, and relocation runs per family after the owner's
      relocation plan (0.16 MB of remaps). On the frozen self-compile the jobs take
      1.9 s of the 7.5 s image phase (largest family 0.34 s) and the owner keeps 1.5 s
      of the builder: layouts, relocation plan, validation, positions, host installs
      and root-map fingerprints. The converted bodies and native plans encode to 432
      MB against 311 MB of lowered functions, so the participant that lowers a family
      converts, relocates and renders it. Profile builds convert on the owner, since
      native plans read the identity-keyed `instructionSites`. A conversion job can
      also encode its runtime bodies as wire columns (`runtime-body-columns.ts`, off
      behind `RUNTIME_BODY_COLUMNS`): each body's debug-free wire record plus the
      spans of its constant operands and capture-slot instructions, 18.7 MB for the
      frozen self-compile. Relocation rewrites the recorded values, and the wire
      writer copies the bytes while a body keeps its converted instructions. Natively
      a participant hands every body back in 14 ms packed into one transferred buffer,
      against 0.89 s by structured clone (Node 6 ms against 0.83 s, Bun 5 ms against
      0.72 s). A transferred buffer costs 11 µs natively against 0.4 µs on Bun, so a
      participant packs its families. Encoding costs 0.50 s natively and saves 0.41 s
      of wire writing, so the serial compile stays within noise and the switch stays
      off until a participant returns bodies. Validation, root-map fingerprints,
      closure captures, host installs and emission setup still read objects; a decoded
      view costs 0.46 s natively, so they run on the participant. The writer trusts
      columns while a body keeps its instruction objects, so before the switch goes
      on, verification builds compare each copied body with the object encoding to
      catch an in-place edit after conversion. Native storage runs as family jobs too:
      a family's row holds the direct entries its calls, callbacks and entry overrides
      name and the runtime functions it creates closures of, and the owner's join
      checks function and entry coverage and its own root policy on every row and
      certifies the joined program itself; plans from any schedule but the owner's
      serial one validate in full against the owner's image and strings first. On the
      frozen self-compile the jobs take 3.7 s of the 3.75 s storage stage (largest
      family 49 ms) and return 18.4 MB of plans, but validating them at the join takes
      3.8 to 4.0 s, more than planning, so storage stays a serial owner stage. A
      checker that tests each stored choice where the planner made it took 2.5 to 3.0
      s against 3.5 to 4.0 s of planning, and 1.3 to 1.6 s with fast-path rows
      trusted, against a gate of 25% of planning. Most storage fields keep every
      candidate that passes a rule (elisions, definition-initialized registers, string
      comparisons, root registers), so checking one costs about as much as choosing
      it; only the fast-path search has a cheap certificate, its accepted admissions.
      Rendering runs as jobs accepted in callee-first order: a job reads only proofs
      proposed at earlier positions and reruns when the accepted proofs answer its
      reads differently. A Node worker helper rendering the later half of the frozen
      self-compile's first pass, with proofs streamed both ways, reruns 9 of 12,180
      jobs, takes 8 MB of tables in, returns 124 MB of C, and the owner accepts in 51
      ms: about 4.8 s against a 7.25 s serial first pass without shipping native
      plans, with 21% render inflation from running both halves at once. Forking
      participants from the owner instead of starting isolates costs the owner 17 to
      27 ms for the first child and 2 to 3 ms for each later one, since the first fork
      write-protects the heap, and a child needs no setup. Children computed their
      shares of the frozen self-compile with byte-identical output at two and four
      participants, but each held 0.8 to 2.8 GB of private memory (`phys_footprint`)
      against a 0.25 GB gate: the collector keeps mark colours in object headers, so
      any major-cycle work in a child copies every page with a live object, and a
      child also reuses the 256 MB nursery and holds its encoded results. A child ran
      its share 1.1 to 1.4 times slower than serially on a quiet machine and up to 3.3
      times slower under load. Forked after storage, children can't see each other's
      proofs: acceptance reruns 361 of 12,180 first-pass jobs at two participants and
      648 at four, 28% to 45% of the serial render, and rendering took 7.30 and 6.16 s
      against 7.85 s serially. Returning 110 to 163 MB of C costs 6% to 7% of the
      moved render time to encode and 3% to decode. W60's model with these costs saves
      0.95 to 1.76 s for rendering alone. Forking for lowering and image conversion
      too, with storage on the owner and native plans and runtime bodies crossing back
      (0.9 to 3.8 s), saves 3.6 s at three and 4.1 to 4.8 s at four participants at
      low or clone transport rates, and loses time under load. In the four-participant
      stage probe a child crashed twice in a GC sweep (a dead Map's storage pointer
      read 0x400). Before a fork primitive can pass the memory gate, the runtime must
      be safe to fork mid-compile, a child must finish or skip major-cycle work, and
      its nursery must shrink.

- [ ] Choose a render share rule for more than two participants. Streaming proofs
      leaves 9 reruns when the helper takes the later half of callee-first order, but
      224 to 509 when shares interleave. Measure three and four shares on the native
      driver with per-family residency. Forked children can't stream proofs. With a
      rule that keeps a caller with a proven callee's participant within 5% load
      slack, they rerun 361 jobs at two shares and 648 at four, and acceptance costs
      28% to 45% of the serial render.

- [ ] Pass the consumer's root policy to storage validation at C emission and at
      compiler-artifact restore (conservative for native C, precise for Wasm), and
      stop certifying decoded plans on the codec's trusted-producer flag. Both now
      only require one policy across the program, so a program relabeled as a whole
      fails only where its roots differ.

- [ ] Persist primary attempts across builds. In one process an attempt already
      commits from bytes (`roundTripAttempts`): reads, staged writes and its own
      exclusion witness have a data form, checked at the serial position and
      published through ordinary primary publication, with byte-identical output on
      the frozen self-compile. Across builds it still needs symbolic names in the
      attempt's function dictionary, a symbolic witness revision instead of the
      per-process serial, an attempt store keyed by input revision, and the symbol
      namespace inside the primary loop. After a one-function edit of the frozen Node
      self-compile, 12,510 of 12,593 input records keep their symbolic revision.
      Attempts with a data form save about 0.17 ms each over a rerun, about 1.1 s on
      Node, before cache I/O. Program flow and cross-call transforms still rerun. On
      the DX app's leaf edit the primary loop is only 4% of the rebuild.

- [ ] Reuse native lowering and rendered C across `build` processes of large programs.
      After a one-function edit of the frozen Node self-compile, lowering and C
      emission rerun in full although 738 of 739 C units come out byte-identical;
      after an edit that shifts IDs only 158 do, because link tables and lowered plans
      name functions, strings, globals and layouts by number while the C bodies stay
      equal. The opt-in key per prepared function (`nativeFunctionKeys`) is sound and
      complete on both edits: 3 and 14 keys change, none stale, and every unchanged
      function keeps its key. Cold, keys with their record references cost +2.8%
      instructions, +2.5% CPU and +1.5% wall, above a +0.5% budget. The key pass takes
      0.44 to 0.49 s for 50M words: Core blocks with their payloads 0.21 s, recipe
      rows 0.06 s, sealing 0.05 s, instruction facts 0.03 s. References add 0.23 s of
      origin walk and 0.06 s more to Core construction. Memoizing obligation ids or
      nested payload objects saves words but no time, and short strings hash inline
      because a memo lookup costs more. The levers left are interning instruction
      payloads by content in the Core store, so each distinct payload (131k of 556k)
      hashes once, and recording references during semantic analysis instead of a
      separate walk. Rendered C is stored by key in the Maligator cache
      (`src/native-render-cache.ts`): `build` opts in with `MAL_NATIVE_RENDER_STORE=1`
      and the self-compile bench with `MAL_SELF_COMPILE_RENDER_STORE`. Segments of
      binary records live under the compiler identity, and a build appends only what
      it rendered. Records name other functions by symbol stem and the identity lanes
      keys hash them by, so callers of a changed function restore, and warm, restarted
      and fuzzed builds emit C byte-identical to a cache-disabled build. After the
      ID-shifting edit 12,166 of 12,181 renders restore and after compareKeys 12,177;
      the rest have new keys. On the native driver C emission drops from 9.0 to 3.1 s
      and from 10.4 to 2.6 s, wall by 5.0 and 8.9 s of about 80 and instructions by
      6.6 and 6.9%, so the saving approaches the emission it removes, less the key
      request. Cold, the store costs 2.9 to 3.0% more instructions on the native
      driver (+31.5 to 32.8 G). Writing 237 MB takes 0.77 to 0.87 s, close to Node's
      0.6 to 0.8 s: file writes 0.16 s, SHA-256 0.08 s, encoding about 0.19 s, and
      about 0.2 s of lazy sweep from an earlier collection, which a store-off run
      leaves unpaid at exit. Even a free write would leave about +2%, nearly all of it
      the key request, which adds 1.0 to 1.2 s natively (its hasher runs 4 to 7 times
      slower than on Node; see "Give the native key hasher Node's speed"). Warm
      emission still spends 0.8 to 1.1 s reading and decoding records and 1.6 s
      outside rendering: image validation, partition hashing, image parts and
      reference preparation. The store adds four modules to the CLI's static imports;
      in source mode `bench:dx`'s dev leaf edit may run 15 to 20 ms slower (ranges
      overlap), and the native CLI pair is unmeasured. Overlapping the write with
      clang in `build` saves at most the write, and only on the native CLI, whose
      waits poll. Lowered products can restore by the same key: after both edits every
      function whose key recurs has the same runtime body, native body, native plan,
      storage plan and emission references once functions, strings, bigints, globals,
      positions and files map to identities (12,730 and 12,741 functions, none stale).
      Restoring them all skips about 10.8 s of native stage work: storage planning 3.7
      s, the runtime target 3.6 s and the native target 3.5 s. Storage plans are 1.39
      MB with function references only and encode in 0.06 s natively, but validating a
      restored plan in full costs 4.1 s natively, more than planning it, so restoring
      them pays only if a plan can join certified by its key, record digest and
      capture view, which page rule 9.3 doesn't allow yet. Runtime bodies follow as
      the existing wire columns with function, global and file spans added (decoded
      view 0.46 s). Native bodies and plans pay only as relocatable records with a
      summary for emission: decoding them costs about 3 of the 3.5 s they save. Take
      the bytes from the compiler artifact `build` already writes; a separate store
      encodes 75 MB in 4.1 s natively. Then run the store by default once the key
      request is cheap.

- [ ] Recheck capture compaction before restoring a stored render. Compaction runs
      after native function keys are taken, so an edit that drops a closure's last
      read of a captured binding shrinks the owner's layout and moves an unchanged
      sibling's `LOAD_CAPTURED` to a lower slot while the sibling's key recurs. The
      render store then restores C that loads the old slot (`f = () => (false ? a : 0)
      + c` beside `g = () => c * 10`). A record should name the capture view it read
      (each capture operand as owner identity and slot, the owner's captured count,
      mapped slots and capture values) and miss when it changed. The edit fuzz needs
      an edit that removes a captured binding's last reader.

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

- [ ] Maintain the structural CFG across edits instead of rebuilding it. With one
      control-flow bundle per function store, the frozen Node self-compile still
      builds about 62k ordinary and 21k exceptional structural CFGs, one per `cfg` or
      `exceptionFlow` version. Block-parameter edits bump `cfg` although ordinary
      edges don't read parameters, so splitting that domain could drop more builds
      once the passes that wake on `cfg` are audited. Only 7.7% of CFG commits change
      edge arguments alone, so reuse needs editors that patch the adjacency, or a CSR
      adjacency they can patch; the adjacency arrays have about 160 readers.

- [ ] Give the native key hasher Node's speed. The render store's function key request
      (`native-function-key.ts`) runs 4 to 7 times slower natively than on Node, 1.0
      to 1.2 s on the frozen self-compile, and `attributeObject`'s for-in walk is its
      largest part. Generated code keeps public class fields and the numeric arguments
      of methods boxed, since public fields get no value-kind facts and a method
      called with boxed numbers gets a generic entry. It reaches typed-array
      `.length`, typed-array element stores, `charCodeAt` and missing-property loads
      through runtime calls. Give public fields value-kind facts, methods called with
      numbers a direct numeric entry, and typed arrays and `charCodeAt` inline fast
      paths; every compiled program that hashes or packs bytes pays the same calls.
      Natively, typed arrays in class fields, plain object fields or method arguments
      read at 4 to 5 ns per element through `mal_vm_typed_array_try_get_index` (Node
      2.3 to 2.7 ns, Bun 1.1 to 1.4 ns), the speed of object fields; one bound from a
      module constant into a local reads at 0.9 ns. DataView reads and writes are
      runtime calls at 7 to 15 ns (Node 1.1 to 2.1 ns). The program image's wire
      writer and the runtime body column encoder run 2.5 times slower natively than on
      Node (458 against 175 ms for 12,744 records). Columnar compiler data gains
      nothing natively until these get the local fast path.

- [ ] Keep Core function store columns in typed arrays. The columns are growable JS
      arrays that scavenges copy and promote: 1.3 of 12.3 GB sampled survivors on the
      frozen Node self-compile. The kernel caches column references, so growth needs
      resizable buffers or a rebinding step, and reads past a column's logical length
      must still return `undefined` where callers rely on it.

- [ ] Measure a single numeric discriminator per target instruction, deriving names
      for diagnostics and readers that need them. Storing both fields cut frozen
      self-compile instructions by 0.2%, below the 0.7% landing threshold.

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

- [ ] Fold a module `let` whose writes all store the same primitive, such as
      `export let x = 5; if (flag) x = 5;` read as `x + 1` in an importer. The static
      cell index treats only `const` bindings and immutable self-references as closed,
      so even a `let` export written once stays a cell load. In a closed program every
      writer is visible, so the index could own module `let` slots and fold when every
      non-empty write stores the same immutable primitive. The self-compile's module
      `let`s are nearly all lazy caches with differing writes; do it when a workload
      reads such a binding on a hot path.

- [ ] Forward a live module binding across a known call, so `before = n; bump();
      after = n` folds to 5 and 6 when `bump` assigns `n = 6`. This needs each
      binding's value on entry to a function and which writers can run before a read,
      across calls. Do it when a workload shows hot live-binding reads around calls.

- [ ] Resolve a namespace read whose key comes from a small literal set, such as
      `ns[flag ? "a" : "b"]`. It takes the runtime lookup and keeps the namespace
      object alive. Rewriting it to `flag ? ns.a : ns.b` in the frontend would resolve
      each arm to its binding with its own initialization check. Do it when a program
      hits it.

- [ ] Make a dynamic namespace lookup such as `icons[name]` cost about one
      comparison. A binary search over 400 exports spends most of its 104 ns in the
      nine ordered string comparisons, against 59 ns in Bun and 152 ns in Node. The
      key arrives as an interned atom, so an index ordered by atom identity or hash
      next to the code-unit-ordered export list would make each step an integer
      comparison.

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
      transition keys, so object tracing visits them only under the verifier. Earlier estimates put type-driven pretenuring,
      pointer-free layouts and barrier elision individually below 0.3%.

- [ ] Keep guarded constructs of small constructors off the shared inline budget. A
      direct eval anywhere makes every global binding assignable, so `new C()`
      through a global needs a guarded inline from the cross-call generated-code
      budget, while a closed target lowers to a known-shape allocation without one.
      In the v8 benchmark bundle that budget, 1,086 units for the whole program, runs
      out. EarleyBoyer retires 101.1G instructions with its one direct eval and 92.2G
      without it, and its recursive rewrite and unify functions still construct
      `sc_Pair` out of line: `mal_vm_construct_with_native_target` takes about 16% of
      its samples. Ranking sites outside loops in run-once functions last frees the
      190 units the module body spends, but the call-frequency estimate rates the
      recursive sites at 0.25 to 0.9 executions, because their entry is a callback the
      graph can't see and two recursion rounds barely lift a cycle. The freed budget
      then goes elsewhere: EarleyBoyer -0.26%, DeltaBlue +4.2% instructions. Keep a
      guarded construct off the budget when its guard and body, under the estimate
      the budget already uses, are no larger than the call they replace. Otherwise,
      weight recursive cycles in `CoreCallFrequencies`.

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

- [ ] Wake native `dev` on in-place project edits without the wait worker. An
      in-place write keeps a directory's membership, so the native waiter misses it
      and the coordinator finds it at its 50 ms poll. Routing native `dev` through
      the Node watcher kept leaf-edit instructions flat (+0.16% to +0.42% in three
      pairs) while leaf-edit wall fell 7% to 22% in five of six pairs (indicative).
      Watching package directories costs 0.71 B instructions (+43%) on cached `dev`,
      because macOS `fs.watch` opens every regular file in a watched directory; the
      FSEvents entry under host work removes that. Measure the latency gain on a
      quiet machine before switching.

- [ ] Measure whether the GC should collect sooner when large string backings
      accumulate on a small live heap. Encoding a 64 KiB Buffer directly into
      Latin-1 cuts allocation from 144.4 to 48.4 MiB across 576 encodes. The
      4 MiB allocation trigger then runs 14 collections instead of 37. Peak RSS
      rises from 7.3 to 13.2 MiB with the same retained bytes per output (Node
      54.4, Bun 34.0). Aim for about 7 MiB while preserving 0.61 instructions/byte
      and the 63.8 MiB peak on 16 MiB inputs. Check retained strings and other RAW
      allocation workloads.

- [ ] Reduce memory retained by Node-policy ports with a paused receiver. A poster
      paces briefly when its peer is draining, and a paused peer must still accept
      posts until it can drain, including when it waits for the poster to notify it.
      With both isolates running, `worker-transfer-64b` takes about 268 ns per
      crossing against Node's 812 ns and Bun's 483 ns. Measure retained bytes while
      the receiver is paused and keep the running case as a control.

- [ ] Profile the remaining gap on public semver parsing. Strict x-ranges,
      comparators and hyphen ranges have complete plans. Loose forms use the
      general engine when the first ordered path cannot settle the captures.
      Version and range parsing saves 3% to 5%. Strict version parsing alone
      runs at 2.4x Node's instructions. An isolated one-capture route hit costs about
      1,297 instructions against Node's 789 and Bun's 641 after writing capture
      strings directly into the result. Profile the matcher and result property reads.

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

- [ ] Close the remaining Express instruction gap on pipelined and in-process requests.
      At eight pipelined requests, Express JSON takes about 173k instructions per
      request against Node's 210k and Bun's 149k. Raw-body POST takes about 91k
      against 105k and 88k. These are indicative local measurements. The in-process
      mix takes about 72k with pre-parsed bodies and 106k with real parsers, against
      Node's 64k and 89k and Bun's 47k and 70k. Profile the inherited property reads
      and router dispatch that remain when the transport and response serialization
      are out of the picture.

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

- [ ] Split a loop environment that mixes read-only and written bindings, such as
      `for (let i = 0, hits = 0; i < n; i++) readers.push(() => i * 10 + ++hits)`. The
      iteration scope is either virtualized or copied as a whole, so the written `hits`
      keeps `i` in the copied environment too. Keeping `i` in SSA needs a scope whose
      slots live partly in SSA and partly in the copy. Do it when a workload closes over
      such a loop head.

- [ ] Forward several members of a private captured holder, such as `ops.add(x)` and
      `ops.sub(x)` on `const ops = { add, sub }`. Forwarding stores the selected
      member's closure in the holder's captured slot, so each further member needs a
      slot of its own, and only the frontend sets a function's captured count. Do it when
      a workload calls several members of such a holder on a hot path.

- [ ] Defer a captured rest array past an unrelated `try`/`catch`, or in an async
      function. Deferral skips every owner with a handler block and every async owner.
      A handler needs proof that its catch cannot reach the array; an async owner has
      to create the array before its first suspension, while its arguments are still
      available. Do it when a workload hits either.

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
      allocation dominates. A definition that describes the copied values can also
      carry a pointer mask, so the GC skips captures proven numeric. On its own, a mask
      saves one load and compare per numeric slot of closures that mostly die young,
      and a wrong bit frees a live value.

- [ ] Reduce fresh stream construction cost while preserving first-use and HTTP
      costs. A Readable, Writable, Duplex or PassThrough and its high-water-mark
      reads take about 1,579, 1,646, 2,262 and 2,226 retired instructions and
      allocate 352, 416, 608 and 736 bytes. Reusing the same state cells saved
      248, 280, 531 and 542 instructions, but JavaScript can retain and mutate
      each state independently. Grouping the receiver and its states would charge
      384, 384, 640 and 768 bytes and retain the whole group for one escaped state.
      Deferring both states cut allocation to 160, 160, 160 and 288 bytes but
      raised construction plus the first Readable and Writable state reads from
      2,218 to 3,077 and 2,286 to 3,128 instructions. Keeping the states eager
      with compact property storage and allocating error storage on demand used
      320, 384, 544 and 672 bytes. Against the receiver-only change, Express raw
      rose from 103,528 to 103,761 instructions per request and raw-body POST at
      depth one from 120,201 to 123,247. Keep first state reads, Express and HTTP
      in the gate for another layout.

- [ ] Reduce the remaining node:stream instructions for a Writable that completes
      in a microtask and for sustained 24-byte data listeners. The microtask sink
      takes about 10,610 retired instructions per chunk (Node 11,227, Bun 10,393)
      and the 24-byte listener 481 (Node 456, Bun 832). Check backpressure, file
      and HTTP throughput, and peak RSS.

- [ ] Close the remaining EventEmitter gaps. Emitting to a persistent listener
      takes about 320 retired instructions (Node 247, Bun 64), and two symbol
      listeners 595 (446, 144). The once wrapper stays constructible and allocates
      about 224 bytes per cycle. Storing every native function's captures at a
      fixed offset saved 37 instructions and 32 B per cycle and 304 B in hello,
      but cost 0.1-0.5% on Express and HTTP upload and 0.3-0.4% on self-compile,
      so shrink the wrapper itself instead. Five listener adds and removes on an
      IncomingMessage take 4,099 (Node 3,932, Bun 2,102), about 310 above the cost
      before Readable started tracking data listeners for pipe state reuse. Express
      with raw bodies takes 103,428 per request (Node 93,914, Bun 91,934).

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

- [ ] Measure Express and the frozen self-compile now that unused `loadCallee` reads
      are dropped and named function expressions inline. A CommonJS export loop ran
      5.6x faster; the uncached compile of `native-root-planner.js` moved within noise
      under load. Confirm under matched load that the extra inlining and the
      constructor return-kind proof keep compiler cost flat.

- [ ] Resolve finite method writes through proven closed module slots across instantiation
      and body functions, recording incremental dependencies on every contributing store.
      Require ES-module finite-call-target parity and real repeated-call benefit, with
      bounded solve work and conservative dynamic/escaping-store fallback.

- [ ] Use the existing complete mixed-text workload to select one leading construction,
      replacement, JSON or checksum-traversal cost, including rope rebuilding where
      exposed. Confirm through ordinary paired builds with full checksum and
      encoding/surrogate controls, rejecting work that merely shifts cost between
      construction and traversal.

- [ ] Reduce Darwin loopback delivery time for a single HTTP/2 session while keeping
      the cost of concurrent transfers flat. A single session trails Node by about 5%.
      Both runtimes answer a socket read before their next kernel poll. Sending DATA
      in half windows and returning credit at read completion puts DATA and credit in
      flight together and closes the gap. It costs 15-19% more instructions per KiB
      and slows eight concurrent downloads by 17%. Linux arm64 has no comparable poll
      delay and already beats Node on both transfers. The earlier 0.68-0.83x download
      times compared warm reads with the previous Maligator build on a loaded machine,
      with one session.

- [ ] Read into warm memory for readers that keep whole chunks, such as bulk node:net.
      Each read gets a fresh buffer that the reader holds until GC, so the kernel copies
      into cache lines gone cold, which on Darwin loopback doubles the time in `read()`.
      The warm per-thread buffer with exact-size copies that HTTP/2 sessions use costs
      +30% instructions on bulk node:net, and zeroing the fresh buffer before `read()`
      costs +20% for less gain. Measure both on x86 Linux, where `rep stosb` and the
      kernel's copy behave differently.

- [ ] Measure a Fetch client thread under busy JavaScript and on concurrent downloads
      dominated by TLS or decompression. Compare several keep-alive chains and one
      sequential chain. Include single-core and CPU-quota containers, where body
      handoff and cross-thread backpressure compete with the same JavaScript work.

# ECMAScript correctness

## Modules and agents

- [ ] Finish dynamic-import resolution, import attributes and evaluation order across
      compiled, interpreted and runtime-loading paths. `import()` from eval code and
      computed specifiers need runtime loading of targets outside the static graph.
      Preserve top-level-await sibling scheduling and fulfillment/rejection order. A
      compiled Prettier CLI rejects every JavaScript config file (`prettier.config.js`
      and friends) and plugin package, because it imports them with
      `import(pathToFileURL(file).href)`.

- [ ] Warn at build time when a module behind a literal `import()` cannot load or link.
      The import rejects at run time as the specification asks, so a typo in a lazily
      loaded file now shows only once the program reaches it.

- [ ] Check a project's own files before its packages in `dependenciesUnchanged`.
      Modules are keyed by their real path, so linked package files now sort before
      the project's and a leaf edit finds its changed file 1 to 5 ms later on the DX
      app. Keep a change that brings the DX leaf edit back within 1% with identical
      output.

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

- [ ] Canonicalize non-unicode ignore-case RegExps as the spec does. The vendored
      regress engine's `fold_code_point` and `unfold_uppercase_char` skip the rule that
      a code unit at or above 128 never canonicalizes below 128, so `/(ſ)/i`
      matches "s", the three failing assertions of
      `staging/sm/RegExp/ignoreCase-non-latin1-to-latin1.js`. Character classes close
      under Unicode simple case folding even without `u`, so `/[K]/i` matches "k".
      A fixture of 1,210 cases differs from Node in 42. The rule is small; a
      Canonicalize closure for non-unicode classes is moderate; the SpecialCasing
      exclusions need tables regenerated from the pinned UCD archive.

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

- [ ] Make a mapped arguments object's own descriptor follow its parameter. After
      `value += 1` in a sloppy function called with 40,
      `Object.getOwnPropertyDescriptor(arguments, "0").value` reports 40 where Node
      reports 41, on both backends and with either primordial policy. An arguments
      exotic object's [[GetOwnProperty]] reads the mapped binding (ECMAScript
      10.4.4.1); `tests/local/own-descriptor-value.cjs` can then compare that case
      against Node instead of against the materialized descriptor.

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
- [ ] Link Intl for locale methods a program reads under a computed or reflected key.
      `date[key]("de-DE")` with `key` set to `toLocaleDateString` prints `1970-01-01`
      instead of `1.1.1970`, because an unknown key selects no Intl service. Linking
      them for every unknown key adds about 12 MB of ICU data, so prefer a proof that
      the receiver is a Date, Number, BigInt, Array or String.
- [ ] Name the callers behind a combinator or an async generator in async stack traces.
      An error created after an `await` lists every async function that awaits the
      resumed one, but the chain ends at `Promise.all`, `Promise.any` and at the
      consumer of an async generator's `next()`. Node adds `at async Promise.all
      (index 0)` and the consumer.

# Eval, Function, and Realms

## Realm correctness and runtime capabilities

- [ ] Decouple the runtime compiler from the application's RegExp capability, so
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

- [ ] Decide whether to move native TLS from ring to AWS-LC; the decision is parked.
      At matched AES-128 over 64 KiB transfers, ring takes 8,317 instructions/KiB,
      AWS-LC's AES-GCM alone 6,918 and the whole aws-lc-rs provider 6,947, against
      Node's 9,380 and Bun's 7,490. With default ciphers the three take 9,366, 8,009
      and 8,035 (Node 10,433, Bun 7,500). A fresh HTTPS request takes 9.90M, 10.01M
      and 9.67M instructions (Node 17.60M, Bun 11.72M). The TLS executable grows from
      8.52 MB to 9.27 MB with the AES-GCM mix and 10.32 MB with the whole provider,
      the release archive by about 4.5 MB, a cold archive build by 65-84 CPU seconds,
      and the notices by 47,771 B. Licenses are ISC, Apache-2.0, MIT and
      BSD-3-Clause, and the build adds cmake and dunce. Wasm would keep ring. The
      options are the whole provider on native, AES-GCM only, or staying on ring.

- [ ] Find why Node on Linux reports a TCP reset of an established `node:tls` server
      socket as a clean end (`close` with `hadError` false), while Node on macOS,
      plain `node:net` on both, and Maligator report ECONNRESET. Match it only if it
      is Node's TLS read path rather than a libuv epoll artifact. The relay case in
      `tests/local/node-tls-server.mjs` reproduces it under `node:26` in a container.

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

- [ ] node:http pipelining: dispatch requests while earlier responses are pending,
      with a bounded queue of responses that still go out in order. The codec
      checks the next head while a response is pending, then parks a valid head
      until that response finishes. A body error in the parked request or a head
      error after it reaches `clientError` later than in Node.

- [ ] node:http socket data: run prepended `data` listeners before the HTTP parser.
      They see a rejected read after `clientError` today.

- [ ] node:http socket inactivity: expire sockets through host timers, as node:net
      does, which re-check the idle time when they fire. The transport's reactor timer
      now queues a host timer at its expired deadline, so the timeout runs in order
      with the JavaScript timers of that poll. The reactor still handles I/O before
      timers, so data that arrives during a stall refreshes the socket before its
      expired deadline is seen, where Node's timers phase expires the socket first.
      About 150-200 lines. The constraint is the timer's target: a connection has no
      JavaScript object until its facade exists, and its C state is freed on close,
      so the timer needs an id table or a facade created when it is armed.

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

- [ ] Revisit the Web Streams DEFLATE encoder with the next codec change.
      Gzip and raw round trips took 6,287/6,588/6,412 and 6,296/6,129/6,146 ns/KiB
      on macOS, and 8,356/9,237/7,132 and 8,450/10,845/6,612 on Linux arm64
      (Maligator/Node/Bun, indicative). On macOS, Node overlapped encode and
      decode on worker threads by about 1,100 ns/KiB. With matched settings, Bun
      used 13% fewer encoder instructions than zlib-rs and Node. Single-shot
      gzip took 86.5k/86.3k/75.5k instructions per KiB and raw DEFLATE took
      85.6k/85.6k/74.4k. Profile the hash and match loop in `deflate_medium` and
      the Huffman work in `flush_block_only` and `pqdownheap`. `longest_match`
      uses NEON in zlib-rs and Bun. Batching and native CPU tuning left encoder
      instructions within 0.3%. The round-trip fixtures already use the full
      Rust archive. Giving standalone Web gzip the same hardware CRC32 moved
      encode from 6,025 to 5,775 ns/KiB on macOS and 6,852 to 6,692 on Linux,
      and added 217,456 and 246,856 bytes to a CompressionStream-only executable.

- [ ] Measure running zlib stream chunks on the blocking pool, as Node's threadpool
      does. A server that compresses responses then keeps its main thread free, and
      an encode-decode pipeline overlaps across threads. Price it on gzip responses
      from an HTTP server and on a compression round trip, once the pool batches its
      wakeups, and keep small chunks inline where the handoff costs more than the
      codec.

- [ ] Reduce stream promise churn. `node-stream-from-web` takes about
      310/390/302 ns/chunk, `web-stream-from-async-iterable` takes
      163/187/155, and `web-stream-tee` takes 241/365/213 in Maligator, Node,
      and Bun respectively. Use native read requests in the Node adapter and
      keep chunk delivery at the existing microtask boundary.

- [ ] Reduce the remaining compiled for-await dispatch costs. Bound requests on
      async generators, Web streams and node:stream Readables skip unobservable
      iterator result objects.
      Compiled coroutines receive resume inputs without storing them in a snapshot.
      Hoisting next-method classification to GetAsyncIterator needs an IR value
      that survives the loop's suspensions. Keep the bound and generic await
      emission distinct to preserve LTO inlining on fetch-body loops.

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

- [ ] Curate server-main variants of the in-flight abort and streaming upload WPT
      that share files with browser network partition tests or require HTTP/2.
      Extend the loopback handlers for those variants.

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

- [ ] process.stdin: build it as a Readable stream, like Node's `tty.ReadStream`,
      `fs.ReadStream` or pipe socket by descriptor type, created on first access.
      It is an EventEmitter with only `fd` and `isTTY` now, so `setEncoding`, `read`
      and async iteration throw. Prettier's `--stdin-filepath` (get-stdin) fails on it.

- [ ] Reduce the 81-instruction warm dispatch of a native method on a watched
      prototype only together with a workload that pays. A receiver-identity row
      cut the 57-instruction lookup to 35 and buffer-frame-parser instructions by
      3.7%, but frame time stayed within 0.3% and raw Express (5.8 of 21.45
      watched calls hit) moved +0.21% (interval -0.33..+0.31%), so it was dropped.
- [ ] Profile dense byte-array conversion and UTF-8 on routed requests. Dense
      byte arrays previously took about 186 CPU ns per conversion, against
      Node's 93 and Bun's 61. With 16 ASCII bytes, the local UTF-8 matrix puts
      `Buffer.from` at 74/67/63 ns and `Buffer.write` at 25/21/21 ns in Maligator,
      Node, and Bun. Decoding 32K mixed BMP code units takes about 37.5/20.9/22.7
      µs. Profile the scalar validation cost on a real mixed-width payload.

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

- [ ] Close the child-to-parent JSON IPC gap. `fork-ipc-json-from-child` takes
      about 868 ns per message against Node's 917 ns and Bun's 813 ns with reusable
      short write frames. Measure the parent's receive and dispatch costs while
      preserving message order, send callbacks and disconnect behavior.

- [ ] fs: use FSEvents to reduce file-descriptor use for large macOS watch sets, Linux
      recursive-watch symlink entries (Node reports their events and link-target
      changes as 'rename'), fs.openAsBlob, readdir's
      `encoding: "buffer"` and lchmod on macOS.

- [ ] Apply local bind and BlockList options to outbound sockets, including
      per-address bind and policy errors. Add dgram source-specific membership and
      collection of sockets that are never closed.

- [ ] node:http2: send ALTSVC and ORIGIN frames from `altsvc()` and `origin()`, and
      emit the client session's 'altsvc' and 'origin' events, and add received ORIGIN
      frames to `originSet`.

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

- [ ] Tune blocking-pool spinning under HTTP load. The CPU-sized pool raises
      P-256 sign throughput with 64 in flight by 73% on macOS and 13% on Linux,
      and a three-lane stat-then-sign mix by 36% and 31% in local paired runs.
      The stat-then-sign HTTP server at 64 connections uses 0.85% more retired
      instructions per request on macOS. Under shared load, macOS HTTP ranges
      move from 18.7-105.4k to 20.5-98.7k requests/s (-7.7% paired median).
      Linux ranges move from 88.0-182.2k to 71.5-189.1k (+5.5% paired median).
      For 2,048 stats spaced by a 1 ms timer, median process CPU moves from
      231 to 227 ms on macOS and 233 to 215 ms on Linux. Idle CPU stays below
      0.01 ms in each three-second sample on both hosts.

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
      Node passes the raw socket. An https.Server hands one socket to 'connection' and
      'secureConnection', where Node passes the raw socket and then a TLSSocket, and
      needs TLSSocket-like sockets for 'tlsClientError'.

- [ ] modules: make dynamic CommonJS wrapper `require` opt-in. Enable the runtime
      lookup and retain the builtin loader together when the option is selected. Until
      then a computed `require(name)` in a CommonJS module, and its `require` passed to
      other code, reach only the built-ins a program links already. With eval, an
      unknown `node:` name throws MODULE_NOT_FOUND where Node throws
      ERR_UNKNOWN_BUILTIN_MODULE. Add `module.require`, which has no implementation.

- [ ] modules: createRequire with a computed specifier, or a base other than
      `import.meta.url`, resolves only what the module graph bundled from literal
      specifiers. A computed bare specifier in import.meta.resolve, including one
      produced by a package import pattern, needs a resolution recorded in that
      module's ahead-of-time image. Invalid package import targets, configurations and
      wildcard captures still differ from Node in their error codes or messages.

- [ ] primordials: name `engine.primordials: "mutable"` in the "Cannot define
      locked primordial property" error. Locked primordials stay closed to new keys,
      so polyfills such as reflect-metadata only run with mutable primordials.

- [ ] undici as an npm package (apns2, the Elasticsearch client): its HTTP/2 path
      works. Its HTTP/1 parser ships only as WebAssembly: implement the WebAssembly
      JS API or resolve `undici` to a module backed by the native HTTP client.
      Prettier's flow parser also ships as WebAssembly: a compiled Prettier aborts on
      Markdown code blocks marked `flow` and leaves them unformatted.

- [ ] errors: use V8's TypeError messages for property reads on null or undefined
      ("Cannot read properties of undefined (reading 'x')") and for iterating a
      non-iterable ("x is not iterable"). Apps and libraries match on that text.

- [ ] toolchain: `maligator ffi --target <triple>` calls `inspectToolchain` directly
      instead of `nativeToolchainOptions`, so it never installs the pinned Zig and a
      consumer without Zig on `PATH` gets "Zig was not found on PATH".

- [ ] ffi: `ffi check` builds a shared shim per library and reports whether a development
      run would load it or need a linked runner. `run` and `test` link the library into
      the executable, so drop the report, its `development` field in the JSON output and
      `development-shim.ts`.

- [ ] ffi: portable images cannot use C libraries. A portable build runs no linker, so
      the driver rejects a program that configures `ffi` with "FFI libraries require
      native executable output with a production linker". Link the C adapters into a
      runner prepared for the program, or load them from a shared library next to the
      image, then run the FFI fixtures on both products.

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

- [ ] vm's SourceTextModule, SyntheticModule, measureMemory and DONT_CONTEXTIFY, an
      importModuleDynamically callback, and file specifiers for
      USE_MAIN_CONTEXT_DEFAULT_LOADER, which reaches the linked built-in modules only.
      Also the collection of realms whose contexts are gone, each of which keeps its
      sandbox alive.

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

- [ ] node:stream: add the legacy `Stream.prototype.pipe`, report `closed` as false on
      an open Hash (undefined today), match a used Cipheriv's own keys (7 string keys
      against Node's 8, and different symbols), and print the Readable async iterator
      as `[object Object]` like Node 26 instead of `[object AsyncIterator]`.

- [ ] node:stream: profile the async iteration gap in `Readable.from(array)` and
      real HTTP bodies. Compare them with the push-driven `node-readable-iterate-*`
      and `node-http-incoming-iterate` controls to isolate iterable production and
      socket delivery costs.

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

- [ ] Measure the trigger minors' promotion share without promoting a full nursery.
      Splay's removed tree nodes still point at the node inserted in the same step, so
      its trigger minors promote 94% of their nursery, while a cycle's remark minor,
      which skips the remembered owners the major left unmarked, promotes 27-42%. The
      minor that brings promotions up to the last major's live size owes a major that
      waits for the next trigger, up to 256 MiB later. Starting a cycle in place of
      each minor whose last measured share predicts that debt, with the next trigger
      as far away as the replaced minor would have put it, ran Splay at 4x the
      fixed-run harness on 7.6% fewer instructions, a 344 MiB instead of 486 MiB peak
      (Node 400, Bun 231) and 0.83 s instead of 2.0 s of pauses. That keeps the share
      the last trigger minor measured forever. Lowering it after each predicted cycle
      until a minor measures it again runs that minor on a 256 MiB nursery: 2.1% fewer
      instructions but a 524 MiB peak. Starting the cycle at the usual trigger, twice
      the live set, marks more per allocated byte than the minor and the owed major:
      2.4% fewer instructions at 1x, where the heap still grows, and 5% more at 4x.
      Requesting the collection right after the owing minor cost 6-10% of Splay's
      instructions, and capping the nursery trades instructions for RSS at every size
      (16 MiB: +13% instructions for 250 MiB). The remark minor's share is a lower
      bound for a trigger minor's, but it misses Splay's debt by 3 MiB at 256 MiB.
      Measure the share with a minor that marks without promoting, or probe at growing
      intervals on a nursery of twice the live set, so that no suite, neither
      `bench/javascript*.mjs` workload, and neither Splay nor EarleyBoyer at 4x loses
      time or peak RSS.

- [ ] Stop stale native-stack words from keeping finished data alive. In
      `bench/javascript-v2.mjs`, a codegen change in the records phase left its 2,048
      records (about 280 KB) live through the only major collection and until exit:
      +1.5% peak RSS and +0.07 ms max pause, with identical allocation. Scrubbing the
      stack below `main` before the next phase did not release them, so the word sits
      in a frame that stays live across the `await`, such as the job loop or coroutine
      resume. Find that slot, then clear it or make the frame's roots precise.

- [ ] Shade only a resumed coroutine's traced spills while marking. A compiled resume
      that finds marking active records and clears every snapshot slot, scalars
      included, after the resume seam already shaded the whole frame, so each restored
      heap value enters the SATB buffer twice. Record and clear only the slots the
      suspension plan traces, then stop shading compiled frames at the seam once an
      audit shows the resume switch removes every edge the frame loses, including
      async-generator yields and return and throw resumes. The switch keeps its own
      record because a compiled entry can poll, and start marking, before it runs. Take
      this up with a workload that resumes many coroutines during marking.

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
- [ ] Decide whether to retain the existing ephemeron pending index using a representative
      weak-cache workload and a no-weak-entry control, recording scan work, total CPU,
      pause time and bounded index memory. Remove or simplify the optimization if it
      cannot pay; preserve weak-cleanup SATB correctness independently.
