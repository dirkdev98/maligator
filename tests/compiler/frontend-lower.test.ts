import { runInNewContext, runInThisContext } from "node:vm";
import { beforeAll, describe, expect, test } from "vitest";
import { PositionName } from "../../src/compiler/abi.ts";
import { parseProgram } from "../../src/compiler/frontend/parser.ts";
import { Rejection } from "../../src/compiler/frontend/rejection.ts";
import { Op } from "../../src/compiler/ir.ts";
import {
	compareFrontends,
	evaluated,
	excerptsOf,
	loweredByCandidate,
	loweredByControl,
	MODULE,
	SLOPPY,
} from "./frontend-testing.ts";
import type { Excerpts } from "./frontend-testing.ts";

/**
 * Expects both frontends to declare the same functions in `source`, with the same header,
 * operations, tables and positions, and the same names for what their operations use.
 */
function expectSameLowering(source: string, options = MODULE): void {
	expect(loweredByCandidate(source, options).map(({ ir }) => ir)).toStrictEqual(
		loweredByControl(source, options).map(({ ir }) => ir),
	);
	expect(compareFrontends(source, options).different).toEqual([]);
}

test("a leaf function keeps generic addition", () => {
	const source = "function inc(x) { return x + 1 }";
	expect(loweredByCandidate(source)[0]?.ir.op).toContain(Op.Add);
	expectSameLowering(source);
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
	["powers of updates", "function f(a, b) { return ++a ** b-- * a++ ** --b }"],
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
	expectSameLowering(source);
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
	expectSameLowering(source, SLOPPY);
});

test.for([
	[
		"names in the order of the source",
		'function f(o) { o.a = o.b; o.c += o.d; o["e"] = o.f.g; o.h.i++ }',
	],
	[
		"one name for a string and a property",
		'function f(o) { o.a = "a"; return o["a"].a }',
	],
	[
		"targets and calls apart from their operators",
		"function f(o, x) {\n\to /* a */ . b\n\t\t/* c */ = x;\n\to\n[ x ]\n\t+= 1; o . b ( x )\n\t\t. c\n( x ); new\no . b (x)\n}",
	],
	[
		"targets that start with parentheses",
		"function f(o, x) { (o).b = 1; ((o) + x)[(x) - o] += 2; (o = x).b++; ++(o.b)[(x)]; ((o.b)) = 3 }",
	],
	[
		"calls with one argument that have an operation of their own",
		"function f(o, x) { o.exec(x); o.test(x); o.a.charCodeAt(o.test(x)); (o.exec)(x) }",
	],
	[
		"calls like those that don't",
		'function f(o, x) { o.exec(); o.exec(x, 1); o["exec"](x); o.exec; x(1) }',
	],
	["a declaration as its entry", "function f(o) { let a = (o.b); return a }"],
	["a declaration without a value as its entry", "function f() { var a, b = 1 }"],
	["a block as its entry", "function f() { { let a = 1 } }"],
	["an empty statement as its entry", "function f() { ; let a = 1 }"],
	[
		"names of other functions",
		"function g(a) { a; b; var b }\nfunction f(b) { { let a = b; b = a } return b }",
	],
] as const)("a function with %s lowers as before", ([, source]) => {
	expectSameLowering(source);
	expectSameLowering(source, SLOPPY);
});

describe.for([
	["module", MODULE],
	["sloppy script", SLOPPY],
] as const)("in a %s, a function does what Node does with", ([, options]) => {
	const calls: Array<unknown> = [];
	function record(this: unknown, ...values: ReadonlyArray<unknown>): unknown {
		calls.push([this, ...values]);
		return values[0];
	}
	class Pair {
		static readonly Inner = Pair;
		readonly values: ReadonlyArray<unknown>;
		constructor(...values: ReadonlyArray<unknown>) {
			this.values = values;
		}
	}

	/** What `call` does with an object, a number and `record`, or the error that it throws. */
	function outcome(call: (values: ReadonlyArray<unknown>) => unknown) {
		calls.length = 0;
		const fixed = Object.freeze({ a: 1 });
		const object = {
			a: 1,
			key: "a",
			inner: { b: 2n },
			list: [1, 2],
			fixed,
			record,
			Pair,
		};
		let end: unknown;
		try {
			end = { result: call([object, 3, record]) };
		} catch (error) {
			end = String(error);
		}
		return { end, calls: [...calls], object };
	}

	test.for([
		[
			"declarations",
			"var a = 1, b; let c = a + 1, d; const e = c + 1; record(a, b, c, d, e)",
		],
		[
			"a `var` before its declaration",
			"record(a); a = 1; record(a); var a = 2; return a",
		],
		["a `var` in a block", "{ { var a = 1 } } return a"],
		["a `var` that repeats", "var a = 1; var a; record(a); var a = 2; return a"],
		["a `var` of a parameter", "var n; record(n); { var n = 1 } return n"],
		[
			"shadowing",
			"let a = 1; { let a = 2; { const a = 3, n = 4; record(a, n) } record(a, n) } return a",
		],
		["a name used before a block declares it", "let a = 1; { record(a); let a = 2 }"],
		["a name used in a block before its declaration", "{ { record(a) } } const a = 2"],
		["a declaration that reads itself", "let a = record(1) + a"],
		["an assignment before a declaration", "a = record(1); let a"],
		["an update before a declaration", "a++; let a"],
		["an assignment to a constant", "const a = 1; a = record(2)"],
		["a compound assignment to a constant", "const a = 1; a += record(2)"],
		["an update of a constant", "const a = 1; --a"],
		["code after a return", "let a = 1; return a; a = 2; let b = a"],
		["chained assignments", "let a, b; a = b = n += 2; return record(a, b, n)"],
		["the value of an assignment", "return (n = 5) + n + (n += 2)"],
		["a target in parentheses", "(n) = 4; ((n)) += 1; (n)++; (o.a) = n; (o[o.key])--"],
		[
			"each compound assignment",
			"n += 4; n -= 1; n *= 7; n /= 2; n %= 13; n **= 3; n <<= 3; n >>= 1; n >>>= 1; n &= 991; n |= 32; n ^= 5; return n",
		],
		["the value of each update", "return record(n++, ++n, n--, --n, n)"],
		[
			"updates of what isn't a number",
			'let a = "5", b = 1n, c; return record(a++, a, b--, b, ++c)',
		],
		["reads of properties", 'return record(o.a, o["a"], o[o.key], o.inner.b, o.list[1])'],
		["writes of properties", "record(o.a = 2, o[o.key] = o.b = 3, o.list[2] = 4)"],
		["compound assignments to properties", "record(o.a += 2, o[o.key] *= 3, o.key += 1)"],
		[
			"updates of properties",
			"record(o.a++, ++o.a, o[o.key]--, --o[o.key], o.inner.b++, o.list[0]++)",
		],
		[
			"operands of an assignment in their order",
			"record(o)[record('a')] = record(1); record(o)[record('a')] += record(2); record(o).a -= record(3)",
		],
		["reserved words as property names", "o.if = o.new = 1; return o.if + o.let"],
		["reads of what has no properties", "record(o.none); o.none.b"],
		["writes to what has no properties", "o.none.b = record(1)"],
		["compound assignments to what has no properties", "o.none.b += record(1)"],
		[
			"writes to a property that is fixed",
			"o.fixed.a = 2; o.fixed['a'] += 1; o.fixed.b++",
		],
		[
			"deleting properties",
			"record(delete o.a, delete o[o.key], delete (o.inner.b), delete o.b)",
		],
		["deleting a property that is fixed", "return delete o.fixed.a"],
		[
			"deleting what isn't a property",
			"return record(delete record(1), delete (n = 2), n)",
		],
		["calls", 'record(); return record(1, "x", record(n), n = 4, n,)'],
		["calls of what a call returns", "return record(record)(1)"],
		[
			"calls of methods",
			'o.record(1); o["record"](2, 3); (o.record)(4); (o[(o.record)("record")])(5)',
		],
		["calls of a method as a function", "let a = o.record; a(1); (a = o.record)(2)"],
		["calls of built-in methods", 'return record("abc".charCodeAt(1), "abc".slice(1))'],
		[
			"constructions",
			"record(new o.Pair, new o.Pair(), new o.Pair(1, n), new (o.Pair)(2))",
		],
		[
			"what follows a construction",
			"record(new o.Pair(1).values, new o.Pair.Inner(2).values[0], new (record(o.Pair))(3))",
		],
		["a statement per line", "let a = n\nn\n++a\nrecord\n(a)"],
	] as const)("%s", ([, body]) => {
		const source = `function f(o, n, record) { ${body} }`;
		expectSameLowering(source, options);
		const [candidate] = loweredByCandidate(source, options);
		const inNode = runInThisContext(
			options === MODULE ? `"use strict"; (${source})` : `(${source})`,
		) as (...values: ReadonlyArray<unknown>) => unknown;
		expect(outcome((values) => evaluated(candidate!, values))).toEqual(
			outcome((values) => inNode(...values)),
		);
	});
});

describe.for([
	["call", ""],
	["construction", "new "],
] as const)("a failing %s names its function as Node does:", ([, prefix]) => {
	test.for([
		"n",
		"o.a",
		'o["a"]',
		'o["a b"]',
		"o[n]",
		"o.inner.b",
		"o.record(1, 2)",
		"o.record(record(n), o.record(1)).a",
		"record(n)",
		"record(record)(n)",
		"record(o).a",
		"new o.Pair().values.length",
		"new o.Pair",
		"1",
		"-1",
		"1n",
		'"x"',
		"null",
		"true",
		"n + 1",
		"n + 1 + o.a",
		"n + (1 - o.a)",
		"-n",
		"!n",
		"typeof n",
		"void n",
		"delete o.a",
		"n++",
		"--o.a",
		"n = 2",
		"o.a = 2",
		"o[n] += 2",
		"o[n]++",
		"o.a in o",
	] as const)("%s", (callee) => {
		const source = `function f(o, n, record) { ${prefix}(${callee})(n, o.a) }`;
		expectSameLowering(source);
		const message = (call: (values: ReadonlyArray<unknown>) => unknown) => {
			const object = {
				a: 1,
				inner: { b: 2 },
				record: () => 1,
				Pair: class {
					values = [1];
				},
			};
			try {
				call([object, 3, (value: unknown) => value]);
			} catch (error) {
				return String(error);
			}
			return undefined;
		};
		const [candidate] = loweredByCandidate(source);
		const inNode = runInThisContext(`"use strict"; (${source})`) as (
			...values: ReadonlyArray<unknown>
		) => unknown;
		const expected = message((values) => inNode(...values));
		expect(expected).toMatch(/ is not a (function|constructor)$/);
		expect(message((values) => evaluated(candidate!, values))).toBe(expected);
	});
});

test.for([
	"a.b(1); a.b.c()",
	'a[b](1); a["b"](); a["b c"](); a[0](1, b)',
	"a(1)(2)(3)",
	"a.b(1).c(a.d(b)).e()",
	"a[b](1)[0](a[b](2))[b]()",
	"(a)(1); (a.b)(1); (a[b])(1); (a + b)(1); (a = b)(1)",
	"new a.b(1); new a(b(1)); new (a(b))(1); (new a)(1); new a.b(1).c(2)",
	"a.exec(b); a.b().test(1); (a.c).charCodeAt(b)",
] as const)("each call in `%s` has a name at its position", (body) => {
	const source = `function f(a, b) { ${body} }`;
	const [candidate] = loweredByCandidate(source);
	const [control] = loweredByControl(source);
	const names = Array.from(candidate!.names[PositionName.called], ([offset, text]) => ({
		kind: PositionName.called,
		offset,
		text,
	}));
	expect(names.sort((left, right) => left.offset - right.offset)).toEqual(control!.names);
});

test.for([".property", "[0]", ".method()", " + o"])(
	"a function with a long name like o%s is named by its start",
	(link) => {
		const callee = `(o${link.repeat(100)})`;
		expectSameLowering(`function f(o) { new ${callee}; ${callee}() }`);
	},
);

describe("the comparison", () => {
	test("tells two declarations of one name apart", () => {
		const source = "function f(a) { return a }\nfunction f() { return 2 }";
		expect(compareFrontends(source, SLOPPY)).toMatchObject({
			same: 1,
			different: [`f@${source.indexOf("return a")}`],
		});
	});

	test.for([
		'function f(x) { return "this" }',
		"function f(o, x) { o.super(x); o[x] += x; --o.superClass; return new o.a(x, 1n) }",
		"function f(x) { /* this */ const y = x; y = 1 }",
	])("leaves out only the receiver that the control alone makes in %s", (source) => {
		const [candidate] = loweredByCandidate(source, SLOPPY);
		const [control] = loweredByControl(source, SLOPPY);
		expect(control!.ir).not.toEqual(candidate!.ir);
		expect(compareFrontends(source, SLOPPY)).toMatchObject({
			same: 1,
			withoutReceiver: 1,
			misreadDecimal: 0,
			different: [],
		});
	});

	test("leaves out no receiver in strict code", () => {
		const source = 'function f(x) { "use strict"; return "this" }';
		expect(compareFrontends(source, SLOPPY)).toMatchObject({
			same: 1,
			withoutReceiver: 0,
		});
	});

	test.for(["0128.1", "08e1_2"])(
		"leaves out a sloppy function for %s, which only the control misreads",
		(literal) => {
			const source = `function f() { return ${literal} }`;
			const [candidate] = loweredByCandidate(source, SLOPPY).map(({ ir }) => ir);
			const [control] = loweredByControl(source, SLOPPY).map(({ ir }) => ir);
			const inNode = runInNewContext(literal) as number;
			expect(Array.from(candidate!.constants)).toEqual([inNode]);
			expect(Array.from(control!.constants)).not.toEqual([inNode]);
			expect(compareFrontends(source, SLOPPY)).toEqual({
				same: 0,
				withoutReceiver: 0,
				misreadDecimal: 1,
				names: 0,
				different: [],
			});
		},
	);

	test.for([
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
	] as const)("in a %s", ([, options]) => {
		test.for([
			["function that only uses its own names", "declarations"],
			["function, given the other names that it uses", "functions"],
			["run of statements", "statements"],
			["expression", "expressions"],
		] as const)("every supported %s lowers as before", ([, group]) => {
			const sources = excerpts[group].map(({ source }) => source);
			// Declarations keep their names, which can be the same in two files.
			const programs = group === "declarations" ? sources : [sources.join("\n")];
			const comparisons = programs.map((source) => compareFrontends(source, options));
			const total = (count: "same" | "withoutReceiver" | "misreadDecimal" | "names") =>
				comparisons.reduce((sum, comparison) => sum + comparison[count], 0);
			expect(comparisons.flatMap(({ different }) => different)).toEqual([]);
			expect(sources).not.toEqual([]);
			expect(total("same")).toBe(sources.length);
			expect(total("misreadDecimal")).toBe(0);
			expect(total("names")).toBeGreaterThan(0);
			expect(total("withoutReceiver")).toBe(
				options === SLOPPY
					? sources.filter((source) => /this|super/.test(source)).length
					: 0,
			);
		});
	});

	test("every other function declaration is unsupported rather than wrong", () => {
		const wrong = excerpts.others.flatMap(({ at, source }) => {
			const result = parseProgram(source, MODULE);
			if (!(result instanceof Rejection)) return [`accepted ${at}`];
			return result.kind === "unsupported" ? [] : [`${result.message} ${at}`];
		});
		expect(wrong).toEqual([]);
	});
});
