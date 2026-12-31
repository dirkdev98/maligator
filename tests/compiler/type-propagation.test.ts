import { describe, expect, test } from "vitest";
import {
	FamilyAnalysis,
	observeAnalyses,
	OptionalRevisits,
} from "../../src/compiler/analysis.ts";
import type { AnalysisReport } from "../../src/compiler/analysis.ts";
import { analyzeModule } from "../../src/compiler/analyzed-module.ts";
import { emitFamily } from "../../src/compiler/compile.ts";
import { familyInputs } from "../../src/compiler/facts.ts";
import { hasLoop, Op } from "../../src/compiler/ir.ts";
import type { FamilyIr } from "../../src/compiler/ir.ts";
import { planFamily } from "../../src/compiler/plan.ts";
import type { AllocationMode } from "../../src/compiler/regalloc.ts";
import { lowerSuspensions } from "../../src/compiler/suspend.ts";
import {
	analyzeInt32,
	certainInt32,
	Hazard,
	inferInt32,
} from "../../src/compiler/types.ts";
import { Type } from "../../src/compiler/value-types.ts";
import { planUse, sha256, watched } from "./program.ts";
import { solvedInt32, solvedRanges, solvedTypes } from "./type-oracle.ts";

/**
 * Owner: I, types updated from changed definitions. Every operation is evaluated once, in
 * order, and after that only where a type arrived that was not known yet: a loop's phi, a
 * restored slot, and what reads those. The answer stays that of the full solver.
 */

function family(source: string, mutablePrimordials = false): FamilyIr {
	const module = analyzeModule("main.js", "dependency", source, {
		digest: sha256,
		mutablePrimordials,
	});
	return lowerSuspensions(module.family("f"));
}

/** A quota that no pass reaches the end of. */
const unlimited = () => new OptionalRevisits(Infinity);

interface Solved {
	readonly types: Uint8Array;
	readonly speculativeTypes: Uint8Array;
	/** What solving `types` looked at after evaluating every operation and loop once. */
	readonly revisits: number;
}

/** How many values the jumps pass, those back to a loop's start counted twice. */
function passedOnce(ir: FamilyIr): number {
	let passed = 0;
	for (let block = 0; block < ir.blocks; block++) {
		const last = ir.blockStart[block + 1]! - 1;
		if (ir.op[last] !== Op.Jump) continue;
		passed += ir.a[last]! <= block ? 2 * ir.c[last]! : ir.c[last]!;
	}
	return passed;
}

/** What solving `types` looks at before it evaluates any operation a second time. */
function visitsOnce(ir: FamilyIr, widens: boolean): number {
	const isResumable = ir.op[0] === Op.Resuming;
	const inOrder = ir.length + passedOnce(ir);
	// Every value comes before what takes it, so there is nothing to look for.
	if (!isResumable && !hasLoop(ir)) return inOrder;
	// A resumable body is also searched for what it saves and for what it restores.
	const saved = isResumable ? 2 * ir.length : 0;
	// The list is cleared, a bit per operation and one per word of those, and found empty.
	const words = Math.ceil(ir.length / 32);
	const emptyList = words + 2 * Math.ceil(words / 32) + 1;
	const column = Math.ceil(ir.length / 4);
	// Types that widen do so in a copy of what the pass in order found.
	return inOrder + saved + ir.blocks + emptyList + (widens ? 2 : 1) * column;
}

function solve(ir: FamilyIr): Solved {
	const reports: Array<AnalysisReport> = [];
	observeAnalyses((report) => reports.push(report));
	try {
		const analysis = FamilyAnalysis.begin({ ...ir }, "arm64");
		const types = analysis.types.slice();
		const speculativeTypes = analysis.speculativeTypes.slice();
		analysis.finish();
		const { visits, revisits } = reports[0]!.questions.types;
		return { types, speculativeTypes, revisits: visits - visitsOnce(ir, revisits > 0) };
	} finally {
		observeAnalyses(undefined);
	}
}

/** The type of what `f` returns last. */
function returned(ir: FamilyIr, types: Uint8Array): number {
	return types[ir.a[ir.op.lastIndexOf(Op.Return)]!]!;
}

/** The types of the slots that a resumption restores. */
function restored(ir: FamilyIr, types: Uint8Array): Array<number> {
	return [...types].filter((_, index) => ir.op[index] === Op.Restore);
}

function expectFullSolution(ir: FamilyIr, { types, speculativeTypes }: Solved): void {
	expect([...types]).toEqual([...solvedTypes(ir)]);
	expect([...speculativeTypes]).toEqual([...solvedTypes(ir, true)]);
}

const LATE = "let x = 0; let y = 0; while (go()) { y = x; x = 'late' }";

describe("a type that arrives late reaches what reads it", () => {
	test.each<readonly [name: string, source: string, kinds: number]>([
		[
			"through the phi of a loop",
			`function f(go) { ${LATE} return x }`,
			Type.number | Type.string,
		],
		[
			"through a second phi that copies the first",
			`function f(go) { ${LATE} return y }`,
			Type.number | Type.string,
		],
		[
			"through the phi of an outer loop into the inner one",
			"function f(go) { let x = 0, y = 0; while (go()) { while (go()) y = x; x = 'late' } return y }",
			Type.number | Type.string,
		],
		[
			"through arithmetic on a phi",
			"function f(go) { let x = 0, y = 0; while (go()) { y = -x; x = 1n } return y }",
			Type.number | Type.bigint,
		],
		[
			"through the update of a counter",
			"function f(go) { let x = 0, y = 0; while (go()) { y = x; y++; x = 1n } return y }",
			Type.number | Type.bigint,
		],
	])("%s", (_, source, kinds) => {
		const ir = family(source);
		const solved = solve(ir);
		expect(returned(ir, solved.types)).toBe(kinds);
		expect(solved.revisits).toBeGreaterThan(0);
		expectFullSolution(ir, solved);
	});

	test.each([
		[
			"that a loop suspends in",
			"function* f(go) { let x = 0; while (go()) { yield 1; go(x); x = 'late' } }",
		],
		[
			"that an await saves after the loop",
			"async function f(go) { let x = 0; while (go()) x = 'late'; await go; return x }",
		],
	])("through a slot %s", (_, source) => {
		const ir = family(source);
		const solved = solve(ir);
		expect(restored(ir, solved.types)).toContain(Type.number | Type.string);
		expect(solved.revisits).toBeGreaterThan(0);
		expectFullSolution(ir, solved);
	});
});

test.each([
	[
		"without a loop",
		"function f(go, a) { let x = 0; if (go()) x = 'b'; go(x, a - 1, a - 2, a - 3); return -x }",
	],
	[
		"when a loop only makes types it started with",
		"function f(go, n) { let x = 0; for (let i = 0; i < n; i++) x += i; go(n - 1, n - 2, n - 3); return x }",
	],
])("nothing is evaluated twice %s", (_, source) => {
	const ir = family(source);
	const solved = solve(ir);
	expect(solved.revisits).toBe(0);
	expectFullSolution(ir, solved);
});

test.each([0, 40])(
	"a parameter that only code which never runs assigns leaves a variable constant, beside %i others",
	(count) => {
		const others = Array.from({ length: count }, (_, at) => `v${at}`);
		const assign = (value: string) =>
			others.map((name) => `${name} = ${value};`).join(" ");
		const { ir } = planUse({
			"main.js": `export function use(k, g) { const off = false; let t = 1, u = 0; ${others.map((name) => `let ${name} = 0;`).join(" ")}
if (g) { u = k; ${assign("g()")} } if (off) { t = k; ${assign("g()")} } g(u, ${others.join(", ")}); return t + 1 }`,
		});
		const result = ir.a[ir.op.lastIndexOf(Op.Return)]!;
		expect(ir.op[result]).toBe(Op.Number);
		expect(ir.constants[ir.a[result]!]).toBe(2);
	},
);

describe("code that reads nothing of a late type is not evaluated again", () => {
	const region = (statements: number) =>
		`let z = +a; ${"z = z * 2 - a; ".repeat(statements)} go(z);`;
	test.each<readonly [where: string, source: (region: string) => string]>([
		["before the loop", (code) => `function f(go, a) { ${code} ${LATE} return -y }`],
		["after the loop", (code) => `function f(go, a) { ${LATE} ${code} return -y }`],
		[
			"in a loop of its own",
			(code) => `function f(go, a) { ${LATE} while (go()) { ${code} } return -y }`,
		],
	])("%s", (_, source) => {
		/** How often solving the types looks at each operation that only a region has. */
		const looks = (ir: FamilyIr) => {
			const read = new Uint32Array(ir.length);
			const op = watched(ir.op, (index) => read[index]!++);
			const analysis = FamilyAnalysis.begin({ ...ir, op }, "arm64");
			void analysis.uses;
			void analysis.takers;
			read.fill(0);
			expect(analysis.types).toHaveLength(ir.length);
			analysis.finish();
			return read.filter((_, index) => [Op.Mul, Op.Sub].includes(ir.op[index]! as never));
		};
		const unchanged = family(source(region(1000)).replace("'late'", "1"));
		const small = family(source(region(1)));
		const large = family(source(region(1000)));
		expect(looks(large)).toHaveLength(2000);
		expect(looks(large)).toEqual(looks(unchanged));
		const solved = solve(large);
		// The list has a word for every 32 operations, and each round may pass all of them.
		const rounds = 4;
		expect(large.length - small.length).toBeGreaterThan(2000);
		expect(solved.revisits - solve(small).revisits).toBeLessThanOrEqual(
			(rounds * (large.length - small.length)) / 32,
		);
		expectFullSolution(large, solved);
	});
});

test("a guess about a call widens only the types that assume nothing", () => {
	const ir = family(
		"function f(go, a) { let x = 0, y = 0; while (go()) { y = x; x = Math.abs(a) } return y }",
		true,
	);
	const solved = solve(ir);
	expect(returned(ir, solved.speculativeTypes)).toBe(Type.number);
	expect(returned(ir, solved.types) & Type.string).toBe(Type.string);
	expectFullSolution(ir, solved);
});

describe("a value that is no int32 stops the speculation on what reads it", () => {
	/** What is speculated int32 in `ir`, and how often that looked at an operation. */
	const speculate = (ir: FamilyIr) => {
		let looks = 0;
		const op = watched(ir.op, () => looks++);
		const analysis = FamilyAnalysis.begin(ir, "arm64");
		const int32 = inferInt32({ ...ir, op }, analysis, unlimited()).slice();
		analysis.finish();
		return { int32, looks };
	};

	test("in a loop, and leaves the loop's counter alone", () => {
		const ir = family(
			"function f(n) { let i = 0, x = 0; for (; i < n; i++) x = x * 2 + 0.5; return x - i }",
		);
		const { int32 } = speculate(ir);
		expect([...int32]).toEqual([...solvedInt32(ir)]);
		const phis = [...ir.op.keys()].filter((index) => ir.op[index] === Op.Phi);
		expect(phis.map((phi) => int32[phi]).toSorted()).toEqual([0, 1]);
	});

	test("without another sweep for every variable it passes through", () => {
		const names = Array.from({ length: 50 }, (_, index) => `v${index}`);
		const ir = family(
			`function f(go) { let ${names.map((name) => `${name} = 0`).join()}; while (go()) { ${names
				.map((name, index) => `${name} = ${names[index + 1] ?? 0.5};`)
				.join(" ")} } return ${names.join(" + ")} }`,
		);
		const { int32, looks } = speculate(ir);
		expect([...int32]).toEqual([...solvedInt32(ir)]);
		expect(looks).toBeLessThan(5 * ir.length);
	});
});

describe("a change that one variable hands to the next in every round follows that variable alone", () => {
	/** Variables that take each other's value in a loop, the last one something else. */
	const shifted = (count: number, late: string, kind = "function") => {
		const names = Array.from({ length: count }, (_, index) => `v${index}`);
		return family(
			`${kind} f(go) { let ${names.map((name) => `${name} = 0`).join()}; while (go()) { ${
				kind === "function" ? "" : "yield 1;"
			} ${names.map((name, index) => `${name} = ${names[index + 1] ?? late};`).join(" ")} } return ${names.join(" + ")} }`,
		);
	};
	/** How often `answer` reads an operation of `ir` or what one passes on. */
	const looksOf = (
		ir: FamilyIr,
		answer: (ir: FamilyIr, analysis: FamilyAnalysis) => void,
	) => {
		let looks = 0;
		const look = () => looks++;
		const seen = {
			...ir,
			op: watched(ir.op, look),
			operands: watched(ir.operands, look),
		};
		const analysis = FamilyAnalysis.begin(seen, "arm64");
		answer(seen, analysis);
		analysis.finish();
		return looks;
	};

	test.each<
		readonly [
			name: string,
			late: string,
			kind: string,
			answer: (ir: FamilyIr, analysis: FamilyAnalysis) => void,
		]
	>([
		["for its type", "'late'", "function", (_, analysis) => analysis.types],
		["for its type across a yield", "'late'", "function*", (_, { types }) => types],
		[
			"for int32",
			"0.5",
			"function",
			(ir, analysis) => inferInt32(ir, analysis, unlimited()),
		],
	])("%s", (_, late, kind, answer) => {
		const [half, whole] = [100, 200].map((count) => shifted(count, late, kind));
		expect(looksOf(whole!, answer)).toBeLessThan(2.5 * looksOf(half!, answer));
		expectFullSolution(whole!, solve(whole!));
		const analysis = FamilyAnalysis.begin(whole!, "arm64");
		const int32 = [...inferInt32(whole!, analysis, unlimited())];
		analysis.finish();
		expect(int32).toEqual([...solvedInt32(whole!)]);
	});
});

describe("answers that code can do without take what is left of the function's quota", () => {
	/** A loop that counts its rounds and hands each variable the value of the next. */
	const passed = (count: number, late: string) =>
		`let i = 0, ${Array.from({ length: count }, (_, at) => `v${at} = 0`).join()}; while (go(i++)) { ${Array.from({ length: count }, (_, at) => `v${at} = ${at + 1 < count ? `v${at + 1}` : late};`).join(" ")} }`;
	/** Every quota from none to the first that is enough for `answer`. */
	const untilEnough = (
		answer: (revisits: OptionalRevisits, quota: number) => boolean,
	) => {
		let quota = 0;
		while (!answer(new OptionalRevisits(quota), quota)) quota++;
		return quota;
	};

	test.each([
		["a loop phi", `function f(go) { ${LATE} return y }`],
		[
			"nested loops",
			"function f(go) { let x = 0, y = 0; while (go()) { while (go()) y = -x; x = 1n; for (let i = 0; i < 9; i++) go(x + i, y * 2) } return y }",
		],
		[
			"a restored slot",
			"async function f(go) { let x = 0, n = 1; while (go()) { await go(n); go(x); n *= 2; x = 'late' } await go; return x }",
		],
		["a chain of variables", `function f(go) { ${passed(6, "'late'")} return v0 + i }`],
	])("types say less without it, but hold: %s", (_, source) => {
		const ir = family(source);
		const solved = solvedTypes(ir);
		const enough = untilEnough((revisits, quota) => {
			// A revision of its own, which nothing solved before.
			const revision = { ...ir };
			const optional = FamilyAnalysis.begin(revision, "optimize", revisits);
			const types = [...optional.types];
			optional.handOver();
			const unsound = types.findIndex((kinds, index) => (solved[index]! & ~kinds) !== 0);
			expect(unsound, `v${unsound} with ${quota}`).toBe(-1);
			// Code generation needs its types, whatever the optimizer could pay for.
			const needed = FamilyAnalysis.begin(revision, "arm64");
			expect([...needed.types]).toEqual([...solved]);
			needed.finish();
			return types.every((kinds, index) => kinds === solved[index]);
		});
		expect(enough).toBeGreaterThan(0);
	});

	test.each([
		[
			"nested loops",
			"function f(go) { let x = 0, y = 0; while (go()) { while (go()) y = -x; x = x * 2 + 0.5; for (let i = 0; i < 9; i++) go(i, y * 2) } return y }",
		],
		["a chain of variables", `function f(go) { ${passed(6, "0.5")} return v0 + i }`],
	])("the int32 values take some of it, but stay the same without: %s", (_, source) => {
		const ir = family(source);
		const left = [0, 1, 1000].map((quota) => {
			const revisits = new OptionalRevisits(quota);
			const analysis = FamilyAnalysis.begin(ir, "arm64");
			expect([...inferInt32(ir, analysis, revisits)]).toEqual([...solvedInt32(ir)]);
			analysis.finish();
			return revisits.left;
		});
		expect(left.slice(0, 2)).toEqual([0, 0]);
		expect(left[2]).toBeLessThan(1000);
	});

	test("a counter keeps its type when that of another variable can't be paid for", () => {
		const ir = family(`function f(go) { ${passed(6, "'late'")} return v0 + i }`);
		const solved = solvedTypes(ir);
		const analysis = FamilyAnalysis.begin({ ...ir }, "optimize", new OptionalRevisits(0));
		const types = [...analysis.types];
		analysis.finish();
		const phis = types.flatMap((kinds, index) =>
			ir.op[index] === Op.Phi ? [{ kinds, needed: solved[index]! }] : [],
		);
		const counters = phis.filter(({ needed }) => needed === Type.number);
		expect(counters.map(({ kinds }) => kinds)).toEqual([Type.number]);
		expect(phis.some(({ kinds, needed }) => kinds !== needed)).toBe(true);
	});

	test("which stops them after the same share of every function", () => {
		const looks = [100, 200].map((count) => {
			const ir = family(`function f(go) { ${passed(count, "'late'")} return v0 }`);
			const revisits = OptionalRevisits.of(ir);
			const quota = revisits.left;
			const analysis = FamilyAnalysis.begin({ ...ir }, "optimize", revisits);
			expect(analysis.types.length).toBe(ir.length);
			analysis.finish();
			return { quota, spent: quota - revisits.left, length: ir.length };
		});
		const [small, large] = looks;
		expect(
			Math.abs(large!.quota - (small!.quota * large!.length) / small!.length),
		).toBeLessThan(large!.length / small!.length);
		for (const { quota, spent } of looks) {
			expect(spent).toBeLessThanOrEqual(quota);
			expect(spent).toBeGreaterThan(0);
		}
	});
});

describe("the bounds of int32 values", () => {
	/**
	 * What `analyzeInt32` proves about `ir` with a quota, next to what the solver without one
	 * proves: each exit that an operation doesn't need and each value that isn't negative.
	 */
	const prove = (ir: FamilyIr, revisits = OptionalRevisits.of(ir)) => {
		const analysis = FamilyAnalysis.begin(ir, "arm64");
		const int32 = inferInt32(ir, analysis, unlimited());
		const found = analyzeInt32(ir, analysis, int32, revisits);
		analysis.finish();
		const claims = ({ hazards, nonNegative }: typeof found) =>
			[...int32.keys()]
				.filter((index) => int32[index] !== 0)
				.flatMap((index) => [
					...Object.entries(Hazard)
						.filter(([, bit]) => (hazards[index]! & bit) === 0)
						.map(([hazard]) => `${index} without ${hazard}`),
					...(nonNegative[index] === 1 ? [`${index} not negative`] : []),
				]);
		return { proven: claims(found), provable: claims(solvedRanges(ir, int32)) };
	};
	/** Whether stepping the counter of `f`'s only loop can leave the int32 range. */
	const stepOverflows = (ir: FamilyIr) => {
		const step = ir.op.indexOf(Op.Add);
		return !prove(ir).proven.includes(`${step} without overflow`);
	};

	/** Each variable feeds the others, so no guess about one holds, but `trail` is bounded. */
	const TANGLED = `function f() {
	let a = 1, b = 2, c = 3, d = 5, trail = 0;
	for (let i = 0; i < 40; i++) {
		const e = b - c;
		b = c - d; c = d - a; d = a - e; a = e;
		trail = (trail + i * 1000) % 977;
	}
	return a + b + c + d + trail;
}`;

	test("take one look at each value of a function without a loop", () => {
		const ir = family(
			`function f(n) { let x = n & 255; ${"x = x < 100 ? x * 2 + 1 : x - 3; ".repeat(50)} return x }`,
		);
		let reads = 0;
		const b = watched(ir.b, () => reads++);
		const analysis = FamilyAnalysis.begin(ir, "arm64");
		const int32 = inferInt32(ir, analysis, unlimited());
		analyzeInt32({ ...ir, b }, analysis, int32, new OptionalRevisits(0));
		analysis.finish();
		expect(reads).toBeLessThan(2 * ir.length);
		const { proven, provable } = prove(ir, new OptionalRevisits(0));
		expect(proven).toEqual(provable);
	});

	test.each<readonly [string, (count: number) => string]>([
		[
			"a value that is compared often",
			(count) =>
				`function f(x, go) { x = x | 0; ${Array.from({ length: count }, (_, at) => `if (x < ${at}) go(x + ${at});`).join(" ")} }`,
		],
		[
			"loop variables that all get the value of one switch",
			(count) => {
				const every = (text: (at: number) => string) =>
					Array.from({ length: count }, (_, at) => text(at)).join(" ");
				return `function f(go) { ${every((at) => `let v${at} = 0;`)} while (go()) { let s = 0; switch (go()) { ${every((at) => `case ${at}: s = ${at + 1}; break;`)} } ${every((at) => `v${at} = s;`)} } go(${every((at) => `v${at},`)}) }`;
			},
		],
	])("take as many looks as the function is long: %s", (_, source) => {
		const looksAt = (ir: FamilyIr) => {
			let looks = 0;
			const look = () => looks++;
			const analysis = FamilyAnalysis.begin(ir, "arm64");
			const int32 = inferInt32(ir, analysis, unlimited());
			const { phiStart, phiValues, phiJumps } = analysis.phis;
			const seen = new Proxy(analysis, {
				get(target, key): unknown {
					if (key === "blockOf") return watched(target.blockOf, look);
					if (key === "phis")
						return { phiStart, phiJumps, phiValues: watched(phiValues, look) };
					return Reflect.get(target, key, target);
				},
			});
			analyzeInt32(ir, seen, int32, OptionalRevisits.of(ir));
			analysis.finish();
			return looks;
		};
		expect(looksAt(family(source(200)))).toBeLessThan(2.5 * looksAt(family(source(100))));
	});

	test.each([
		["i = 2147483645; i < 2147483647; i++", false],
		["i = 2147483645; i <= 2147483647; i++", true],
		["i = 0; i < 2147483646; i += 2", false],
		["i = 1; i < 2147483647; i += 2", true],
		["i = -2147483646; i > -2147483648; i += -1", false],
		["i = -2147483646; i >= -2147483648; i += -1", true],
		["i = 2147483645; !(i >= 2147483647); i++", false],
		["i = 2147483645; !(i > 2147483647); i++", true],
	])("tell whether the counter of a loop leaves int32: %s", (loop, leaves) => {
		const ir = family(`function f(go) { for (let ${loop}) go(i) }`);
		expect(stepOverflows(ir)).toBe(leaves);
	});

	test.each([
		["h = (h * 31 + (i & 255)) | 0", true],
		["h = (h * 48271) % 2147483647", true],
		["h = (h * 2097152 + (i & 255)) >>> 5", true],
		["h = (h * 8388608 + (i & 255)) | 0", false],
		["h = h * 31 + (i & 255)", false],
	])(
		"tell whether a product past an int32 is as good: %s, where a Number holds it exactly and only its low bits or a remainder count",
		(step, exact) => {
			const ir = family(
				`function f(n) { let h = 7; for (let i = 0; i < n; i++) ${step}; return h }`,
			);
			const product = `${ir.op.indexOf(Op.Mul)} without overflow`;
			expect(prove(ir).proven.includes(product)).toBe(exact);
		},
	);

	test.each([
		["a tangle of variables", TANGLED],
		[
			"a binary search",
			"function f(list, key) { let low = 0, high = 1000; while (low < high) { const middle = (low + high) >>> 1; if (list[middle] < key) low = middle + 1; else high = middle } return low - 1 }",
		],
		[
			"a depth in a loop inside a loop",
			"function f(go) { let depth = 0, sum = 0; for (let i = 0; i < 50; i++) { for (let j = i; j < 100; j++) { if (go(j)) depth++; else if (depth > 0) depth--; sum = (sum * 31 + depth) % 1000 } sum = 1 - sum } return sum + depth }",
		],
		[
			"flags and a hash",
			"function f(go) { let flags = 0, hash = 7; while (go(flags, hash)) { flags = (flags & ~4) | 1; if (go()) flags ^= 2; hash = (hash * 33 + flags) | 0 } return flags * 1000 }",
		],
		[
			"a limit that moves with the loop",
			"function f(n, go) { const x = n | 0; let y = 1, z = 2; while (go()) { if (x > y) go(x - 1000); y = 1 - z; z = y + z } return y }",
		],
	])("claim nothing false about %s, wherever the quota runs out", (_, source) => {
		const ir = family(source);
		for (let quota = 0; quota <= 2 * ir.length; quota++) {
			const { proven, provable } = prove(ir, new OptionalRevisits(quota));
			const claimable = new Set(provable);
			expect(
				proven.filter((claim) => !claimable.has(claim)),
				`${quota}`,
			).toEqual([]);
		}
	});

	describe("get what the passes before them left of the one quota that a function has", () => {
		const quotaOf = (source: string) => {
			const module = analyzeModule("main.js", "dependency", source, { digest: sha256 });
			return new OptionalRevisits(module.revisits("f"));
		};
		test.each([
			[
				"trial division",
				"function f(limit) { let count = 0, sum = 0; for (let value = 2; value < limit; value++) { let prime = true; for (let divisor = 2; divisor * divisor <= value; divisor++) if (value % divisor === 0) { prime = false; break } if (prime) { count++; sum = (sum + value) % 1000000007 } } return count + sum }",
			],
			[
				"a list in a string",
				"function f(text) { let end = 0, start = 0; const list = []; for (let i = 0, length = text.length; i < length; i++) { switch (text.charCodeAt(i)) { case 32: if (start === end) start = end = i + 1; break; case 44: list.push(text.substring(start, end)); start = end = i + 1; break; default: end = i + 1 } } list.push(text.substring(start, end)); return list }",
			],
			[
				"a pattern with a star",
				'function f(text, pattern) { let at = 0, next = 0, star = -1, match = 0; while (at < text.length) { if (next < pattern.length && (pattern[next] === text[at] || pattern[next] === "*")) { if (pattern[next] === "*") { star = next; match = at; next++ } else { at++; next++ } } else if (star !== -1) { next = star + 1; match++; at = match } else return false } while (next < pattern.length && pattern[next] === "*") next++; return next === pattern.length }',
			],
		])("which is enough for %s, whose counters are Numbers anyway", (_, source) => {
			const { proven, provable } = prove(family(source), quotaOf(source));
			expect(proven).toEqual(provable);
		});

		/** The operations of a loop after `updates` of a variable, or a field, and its code. */
		const compiled = (updates: number, record: boolean, allocation: AllocationMode) => {
			// Equally long, as the size includes the positions of what follows.
			const [made, total] = record ? ["p = { n: 0 }", "p.n"] : ["n = 0       ", "n  "];
			const source = `export function f(go, x) {
	let ${made}; ${Array.from({ length: updates }, (_, at) => `if (x.p${at}) ${total} = ${at};`).join(" ")}
	for (let i = 0; i < 1000; i++) go(i * 3);
	return ${total}
}`;
			const module = analyzeModule("main.js", "dependency", source, { digest: sha256 });
			const summary = module.outline.families.find(({ name }) => name === "f")!;
			const inputs = familyInputs(module.outline, summary, false)!.inputs;
			const target = { arch: "arm64", minimumOs: "15.0", sdk: "15.0" } as const;
			return {
				operations: [...planFamily(module, "f", inputs).ir.op],
				size: emitFamily(module, "f", inputs, { ...target, allocation }).text.length,
			};
		};
		test.each<readonly [AllocationMode]>([["linear-scan"], ["spill-only"]])(
			"so a loop keeps its checks after a record that took it all, with %s",
			(allocation) => {
				const [short, shortRecord] = [false, true].map((record) =>
					compiled(20, record, allocation),
				);
				expect(shortRecord).toEqual(short);
				const [long, longRecord] = [false, true].map((record) =>
					compiled(24, record, allocation),
				);
				expect(longRecord!.operations).toEqual(long!.operations);
				expect(longRecord!.size).toBeGreaterThan(long!.size);
			},
		);
	});

	test("rule out the code behind a comparison with a sum that never is an int32", () => {
		const ir = family(
			"function f(go) { const one = go() | 0; for (let i = 2147483646; i > 255; i--) { i += 1073741823; if (one === i) go(one * 3) } }",
		);
		const { proven, provable } = prove(ir, unlimited());
		expect(proven).toContain(`${ir.op.indexOf(Op.Mul)} without overflow`);
		expect(proven).toEqual(provable);
	});

	test("prove less when the quota of a function runs out, and all of it without one", () => {
		const ir = family(TANGLED);
		const { proven, provable } = prove(ir, new OptionalRevisits(ir.length >> 2));
		expect(proven.length).toBeLessThan(provable.length);
		expect(prove(ir, unlimited()).proven).toEqual(provable);
	});
});

describe("the variables of a loop that are int32s whatever the other Numbers are", () => {
	/** How many variables of the loops in `use` stay an int32 once a sum is a fraction. */
	const certain = (body: string, mayLeave = false) => {
		const { ir } = planUse({
			"main.js": `export function use(a, given) { let sum = 0; ${body} return sum }`,
		});
		const analysis = FamilyAnalysis.begin(ir, "arm64");
		const int32 = inferInt32(ir, analysis, unlimited());
		const { hazards } = analyzeInt32(ir, analysis, int32, unlimited());
		const types = analysis.speculativeTypes;
		const found = certainInt32(
			ir,
			analysis,
			int32,
			hazards,
			types,
			unlimited(),
			mayLeave,
		);
		analysis.finish();
		const values = found?.values ?? new Uint8Array(ir.length);
		return ir.op.filter((op, index) => op === Op.Phi && values[index] !== 0).length;
	};

	test.each<readonly [what: string, body: string, variables: number]>([
		[
			"a counter up to a constant",
			"for (let i = 0; i < 100; i++) sum += given(i) / 3;",
			1,
		],
		[
			"what follows from it within bounds",
			"let k = 0; for (let i = 0; i < 100; i++) { k = (k + i) & 7; sum += given(k) / 3 }",
			2,
		],
		[
			"a counter that no comparison limits",
			"for (let i = 0; given(i); i++) sum += i / 3;",
			0,
		],
		[
			"a counter up to a Number that may be past the int32s",
			"for (let i = 0; i < +given; i++) sum += i / 3;",
			0,
		],
		[
			"a counter that adds up what may be a fraction",
			"let k = 0; for (let i = 0; i < 100; i++) { k += sum & 1 ? 1 : +given; sum += k / 3 }",
			1,
		],
	])("%s", (_, body, variables) => {
		expect(certain(body)).toBe(variables);
	});

	test("a counter that nothing limits, when it may leave for the version without guesses", () => {
		const loop = (step: string) => `for (let i = 0; i < +given; ${step}) sum += i / 3;`;
		expect(certain(loop("i++"))).toBe(0);
		expect(certain(loop("i++"), true)).toBe(1);
		// This gets past an int32 soon, and would then run without guesses.
		expect(certain(loop("i += 100000"), true)).toBe(0);
	});

	test("a counter up to a Number that a guard found to be at most the length of an array", () => {
		const loop = "for (let i = 0; i < given; i++) sum += a[i] * a[i];";
		expect(certain(loop)).toBe(1);
	});
});
