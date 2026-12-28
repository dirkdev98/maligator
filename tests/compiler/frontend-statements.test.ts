import { expect, test } from "vitest";
import { parseProgram } from "../../src/compiler/frontend/parser.ts";
import { printHir } from "../../src/compiler/frontend/print-hir.ts";
import { Op } from "../../src/compiler/ir.ts";
import { runtime } from "../../src/compiler/runtime-operations.ts";
import { controlGrammar, observe, parseCandidate } from "./frontend-evidence.ts";
import {
	compareFrontends,
	loweredByCandidate,
	MODULE,
	parsed,
	SLOPPY,
} from "./frontend-testing.ts";

test.for([
	[
		"explicit and implicit exceptions enter the same catch",
		`
		function recover(read, fallback) {
			try { throw read() } catch (reason) { return fallback(reason) }
		}
	`,
	],
	[
		"returns unwinding through nested finalizers",
		`
		function close(read, inner, outer) {
			try { try { return read() } finally { inner() } } finally { outer() }
		}
	`,
	],
	[
		"break and continue unwind only the regions they exit",
		`
		function scan(items, keep, close) {
			outer: while (items()) {
				try { while (keep()) { if (items()) continue; continue outer } break }
				finally { close() }
			}
		}
	`,
	],
	[
		"an exception in a catch without a binding enters its finalizer",
		`
		function retry(read, close) {
			try { read() } catch { throw read() } finally { close() }
		}
	`,
	],
	[
		"computed object keys are evaluated before nested bindings and defaults",
		`function unpack(input, key, fallback) {
			const { [key()]: { field = fallback() }, ...rest } = input();
			return field + rest.count;
		}`,
	],
	[
		"catch destructuring failures leave the original catch",
		`function recover(read, fallback, close) {
			try { read() } catch ({ value = fallback() }) { return value } finally { close() }
		}`,
	],
	[
		"an array pattern names the deletion that it iterates",
		`function unpack(input) {
			const [first] = delete input.first, [last] = delete input?.last;
			return first + last;
		}`,
	],
	[
		"private array bindings batch elisions and defaults",
		`function read(input) { const [, value = 2] = input; return value; }`,
	],
	[
		"array destructuring diagnostics name an unparenthesized literal input",
		`function read() { const [first] = 7; return first; }`,
	],
	[
		"destructuring diagnostics name a call with a capturing argument",
		`function read(source, value) { const [first] = source(() => value); return first; }`,
	],
	[
		"array rest drains only after earlier defaults run",
		`function read(input, fallback) { const [value = fallback(), ...rest] = (input); return rest.length + value }`,
	],
	[
		"nested fresh arrays bind their existing elements",
		`function read(value) { const [[first], ...rest] = [[value], 2]; return first + rest.length }`,
	],
	[
		"pattern assignment takes computed member references before loads and defaults",
		`function assign(input, key, target, fallback) {
			return ({ [key()]: target().value = fallback() } = input());
		}`,
	],
	[
		"a nested object literal can be the receiver of a destructuring target",
		`function assign(input, base) { [{ __proto__: base }.value] = input; }`,
	],
	[
		"array assignment under a written handler keeps observable partial writes",
		`function assign(input) { let first, second;
			try { [first, second] = input } catch { return first }
			return second;
		}`,
	],
	[
		"for-in checks key presence before binding the next round",
		`function scan(source, visit) { for (const key in source) { visit(key) } }`,
	],
	[
		"for-of closes the iterator on an abrupt exit from a destructuring loop",
		`function find(rows, match) {
			for (const { key } of rows) { if (match(key)) return key; }
		}`,
	],
	[
		"the RHS has a separate uninitialized loop binding",
		`function find(item) { for (let item of item) return item; }`,
	],
	[
		"locked Object.entries acquires an entries iterator before array binding",
		`function keys(source, visit) {
			for (const [key, value] of Object.entries(source)) { visit(key, value) }
		}`,
	],
	[
		"switch tests run ahead of fallthrough bodies even with default in the middle",
		`function select(value, first, last, visit) {
			switch (value) {
				case first(): visit(1);
				default: visit(2); break;
				case last(): visit(3);
			}
		}`,
	],
	[
		"switch break stays local while continue reaches the enclosing loop",
		`function scan(read, visit) {
			while (read()) {
				switch (read()) { case 1: continue; default: break }
				visit();
			}
		}`,
	],
	[
		"using protects preceding statements and registers before initializing the binding",
		`function consume(read, make) { read(); using resource = make(); return resource; }`,
	],
	[
		"a resource loop disposes the round before closing the iterator",
		`function consume(source, visit) { for (using resource of source) { visit(resource); break; } }`,
	],
	[
		"a switch clause block disposes before falling through",
		`function consume(tag, read) { switch (tag) { case 0: { using item = read(); } case 1: read(); break; } }`,
	],
	[
		"await using resumes the async return after disposal",
		`async function consume(read) { await using item = read(); return item; }`,
	],
	[
		"for await closes after the result is extracted and the body returns",
		`async function consume(source) { for await (const item of source) return item; }`,
	],
	[
		"pattern parameters preserve formal count despite multiple or empty bindings",
		`function read({first, second}, [], last) { return first + second + last; }`,
	],
	[
		"parameter defaults run in formal order before their body variables exist",
		`function read(fallback, {value = fallback()} = {}) { var value; return value; }`,
	],
	[
		"a rest formal destructures the collected argument array",
		`function read(...[first, second]) { return first + second; }`,
	],
	[
		"a destructured arrow formal keeps its own input position",
		`function read(source) { return (({value}) => value)(source); }`,
	],
	[
		"a closure takes its own fresh for-of binding",
		`function collect(source, append) { for (const value of source) append(() => value); }`,
	],
	[
		"an async arrow with a parameter named of is a regular for initializer",
		`function collect() { for (async of => {}; false;) {} }`,
	],
	[
		"a closure can observe a lexical binding initialized by a later pattern",
		`function collect(source, append) { append(() => value); let { value } = source; }`,
	],
	[
		"a switch binding read at another case can be uninitialized",
		`function read(tag) { switch (tag) { case 0: let value = 2; case 1: return value; } }`,
	],
] as const)("matches the control for %s", ([, source]) => {
	const result = compareFrontends(source);
	expect(result.different).toEqual([]);
	expect(result.same).toBe(1);
});

test("an initialized sloppy for-in var is evaluated before the iterable", () => {
	const source = `function read(init, source) { for (var key = init() in source(key)) {} return key; }`;
	expect(compareFrontends(source, SLOPPY).different).toEqual([]);
});

test("an initialized for-in var resolves its object environment before its value", () => {
	const source = `function collect(box, make, source) {
		with (box) { for (var item = make() in source(item)) {} }
		return item;
	}`;
	const result = compareFrontends(source, SLOPPY);
	expect(result.different).toEqual([]);
	expect(result.same).toBe(1);
});

test("a sloppy loop call target throws after the call", () => {
	const source = "function collect(target, source) { for (target() of source) {} }";
	const result = compareFrontends(source, SLOPPY);
	expect(result.different).toEqual([]);
	expect(result.same).toBe(1);
});

test.for([
	["for ((item) of rows) {}", "WriteBinding -1=item @6"],
	["for ((receiver().value) of rows) continue;", 'SetNamed "value" @6'],
] as const)(
	"a parenthesized loop target has an inner store position in %s",
	([source, store]) => {
		const { program, names } = parsed(source, SLOPPY);
		expect(printHir(program.body, names)).toContain(store);
	},
);

test("a destructuring step reads at the binding inside parentheses", () => {
	const source = "function fill(value, rows) { [(value)] = rows; }";
	const {
		functions: [written],
		names,
	} = parsed(source);
	expect(printHir(written!.body, names)).toContain("PatternElement @31");
	expect(compareFrontends(source).different).toEqual([]);
});

test("a defaulted destructuring target stores at its opening parenthesis", () => {
	const source = "function fill(value, rows) { [(value) = 1] = rows; }";
	const {
		functions: [written],
		names,
	} = parsed(source);
	expect(printHir(written!.body, names)).toContain("WriteBinding 0=value @30");
	expect(compareFrontends(source).different).toEqual([]);
});

test.for([
	"[(value as unknown)] = rows",
	"[value as unknown] = rows",
	"({ field: value as unknown } = rows)",
	"[...value as unknown] = rows",
	"({ ...value as unknown } = rows)",
	"[value.field as unknown, value[0] satisfies unknown] = rows",
	"[[value as unknown]] = rows",
	"for ([value as unknown] of rows);",
	"for ({ field: value as unknown } of rows);",
])("preserves the records of an asserted pattern target in %s", (statement) => {
	const source = `function fill(value, rows) { ${statement}; }`;
	const options = { ...MODULE, dialect: "typescript" } as const;
	const {
		functions: [written],
		names,
	} = parsed(source, options);
	expect(printHir(written!.body, names)).toMatch(/\bPatternSource to \d+ @\d+/);
	expect(compareFrontends(source, options, { id: "targets.ts" }).different).toEqual([]);
});

test("an asserted pattern target cannot take an ungrouped default", () => {
	const source = "[value as unknown = 1] = rows;";
	expect(parseProgram(source, { ...MODULE, dialect: "typescript" })).toMatchObject({
		kind: "syntax",
		start: 18,
	});
});

test("an array pattern iterates a generic arrow from its surviving parenthesis", () => {
	const source =
		"function fill(value) { const [first] = <T>(item: T) => value; return first; }";
	const options = { ...MODULE, dialect: "typescript" } as const;
	const {
		functions: [written],
		names,
	} = parsed(source, options);
	expect(printHir(written!.body, names)).toMatch(/\bPatternSource to \d+ @42\b/);
	expect(compareFrontends(source, options, { id: "pattern.ts" }).different).toEqual([]);
});

test("a for-of assigns to an identifier spelled using before an iterable named of", () => {
	const source =
		"function take(using, of) { for (using of of [0, 1, 2]) {} return using; }";
	const {
		functions: [written],
		names,
	} = parsed(source, SLOPPY);
	const hir = printHir(written!.body, names);
	expect(hir).toContain("WriteBinding 0=using @32");
	expect(hir).toContain("GetElement @44");
	expect(hir).not.toContain("EndDisposal");
	expect(compareFrontends(source, SLOPPY).different).toEqual([]);
});

test.for([
	"function collect() { for (let value = async of => of; ;); }",
	"async function collect() { for (value = await of(); ;); }",
	"function* collect() { for (value = yield of + offset; ;); }",
])("an identifier named of leaves a classic loop in %s", (source) => {
	const {
		functions: [written],
		names,
	} = parsed(source, SLOPPY);
	expect(printHir(written!.body, names)).toContain("EndFor @");
	expect(compareFrontends(source, SLOPPY).different).toEqual([]);
});

test("a nested array rest pattern opens its iterator at the inner bracket of a literal rest", () => {
	const source =
		"function unpack() { const [...[first, second]] = [3, 4]; return first + second; }";
	const [lowered] = loweredByCandidate(source);
	const { ir } = lowered!;
	const positions: Array<number> = [];
	for (let at = 0; at < ir.length; at++) {
		if (
			ir.op[at] === Op.Destructure ||
			(ir.op[at] === Op.Runtime && ir.a[at] === runtime("getIterator"))
		)
			positions.push(ir.position[at]!);
	}
	expect(positions).toEqual([30]);
	expect(compareFrontends(source).different).toEqual([]);
});

test("a labeled block function updates its Annex B var when reached", () => {
	const source = `function read(flag) { if (flag) { tag: function value() { return 1 } } return value; }`;
	expect(compareFrontends(source, SLOPPY).different).toEqual([]);
});

test("a same-name var initializer writes the catch parameter", () => {
	const source = `function read(value, save) {
		try { throw value; } catch (reason) { var reason = 3; save(reason); }
		return reason;
	}`;
	expect(compareFrontends(source).different).toEqual([]);
});

test("a same-name loop var writes the simple catch parameter", () => {
	const source = `function collect(source, save) {
		try { throw 0; } catch (item) { for (var item of source) save(item); }
		return item;
	}`;
	const result = compareFrontends(source);
	expect(result.different).toEqual([]);
	expect(result.same).toBe(1);
});

test("the HIR printer shows where a delayed pattern input ends", () => {
	const {
		functions: [written],
		names,
	} = parsed("function read({value}) { return value; }");
	expect(printHir(written!.body, names)).toMatch(/\bPatternSource to \d+ @\d+/);
});

test("labeled jumps retain the label's two source positions", () => {
	const source = "function collect() { again: while (true) { break again; } }";
	const {
		functions: [written],
		names,
	} = parsed(source);
	const hir = printHir(written!.body, names);
	expect(hir).toContain(`LabelName "again" @${source.indexOf("again")}`);
	expect(hir).toContain(`LabelName "again" @${source.lastIndexOf("again")}`);
});

test("a sloppy with statement resolves a read through its environment object", () => {
	const source = "function read(object) { with (object) { return value; } }";
	const result = compareFrontends(source, SLOPPY);
	expect(result.different).toEqual([]);
	expect(result.same).toBe(1);
});

test.for([
	["a bare async loop target", "for (async of values) {}"],
	["a call inside a destructuring target", "[target()] = values;"],
	["an escaped iteration delimiter", String.raw`for (item \u006ff values) {}`],
	["for await with in", "async function collect() { for await (item in values) {} }"],
	["a labeled function in a loop body", "for (;;) outer: inner: function take() {}"],
	["a resource declaration in a Script body", "using item = null;"],
	["a resource binding named let", "for (using let of values) {}"],
	["a for-of member target starting with let", "for (let.value of values) {}"],
	[
		"an escaped reserved binding after strict let",
		String.raw`"use strict"; let f\u006fr;`,
	],
] as const)("matches the control's syntax error for %s", ([, source]) => {
	const input = { file: "sample.js", text: source, goal: "sloppy" } as const;
	const control = observe(input, () => controlGrammar(input, source));
	expect(control).toMatchObject({ status: "rejected", kind: "syntax" });
	expect(observe(input, () => parseCandidate(input))).toEqual(control);
});

test("a direct resource declaration in a switch clause is invalid", () => {
	const source = "function read() { switch (0) { case 0: using item = make(); } }";
	expect(parseProgram(source, MODULE)).toMatchObject({ kind: "syntax" });
});

test.each([
	"function load() { const crate = ¦await next(); }",
	"async function load() { crates.map((crate) => ¦await crate); }",
	"function load(crate = ¦await next()) {}",
	"class Crate { size = ¦await next(); }",
	"class Crate { static { ¦await next(); } }",
	"function load() { for ¦await (const crate of crates) {} }",
])("says where await is valid at the word in `%s`", (marked) => {
	const start = marked.indexOf("¦");
	const rejection = parseProgram(marked.replace("¦", ""), MODULE);
	expect(rejection).toMatchObject({
		message: "await is only valid in async functions and the top level bodies of modules",
		start,
		end: start + "await".length,
	});
});
