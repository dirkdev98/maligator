import { expect } from "vitest";

/** What the compiler would have to do for the check to pass. */
export type MissingOptimization =
	| "link only the Node exports a program reads"
	| "call known functions without the generic entry"
	| "pass numbers unboxed to known functions"
	| "skip results the caller does not consume"
	| "call collection methods without the generic entry"
	| "delay a capture environment until a closure needs it"
	| "define class fields through cached shape transitions"
	| "guard global primordials once per region"
	| "keep private record arrays in packed columns"
	| "sort records with a specialized kernel"
	| "scalar-replace nonescaping class receivers"
	| "capture Array methods from their intrinsic prototype"
	| "call dense Array deque operations directly"
	| "search dense Arrays through direct builtin calls"
	| "specialize for-of loops over dense Arrays"
	| "dispatch unresolved calls to typed entries"
	| "carry captured cells through indexed scalar loops"
	| "inline guarded class accessor reads"
	| "access fields through guarded class layouts"
	| "defer iterator allocation"
	| "specialize loops over fixed typed array storage"
	| "overwrite dictionary slots through the inline cache"
	| "reserve dense Array storage for indexed fills"
	| "specialize fast operations in portable code"
	| "specialize numeric loop regions"
	| "resume a numeric loop region after a side exit"
	| "specialize iteration over rest parameters"
	| "call through guarded Function and Array protocols without generic dispatch"
	| "specialize iteration over private generators"
	| "reuse record shapes across loop iterations"
	| "append to local string builders without per-append allocation"
	| "keep literal string states in integer tags"
	| "iterate unboxed string code points"
	| "specialize indexed loops over primitive strings"
	| "retain string spans across builtin operations"
	| "cache super reads through the home object"
	| "spread dense arrays without allocating iterators"
	| "call bound targets without generic dispatch"
	| "inline fixed-width Buffer accesses"
	| "destructure collection entries without materializing pairs"
	| "inline portable calls into the dispatch loop"
	| "retain cursors for live collection iterators"
	| "read static arguments without materializing an arguments object"
	| "probe alternating private getters through one layout row"
	| "guard direct String charCodeAt calls"
	| "reserve wide class instance storage"
	| "call TypedArray set without the generic entry"
	| "keep nonescaping object literals in stack storage"
	| "cache missing properties on intrinsic prototype chains"
	| "specialize loops over fixed DataView storage"
	| "specialize numeric regions over dense Arrays"
	| "sort primitives with a specialized numeric kernel"
	| "enumerate object keys without allocating result arrays"
	| "elide nonescaping observed objects"
	| "read fields through guarded object layouts"
	| "call RegExp test through guarded direct entries"
	| "reduce numeric arrays without boxed callbacks"
	| "fill collections directly from owned slots"
	| "omit Web Streams from byte-only Fetch programs"
	| "pool suspendable-frame buffers";

/**
 * Marks a check of a performance counter whose optimization the compiler lacks. The check
 * has to fail, so restoring the optimization turns the test red until the check is asserted
 * directly again. Assert the program's behaviour outside it: only the counter may be wrong.
 */
export function expectMissingOptimization(
	optimization: MissingOptimization,
	check: () => void,
): void {
	try {
		check();
	} catch (error) {
		if (error instanceof Error && error.name === "AssertionError") return;
		throw error;
	}
	expect.fail(`The compiler can "${optimization}" here now: assert this check directly`);
}
