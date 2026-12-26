import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { OrderedCase } from "../helpers/ordered-cases.ts";
import { nodeOrderedCases, orderedCaseRuns } from "../helpers/ordered-cases.ts";

const fixture = "tests/local/abrupt-completion.mjs";
const outDir = mkdtempSync(join(tmpdir(), "mal-abrupt-completion-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

/** What each case logs, in order, and its result, as the specification orders it. */
const CASES: ReadonlyArray<OrderedCase> = [
	["a throw from the body outlives a throwing close", "close,body", null],
	["a break escapes as the error its close throws", "close,close", null],
	["a return escapes as the error its close throws", "close,close", null],
	["a break escapes as the error its return getter throws", "next,value", "threw lookup"],
	["a throw from the body outlives a throwing return getter", "next,value", "threw body"],
	[
		"a close that returns a primitive fails a break",
		"next,value,close",
		"threw TypeError",
	],
	[
		"a close that returns a primitive leaves the body's throw",
		"next,value,close",
		"threw body",
	],
	["an iterator that ends or fails is not closed", "next,value,next", "threw next"],
	[
		"a continue to an outer label closes the inner iterator only",
		"nextA,valueA,nextB,valueB,closeB,nextA,valueA,nextB,valueB,closeB,nextA",
		null,
	],
	[
		"a break to an outer label closes both iterators from the inside",
		"nextA,valueA,nextB,valueB,closeB,closeA,after",
		null,
	],
	[
		"a failing inner close still closes the outer iterator",
		"nextA,valueA,nextB,valueB,closeB,closeA",
		"threw close",
	],
	[
		"a break to a labelled block runs finally before the close",
		"next,value,finally,close",
		null,
	],
	["finally replaces a return", "", "finally"],
	["finally that completes keeps the value returned before it ran", "finally", "before"],
	["finally with break drops a throw", "finally", "after"],
	[
		"finally with continue drops a return and keeps the iterator open",
		"next,value,next,value,next",
		"end",
	],
	["a throw in finally replaces the throw before it", "", "threw finally"],
	["a destructuring pattern closes an iterator it did not finish", "next,value,close", 1],
	["an elision steps the iterator without reading a value", "next,next,value,close", 2],
	[
		"an elision before a rest element reads no value",
		"next,next,value,next,value,next",
		[2, 3],
	],
	["an elision in an assignment pattern reads no value", "next,next,value,close", 2],
	[
		"an elision past the end does not close the finished iterator",
		"next,next",
		"default",
	],
	["an elision over an array still runs its getters", "get", 2],
	["a failing assignment target closes the iterator", "next,value,close", "threw setter"],
	["drop steps over items without reading them", "next,next,next,value,next", [3]],
	[
		"a strict zip checks its longer inputs without reading them",
		"next,close",
		"threw TypeError",
	],
	["take closes its source once when it is done", "next,value,close", [1]],
	["a throwing mapper closes its source once", "next,value,close", "threw mapper"],
	[
		"a wrapped iterator forwards return and keeps no state",
		"close,next",
		[{ closed: true }, { done: false, value: 1 }, "[object Iterator]"],
	],
	["a wrapped iterator steps again after a throw", "next,first,next", 2],
	["a wrapped iterator can be re-entered where a helper cannot", "2", "threw TypeError"],
	[
		"a wrapped iterator and a helper reject each other's methods",
		"",
		["TypeError", "TypeError", "TypeError", "TypeError"],
	],
	[
		"a generator's return runs its cleanup once",
		"cleanup",
		[{ value: "a", done: true }, { value: "b", done: true }, { done: true }],
	],
	[
		"a generator that yields in cleanup finishes its return later",
		"cleanup,resumed",
		[{ value: 2, done: false }, { value: "returned", done: true }, { done: true }],
	],
	[
		"a generator that never started runs no cleanup",
		"",
		{ value: "returned", done: true },
	],
	[
		"a generator rejects a resume from its own cleanup",
		"TypeError",
		{ value: "returned", done: true },
	],
	[
		"yield* passes a return to its iterator and closes it once",
		"next,close,cleanup",
		{ value: "inner", done: true },
	],
	[
		"yield* closes an iterator without throw and reports a TypeError",
		"next,close",
		"threw TypeError",
	],
	[
		"cancelling a generator keeps the closures of its body alive",
		"cleanup 0,read 0,read 1,cleanup 2,read 1,read 2",
		[2, 3],
	],
	["for await closes once after a break", "next,1,close,after", null],
	["for await keeps the body's throw over a rejected close", "next,close", "threw body"],
	["for await reports a rejected close after a break", "next,close", "threw close"],
	["for await closes a synchronous iterator once", "next,value,close", null],
	[
		"a synchronous iterator without return adds no job to leaving it",
		"1,2,3,suspended,4,5,6,7,left,8",
		null,
	],
	[
		"an async generator suspended in cleanup finishes in order",
		"cleanup,resumed,finished,first,second,third",
		[
			{ value: 2, done: false },
			{ value: "returned", done: true },
			{ value: "late", done: true },
		],
	],
	[
		"an async generator's return awaits its value and can fail into the body",
		"caught rejected,cleanup",
		{ value: "recovered", done: true },
	],
	["cancelling an async generator keeps the closures of its body alive", "cleanup 1", 2],
	[
		"a thenable is looked up now, called in a job and settles once",
		"lookup,sync,call,job,3",
		null,
	],
	["a throwing then getter rejects without a job", "lookup,sync,getter,job", null],
	["a thenable that rejects first ignores its later fulfillment", "call", "threw first"],
	["a thenable that throws before it settles rejects", "", "threw thrown"],
	[
		"a thenable that resolves with a pending thenable stays locked in",
		"inner",
		"released",
	],
	[
		"a default that converts a RegExp literal runs between two steps",
		"next,convert,next,return",
		[7, 1],
	],
	[
		"a default whose conversion throws closes the iterator once",
		"next,convert,return",
		"threw convert",
	],
	[
		"a default whose explicit conversion throws closes the iterator once",
		"next,convert,return",
		"threw convert",
	],
	[
		"a supplied value converts no RegExp literal of a default",
		"next,next,return",
		[3, 3],
	],
	[
		"a default converts through Symbol.toPrimitive between two yields",
		"first,number,second,finally",
		[7, 2],
	],
	[
		"a throwing Symbol.toPrimitive in a default ends the generator once",
		"first,number,finally",
		"threw convert",
	],
	["await calls a thenable once in a job", "job,call", "value"],
	[
		"a combinator closes its input once when resolve throws",
		"next,value,close",
		"rejected resolve",
	],
	[
		"Promise.any returns its capability when the second reject returns",
		"next,true,true",
		"returned capability",
	],
	[
		"Promise.any propagates a throw from its second reject",
		"next,true,true",
		"propagated second throw",
	],
	["a promise callback that throws runs once", "callback,finally", ["thrown", "thrown"]],
	[
		"promise finally rejects a non-constructor species before reading then",
		"",
		"threw TypeError",
	],
	[
		"promise finally preserves the original settlement after adopting the callback result",
		"fulfilled callback,rejected callback,thenable",
		[
			{ status: "fulfilled", value: "original fulfillment" },
			{ status: "rejected", reason: "original rejection" },
			{ status: "rejected", reason: "callback failure" },
			{ status: "rejected", reason: "thenable rejection" },
			{ status: "fulfilled", value: "original fulfillment" },
		],
	],
	[
		"promise finally uses its species to adopt the callback value",
		"resolve callback value",
		"original",
	],
	["an error from next names its line and the loop's", "", [2, 5]],
	["an error from a value getter names its line and the pattern's", "", [3, 7]],
	[
		"an error rethrown by finally keeps the line it came from",
		"next,value,finally,close",
		[4],
	],
	["an error after a yield in cleanup names its line and the resume's", "", [6, 12]],
	["an error after an await in cleanup names its line", "", [6]],
];

const V8_DIFFERS = new Set([
	"a strict zip checks its longer inputs without reading them",
	// Node stops after the first throw. ECMA-262 Promise.any and PerformPromiseAny
	// pass that throw to IfAbruptRejectPromise after iteration is exhausted.
	"Promise.any returns its capability when the second reject returns",
	"Promise.any propagates a throw from its second reject",
]);

describe("abrupt completion, iteration and suspended work", () => {
	let runs: Map<string, Map<string, OrderedCase>>;
	beforeAll(() => {
		runs = orderedCaseRuns({ fixture, name: "abrupt-completion", outDir, cases: CASES });
	}, 600_000);

	it.each(CASES)("%s", (...expected) => {
		for (const [run, observed] of runs)
			expect(observed.get(expected[0]), run).toEqual(expected);
	});

	it("expects what Node does wherever V8 follows the specification", () => {
		const node = nodeOrderedCases(fixture, CASES);
		for (const expected of CASES)
			if (!V8_DIFFERS.has(expected[0])) expect(node.get(expected[0])).toEqual(expected);
	});
});
