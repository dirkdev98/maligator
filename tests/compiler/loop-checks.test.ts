import { describe, expect, test } from "vitest";
import { TypedArrayKind } from "../../src/compiler/abi.ts";
import { FamilyAnalysis } from "../../src/compiler/analysis.ts";
import { analyzeModule } from "../../src/compiler/analyzed-module.ts";
import { familyIr, Op } from "../../src/compiler/ir.ts";
import type { FamilyIr } from "../../src/compiler/ir.ts";
import { findLoops, proofOfAccess } from "../../src/compiler/loops.ts";
import { lowerSuspensions } from "../../src/compiler/suspend.ts";
import { verifySsa } from "../../src/compiler/verify-ssa.ts";
import { sha256 } from "./program.ts";

/**
 * Which checks of an element access the loop analysis (optimization D) moves before
 * the loop, as every backend reads it. `bounds` covers the view and the key's upper
 * bound, `view` only the view, and `checked` leaves the access as it was.
 */

const ACCESSES: ReadonlySet<number> = new Set([
	Op.GetElement,
	Op.UnitElement,
	Op.SetElement,
	Op.SetElementSloppy,
]);

/** The places that other functions put typed arrays in: `v`, `w` and any `data`. */
const VIEWS = new Map(
	["p0", "p1", ".data"].map((place) => [place, TypedArrayKind.uint8]),
);

function family(source: string, views = VIEWS): FamilyIr {
	const module = analyzeModule("main.js", "dependency", source, { digest: sha256 });
	const ir = lowerSuspensions(module.family("f"));
	verifySsa(ir);
	return familyIr({ ...ir, views }, ir, ir);
}

interface Access {
	readonly covers: "bounds" | "view" | "checked";
	/** How many elements past the limit the guard asks for. */
	readonly extra: number;
	readonly proof: number;
	readonly limit: number;
	readonly header: number;
}

/** The element accesses of `f` in source order. */
function accesses(ir: FamilyIr): Array<Access> {
	const analysis = FamilyAnalysis.begin(ir, "arm64");
	const { limit, extra, header } = analysis.loopChecks;
	const found = Array.from(ir.op.keys())
		.filter((index) => ACCESSES.has(ir.op[index]!))
		.map((index): Access => {
			const proof = proofOfAccess(analysis.loopChecks, index);
			if (proof < 0) return { covers: "checked", extra: 0, proof, limit: -1, header: -1 };
			return {
				covers: limit[proof]! < 0 ? "view" : "bounds",
				extra: extra[proof]!,
				proof,
				limit: limit[proof]!,
				header: header[proof]!,
			};
		});
	analysis.finish();
	return found;
}

const covers = (source: string) =>
	accesses(family(source)).map((access) => access.covers);

describe("a counter tested against a fixed limit stays within the view", () => {
	test.each([
		["a for loop", "for (let i = 0; i < n; i++) s += v[i]", 0],
		["renamed, as a while loop", "let at = 0; while (at < n) { s += v[at]; at++ }", 0],
		["the operands of the test swapped", "for (let i = 0; n > i; i++) s += v[i]", 0],
		["a step of two", "for (let i = 0; i < n; i += 2) s += v[i]", 0],
		["a start that is no constant", "for (let i = m; i < n; i++) s += v[i]", 0],
		["an exit in the body", "for (let i = 0; ; i++) { if (i >= n) break; s += v[i] }", 0],
		[
			"the same test negated",
			"for (let i = 0; ; i++) { if (!(i < n)) break; s += v[i] }",
			0,
		],
		[
			"a test whose answer something else reads too",
			"for (let i = 0; ; i++) { const inside = i < n; m(inside); if (!inside) break; s += v[i] }",
			0,
		],
		["a limit it may equal", "for (let i = 0; i <= n; i++) s += v[i]", 1],
		[
			"the same, tested for leaving",
			"for (let i = 0; ; i++) { if (i > n) break; s += v[i] }",
			1,
		],
		["a key past the counter", "for (let i = 0; i < n; i++) s += v[i + 3]", 3],
		[
			"the same with its operands swapped",
			"for (let i = 0; i < n; i++) s += v[3 + i]",
			3,
		],
		["a key before the counter", "for (let i = 1; i < n; i++) s += v[i - 1]", 0],
		["a counter moved before its use", "let i = 0; while (i < n) { i++; s += v[i] }", 1],
		["a constant limit", "for (let i = 0; i < 64; i++) s += v[i]", 0],
		["a write", "for (let i = 0; i < n; i++) v[i] = m", 0],
		[
			"a second limit, which changes",
			"for (let i = 0, q = n; i < q; i++) { if (i >= n) break; s += v[i]; q = m }",
			0,
		],
		[
			"a use in a loop inside",
			"for (let i = 0; i < n; i++) for (let k = 0; k < m; k++) s += v[i]",
			0,
		],
	])("%s", (_, body, extra) => {
		const source = `export function f(v, n, m) { let s = 0; ${body}; return s }`;
		expect(accesses(family(source))).toMatchObject([{ covers: "bounds", extra }]);
	});

	test("a read and a write of one element share the guard", () => {
		const [read, write] = accesses(
			family("export function f(v, n) { for (let i = 0; i < n; i++) v[i] += 1 }"),
		);
		expect(read).toMatchObject({ covers: "bounds", extra: 0 });
		expect(write).toEqual(read);
	});

	test("each receiver, limit and distance has its own guard", () => {
		const found = accesses(
			family(
				"export function f(v, w, n, m) { let s = 0; for (let i = 0; i < n; i++) s += v[i] + w[i] + v[i + 1]; for (let i = 0; i < m; i++) s += v[i]; return s }",
			),
		);
		expect(found.map(({ covers: how }) => how)).toEqual(Array(4).fill("bounds"));
		expect(new Set(found.map(({ proof }) => proof)).size).toBe(4);
	});
});

describe("a key the loop does not bound keeps its own bounds check", () => {
	test.each([
		[
			"a limit read from the view each time",
			"for (let i = 0; i < v.length; i++) s += v[i]",
		],
		[
			"a limit the body changes",
			"for (let i = 0; i < n; i++) { s += v[i]; if (s) n = m }",
		],
		["a test for inequality", "for (let i = 0; i !== n; i++) s += v[i]"],
		[
			"the way that a negated test leaves by",
			"for (let i = 0; ; i++) { if (!(i < n)) s += v[i]; else m(i) }",
		],
		[
			"a test in one arm only",
			"for (let i = 0; i < 9; i++) { if (m < n) s++; s += v[m] }",
		],
		["a test after the use", "let i = 0; do { s += v[i]; i++ } while (i < n)"],
		["the same with a key that never moves", "do { v[m] = m } while (m < n)"],
		[
			"a test both of whose ends go on",
			"for (let i = 0; i !== m; i++) { if (i >= n) m(); s += v[i] }",
		],
		["the other end of the test", "for (let i = 0; i > n; i--) s += v[i]"],
		["a key that is no counter", "for (let i = 0; i < n; i++) s += v[i & m]"],
		["a distance that is no constant", "for (let i = 0; i < n; i++) s += v[i + m]"],
		[
			"a distance beyond a counter that may be a fraction",
			"for (let i = 0.5; i < n; i++) s += v[i + 1]",
		],
		["the same from an unknown start", "for (let i = m; i < n; i++) s += v[i + 1]"],
		["a distance too large to add", "for (let i = 0; i < n; i++) s += v[i + 5000]"],
	])("%s", (_, body) => {
		const source = `export function f(v, n, m) { let s = 0; ${body}; return s }`;
		expect(covers(source)).toEqual(["view"]);
	});
});

describe("a receiver the loop can replace has no proof", () => {
	test.each([
		["one the body assigns", "for (let i = 0; i < n; i++) { s += v[i]; if (s) v = m }"],
		["a property read again", "for (let i = 0; i < n; i++) s += v.data[i]"],
		["the result of a call", "for (let i = 0; i < n; i++) s += m()[i]"],
		["an access outside the loop", "for (let i = 0; i < n; i++) s++; s += v[n]"],
		["an Array literal", "const w = [n, m]; for (let i = 0; i < n; i++) s += w[i]"],
	])("%s", (_, body) => {
		const source = `export function f(v, n, m) { let s = 0; ${body}; return s }`;
		expect(covers(source)).toEqual(["checked"]);
	});

	test("the same property read once before the loop has one", () => {
		const source =
			"export function f(o, n) { let s = 0; const v = o.data; for (let i = 0; i < n; i++) s += v[i]; return s }";
		expect(covers(source)).toEqual(["bounds"]);
	});
});

describe("the guard runs before the outermost loop that leaves its facts alone", () => {
	const headerOf = (source: string) => {
		const ir = family(source);
		const proofs = accesses(ir);
		const analysis = FamilyAnalysis.begin(ir, "arm64");
		try {
			const loops = findLoops(analysis)!;
			const inner = loops.parent.findIndex((parent) => parent > 0);
			expect(inner).toBeGreaterThanOrEqual(0);
			const outer = loops.parent[inner]! - 1;
			const reads = [...ir.op.keys()].filter((at) => ACCESSES.has(ir.op[at]!));
			const access =
				proofs[
					reads.findIndex((at) => loops.innermost[analysis.blockOf[at]!] === inner + 1)
				]!;
			return access.header === outer
				? "outer"
				: access.header === inner
					? "inner"
					: undefined;
		} finally {
			analysis.finish();
		}
	};

	test.each([
		["both facts from outside", "n", "v", "outer"],
		["a limit of the outer loop", "p", "v", "inner"],
		["a receiver of the outer loop", "n", "v.data", "inner"],
	])("%s", (_, limit, view, loop) => {
		const source = `export function f(v, n) { let s = 0; for (let p = 0; p < 9; p++) { const w = ${view}; for (let i = 0; i < ${limit}; i++) s += w[i] } return s }`;
		expect(headerOf(source)).toBe(loop);
	});
});

test("an object that nothing says is a typed array gets no guard", () => {
	const source =
		"export function f(v, n) { let s = 0; for (let i = 0; i < n; i++) s += v[i]; return s }";
	expect(accesses(family(source, new Map()))).toMatchObject([{ covers: "checked" }]);
});

test("a loop that a branch enters has no block for a guard", () => {
	const ir = family("export function f(v, n, m) { if (m) while (m < n) v[m] = n }");
	const [proof] = accesses(ir);
	expect(proof?.covers).toBe("bounds");
	const header = proof!.header;
	const gate = ir.blockStart[1]! - 1;
	expect(ir.op[gate]).toBe(Op.Branch);
	const preheader = ir.b[gate]!;
	const entry = ir.blockStart[preheader + 1]! - 1;
	expect([ir.op[entry], ir.a[entry]]).toEqual([Op.Jump, header]);
	const branched = familyIr(ir, {
		...ir,
		op: ir.op.with(entry, Op.Branch),
		a: ir.a.with(entry, ir.a[gate]!),
		b: ir.b.with(entry, header),
		c: ir.c.with(entry, ir.c[gate]!),
	});
	verifySsa(branched);
	expect(accesses(branched)).toMatchObject([{ covers: "checked" }]);
});

describe("a loop that a resumption can enter past its header has no proof", () => {
	test("an await in the body", () => {
		const loop = (wait: string) =>
			`export async function f(v, n, g) { let s = 0; for (let i = 0; i < n; i++) { s += v[i]; ${wait} } return s }`;
		expect(covers(loop("g()"))).toEqual(["bounds"]);
		expect(covers(loop("await g()"))).toEqual(["checked"]);
	});

	test("a loop without one inside a loop that waits keeps its own", () => {
		const source =
			"export async function f(o, n, g) { let s = 0; for (;;) { const v = o.data; for (let i = 0; i < n; i++) s += v[i]; await g(s) } }";
		expect(covers(source)).toEqual(["bounds"]);
	});
});

describe("the search for proofs grows with the family and not with its nesting", () => {
	/** As many reads of `v[i]` in one block as there are loops around it. */
	const nested = (depth: number, reads = depth) =>
		`export function f(v, n, g) { let s = 0; for (let i = 0; i < n; i++) { ${Array.from({ length: depth }, (_, at) => `while (g(${at})) {`).join(" ")} ${"s += v[i];".repeat(reads)} ${"}".repeat(depth)} } return s }`;
	const steps = (source: string) => {
		const analysis = FamilyAnalysis.begin(family(source), "arm64");
		const taken = analysis.loopChecks.steps;
		analysis.finish();
		return taken;
	};

	test("twice the loops and twice the reads take twice the steps", () => {
		const [small, medium, large] = [40, 80, 160].map((depth) => steps(nested(depth)));
		expect(medium! / small!).toBeLessThan(2.2);
		expect(large! / medium!).toBeLessThan(2.2);
	});

	test("reads past the last step keep their checks and those before it their proof", () => {
		const found = covers(nested(160));
		const proven = found.lastIndexOf("bounds") + 1;
		expect(proven).toBeGreaterThan(0);
		expect(found.slice(0, proven)).toEqual(Array(proven).fill("bounds"));
		// The read at which the steps run out may still have the view's proof.
		expect(new Set(found.slice(proven + 1))).toEqual(new Set(["checked"]));
	});

	test("a nest with a way back to each of its loops leaves the next loop its proof", () => {
		const depth = 80;
		const loops = Array.from({ length: depth }, (_, at) => `l${at}: while (g(${at})) {`);
		const ways = loops.map((_, at) => `if (g(s)) continue l${at};`);
		const source = `export function f(v, n, g) { let s = 0; ${loops.join(" ")} ${ways.join(" ")} ${"}".repeat(depth)} for (let i = 0; i < n; i++) s += v[i]; return s }`;
		expect(covers(source)).toEqual(["bounds"]);
	});

	test("any number of reads in one loop have their proof", () => {
		expect(new Set(covers(nested(0, 400)))).toEqual(new Set(["bounds"]));
	});
});
