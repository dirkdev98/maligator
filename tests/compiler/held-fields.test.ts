import { expect, test } from "vitest";
import { Op } from "../../src/compiler/ir.ts";
import { callsCharCodeAt } from "../../src/compiler/views.ts";
import { countPaths } from "./paths.ts";
import { planUse } from "./program.ts";

/** How often each way through `use` scans a unit and reaches for a field of its scanner. */
function pathsOf(turn: string) {
	const { ir } = planUse({
		"main.js": `class Scanner { constructor(text) { this.text = text; this.pos = 0 } }
export function use(scanner, each) {
	while (scanner.pos < scanner.text.length) { ${turn} scanner.pos++ }
}
export const scan = (text, each) => use(new Scanner(text), each)`,
	});
	const isOnField = (index: number) =>
		[Op.GetNamed, Op.SetNamed, Op.SetNamedSloppy].some((op) => op === ir.op[index]) &&
		["pos", "text"].includes(ir.names[ir.b[index]!]!);
	return countPaths(ir, {
		units: (index) => callsCharCodeAt(ir, index),
		fields: isOnField,
		asks: (index) => ir.op[index] === Op.ProvenRead,
	});
}

test("a turn that runs no code of the program leaves the fields alone", () => {
	const scans = pathsOf(
		"if (scanner.text.charCodeAt(scanner.pos) === 33) each(scanner);",
	).filter(({ units }) => units > 0);
	// The position goes back once, after the last turn.
	expect(Math.min(...scans.map(({ fields }) => fields))).toBe(1);
});

test("a loop that runs code in every turn asks for no fields ahead", () => {
	const paths = pathsOf("each(scanner, scanner.text.charCodeAt(scanner.pos));");
	expect(paths.every(({ asks }) => asks === 0)).toBe(true);
});
