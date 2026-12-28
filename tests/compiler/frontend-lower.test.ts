import { createContext, runInContext, runInNewContext, runInThisContext } from "node:vm";
import { beforeAll, describe, expect, test, vi } from "vitest";
import { PositionName } from "../../src/compiler/abi.ts";
import { BodyReader } from "../../src/compiler/frontend/hir.ts";
import { lowerFunction } from "../../src/compiler/frontend/lower.ts";
import { parseProgram } from "../../src/compiler/frontend/parser.ts";
import { printHir } from "../../src/compiler/frontend/print-hir.ts";
import { Rejection } from "../../src/compiler/frontend/rejection.ts";
import { familySymbol } from "../../src/compiler/graph.ts";
import { Op } from "../../src/compiler/ir.ts";
import { GLOBAL_MODULE_TARGET } from "../../src/compiler/module-names.ts";
import { runtime } from "../../src/compiler/runtime-operations.ts";
import {
	compareFrontends,
	differentNames,
	evaluated,
	excerptsOf,
	loweredByCandidate,
	loweredByControl,
	matchOf,
	MODULE,
	parsed,
	SLOPPY,
} from "./frontend-testing.ts";
import type { Comparison, Excerpts, Lowered, Surroundings } from "./frontend-testing.ts";

/**
 * Expects both frontends to declare the same functions in `source`, and the same ones in those,
 * with the same header, operations, tables and positions, and the same names for what their
 * operations use.
 */
function expectSameLowering(
	source: string,
	options = MODULE,
	around: Surroundings = {},
): void {
	const families = (of: ReadonlyArray<Lowered>) =>
		of.map(({ families }) =>
			[...families].map(([name, { ir, owner }]) => [name, owner, ir]),
		);
	expect(families(loweredByCandidate(source, options, around))).toStrictEqual(
		families(loweredByControl(source, options, around)),
	);
	expect(compareFrontends(source, options, around).different).toEqual([]);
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
	[
		"branches",
		"function f(a, b) { if (a) b(1); if (a) return 1; else b(2); if (a) if (b) a(); else b(); else if (b) return 2; else { } return 3 }",
	],
	[
		"branches that all return",
		"function f(a) { if (a) return 1; else if (a.b) return 2; else return 3 }",
	],
	[
		"loops",
		"function f(a, b) { while (a) a = b(a); do b(); while (a--); for (var c = 0; c < a; c++) b(c); for (; a; ); for (;;) if (b()) break }",
	],
	[
		"loops that never end or never repeat",
		"function f(a) { while (a) return a; do { a(); return a } while (a); for (;;) a() }",
	],
	[
		"loops with declarations in their head",
		"function f(a, b) { for (let c = a, d; c; c = d) { let d = c; b(d) } for (const c = a, d = c; c; ) b(c); { for (let a = 1; ; ) return a } }",
	],
	[
		"jumps",
		"function f(a, b) { x: for (;;) { y: while (a) { if (b) continue x; if (a) break x; if (a.b) continue y; if (b.a) continue; break } } }",
	],
	[
		"labels of what is no loop",
		"function f(a, b) { x: { if (a) break x; y: z: if (b) break y; else break z; b() } x: b(); y: ; return a }",
	],
	["only labels", "function f() { a: b: ; c: { } }"],
	["code after a jump", "function f(a) { while (a) { break; a(); let b = a; b() } }"],
	["throws", 'function f(a) { if (a) throw a; throw "b"; a() }'],
	["a branch as its entry", "function f(a) { if (a) return 1 }"],
	["a loop with a declaration as its entry", "function f() { for (let a = 1; a; ); }"],
	[
		"logical operators",
		"function f(a, b, c) { return a && b || c && (a ?? b) || (a || b) && !(b && c) }",
	],
	[
		"tests of logical operators and their opposites",
		"function f(a, b, c) { if (!!a) b(); if (!!!a) b(); if (!(a && !b) || !!(b || !(c && a))) b(); while (!(a || b && !c)) c(); do a(); while (a && (b || c)); for (; !a && !(b || !c); ); return (a || b) && c ? !(a && b) ? 1 : 2 : 3 }",
	],
	[
		"tests that need the value of a logical operator",
		"function f(a, b, c) { if ((a && b) ?? c) b(); if ((a || b) === c) b(); if (a &&= b || c) b(); if (-(a && b)) b(); if ((a, b && c)) b(); if (a ? b && c : !c) b() }",
	],
	[
		"operands of logical operators that are tests of their own",
		"function f(a, b, c) { return (a && (b || c ? a && b : b || c)) || b((a || b) && c, !(a && c)) }",
	],
	[
		"conditionals",
		"function f(a, b) { return a ? b : a ? b(1) ? 2 : 3 : a = b ? 4 : 5 }",
	],
	["commas", "function f(a, b) { a(), b(); return a(1), (b, a.b), b(a, (a, b)) }"],
	[
		"logical assignments",
		"function f(a, b) { a &&= b; a ||= b ??= a; a.b &&= b.c ||= 1; a[b] ??= b[a] &&= 2; (a) ??= 1; (a.b.c) ||= b, a[b()][b(1)] &&= a }",
	],
	[
		"optional chains",
		"function f(a, b) { a?.b; a?.[b].c?.d; a?.(b)?.(a)(b); a.b?.(1).c(2); a?.b(1)?.c?.[2]?.(); (a?.b).c; (a?.(1))(2); (a) /* a */ ?. b; new (a?.b)(1); (a + b)?.c; (a * (b))?.c; (-a)?.[b]; (a, b)?.c; (a, (b))?.c; ((a), (b.c))?.[a]; (a ? b : a)?.c; (new a)?.b; (a++)?.b }",
	],
	[
		"deleted optional chains",
		"function f(a, b) { return delete a?.b, delete (a?.[b]), delete a?.b?.c.d, delete a?.() }",
	],
	[
		"fast calls in optional chains",
		"function f(a, b) { a?.exec(b); a.test?.(b); a?.b.charCodeAt(1) }",
	],
] as const)("a function with %s lowers as before", ([, source]) => {
	expectSameLowering(source);
	expectSameLowering(source, SLOPPY);
});

test.for([
	"x",
	"(x)",
	"1",
	"'a'",
	"x.y",
	"(x).y[1]",
	"x + y + 1",
	"(x + y) * 2",
	"x(y)",
	"x.y(1)",
	"(x)(y)",
	"new x(y)",
	"new x",
	"x && y",
	"x ?? (y || 1)",
	"x ? y : 1",
	"(x, y)",
	"x?.y",
	"(x?.y).z",
	"typeof x",
	"!x",
	"x = 1",
	"(x) = y",
	"x.y = 1",
	"x += y",
	"x &&= y",
	"x &&= y && 1",
	"x.y ||= 1",
	"x + (y + 1)",
	"x && y && 1",
	"x && (y && 1)",
	"x && y || 1",
	"x || y && 1",
	"x++",
	"--x.y",
	"() => x",
	"(() => x)()",
	"function () { return x }",
	"{}",
	"{ x }",
	"{ return x }",
])("an arrow function `(x, y) => %s` lowers as before", (body) => {
	for (const options of [MODULE, SLOPPY]) {
		expectSameLowering(`function f() { return (x, y) => ${body} }`, options);
		expectSameLowering(`function f(x, y) { x(/* a */ () => ${body}, 1) }`, options);
	}
});

test.for([
	[
		"two bindings that a function changes",
		"function f(a, b) { let c = a, d = b; return () => a++ + b++ + c++ + d++ }",
	],
	[
		"bindings of one name",
		"function f(x) { let y = 1; { let y = 2; x(() => y) } { let y = 3; x(() => y, y++) } return () => y }",
	],
	[
		"a binding with the name of a function expression",
		"function f() { return (function g(g) { return () => g })(function g() { var g; return () => g }) }",
	],
	[
		"constants that a function uses first",
		"function f() { const g = () => { k = 1; return k }; k = 2; const k = 3; k = 4; return g }",
	],
	[
		"a constant in the head of a loop",
		"function f() { for (const g = () => k, k = 1; g(); ) if (k) g() }",
	],
	[
		"a function that turns out to be a `var` too",
		"function f() { function g() { return h } var a = 1; var g; var h; return () => a++ + h++ + g++ }",
	],
	[
		"a parameter that they assign and a label with a name from around them",
		"function f(a) { { y; a = (y) => { y = 1 }; z; a = () => { z: ; } } let y, z }",
	],
	[
		"functions with the same names",
		"function f(a) { a.b = () => 1; a.b = () => 2; a(function b() {}, function b() {}); { const b = () => 3; { const b = () => 4 } } }",
	],
	[
		"a store to a global of what is from around them",
		"function f(p) { let q = p; return () => { missing = p; missing = q; missing = p() } }",
	],
	[
		"last calls of themselves in a comma",
		"function f(n) { const g = (i) => (g(1), i ? (n, g(2)) : (g(3), i)); return g }",
	],
	[
		"last calls of a parameter with their name in a comma",
		"function f(n) { const g = (i) => { { const g = i; if (i) return i ? (n, g(1)) : i } return g(1) }; return g }",
	],
	[
		"last calls of themselves in an assignment",
		"function f(n) { const g = (i) => i ? i &&= g(i - 1) : i || g(i); return g }",
	],
	[
		"last calls of a parameter with their name",
		"function f(n) { const g = (i) => { { const g = i; if (i) return (i, i ? g(1) : 2) } return g(1) }; return g }",
	],
	[
		"a property called `arguments`",
		"function f(n) { const g = function (i) { i.arguments; return g(i) }; const h = (i) => { i.arguments; return h(i) }; return g(h) }",
	],
	[
		"a string `arguments`",
		"function f(n) { const g = function (i) { n('arguments'); return g(i) }; return g }",
	],
	[
		"an arrow function that has a property called `arguments`",
		"function f(n) { const g = function (i) { (() => i.arguments)(); return g(i) }; const h = function (i) { (function () { i.arguments })(); return h(i) }; return g(h) }",
	],
] as const)("functions with %s lower as before", ([, source]) => {
	expectSameLowering(source);
	expectSameLowering(source, SLOPPY);
});

test.for([
	["delete a name from around them", "function f(x) { return () => delete x }"],
	["change a parameter that repeats", "function f(a, b, a) { return () => a++ + b }"],
	[
		"use a parameter called `arguments`",
		"function f(arguments) { return () => arguments }",
	],
] as const)("sloppy functions that %s lower as before", ([, source]) => {
	expectSameLowering(source, SLOPPY);
});

test.for([
	"if (n) { return g(); function g() { return n } } return 1",
	"{ g(); function g() { h() } function h() { return x } let x = n } return typeof g",
	"while (n--) { const x = n; use(g); function g() { return x + n } }",
	"function g() { return 1 } { function g() { return 2 } use(g) } return g",
	"{ use(g); { use(g); function g() {} } function g() { return g } }",
])("strict functions in the blocks of `%s` lower as before", (body) => {
	expectSameLowering(`function f(n, use) { ${body} }`);
	expectSameLowering(`function f(n, use) { "use strict"; ${body} }`, SLOPPY);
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
		[
			"a closure over a parameter",
			"const g = () => n + 1; record(g()); n = 7; return g()",
		],
		[
			"a closure that uses the function around it",
			"const g = () => () => g === n; return record(g()(), typeof g())",
		],
		[
			"two functions that share a binding which one of them changes",
			"function a() { return ++n } function b() { return n } return record(b(), a(), b(), n)",
		],
		[
			"functions that call each other",
			"function even(i) { return i === 0 || odd(i - 1) } function odd(i) { return i !== 0 && even(i - 1) } return record(even(n), odd(n))",
		],
		["a closure over a literal", "const k = 1, s = 'k'; return (() => s + k)()"],
		[
			"a function that uses a `var` from further on",
			"const g = () => v; record(g()); var v = n; return g()",
		],
		[
			"a function that is called before its declaration",
			"record(g()); function g() { return h() } function h() { return n }",
		],
		[
			"a function that uses a binding before that has a value",
			"function g() { return x } record(1); g(); let x = 1",
		],
		[
			"a function that uses a binding that has another value by then",
			"function g() { return x } let x = 1; record(g()); x = 2; return g()",
		],
		[
			"a function declaration that repeats",
			"function g() { return 1 } record(g()); function g() { return 2 } return g()",
		],
		[
			"a function and a `var` of one name",
			"record(typeof g); var g = 1; record(typeof g); function g() {}",
		],
		[
			"a function with the name of a parameter",
			"record(typeof n); n = 1; function n() {} return n",
		],
		[
			"functions with their own name inside",
			"function g(g) { return g } function h() { const h = 1; return h } return record(g(1), h())",
		],
		[
			"a binding of its own for each round of a loop",
			"let a, b; for (let i = 0; i < 2; i++) if (i) a = () => i; else b = () => i; return record(a(), b())",
		],
		[
			"a closure that changes the binding of a round",
			"for (let i = 0; i < 4; i++) { const next = () => i++; next(); record(i) }",
		],
		[
			"a closure from the head of a loop",
			"let g; for (let i = 0, h = () => i; i < 2; i++) g = h; return g()",
		],
		[
			"a closure over a binding of a block in a loop",
			"let g; while (n--) { let x = n; if (n === 1) g = () => x++ } return record(g(), g())",
		],
		[
			"a function expression that calls itself",
			"return function g(i) { return i ? i + g(i - 1) : 0 }(n)",
		],
		[
			"a function expression that assigns its own name",
			"return typeof function g() { g = record(1); return g }()",
		],
		[
			"the names and lengths of functions",
			"let a = () => {}, b = function () {}, c = function d(x, y) {}, e; e = (x) => {}; (n) = () => {}; o.a = () => {}; return record(a.name, b.name, c.name, c.length, e.name, e.length, n.name, o.a.name, (() => {}).name, (o.a = 1))",
		],
		[
			"a construction of a function and of an arrow function",
			"let F = function () {}, a = () => {}; record(typeof new F, new F() instanceof F); new a",
		],
		[
			"a function that ends with a call of itself",
			"const g = (i, sum) => i === 0 ? sum : g(i - 1, sum + i); return g(n, 0)",
		],
		[
			"calls of itself in each place where a function can end",
			"const g = function h(i) { if (i > 2) return (record(i), g(i - 1)); if (i > 1) return i && h(i - 1); return i ?? 0 ? g() : i }; return g(n)",
		],
		[
			"a last call of itself without all arguments or with more",
			"const g = (i, x) => i ? g(i - 1, i > 1 ? x : void 0, record(i)) : x; const h = (i, x) => i ? h(i - 1) : x; return record(g(2, 5), g(0, 5), h(1, 5))",
		],
		[
			"a binding of its own for each round of calls of itself",
			"let first; const g = (i) => { const h = () => i; if (i === 3) first = h; return i ? g(i - 1) : first() }; return g(n)",
		],
		[
			"a last call of another function with the name of its own",
			"const g = (i) => { const g = (i) => record(i); return g(i) }; return g(n)",
		],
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
		[
			"branches",
			"if (n) record(1); if (!n) record(2); else record(3); if (o.none) record(4); else if (n > 5) record(5); else record(6)",
		],
		["a `while` loop", "while (n) { record(n); n-- } return n"],
		["a `do` loop", "do { record(n) } while (n-- > 1); return n"],
		["a `for` loop", "for (let i = 0, j = n; i < j; i++, j--) record(i, j)"],
		["a `for` loop with a `var`", "for (var i = 0; i < 2; i++); return i"],
		["a loop without a head", "for (;;) { record(n); if (n-- < 2) break } return n"],
		[
			"jumps between loops",
			"let i = 0; a: while (i++ < n) { b: for (let j = 0; ; j++) { if (j === i) continue a; if (j > 1) break a; record(i, j); if (i === 2) break b } record('b') }",
		],
		[
			"a `continue` that still updates",
			"for (let i = 0; i < n; i++) { if (i === 1) continue; record(i) }",
		],
		[
			"a `continue` that still tests",
			"do { if (n === 2) continue; record(n) } while (--n)",
		],
		["a jump out of a block", "a: { record(1); if (n) break a; record(2) } record(3)"],
		["a throw", "if (n > 2) throw record(n); record(1)"],
		[
			"the value of logical operators",
			"record(n && 0, n || 1, null ?? n, 0 && record(1), 1 || record(2), 0 ?? record(3), !(n && 0))",
		],
		[
			"operands of tests in their order",
			"if (!(record(1) && !record(0)) || record(2) && (record(0) || record(3))) record(4)",
		],
		["conditionals", "return record(n ? 1 : record(2), n > 3 ? 4 : n > 2 ? 5 : 6)"],
		["commas", "return record((n = 1, n + 1), n), n"],
		[
			"logical assignments that assign",
			"record(n &&= 0, n ||= 4, o.none ??= 5, o[o.key] &&= 6, o.none, o.a, n)",
		],
		[
			"logical assignments that don't assign",
			"o.fixed.a ??= record(1); o.fixed.a ||= record(2); n ??= record(3); const a = 0; a &&= record(4); return a",
		],
		["a logical assignment to a constant", "const a = 1; a &&= record(2)"],
		[
			"the key of a logical assignment only once",
			"o.list[record(0)] ??= record(1); o.list[record(3)] ??= record(2)",
		],
		[
			"optional chains that end",
			"record(o.none?.a, o.none?.[record(1)].b.c(record(2)), o.none?.(record(3)), o.a.none?.().a)",
		],
		[
			"optional chains that go on",
			"record(o?.a, o?.inner?.b, o?.[o.key], o.record?.(1), o?.record(2), record?.(3))",
		],
		["what follows an optional chain in parentheses", "(o.none?.a).b"],
		["deleting an optional chain", "record(delete o?.a, delete o.none?.[record(1)], o)"],
		[
			"a declaration in one arm and a use after it",
			"if (n) { let a = 1; record(a) } return a; let a",
		],
		[
			"a declaration that only one arm reaches",
			"if (n) record(1); else record(a); let a = 2; return a",
		],
		[
			"a use in a loop body before its declaration",
			"while (n) { record(1); if (n < 3) a; let a = n--; record(a) }",
		],
		[
			"a use before a declaration in the next round",
			"for (let i = 0; i < 2; i++) { if (i) record(a); let a = i; record(a) }",
		],
		[
			"a `continue` past a declaration",
			"while (n--) { if (n === 1) continue; let a = n; record(a) } return n",
		],
		[
			"a `break` past a declaration",
			"a: { if (n) break a; let b = 1; record(b) } let b = 2; return b",
		],
		["a head that uses its own name", "for (let a = a; ; ) return a"],
		[
			"a `continue` to the label of a `do` loop",
			"a: do { if (n-- > 1) continue a; record(n) } while (n)",
		],
		[
			"a `break` with a name on the next line",
			"a: while (n--) while (n) { record(n); break\na }",
		],
		["what follows a `do` loop on the same line", "do n--; while (n) record(n)"],
		[
			"a body that shadows the name of its head",
			"for (let a = 0; a < 2; a++) { let a = 5; record(a) }",
		],
		[
			"a head that shadows a name around it",
			"let a = 7; for (let a = 0; a < 1; a++) record(a); return a",
		],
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
		"n && 1",
		"n || o.a",
		"o.a ?? n",
		"n && o.a && 1",
		"n && (o.a && 1)",
		"n || o.a && 1",
		"!(n && o.a)",
		"n ? 1 : 2",
		"n, o.a",
		"n, o.a, 1, o[n]",
		"n &&= 1",
		"o.a &&= 1",
		"o[n] ??= 1",
		"delete o?.a",
		"(n && o).b",
		"(n && o)[n || 1]",
		"(o?.inner).b",
		"record(n && o, n ? 1 : 2, o?.a).b",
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
	"o?.a()",
	"o?.inner.b()",
	"o.inner?.b()",
	'o?.["a"]()',
	"o?.[n]()",
	"o?.a?.()",
	"o.record?.(1).a()",
	"n?.()",
	"o?.inner?.b(o?.a, n && 1)",
])("a failing call in the optional chain %s names its function as Node does", (chain) => {
	const source = `function f(o, n) { ${chain} }`;
	expectSameLowering(source);
	const [candidate] = loweredByCandidate(source);
	const inNode = runInThisContext(`"use strict"; (${source})`) as (
		...values: ReadonlyArray<unknown>
	) => unknown;
	const values = () => [{ a: 1, inner: { b: 2 }, record: () => ({ a: 1 }) }, 3];
	const message = (call: () => unknown) => {
		try {
			call();
		} catch (error) {
			return String(error);
		}
		return undefined;
	};
	const expected = message(() => inNode(...values()));
	expect(expected).toMatch(/ is not a function$/);
	expect(message(() => evaluated(candidate!, values()))).toBe(expected);
});

describe("a name from outside the function lowers as before in every use:", () => {
	const USES = [
		"return n",
		"n = p",
		"return n = p(1)",
		"(n) = 1",
		"n += p",
		"((n)) *= p",
		"n ??= p",
		"(n) &&= p(n)",
		"return n++",
		"--n",
		"return typeof n",
		"return typeof (n)",
		"return n(p, 1)",
		"return (n)(p(2))",
		"return n?.(p)",
		"return n()()",
		"return new n(p)",
		"(n = p)()",
		"(typeof n)(); new (n++)",
		"return n.max(p, 1)",
		"return n?.isInteger(p)",
		"return n.exec(p) + n[p](1)",
		"n.a = p",
		"n[p]++",
		"while (n) p = n ? n || p : 1",
		"{ n; let n = 1; n } n",
		"return delete n.a",
	];
	const SLOPPY_USES = [...USES, "return delete n", "return delete (n)", "(delete n)()"];

	/** The uses that don't lower as before, by themselves, after `before`. */
	function differentUses(name: string, around: Surroundings, isScript: boolean) {
		const uses = isScript ? SLOPPY_USES : USES;
		return uses.filter((use) => {
			const source = `function f(p) { ${use.replaceAll(/\bn\b/g, name)} }`;
			const options = isScript ? SLOPPY : MODULE;
			return compareFrontends(source, options, around).different.length > 0;
		});
	}

	test.for([
		["a function", "function n(a) { return a }"],
		["a function that something assigns", "function n() {} n = sample();"],
		["a constant", "const n = 1;"],
		["a constant that has its value late", "f(1); const n = 1;"],
		["a computed constant", "const n = sample();"],
		["a constant function", "const n = () => 1;"],
		["a constant function that has its value late", "f(1); const n = () => 1;"],
		["a `let`", "let n = 1;"],
		["a `let` without a value", "f(1); let n;"],
		["a `var`", "var n = sample();"],
		["a class", "class n {}"],
		["a name that something exports", "let n = 1; export { n as other };"],
		["an import", 'import { value as n } from "./data.js";'],
		["a default import", 'import n from "./data.js";'],
		["a namespace", 'import * as n from "./data.js";'],
		["a deferred namespace", 'import defer * as n from "./data.js";'],
		["an import of a host", 'import { readFile as n } from "node:fs";'],
	] as const)("%s", ([, before]) => {
		expect(differentUses("n", { before }, false)).toEqual([]);
		expect(differentUses("n", { before, control: { loaded: true } }, false)).toEqual([]);
		if (!/import|export/.test(before))
			expect(differentUses("n", { before }, true)).toEqual([]);
	});

	test.for([
		"missing",
		"undefined",
		"NaN",
		"Infinity",
		"Number",
		"Boolean",
		"String",
		"Math",
		"Object",
		"f",
	])("%s without a declaration", (name) => {
		for (const mutablePrimordials of [false, true]) {
			const around = { control: { mutablePrimordials } };
			expect(differentUses(name, around, false)).toEqual([]);
			expect(differentUses(name, around, true)).toEqual([]);
		}
	});
});

describe("a strict assignment to a global that nothing declares", () => {
	const BEFORE =
		'import { imported } from "./data.js"; const one = 1, computed = sample(); function g() {}';
	/** Whether it does for a value that could create the global, going by what the names in it are. */
	const asksFirst = (value: string) => {
		const source = `function f(p, q) { n = ${value} }`;
		expectSameLowering(source, MODULE, { before: BEFORE });
		const [{ ir }] = loweredByCandidate(source, MODULE, { before: BEFORE }) as [Lowered];
		return ir.op.some((op, at) => op === Op.Runtime && ir.a[at] === runtime("hasGlobal"));
	};

	test.for([
		"p()",
		"p.a",
		"p[q]",
		"new p",
		"imported",
		"m",
		"typeof m",
		"p + 1",
		"-p",
		"p in q",
		"p instanceof q",
		'"p" === p.a',
		"(p, m)",
		"p ? m : 1",
		"p ? 1 : (m, 2)",
		"p && q()",
		"p?.a",
		"p++",
		"p = 1",
		"m = 1",
		"p &&= 1",
		"delete p.a",
		"delete 1",
		"m && n",
		"p ? n : 1",
		"typeof n",
		"typeof undefined",
		"n &&= 1",
		"n?.a",
	])("asks before the value %s whether the global is there", (value) => {
		expect(asksFirst(value)).toBe(true);
	});

	test.for([
		"1",
		"p",
		"one",
		"computed",
		"g",
		"undefined",
		"NaN",
		"typeof p",
		"void p",
		"!p",
		"p === q",
		'"a" + 1',
		"-1 * !p",
		"(p, q)",
		"p ? q : 1",
		"p && q || 1",
		"n",
		"n.a",
		"n()",
		"n(m)",
		"n + m",
		"n && m",
		"n ? m : p()",
		"n[m]",
	])("leaves that to the store for the value %s", (value) => {
		expect(asksFirst(value)).toBe(false);
	});

	test("throws even if its value creates the global", () => {
		// V8 only looks at the time of the store, and has the assignment succeed.
		const source = "function f(create) { n = create(); return n }";
		const run = (options: typeof MODULE) => {
			const context = createContext({});
			const outside = (script: string): unknown => runInContext(script, context);
			const create = outside("() => { globalThis.n = 1; return 2 }");
			return evaluated(loweredByCandidate(source, options)[0]!, [create], outside);
		};
		expect(() => run(MODULE)).toThrow(new ReferenceError("n is not defined"));
		expect(run(SLOPPY)).toBe(2);
	});
});

describe.for([
	["module", MODULE],
	["sloppy script", SLOPPY],
] as const)(
	"in a %s, a function does what Node does with outer names in",
	([, options]) => {
		const BEFORE = `let m = 1, value = 0; var v = 2; const k = 3, late = record(4), o = { a: 1 };
		function h(a, b) { return a + b } class C { constructor(a) { this.a = a } }`;

		/** What `f` does after `BEFORE` in a world of its own, or the error that it throws. */
		function outcome(run: (outside: (script: string) => unknown) => unknown) {
			const calls: Array<unknown> = [];
			const record = (...values: ReadonlyArray<unknown>) => {
				calls.push(values);
				return values[0];
			};
			const context = createContext({ record, g: 5 });
			const outside = (script: string): unknown => runInContext(script, context);
			outside(BEFORE);
			outside("let other = 1");
			let end: unknown;
			try {
				end = { result: run(outside) };
			} catch (error) {
				end = String(error);
			}
			const state = ["m", "v", "o.a", "typeof g", "typeof missing"].map(outside);
			return { end, calls, state };
		}

		test.for([
			["reads", "record(m, v, k, late, o.a, g, undefined, NaN, Infinity)"],
			[
				"`typeof`",
				"record(typeof m, typeof late, typeof h, typeof C, typeof g, typeof missing)",
			],
			["a read of what nothing declares", "record(1); missing; record(2)"],
			["assignments", "m = v = 6; g = m + 1; o.a = g; return record(m, v, g)"],
			[
				"an assignment to a name that functions like for a parameter",
				"value = 1; return value",
			],
			[
				"a `let` of another script",
				"record(other, typeof other); other = record(2); return other",
			],
			[
				"closures",
				"const g = () => m++ + v; let c = () => h(g(), k); record(g(), c()); missing = () => g",
			],
			["an assignment to a constant", "k = record(1)"],
			["an assignment to a computed constant", "late = record(1)"],
			["an assignment to what nothing declares", "missing = record(1); return missing"],
			["an assignment to `undefined`", "undefined = record(1); return undefined"],
			[
				"compound assignments",
				"m += 2; (v) *= m; g ||= record(1); g &&= 7; m ??= record(2); return record(m, v, g)",
			],
			["a compound assignment to a constant", "k += record(1)"],
			["a compound assignment to what nothing declares", "missing += record(1)"],
			["updates", "return record(m++, ++m, v--, --v, g++, m, v, g)"],
			["an update of what nothing declares", "missing++"],
			["calls", "return record(h(1, 2), h(m, h(v, k)), (h)(3, 4), h?.(5, 6))"],
			["a call of what isn't a function", "m(record(1))"],
			["a call of what nothing declares", "missing(record(1))"],
			["constructions", "return record(new C(m).a, new C().a)"],
			["a construction of what isn't a constructor", "new k(record(1))"],
			[
				"built-in functions",
				'return record(Math.max(1, m), Math?.min(3, v), Math.max?.(1, 2), Number("3"), Number(2n), Number(), Boolean(""), Boolean(), String(1n), String(), Number.isInteger(m))',
			],
			[
				"calls of built-in functions in their order",
				"return Math.max(record(2), String(record(1)))",
			],
			[
				"built-in functions in the arguments of others",
				"return record(Math.max(Math.min(4, Math.max(5, m, 1), 6), Math.sqrt(Math.max(9, 1)), 2), Number(Math.abs(Number(String(-7)))))",
			],
			["a missing method of a built-in object", "Math.missing(record(1))"],
			[
				"loops and branches",
				"while (m < 4) if (m++ === v) record(m); else g = m; return g ? m : v",
			],
			[
				"a block that declares the name as well",
				"m = 2; { let m = 3; m++; record(m) } return m",
			],
		] as const)("%s", ([, body]) => {
			const source = `function f() { ${body} }`;
			const around = { before: BEFORE };
			expectSameLowering(source, options, around);
			const [candidate] = loweredByCandidate(source, options, around);
			const strict = options === MODULE ? '"use strict"; ' : "";
			expect(outcome((outside) => evaluated(candidate!, [], outside))).toEqual(
				outcome((outside) => (outside(`${strict}(${source})`) as () => unknown)()),
			);
		});
	},
);

test("a body only lowers with an answer for each name from outside it", () => {
	const { functions, names } = parsed("function f() { return a + b }");
	const answers = [GLOBAL_MODULE_TARGET];
	expect(() =>
		lowerFunction(functions[0]!, names, {
			family: "f",
			origin: 0,
			exported: false,
			fixedBuiltins: true,
			script: false,
			answers,
			createdRequires: new Map(),
			reject: () => {},
		}),
	).toThrow("1 answers for 2 names");
});

test.for([
	["a declaration", "const { crate: { [pick()]: lid } } = from;"],
	["an assignment", "let lid; ({ crate: { [pick()]: lid } } = from);"],
	["an array pattern", "const [{ [pick()]: lid }] = [from.crate];"],
	["a loop", "for (const [{ [pick()]: lid }] of [[from.crate]]);"],
	["a catch", "try { throw from.crate } catch ({ [pick()]: lid }) {}"],
] as const)(
	"%s with a pattern in it checks what that takes apart ahead of its computed key",
	([, statement]) => {
		let picked = 0;
		const pick = () => ++picked;
		const [candidate] = loweredByCandidate(`function f(pick, from) { ${statement} }`);
		expect(() => evaluated(candidate!, [pick, { crate: null }])).toThrow(
			/^Cannot destructure /,
		);
		expect(picked).toBe(0);
	},
);

test("a default that a `with` has as `undefined` is read before the next element", () => {
	const source = `function f(shelf, crates) {
		with (shelf) { const [lid = undefined, crate] = crates; return lid }
	}`;
	const notes: Array<string> = [];
	const shelf = {
		get undefined() {
			notes.push("default");
			return 7;
		},
	};
	const crates = {
		[Symbol.iterator]: () => crates,
		next() {
			notes.push("next");
			return { done: false };
		},
		return() {
			notes.push("close");
			return {};
		},
	};
	const [candidate] = loweredByCandidate(source, SLOPPY);
	expect(evaluated(candidate!, [shelf, crates])).toBe(7);
	expect(notes).toEqual(["next", "default", "next", "close"]);
});

test.for([
	[
		"arrows",
		'const shelf = { crate: () => ({ lid: () => 1 }), "crate/lid": () => 2 }; return [shelf.crate().lid(), shelf["crate/lid"]()]',
	],
	[
		"methods",
		'const shelf = { crate() { return { lid() { return 1 } } }, "crate>/<lid"() { return 2 } }; return [shelf.crate().lid(), shelf["crate>/<lid"]()]',
	],
	[
		"a numbered function and one with a number in its key",
		'const shelf = { crate: () => 1, "crate#2": () => 2 }; const other = { crate: () => 3 }; return [shelf.crate(), shelf["crate#2"](), other.crate()]',
	],
] as const)(
	"%s keep their own code when a key reads like the place of another",
	([, body]) => {
		const [candidate] = loweredByCandidate(`function f() { ${body} }`);
		const expected = runInNewContext(`(() => { ${body} })()`) as Array<number>;
		expect(evaluated(candidate!, [])).toEqual([...expected]);
	},
);

describe("a class in the field of another one, each with a `super()` in both arms of an `if`", () => {
	const nested = (depth: number, innermost: string) =>
		`function f(Shelf) { return ${"class extends Shelf { crate = ".repeat(depth)}${innermost}${"; constructor(isFull) { if (isFull) super(); else super(1) } }".repeat(depth)} }`;
	/** The field of the innermost object. */
	const opened = (source: string, depth: number) => {
		const [candidate] = loweredByCandidate(source);
		let crate = evaluated(candidate!, [class {}]);
		for (let at = 0; at < depth; at++)
			crate = new (crate as new (isFull: boolean) => { crate: unknown })(at % 2 === 0)
				.crate;
		return crate;
	};

	test("adds as many functions at each depth", () => {
		const [four, six, eight] = [4, 6, 8].map(
			(depth) => loweredByCandidate(nested(depth, "() => 1"))[0]!.families.size,
		);
		expect(eight! - six!).toBe(six! - four!);
	});

	test.for([1, 2, 3, 8])(
		"gives the object of the innermost of %i its fields",
		(depth) => {
			const lid = opened(nested(depth, "() => [new.target, this.crate.name]"), depth);
			expect((lid as () => unknown)()).toEqual([undefined, "crate"]);
		},
	);
});

describe("four times as much code takes about four times as many reads, for", () => {
	const listed = (count: number, part: (at: number) => string, separator = "") =>
		Array.from({ length: count }, (_, at) => part(at)).join(separator);
	const parameters = (count: number) => listed(count, (at) => `p${at}`, ", ");

	/** How often the lowerer goes to an operation or looks at a local. */
	function readsIn(source: string, options: typeof MODULE): number {
		const spies = (
			["next", "seek", "localName", "localScope", "bindingName"] as const
		).map((name) => vi.spyOn(BodyReader.prototype, name));
		loweredByCandidate(source, options);
		const reads = spies.reduce((sum, { mock }) => sum + mock.calls.length, 0);
		for (const spy of spies) spy.mockRestore();
		return reads;
	}

	test.for([
		[
			"calls in the arguments of calls",
			MODULE,
			(count: number) =>
				`function f(x) { return ${"x(".repeat(count)}0${")".repeat(count)} }`,
		],
		[
			"calls of a global function in its own arguments",
			MODULE,
			(count: number) =>
				`function f(x) { return ${"Math.abs(".repeat(count)}x${")".repeat(count)} }`,
		],
		[
			"calls of a function in its own arguments",
			MODULE,
			(count: number) =>
				`function f() { const g = (x) => ${"g(".repeat(count)}x${")".repeat(count)}; return g }`,
		],
		[
			"spread calls of what the last one returned",
			MODULE,
			(count: number) => `function f(x, xs) { return x${".at(...xs)".repeat(count)} }`,
		],
		[
			"parameters in sloppy code",
			SLOPPY,
			(count: number) => `function f(${parameters(count)}) { return 0 }`,
		],
		[
			"parameters that `arguments` has too",
			SLOPPY,
			(count: number) => `function f(${parameters(count)}) { p0 = 1; return arguments }`,
		],
		[
			"variables next to parameters with a default",
			MODULE,
			(count: number) =>
				`function f(${parameters(count)} = 0) { ${listed(count, (at) => `var v${at};`)} }`,
		],
		[
			"loops next to a function that takes a variable",
			MODULE,
			(count: number) =>
				`function f() { let x; const use = () => x; ${"for (let i = 0; i < 1; i++) use();".repeat(count)} }`,
		],
		[
			"static blocks with a variable",
			MODULE,
			(count: number) =>
				`function f() { class Crate { ${"static { var lid = 1; }".repeat(count)} } }`,
		],
		[
			"fields with a class next to the parameters of the constructor",
			MODULE,
			(count: number) =>
				`function f() { class Crate extends Object { constructor(${parameters(count)}) { super() } ${listed(count, (at) => `x${at} = class C${at} {};`)} } }`,
		],
	] as const)("%s", ([, options, source]) => {
		expect(readsIn(source(400), options) / readsIn(source(100), options)).toBeLessThan(5);
	});
});

test("keys that only differ in half of a surrogate pair give their functions other symbols", () => {
	const source = String.raw`function f() { return { "\uD800": () => 1, "\uD801": () => 2 } }`;
	const [candidate] = loweredByCandidate(source);
	const symbols = Array.from(candidate!.families.keys(), (family) =>
		familySymbol("crate.js", "dependency", family),
	);
	expect(symbols).toHaveLength(3);
	expect(new Set(symbols).size).toBe(3);
});

describe("functions nested deeper than their names say", () => {
	const nested = (depth: number) =>
		`function f() { return ${Array.from({ length: depth }, (_, at) => `() => [${at}, `).join("")}0${"]".repeat(depth)} }`;

	test("have names that grow with their number", () => {
		const [half, all] = [400, 800].map((depth) => {
			const [{ families }] = loweredByCandidate(nested(depth)) as [Lowered];
			return [...families.keys()].join("").length;
		});
		expect(all! / half!).toBeLessThan(2.2);
	});

	test("keep their own code", () => {
		const depth = 400;
		const [candidate] = loweredByCandidate(nested(depth));
		let made = evaluated(candidate!, []);
		const levels: Array<unknown> = [];
		while (typeof made === "function") {
			const [level, next] = (made as () => [unknown, unknown])();
			levels.push(level);
			made = next;
		}
		expect(levels).toEqual(Array.from({ length: depth }, (_, at) => at));
	});
});

describe("a `require` that a function makes", () => {
	const BEFORE =
		'import { createRequire } from "node:module";\nimport * as m from "node:module";\n';
	/** How many calls get the file that their `require` looks from, once both frontends agree. */
	const attached = (body: string, around: Surroundings) => {
		const source = `function f(p) { ${body} }`;
		expectSameLowering(source, MODULE, around);
		const [{ families }] = loweredByCandidate(source, MODULE, around) as [Lowered];
		return [...families.values()].reduce(
			(count, { ir }) =>
				count +
				ir.op.filter(
					(op, at) => op === Op.Runtime && ir.a[at] === runtime("attachCreatedRequire"),
				).length,
			0,
		);
	};

	test.for([
		'return createRequire("/a/entry.js")',
		'return createRequire /* a */ ("/a/entry.js")',
		'return (createRequire)("/a/entry.js")',
		'return createRequire?.("/a/entry.js")',
		'return createRequire("file:///a/entry.js")',
		'return createRequire("/a/entry.js")("./b.js")',
		'return createRequire("/a/entry.js").resolve("./b.js")',
		'const make = createRequire; return make("/a/entry.js")',
		'var make; make = createRequire; return make("/a/entry.js")',
		'return (p ? createRequire : createRequire)("/a/entry.js")',
		'return (p || createRequire)("/a/entry.js")',
		'return m.createRequire("/a/entry.js")',
		'return m\n.createRequire\n("/a/entry.js")',
		'return m["createRequire"]("/a/entry.js")',
		'return (0, m.createRequire)("/a/entry.js")',
		'return m?.createRequire("/a/entry.js")',
		'return m.createRequire?.("/a/entry.js")',
		'return process.getBuiltinModule("node:module").createRequire("/a/entry.js")',
		'return () => () => createRequire("/a/entry.js")("./b.js")',
	])("looks from the file that %s names", (body) => {
		expect(attached(body, { before: BEFORE })).toBe(1);
	});

	test("looks from the file of its own call", () => {
		const body =
			'return p(createRequire("/a/entry.js"), () => createRequire("/b/entry.js"), createRequire("/c/entry.js"))';
		expect(attached(body, { before: BEFORE })).toBe(3);
	});

	test.for([
		"return createRequire(p)",
		"return createRequire()",
		'return new createRequire("/a/entry.js")',
		'return p(createRequire)("/a/entry.js")',
	])("is left to the program for %s", (body) => {
		expect(attached(body, { before: BEFORE })).toBe(0);
	});

	test("is left to the program in a module that is loaded while it runs", () => {
		const body = 'return createRequire("/a/entry.js")';
		expect(attached(body, { before: BEFORE, control: { loaded: true } })).toBe(0);
	});
});

describe("generated code with 10,000 links in a chain of", () => {
	const LINKS = 10_000;
	/** By what they are: code of one function with so many of them. */
	const chains = {
		"`else if`": (count: number) =>
			`${Array.from({ length: count }, (_, index) => `if (x === ${index}) return ${index + 1};`).join(" else ")} else return 0`,
		conditionals: (count: number) =>
			`return ${Array.from({ length: count }, (_, index) => `x === ${index} ? ${index + 1} : `).join("")}0`,
		"calls of conditionals": (count: number) =>
			`return (${Array.from({ length: count }, (_, index) => `x === ${index} ? ${index + 1} : `).join("")}0)()`,
		"`&&` in a test": (count: number) =>
			`if (${Array.from({ length: count }, (_, index) => `x !== -${index + 1}`).join(" && ")}) return x + 1`,
		"`!`": (count: number) => `if (${"!".repeat(count)}(x && 1)) return x + 1`,
	} as const satisfies Readonly<Record<string, (count: number) => string>>;
	const kinds = Object.keys(chains) as Array<keyof typeof chains>;

	test.for(kinds)("%s compiles", (kind) => {
		const source = `function f(x) { ${chains[kind](LINKS)} }`;
		const { names, functions } = parsed(source);
		expect(printHir(functions[0]!.body, names).split("\n").length).toBeGreaterThan(LINKS);
		const [candidate] = loweredByCandidate(source);
		const last = LINKS - 1;
		if (kind === "calls of conditionals")
			expect(() => evaluated(candidate!, [last])).toThrow(
				"(intermediate value)(intermediate value)(intermediate value) is not a function",
			);
		else expect(evaluated(candidate!, [last])).toBe(LINKS);
	});

	test.for(kinds)("%s lowers as before where the production frontend can", (kind) => {
		expectSameLowering(`function f(x) { ${chains[kind](50)} }`);
	});
});

test.for(["this.lid", "new.target.lid"])(
	"`%s` in 10,000 arrows in each other is that of the function around them",
	(operand) => {
		const source = `function f(lid) { this.lid = lid; new.target.lid = lid; this.open = ${"() => ".repeat(10_000)}${operand} }`;
		const [candidate] = loweredByCandidate(
			`function make(lid) { ${source} return new f(lid).open }`,
		);
		let opened = evaluated(candidate!, [4]);
		while (typeof opened === "function") opened = (opened as () => unknown)();
		expect(opened).toBe(4);
	},
);

describe("the comparison", () => {
	test("takes the last of two declarations of one name, as a script does", () => {
		const source = "function f(a) { if (a) return 1 }\nfunction f(a) { return 2 }";
		expect(compareFrontends(source, SLOPPY)).toMatchObject({ same: 1, different: [] });
	});

	test.for([MODULE, SLOPPY])(
		"leaves out only what the control makes for a label called `arguments` in a $goal",
		(options) => {
			const source = "function f(x) { arguments: while (x) { x(); break arguments } }";
			const [candidate] = loweredByCandidate(source, options);
			const [control] = loweredByControl(source, options);
			const [relabeled] = loweredByControl(
				source.replaceAll("arguments", "argumentz"),
				options,
			);
			expect(control!.ir).not.toEqual(candidate!.ir);
			expect(relabeled!.ir).toEqual(candidate!.ir);
			expect(compareFrontends(source, options)).toMatchObject({
				same: 1,
				argumentsLabel: 1,
				different: [],
			});
		},
	);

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
		"leaves out only %s in a sloppy function, which the control misreads",
		(literal) => {
			const source = `function f() { return ${literal} }`;
			const [candidate] = loweredByCandidate(source, SLOPPY).map(({ ir }) => ir);
			const [control] = loweredByControl(source, SLOPPY).map(({ ir }) => ir);
			const inNode = runInNewContext(literal) as number;
			expect(Array.from(candidate!.constants)).toEqual([inNode]);
			expect(Array.from(control!.constants)).not.toEqual([inNode]);
			expect(compareFrontends(source, SLOPPY)).toMatchObject({
				same: 1,
				misreadDecimal: 1,
				different: [],
			});
		},
	);

	test("compares the rest of a function with a decimal that the control misreads", () => {
		const functionOf = (method: string) =>
			`function f(o) { o.${method}(0128.1); (0128.1)(); return new (o[0128.1])() }`;
		const source = functionOf("a");
		const [candidate] = loweredByCandidate(source, SLOPPY);
		const [same] = loweredByControl(source, SLOPPY);
		const [other] = loweredByControl(functionOf("b"), SLOPPY);
		expect(matchOf(candidate!, same!, source)).toMatchObject({
			isSame: true,
			misreadDecimal: true,
		});
		expect(matchOf(candidate!, other!, source)).toMatchObject({
			isSame: false,
			differentNames: [expect.stringContaining("o.a/o.b")],
		});
	});

	test("finds a name that one function lacks or has another text for", () => {
		const [{ ir, names }] = loweredByCandidate("function f(o) { o.a() }") as [Lowered];
		const [at] = names[PositionName.called].keys();
		const named = (...called: ReadonlyArray<[number, string | undefined]>) => ({
			ir,
			names: { ...names, [PositionName.called]: new Map(called) },
		});
		const versions = [
			named(),
			named([at!, "o.a"]),
			named([at!, "b"]),
			named([at!, undefined]),
		];
		for (const first of versions)
			for (const second of versions)
				expect(differentNames(first, second)).toHaveLength(first === second ? 0 : 1);
	});

	test("has the names of calls that never run", () => {
		const source = "function f(o) { return 1; o.a.b(2) }";
		expect(compareFrontends(source)).toMatchObject({ same: 1, names: 1 });
	});

	test("calls itself through an escaped identifier", () => {
		const source = String.raw`function f(n) { const g = (i, sum) => i ? \u0067(i - 1, sum + i) : sum; return g(n, 0) }`;
		const [candidate] = loweredByCandidate(source);
		expect(evaluated(candidate!, [3])).toBe(6);
	});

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
			["function declaration", "declarations", "source"],
			["function, given the other names that it uses", "functions", "source"],
			["function", "functions", "open"],
			["run of statements, given its names", "statements", "source"],
			["run of statements", "statements", "open"],
			["expression, given its names", "expressions", "source"],
			["expression", "expressions", "open"],
		] as const)("every supported %s lowers as before", ([, group, field]) => {
			const sources = excerpts[group].map((excerpt) => excerpt[field]!);
			// Declarations keep their names, which can be the same in two files.
			const programs = group === "declarations" ? sources : [sources.join("\n")];
			const comparisons = programs.map((source) => compareFrontends(source, options));
			const total = (count: Exclude<keyof Comparison, "different">) =>
				comparisons.reduce((sum, comparison) => sum + comparison[count], 0);
			const inSloppyCode = (pattern: RegExp) =>
				options === SLOPPY ? sources.filter((source) => pattern.test(source)).length : 0;
			expect(comparisons.flatMap(({ different }) => different)).toEqual([]);
			expect(total("same")).toBe(sources.length);
			// Some of them have functions in them.
			expect(total("functions")).toBeGreaterThan(sources.length);
			expect(total("names")).toBeGreaterThan(0);
			expect(total("withoutReceiver")).toBe(inSloppyCode(/this|super/));
			expect(total("misreadDecimal")).toBe(inSloppyCode(/\b0\d+[.e]/i));
			expect(total("argumentsLabel")).toBe(
				sources.filter((source) => /\b(break|continue) arguments\b/.test(source)).length,
			);
		});
	});

	test("accepts the remaining function declarations from the compiler", () => {
		const rejected = excerpts.others.flatMap(({ at, source }) => {
			const result = parseProgram(source, MODULE);
			return result instanceof Rejection ? [`${at}: ${result.message}`] : [];
		});
		expect(rejected).toEqual([]);
	});
});
