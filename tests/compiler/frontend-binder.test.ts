import { runInNewContext } from "node:vm";
import { describe, expect, test } from "vitest";
import { differenceOf, exclusionOf } from "../../scripts/frontend-differential.ts";
import { planOf } from "../../src/compiler/frontend/closure-plan.ts";
import { BodyFlag, BodyReader, Header } from "../../src/compiler/frontend/hir.ts";
import {
	evaluated,
	loweredByCandidate,
	MODULE,
	parsed,
	SLOPPY,
} from "./frontend-testing.ts";

/** What the last function of `source` returns, in Node and as the records of the frontend say. */
function returned(source: string): { node: unknown; records: unknown } {
	const name = /function (\w+)\(\) \{/.exec(source)![1]!;
	return {
		node: runInNewContext(`${source}\n${name}()`),
		records: evaluated(loweredByCandidate(source, SLOPPY).at(-1)!, []),
	};
}

function expectReturned(source: string, value: unknown): void {
	expect(returned(source)).toEqual({ node: value, records: value });
}

describe("a function and a `var` of one name in a static block", () => {
	test.each([
		["before another `var`", "var fill, lid;"],
		["after another `var`", "var lid, fill;"],
		["between two others", "var lid; var fill; var rim;"],
	])("share a cell that is there before its first value, %s", (_, variables) => {
		expectReturned(
			`function open() { let read; class Shelf { static { function fill() {} ${variables} read = () => fill + lid; fill = 2; lid = 3; } } return read(); }`,
			5,
		);
	});
});

describe("a function that one in the block of a `catch` replaces", () => {
	test.each([
		["with only a name", "catch (stamp) { { function stamp() { return 2; } } }", 2],
		["without a name", "catch { { function stamp() { return 2; } } }", 2],
		[
			"in a `catch` of the same name",
			"catch (stamp) { try { throw 0; } catch (stamp) { { function stamp() { return 2; } } } }",
			2,
		],
		[
			"in a clause",
			"catch (stamp) { switch (0) { case 0: function stamp() { return 2; } } }",
			2,
		],
		[
			"with the name in a pattern",
			"catch ({ stamp }) { { function stamp() { return 2; } } }",
			1,
		],
		[
			"with a `let` of the name in it",
			"catch (stamp) { { let stamp; { function stamp() { return 2; } } } }",
			1,
		],
	])("is there before that block runs, %s", (_, clause, value) => {
		expectReturned(
			`function open() { function stamp() { return 1; } try { throw 0; } ${clause} return stamp(); }`,
			value,
		);
	});

	test("stays when the block never runs", () => {
		expectReturned(
			"function open() { function stamp() { return 1; } try {} catch (stamp) { { function stamp() { return 2; } } } return stamp(); }",
			1,
		);
	});

	test("changes for a function that has it", () => {
		expectReturned(
			"function open() { function stamp() { return 1; } const read = () => stamp(); const before = read(); try { throw 0; } catch (stamp) { { function stamp() { return 2; } } } return 10 * before + read(); }",
			12,
		);
	});
});

test("a block can declare more functions than a call can have arguments", () => {
	const functions = "function stamp() { return 1; }".repeat(33_000);
	expectReturned(`function open() { { ${functions} } return stamp(); }`, 1);
});

test.each([
	[
		"the block of the call",
		"{ let row = 3; eval = other; return eval('row'); function eval() {} }",
		true,
	],
	["a block around that", "{ { return eval('row'); } function eval() {} }", true],
	[
		"a clause after that of the call",
		"switch (0) { case 0: return eval('row'); default: function eval() {} }",
		true,
	],
	[
		"the block, with an escape in its name",
		"{ return eval('row'); function /* own */ ev\\u0061l() {} }",
		true,
	],
	["no block", "{ return eval('row'); }", false],
])(
	"a call of a constant `eval` is direct if a function has the name in %s",
	(_, body, isDirect) => {
		const source = `function open(other) { const eval = () => 0; ${body} }`;
		const { functions, names } = parsed(source, { ...SLOPPY, directEval: true });
		const flags = new BodyReader(functions[0]!.body, names).header(Header.flags);
		expect((flags & BodyFlag.containsDirectEval) !== 0).toBe(isDirect);
	},
);

test.each([
	["using", "function open() { using tray = () => tray; }", ["tray"]],
	["await using", "async function open() { await using tray = () => tray; }", ["tray"]],
	["const", "function open() { const tray = () => tray; return tray; }", []],
])(
	"a function with its own name from `%s` has a cell where a getter can call it before the name has it",
	(_, source, cells) => {
		const { functions, names } = parsed(source, MODULE);
		const reader = new BodyReader(functions[0]!.body, names);
		const planned = planOf(reader).steps.flatMap((step) => step.cells);
		expect(planned.map(({ slot }) => reader.bindingName(slot))).toEqual(cells);
	},
);

describe("a difference that the generator of programs leaves out", () => {
	const inputOf = (text: string) => ({ file: "shelf.js", goal: "sloppy", text }) as const;

	test.each([
		[
			"a function of a static block that is a var too has one cell for both",
			"function open(note) { class Shelf { static { function fill() {} note(() => fill); var fill = 4; } } }",
		],
		[
			"a getter can call a function with its own name before a using has given it that",
			"{ using tray = () => tray; }",
		],
		[
			"a function is there before one in the block of a catch with its name replaces it",
			"function open() { function stamp() {} try { throw 0; } catch (stamp) { { function stamp() { return 2; } } } return stamp(); }",
		],
	])("%s, but not if the candidate fails", (name, source) => {
		const input = inputOf(source);
		const found = differenceOf(input)!;
		expect(exclusionOf(input, found)).toBe(name);
		const failed = {
			...found,
			candidate: "crashes: the closure plan",
			control: "accepts",
		};
		expect(exclusionOf(input, failed)).toBeUndefined();
	});
});
