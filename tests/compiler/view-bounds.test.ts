import { expect, test } from "vitest";
import { Op } from "../../src/compiler/ir.ts";
import type { FamilyIr } from "../../src/compiler/ir.ts";
import { verifySsa } from "../../src/compiler/verify-ssa.ts";
import { planUse } from "./program.ts";

/** What an access compares with the length: a certain index, a key that varies, or nothing. */
type Compared = number | "key" | "nothing";

/** Enough steps on elements that code which counts on Numbers pays. */
const MIXED = Array.from({ length: 8 }, (_, at) => `(other[${at}] * ${at + 2})`).join(
	" ^ ",
);

function planned(body: string): FamilyIr {
	return planUse(
		{
			"main.js": `export function use(state, other, word, flag) {
					const at = +word;
					let sum = ${MIXED};
					${body}
					return sum;
				}
				use(new Uint32Array(16), new Uint32Array(8), 5, true)`,
		},
		{ keepCalls: true },
	).ir;
}

/** The accesses to `state`. */
function accesses(ir: FamilyIr): Array<{ index: number; compared: Compared }> {
	return [...ir.op.keys()].flatMap((index) => {
		const isRead = ir.op[index] === Op.ViewRead;
		if (!isRead && ir.op[index] !== Op.ViewWrite) return [];
		const start = ir.b[index]!;
		const array = ir.operands[start]!;
		if (ir.op[array] !== Op.Param || ir.a[array] !== 0) return [];
		const key = ir.operands[start + 1]!;
		const [, length, standIn = key] = ir.operands.subarray(
			start + (isRead ? 2 : 3),
			start + ir.c[index]!,
		);
		const ownKey = standIn === key && ir.op[key] !== Op.Number ? "key" : undefined;
		const compared =
			length === undefined ? "nothing" : (ownKey ?? ir.constants[ir.a[standIn]!]!);
		return [{ index, compared }];
	});
}

const compares = (body: string) =>
	accesses(planned(body)).map(({ compared }) => compared);

test("accesses in one block with constant keys compare once, with the largest", () => {
	expect(
		compares("sum ^= state[2] ^ state[7] ^ (state[4] * 7); state[1] = sum;"),
	).toEqual([7, "nothing", "nothing", "nothing"]);
});

test("masked keys share the least that another key can be, not what a mask allows", () => {
	expect(
		compares(
			"sum ^= state[at & 3] ^ state[(at >> 2) & 3] ^ state[4 | (at & 3)] ^ state[at & 7];",
		),
	).toEqual([4, "nothing", "key", "key"]);
});

test("enough reads or stores with keys of their own share the largest that any can have", () => {
	expect(
		compares(
			"sum ^= state[at & 15] ^ state[(at >> 4) & 15] ^ state[8 | (at & 7)] ^ state[at >>> 28];",
		),
	).toEqual([15, "nothing", "nothing", "nothing"]);
	expect(
		compares("state[0] = sum; state[1] = at; state[2] = sum; state[3] = sum ^ at;"),
	).toEqual([3, "nothing", "nothing", "nothing"]);
});

test("an index that only a store needs isn't asked of others, since it may be past the end", () => {
	expect(compares("state[9] = sum; sum ^= state[2] ^ state[7]; state[3] = sum;")).toEqual(
		[9, 7, "nothing", "nothing"],
	);
	expect(compares("state[3] = sum; state[9] = sum; sum ^= state[2] ^ state[7];")).toEqual(
		[7, 9, "nothing", "nothing"],
	);
});

test("accesses of which none can prove another one compare their own keys", () => {
	expect(compares("sum ^= state[at] ^ state[at & 7] ^ (state[4] * 7);")).toEqual([
		"key",
		"key",
		4,
	]);
});

test("a comparison holds for what it comes before, up to its index", () => {
	expect(
		compares(
			`sum ^= state[3] ^ state[1];
			if (flag) sum ^= state[2] * 7;
			else sum ^= state[9] ^ state[8];
			sum ^= state[9] ^ state[3];`,
		),
	).toEqual([3, "nothing", "nothing", 9, "nothing", 9, "nothing"]);
});

test("a key that can pass the index that stands in for it is refused", () => {
	const ir = planned("sum ^= state[2] ^ state[7] ^ state[4];");
	const { index } = accesses(ir)[0]!;
	const standIn = ir.operands[ir.b[index]! + ir.c[index]! - 1]!;
	const constants = ir.constants.with(ir.a[standIn]!, 1);
	expect(() => verifySsa({ ...ir, constants })).toThrow(`v${index}: access to`);
});
