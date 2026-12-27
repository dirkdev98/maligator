import { runInNewContext } from "node:vm";
import { beforeAll, describe, expect, test } from "vitest";
import { parseProgram } from "../../src/compiler/frontend/parser.ts";
import { Rejection } from "../../src/compiler/frontend/rejection.ts";
import { Op } from "../../src/compiler/ir.ts";
import {
	compareFrontends,
	excerptsOf,
	loweredByCandidate,
	loweredByControl,
	MODULE,
	SLOPPY,
} from "./frontend-testing.ts";
import type { Comparison, Excerpt, Excerpts } from "./frontend-testing.ts";

/**
 * Expects both frontends to declare the same functions in `source`, with the same header,
 * operations, tables and positions.
 */
function expectSameSsa(source: string, options = MODULE): void {
	expect(loweredByCandidate(source, options)).toStrictEqual(
		loweredByControl(source, options),
	);
}

test("a leaf function keeps generic addition", () => {
	const source = "function inc(x) { return x + 1 }";
	expect(loweredByCandidate(source)[0]?.op).toContain(Op.Add);
	expectSameSsa(source);
});

test.for([
	["no statements", "function f() {}"],
	["no statements after comments", "function f /* a */ ( /* b */ ) { /* c */ }"],
	[
		"a function further on in the module",
		"function a(x) { return x }\nfunction f(x) { return -x }",
	],
	["a return without a value", "function f(x) { return\nx }"],
	["statements after a return", 'function f(x) { return x; x + 1.5; "after"; return 2 }'],
	["statements without semicolons", "function f(x, y) { x + y\n-x\nreturn y }"],
	["a trailing comma after the parameters", "function f(x, y,) { return y }"],
	["a parameter that shares the function's name", "function f(f) { return f }"],
	[
		"contextual words as names",
		"function f(of, type, async) { return of + type + async }",
	],
	["numbers", "function f() { 0; 8388607; 8388608; 1.5; 1e999; 5e-324; 0xff; 1_000 }"],
	["one constant twice", "function f() { return 0.5 + 0.5 }"],
	["strings", String.raw`function f() { ""; "a\n\u{1F600}"; '"'; "a" + "b" + "a" }`],
	["a string with an unpaired surrogate", String.raw`function f() { return "a\uD800" }`],
	["other literals", "function f() { true; false; null; 0x1Fn; return 10n }"],
	["unary operators", "function f(x) { return -+!~x }"],
	["typeof", "function f(x) { return typeof x + typeof typeof 1 }"],
	["void", "function f(x) { return void (x + 1) }"],
	["delete of a value", "function f(x) { return delete (x + 1) }"],
	["left association", "function f(a, b, c) { return a - b - c }"],
	["right association of powers", "function f(a, b, c) { return a ** b ** c }"],
	["a unary exponent", "function f(a, b) { return a ** -b * (-a) ** b }"],
	["parentheses", "function f(a, b, c) { return ((a) - ((b - (c)))) }"],
	[
		"each level of precedence",
		"function f(a, b) { return a | b ^ a & b == a < b << a + b * a ** b * a + b << a < b == a & b ^ a | b }",
	],
	[
		"comparisons",
		"function f(a, b) { a == b; a != b; a === b; a !== b; a < b; a <= b; a > b; a >= b }",
	],
	["shifts", "function f(a, b) { a << b; a >> b; a >>> b }"],
	["bit operators", "function f(a, b) { a & b; a | b; a ^ b }"],
	["in and instanceof", 'function f(a, b) { return "x" in a === b instanceof a }'],
	[
		"mixed unary and binary operators",
		"function f(a, b) { return - -a - +b * (~a) ** b ** !a }",
	],
	[
		"operators apart from their operands",
		"function f(a, b) {\n\treturn (a /* b */)\n\t\t// c\n\t\t>>> /* d */ (b)\n}",
	],
	["positions after wide characters", 'function f(𝑥) { return "😀" + 𝑥 + 1 }'],
] as const)("a leaf with %s lowers as before", ([, source]) => {
	expectSameSsa(source);
});

test.for([
	["is sloppy", "function f(x) { return x }"],
	["turns strict", 'function f(x) { "use strict"; return x }'],
	[
		"turns strict after another directive",
		"function f(x) { 'a'; 'use strict'\nreturn x }",
	],
	[
		"has an escape in its directive",
		String.raw`function f(x) { "use\x20strict"; return x }`,
	],
	["has its directive in parentheses", 'function f(x) { ("use strict"); return x }'],
	[
		"starts a longer expression with a directive",
		'function f(x) { "use strict" + x; return x }',
	],
	["repeats a parameter", "function f(a, b, a) { return a + b }"],
	["deletes a parameter", "function f(x) { return delete x === delete ((x)) }"],
	["has octal literals", String.raw`function f() { return 017 + 089 + "\101" }`],
	[
		"uses words that strict code reserves",
		"function f(yield, static, await) { return yield + static + await }",
	],
] as const)("a script function that %s lowers as before", ([, source]) => {
	expectSameSsa(source, SLOPPY);
});

describe("the comparison", () => {
	test("tells two declarations of one name apart", () => {
		const source = "function f(a) { return a }\nfunction f() { return 2 }";
		expect(compareFrontends(source, SLOPPY)).toMatchObject({
			same: 1,
			different: [`f@${source.indexOf("return a")}`],
		});
	});

	test("leaves out a sloppy function for a receiver that only the control makes", () => {
		const source = 'function f(x) { return "this" }';
		const unseen = source.replace("this", String.raw`th\x69s`);
		expect(loweredByControl(source, SLOPPY)).not.toEqual(
			loweredByCandidate(source, SLOPPY),
		);
		expect(loweredByControl(unseen, SLOPPY)).toStrictEqual(
			loweredByCandidate(source, SLOPPY),
		);
		expect(compareFrontends(source, SLOPPY)).toEqual({
			same: 0,
			excluded: { receiverFromText: 1, misreadDecimal: 0 },
			different: [],
		});
	});

	test.for(["0128.1", "08e1_2"])(
		"leaves out a sloppy function for %s, which only the control misreads",
		(literal) => {
			const source = `function f() { return ${literal} }`;
			const [candidate] = loweredByCandidate(source, SLOPPY);
			const [control] = loweredByControl(source, SLOPPY);
			const inNode = runInNewContext(literal) as number;
			expect(Array.from(candidate!.constants)).toEqual([inNode]);
			expect(Array.from(control!.constants)).not.toEqual([inNode]);
			expect(compareFrontends(source, SLOPPY)).toEqual({
				same: 0,
				excluded: { receiverFromText: 0, misreadDecimal: 1 },
				different: [],
			});
		},
	);

	test.for([
		["a strict function with a receiver in its text", '"use strict"; return "this"'],
		["a legacy decimal without octal digits in front", "return 089.5 + 0018.5"],
		["a legacy decimal with a separator in its fraction", "return 08.1_5e1_2"],
		["a legacy decimal with a plain exponent", "return 0128e12"],
	] as const)("leaves %s in", ([, body]) => {
		expect(compareFrontends(`function f() { ${body} }`, SLOPPY)).toMatchObject({
			same: 1,
			different: [],
		});
	});
});

describe("on the code of the compiler", () => {
	let excerpts: Excerpts;

	beforeAll(() => {
		excerpts = excerptsOf("");
	});

	describe.for([
		["module", MODULE],
		["sloppy script", SLOPPY],
	] as const)("in a %s", ([goal, options]) => {
		/** Compares every function in `sources`, each of which stands alone. */
		function expectNoDifference(what: string, sources: ReadonlyArray<string>): void {
			const comparisons = sources.map((source) => compareFrontends(source, options));
			const total = (count: (comparison: Comparison) => number) =>
				comparisons.reduce((sum, comparison) => sum + count(comparison), 0);
			const receivers = total(({ excluded }) => excluded.receiverFromText);
			const decimals = total(({ excluded }) => excluded.misreadDecimal);
			// oxlint-disable-next-line no-console -- A pass has to show how much it left out.
			console.info(
				`${what} in a ${goal}: ${total(({ same }) => same)} the same, left out ${receivers} for a receiver and ${decimals} for a decimal`,
			);
			expect(comparisons.flatMap(({ different }) => different)).toEqual([]);
			expect(total(({ same }) => same)).toBeGreaterThan(0);
			if (options === MODULE) expect(receivers + decimals).toBe(0);
		}

		const sourcesOf = (group: ReadonlyArray<Excerpt>) =>
			group.map(({ source }) => source);

		test("every supported function declaration lowers as before", () => {
			expectNoDifference("declarations", sourcesOf(excerpts.declarations));
		});

		test("every other function with a supported body lowers as before", () => {
			expectNoDifference("other functions", sourcesOf(excerpts.functions));
		});

		test("every expression of operators lowers as before", () => {
			expectNoDifference("expressions", [sourcesOf(excerpts.expressions).join("\n")]);
		});
	});

	test("every other function declaration is unsupported rather than wrong", () => {
		const kinds = excerpts.others.map(({ at, source }) => {
			const result = parseProgram(source, MODULE);
			return result instanceof Rejection ? result.kind : `accepted ${at}`;
		});
		expect(new Set(kinds)).toEqual(new Set(["unsupported"]));
	});
});
