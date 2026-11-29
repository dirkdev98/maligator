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
  rebuilt native compiler.
- Remove a leading runtime-owned stream, allocation, string or collector cost in a
  representative application.
- Extend native specialization only where a current method, field, cursor or
  callback consumer can repay the extra proof and generated-code work.
- Keep actor, GUI and constrained-target features on their own product track.

Inventory and coverage ledgers record proved behavior; pending cells do not by
themselves commit the project to optimizing every API.

## Verification workflow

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

- [ ] Bound the end-to-end cost of splitter text recovery on current self-compile output
      before designing emitted read/write and control metadata. Migrate renderer and
      splitter together only if removing that work pays on both hosts while preserving
      split semantics, build time and size.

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

- [ ] Inline more of self-compile's class-method calls. Guarded read accessors at
      class-cell sites now run as one shared C function per accessor program (about
      313M hits), but other class-method calls still call generically: valid guarded
      candidates that never get a turn because the region planner's code budget runs out
      first, sites outside loops in callers the small-method gate excludes, and names
      with more than four defining classes. Guarded direct calls alone don't pay:
      `mal_vm_call_cached` already saves all but about 10 instructions per call, and
      converting 354M calls made self-compile 0.5% slower with 3.6% more code. Inlining
      saves 99 to 137 per call on small bodies, so the open question is which sites
      deserve the budget.

- [ ] Make exact typed-array element loads cheap enough to use for int32 columns. An
      `Int32Array` load still returns a boxed `number | undefined`, so a `?? default`
      and every consumer's number check stay, and the exact load checks the buffer's
      detached, shared, length-tracking and bounds state each time: +25 to +29 retired
      instructions per accessor call on self-compile's store columns. An int32 result
      kind for exact Int32 loads and a cheaper load for buffers that can't detach or
      resize would let the Core store keep its number columns in typed arrays.

- [ ] Widen body entries to the functions still on the ordinary entry: more than four
      parameters, readers of `arguments` beyond its length, rest or `new.target` readers,
      generators, async functions, class constructors and functions that already have
      typed direct entries. A rest parameter needs the arguments in memory anyway, and
      Express's `debug(...args)` already defers its array, so a body entry would save it
      little. Loads from `this` inside a body still compare its shape each time; carrying
      the caller's class-cell proof into a second entry, or a summary of what callees
      can change, would remove that.

- [ ] Widen the guarded accessor reads: typed-array element reads still fall back to
      the call, number arguments are boxed at the site and decoded again in the
      accessor (an int32-key variant would save both), and a macro for the per-site
      guard and call would shorten the generated C the splitter parses.

- [ ] Cut the compile cost of `build --production --feedback`. With feedback,
      self-compile's frontend retires about 3% more instructions than without, even when
      no pass uses the counts. The feedback code itself is under 1 s; the rest is GC:
      60 to 80 MB more long-lived data entering optimization (the parsed file, the
      resolved indexes and something feedback-dependent not yet named) costs two extra
      major collections and about 1.3 s more pause.

- [ ] Let recorded call targets reach more calls. A generic call that ran with one
      recorded source function enters that function behind a function-index guard,
      through its body entry or else its ordinary entry, and drops the builtin guess a
      method name would get (`req.get` as `Map.prototype.get`). Express's remaining
      ordinary-entry targets are mostly `debug`'s rest parameter, targets with typed
      direct entries and functions with more than four parameters. Callback and
      closure-factory specialization clone functions, and closures of a clone carry the
      clone's index, so a guard naming the original misses there (self-compile: 0.34M
      misses against 8.4M hits, too few to pay for provenance yet). Sites with two to
      four recorded targets stay generic: Express has none and self-compile about 1% of
      the recorded call volume. A method call whose property load the recorder didn't key, such as
      one that ran once after a loop over the same method, gets no target. Next:
      versions of the hottest targets that take their recorded parameter kinds unboxed.

- [ ] Make typed function versions pay before using recorded parameter kinds.
      Number variants of self-compile's 200 most-entered functions, chosen from kinds
      recorded at function entry and run through the existing canonical-dispatch typed
      entries, made it 0.63% slower: compiled frames can't tail-call, so each variant
      hit sets up a second frame, only 1.9M of about 52M variant entries came from call
      sites already holding unboxed arguments, and the hot Number parameters are int32
      ids used as keys, which gain little as f64. M6 bounds all feedback-only Number
      checks on parameters at 0.39%. A frameless dispatcher in front of the body and an
      int32 parameter ABI come first; object and `this` kinds (one class 69% of the time
      on self-compile) are where the remaining volume is.

- [ ] Revisit field kinds only as "instance of class C with this shape" kinds. Recorded
      int32, Number and boolean kinds on self-compile's class-layout slots, enforced on
      stores with a one-way per-cell generalization, measured +0.02% (no generalizations
      happened): only 27% of field loads are class-slot hits, and most of the Number
      checks M6 priced follow loads from object literals, records and arrays instead.
      A plain "object" kind removes only the tag test, not the class receiver check
      (0.47%); that needs a class-and-shape kind with shape-stability tracking, used only
      on the value after a passing class guard, with every store path checked and a
      correct continuation on a miss.

- [ ] Count calls that development builds move into their caller. Their call sites
      leave no interpreted CALL to count, so production builds see them as unknown
      hotness (40 of 1,453 cross-call transforms on self-compile).

- [ ] Let the inliner take the callees Express runs most. With feedback, calls that
      ran copy their callee's loops; the budget ranks by recorded saving and declines
      only cold candidates on Express. Still refused, in executions of a measured
      20k-request run: callees that read or write their closure environment (433k:
      `parseurl` 135k guarded, the `done` closure in `processParams` 126k), callees over
      the 16-block or 48-instruction limit (`trimPrefix` 102k), try/catch (`getPathname`
      129k; copied into the router's `next()` it gained 0.1% parsed and cost 0.45% to
      0.9% raw, cause unknown) and closures over the callee's own locals (30k). A
      closure-environment prototype read through the admitted closure's `creation_env`
      and lost 1.14%: it missed the capture-values display the callee's own body reads
      in one load and kept closures allocated, so a repeat should read at the capture
      index or resolve module scopes statically. On self-compile the biggest declined
      volume is hinted guarded calls and accessors, which need their own measured
      saving to compete; callbacks a development build inlines everywhere have no
      entry count. Inlining a constructor call drops the number fact of a field read
      after it. Other consumers measured not worth building: guards per property site
      from recorded shapes (ceiling under 0.7%), and moving never-run regions out of
      hot functions from recorded coverage (-0.73% on self-compile; a training run
      picks 92% of the same regions).

- [ ] Cut the callee-saved register saves of compiled entries, the largest part of call
      entry and exit (1.6% of self-compile's retired instructions, 2.3% of Express's).
      Two mechanisms measured below a 1% bar: outlining cold regions (-0.66% and -0.36%,
      +2 MB), and the `preserve_none` convention on compiled entries (+0.46% and -0.59%),
      because callers then spill and reload every value live across a call (the
      self-compiler's id cursor `next` went from 135 to 188 stack loads) and runtime C
      calling compiled code saves all ten register pairs. `preserve_none` also needs
      clang 19 or later (no GCC or Wasm), and with ASan Apple clang 21 miscompiles an
      ordinary function that uses x19 as its stack base pointer and calls
      `preserve_none` code. Left: `preserve_most` on more runtime helpers that never call
      user code, and fewer values live across calls in call-heavy bodies.

- [ ] Extend the String method chain's guarded direct form to `re.test` on a
      const-bound regexp and to the guarded String sites it still misses (43 of 287 on
      Express: span exclusions, method loads in another block, and loads with several
      uses).

- [ ] Order program-wide specialization discovery by hotness or cost. The discovery
      budget skips about half of Express's functions for every local specialization,
      and 27,922 of self-compile's 51,021 candidates, among them the cursor plans of
      Array, Set and Map loops and most sort comparators (4.3M calls of `sortedIds`'s
      `(l, r) => l - r` alone). A 16x budget removes 58% of the iterator objects but
      measures -0.35% on self-compile (+12% binary) and +0.45% on Express, and ordering
      by recorded counts reaches no more, so the cost model has to pick the sites.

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

- [ ] Sink a returned private record to the `await` an async generator's `return expr`
      performs. Scalar replacement only materializes at a `return`, so such a record
      is now allocated with its stores intact, and a returned field read stays boxed.

- [ ] Keep the NaN-box tag thresholds in registers in dense-number loop regions. On the
      i64-counter path, which canonical `i < array.length` loops take, clang
      re-materializes `MAL_VALUE_STATIC - 1` and `MAL_VALUE_TAG_BASE - 1` for every
      element's number check: 15 ARM64 instructions per element in a summing loop, where
      the f64-counter path keeps them in registers and needs 14.

- [ ] Give direct native entries the Number kind of captured cells. `analyzeCoreNativeEntry`
      in `core-ir-region-selection.ts` builds its own kind inputs, so a closure with an
      f64-parameter direct entry still reads and updates its Number-only cells through
      the generic unary helper, while the same closure without one adds on the int32 tag.

- [ ] Give `x += 1` and `x -= 1` on a boxed Number the int32-tag path that `++` and `--`
      take. The small constant gets a scalar representation, so the existing boxed
      `mal_ops_add_numbers` path does not apply and the update unboxes to f64 and
      re-canonicalizes at every boxed use.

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
      dispatch: about 18 calls per request in the in-process Express census.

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

- [ ] Make a guarded call to a script method cheaper than generic dispatch before
      widening its hints. Hints for methods assigned to prototypes and mixin objects,
      `this.m()` calls between methods of one object and small functions a loop calls
      directly reach the hot Express calls (`layer.match`, `app.set`, `res.get` and
      `res.set`), and a sibling target can replace the collection guess for
      `get`/`set`/`has`, cutting generic calls from 114.8 to 82.2 per request. Express
      instructions do not move, because a guarded direct call still enters the
      target's ordinary compiled entry with an argument array and saves only the
      call-cache lookup, about 6 instructions, while the extra admissions grow the
      native self-compiler's `__text` by 3%. Inlining does not pay either: raising the
      cross-call budget or ordering offers by measured exposure inlined the two
      busiest eligible misses (5.1 and 4.5 calls per request) with no Express gain,
      and a 2x budget costs native self-compile 3.1-3.4% more compile instructions
      and 7.6% more generated code for 2.3% faster compiled output. Typed direct
      entries that skip the argument array remain to try; `layer.match` (8.4 calls
      per request) gets no inline offer, and `layer.handleRequest` in `trim_prefix`
      has no loop weight.

- [ ] Admit iterator-cursor, entry-pair, enumeration-snapshot and indexed-loop plans in
      async functions and generators for loops that contain no `await` or `yield`. Each
      plan rejects the whole function today, so a request handler's loops all take the
      generic iterator path.

- [ ] Reserve class layout slots past a constructor's first branch and in derived
      constructors. The predicted layout stops at the constructor's first branch, so
      keys stored unconditionally after an `if` are missing from it, and derived
      constructors reserve no slots, so their own fields grow storage one transition at
      a time.

- [ ] Keep keys that straight-line code adds after an object literal in the literal's
      allocation layout. Provenance marks any access to a key outside the literal
      as an escape, which drops the object's exact-slot and scalar-replacement proofs,
      and the object then grows one shape transition at a time.
      `maligator/monomorphic-objects` leaves this case to the compiler and only reports
      keys added on some paths.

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

- [ ] Make own-table property loads cheaper without taxing other code. In compiled
      Express, `mal_vm_property_try_load_static_rows` and the property IC take 8-9% of
      samples, dominated by own-table hits with no polymorphic rows walked. A fast own-slot
      check lowered Express instructions but raised compiled javascript-v2 text and number
      phases by about 0.3%; find a layout or emission change that helps both.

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

- [ ] Use existing profiles and admission reports to trace leading sites in one selected
      application or compiler workload to the first blocking boundary. Stop with a bounded
      experiment, expected removed work, compile/build costs and a decisive acceptance
      criterion; do not require exhaustive diagnostics before independent work.

## Callback specialization

- [ ] Test whether bounded loop cloning removes enough remaining exact-callback invocation
      cost from a fixed numeric TypedArray reduction. Numeric argument and accumulator
      transport already exist. Preserve callback arguments, floating-point order and
      buffer invalidation. First bound the saving against a same-order indexed control;
      retain only if repeated execution repays analysis and generated-code growth.

## Compiler throughput and analysis scalability

- [ ] Bound aggregate work and retained state for analysis extensions, including
      discovery, rejected candidates and nested queries, with conservative fallback on
      exhaustion. Add only counters needed to prove limits and require end-to-end evidence
      before narrowing indexes or growing caches.

- [ ] Recompute program-scope analyses from the functions whose bodies changed. Any
      body edit invalidates them, so the numeric captured-cell proof recomputes about
      2,100 times in a cold Express compile and walks every function each time, even
      though unchanged bodies reuse their scan. A store-level body-change log would let
      it visit only edited functions; the walk costs about 1.5% of cold Express compile
      instructions (indicative, measured under load).

## Iteration and loop regions

An existing iterator cursor is not, by itself, permission to delete its language
object. Retained loop experiments preserve effects, authoritative state and fallback.

- [ ] Keep loops nested in `for...of`, `for...in` and `try` canonical where it pays. The
      body of a `for...of` sits inside the iterator-close handler, so a nested loop has
      handler edges and gets no induction or indexed-loop plan. Removing the handler is
      sound where Core proves a fresh, private Array, String, Map or Set under locked
      primordials, since such an iterator has no `return` to call; that cut a nested
      summing loop from 95 to 78 retired instructions per element in a development
      build. In production the non-canonical loop already ran a dense numeric region,
      and canonical status gave it the indexed loop's code, one instruction per element
      slower because of the tag-threshold item under compiled native output. A fresh private collection also
      covered none of the loops in the JavaScript benchmarks or Express, which iterate
      parameters and fields. Covering those needs a guarded loop copy without the
      handler, so keep this for a workload whose nested loops gain from canonical
      analysis beyond what the dense region gives.

- [ ] Give reverse loops (`length - 1` down to `>= 0`, `while (i--)`) a guarded int32
      counter and proven indexed reads once a profile shows their checks cost
      something. Loops advanced on several back edges and bounded by `length` already
      get the indexed-loop plan, and simple reverse numeric loops an `i64` counted
      region. The hottest reverse loop in native self-compile makes 14 million checked
      reads, about 0.02% of its instructions at best, and Express runs about 0.4 such
      iterations per request.

- [ ] Iterate a Map or Set held in a field or parameter with its cursor. The compiler
      picks the Map or Set cursor only for collections built in the same function and
      guesses an array otherwise; when the guess fails every step calls the runtime.
      Retry with the collection cursor once, as the String cursor already does.

- [ ] Call a `for...of` site's recorded `next` directly. A custom iterator runs the
      full protocol even for `for (const v of new Cursor(data))`: self-compile makes
      16.4M runtime steps into the four `next` methods of `core-id-cursors.ts`, and
      javascript-v2 1.08M into `range`. A recording that names the `next` target per
      site (99.3% the same single target between a training and a measured input) lets
      production check the iterator's `next` once at loop entry, which is exact since
      `next` is read once per iterator, then call it directly (about 182 instructions
      saved per step) or inline it (240): self-compile -1.0% to -1.4%, javascript-v2
      about -3%, Express nothing. Removing the `{done, value}` result object would save
      up to 280 more per step.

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

- [ ] Cut the collector's per-cell costs, which type information doesn't reach. GC is
      about 5.7% of self-compile's retired instructions (about 9% of cycles) and 5.3%
      of Express's. Freeing the side buffers dead cells own costs 151 to 210
      instructions each inside the sweeps (0.9% of self-compile, mostly Sets, Maps and
      iterators; 2.2% of Express, objects and arrays with out-of-line storage); inline
      small storage or let the sweep free buffers with their owner. RegExp `exec`
      results create a named-property buffer at birth for `index`, `input` and
      `groups` (about 0.43% of Express). 43% to 54% of self-compile's Maps and Sets die
      empty, yet allocate and free storage (about 0.31%). Object literals with
      conditional spreads start with one slot though their maximum size is known, and
      some array literals grow past their length while being built. Sizing objects
      per allocation site from recordings or slack tracking is stable (p95 equals max
      at nearly every growing site) but pays little on real code: 98% of Express's
      grows come from the in-process benchmark harness's fake request and response
      objects, which a real `http` server builds natively (reserve slots there
      instead), and self-compile would gain about 0.18%; array, Map and Set sizes
      depend on the input. 98% of card-barrier calls see a young owner (up to 0.3% and
      0.8%). Arrays have no element kinds, so major marking scans 110M element slots on
      self-compile, 92% of them numbers; and the tracer marks shape keys once per
      object rather than once per shape. Recorded types for pretenuring, pointer-free
      layouts or barrier elision were each priced under 0.3%.

## Compiler infrastructure

- [ ] Give LibMaligator's embedded eval-compiler build headroom. It compiles the eval
      compiler from src/ and keeps about 1.73 GB live in the roughly 2 GB default heap
      of macOS CI runners, so about 15% more compiler source runs it out of memory
      again (as an accidental renderer import did in fce176479). Lower its peak (drop
      per-phase data earlier, stream the generated C) rather than raising the limit.

- [ ] Make cold eval runtime builds in native CI rarer and shorter. Compiling an
      eval-enabled runtime takes 7.5 to 9.5 minutes per variant on Linux runners, and
      native global setup took 24 to 27 minutes in three runs. Each shard keeps its own
      native cache while test files move between shards, so cold builds happen more
      often than their inputs change.

- [ ] Remove aggregate transport-size ceilings from root-compiler requests,
      dependency metadata, diagnostics, and thrown values. Preserve structured
      clone semantics, error identity, source validation, and cancellation while
      keeping queue reservations for backpressure.

- [ ] Extend the shared bytecode-operation and builtin descriptors to generate operand
      schemas, lowering completeness, effects, representation constraints, safepoint
      policy, and GC declarations. Adding an operation must not leave compiler, wire,
      native-C, interpreter, or runtime contracts inconsistent. Callback invocation
      semantics are owned by the callback work above, not a second descriptor set.

- [ ] Building a file with `--print` and then building it normally fails with
      `program-image-codec: truncated or corrupt buffer` when a function returns
      `/b+c/.exec(str) !== null`; the same shape with `.test` works.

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

- [ ] Make `Array.prototype.shift` constant-time on dense arrays. It moves every
      remaining element down, so a queue drained with `shift()` costs quadratic time; a
      head offset in dense storage would keep the observable array unchanged.

- [ ] Return an array to dense storage once its holes are filled. Filling a 2,048-element
      array backwards crosses the dense-storage gap limit, and the array keeps its
      sparse storage after every index holds a value: indexed reads, `forEach`, `map`
      and `for...of` then retire 6.5x to 18.7x the instructions of an ascending fill.

- [ ] Complete recoverable allocation failure for CELL, RAW, LOS, GC-internal,
      runtime-helper, and direct-native allocations. OOM must remain catchable without
      corruption, lost roots, recursive failure, or partial observable objects.

- [ ] Prototype GC-managed register/argument storage for suspended compiled generators in
      the JavaScript async workload. Preserve creation-time roots, resume/return/finally
      and OOM behavior, and retain only lower total allocation/finalization cost without
      worse pause, live-memory or build costs.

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

- [ ] Cache compiled RegExp matchers for runtime-created patterns. The template cache
      only keys interned pattern strings, so `new RegExp(source)` with a computed
      `source` recompiles on every call, even when the same text repeats.

- [ ] Shorten the RegExp exec hit path further. A route exec hit costs about 1,220
      instructions against Node's 740; `test()` and projected execs now run at or below
      Node. Inside the call (825): the C entry and RegExpBuiltinExec frame with its
      stack-protected capture buffer (about 260), the recursive plan walk (about 170),
      the one-cell result (about 140) and capture substrings (about 105). Misses pay
      the same entry frame (80 of 166), and results with `d`-flag `indices` still
      build through reserve and appends.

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

- [ ] Close the in-process Express gap. `bench/http/express-in-process.cjs` in raw mode
      retires about 132k instructions per request against Node's 87-91k, although
      sockets and parsing put Maligator ahead in the HTTP benchmark. Generated code
      takes about 37k, spread thinly over more than 40 functions: cached property
      hits are a fifth of it (19 instructions per hit), function entry and exit
      another fifth (about 50 per call, 146 calls per request), call sites a sixth.
      Leads: no barriers on a fresh scope's first stores, and the same inline hit
      write for class-slot and constructor-initialization stores that static
      inline-cache store hits now get (they went from about 50 to 30-36
      instructions); inlining inherited-method lookups at the 697 call loads,
      which costs about 0.9% generated code. A one-compare own-slot check that tagged
      non-slot rows shortened hits to 16 instructions and shrank generated code 6.6%,
      but Express and self-compile each retired about 0.65% more instructions. Take
      loop counts from production perf builds, since `--profile=compiler` plans no
      loop regions. Two lighter-entry candidates stayed within image variation on
      Express and JS v2: publishing the static function index in the frame
      descriptor, and checking a sufficient argument count once for multi-parameter
      bodies, which also grew Express generated code and added about three
      instructions per short call.

- [ ] Bound remaining String and traversal costs before extending specialization:
      the reused-RegExp receiver check and matcher call, trimmed slices, numeric
      template-string conversion and joining, escaping loop-capture owners, and
      generic `for...in` and entries-pair iteration. Use existing consumers and preserve
      protocol observation, identity and coercion order.

- [ ] Reduce remaining no-capture closure and per-iteration capture costs. A
      per-iteration scope whose closures all feed inlined synchronous callbacks now
      lives in SSA with a guarded fallback; scopes whose closures escape, are not
      inlined, or sit behind an ambiguous handler still allocate every iteration.
      Source-immutable leaf captures can copy values in open images; synthetic
      iteration owners and mutually cyclic initializers still need per-creation
      snapshots before owner elision. Require a repeated consumer before widening
      capture creation. Preserve closure and captured-object identity, TDZ,
      exceptional initialization and mutation before extending the representation.

- [ ] Bring node:stream and EventEmitter construction closer to Node. A constructed
      Readable still costs about 5x Node and a Writable 3.5x, mostly option reads
      through `mal_vm_get_static` and per-object state allocation; `once` builds a
      native wrapper function with its own `listener` property, and a hot `emit` costs
      about 3x Node in key conversion, the listener lookup and the generic call. On
      in-process Express, probing the literal-name row before building a key in
      `mal_vm_get_static` skips only 4.4 key constructions per request, and a
      shape-and-event listener row would hit 1.6 times; together they stayed within
      noise, so the per-request stream cost sits elsewhere.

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

# ECMAScript correctness

## Modules and agents

- [ ] Give the CommonJS `module` and wrapper `require` their entry identity. `module`
      is only `{ exports }` and `require` has no `main`, so `require.main === module` is
      never true and an entry guard such as the one in
      `tests/fixtures/express-5/app.js` never runs. The compiler knows the entry, so
      `require.main`, `module.filename` and `module.id` can be supplied.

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

- [ ] Restore the try statement's environment when a handler catches. A throw out of
      a `for (let ...)` loop whose bindings a closure captures, caught inside an
      enclosing loop of the same kind, leaves the inner loop's per-iteration scope on
      the chain: the outer loop's next copy takes the inner scope's bindings, so
      `for (let i...) { try { for (let j...) { capture; throw } } catch {} }` stops
      after one outer round, compiled and interpreted. The VM unwinder and native
      handler entry keep the environment the throw left. Inlining refuses copies with
      scope operations at protected sites for the same reason.

- [ ] Reject a null super base before converting a computed `super[k]` key. Current
      ECMAScript keeps the raw key in the super reference and converts it in
      GetValue/PutValue after the base check, so `k`'s conversion hooks must not run
      when the home object's prototype is null; the lowering in
      `semantic-lowering.ts` and `mal_vm_op_load_super_property` convert first.

- [ ] Resolve Intl locale availability and matching per service from bundled data.
      Preserve requested-locale order, lookup and best-fit semantics, relevant Unicode
      extensions and observable option coercion. Provider fallback alone does not prove
      that a locale is supported.

- [ ] Finish Intl NumberFormat currency formatting, scientific/engineering/compact
      notation, ranges and localized nonfinite/percent affixes; and DateTimeFormat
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

- [ ] Parse CreateDynamicFunction parameters and body separately. `new Function("/*", "*/){")`
      compiles because the joined source is valid; the spec parses each part on
      its own. Check that the function's parameter list and body close at the
      delimiters the runtime inserts.

- [ ] Decide whether a sloppy function's `caller` reports its active caller. Own
      `caller` and `arguments` hold null; V8 returns the calling sloppy function, which
      `arguments-object/10.6-13-a-2` and `-3` call through.

## Engine capabilities

- [ ] Work Intl from generated failure clusters covering supported values, locale
      options, NumberFormat, DateTimeFormat, and interval collapsing. Keep data
      availability distinct from algorithmic correctness.

- [ ] Add the Intl.Locale info methods: getCalendars, getCollations, getHourCycles,
      getNumberingSystems, getTimeZones and getWeekInfo. They need CLDR region
      preferences with the rg, region, sd, likely-subtags priority; ICU4X's
      calendar resolution skips likely subtags, and week data lives in the
      DateTimeFormat service while Intl.Locale is in the always-on floor.

- [ ] Reject RegExp.prototype.compile on a RegExp from another realm. The legacy
      features check needs the object's realm, which RegExp objects do not record.

- [ ] Generate a ranked failure-cluster report from scripts/test262.json. Use it rather
      than mutable hand-maintained counts to select correctness work.

# Eval, Function, and Realms

## Eval correctness

- [ ] A static `require("x")` ignores a reassigned `require` binding and loads the real
      module, where Node calls the replacement.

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

- [ ] Finish H1 with Happy Eyeballs racing, bounded teardown for resolvers stuck in
      getaddrinfo, a public one-turn pump, embedder access to the wake source, and
      runtime-owned timer state.

- [ ] Run the HTTP codec fragmentation fuzz as a coverage-guided target when the CI
      toolchain ships libFuzzer, alongside the seeded corpus in `httptest`.

- [ ] Finish H3 connection pooling and the neutral streaming HTTP/1 client used by
      WinterTC fetch and Node adapters. Keep decompression policy above the host layer.

- [ ] Finish H4 sanitizer, fuzz, leak, symbol-size, and benchmark gates for optional
      Rustls. Keep TLS cancellation and teardown correct under GC stress and partial
      connection failure.

- [ ] Give the https socket facade `destroyed`, so a throwing SNICallback reports true
      in `tlsClientError` listeners.

- [ ] Confirm SNI context matching against CVE-2026-48928 once details are published,
      and SQLite 3.53.3 against CVE-2026-69867.

- [ ] Compare persistent Linux epoll interests with the current one-shot registration on
      representative keep-alive HTTP traffic. Preserve cancellation, stale-token and
      fd-reuse safety and avoid idle spin; accept only lower end-to-end CPU or request
      latency with stable throughput and bounded registrations.

## Embedded assets

- [ ] Let `EmbeddedFile.bytes()` view embedded storage in place. ArrayBuffers cannot
      borrow static memory yet, so each call copies the embedded bytes.

- [ ] Add `EmbeddedFile.stream()` once a consumer needs incremental reads; serving
      already writes embedded bytes from the host.

- [ ] Accept `maligator:assets` declarations in CommonJS modules. Only ES modules
      can declare assets today; a CommonJS application imports a small ES module
      that declares them.

- [ ] Make the live pattern matcher (runtime/src/runtime/maligator_assets.c), which
      `embedDirectory` outside `build` and `maligator:fs` `files()` share, agree with
      the build-time matcher (src/assets.ts) on `?` for non-ASCII names. The live one
      counts UTF-8 bytes, the build-time one UTF-16 code units; both should match one
      code point.

## HTTP serving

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

- [ ] Complete residual byte-stream BYOB, descriptor, error, and cancellation
      semantics, and curate the streams/transform-streams WPT. Keep active Streams WPT
      slices green under normal and GC-stress execution.

- [ ] Bridge host llhttp headers and bodies to Web Streams without exposing parser
      buffers or socket ownership. Backpressure, EOF, abort, failure, and teardown each
      need one completion path.

## W2: bytes, bodies, URLs, and transforms

- [ ] Complete BodyInit validation, arbitrary stream bodies, asynchronous consumption,
      BYOB, tee, and remaining Request and Response properties, and curate
      `fetch/api/response/json.any.js`. Preserve single-use and cancellation behavior.
      Stream `maligator:http` request and response bodies instead of imposing the
      buffered 16 MiB total-size ceiling, and expose configurable budgets for callers
      that choose buffering.

- [ ] Complete Blob, File and FormData Web IDL behavior and curate the applicable
      File API, XHR and Fetch WPT. Check byte ownership, lifetime and MIME behavior
      through the public APIs.

- [ ] Complete Headers Web IDL record conversion, descriptors, and
      Proxy-sensitive behavior. Expand applicable WPT with outbound fetch, starting with
      `fetch/api/headers/header-values-normalize.any.js`.

- [ ] Complete URL and URLSearchParams Web IDL behavior and broader WPT, starting with
      `url/url-origin.any.js` and `url/url-setters.any.js`, then implement URLPattern.
      Connect object URLs after Blob lifetime and revocation are defined.

- [ ] Add remaining TextDecoder labels and Web IDL details, and curate the
      encoding/streams WPT, starting with `encoding/api-invalid-label.any.js`,
      `encoding/encodeInto.any.js` and `encoding/textdecoder-streaming.any.js`. Use
      versioned encoding data and incremental state.

- [ ] Curate the compression WPT and match Node’s messages for corrupt input.

## W3: fetch and crypto

- [ ] Verify fetch `integrity` metadata (sha256, sha384, sha512). A request that sets
      it rejects today.

- [ ] Release a fetch response's connection when its body is dropped unread. A body
      larger than the initial read credit keeps the request, and the event loop,
      alive until it is read or cancelled.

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

- [ ] Match Node's invalid-argument diagnostic inspection, including custom inspect
      hooks and thrown-hook precedence. Buffer validators and copyBytesFrom currently
      use a generic formatter.

- [ ] Prototype one guarded numeric recurrence for the nonparameter task seed in the
      persistent Tinypool workload. Preserve zero-trip and coercion effects and retain
      boxed fallback; accept on complete task throughput after dispatch, both-host
      compilation and generated-size costs.

- [ ] Replace periodic child-exit polling with a host completion source while preserving
      exit/reap ordering, ref/unref and VM teardown. Keep exec/execFile stream data and
      fork IPC support. Validate Linux teardown and platform event ownership, and compare
      exit latency and idle CPU separately from API correctness.

- [ ] fs: use FSEvents to reduce file-descriptor use for large macOS watch sets, Linux
      recursive-watch symlink entries (Node reports their events and link-target
      changes as 'rename'), fs.openAsBlob, readdir's
      `encoding: "buffer"` and lchmod on macOS.

- [ ] net and dgram: http2 servers and allowHalfOpen. Client sockets try resolved
      addresses one after another instead of Node's happy-eyeballs attempts (no
      250 ms attempt timer, no `connectionAttempt*` events, no family interleaving),
      and `autoSelectFamily: false` is not read. net and dgram call the internal
      lookup, so a patched `dns.lookup` is not seen; dgram ignores
      `createSocket({ lookup })`. TCP connect errors lack Node's
      `connect ECONNREFUSED host:port` message and `address`/`port`/`errno`/`syscall`
      fields. A second `listen()` during a pending named-host lookup does not throw
      ERR_SERVER_ALREADY_LISTEN, and an over-long Unix socket path throws a generic
      Error. Also dgram source-specific membership and collection of sockets that
      are never closed.

- [ ] crypto: RSA-PSS key generation, RSA generation outside 1024..8192 bits,
      signing with RSA keys ring cannot represent, legacy encrypted PEM, encrypted
      private-key export, RSA-PSS salt
      lengths other than the digest length, ECDSA signing with a hash other than the
      curve's own, publicEncrypt, DiffieHellman and Cipheriv as Transform streams.
      The rest of WebCrypto: RSA generateKey, RSA-OAEP, ECDH/X25519,
      deriveKey, non-PBKDF2 deriveBits, wrapKey, jwk export of secret keys, and
      Crypto/SubtleCrypto methods on their prototypes rather than the instances.

- [ ] crypto: createHash, createHmac and createCipheriv drop their options instead of
      keeping them as `_options` for lazy stream initialization, so stream options
      such as `highWaterMark` do not apply; after a stream flushes a hash, update and
      digest report ERR_CRYPTO_HASH_FINALIZED where Node reports
      ERR_CRYPTO_HASH_UPDATE_FAILED and digest still answers.

- [ ] crypto: createECDH/ECDH needs elliptic-curve arithmetic that ring does not
      expose (private-key import and export, reusable computeSecret), so it waits on a
      crate decision. X509Certificate: OpenSSL-exact checkIssued (key identifiers and
      keyUsage), checkHost options, RSA-PSS verify, toLegacyObject's public-key
      fields, issuerCertificate, and the DEP0179/DEP0181 warnings of the Hash and Hmac
      constructors.

- [ ] tls and https: https.Server should cache SNI-selected configs (tls.Server keeps
      four) and give request sockets `authorized`, `authorizationError` and
      getPeerCertificate. Cache the deferred verification verdict on the session, and
      accept tls.connect's `checkServerIdentity` option. `new tls.TLSSocket(socket,
  options)` wrapping with a deferred start, and `setDefaultCACertificates`.
      rootCertificates comes from the system store rather than Node's NSS list, and
      no certificate compression is offered. Plain 'connection' listeners on a
      tls.Server see a TLSSocket where Node passes the raw socket.
      getPeerCertificate(true) issuer chains, repeated name attributes as arrays,
      public-key fields, `ext_key_usage`, `infoAccess` and IPv6 subjectaltname
      entries. https agents with TLS options, Buffer `cert`/`key` and
      `pfx` for https requests, Node's `ERR_OSSL_*` codes for malformed
      credentials, and 'connection' on https.Server with TLSSocket-like sockets for
      its 'tlsClientError'. http: move the shared header and body methods onto
      OutgoingMessage.prototype so overriding them there reaches ServerResponse and
      ClientRequest.

- [ ] modules: make dynamic CommonJS wrapper `require` opt-in. Enable the runtime
      lookup and retain the builtin loader together when the option is selected.

- [ ] modules: createRequire with a computed specifier, or a base other than
      `import.meta.url`, resolves only what the module graph bundled from literal
      specifiers. import.meta.resolve does not resolve `#` package imports, does not
      realpath symlinked files, and resolves a computed bare specifier only when the
      module imports it or resolves it literally.

- [ ] dns: resolveAny sends no query (ENOTIMP); decide whether to match Node 26's
      irregular cares_wrap output. resolve4/resolve6 still use getaddrinfo, so
      /etc/hosts applies and `ttl` is 0; route them through the record-query
      transport. dns.Resolver instances share the module's servers and lack the
      `timeout`/`tries` options and cancel(); queries send no EDNS0.

- [ ] zlib zstd and the zip archive APIs.

- [ ] WebSocket: try further resolved addresses after a refused connect (Happy
      Eyeballs like Node's autoSelectFamily), offer permessage-deflate, and bound send
      backpressure and message size. Web events: base Event fields as prototype
      getters like Node, and MessageEvent.prototype.initMessageEvent.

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
      (lib/internal/socketaddress.js, `parse` through WHATWG URL parsing); make
      connect() honour getDefaultAutoSelectFamily() and its attempt timeout, which
      are module state only today. util.throttle as Node 26 defines it. url.parse
      emits no DEP0169 warning, and ASCII hostnames skip Node's toASCII validation.

- [ ] node:stream: `removeListener('readable')` does not re-evaluate
      readableListening (Node's updateReadableListening), and 'close' after destroy is
      emitted synchronously from the destroy callback rather than on the next tick.
      Middle generator stages in pipeline receive the previous Readable itself, where
      Node wraps it with fromReadable.

- [ ] node:stream: a pipeline stage that pumps into a web TransformStream rejects with
      "Value is not a function" (Readable → TransformStream → Writable), although the
      TransformStream's writer and async iteration work on their own.

- [ ] node:url: `url.format` should `querystring.stringify` an object `query` when
      `search` is absent, and format WHATWG URL objects with its options argument.
      util.isPartialDeepStrictEqual, and `_extend` on a primitive target throwing V8's
      exact message. Once `URL.createObjectURL` exists, buffer.resolveObjectURL must
      look up registered `blob:nodedata:` ids.

- [ ] Make async_hooks observe more than AsyncResource: timers, I/O and promises
      do not emit hook events, and executionAsyncId() inside their callbacks stays
      at the enclosing resource. perf_hooks reports no GC, http or dns entries and
      no loop idle time, since the reactor does not expose its wait time.

- [ ] Preserve partially consumed ciphertext in direct node:tls socket reads;
      the Rust TLS input ABI can accept less than one socket-read buffer. Exercise
      large encrypted bodies beyond the existing ping fixtures.

- [ ] Extend HTTPS transport beyond its verified default-trust fetch boundary:
      mutable Agent configuration and pooling, custom TLS options, and IPv6 DNS
      address selection. Request options refuse unsupported direct overrides;
      globalAgent mutation does not configure the current transport.

- [ ] Decide whether package resolution matches Node's `module-sync` condition, which
      Node enables alongside `import` and `require` now that `require()` loads ES
      modules. Test the general resolver rather than pinned dependency paths.

- [ ] Complete observable node:http and node:net behavior beyond Express and
      postgres.js. Add socket APIs, Agent reuse, validation, lifecycle, cancellation,
      and error ordering over shared transport. Known differences: the HTTP client
      keeps one idle pool for every Agent, so a new keep-alive Agent can report
      `reusedSocket` on its first request and `agent.destroy()` closes every idle
      connection; it tries one address per request where Node falls back and
      reports an AggregateError (`localhost` with nothing listening); https agents
      reject pooling options. Add ServerResponse.appendHeader. ServerResponse sends
      header names lowercased and lets
      getHeader see headers passed only to writeHead. Stream destroy() emits 'error'
      and 'close' synchronously where Node defers them a tick.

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

- [ ] Measure the 256 MiB nursery cap on app-batch and on an HTTP workload whose live
      set exceeds 128 MiB; native self-compile kept its time, and small HTTP heaps never
      reach the cap. Peak storage there follows the nursery increment, not major debt:
      halving the major trigger cost time without lowering the footprint.

- [ ] Validate native worker capacity under live constrained and nested CPU quotas.
      Synthetic v1/v2 mounted-path and visible-ancestor fixtures pass; hidden
      namespace ancestors cannot be inferred. Keep the inline capacity fallback.
- [ ] Take the minor sweep out of the pause. On native self-compile with the nursery
      cap, minors sweep about 1.8M young cells each, the longest minor and the longest
      major slice (whose opening minor dominates it) both reach 35 ms, and sweeping
      outweighs marking (494 vs 375 ms over 85 minors), led by finalizers freeing RAW
      buffers. Sweep young blocks lazily on reuse or on the GC workers, preserving
      finalizer order and exact live accounting; require lower tail latency without a
      material total-CPU/throughput regression. A sample of the shape workload puts the
      minor sweep at 2.1% of main-thread time against 5.3% for all safepoints, while both
      GC workers idle. Lazy reuse must first keep finalizers off other cells (a string
      cursor clears its iterator's owner, so a reused iterator cell would be written)
      and audit host type finalizers; a worker sweep needs a concurrent RAW free path.

### Concurrent generational GC experiments

- [ ] Decide whether to retain the existing ephemeron pending index using a representative
      weak-cache workload and a no-weak-entry control, recording scan work, total CPU,
      pause time and bounded index memory. Remove or simplify the optimization if it
      cannot pay; preserve weak-cleanup SATB correctness independently.
