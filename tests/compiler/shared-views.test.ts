import { expect, test } from "vitest";
import { Op, ViewTest } from "../../src/compiler/ir.ts";
import { verifySsa } from "../../src/compiler/verify-ssa.ts";
import { planUse } from "./program.ts";

const READS = 8;
/** Enough arithmetic on the elements of `from` that code which counts on Numbers pays. */
const MIXED = Array.from({ length: READS }, (_, at) => `from[${at}] * ${at + 2}`).join(
	" ^ ",
);

/** Where `use` looks at a typed array and leaves if it is another, and how it takes elements. */
function looks(body: string, more = "") {
	const { ir } = planUse(
		{
			"main.js": `export function use(from, given, turns) { ${body} }
				${more}
				use(new Uint32Array(8), {}, 4)`,
		},
		{ keepCalls: true },
	);
	const count = (op: number, bits?: number) =>
		ir.op.filter((code, index) => code === op && (bits ?? ir.c[index]) === ir.c[index])
			.length;
	return {
		ir,
		looks: count(Op.ViewBase, ViewTest.asks),
		shared: count(Op.ViewRead),
		alone: count(Op.GetElement),
	};
}

test("accesses that follow each other share one look at a typed array", () => {
	expect(looks(`return ${MIXED}`)).toMatchObject({
		looks: 1,
		shared: READS,
		alone: 0,
	});
});

test.each([
	["a call", "given(from)"],
	["a read that can have a getter", "given.size"],
	["a conversion of what may be an object", "given * 2"],
	["a store to what may have a setter", "given[turns] = 1"],
])("%s ends what a look found", (_what, between) => {
	const { looks: found } = looks(
		`const first = ${MIXED}; const other = ${between}; return [first, other, ${MIXED}]`,
	);
	expect(found).toBe(2);
});

test("an exception ends what a look found, since what threw may have run code", () => {
	const { looks: found } = looks(
		`const first = ${MIXED};
		try { from[given] = 1 } catch { return [first, ${MIXED}] }
		return first`,
	);
	expect(found).toBe(2);
});

test("a new object doesn't end it", () => {
	const { looks: found } = looks(
		`const first = { sum: ${MIXED} }; return [first, ${MIXED}]`,
	);
	expect(found).toBe(1);
});

test("a loop that calls nothing looks once, before its first turn", () => {
	const { ir, looks: found } = looks(
		`let last;
		for (let turn = 0; turn < 9; turn++) last = { turn, sum: ${MIXED} };
		return last`,
	);
	const at = ir.op.findIndex(
		(op, index) => op === Op.ViewBase && ir.c[index] === ViewTest.asks,
	);
	expect(found).toBe(1);
	expect(at).toBeLessThan(ir.op.indexOf(Op.Phi));
});

test("a length has to be of what the look right before it found", () => {
	const { ir } = looks(`return ${MIXED}`);
	const length = ir.op.indexOf(Op.ViewLength);
	expect(() => verifySsa({ ...ir, a: ir.a.with(length, ir.a[length]! + 1) })).toThrow(
		"nothing asked right before",
	);
});
