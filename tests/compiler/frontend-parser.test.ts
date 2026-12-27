import { spawnSync } from "node:child_process";
import { Script } from "node:vm";
import { describe, expect, test } from "vitest";
import { CompileError } from "../../src/compiler/diagnostics.ts";
import { detach } from "../../src/compiler/frontend/hir.ts";
import type { NameTable } from "../../src/compiler/frontend/names.ts";
import { MAX_NESTING, parseProgram } from "../../src/compiler/frontend/parser.ts";
import { printHir } from "../../src/compiler/frontend/print-hir.ts";
import { Rejection } from "../../src/compiler/frontend/rejection.ts";
import { loweredByControl, MODULE, parsed, SLOPPY } from "./frontend-testing.ts";

function printed(source: string, options = MODULE): Array<string> {
	const { names, functions } = parsed(source, options);
	return functions.map(({ body }) => printHir(body, names));
}

test("operands come before their operators, at offsets from the start of the function", () => {
	expect(
		printed("\nfunction area(width, height) { return -width * 1.5 / height }"),
	).toEqual([
		[
			"strict function area(width, height)",
			"0 ReadBinding 0=width @39",
			"1 Neg @38",
			"2 Number 1.5 @47",
			"3 Mul @45",
			"4 ReadBinding 1=height @53",
			"5 Div @51",
			"6 Return @31",
		].join("\n"),
	]);
});

test("a function has the same body whatever surrounds it, but for the names of the table", () => {
	const sources = [
		'function first(a) { return a + "one" }',
		'function second(a, b) { "two"; return a * 1.5 - b * 2.5 }',
		"function third(b) { return typeof b + 1n }",
	];
	const detached = (source: string) => {
		const { names, functions } = parsed(source);
		return functions.map(({ body }) => detach(body, names));
	};
	expect(detached(sources.join("\n"))).toEqual(sources.flatMap(detached));
});

test("with the names of the version before, only a function that changed has another body", () => {
	const bodies = (first: string, names?: NameTable) => {
		const program = parsed(
			`function first(a) { ${first} }\nfunction second(b) { return b + "one" + b }`,
			{ ...MODULE, names },
		);
		return { names: program.names, bodies: program.functions.map(({ body }) => body) };
	};
	const before = bodies("return a");
	const after = bodies('return a + "new"', before.names);
	expect(after.bodies[0]).not.toEqual(before.bodies[0]);
	expect(after.bodies[1]).toEqual(before.bodies[1]);
});

test("a function's own directive ends with it", () => {
	const heads = printed('function f() { "use strict" }\nfunction g() {}', SLOPPY).map(
		(text) => text.split("\n")[0],
	);
	expect(heads).toEqual(["strict function f()", "function g()"]);
});

/** A source with `¦` in front of what is rejected. */
function rejected(marked: string, options = MODULE): Pick<Rejection, "kind" | "start"> {
	const result = parseProgram(marked.replace("¦", ""), options);
	if (!(result instanceof Rejection)) throw new Error(`accepted ${marked}`);
	return { kind: result.kind, start: result.start };
}

function controlAccepts(marked: string, options = MODULE): boolean {
	try {
		loweredByControl(marked.replace("¦", ""), options);
		return true;
	} catch (error) {
		if (error instanceof CompileError && error.diagnostics[0]?.earlyError) return false;
		throw error;
	}
}

describe("valid syntax outside the subset is unsupported where it starts", () => {
	test.for([
		"¦const x = 1",
		"¦async function f() {}",
		"function ¦*f() {}",
		"function f(¦{ x }) {}",
		"function f(¦[x]) {}",
		"function f(¦...x) {}",
		"function f(x ¦= 1) {}",
		"function f(x) { return ¦y }",
		"function f(x) { return ¦undefined }",
		"function f() { return ¦arguments }",
		"function f() { return ¦f }",
		"function f(x) { return x¦.y }",
		"function f(x) { return x¦?.y }",
		"function f(x) { return x¦[0] }",
		"function f(x) { return x\n¦(1) }",
		"function f(x) { return x¦`` }",
		"function f(x) { return ¦`${x}` }",
		"function f(x) { return ¦/x/g }",
		"function f(x) { return x ¦&& 1 }",
		"function f(x) { return x | 1 ¦|| 2 }",
		"function f(x) { return (x ¦?? 1) }",
		"function f(x) { return x ¦? 1 : 2 }",
		"function f(x) { return (x¦, 1) }",
		"function f(x) { (x) ¦= 1 }",
		"function f(x) { x ¦>>>= 1 }",
		"function f(x) { x¦++ }",
		"function f(x) { x\n¦++x }",
		"function f(x) { return x ¦=> 1 }",
		"function f(x) { return (x) ¦=> 1 }",
		"function f(x) { return (¦) => 1 }",
		"function f(async) { return ¦async x => x }",
		"function f(x) { return ¦new x }",
		"function f(x) { return ¦this }",
		"function f(x) { return ¦{} }",
		"function f(x) { return ¦function () {} }",
		"function f(x) { ¦let y }",
		"function f(x) { ¦const y = 1 }",
		"function f(x) { ¦if (x) return }",
		"function f(x) { ¦{ x } }",
		"function f(x) { ¦; }",
		"function f(x) { x¦: x }",
		"function f(x) { return y + x ¦&& 1 }",
	])("%s", (marked) => {
		expect(rejected(marked)).toEqual({
			kind: "unsupported",
			start: marked.indexOf("¦"),
		});
		expect(controlAccepts(marked)).toBe(true);
	});
});

describe("an error in the source is a syntax error where it is", () => {
	test.for([
		"function f(x) { return x ¦y }",
		"function f(x) { return x + ¦}",
		"function f(x) { return (x¦; }",
		"function f(x) { return x¦",
		"function f(x ¦y) {}",
		"function f(¦1) {}",
		"function f(¦if) {}",
		"function ¦(x) {}",
		"function f(x) { return ¦enum }",
		"function f(x) { return ¦super }",
		"function f(x) { return -x ¦** 2 }",
		"function f(x) { return typeof x ¦** 2 }",
		"function f(x) { x + 1 ¦= 2 }",
		"function f(x) { 1¦++ }",
		"function f(x) { (x)¦: x }",
		"function f(x) { return x\n¦=> 1 }",
		String.raw`function f(x) { ¦r\u0065turn x }`,
		String.raw`function f(x) { return ¦typ\u0065of x }`,
		String.raw`function f(x) { return ¦n\u0065w x }`,
		"function f(x) { return 1¦a }",
		"function f(x) { return ¦'x }",
		"function f(x, ¦x) {}",
		"function f(¦eval) {}",
		"function ¦arguments() {}",
		"function f(¦static) {}",
		"function f(¦await) {}",
		"function f(x) { return ¦010 }",
		String.raw`function f(x) { return ¦"\01" }`,
		"function f(x) { return delete ¦x }",
		"function f(x) { return delete ¦((x)) }",
		"function f(x) { return delete ¦((y)) }",
		"function f(x) { return y + ¦}",
		"function f(x) { ¦let + 1 }",
		"function f() {}\nfunction ¦f() {}",
	])("%s", (marked) => {
		expect(rejected(marked)).toEqual({ kind: "syntax", start: marked.indexOf("¦") });
		expect(controlAccepts(marked)).toBe(false);
	});
});

describe("a word that can start a declaration", () => {
	test.for([
		"function f(let) { let + 1; return let }",
		"function f(let) { let\n+1 }",
		"function f(let) { let; let }",
		"function f(let) { let in let }",
		String.raw`function f(let, x) { l\u0065t
x }`,
		"function f(using) { using + 1; using }",
		"function f(using, x) { using\nx }",
		"function f(using) { using in using }",
	])("is a name in %j", (source) => {
		expect(parseProgram(source, SLOPPY)).not.toBeInstanceOf(Rejection);
	});

	test.for([
		"function f(let) { ¦let x }",
		"function f(let) { ¦let\nx }",
		"function f(let) { ¦let [x] = 'a' }",
		"function f(let) { ¦let\n{ x } = 1 }",
		"function f(let) { ¦let of = 1 }",
		"function f(using) { ¦using x = null }",
		"function f(using) { ¦using of = null }",
	])("starts one in %j", (marked) => {
		expect(rejected(marked, SLOPPY)).toEqual({
			kind: "unsupported",
			start: marked.indexOf("¦"),
		});
		expect(() => new Script(marked.replace("¦", ""))).not.toThrow();
	});

	test.for([
		String.raw`function f(let) { l\u0065t ¦x }`,
		"function f(using, x) { using ¦if (x); }",
	])("is a name before an error in %j", (marked) => {
		expect(rejected(marked, SLOPPY)).toEqual({
			kind: "syntax",
			start: marked.indexOf("¦"),
		});
	});
});

describe("nesting", () => {
	const nested = (depth: number, open: string) =>
		`function f(x) { return ${open.repeat(depth)}x${")".repeat(depth)} }`;

	test("to the limit fits the stack of a Node main thread before V8 optimizes the parser", () => {
		const parser = new URL("../../src/compiler/frontend/parser.ts", import.meta.url);
		const script = `
			import { parseProgram } from ${JSON.stringify(parser.href)};
			const result = parseProgram(${JSON.stringify(nested(MAX_NESTING, "("))}, { goal: "module" });
			if (result instanceof Error) throw result;
		`;
		const flags = ["--no-opt", "--no-maglev", "--input-type=module"];
		const { status, stderr } = spawnSync(process.execPath, [...flags, "--eval", script], {
			encoding: "utf8",
			env: { ...process.env, NODE_OPTIONS: "" },
		});
		expect(status, stderr).toBe(0);
	});

	test.for(["(", "!(", "x | x ^ x & x == x < x << x + x * x ** ("])(
		"of %s beyond the limit is rejected where it goes over",
		(open) => {
			expect(parseProgram(nested(MAX_NESTING, open), MODULE)).not.toBeInstanceOf(
				Rejection,
			);
			const source = nested(MAX_NESTING + 1, open);
			expect(parseProgram(source, MODULE)).toMatchObject({
				kind: "limit",
				start: source.lastIndexOf("("),
			});
		},
	);

	test("counts what is open, not what came before", () => {
		const sides = Array.from({ length: 3 }, () => nested(MAX_NESTING, "("));
		expect(parseProgram(sides.join("\n"), SLOPPY)).not.toBeInstanceOf(Rejection);
	});

	test.for(["!", "typeof ", "void ", "x ** ", "x + "])(
		"has no limit for a chain of %j",
		(operator) => {
			const source = `function f(x) { return ${operator.repeat(10_000)}x }`;
			expect(parseProgram(source, MODULE)).not.toBeInstanceOf(Rejection);
		},
	);
});

test("`in` with an escape is a name after a complete expression", () => {
	expect(rejected(String.raw`function f(x) { return x ¦\u0069n x }`)).toEqual({
		kind: "syntax",
		start: 25,
	});
});

describe("a directive makes the function strict from its start", () => {
	test.for([
		'function ¦eval() { "use strict" }',
		'function f(¦arguments) { "use strict" }',
		'function f(x, ¦x) { "use strict" }',
		'function f(¦yield) { "use strict" }',
		String.raw`function f() { ¦"\01"; "use strict" }`,
		'function f() { "use strict"; return ¦010 }',
		'function f(x) { "use strict"; return delete ¦x }',
	])("%s", (marked) => {
		expect(rejected(marked, SLOPPY)).toEqual({
			kind: "syntax",
			start: marked.indexOf("¦"),
		});
		expect(controlAccepts(marked, SLOPPY)).toBe(false);
	});
});
