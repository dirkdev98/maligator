import { expect, test } from "vitest";
import { Op } from "../../src/compiler/ir.ts";
import { planUse } from "./program.ts";

function plan(stores: string, answer = "") {
	return planUse({
		"main.js": `
		export function make() {
			const bytes = new Uint8Array(16);
			return function use(other, offset, change) {
				${stores}
				${answer}
			}
		}`,
	}).ir;
}

function assignments(width: number, intoBytes: boolean) {
	return Array.from({ length: width }, (_, index) => {
		const other = index === 0 ? "other[offset]" : `other[offset + ${index}]`;
		const local = `bytes[${index}]`;
		return intoBytes ? `${local} = ${other};` : `${other} = ${local};`;
	}).join("\n");
}

test.each([
	[2, true],
	[4, false],
	[8, true],
	[16, false],
] as const)(
	"a %i-byte run gets one checked copy and the original stores",
	(width, intoBytes) => {
		const ir = plan(assignments(width, intoBytes));
		const sizes = Array.from(ir.a).filter((_, index) => ir.op[index] === Op.TryCopyBytes);
		expect(sizes).toEqual([width]);
		expect(ir.op.filter((op) => op === Op.ViewWrite)).toHaveLength(width);
	},
);

test("copies on either side of reentry have their own checks", () => {
	const stores = assignments(4, true);
	const ir = plan(`${stores}\nchange();\n${stores}`);
	expect(ir.op.filter((op) => op === Op.TryCopyBytes)).toHaveLength(2);
});

test("a read used after the run keeps the individual accesses", () => {
	const ir = plan(
		`const word = bytes[0];
		 other[offset] = word;
		 other[offset + 1] = bytes[1];
		 other[offset + 2] = bytes[2];
		 other[offset + 3] = bytes[3];`,
		"return word;",
	);
	expect(ir.op).not.toContain(Op.TryCopyBytes);
});
