import { expect, test } from "vitest";
import { NameTable } from "../../src/compiler/frontend/names.ts";
import { parseProgram } from "../../src/compiler/frontend/parser.ts";
import { verifyFunction } from "../../src/compiler/frontend/verify-hir.ts";
import { compareFrontends, parsed } from "./frontend-testing.ts";

const WRAPPERS = [
	["while (item) {", "}"],
	["item(() => {", "});"],
	["class Parcel { static {", "} }"],
	["item(({ [item]: () => {", "} }));"],
] as const;

function mixedNesting(depth: number): string {
	const layers = Array.from(
		{ length: depth },
		(_, index) => WRAPPERS[index % WRAPPERS.length]!,
	);
	const open = layers.map(([start]) => start).join("\n");
	const close = layers
		.reverse()
		.map(([, end]) => end)
		.join("\n");
	return `function entry(item) {\n${open}\nitem;\n${close}\n}`;
}

test("verifies HIR across 5,001 nested statement, function, class and expression wrappers", () => {
	const { functions, names } = parsed(mixedNesting(5_001));
	verifyFunction(functions[0]!, names);
});

test("preserves the records of a mixed function, class and statement nest", () => {
	expect(compareFrontends(mixedNesting(8)).different).toEqual([]);
});

test("lists empty and nested statements at their own lexical boundaries", () => {
	const source = "function shade(value) { { value.dark = 2; } ; return value; }";
	const { functions, statementBoundaries } = parsed(source, {
		goal: "module",
		names: new NameTable(0),
		statementBoundaries: true,
	});
	const [written] = functions;
	const rows = statementBoundaries!.get(written!.body)!;
	const firstBrace = source.indexOf("{");
	const siblings = rows.filter(([list]) => written!.start + list === firstBrace);
	expect(
		siblings.map(([, start, end]) =>
			source.slice(written!.start + start, written!.start + end),
		),
	).toEqual(["{ value.dark = 2; }", ";", "return value;"]);
	const [, , , from, to] = siblings[1]!;
	expect(from).toBe(to);
});

test("keeps the complete source ranges for grouped invocations and prefix writes", () => {
	const source =
		'function lock() { (Object).defineProperty(Array.prototype, "next", {}); ++Array["prototype"].next; }';
	const { functions, lockedWriteSites } = parsed(source, {
		goal: "module",
		names: new NameTable(0),
		lockedWriteSites: true,
	});
	const [written] = functions;
	expect(
		lockedWriteSites!
			.get(written!.body)!
			.map(([, start, end]) =>
				source.slice(written!.start + start, written!.start + end),
			),
	).toEqual([
		'(Object).defineProperty(Array.prototype, "next", {})',
		'++Array["prototype"].next',
	]);
});

test("rejects a repeated exported var at its second written binding", () => {
	const source = "export var parcel, parcel;";
	const result = parseProgram(source, { goal: "module", names: new NameTable(0) });
	expect(result).toMatchObject({
		kind: "syntax",
		message: "Duplicate export of 'parcel'",
		start: source.lastIndexOf("parcel"),
	});
});
