import { spawnSync } from "node:child_process";
import { Script } from "node:vm";
import { describe, expect, test } from "vitest";
import { CompileError } from "../../src/compiler/diagnostics.ts";
import { detach, Header } from "../../src/compiler/frontend/hir.ts";
import type { NameTable } from "../../src/compiler/frontend/names.ts";
import { MAX_NESTING, parseProgram } from "../../src/compiler/frontend/parser.ts";
import type { ParsedFunction } from "../../src/compiler/frontend/parser.ts";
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

test("a name in a block has the slot of the declaration that is in force there", () => {
	expect(
		printed("function f(x) { { x; { x = 1 } let x = 2; { x } } { x } return x }"),
	).toEqual([
		[
			"strict function f(x)",
			"0 ReadBinding 1=x @18",
			"1 Drop @18",
			"2 SmallInt 1 @27",
			"3 WriteBinding 1=x @23",
			"4 Drop @23",
			"5 SmallInt 2 @39",
			"6 InitializeBinding 1=x @35",
			"7 ReadBinding 1=x @44",
			"8 Drop @44",
			"9 ReadBinding 0=x @52",
			"10 Drop @52",
			"11 ReadBinding 0=x @63",
			"12 Return @56",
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
		"function f(x) { ¦y = x }",
		"function f(x) { (¦y)++ }",
		"function f(x) { { let y } return ¦y }",
		"function f(x) { x.a(¦z, y); y }",
		"function f(x) { return x¦?.y }",
		"function f(x) { return x.y¦?.[0] }",
		"function f(x) { return x¦`` }",
		"function f(x) { return x.y()¦`` }",
		"function f(x) { return ¦`${x}` }",
		"function f(x) { return ¦/x/g }",
		"function f(x) { return x ¦&& 1 }",
		"function f(x) { return x | 1 ¦|| 2 }",
		"function f(x) { return (x ¦?? 1) }",
		"function f(x) { return x ¦? 1 : 2 }",
		"function f(x) { return (x¦, 1) }",
		"function f(x) { x = 1¦, x }",
		"function f(x) { x ¦&&= 1 }",
		"function f(x) { x.y ¦??= 1 }",
		"function f(x) { x(¦...x) }",
		"function f(x) { new x(1, ¦...x) }",
		"function f(x) { return x ¦=> 1 }",
		"function f(x) { return (x) ¦=> 1 }",
		"function f(x) { return (x = 1) ¦=> 1 }",
		"function f(x) { return (¦) => 1 }",
		"function f(async) { return ¦async x => x }",
		"function f(async) { return async() ¦=> 1 }",
		"function f(x) { new¦.target }",
		"function f(x) { return ¦this }",
		"function f(x) { return ¦{} }",
		"function f(x) { return ¦[] }",
		"function f(x) { return ¦function () {} }",
		"function f(x) { let ¦{ y } = x }",
		"function f(x) { var y, ¦[z] = x }",
		"function f(x) { ¦if (x) return }",
		"function f(x) { { ¦for (;;); } }",
		"function f(x) { x¦: x }",
		"function f(x) { return y + x ¦&& 1 }",
	])("%s", (marked) => {
		expect(rejected(marked)).toEqual({
			kind: "unsupported",
			start: marked.indexOf("¦"),
		});
		expect(controlAccepts(marked)).toBe(true);
	});

	test.for([
		"function f(eval) { return eval¦(1) }",
		"function f() { var ¦arguments = 1 }",
		"function f(x) { x() ¦= 1 }",
		"function f(x) { x()¦++ }",
		"function f(x) { --x()¦; }",
	])("%s in a sloppy script", (marked) => {
		expect(rejected(marked, SLOPPY)).toEqual({
			kind: "unsupported",
			start: marked.indexOf("¦"),
		});
		expect(() => new Script(marked.replace("¦", ""))).not.toThrow();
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
		"function f(x) { -x ¦= 2 }",
		"function f(x) { x++ ¦= 2 }",
		"function f(x) { (x = 1) ¦= 2 }",
		"function f(x) { new x ¦+= 2 }",
		"function f(x) { x() ¦= 2 }",
		"function f(x) { x() ¦&&= 2 }",
		"function f(x) { 1¦++ }",
		"function f(x) { x++¦++ }",
		"function f(x) { x()¦-- }",
		"function f(x) { ++¦1 }",
		"function f(x) { ++¦-x }",
		"function f(x) { x\n++¦; }",
		"function f(x) { ¦eval = x }",
		"function f(x) { (¦arguments) += x }",
		"function f(x) { ¦eval++ }",
		"function f(x) { --¦arguments }",
		"function f(x) { x¦.1 }",
		"function f(x) { x.¦[1] }",
		"function f(x) { x[¦] }",
		"function f(x) { x[1¦; }",
		"function f(x) { x(1¦; }",
		"function f(x) { x(¦, 1) }",
		"function f(x) { x(1 ¦2) }",
		"function f(x) { new ¦-x }",
		"function f(x) { (x)¦: x }",
		"function f(x) { return x\n¦=> 1 }",
		String.raw`function f(x) { ¦r\u0065turn x }`,
		String.raw`function f(x) { return ¦typ\u0065of x }`,
		String.raw`function f(x) { return ¦n\u0065w x }`,
		String.raw`function f(x) { ¦v\u0061r y }`,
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
		"function f(x) { y = ¦}",
		"function f(x) { ¦let + 1 }",
		"function f(x) { let ¦let = 1 }",
		"function f(x) { const y¦; }",
		"function f(x) { const y = 1, z¦; }",
		"function f(x) { var ¦; }",
		"function f(x) { var y = 1 ¦z }",
		"function f(x) { let ¦eval = 1 }",
		"function f(x) { { x ¦",
		"function f() {}\nfunction ¦f() {}",
	])("%s", (marked) => {
		expect(rejected(marked)).toEqual({ kind: "syntax", start: marked.indexOf("¦") });
		expect(controlAccepts(marked)).toBe(false);
	});
});

describe("a declaration of a name that has one", () => {
	test.for([
		"function f(x) { let ¦x }",
		"function f() { let x; let ¦x }",
		"function f() { let x, ¦x }",
		"function f() { let x; const ¦x = 1 }",
		"function f() { let x; var ¦x }",
		"function f() { var x; let ¦x }",
		"function f() { { let x; { var ¦x } } }",
		"function f() { { { var x } let ¦x } }",
		"function f(x) { { var x; let ¦x } }",
		"function f() { let x; { { var ¦x } } }",
		"function f() { { { var x } } let ¦x }",
	])("is a syntax error in %s", (marked) => {
		expect(rejected(marked)).toEqual({ kind: "syntax", start: marked.indexOf("¦") });
		expect(controlAccepts(marked)).toBe(false);
	});

	test.for([
		"function f(x) { var x; var x }",
		"function f(x) { { let x; { let x } } { let x } }",
		"function f() { { var x } { let x } var x }",
		"function f() { { let x } { var x } }",
		"function f() { { { var x } } { let x } }",
		"function f() { let f; { var g } }\nfunction g() { let x, f }",
	])("is fine in %s", (source) => {
		expect(parseProgram(source, MODULE)).not.toBeInstanceOf(Rejection);
		expect(controlAccepts(source)).toBe(true);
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
		"function f(let) { let x }",
		"function f(let) { let\nx }",
		"function f(let) { let of = 1 }",
		"function f(let) { let async; async }",
	])("starts one in %j", (source) => {
		const [{ body }] = parsed(source, SLOPPY).functions as [ParsedFunction];
		expect(body[Header.locals]).toBe(2);
	});

	test.for([
		"function f(let) { let ¦[x] = 'a' }",
		"function f(let) { let\n¦{ x } = 1 }",
		"function f(using) { ¦using x = null }",
		"function f(using) { ¦using of = null }",
	])("starts one that is unsupported in %j", (marked) => {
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
	/** By how it is called: what opens and closes one level of code around `x`. */
	const LEVELS = {
		parentheses: ["(", ")"],
		"negated parentheses": ["!(", ")"],
		"operands of every precedence": ["x = x | x ^ x & x == x < x << x + x * x ** (", ")"],
		keys: ["x[", "]"],
		arguments: ["x(", ")"],
		"arguments of methods": ["x.y(", ")"],
		"arguments of the arguments of a constructor": ["new x(", ")", 2],
		constructors: ["new ", ""],
		blocks: ["{", "}"],
	} as const satisfies Readonly<
		Record<string, readonly [open: string, close: string, levels?: number]>
	>;
	type Level = keyof typeof LEVELS;
	const levels = Object.keys(LEVELS) as Array<Level>;

	function nested(level: Level, depth: number): string {
		const [open, close, count = 1]: readonly [string, string, number?] = LEVELS[level];
		const times = depth / count;
		return `function f(x) { ${open.repeat(times)}x${close.repeat(times)} }`;
	}

	test("to the limit fits the stack of a Node main thread before V8 optimizes the parser", () => {
		const parser = new URL("../../src/compiler/frontend/parser.ts", import.meta.url);
		const script = `
			import { parseProgram } from ${JSON.stringify(parser.href)};
			for (const source of ${JSON.stringify(levels.map((level) => nested(level, MAX_NESTING)))}) {
				const result = parseProgram(source, { goal: "module" });
				if (result instanceof Error) throw result;
			}
		`;
		const flags = ["--no-opt", "--no-maglev", "--input-type=module"];
		const { status, stderr } = spawnSync(process.execPath, [...flags, "--eval", script], {
			encoding: "utf8",
			env: { ...process.env, NODE_OPTIONS: "" },
		});
		expect(status, stderr).toBe(0);
	});

	test.for(levels)("of %s has a limit", (level) => {
		expect(parseProgram(nested(level, MAX_NESTING), MODULE)).not.toBeInstanceOf(
			Rejection,
		);
		expect(parseProgram(nested(level, MAX_NESTING + 2), MODULE)).toMatchObject({
			kind: "limit",
		});
	});

	test("is rejected where it goes over the limit", () => {
		const source = nested("parentheses", MAX_NESTING + 1);
		expect(parseProgram(source, MODULE)).toMatchObject({
			kind: "limit",
			start: source.lastIndexOf("("),
		});
	});

	test.for(levels)("of %s counts what is open, not what came before", (level) => {
		const functions = Array.from({ length: 3 }, () => nested(level, MAX_NESTING));
		expect(parseProgram(functions.join("\n"), SLOPPY)).not.toBeInstanceOf(Rejection);
	});

	test.for([
		["!", ""],
		["typeof ", ""],
		["void ", ""],
		["x ** ", ""],
		["x + ", ""],
		["x = ", ""],
		["x.y += ", ""],
		["", ".y"],
		["", "[0]"],
		["", "()"],
	] as const)("has no limit for a chain of %j around %j", ([before, after]) => {
		const source = `function f(x) { return ${before.repeat(10_000)}x${after.repeat(10_000)} }`;
		expect(parseProgram(source, MODULE)).not.toBeInstanceOf(Rejection);
	});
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
		'function f(x) { "use strict"; ¦eval = x }',
		'function f(x) { "use strict"; var ¦eval }',
	])("%s", (marked) => {
		expect(rejected(marked, SLOPPY)).toEqual({
			kind: "syntax",
			start: marked.indexOf("¦"),
		});
		expect(controlAccepts(marked, SLOPPY)).toBe(false);
	});
});
