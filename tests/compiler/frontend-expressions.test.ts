import { expect, test } from "vitest";
import { lowerCandidateModule } from "../../src/compiler/frontend/module.ts";
import { parseProgram } from "../../src/compiler/frontend/parser.ts";
import { verifyFunction } from "../../src/compiler/frontend/verify-hir.ts";
import { Op } from "../../src/compiler/ir.ts";
import {
	evaluated,
	loweredByCandidate,
	MODULE,
	parsed,
	SLOPPY,
} from "./frontend-testing.ts";

test("an async arrow rejects a member access as a formal", () => {
	const result = parseProgram("function f() { return async (item.value) => 0; }", MODULE);
	expect(result).toMatchObject({ kind: "syntax" });
});

test.each(["=", "+=", "**="])(
	"a sloppy call target throws before evaluating %s's right operand",
	(operator) => {
		const source = `function assign(target, value) { return (target()) ${operator} value(() => target); }`;
		const [fn] = loweredByCandidate(source, SLOPPY);
		const calls: Array<string> = [];
		expect(() =>
			evaluated(fn!, [() => calls.push("target"), () => calls.push("value")]),
		).toThrow(ReferenceError);
		expect(calls).toEqual(["target"]);
	},
);

test.each(["++(target())", "(target())--"])(
	"a sloppy %s update calls its target before throwing",
	(update) => {
		const source = `function change(target) { return ${update}; }`;
		const [fn] = loweredByCandidate(source, SLOPPY);
		let calls = 0;
		expect(() => evaluated(fn!, [() => calls++])).toThrow(ReferenceError);
		expect(calls).toBe(1);
	},
);

test.each([
	["target() = value", "=", "Invalid left-hand side in assignment"],
	["++target()", ";", "Invalid increment/decrement operand"],
	["target()--", "--", "Invalid increment/decrement operand"],
])("strict code rejects the call target in %s", (expression, token, message) => {
	const source = `function change(target, value) { ${expression}; }`;
	const result = parseProgram(source, MODULE);
	expect(result).toMatchObject({ kind: "syntax", message, start: source.indexOf(token) });
});

test("sloppy logical assignment rejects a call target", () => {
	const result = parseProgram(
		"function assign(target, value) { target() ??= value; }",
		SLOPPY,
	);
	expect(result).toMatchObject({ kind: "syntax" });
});

test("the discarded right operand of a call assignment is still checked for syntax", () => {
	const result = parseProgram("function assign(target) { target() = ; }", SLOPPY);
	expect(result).toMatchObject({ kind: "syntax" });
});

test("delete of an optional reference skips its computed key on the nullish arm", () => {
	const [fn] = loweredByCandidate("function f(obj, key) { return delete obj?.[key()]; }");
	let called = false;
	expect(
		evaluated(fn!, [
			null,
			() => {
				called = true;
			},
		]),
	).toBe(true);
	expect(called).toBe(false);
});

test.each(["import", "import.source", "import.defer"])(
	"new rejects a bare %s call as its constructor",
	(importExpression) => {
		const result = parseProgram(
			`function f() { return new ${importExpression}("sample"); }`,
			MODULE,
		);
		expect(result).toMatchObject({
			kind: "syntax",
			message: "Cannot use new with import(...)",
		});
	},
);

test("new accepts import.meta and a parenthesized import call as constructors", () => {
	const program = parsed(
		'function f() { return [new import.meta(), new (import("sample"))()]; }',
	);
	verifyFunction(program.functions[0]!, program.names);
});

test.for(["!", " as string"])(
	"an optional check after a concise arrow uses the last position before %s",
	(suffix) => {
		const source = `function inspect(value: string) { return ((item) => value${suffix})?.field; }`;
		const options = { ...MODULE, dialect: "typescript" } as const;
		const [lowered] = loweredByCandidate(source, options);
		const { ir } = lowered!;
		expect(ir.position[ir.op.indexOf(Op.IsNullish)]).toBe(57);
	},
);

test("short fixed-built-in searches preserve NaN handling and literal spread order", () => {
	const source =
		"function f(a, b) { return [[a(), ...[2, b()]].includes(b()), [a(), 3].indexOf(b())]; }";
	const calls: Array<string> = [];
	const a = () => calls.push("a");
	const b = () => {
		calls.push("b");
		return NaN;
	};
	const [candidate] = loweredByCandidate(source);
	expect(evaluated(candidate!, [a, b])).toEqual([true, -1]);
	expect(calls).toEqual(["a", "b", "b", "a", "b"]);
});

test("short fixed-built-in joins evaluate entries before coercion and use the literal separator", () => {
	const source = "function f(a, b) { return [a(), b(), 3].join('-'); }";
	const calls: Array<string> = [];
	const part = (name: string) => () => {
		calls.push(name);
		return {
			toString() {
				calls.push(`text of ${name}`);
				return name;
			},
		};
	};
	const [candidate] = loweredByCandidate(source);
	expect(evaluated(candidate!, [part("crate"), part("lid")])).toBe("crate-lid-3");
	expect(calls).toEqual(["crate", "lid", "text of crate", "text of lid"]);
});

test("a lifted module constant rebinds its defaulted arguments on a self tail call", () => {
	const source =
		"export const total = (n, sum = 0) => n === 0 ? sum : total(n - 1, sum + n);";
	const module = lowerCandidateModule("main.js", "dependency", source, {});
	const total = module.declarations.find(({ name }) => name === "total")!;
	const { ir } = total.families.get("total")!;
	expect(evaluated({ ...total, ir }, [3])).toBe(6);
	expect(evaluated({ ...total, ir }, [3, 4])).toBe(10);
});

test.each(["{ [size, load]: 1 }", "{ [size, load]() {} }", "{ get [size, load]() {} }"])(
	"a computed key is one expression in `%s`",
	(value) => {
		expect(parseProgram(`crate = ${value};`, MODULE)).toMatchObject({
			kind: "syntax",
			message: "Unexpected token ','",
		});
	},
);
