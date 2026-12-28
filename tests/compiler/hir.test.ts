import { Worker } from "node:worker_threads";
import { describe, expect, test } from "vitest";
import {
	attach,
	BodyFlag,
	BodyReader,
	detach,
	encode,
	Header,
	HirOp,
	isControlFlow,
	LocalKind,
	MAX_OPERAND,
	NameTableError,
	OperandKind,
	OPERATIONS,
	OuterFlag,
	popsOf,
	verifyLayout,
	withOperations,
} from "../../src/compiler/frontend/hir.ts";
import type { FunctionHir, Operation } from "../../src/compiler/frontend/hir.ts";
import { lowerFunction } from "../../src/compiler/frontend/lower.ts";
import { lowerModule } from "../../src/compiler/frontend/module.ts";
import { NameTable } from "../../src/compiler/frontend/names.ts";
import { printHir } from "../../src/compiler/frontend/print-hir.ts";
import { verifyFunction, verifyHir } from "../../src/compiler/frontend/verify-hir.ts";
import {
	addConstant,
	addLocal,
	addOuter,
	assignLocal,
	beginBody,
	closeRegion,
	describeOuter,
	emit,
	limit,
	mentionOuter,
	nameIndex,
	nameText,
	newWriter,
	openRegion,
	sealBody,
	settle,
	takeBack,
	turnRegion,
} from "../../src/compiler/frontend/writer.ts";
import type { BodyWriter } from "../../src/compiler/frontend/writer.ts";
import { GLOBAL_MODULE_TARGET } from "../../src/compiler/module-names.ts";
import { VerificationError } from "../../src/compiler/verify-ssa.ts";
import { loweredModule, lowered, MODULE, parsed } from "./lowering-testing.ts";

/** A writer in a function `f` that has no operations yet, at offset 0. */
function writerOfF(): { names: NameTable; writer: BodyWriter } {
	const names = new NameTable(0);
	const writer = newWriter(names);
	beginBody(writer, names.intern("f"), 0);
	return { names, writer };
}

const FACTS = { flags: 0, parameters: 0, functions: 0, entry: 0, end: 100 };

test.for([
	["x=>a+b+([c]=d)", false],
	["x=>a&&b&&([c]=d)", false],
	['x=>a+b+module.require("x")', true],
] as const)("the arrow entry in %s starts at the left operand", ([source, commonJS]) => {
	const {
		program: { functions },
	} = parsed(source, { ...MODULE, goal: commonJS ? "script" : "module", commonJS });
	expect(functions[0]!.body[Header.entry]).toBe(3);
});

test.for(['foo(module.require("x"))', 'function f(){ return 1 + module.require("x") }'])(
	"a restored CommonJS require can open above an existing value in %s",
	(source) => {
		expect(() =>
			lowerModule("f.cjs", "dependency", source, { commonJS: [] }, { isRestored: true }),
		).not.toThrow();
	},
);

test("a restored empty CommonJS wrapper has a zero-width entry and parameters", () => {
	expect(() =>
		lowerModule("f.cjs", "dependency", "", { commonJS: [] }, { isRestored: true }),
	).not.toThrow();
});

test("a restored dynamic import literal can contain an unpaired surrogate", () => {
	const source = String.raw`function f(){ return import("\ud800") }`;
	expect(() =>
		lowerModule("f.mjs", "dependency", source, {}, { isRestored: true }),
	).not.toThrow();
});

test("a field span can cross the inline operand boundary", () => {
	const source = `class X { x${" ".repeat(8388606)}; }`;
	const { program, names } = parsed(source);
	const reader = new BodyReader(program.body, names);
	while (reader.next() && reader.op !== HirOp.Field);
	expect([reader.op, reader.position, reader.operand]).toEqual([
		HirOp.Field,
		10,
		8_388_608,
	]);
	expect(() => verifyFunction(program, names)).not.toThrow();
});

test("verifying sibling functions is independent of the host argument count", () => {
	const { names, writer } = writerOfF();
	const child = { body: sealBody(writer, FACTS), functions: [] };
	const count = 150_000;
	for (let index = 0; index < count; index++) {
		emit(writer, HirOp.Function, index, 1);
		emit(writer, HirOp.Drop, 0, 1);
	}
	const body = sealBody(writer, { ...FACTS, functions: count });
	const functions = Array.from({ length: count }, () => child);
	expect(() => verifyFunction({ body, functions }, names)).not.toThrow();
});

test.for([
	[
		"dynamic import with excess arguments",
		0,
		[
			[HirOp.SmallInt, 9],
			[HirOp.SmallInt, 8],
			[HirOp.SmallInt, 7],
			[HirOp.SmallInt, 6],
			[HirOp.DynamicImport, 2],
			[HirOp.Add],
			[HirOp.Return],
		],
	],
	[
		"an array hole in an object pattern",
		0,
		[
			[HirOp.Pattern, 3],
			[HirOp.ObjectPattern],
			[HirOp.PatternHole],
			[HirOp.PatternSource, 2],
			[HirOp.Null],
			[HirOp.EndPattern],
			[HirOp.Drop],
		],
	],
	[
		"an object key in an array pattern",
		0,
		[
			[HirOp.Pattern, 3],
			[HirOp.ArrayPattern],
			[HirOp.PatternKey],
			[HirOp.PatternSource, 2],
			[HirOp.Null],
			[HirOp.EndPattern],
			[HirOp.Drop],
		],
	],
	[
		"a class without a constructor",
		0,
		[[HirOp.Class, 2], [HirOp.ClassBody], [HirOp.EndClass], [HirOp.Return]],
	],
	[
		"a regular array passed as super arguments",
		0,
		[
			[HirOp.Null],
			[HirOp.Null],
			[HirOp.Array, 1],
			[HirOp.EndArray],
			[HirOp.InheritedSuperCall],
			[HirOp.Return],
		],
	],
	[
		"resource registration without a binding",
		BodyFlag.resources,
		[[HirOp.Null], [HirOp.Using, 3], [HirOp.Drop], [HirOp.EndDisposal]],
	],
	[
		"async iteration inside a synchronous function",
		0,
		[
			[HirOp.ForAwaitOf, 1],
			[HirOp.LoopObject, 2],
			[HirOp.Null],
			[HirOp.LoopBody, 1],
			[HirOp.EndIteration],
		],
	],
	[
		"an empty logical right branch",
		0,
		[
			[HirOp.SmallInt, 1],
			[HirOp.SmallInt, 2],
			[HirOp.And, 1],
			[HirOp.EndLogical],
			[HirOp.Return],
		],
	],
	[
		"an empty conditional first arm",
		0,
		[
			[HirOp.Null],
			[HirOp.Null],
			[HirOp.Choose, 1],
			[HirOp.Otherwise, 2],
			[HirOp.Null],
			[HirOp.EndChoose],
			[HirOp.Return],
		],
	],
	["an empty body requiring a formal parameter prologue", BodyFlag.parameterDefaults, []],
] as const)("verification rejects %s", ([, flags, operations]) => {
	const { names, writer } = writerOfF();
	for (const [op, operand = 0] of operations) emit(writer, op, operand, 1);
	const body = sealBody(writer, { ...FACTS, flags });
	expect(() => verifyHir(body, names)).toThrow(VerificationError);
});

test("an outer slot has its first use within the function", () => {
	const { names, writer } = writerOfF();
	describeOuter(writer, addOuter(writer, names.intern("o"), 1), 12345, 0);
	expect(() => verifyHir(sealBody(writer, FACTS), names)).toThrow(VerificationError);
});

test("an outer mention refers to a name in its body", () => {
	const { names, writer } = writerOfF();
	mentionOuter(writer, names.intern("p"), 0);
	const body = Int32Array.from(sealBody(writer, FACTS));
	const reader = new BodyReader(body, names);
	body[reader.outers] = body[Header.names]! << 3;
	expect(() => verifyHir(body, names)).toThrow(VerificationError);
});

test("a trailing link without a function fails verification", () => {
	const { names, writer } = writerOfF();
	emit(writer, HirOp.Link, addOuter(writer, names.intern("p"), 1), 1);
	expect(() => verifyHir(sealBody(writer, FACTS), names)).toThrow(VerificationError);
});

test.for([
	["two successive peaks", [HirOp.Null, HirOp.Null]],
	["a peak produced by one operation that pushes twice", [HirOp.SuperTarget]],
] as const)("taking back %s restores the earlier maximum stack height", ([, ops]) => {
	const { writer } = writerOfF();
	for (const op of ops) emit(writer, op, 0, 1);
	for (const _ of ops) takeBack(writer);
	expect(sealBody(writer, FACTS)[Header.stack]).toBe(0);
});

test("attaching a detached body rejects a missing name even in a sparse array", () => {
	const { names, writer } = writerOfF();
	const detached = detach(sealBody(writer, FACTS), names);
	expect(() =>
		attach({ ...detached, names: Array<string>(1) }, new NameTable(0)),
	).toThrow(VerificationError);
});

test("narrow and wide operands decode at the same logical program counters", () => {
	const { names, writer } = writerOfF();
	const operands = [
		-2_147_483_648, -8_388_608, -1, 0, 8_388_607, 8_388_608, 2_147_483_647,
	];
	for (const operand of operands) emit(writer, HirOp.SmallInt, operand, 1);
	const other = new NameTable(0);
	const reader = new BodyReader(
		attach(detach(sealBody(writer, FACTS), names), other),
		other,
	);
	expect(
		operands.map(() => reader.next() && [reader.op, reader.operand, reader.position]),
	).toEqual(operands.map((operand) => [HirOp.SmallInt, operand, 1]));
	reader.seek(5);
	expect([reader.pc, reader.operand]).toEqual([5, 8_388_608]);
});

test("backpatching an operand to its inline form removes its wide entry", () => {
	const { names, writer } = writerOfF();
	emit(writer, HirOp.SmallInt, 8_388_608, 1);
	expect(settle(writer, 0, 23)).toBe(8_388_608);
	emit(writer, HirOp.Return, 0, 1);
	const body = sealBody(writer, FACTS);
	expect(() => verifyHir(body, names)).not.toThrow();
	const reader = new BodyReader(body, names);
	expect([reader.next(), reader.operand]).toEqual([true, 23]);
	expect(body.length).toBe(reader.plan);
});

test("a copy with changed operations keeps every wide operand at its own program counter", () => {
	const { names, writer } = writerOfF();
	for (const operand of [8_388_608, 1, 8_388_609])
		emit(writer, HirOp.SmallInt, operand, 1);
	const copy = withOperations(
		sealBody(writer, FACTS),
		0,
		new Map([
			[1, { op: HirOp.SmallInt, operand: -8_388_609, position: 3 }],
			[0, { op: HirOp.SmallInt, operand: 5, position: 2 }],
		]),
	);
	expect(() => verifyLayout(copy)).not.toThrow();
	const reader = new BodyReader(copy, names);
	const read = () => reader.next() && [reader.operand, reader.position];
	expect([read(), read(), read()]).toEqual([
		[5, 2],
		[-8_388_609, 3],
		[8_388_609, 1],
	]);
});

test("a restored wide operand cannot have two entries at one program counter", () => {
	const { names, writer } = writerOfF();
	emit(writer, HirOp.SmallInt, 8_388_608, 1);
	emit(writer, HirOp.Return, 0, 1);
	const body = sealBody(writer, FACTS);
	const invalid = new Int32Array(body.length + 2);
	invalid.set(body);
	invalid.set(body.subarray(body.length - 2), body.length);
	expect(() => verifyHir(invalid, names)).toThrow(VerificationError);
});

test.for([MAX_OPERAND + 1, -MAX_OPERAND - 2, 1.5, Number.NaN])(
	"an operand of %d is refused rather than cut off",
	(operand) => {
		const { writer } = writerOfF();
		expect(() => emit(writer, HirOp.SmallInt, operand, 1)).toThrow(RangeError);
	},
);

test("the first count beyond the table budget yields a source limit", () => {
	expect(() => limit(2_147_483_647, "names", 30)).not.toThrow();
	expect(() => limit(2_147_483_648, "names", 30)).toThrow(
		expect.objectContaining({
			kind: "limit",
			start: 30,
			message: "A function can have at most 2147483647 names",
		}),
	);
});

test("an operation that is taken back leaves the stack size of those that stay", () => {
	const { names, writer } = writerOfF();
	emit(writer, HirOp.SmallInt, 1, 1);
	emit(writer, HirOp.SmallInt, 1, 1);
	takeBack(writer);
	emit(writer, HirOp.Neg, 0, 1);
	takeBack(writer);
	emit(writer, HirOp.Drop, 0, 1);
	const body = sealBody(writer, FACTS);
	expect(body[Header.stack]).toBe(1);
	expect(() => verifyHir(body, names)).not.toThrow();
});

test("a body larger than any before it keeps every operation", () => {
	const terms = Array.from({ length: 2_000 }, (_, index) => `a${index}`);
	const { functions, names } = parsed(
		`function f(${terms.join()}) { return ${terms.join(" + ")} }`,
	);
	const [{ body }] = functions as [(typeof functions)[0]];
	expect(() => verifyHir(body, names)).not.toThrow();
	expect(body[Header.operations]).toBe(2 * terms.length);
	expect(body[Header.stack]).toBe(2);
});

test("small function bodies with high name ids allocate space for their own names", () => {
	const names = new NameTable(0);
	for (let index = 0; index < 100_000; index++) names.intern(`literal${index}`);
	const name = names.intern("quay");
	const before = process.memoryUsage().arrayBuffers;
	const writers = Array.from({ length: 64 }, () => {
		const writer = newWriter(names);
		beginBody(writer, name, 0);
		return writer;
	});
	expect(process.memoryUsage().arrayBuffers - before).toBeLessThan(1024 * 1024);
	expect(writers.map((writer) => nameText(writer, 0))).toEqual(
		Array<string>(64).fill("quay"),
	);
});

describe("the names of a body", () => {
	const F = 'function f() { return "B" + "A" + outer }';

	test("detach as exactly the ones that the function uses", () => {
		const { functions, names } = parsed(
			`function other(x, y) { return "z" + x + y }\nfunction f(a, b) { return a + "one" + 10n + a + c }`,
		);
		expect(detach(functions[1]!.body, names).names).toEqual([
			"f",
			"a",
			"b",
			"one",
			"10",
			"c",
		]);
	});

	test("attach to a table with other numbers for the same SSA", () => {
		const { functions, names } = parsed(`function first() { return "A" }\n${F}`);
		const { body, start } = functions[1]!;
		const others = new NameTable(0);
		for (const text of ["x", "A", "y"]) others.intern(text);
		const attached = attach(detach(body, names), others);
		expect(attached).not.toEqual(body);
		expect(lowered({ body: attached, functions: [] }, others, start)).toStrictEqual(
			lowered({ body, functions: [] }, names, start),
		);
	});

	test("leave the attached body as it was when they detach", () => {
		const { functions, names } = parsed(F);
		const before = Array.from(functions[0]!.body);
		detach(functions[0]!.body, names);
		expect(Array.from(functions[0]!.body)).toEqual(before);
	});

	test.for([
		["verifies", verifyHir],
		["prints", printHir],
		[
			"lowers",
			(body, names) =>
				lowerFunction({ body, functions: [] }, names, {
					family: "f",
					origin: 0,
					exported: false,
					fixedBuiltins: true,
					script: false,
					answers: [GLOBAL_MODULE_TARGET],
					createdRequires: new Map(),
					reject: () => {},
				}),
		],
	] as const satisfies ReadonlyArray<
		readonly [string, (...args: Parameters<typeof verifyHir>) => unknown]
	>)("are an error for whoever %s it with another table", ([, read]) => {
		const parsedWith = (text: string) =>
			parsed(`function pad() { return "${text}" }\n${F}`, {
				...MODULE,
				names: new NameTable(0),
			});
		const [before, after] = [parsedWith("A"), parsedWith("B")];
		expect(() => read(before.functions[1]!.body, before.names)).not.toThrow();
		expect(() => read(before.functions[1]!.body, after.names)).toThrow(NameTableError);
	});

	test("don't attach to a damaged body", () => {
		const { functions, names } = parsed(F);
		const detached = detach(functions[0]!.body, names);
		const longer = Int32Array.from(detached.body);
		const cutOff = longer.slice(0, 3);
		longer[Header.operations] = 1_000_000;
		for (const body of [longer, cutOff, new Int32Array()])
			expect(() => attach({ ...detached, body }, new NameTable(0))).toThrow(
				VerificationError,
			);
	});

	test("don't attach without a text for each", () => {
		const { functions, names } = parsed(F);
		const detached = detach(functions[0]!.body, names);
		const [, ...rest] = detached.names;
		// A record from storage can have anything in this place.
		for (const damaged of [rest, [undefined, ...rest], [1, ...rest], "fBAo", undefined])
			expect(() =>
				attach(
					{ ...detached, names: damaged as ReadonlyArray<string> },
					new NameTable(0),
				),
			).toThrow(VerificationError);
	});

	test("don't detach from a damaged body", () => {
		const { functions, names } = parsed(F);
		const cutOff = functions[0]!.body.slice(0, -1);
		const unknownName = Int32Array.from(functions[0]!.body);
		unknownName[new BodyReader(unknownName, names).names] = names.size << 1;
		for (const body of [cutOff, unknownName])
			expect(() => detach(body, names)).toThrow(VerificationError);
	});
});

describe("the lowerer takes what the validator accepts:", () => {
	const ASSIGNMENTS: ReadonlySet<number> = new Set([
		HirOp.WriteBinding,
		HirOp.SetBinding,
		HirOp.UpdateBinding,
	]);

	/**
	 * A function that evaluates `operation` on as many numbers as it takes, and little else but
	 * `use`, which takes one value and leaves one. A binding is a local or an outer name.
	 */
	function minimalBody(
		code: number,
		operation: Operation,
		isOuter: boolean,
		use: (writer: BodyWriter) => void = () => {},
	) {
		const { names, writer } = writerOfF();
		const local = addLocal(writer, names.intern("a"), LocalKind.variable, 1);
		const operand = {
			[OperandKind.none]: 0,
			[OperandKind.local]: local,
			[OperandKind.binding]: isOuter ? addOuter(writer, names.intern("b"), 1) : local,
			[OperandKind.integer]: 1,
			[OperandKind.constant]: addConstant(writer, 1.5, 1),
			[OperandKind.name]: nameIndex(writer, names.intern("1"), 1),
			[OperandKind.boolean]: 1,
			[OperandKind.arguments]:
				code === HirOp.DynamicImport ||
				code === HirOp.SourceImport ||
				code === HirOp.DeferImport
					? 1
					: 2,
			[OperandKind.depth]: 1,
			// Only what makes blocks has these.
			[OperandKind.span]: 0,
			[OperandKind.target]: 0,
			[OperandKind.function]: 0,
		}[operation.operand];
		const functions: Array<FunctionHir> = [];
		/** Makes a function that uses the binding, if it is linked, and nothing else. */
		const makeFunction = (isLinked: boolean) => {
			emit(writer, HirOp.Function, 0, 1);
			functions.push(functionUsing(isLinked ? [isOuter ? "b" : "a"] : [], names));
		};
		// A depth is of a value that stays where it is, under as many others.
		const kept = operation.operand === OperandKind.depth ? operand + 1 : 0;
		const pops = popsOf(operation, operand);
		const takesTarget = code === HirOp.SetBinding || code === HirOp.DeleteBinding;
		if (takesTarget) emit(writer, HirOp.BindingTarget, operand, 1);
		for (let count = takesTarget ? 1 : 0; count < kept + pops; count++)
			emit(writer, HirOp.SmallInt, 1, 1);
		if (code === HirOp.DeclareFunction) {
			takeBack(writer);
			makeFunction(false);
		}
		if (code === HirOp.Function) makeFunction(false);
		else emit(writer, code as HirOp, operand, 1);
		// The binder says which locals have another value than their first.
		if (!isOuter && ASSIGNMENTS.has(code)) assignLocal(writer, local);
		if (code === HirOp.Link) {
			makeFunction(true);
			emit(writer, HirOp.Drop, 0, 1);
		}
		// What isn't a value to compute with goes to what can take it.
		if (code === HirOp.CalleeBinding) emit(writer, HirOp.Call, 0, 1);
		if (code === HirOp.BindingTarget) emit(writer, HirOp.DeleteBinding, operand, 1);
		const left = kept + operation.pushes;
		if (left > 0) use(writer);
		for (let count = 1; count < left; count++) emit(writer, HirOp.StrictEq, 0, 1);
		if (left > 0) emit(writer, HirOp.Drop, 0, 1);
		const facts = { ...FACTS, parameters: 1, functions: functions.length };
		return { written: { body: sealBody(writer, facts), functions }, names };
	}

	/** A function that reads each of these names from the code around it. */
	function functionUsing(outers: ReadonlyArray<string>, names: NameTable): FunctionHir {
		const writer = newWriter(names);
		beginBody(writer, names.intern(""), 0);
		for (const name of outers) {
			const outer = addOuter(writer, names.intern(name), 1);
			describeOuter(writer, outer, 1, OuterFlag.used);
			emit(writer, HirOp.ReadBinding, outer, 1);
			emit(writer, HirOp.Drop, 0, 1);
		}
		return { body: sealBody(writer, FACTS), functions: [] };
	}

	// The verifier must not decide which fixtures exercise lowering.
	const requiresContext: ReadonlySet<number> = new Set([
		HirOp.CallAssignment,
		HirOp.EndCallAssignment,
		HirOp.Array,
		HirOp.ArrayValue,
		HirOp.ArraySpread,
		HirOp.ArrayHoles,
		HirOp.EndArrayValue,
		HirOp.EndArray,
		HirOp.Object,
		HirOp.ObjectField,
		HirOp.ObjectName,
		HirOp.ObjectKey,
		HirOp.EndObjectField,
		HirOp.EndObject,
		HirOp.Template,
		HirOp.TemplateText,
		HirOp.TemplateRaw,
		HirOp.TemplateInvalid,
		HirOp.TemplateExpression,
		HirOp.EndTemplateExpression,
		HirOp.EndTemplate,
		HirOp.EndTaggedTemplate,
		HirOp.EndTaggedMethod,
		HirOp.RegExpPattern,
		HirOp.RegExp,
		HirOp.RuntimeRegExp,
		HirOp.SharedRegExp,
		HirOp.ReceiverRegExp,
		HirOp.SpreadCall,
		HirOp.SpreadMethod,
		HirOp.SpreadConstruct,
		HirOp.BeginParameters,
		HirOp.ParameterInput,
		HirOp.EndParameters,
		HirOp.Pattern,
		HirOp.PatternSource,
		HirOp.EndPattern,
		HirOp.ObjectPattern,
		HirOp.PatternKey,
		HirOp.ComputedPatternKey,
		HirOp.PatternElement,
		HirOp.PatternRest,
		HirOp.ArrayPattern,
		HirOp.PatternHole,
		HirOp.Using,
		HirOp.AwaitUsing,
		HirOp.PatternName,
		HirOp.LoopCallTarget,
		HirOp.Class,
		HirOp.Extends,
		HirOp.ClassBody,
		HirOp.MemberName,
		HirOp.PrivateMember,
		HirOp.MemberKey,
		HirOp.EndMemberKey,
		HirOp.Member,
		HirOp.Field,
		HirOp.FieldValue,
		HirOp.Static,
		HirOp.EndStaticField,
		HirOp.EndStaticBlock,
		HirOp.ClassName,
		HirOp.EndClass,
		HirOp.DerivedThis,
		HirOp.SuperTarget,
		HirOp.SuperCall,
		HirOp.PrivateKey,
		HirOp.SuperKey,
		HirOp.HasPrivate,
		HirOp.InheritedSuperCall,
		HirOp.Complete,
		HirOp.CompleteEmpty,
		HirOp.With,
		HirOp.EndWith,
	]);

	const operations = OPERATIONS.flatMap<
		readonly [name: string, code: number, operation: Operation, isOuter: boolean]
	>((operation, code) => {
		if (operation === undefined || isControlFlow(code)) return [];
		const { name } = operation;
		return operation.operand === OperandKind.binding
			? [
					[`${name} of a local`, code, operation, false],
					[`${name} of an outer name`, code, operation, true],
				]
			: [[name, code, operation, false]];
	});
	const standalone = operations.filter(([, code]) => !requiresContext.has(code));
	const contextual = operations.filter(([, code]) => requiresContext.has(code));

	test.for(standalone)("%s", ([, code, operation, isOuter]) => {
		const { written, names } = minimalBody(code, operation, isOuter);
		expect(() => lowered(written, names, 0)).not.toThrow();
	});

	test.for(contextual)(
		"rejects %s outside its required context",
		([, code, operation, isOuter]) => {
			const { written, names } = minimalBody(code, operation, isOuter);
			expect(() => verifyFunction(written, names)).toThrow(VerificationError);
		},
	);

	// The text of a constructor is made of the operations that its value comes from.
	test.for(standalone)("a construction of -%s", ([, code, operation, isOuter]) => {
		const { written, names } = minimalBody(code, operation, isOuter, (writer) => {
			emit(writer, HirOp.Neg, 0, 1);
			emit(writer, HirOp.ConstructorText, 0, 1);
			emit(writer, HirOp.Construct, 0, 1);
		});
		expect(() => lowered(written, names, 0)).not.toThrow();
	});

	test("a built-in method that is the receiver of a call", () => {
		const { names, writer } = writerOfF();
		emit(writer, HirOp.ReadBinding, addOuter(writer, names.intern("Math"), 1), 1);
		emit(writer, HirOp.PeekNamed, nameIndex(writer, names.intern("max"), 1), 1);
		emit(writer, HirOp.SmallInt, 1, 1);
		emit(writer, HirOp.CallMethod, 0, 1);
		emit(writer, HirOp.StrictEq, 0, 1);
		emit(writer, HirOp.Drop, 0, 1);
		expect(() =>
			lowered({ body: sealBody(writer, FACTS), functions: [] }, names, 0),
		).not.toThrow();
	});

	const number = (writer: BodyWriter) => emit(writer, HirOp.SmallInt, 1, 1);
	const logical = (op: HirOp) => (writer: BodyWriter) => {
		number(writer);
		openRegion(writer, op, 1);
		number(writer);
		closeRegion(writer, HirOp.EndLogical);
	};
	const loop = (test: typeof HirOp.ForTest | typeof HirOp.ForEver) => {
		return (writer: BodyWriter) => {
			openRegion(writer, HirOp.For, 1);
			if (test === HirOp.ForTest) number(writer);
			turnRegion(writer, test);
			turnRegion(writer, HirOp.ForBody);
			emit(writer, HirOp.Continue, 0, 1);
			closeRegion(writer, HirOp.EndFor);
		};
	};
	type WriteRegion = (writer: BodyWriter, names: NameTable) => void;
	/** The least code with each region that leaves a value. */
	const VALUES: ReadonlyArray<readonly [string, WriteRegion, number?]> = [
		["and", logical(HirOp.And)],
		["or", logical(HirOp.Or)],
		["coalesce", logical(HirOp.Coalesce)],
		["`import.meta`", (writer) => emit(writer, HirOp.ImportMeta, 0, 1)],
		[
			"direct eval",
			(writer, names) => {
				emit(writer, HirOp.EvalCallee, addOuter(writer, names.intern("eval"), 1), 1);
				emit(writer, HirOp.EvalCall, 0, 1);
			},
			BodyFlag.containsDirectEval,
		],
		[
			"direct eval with spread",
			(writer, names) => {
				emit(writer, HirOp.EvalCallee, addOuter(writer, names.intern("eval"), 1), 1);
				number(writer);
				emit(writer, HirOp.SpreadArgument, 0, 1);
				emit(writer, HirOp.SpreadCallText, 0, 1);
				emit(writer, HirOp.EvalSpreadCall, 1, 1);
			},
			BodyFlag.containsDirectEval | BodyFlag.spreadArguments,
		],
		[
			"conditional",
			(writer) => {
				number(writer);
				openRegion(writer, HirOp.Choose, 1);
				number(writer);
				turnRegion(writer, HirOp.Otherwise);
				number(writer);
				closeRegion(writer, HirOp.EndChoose);
			},
		],
		[
			"optional chain",
			(writer) => {
				number(writer);
				openRegion(writer, HirOp.Chain, 1);
				emit(writer, HirOp.ChainLink, 0, 1);
				closeRegion(writer, HirOp.EndChain);
			},
		],
		[
			"`delete` of an optional chain",
			(writer) => {
				number(writer);
				openRegion(writer, HirOp.Chain, 1);
				number(writer);
				emit(writer, HirOp.DeleteProperty, 0, 1);
				closeRegion(writer, HirOp.EndDeleteChain);
			},
		],
		[
			"an object with a computed field",
			(writer) => {
				openRegion(writer, HirOp.Object, 1);
				openRegion(writer, HirOp.ObjectField, 1);
				number(writer);
				emit(writer, HirOp.ObjectKey, 0, 1);
				number(writer);
				closeRegion(writer, HirOp.EndObjectField, 1, 0);
				closeRegion(writer, HirOp.EndObject);
			},
		],
		[
			"a template with a substitution",
			(writer, names) => {
				const text = nameIndex(writer, names.intern(""), 1);
				openRegion(writer, HirOp.Template, 1);
				emit(writer, HirOp.TemplateText, text, 1);
				openRegion(writer, HirOp.TemplateExpression, 1);
				number(writer);
				closeRegion(writer, HirOp.EndTemplateExpression, 1);
				emit(writer, HirOp.TemplateText, text, 1);
				closeRegion(writer, HirOp.EndTemplate);
			},
		],
		[
			"an assignment to a call",
			(writer) => {
				number(writer);
				emit(writer, HirOp.Call, 0, 1);
				openRegion(writer, HirOp.CallAssignment, 1);
				number(writer);
				closeRegion(writer, HirOp.EndCallAssignment);
			},
		],
	];
	/** The least code with each other region. */
	const STATEMENTS: ReadonlyArray<readonly [string, (writer: BodyWriter) => void]> = [
		[
			"branch",
			(writer) => {
				number(writer);
				openRegion(writer, HirOp.If, 1);
				turnRegion(writer, HirOp.Else);
				closeRegion(writer, HirOp.EndIf);
			},
		],
		[
			"`while` loop",
			(writer) => {
				openRegion(writer, HirOp.While, 1);
				number(writer);
				turnRegion(writer, HirOp.WhileBody);
				closeRegion(writer, HirOp.EndWhile);
			},
		],
		[
			"`do` loop",
			(writer) => {
				openRegion(writer, HirOp.Do, 1);
				turnRegion(writer, HirOp.DoTest);
				number(writer);
				closeRegion(writer, HirOp.EndDo);
			},
		],
		["`for` loop", loop(HirOp.ForTest)],
		["`for` loop without a test", loop(HirOp.ForEver)],
		[
			"label",
			(writer) => {
				openRegion(writer, HirOp.Label, 1);
				emit(writer, HirOp.Break, 0, 1);
				closeRegion(writer, HirOp.EndLabel);
			},
		],
		[
			"try with catch and finally",
			(writer) => {
				openRegion(writer, HirOp.Try, 1);
				turnRegion(writer, HirOp.Catch);
				emit(writer, HirOp.Caught, 0, 1);
				emit(writer, HirOp.Drop, 0, 1);
				turnRegion(writer, HirOp.Finally);
				closeRegion(writer, HirOp.EndTry);
			},
		],
		[
			"switch with a case and a default",
			(writer) => {
				number(writer);
				openRegion(writer, HirOp.Switch, 1);
				openRegion(writer, HirOp.Case, 1);
				number(writer);
				turnRegion(writer, HirOp.CaseBody, 1);
				closeRegion(writer, HirOp.EndCaseBody);
				openRegion(writer, HirOp.DefaultBody, 1);
				closeRegion(writer, HirOp.EndCaseBody);
				closeRegion(writer, HirOp.EndSwitch);
			},
		],
	];

	const generates = (op: HirOp) => (writer: BodyWriter) => {
		emit(writer, HirOp.StartGenerator, 0, 1);
		number(writer);
		emit(writer, op, 0, 1);
	};
	/** The least code with each value that a function waits for, in the only kind that can. */
	const SUSPENSIONS: ReadonlyArray<
		readonly [string, (writer: BodyWriter) => void, number]
	> = [
		[
			"`await`",
			(writer) => {
				number(writer);
				emit(writer, HirOp.Await, 0, 1);
			},
			BodyFlag.async,
		],
		["`yield`", generates(HirOp.Yield), BodyFlag.generator],
		["`yield*`", generates(HirOp.YieldDelegate), BodyFlag.generator],
	];

	/** The body with what `write` writes, which leaves `left` values. */
	function bodyOf(write: WriteRegion, left: number, flags = 0) {
		const { names, writer } = writerOfF();
		write(writer, names);
		if (left > 0) emit(writer, HirOp.Drop, 0, 1);
		return { body: sealBody(writer, { ...FACTS, flags: FACTS.flags | flags }), names };
	}

	const regions = [
		...VALUES.map(([name, write, flags]) => [name, write, 1, flags] as const),
		...STATEMENTS.map(([name, write]) => [name, write, 0, 0] as const),
		...SUSPENSIONS.map(([name, write, flags]) => [name, write, 1, flags] as const),
	];

	test.for(regions)("a function of one %s", ([, write, left, flags]) => {
		const { body, names } = bodyOf(write, left, flags);
		expect(() => lowered({ body, functions: [] }, names, 0)).not.toThrow();
	});

	test.for(VALUES)("a construction of one %s", ([, write, flags]) => {
		const { body, names } = bodyOf(
			(writer, names) => {
				write(writer, names);
				emit(writer, HirOp.ConstructorText, 0, 1);
				emit(writer, HirOp.Construct, 0, 1);
			},
			1,
			flags,
		);
		expect(() => lowered({ body, functions: [] }, names, 0)).not.toThrow();
	});

	test.for([
		["continues", HirOp.Continue],
		["leaves", HirOp.Break],
	] as const)("the test of a `do` that %s the loop around it", ([, op]) => {
		const { body, names } = bodyOf((writer) => {
			openRegion(writer, HirOp.While, 1);
			number(writer);
			turnRegion(writer, HirOp.WhileBody);
			openRegion(writer, HirOp.Label, 1);
			openRegion(writer, HirOp.Do, 1);
			turnRegion(writer, HirOp.DoTest);
			emit(writer, op, 1, 1);
			number(writer);
			closeRegion(writer, HirOp.EndDo);
			closeRegion(writer, HirOp.EndLabel);
			closeRegion(writer, HirOp.EndWhile);
		}, 0);
		expect(() => lowered({ body, functions: [] }, names, 0)).not.toThrow();
	});

	test("the least code of every region has every operation that makes blocks", () => {
		const used = new Set<number>();
		const include = (body: FunctionHir["body"], names: NameTable) => {
			const reader = new BodyReader(body, names);
			while (reader.next()) if (isControlFlow(reader.op)) used.add(reader.op);
		};
		for (const [, write, left, flags] of regions) {
			const { body, names } = bodyOf(write, left, flags);
			include(body, names);
		}
		for (const source of [
			"function defaulted([item = 3]) {}",
			"function collect(rows) { for (const key in rows) {} for (const row of rows) {} }",
			"async function collect(rows) { for await (const row of rows) {} }",
			"function dispose(resource) { { using held = resource; } }",
			"function label(tag) { tag`text`; tag.mark`text`; (tag?.mark)(); }",
		]) {
			const { names, functions } = parsed(source);
			for (const written of functions) include(written.body, names);
		}
		expect([...used].sort((left, right) => left - right)).toEqual(
			Object.values(HirOp)
				.filter(isControlFlow)
				.sort((left, right) => left - right),
		);
	});
});

describe("the validator rejects a body with", () => {
	interface Damage {
		readonly body: Int32Array;
		readonly reader: BodyReader;
		readonly names: NameTable;
	}

	/** Expects a verified function, by default of operations 0 to 5, to fail after `damage`. */
	function expectViolation(
		damage: (parts: Damage) => Int32Array | void,
		source = 'function f(a) { return a * 1.5 + "b" }',
	): void {
		const { functions, names } = parsed(source);
		const body = Int32Array.from(functions[0]!.body);
		expect(() => verifyHir(body, names)).not.toThrow();
		const damaged = damage({ body, reader: new BodyReader(body, names), names }) ?? body;
		expect(() => verifyHir(damaged, names)).toThrow(VerificationError);
	}

	const replaced = (pc: number, op: HirOp, operand: number) =>
		expectViolation(({ body, reader }) => {
			body[reader.start + pc] = encode(op, operand);
		});

	test("a missing end", () => {
		expectViolation(({ body }) => body.slice(0, -1));
	});

	test.for([0, 3])("%d words of its header", (length) => {
		expectViolation(({ body }) => body.slice(0, length));
	});

	test("words that aren't integers", () => {
		expectViolation(({ body, reader }) => {
			const words = Array.from(body);
			words[reader.names] = 1.5;
			return words as unknown as Int32Array;
		});
	});

	test("an unknown operation", () => {
		expectViolation(({ body, reader }) => {
			body[reader.start] = 0;
		});
	});

	test.for([
		["a local", 0, HirOp.ReadBinding, 1],
		["an outer name", 0, HirOp.ReadBinding, -1],
		["a constant", 1, HirOp.Number, 1],
		["a negative number", 1, HirOp.SmallInt, -1],
		["a name", 3, HirOp.String, 3],
		["a boolean", 1, HirOp.Boolean, 2],
		["nothing", 1, HirOp.Null, 1],
	] as const)("an operand out of range for %s", ([, pc, op, operand]) => {
		replaced(pc, op, operand);
	});

	test("a name that its table doesn't have", () => {
		expectViolation(({ body, reader, names }) => {
			body[reader.names] = names.size << 1;
		});
	});

	test("an outer slot without a name", () => {
		expectViolation(({ body, reader }) => {
			body[reader.outers] = body[Header.names]! << 3;
		}, "function f() { return outer }");
	});

	test("two outer slots of one name", () => {
		const slots = (other: string) => (writer: BodyWriter, names: NameTable) => {
			addOuter(writer, names.intern("a"), 1);
			addOuter(writer, names.intern(other), 1);
		};
		expectVerdict(true, slots("b"));
		expectVerdict(false, slots("a"));
	});

	test("more parameters than locals", () => {
		expectViolation(({ body }) => {
			body[Header.parameters]!++;
		});
	});

	test("a position outside the function", () => {
		expectViolation(({ body, reader }) => {
			body[reader.positions + 2] = body[Header.length]!;
		});
	});

	test("an operator without its operands", () => {
		replaced(1, HirOp.Neg, 0);
	});

	test("a value left at a return", () => {
		replaced(2, HirOp.Null, 0);
	});

	test("a value left at the end", () => {
		replaced(5, HirOp.Neg, 0);
	});

	test("another stack size than it needs", () => {
		expectViolation(({ body }) => {
			body[Header.stack]!++;
		});
	});

	/** Expects a function `f` with the operations that `write` emits to fail or to pass. */
	function expectVerdict(
		isValid: boolean,
		write: (writer: BodyWriter, names: NameTable) => void,
		facts: Partial<typeof FACTS> = {},
	): void {
		const { names, writer } = writerOfF();
		write(writer, names);
		const verdict = expect(() =>
			verifyHir(sealBody(writer, { ...FACTS, ...facts }), names),
		);
		if (isValid) verdict.not.toThrow();
		else verdict.toThrow(VerificationError);
	}

	/** Writes `count` declarations of one local `a`. */
	const declarations =
		(count: number, kind: LocalKind) => (writer: BodyWriter, names: NameTable) => {
			const slot = addLocal(writer, names.intern("a"), kind, 1);
			for (let index = 0; index < count; index++) {
				emit(writer, HirOp.SmallInt, 1, 1);
				emit(writer, HirOp.InitializeBinding, slot, 1);
			}
		};

	test.for([
		["no declaration of a `let`", 0, LocalKind.let],
		["no declaration of a `const`", 0, LocalKind.const],
		["two declarations of a `const`", 2, LocalKind.const],
	] as const)("%s", ([, count, kind]) => {
		expectVerdict(false, declarations(count, kind));
		expectVerdict(true, declarations(1, kind));
		expectVerdict(true, declarations(count, LocalKind.variable));
	});

	test("a local of an unknown kind", () => {
		expectVerdict(false, declarations(1, 15 as LocalKind));
	});

	test("a parameter that is a `let`", () => {
		expectVerdict(false, declarations(1, LocalKind.let), { parameters: 1 });
		expectVerdict(true, declarations(1, LocalKind.variable), { parameters: 1 });
	});

	test.for(["", "1n", "0x1f", "-1", "1_0", "a"])("a BigInt whose text is %j", (text) => {
		const bigInt = (of: string) => (writer: BodyWriter, names: NameTable) => {
			emit(writer, HirOp.BigInt, nameIndex(writer, names.intern(of), 1), 1);
			emit(writer, HirOp.Drop, 0, 1);
		};
		expectVerdict(false, bigInt(text));
		expectVerdict(true, bigInt("10"));
	});

	test.for([
		[
			"a parameter",
			(writer: BodyWriter, name: number): void => {
				addLocal(writer, name, LocalKind.variable, 1);
			},
		],
		[
			"a property",
			(writer: BodyWriter, name: number): void => {
				emit(writer, HirOp.Null, 0, 1);
				emit(writer, HirOp.GetNamed, nameIndex(writer, name, 1), 1);
				emit(writer, HirOp.Drop, 0, 1);
			},
		],
		[
			"an outer slot",
			(writer: BodyWriter, name: number): void => {
				addOuter(writer, name, 1);
			},
		],
	] as const)("half a character in the name of %s", ([, write]) => {
		const named = (text: string) => (writer: BodyWriter, names: NameTable) =>
			write(writer, names.intern(text));
		expectVerdict(false, named("a\ud800"));
		expectVerdict(true, named("a\ud83d\ude00"));
	});

	test("a declaration of an outer name", () => {
		const assigned = (op: HirOp) => (writer: BodyWriter, names: NameTable) => {
			emit(writer, HirOp.SmallInt, 1, 0);
			emit(writer, op, addOuter(writer, names.intern("a"), 0), 0);
			if (op === HirOp.WriteBinding) emit(writer, HirOp.Drop, 0, 1);
		};
		expectVerdict(false, assigned(HirOp.InitializeBinding));
		expectVerdict(true, assigned(HirOp.WriteBinding));
	});

	const number = (writer: BodyWriter) => emit(writer, HirOp.SmallInt, 1, 1);

	/** Writes operations on two outer names, of which the first is the operand 0 here. */
	const onOuterNames =
		(...operations: ReadonlyArray<readonly [op: HirOp, operand?: number]>) =>
		(writer: BodyWriter, names: NameTable) => {
			const slots = ["a", "b"].map((name) => addOuter(writer, names.intern(name), 1));
			for (const [op, operand = 0] of operations) {
				const isOfBinding = OPERATIONS[op]!.operand === OperandKind.binding;
				emit(writer, op, isOfBinding ? slots[operand]! : operand, 1);
			}
			emit(writer, HirOp.Drop, 0, 1);
		};

	test("the function of a call that something else takes", () => {
		expectVerdict(true, onOuterNames([HirOp.CalleeBinding], [HirOp.Call]));
		expectVerdict(false, onOuterNames([HirOp.CalleeBinding], [HirOp.Neg]));
		expectVerdict(false, onOuterNames([HirOp.CalleeBinding]));
		expectVerdict(
			false,
			onOuterNames([HirOp.CalleeBinding], [HirOp.CalleeBinding], [HirOp.Call, 1]),
		);
	});

	test("a target that something else takes", () => {
		expectVerdict(false, onOuterNames([HirOp.BindingTarget], [HirOp.Neg]));
		expectVerdict(false, onOuterNames([HirOp.BindingTarget], [HirOp.Call]));
		expectVerdict(
			false,
			onOuterNames([HirOp.BindingTarget], [HirOp.BindingTarget], [HirOp.SetBinding]),
		);
	});

	test.for([
		["an assignment", [[HirOp.SmallInt, 1], [HirOp.SetBinding]]],
		["a `delete`", [[HirOp.DeleteBinding]]],
	] as const)("%s without the target of its own name", ([, rest]) => {
		expectVerdict(true, onOuterNames([HirOp.BindingTarget], ...rest));
		expectVerdict(false, onOuterNames([HirOp.BindingTarget, 1], ...rest));
		expectVerdict(false, onOuterNames([HirOp.ReadBinding], ...rest));
	});

	test("the value of a script that doesn't start as one", () => {
		const scriptAfter =
			(...before: ReadonlyArray<HirOp>) =>
			(writer: BodyWriter) => {
				for (const op of before) emit(writer, op, 0, 1);
				number(writer);
				emit(writer, HirOp.Complete, 0, 1);
				emit(writer, HirOp.CompleteEmpty, 0, 1);
			};
		expectVerdict(true, scriptAfter(HirOp.DeclareScript));
		expectVerdict(false, scriptAfter());
		expectVerdict(false, scriptAfter(HirOp.CompleteEmpty, HirOp.DeclareScript));
	});

	/** An `if` around what `write` writes. */
	const branch = (writer: BodyWriter, write: () => void) => {
		number(writer);
		openRegion(writer, HirOp.If, 1);
		write();
		closeRegion(writer, HirOp.EndIf);
	};

	/** Writes a declaration of a function in a local `a` of `kind`, whose value `make` writes. */
	const functionDeclaration =
		(
			kind: LocalKind,
			make = (writer: BodyWriter) => emit(writer, HirOp.Function, 0, 1),
		) =>
		(writer: BodyWriter, names: NameTable) => {
			const slot = addLocal(writer, names.intern("a"), kind, 1);
			make(writer);
			emit(writer, HirOp.DeclareFunction, slot, 1);
		};

	test("a function declaration for a lexical name", () => {
		const facts = { functions: 1 };
		for (const kind of [LocalKind.function, LocalKind.variable])
			expectVerdict(true, functionDeclaration(kind), facts);
		for (const kind of [LocalKind.let, LocalKind.const])
			expectVerdict(false, functionDeclaration(kind), facts);
	});

	test("a function declaration of what is no function", () => {
		expectVerdict(false, functionDeclaration(LocalKind.function, number));
	});

	test("a value for the name of a function declaration", () => {
		expectVerdict(false, declarations(1, LocalKind.function));
	});

	/** Makes the functions with these numbers. */
	const functions =
		(...made: ReadonlyArray<number>) =>
		(writer: BodyWriter) => {
			for (const index of made) {
				emit(writer, HirOp.Function, index, 1);
				emit(writer, HirOp.Drop, 0, 1);
			}
		};

	test.for([[[]], [[0]], [[1, 0]], [[0, 0]], [[0, 1, 1]]] as const)(
		"functions 0 and 1 made as %j",
		([made]) => {
			expectVerdict(true, functions(0, 1), { functions: 2 });
			expectVerdict(false, functions(...made), { functions: 2 });
		},
	);

	test("an outer name for what is no function", () => {
		const linked = (op: HirOp) => (writer: BodyWriter, names: NameTable) => {
			addOuter(writer, names.intern("a"), 1);
			emit(writer, HirOp.Link, -1, 1);
			emit(writer, HirOp.Link, -1, 1);
			emit(writer, op, 0, 1);
			emit(writer, HirOp.Drop, 0, 1);
		};
		expectVerdict(true, linked(HirOp.Function), { functions: 1 });
		expectVerdict(false, linked(HirOp.SmallInt));
	});

	test("a name for itself that isn't the last local or that an arrow function has", () => {
		const locals =
			(...kinds: ReadonlyArray<LocalKind>) =>
			(writer: BodyWriter, names: NameTable) => {
				for (const kind of kinds) addLocal(writer, names.intern("a"), kind, 1);
			};
		const { self, variable } = LocalKind;
		expectVerdict(true, locals(variable, self));
		expectVerdict(false, locals(self, variable));
		expectVerdict(false, locals(variable, self), { flags: BodyFlag.arrow });
	});

	test("a region that another kind of end closes", () => {
		const region = (end: HirOp) => (writer: BodyWriter) => {
			openRegion(writer, HirOp.Label, 1);
			closeRegion(writer, end);
		};
		expectVerdict(false, region(HirOp.EndIf));
		expectVerdict(true, region(HirOp.EndLabel));
	});

	test("the end of a region that nothing starts", () => {
		expectVerdict(false, (writer) => emit(writer, HirOp.EndIf, 0, 1));
	});

	test("a region that nothing ends", () => {
		expectVerdict(false, (writer) => {
			openRegion(writer, HirOp.Label, 1);
			settle(writer, 0, 1);
		});
	});

	test("a region that ends before or after its start says", () => {
		const region = (span: number) => (writer: BodyWriter) => {
			openRegion(writer, HirOp.Label, 1);
			branch(writer, () => {});
			closeRegion(writer, HirOp.EndLabel);
			settle(writer, 0, span);
		};
		expectVerdict(true, region(4));
		for (const span of [-1, 0, 3, 5, 100]) expectVerdict(false, region(span));
	});

	test("a region that takes a value from before it", () => {
		const region = (write: (writer: BodyWriter) => void) => (writer: BodyWriter) => {
			number(writer);
			number(writer);
			openRegion(writer, HirOp.And, 1);
			write(writer);
			closeRegion(writer, HirOp.EndLogical);
			emit(writer, HirOp.StrictEq, 0, 1);
			emit(writer, HirOp.Drop, 0, 1);
		};
		expectVerdict(true, region(number));
		expectVerdict(
			false,
			region((writer) => {
				emit(writer, HirOp.StrictEq, 0, 1);
				number(writer);
				number(writer);
			}),
		);
	});

	test("a region that takes a value from before the one around it", () => {
		// Only a logical assignment may take what is before it: the object that it assigns to.
		const region = (takes: boolean) => (writer: BodyWriter, names: NameTable) => {
			number(writer);
			number(writer);
			openRegion(writer, HirOp.Or, 1);
			if (!takes) number(writer);
			number(writer);
			openRegion(writer, HirOp.And, 1);
			number(writer);
			emit(writer, HirOp.AssignNamed, nameIndex(writer, names.intern("a"), 1), 1);
			closeRegion(writer, HirOp.EndLogical, 1, 1);
			closeRegion(writer, HirOp.EndLogical);
			if (!takes) emit(writer, HirOp.StrictEq, 0, 1);
			emit(writer, HirOp.Drop, 0, 1);
		};
		expectVerdict(true, region(false));
		expectVerdict(false, region(true));
	});

	test("a link of an optional chain outside of one", () => {
		const link = (op: HirOp, end: HirOp) => (writer: BodyWriter) => {
			number(writer);
			openRegion(writer, op, 1);
			emit(writer, HirOp.ChainLink, 0, 1);
			if (end === HirOp.EndLogical) number(writer);
			closeRegion(writer, end);
			emit(writer, HirOp.Drop, 0, 1);
		};
		expectVerdict(true, link(HirOp.Chain, HirOp.EndChain));
		expectVerdict(false, link(HirOp.And, HirOp.EndLogical));
		expectVerdict(false, (writer) => {
			number(writer);
			emit(writer, HirOp.ChainLink, 0, 1);
			emit(writer, HirOp.Drop, 0, 1);
		});
	});

	/** A value that takes the one below it to compute something that nothing uses. */
	const taking = (writer: BodyWriter) => {
		emit(writer, HirOp.Neg, 0, 1);
		number(writer);
	};

	test.for([
		["first", taking, number],
		["second", number, taking],
	] as const)(
		"a conditional whose %s arm takes the value of its test",
		([, then, otherwise]) => {
			const conditional = (...arms: ReadonlyArray<(writer: BodyWriter) => void>) => {
				return (writer: BodyWriter) => {
					number(writer);
					openRegion(writer, HirOp.Choose, 1);
					arms[0]!(writer);
					turnRegion(writer, HirOp.Otherwise);
					arms[1]!(writer);
					closeRegion(writer, HirOp.EndChoose);
					emit(writer, HirOp.Return, 0, 1);
				};
			};
			expectVerdict(true, conditional(number, number));
			expectVerdict(false, conditional(then, otherwise));
		},
	);

	test("a right operand that drops the left one", () => {
		const and = (write: (writer: BodyWriter) => void) => (writer: BodyWriter) => {
			number(writer);
			openRegion(writer, HirOp.And, 1);
			write(writer);
			closeRegion(writer, HirOp.EndLogical);
			emit(writer, HirOp.Drop, 0, 1);
		};
		expectVerdict(true, and(number));
		expectVerdict(
			false,
			and((writer) => {
				emit(writer, HirOp.Drop, 0, 1);
				number(writer);
				number(writer);
			}),
		);
	});

	/** A loop in a statement with a label, and in that a branch that jumps to `target`. */
	const jump = (op: HirOp, target: number) => (writer: BodyWriter) => {
		openRegion(writer, HirOp.Label, 1);
		openRegion(writer, HirOp.While, 1);
		number(writer);
		turnRegion(writer, HirOp.WhileBody);
		branch(writer, () => emit(writer, op, target, 1));
		closeRegion(writer, HirOp.EndWhile);
		closeRegion(writer, HirOp.EndLabel);
	};

	test.for([
		["a `break` out of more than is around it", HirOp.Break, 2, 1],
		["a `break` further in", HirOp.Break, -1, 0],
		["a `continue` of what is no loop", HirOp.Continue, 1, 0],
	] as const)("%s", ([, op, target, allowed]) => {
		expectVerdict(false, jump(op, target));
		expectVerdict(true, jump(op, allowed));
	});

	test("a jump to a loop that has ended", () => {
		expectVerdict(false, (writer) => {
			jump(HirOp.Break, 0)(writer);
			emit(writer, HirOp.Break, 0, 1);
		});
	});

	test.for([
		[
			"while",
			(writer: BodyWriter) => {
				openRegion(writer, HirOp.While, 1);
				emit(writer, HirOp.Break, 0, 1);
				number(writer);
				turnRegion(writer, HirOp.WhileBody);
				closeRegion(writer, HirOp.EndWhile);
			},
		],
		[
			"do",
			(writer: BodyWriter) => {
				openRegion(writer, HirOp.Do, 1);
				turnRegion(writer, HirOp.DoTest);
				emit(writer, HirOp.Break, 0, 1);
				number(writer);
				closeRegion(writer, HirOp.EndDo);
			},
		],
	] as const)("a jump to a `%s` loop from its test", ([, write]) => {
		expectVerdict(false, write);
	});

	test.for([
		["a call without its callee", HirOp.Call, 1],
		["a method call without its method", HirOp.CallMethod, 0],
		["a constructor below the first value", HirOp.ConstructorText, 1],
	] as const)("%s", ([, op, operand]) => {
		expectVerdict(false, (writer) => {
			emit(writer, HirOp.SmallInt, 1, 1);
			emit(writer, op, operand, 1);
			emit(writer, HirOp.Drop, 0, 1);
		});
	});
});

test("functions that don't fit the one that makes them are rejected", () => {
	const names = new NameTable(0);
	const functionOf = (source: string) =>
		parsed(source, { ...MODULE, names }).functions[0]!;
	const { body } = functionOf("function f(x) { return () => x + y }");
	const verdict = (made: string) => {
		const { functions } = functionOf(`function f() { ${made} }`);
		return expect(() => verifyFunction({ body, functions }, names));
	};
	verdict("() => x - y").not.toThrow();
	for (const made of [
		"",
		"() => x + y; () => x + y",
		"() => x",
		"() => y + x",
		"() => x + y + z",
	])
		verdict(made).toThrow(VerificationError);
});

test("a function with any one word damaged is rejected or still lowers", () => {
	const source = [
		`function f(a) { "s"; let b = a.c, d = 10n; { const e = 1.5; d += e } b[a](d, "t").c++; return new a.b(typeof b) }`,
		"function g(a, b) { x: for (let i = 0; !(a && i) || b; i++) { if (a?.b?.[i](b)) continue; else break x } do { a.c ??= (a, b) } while (!a); while (b) { throw a ? b : 1 } delete a?.b; new (a || b?.c)() }",
		"function h(a) { y = a(z); (y) = typeof z; y += Math.max(String(a), Number?.(a)); w ||= (y)++ - Math?.imul(w(1), 2); y = z ? (y, 1) : a[y]; return new w.a(-y) }",
		"function i(a) { let n = 1; const b = 2, c = () => m; { let x = a; z(() => x++) } const m = n; for (let i = 0; i < a; i++) z(() => i, () => i++); n++; return d(a) + b; function d(j) { return j ? e(j - 1) : c } function e(j) { return j && d(j - 1) } }",
		"function j(a) { const g = (i, x) => i ? g(i - 1, function h(y) { return y ? h(y - 1) : a }) : x; var v = g(3); return (z) => () => z + v }",
	].join("\n");
	const { functions, names } = parsed(source);
	const module = loweredModule(source);
	const wrong: Array<string> = [];
	for (const { body, functions: written, start } of functions)
		for (const [damage, damaged] of damagedOnce({ body, functions: written })) {
			try {
				verifyFunction(damaged, names);
			} catch (error) {
				if (!(error instanceof VerificationError || error instanceof NameTableError))
					wrong.push(`${start} ${damage}: verifying throws ${String(error)}`);
				continue;
			}
			try {
				// Another name can be one that the module has and that no function may assign.
				const moduleTarget = () => GLOBAL_MODULE_TARGET;
				lowered(damaged, names, start, { ...module, moduleTarget });
			} catch (error) {
				// Lowering finds out that a flag or the plan contradicts what the body does.
				if (
					error instanceof VerificationError &&
					error.subject.startsWith("the closure plan of ")
				)
					continue;
				wrong.push(`${start} ${damage}: lowering throws ${String(error)}`);
			}
		}
	expect(wrong).toEqual([]);

	/** The function with one word of it or of a function in it changed, for each that it has. */
	function* damagedOnce({
		body,
		functions,
	}: FunctionHir): Generator<[string, FunctionHir]> {
		for (const [index, word] of body.entries()) {
			// Another operand, another operation, and what no field can be.
			const values = [word + 1, word - 1, word + 256, word - 256, 0, -1, 2 ** 31 - 1];
			for (const value of values)
				yield [`${index}=${value}`, { body: body.with(index, value), functions }];
		}
		for (const [index, inner] of functions.entries())
			for (const [damage, damaged] of damagedOnce(inner))
				yield [
					`in ${index}: ${damage}`,
					{ body, functions: functions.with(index, damaged) },
				];
	}
});

describe("the id of a name table", () => {
	/** The ids of two tables made on a thread of their own. */
	function idsOfThread(): Promise<ReadonlyArray<number>> {
		const module = new URL("../../src/compiler/frontend/names.ts", import.meta.url);
		const worker = new Worker(
			`const { parentPort, threadId } = require("node:worker_threads");
			import(${JSON.stringify(module.href)}).then(({ NameTable }) =>
				parentPort.postMessage([new NameTable(threadId).id, new NameTable(threadId).id]));`,
			{ eval: true },
		);
		return new Promise((resolve, reject) => {
			worker.once("message", resolve);
			worker.once("error", reject);
		});
	}

	test("is never one of another thread", async () => {
		const threads = await Promise.all([idsOfThread(), idsOfThread()]);
		const ids = [new NameTable(0).id, new NameTable(0).id, ...threads.flat()];
		expect(new Set(ids).size).toBe(ids.length);
	});

	test("fits in a body on the last thread that has any", () => {
		const names = new NameTable(2_047);
		const { functions } = parsed("function f(x) { return x }", { ...MODULE, names });
		expect(() => verifyHir(functions[0]!.body, names)).not.toThrow();
	});

	test.for([2_048, -1, 1.5, undefined])("doesn't exist on thread %s", (thread) => {
		expect(() => new NameTable(thread as number)).toThrow(RangeError);
	});
});
