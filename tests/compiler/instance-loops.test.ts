import { expect, test } from "vitest";
import { Op } from "../../src/compiler/ir.ts";
import type { FamilyIr } from "../../src/compiler/ir.ts";
import { runtime } from "../../src/compiler/runtime-operations.ts";
import { countPaths } from "./paths.ts";
import { planUse } from "./program.ts";

/** How often each way through `use` runs a method of its instance and reaches for a field of that. */
function pathsOf(source: string) {
	const { ir } = planUse({ "main.js": source });
	const made = new Set(
		Array.from(ir.op.keys()).filter(
			(index) => ir.op[index] === Op.Runtime && ir.a[index] === runtime("newReceiver"),
		),
	);
	const isOn = (index: number, ...ops: ReadonlyArray<number>) =>
		ops.includes(ir.op[index]!) && made.has(ir.a[index]!);
	return { ir, paths: countPaths(ir, accesses(ir, isOn)) };
}

const accesses = (
	ir: FamilyIr,
	isOn: (index: number, ...ops: ReadonlyArray<number>) => boolean,
) => ({
	turns: (index: number) => ir.op[index] === Op.HeldMethod,
	fields: (index: number) => isOn(index, Op.GetNamed, Op.SetNamed, Op.SetNamedSloppy),
});

const WRITER = `class Writer {
	constructor() { this.pos = 0; this.sum = 0 }
	write(unit) { this.sum += unit; this.pos++ }
}`;

/** What the constructor gives the object. */
const FIELDS = 2;

test.each<[name: string, source: string]>([
	[
		"reads the fields itself",
		`${WRITER}
export function use(units) {
	const writer = new Writer()
	let most = 0
	for (let i = 0; i < units; i++) { writer.write(i); most += writer.pos }
	return most
}`,
	],
	[
		"hands the object on in some of the turns",
		`${WRITER}
export function use(units, given, each) {
	const writer = new Writer()
	for (let i = 0; i < units; i++) { writer.write(i); if (i === given) each(writer) }
	return units
}`,
	],
])("a turn needs no object when the loop %s", (_, source) => {
	const turns = pathsOf(source).paths.filter((path) => path.turns > 0);
	expect(Math.min(...turns.map(({ fields }) => fields))).toBe(FIELDS);
});

test.each<[name: string, source: string]>([
	[
		"every turn hands the object on",
		`${WRITER}
export function use(units, each) {
	const writer = new Writer()
	for (let i = 0; i < units; i++) { writer.write(i); each(writer) }
}`,
	],
	[
		"something had the object before",
		`${WRITER}
export function use(units, each) {
	const writer = new Writer()
	each(writer)
	for (let i = 0; i < units; i++) writer.write(i)
}`,
	],
])("a loop stays as it is when %s", (_, source) => {
	expect(pathsOf(source).ir.op).not.toContain(Op.HeldMethod);
});
