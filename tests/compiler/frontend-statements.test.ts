import { expect, test } from "vitest";
import { parseProgram } from "../../src/compiler/frontend/parser.ts";
import { printHir } from "../../src/compiler/frontend/print-hir.ts";
import { compareFrontends, MODULE, parsed, SLOPPY } from "./frontend-testing.ts";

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
		"private array bindings batch elisions and defaults",
		`function read(input) { const [, value = 2] = input; return value; }`,
	],
	[
		"array destructuring diagnostics name an unparenthesized literal input",
		`function read() { const [first] = 7; return first; }`,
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

test("the HIR printer shows where a delayed pattern input ends", () => {
	const {
		functions: [written],
		names,
	} = parsed("function read({value}) { return value; }");
	expect(printHir(written!.body, names)).toMatch(/\bPatternSource to \d+ @\d+/);
});

test("a valid sloppy with statement remains unsupported", () => {
	const source = "function read(object) { with (object) { return value; } }";
	expect(parseProgram(source, SLOPPY)).toMatchObject({ kind: "unsupported" });
});

test("a direct resource declaration in a switch clause is invalid", () => {
	const source = "function read() { switch (0) { case 0: using item = make(); } }";
	expect(parseProgram(source, MODULE)).toMatchObject({ kind: "syntax" });
});
