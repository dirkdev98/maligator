import { spawnSync } from "node:child_process";
import { Script } from "node:vm";
import { describe, expect, test } from "vitest";
import { engineAccepts } from "../../scripts/fuzz/engine-verdict.ts";
import {
	BodyReader,
	detach,
	Header,
	OperandKind,
	OPERATIONS,
} from "../../src/compiler/frontend/hir.ts";
import type { FunctionHir } from "../../src/compiler/frontend/hir.ts";
import { NameTable } from "../../src/compiler/frontend/names.ts";
import { parseProgram } from "../../src/compiler/frontend/parser.ts";
import type { ParsedFunction } from "../../src/compiler/frontend/parser.ts";
import { printHir } from "../../src/compiler/frontend/print-hir.ts";
import { Rejection } from "../../src/compiler/frontend/rejection.ts";
import { NESTED_EXPRESSIONS } from "./frontend-nesting.ts";
import { MODULE, parsed, SLOPPY } from "./frontend-testing.ts";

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

/**
 * For each use of a binding in the only function of `source`, declarations included: which of
 * those uses, in their order, is the first one of the same binding.
 */
function firstUses(source: string): Array<number> {
	const { names, functions } = parsed(source, SLOPPY);
	const reader = new BodyReader(functions[0]!.body, names);
	const slots: Array<number> = [];
	while (reader.next()) {
		const kind = OPERATIONS[reader.op]!.operand;
		if (kind === OperandKind.local || kind === OperandKind.binding)
			slots.push(reader.operand);
	}
	return slots.map((slot) => slots.indexOf(slot));
}

test("a name in a block is the declaration that is in force there", () => {
	expect(
		firstUses("function f(x) { { x; { x = 1 } let x = 2; { x } } { x } return x }"),
	).toEqual([0, 0, 0, 0, 4, 4]);
});

test("a name in a `for` is the declaration in its head or its body", () => {
	expect(
		firstUses(
			"function f(x) { for (let x = 1; x; x) { x; let x = 2 } x; for (x; x; x) x }",
		),
	).toEqual([0, 0, 0, 3, 3, 5, 5, 5, 5, 5]);
});

test("a name that the function doesn't declare is the same one for all its uses", () => {
	expect(
		firstUses(
			"function f(x) { y; { y = z; let x = 1; x } { let y = 2; y } { { y } } z; y }",
		),
	).toEqual([0, 1, 0, 3, 3, 5, 5, 0, 1, 0]);
});

test("each use of an outer name is printed with its slot and its name", () => {
	const [text] = printed("function f() { y(typeof z); (y) = z; z++ }");
	expect(text!.split("\n").slice(1)).toEqual([
		"0 CalleeBinding -1=y @15",
		"1 ProbeBinding -2=z @24",
		"2 TypeOf @17",
		"3 Call 1 @15",
		"4 Drop @15",
		"5 BindingTarget -1=y @29",
		"6 ReadBinding -2=z @34",
		"7 BindingName @29",
		"8 SetBinding -1=y @28",
		"9 Drop @28",
		"10 ReadBinding -2=z @37",
		"11 PostfixUpdate 1 @37",
		"12 UpdateBinding -2=z @37",
		"13 Drop @37",
	]);
});

test("a function in another one is printed where it is made, after what it uses", () => {
	const [text] = printed(
		"function f(x) { function g() { return x + h(y) } return (y) => x + y }",
	);
	expect(text!.split("\n").slice(1)).toEqual([
		"0 Link 0=x @38",
		"1 Link -1=h @42",
		"2 Link -2=y @44",
		"3 Function 0 @16",
		"4 DeclareFunction 1=g @16",
		"5 Link 0=x @63",
		"6 Function 1 @56",
		"7 Return @49",
	]);
});

test("the start of a region is printed with where it ends", () => {
	const [text] = printed("function f(x) { x: { if (x) break x } }");
	expect(text!.split("\n")).toEqual(
		expect.arrayContaining(["1 Label to 7 @16", "7 EndLabel @16"]),
	);
});

test("a function has the same body whatever surrounds it, but for the names of the table", () => {
	const sources = [
		'function first(a) { return a + "one" }',
		'function second(a, b) { "two"; return a * 1.5 - b * 2.5 }',
		"function third(b) { return typeof b + 1n + another }",
		"function fourth() { other = first(second, other) }",
		"function fifth(a) { let b = () => a + third; return (c) => () => b(c, fifth) }",
	];
	const detached = (source: string) => {
		const { names, functions } = parsed(source);
		const withInner = ({
			body,
			functions: inner,
		}: FunctionHir): ReadonlyArray<unknown> => [
			detach(body, names),
			...inner.map(withInner),
		];
		return functions.map(withInner);
	};
	expect(detached(sources.join("\n"))).toEqual(sources.flatMap(detached));
});

test("with the names of the version before, only a function that changed has another body", () => {
	const bodies = (first: string, names = new NameTable(0)) => {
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

function printedProgram(source: string, options = MODULE): string {
	const { names, functions, program } = parsed(source, options);
	const pending: Array<FunctionHir> = [program, ...functions];
	const bodies: Array<string> = [];
	while (pending.length > 0) {
		const written = pending.pop()!;
		bodies.push(printHir(written.body, names));
		pending.push(...written.functions);
	}
	return bodies.join("\n");
}

describe("prints supported source forms", () => {
	test.for([
		["const x = 1", "InitializeBinding 0=x @6"],
		["async function f() {}", "strict async function f()"],
		["function *f() {}", "strict function* f()"],
		["function f({ x }) {}", "ObjectPattern @13"],
		["function f([x]) {}", "ArrayPattern 0 @11"],
		["function f() { return arguments }", "ReadBinding 0=arguments @22"],
		["function f(x) { x.a(arguments, y); { arguments } }", "ReadBinding 1=arguments @20"],
		[
			"function f(x) { typeof arguments }\nfunction g() { arguments }",
			"ProbeBinding 1=arguments @23",
		],
		[
			"function f() { return __maligator_bytes('AAAA') }",
			"CalleeBinding -1=__maligator_bytes @22",
		],
		[
			"function f() { return __maligator_json('{}') }",
			"CalleeBinding -1=__maligator_json @22",
		],
		[
			"function f() { return __maligator_asset('x') }",
			"CalleeBinding -1=__maligator_asset @22",
		],
		["function f() { return __ffi_12() }", "CalleeBinding -1=__ffi_12 @22"],
		["function f(x) { return ({ x }) => 1 }", "ObjectPattern @3"],
		["function f(x) { return ([x]) => 1 }", "ArrayPattern 0 @1"],
		["function f(async) { return async x => x }", "strict async arrow (x)"],
		["function f(async) { return async() => 1 }", "strict async arrow ()"],
		["function f(x) { return async function () {} }", "strict async function ()"],
		["function f(x) { async function g() {} }", "strict async function g()"],
		["function f(x) { return function* () {} }", "strict function* ()"],
		["function f(x) { function *g() {} }", "strict function* g()"],
		["function f(x) { return function ({ x }) {} }", "ObjectPattern @12"],
		["function f(x) { return () => arguments }", "Link 1=arguments @29"],
		["function f(x) { function g() { return () => arguments } }", "Link 0=arguments @28"],
		["function f(x) { return () => { this } }", "This @8"],
		["function f(x) { return () => new.target }", "NewTarget 0 @6"],
		["function f(x) { new.target }", "NewTarget 0 @16"],
		["function f(x) { return this }", "This @23"],
		["function f(x) { let { y } = x }", "InitializeBinding 1=y @22"],
		["function f(x) { var y, [z] = x }", "InitializeBinding 2=z @24"],
		["function f(x) { switch (x) {} }", "EndSwitch @16"],
		["function f(x) { if (x) { try {} finally {} } }", "Finally to 4 @25"],
		["function f(x) { while (x) debugger; }", "WhileBody to 3 @16\n3 EndWhile @16"],
		["function f(x) { for (var y in x); }", "ForIn to 3 @16"],
		["function f(x) { for (const y of x); }", "LoopTdz 2=y @32"],
		["function f(x) { for (x of x); }", "WriteBinding 0=x @21"],
		["function f(x) { for (x.y in x); }", 'SetNamed "y" @21'],
		["function f(x) { for (let [y] = x; ; ); }", "InitializeBinding 1=y @26"],
		["function f(x) { ({ y: x().z } = x) }", 'NamedTarget "z" @26'],
		["function f(x) { return { y: { z = 1 } = x } }", "ObjectField to 16 @25"],
	] as const)("%s", ([source, expected]) => {
		expect(printedProgram(source)).toContain(expected);
	});

	test.for([
		["function f(eval) { return eval(1) }", "CalleeBinding 0=eval @26"],
		["function f() { return delete arguments }", "DeleteBinding 0=arguments @22"],
		["function f() { arguments = arguments }", "WriteBinding 0=arguments @15"],
		["function f() { function arguments() {} }", "DeclareFunction 0=arguments @15"],
		["function f() { return function arguments() {} }", "function arguments()"],
		["function f() { { function g() {} } }", "DeclareFunction 0=g @17"],
		["function f(x) { if (x) function g() {} }", "DeclareFunction 1=g @23"],
		["function f() { g: function g() {} }", 'LabelName "g" @15'],
		["function f() { var arguments = 1 }", "InitializeBinding 0=arguments @19"],
		["function f(x) { x() = 1 }", "CallAssignment to 4 @16"],
		["function f(x) { x()++ }", "CallUpdate 1 @16"],
		["function f(x) { --x(); }", "CallUpdate 2 @18"],
	] as const)("%s in a sloppy script", ([source, expected]) => {
		expect(printedProgram(source, SLOPPY)).toContain(expected);
	});

	test("rejects a lexical for-in initializer containing a concise arrow", () => {
		const marked = "function f(x) { for (let y ¦= () => x in x; ; ); }";
		expect(rejected(marked)).toEqual({ kind: "syntax", start: 27 });
		expect(() => new Script(marked.replace("¦", ""))).toThrow(SyntaxError);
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
		"function f(x) { ({ x ¦= 1 }) }",
		"function f(x) { x + 1 ¦= 2 }",
		"function f(x) { -x ¦= 2 }",
		"function f(x) { x++ ¦= 2 }",
		"function f(x) { (x = 1) ¦= 2 }",
		"function f(x) { new x ¦+= 2 }",
		"function f(x) { x() ¦&&= 2 }",
		"function f(x) { 1¦++ }",
		"function f(x) { x++¦++ }",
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
		"function f(x) { return x ?? 1 ¦|| 2 }",
		"function f(x) { return x ?? 1 ¦&& 2 }",
		"function f(x) { return x || 1 ¦?? 2 }",
		"function f(x) { return x || 1 && 2 ¦?? 2 }",
		"function f(x) { return x ? 1¦; }",
		"function f(x) { return x ? 1¦, 2 : 3 }",
		"function f(x) { x ? 1 : 2 ¦= 3 }",
		"function f(x) { x || 1 ¦= 3 }",
		"function f(x) { x, 1 ¦= 3 }",
		"function f(x) { x, ¦; }",
		"function f(x) { x?.y ¦= 1 }",
		"function f(x) { x?.y ¦&&= 1 }",
		"function f(x) { x?.y¦++ }",
		"function f(x) { --¦x?.y }",
		"function f(x) { (x?.y) ¦= 1 }",
		"function f(x) { x?.() ¦= 1 }",
		"function f(x) { new x¦?.y() }",
		"function f(x) { x?.¦`` }",
		"function f(x) { x?.y¦`` }",
		"function f(x) { x?.¦.y }",
		"function f(x) { if ¦x; }",
		"function f(x) { if (¦) x; }",
		"function f(x) { if (x) ¦}",
		"function f(x) { if (x) x; else ¦}",
		"function f(x) { if (x) x ¦else x }",
		"function f(x) { ¦else x }",
		"function f(x) { while (x¦; ) x }",
		"function f(x) { do x ¦while (x) }",
		"function f(x) { do x; ¦x }",
		"function f(x) { for (x¦) x }",
		"function f(x) { for (;;¦; ) x }",
		"function f(x) { for (const y¦; ; ) x }",
		"function f(x) { for (x = 1, y ¦2; ; ) x }",
		"function f(x) { ¦break }",
		"function f(x) { ¦continue }",
		"function f(x) { if (x) ¦break }",
		"function f(x) { y: { ¦break } }",
		"function f(x) { while (x); ¦break }",
		"function f(x) { while (x) break ¦y }",
		"function f(x) { while (x) continue ¦y }",
		"function f(x) { y: x; while (x) break ¦y }",
		"function f(x) { y: { while (x) continue ¦y } }",
		"function f(x) { y: { ¦y: x } }",
		"function f(x) { y: z: ¦y: x }",
		"function f(x) { y: ¦}",
		"function f(x) { ¦throw\nx }",
		"function f(x) { throw¦; }",
		"function f(x) { if (x) ¦const y = 1 }",
		"function f(x) { while (x) ¦class y {} }",
		"function f(x) { y: ¦let z }",
		"function f(x) { for (; ; ) ¦let [y] = x }",
		String.raw`function f(x) { ¦\u0069f (x); }`,
		String.raw`function f(x) { if (x); ¦els\u0065 x }`,
		"function f(x) { return x\n¦=> 1 }",
		"function f(x) { return (x)\n¦=> 1 }",
		"function f(x) { return x => ¦}",
		"function f(x) { return x => {¦",
		"function f(x) { return x => {} ¦+ 1 }",
		"function f(x) { return x => {}¦() }",
		"function f(x) { x => {} ¦x }",
		"function f(x) { return x + x ¦=> 1 }",
		"function f(x) { return x + (x) ¦=> 1 }",
		"function f(x) { return x || x ¦=> 1 }",
		"function f(x) { return -x ¦=> 1 }",
		"function f(x) { return new x ¦=> 1 }",
		"function f(x) { return x.y ¦=> 1 }",
		"function f(x) { return x?.y ¦=> 1 }",
		"function f(x) { return 1 ¦=> 1 }",
		"function f(x) { return (¦); }",
		"function f(x) { return (x,¦) }",
		"function f(x) { return (x, ¦x) => 1 }",
		"function f(x) { return (¦eval) => 1 }",
		"function f(x) { return ¦arguments => 1 }",
		"function f(x) { (x => x) ¦= 1 }",
		"function f(x) { (function () {}) ¦= 1 }",
		"function f(x) { (x => x)¦++ }",
		"function f(x) { function ¦() {} }",
		"function f(x) { function ¦eval() {} }",
		"function f(x) { return function ¦arguments() {} }",
		"function f(x) { return function (x, ¦x) {} }",
		"function f(x) { function g() {}¦.x }",
		"function f(x) { if (x) ¦function g() {} }",
		"function f(x) { while (x) ¦function g() {} }",
		"function f(x) { y: ¦function g() {} }",
		"function f(x) { while (x) { () => { ¦break } } }",
		"function f(x) { y: { () => { break ¦y } } }",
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
		"function f(x) { return arguments + ¦}",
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
		const accepted = engineAccepts("module", marked.replace("¦", ""));
		if (accepted !== undefined) expect(accepted).toBe(false);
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
		"function f() { for (let x, ¦x; ; ); }",
		"function f() { for (let x; ; ) var ¦x }",
		"function f() { for (let x; ; ) { var ¦x } }",
		"function f() { let x; function ¦x() {} }",
		"function f() { function x() {} let ¦x }",
		"function f() { { function x() {} function ¦x() {} } }",
		"function f() { { function x() {} var ¦x } }",
		"function f() { { var x; function ¦x() {} } }",
		"function f() { return (x) => { let ¦x } }",
		"function f() { return function (x) { let ¦x } }",
		"function f() { return () => { let x; let ¦x } }",
	])("is a syntax error in %s", (marked) => {
		expect(rejected(marked)).toEqual({ kind: "syntax", start: marked.indexOf("¦") });
		const accepted = engineAccepts("module", marked.replace("¦", ""));
		if (accepted !== undefined) expect(accepted).toBe(false);
	});

	test.for([
		"function f(x) { var x; var x }",
		"function f(x) { { let x; { let x } } { let x } }",
		"function f() { { var x } { let x } var x }",
		"function f() { { let x } { var x } }",
		"function f() { { { var x } } { let x } }",
		"function f() { let f; { var g } }\nfunction g() { let x, f }",
		"function f(x) { for (let x; ; ) { let x } for (const x = 1; ; ); }",
		"function f(x) { for (var x; ; ); for (var x; ; ) var x }",
		"function f(x) { x: x; x: { y: x } y: x }",
		"function f(x) { x: { () => { x: x } } }",
		"function f(x) { var x; function x() {} var x; function x() {} }",
		"function f() { let x; return (x) => { var x; { let x } } }",
		"function f() { { let x; () => { var x } } }",
		"function f() { function x(x) { var x } function y() { let y } }",
		"function f() { const x = function x() { let x }; { function x() {} } }",
	])("is fine in %s", (source) => {
		expect(parseProgram(source, MODULE)).not.toBeInstanceOf(Rejection);
		const accepted = engineAccepts("module", source);
		if (accepted !== undefined) expect(accepted).toBe(true);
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
		"function f(let, x) { if (x) let\nx }",
		"function f(let, x) { if (x) let\n{ x } }",
		"function f(let, x) { while (x) let; for (let = x; let; let++); }",
		"function f(let) { let: while (let) break let }",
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
		["function f(let) { let [x] = 'a' }", "InitializeBinding 1=x @23"],
		["function f(let) { let\n{ x } = 1 }", "InitializeBinding 1=x @24"],
		["function f(using) { using x = null }", "InitializeBinding 1=x @26"],
		["function f(using) { using of = null }", "InitializeBinding 1=of @26"],
	] as const)("starts one in %j", ([source, expected]) => {
		expect(printedProgram(source, SLOPPY)).toContain(expected);
	});

	test.for([
		"function f(let, x) { if (x) ¦let y }",
		"function f(let, x) { if (x) ¦let {} }",
		"function f(let, x) { if (x) ¦let\n[x] = x }",
	])("starts none as a part of another statement in %j", (marked) => {
		expect(rejected(marked, SLOPPY)).toEqual({
			kind: "syntax",
			start: marked.indexOf("¦"),
		});
		expect(() => new Script(marked.replace("¦", ""))).toThrow(
			"Lexical declaration cannot appear in a single-statement context",
		);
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
	/** By how it is called: what opens and closes a level around `x`, with its index for a `#`. */
	const LEVELS = {
		...NESTED_EXPRESSIONS,
		blocks: ["{", "}"],
		branches: ["if (x) ", ""],
		"branches with a block": ["if (x) {", "}"],
		"else branches": ["if (x); else do ", "; while (x)", 2],
		loops: ["for (;;) while (x) do ", "; while (x)", 3],
		"loops with a label": ["y#: for (;;) {", "}", 2],
		"function declarations": ["function g#(x) { ", " }", 2],
		"function expressions": ["(function (x) { ", " })", 2],
		"arrow functions": ["x => ", "", 2],
		"arrow functions with a block": ["x => { ", " }", 2],
		"arrow functions as arguments": ["x((x) => ", ")", 2],
	} as const satisfies Readonly<
		Record<string, readonly [open: string, close: string, levels?: number]>
	>;
	type Level = keyof typeof LEVELS;
	const levels = Object.keys(LEVELS) as Array<Level>;
	const expressions = Object.keys(NESTED_EXPRESSIONS) as Array<
		keyof typeof NESTED_EXPRESSIONS
	>;
	const statements = levels.filter((level) => !Object.hasOwn(NESTED_EXPRESSIONS, level));

	function nested(level: Level, depth: number): string {
		const [open, close, count = 1]: readonly [string, string, number?] = LEVELS[level];
		const times = Math.floor(depth / count);
		const opened = Array.from({ length: times }, (_, index) =>
			open.replace("#", String(index)),
		);
		return `function f(x) { ${opened.join("")}x${close.repeat(times)} }`;
	}

	test("expression and function nesting fits a cold main thread with 656 KB of stack", () => {
		const [names, parser, verification] = ["names", "parser", "verify-hir"].map(
			(name) => new URL(`../../src/compiler/frontend/${name}.ts`, import.meta.url).href,
		);
		const arrow = "item(item => { while (item) { return ";
		const cold = `function entry(item) { return ${arrow.repeat(1_250)}item${"; } })".repeat(1_250)}; }`;
		const script = `
			import { NameTable } from ${JSON.stringify(names)};
			import { parseProgram } from ${JSON.stringify(parser)};
			import { verifyFunction } from ${JSON.stringify(verification)};
			for (const source of ${JSON.stringify([
				...statements.map((level) => nested(level, 500)),
				...expressions.map((level) => nested(level, 5_001)),
				cold,
			])}) {
				const result = parseProgram(source, { goal: "module", names: new NameTable(0) });
				if (result instanceof Error) throw result;
				for (const written of result.functions) verifyFunction(written, result.names);
			}
		`;
		// Node has 984 KB by default, of which the caller of the parser needs some as well.
		const flags = ["--stack-size=656", "--no-opt", "--no-maglev", "--input-type=module"];
		const { status, stderr } = spawnSync(process.execPath, flags, {
			input: script,
			encoding: "utf8",
			env: { ...process.env, NODE_OPTIONS: "" },
		});
		expect(status, stderr).toBe(0);
	});

	test.for(levels)("of %s can complete and start again", (level) => {
		const functions = Array.from({ length: 3 }, () => nested(level, 500));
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
		["x || ", ""],
		["x && ", ""],
		["x ?? ", ""],
		["!x || ", ""],
		["x &&= ", ""],
		["x, ", ""],
		["", "?.y"],
		["", "?.()"],
	] as const)("has no limit for a chain of %j around %j", ([before, after]) => {
		const source = `function f(x) { return ${before.repeat(10_000)}x${after.repeat(10_000)} }`;
		expect(parseProgram(source, MODULE)).not.toBeInstanceOf(Rejection);
	});
});

describe("`in` outside the first part of a `for` head", () => {
	test.for([
		"for ((x in x); ; );",
		"for (x[x in x]; ; );",
		"for (x(x in x); ; );",
		"for (let y = x ? x in x : x; ; );",
		"for (; x in x; x in x) x in x;",
		"while (x in x);",
	])("is an operator in %s", (body) => {
		expect(parseProgram(`function f(x) { ${body} }`, MODULE)).not.toBeInstanceOf(
			Rejection,
		);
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
		'function f() { function ¦eval() { "use strict" } }',
		'function f() { return function ¦eval() { "use strict" } }',
		'function f() { return function (x, ¦x) { "use strict" } }',
		'function f() { return (¦eval) => { "use strict" } }',
		'function f() { "use strict"; return (¦yield) => 1 }',
		'function f() { "use strict"; { () => { return ¦010 } } }',
	])("%s", (marked) => {
		expect(rejected(marked, SLOPPY)).toEqual({
			kind: "syntax",
			start: marked.indexOf("¦"),
		});
		expect(engineAccepts("sloppy", marked.replace("¦", ""))).toBe(false);
	});
});

// V8 accepts these call targets and defers the error until execution.
test.for(["function f(x) { x() ¦= 2 }", "function f(x) { x()¦-- }"])(
	"rejects a strict call target at its operator: %s",
	(marked) => {
		expect(rejected(marked)).toEqual({ kind: "syntax", start: marked.indexOf("¦") });
	},
);
