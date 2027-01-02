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

/**
 * The looks that end by themselves in the code of `use`, and the accesses at what they find,
 * where the field `bytes` has typed arrays.
 */
function outliving(body: string) {
	const { ir } = planUse(
		{
			"main.js": `export const make = () => ({ bytes: new Uint8Array(8) });
				export function use(given, at, other) { const { bytes } = other; ${body} }`,
		},
		{ keepCalls: true },
	);
	const bits = ViewTest.asks | ViewTest.ends;
	const bases = ir.op.filter((op, at) => op === Op.ViewBase && ir.c[at] === bits);
	const accesses = ir.op.filter((op) => op === Op.ViewRead || op === Op.ViewWrite);
	return { looks: bases.length, accesses: accesses.length };
}

test.each([
	["accesses share", "return [bytes[at], bytes[at + 1]]", 1, 2],
	["one on a branch shares", "const first = bytes[at]; if (at) bytes[0] = first", 1, 2],
	["what goes to bytes has", "bytes[0] = given[at]; bytes[1] = given[at + 1]", 2, 4],
	["what comes from bytes has", "given[at] = bytes[0]; given[at + 1] = bytes[1]", 2, 4],
	[
		"bytes of an integer share",
		"given[at] = at >>> 8; given[1] = at & 127 | 128; return bytes[0]",
		1,
		2,
	],
	[
		"an integer of bytes shares",
		"return [bytes[0], given[0] | given[1] << 8 | given[2] << 16]",
		1,
		3,
	],
])("%s a look that whatever runs code ends", (_what, body, looks, accesses) => {
	expect(outliving(body)).toEqual({ looks, accesses });
});

test.each([
	["nothing tells of bytes", "return [bytes[0], given[at], given[at + 1]]"],
	[
		"the elements are whole integers",
		"given[at] = at ^ other; given[1] = given[2] | 0; return bytes[0]",
	],
	[
		"a call comes between them",
		"const first = bytes[at]; given(); return first ^ bytes[at]",
	],
	["they are on ways apart", "return at ? bytes[at] : bytes[1]"],
	[
		"a loop is between them",
		"let sum = bytes[at]; while (given(sum)) sum++; return bytes[sum]",
	],
])("accesses look for themselves where %s", (_what, body) => {
	expect(outliving(body)).toEqual({ looks: 0, accesses: 0 });
});

test("a field that a symbol names isn't an element, whatever it holds", () => {
	const { ir } = looks(
		"given[state] = turns & 1; given[flags] = turns >>> 8; return from[0]",
		"const state = Symbol(); const flags = Symbol();",
	);
	expect(ir.op).not.toContain(Op.ViewWrite);
});

test("a length has to be of what the look right before it found", () => {
	const { ir } = looks(`return ${MIXED}`);
	const length = ir.op.indexOf(Op.ViewLength);
	expect(() => verifySsa({ ...ir, a: ir.a.with(length, ir.a[length]! + 1) })).toThrow(
		"nothing asked right before",
	);
});
