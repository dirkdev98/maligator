import { Worker } from "node:worker_threads";
import { describe, expect, test } from "vitest";
import {
	attach,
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
	popsOf,
} from "../../src/compiler/frontend/hir.ts";
import type { Operation, SealedBody } from "../../src/compiler/frontend/hir.ts";
import { lowerBody } from "../../src/compiler/frontend/lower.ts";
import { NameTable } from "../../src/compiler/frontend/names.ts";
import { printHir } from "../../src/compiler/frontend/print-hir.ts";
import type { Rejection } from "../../src/compiler/frontend/rejection.ts";
import { verifyHir } from "../../src/compiler/frontend/verify-hir.ts";
import { BodyWriter } from "../../src/compiler/frontend/writer.ts";
import { GLOBAL_MODULE_TARGET } from "../../src/compiler/module-names.ts";
import { VerificationError } from "../../src/compiler/verify-ssa.ts";
import { lowered, MODULE, parsed } from "./frontend-testing.ts";

/** A writer in a function `f` that has no operations yet, at offset 0. */
function writerOfF(): { names: NameTable; writer: BodyWriter } {
	const names = new NameTable(0);
	const writer = new BodyWriter(names);
	writer.begin(names.intern("f"), 0);
	return { names, writer };
}

const FACTS = { flags: 0, parameters: 0, entry: 0, end: 100 };

test("the smallest and the largest operand survive in 24 bits", () => {
	const { names, writer } = writerOfF();
	const operands = [-MAX_OPERAND - 1, -1, 0, MAX_OPERAND];
	for (const operand of operands) writer.emit(HirOp.SmallInt, operand, 1);
	const reader = new BodyReader(writer.seal(FACTS), names);
	expect(operands.map(() => reader.next() && reader.operand)).toEqual(operands);
});

test.for([MAX_OPERAND + 1, -MAX_OPERAND - 2, 1.5, Number.NaN])(
	"an operand of %d is refused rather than cut off",
	(operand) => {
		const { writer } = writerOfF();
		expect(() => writer.emit(HirOp.SmallInt, operand, 1)).toThrow(RangeError);
	},
);

test.for([
	["names", (writer: BodyWriter, index: number) => writer.name(index, 30)],
	["bindings", (writer: BodyWriter) => writer.local(1, LocalKind.variable, 30)],
	["outer names", (writer: BodyWriter) => writer.outer(1, 30)],
	["constants", (writer: BodyWriter) => writer.constant(1.5, 30)],
] as const)(
	"a function with more %s than operands can tell apart is a limit",
	([what, add]) => {
		const { writer } = writerOfF();
		const fill = () => {
			for (let index = 0; index <= MAX_OPERAND + 1; index++) add(writer, index);
		};
		expect(fill).toThrow(
			expect.objectContaining({
				kind: "limit",
				start: 30,
				message: expect.stringContaining(`${MAX_OPERAND + 1} ${what}`) as string,
			}) as Rejection,
		);
	},
);

test("an operation that is taken back leaves the stack size of those that stay", () => {
	const { names, writer } = writerOfF();
	writer.emit(HirOp.SmallInt, 1, 1);
	writer.emit(HirOp.SmallInt, 1, 1);
	writer.takeBack();
	writer.emit(HirOp.Neg, 0, 1);
	writer.takeBack();
	writer.emit(HirOp.Drop, 0, 1);
	const body = writer.seal(FACTS);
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
		expect(lowered(attached, others, start)).toStrictEqual(lowered(body, names, start));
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
				lowerBody(body, names, {
					family: "f",
					origin: 0,
					fixedBuiltins: true,
					script: false,
					answers: [GLOBAL_MODULE_TARGET],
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
		unknownName[new BodyReader(unknownName, names).names] = names.size;
		for (const body of [cutOff, unknownName])
			expect(() => detach(body, names)).toThrow(VerificationError);
	});
});

describe("the lowerer takes what the validator accepts:", () => {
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
		const local = writer.local(names.intern("a"), LocalKind.variable, 1);
		const operand = {
			[OperandKind.none]: 0,
			[OperandKind.local]: local,
			[OperandKind.binding]: isOuter ? writer.outer(names.intern("b"), 1) : local,
			[OperandKind.integer]: 1,
			[OperandKind.constant]: writer.constant(1.5, 1),
			[OperandKind.name]: writer.name(names.intern("1"), 1),
			[OperandKind.boolean]: 1,
			[OperandKind.arguments]: 2,
			[OperandKind.depth]: 1,
			// Only what makes blocks has these.
			[OperandKind.span]: 0,
			[OperandKind.target]: 0,
		}[operation.operand];
		// A depth is of a value that stays where it is, under as many others.
		const kept = operation.operand === OperandKind.depth ? operand + 1 : 0;
		const pops = popsOf(operation, operand);
		const takesTarget = code === HirOp.SetBinding || code === HirOp.DeleteBinding;
		if (takesTarget) writer.emit(HirOp.BindingTarget, operand, 1);
		for (let count = takesTarget ? 1 : 0; count < kept + pops; count++)
			writer.emit(HirOp.SmallInt, 1, 1);
		writer.emit(code as HirOp, operand, 1);
		// What isn't a value to compute with goes to what can take it.
		if (code === HirOp.CalleeBinding) writer.emit(HirOp.Call, 0, 1);
		if (code === HirOp.BindingTarget) writer.emit(HirOp.DeleteBinding, operand, 1);
		const left = kept + operation.pushes;
		if (left > 0) use(writer);
		for (let count = 1; count < left; count++) writer.emit(HirOp.StrictEq, 0, 1);
		if (left > 0) writer.emit(HirOp.Drop, 0, 1);
		return { body: writer.seal({ ...FACTS, parameters: 1 }), names };
	}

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

	test.for(operations)("%s", ([, code, operation, isOuter]) => {
		const { body, names } = minimalBody(code, operation, isOuter);
		expect(() => lowered(body, names, 0)).not.toThrow();
	});

	// The text of a constructor is made of the operations that its value comes from.
	test.for(operations)("a construction of -%s", ([, code, operation, isOuter]) => {
		const { body, names } = minimalBody(code, operation, isOuter, (writer) => {
			writer.emit(HirOp.Neg, 0, 1);
			writer.emit(HirOp.ConstructorText, 0, 1);
			writer.emit(HirOp.Construct, 0, 1);
		});
		expect(() => lowered(body, names, 0)).not.toThrow();
	});

	test("a built-in method that is the receiver of a call", () => {
		const { names, writer } = writerOfF();
		writer.emit(HirOp.ReadBinding, writer.outer(names.intern("Math"), 1), 1);
		writer.emit(HirOp.PeekNamed, writer.name(names.intern("max"), 1), 1);
		writer.emit(HirOp.SmallInt, 1, 1);
		writer.emit(HirOp.CallMethod, 0, 1);
		writer.emit(HirOp.StrictEq, 0, 1);
		writer.emit(HirOp.Drop, 0, 1);
		expect(() => lowered(writer.seal(FACTS), names, 0)).not.toThrow();
	});

	const number = (writer: BodyWriter) => writer.emit(HirOp.SmallInt, 1, 1);
	const logical = (op: HirOp) => (writer: BodyWriter) => {
		number(writer);
		writer.open(op, 1);
		number(writer);
		writer.close(HirOp.EndLogical);
	};
	const loop = (test: typeof HirOp.ForTest | typeof HirOp.ForEver) => {
		return (writer: BodyWriter) => {
			writer.open(HirOp.For, 1);
			if (test === HirOp.ForTest) number(writer);
			writer.turn(test);
			writer.turn(HirOp.ForBody);
			writer.emit(HirOp.Continue, 0, 1);
			writer.close(HirOp.EndFor);
		};
	};
	/** The least code with each region that leaves a value. */
	const VALUES: ReadonlyArray<readonly [string, (writer: BodyWriter) => void]> = [
		["and", logical(HirOp.And)],
		["or", logical(HirOp.Or)],
		["coalesce", logical(HirOp.Coalesce)],
		[
			"conditional",
			(writer) => {
				number(writer);
				writer.open(HirOp.Choose, 1);
				number(writer);
				writer.turn(HirOp.Otherwise);
				number(writer);
				writer.close(HirOp.EndChoose);
			},
		],
		[
			"optional chain",
			(writer) => {
				number(writer);
				writer.open(HirOp.Chain, 1);
				writer.emit(HirOp.ChainLink, 0, 1);
				writer.close(HirOp.EndChain);
			},
		],
		[
			"`delete` of an optional chain",
			(writer) => {
				number(writer);
				writer.open(HirOp.Chain, 1);
				number(writer);
				writer.emit(HirOp.DeleteProperty, 0, 1);
				writer.close(HirOp.EndDeleteChain);
			},
		],
	];
	/** The least code with each other region. */
	const STATEMENTS: ReadonlyArray<readonly [string, (writer: BodyWriter) => void]> = [
		[
			"branch",
			(writer) => {
				number(writer);
				writer.open(HirOp.If, 1);
				writer.turn(HirOp.Else);
				writer.close(HirOp.EndIf);
			},
		],
		[
			"`while` loop",
			(writer) => {
				writer.open(HirOp.While, 1);
				number(writer);
				writer.turn(HirOp.WhileBody);
				writer.close(HirOp.EndWhile);
			},
		],
		[
			"`do` loop",
			(writer) => {
				writer.open(HirOp.Do, 1);
				writer.turn(HirOp.DoTest);
				number(writer);
				writer.close(HirOp.EndDo);
			},
		],
		["`for` loop", loop(HirOp.ForTest)],
		["`for` loop without a test", loop(HirOp.ForEver)],
		[
			"label",
			(writer) => {
				writer.open(HirOp.Label, 1);
				writer.emit(HirOp.Break, 0, 1);
				writer.close(HirOp.EndLabel);
			},
		],
	];

	/** The body with what `write` writes, which leaves `left` values. */
	function bodyOf(write: (writer: BodyWriter) => void, left: number) {
		const { names, writer } = writerOfF();
		write(writer);
		if (left > 0) writer.emit(HirOp.Drop, 0, 1);
		return { body: writer.seal(FACTS), names };
	}

	const regions = [
		...VALUES.map(([name, write]) => [name, write, 1] as const),
		...STATEMENTS.map(([name, write]) => [name, write, 0] as const),
	];

	test.for(regions)("a function of one %s", ([, write, left]) => {
		const { body, names } = bodyOf(write, left);
		expect(() => lowered(body, names, 0)).not.toThrow();
	});

	test.for(VALUES)("a construction of one %s", ([, write]) => {
		const { body, names } = bodyOf((writer) => {
			write(writer);
			writer.emit(HirOp.ConstructorText, 0, 1);
			writer.emit(HirOp.Construct, 0, 1);
		}, 1);
		expect(() => lowered(body, names, 0)).not.toThrow();
	});

	test("the least code of every region has every operation that makes blocks", () => {
		const used = new Set<number>();
		for (const [, write, left] of regions) {
			const { body, names } = bodyOf(write, left);
			const reader = new BodyReader(body, names);
			while (reader.next()) if (isControlFlow(reader.op)) used.add(reader.op);
		}
		expect([...used].sort((left, right) => left - right)).toEqual(
			Object.values(HirOp).filter(isControlFlow),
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
			body[reader.operations + pc] = encode(op, operand);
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
			body[reader.operations] = 0;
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
			body[reader.names] = names.size;
		});
	});

	test("an outer slot without a name", () => {
		expectViolation(({ body, reader }) => {
			body[reader.outers] = body[Header.names]!;
		}, "function f() { return outer }");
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
		parameters = 0,
	): void {
		const { names, writer } = writerOfF();
		write(writer, names);
		const verdict = expect(() => verifyHir(writer.seal({ ...FACTS, parameters }), names));
		if (isValid) verdict.not.toThrow();
		else verdict.toThrow(VerificationError);
	}

	/** Writes `count` declarations of one local `a`. */
	const declarations =
		(count: number, kind: LocalKind) => (writer: BodyWriter, names: NameTable) => {
			const slot = writer.local(names.intern("a"), kind, 1);
			for (let index = 0; index < count; index++) {
				writer.emit(HirOp.SmallInt, 1, 1);
				writer.emit(HirOp.InitializeBinding, slot, 1);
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
		expectVerdict(false, declarations(1, 3 as LocalKind));
	});

	test("a parameter that is a `let`", () => {
		expectVerdict(false, declarations(1, LocalKind.let), 1);
		expectVerdict(true, declarations(1, LocalKind.variable), 1);
	});

	test.for(["", "1n", "0x1f", "-1", "1_0", "a"])("a BigInt whose text is %j", (text) => {
		const bigInt = (of: string) => (writer: BodyWriter, names: NameTable) => {
			writer.emit(HirOp.BigInt, writer.name(names.intern(of), 1), 1);
			writer.emit(HirOp.Drop, 0, 1);
		};
		expectVerdict(false, bigInt(text));
		expectVerdict(true, bigInt("10"));
	});

	test.for([
		[
			"a parameter",
			(writer: BodyWriter, name: number): void => {
				writer.local(name, LocalKind.variable, 1);
			},
		],
		[
			"a property",
			(writer: BodyWriter, name: number): void => {
				writer.emit(HirOp.Null, 0, 1);
				writer.emit(HirOp.GetNamed, writer.name(name, 1), 1);
				writer.emit(HirOp.Drop, 0, 1);
			},
		],
		[
			"an outer slot",
			(writer: BodyWriter, name: number): void => {
				writer.outer(name, 1);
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
			writer.emit(HirOp.SmallInt, 1, 0);
			writer.emit(op, writer.outer(names.intern("a"), 0), 0);
			if (op === HirOp.WriteBinding) writer.emit(HirOp.Drop, 0, 1);
		};
		expectVerdict(false, assigned(HirOp.InitializeBinding));
		expectVerdict(true, assigned(HirOp.WriteBinding));
	});

	const number = (writer: BodyWriter) => writer.emit(HirOp.SmallInt, 1, 1);

	/** Writes operations on two outer names, of which the first is the operand 0 here. */
	const onOuterNames =
		(...operations: ReadonlyArray<readonly [op: HirOp, operand?: number]>) =>
		(writer: BodyWriter, names: NameTable) => {
			const slots = ["a", "b"].map((name) => writer.outer(names.intern(name), 1));
			for (const [op, operand = 0] of operations) {
				const isOfBinding = OPERATIONS[op]!.operand === OperandKind.binding;
				writer.emit(op, isOfBinding ? slots[operand]! : operand, 1);
			}
			writer.emit(HirOp.Drop, 0, 1);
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

	/** An `if` around what `write` writes. */
	const branch = (writer: BodyWriter, write: () => void) => {
		number(writer);
		writer.open(HirOp.If, 1);
		write();
		writer.close(HirOp.EndIf);
	};

	test("a region that another kind of end closes", () => {
		const region = (end: HirOp) => (writer: BodyWriter) => {
			writer.open(HirOp.Label, 1);
			writer.close(end);
		};
		expectVerdict(false, region(HirOp.EndIf));
		expectVerdict(true, region(HirOp.EndLabel));
	});

	test("the end of a region that nothing starts", () => {
		expectVerdict(false, (writer) => writer.emit(HirOp.EndIf, 0, 1));
	});

	test("a region that nothing ends", () => {
		expectVerdict(false, (writer) => {
			writer.open(HirOp.Label, 1);
			writer.settle(0, 1);
		});
	});

	test("a region that ends before or after its start says", () => {
		const region = (span: number) => (writer: BodyWriter) => {
			writer.open(HirOp.Label, 1);
			branch(writer, () => {});
			writer.close(HirOp.EndLabel);
			writer.settle(0, span);
		};
		expectVerdict(true, region(4));
		for (const span of [-1, 0, 3, 5, 100]) expectVerdict(false, region(span));
	});

	test("a region that takes a value from before it", () => {
		const region = (write: (writer: BodyWriter) => void) => (writer: BodyWriter) => {
			number(writer);
			number(writer);
			writer.open(HirOp.And, 1);
			write(writer);
			writer.close(HirOp.EndLogical);
			writer.emit(HirOp.StrictEq, 0, 1);
			writer.emit(HirOp.Drop, 0, 1);
		};
		expectVerdict(true, region(number));
		expectVerdict(
			false,
			region((writer) => {
				writer.emit(HirOp.StrictEq, 0, 1);
				number(writer);
				number(writer);
			}),
		);
	});

	test("a region that takes a value from before the one around it", () => {
		const region = (takes: boolean) => (writer: BodyWriter) => {
			number(writer);
			number(writer);
			writer.open(HirOp.Chain, 1);
			writer.open(HirOp.And, 1);
			if (takes) writer.emit(HirOp.StrictEq, 0, 1);
			number(writer);
			writer.close(HirOp.EndLogical);
			if (takes) number(writer);
			writer.close(HirOp.EndChain);
			writer.emit(HirOp.StrictEq, 0, 1);
			writer.emit(HirOp.Drop, 0, 1);
		};
		expectVerdict(true, region(false));
		expectVerdict(false, region(true));
	});

	test("a link of an optional chain outside of one", () => {
		const link = (op: HirOp, end: HirOp) => (writer: BodyWriter) => {
			number(writer);
			writer.open(op, 1);
			writer.emit(HirOp.ChainLink, 0, 1);
			if (end === HirOp.EndLogical) number(writer);
			writer.close(end);
			writer.emit(HirOp.Drop, 0, 1);
		};
		expectVerdict(true, link(HirOp.Chain, HirOp.EndChain));
		expectVerdict(false, link(HirOp.And, HirOp.EndLogical));
		expectVerdict(false, (writer) => {
			number(writer);
			writer.emit(HirOp.ChainLink, 0, 1);
			writer.emit(HirOp.Drop, 0, 1);
		});
	});

	/** A loop in a statement with a label, and in that a branch that jumps to `target`. */
	const jump = (op: HirOp, target: number) => (writer: BodyWriter) => {
		writer.open(HirOp.Label, 1);
		writer.open(HirOp.While, 1);
		number(writer);
		writer.turn(HirOp.WhileBody);
		branch(writer, () => writer.emit(op, target, 1));
		writer.close(HirOp.EndWhile);
		writer.close(HirOp.EndLabel);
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
			writer.emit(HirOp.Break, 0, 1);
		});
	});

	test("a jump to a loop from its test", () => {
		expectVerdict(false, (writer) => {
			writer.open(HirOp.While, 1);
			writer.emit(HirOp.Break, 0, 1);
			number(writer);
			writer.turn(HirOp.WhileBody);
			writer.close(HirOp.EndWhile);
		});
	});

	test.for([
		["a call without its callee", HirOp.Call, 1],
		["a method call without its method", HirOp.CallMethod, 0],
		["a constructor below the first value", HirOp.ConstructorText, 1],
	] as const)("%s", ([, op, operand]) => {
		expectVerdict(false, (writer) => {
			writer.emit(HirOp.SmallInt, 1, 1);
			writer.emit(op, operand, 1);
			writer.emit(HirOp.Drop, 0, 1);
		});
	});
});

test("a body with any one word damaged is rejected or still lowers", () => {
	const { functions, names } = parsed(
		[
			`function f(a) { "s"; let b = a.c, d = 10n; { const e = 1.5; d += e } b[a](d, "t").c++; return new a.b(typeof b) }`,
			"function g(a, b) { x: for (let i = 0; !(a && i) || b; i++) { if (a?.b?.[i](b)) continue; else break x } do { a.c ??= (a, b) } while (!a); while (b) { throw a ? b : 1 } delete a?.b; new (a || b?.c)() }",
			"function h(a) { y = a(z); (y) = typeof z; y += Math.max(String(a), Number?.(a)); w ||= (y)++ - Math?.imul(w(1), 2); y = z ? (y, 1) : a[y]; return new w.a(-y) }",
		].join("\n"),
	);
	const wrong: Array<string> = [];
	for (const { body } of functions) damageWords(body);
	expect(wrong).toEqual([]);

	function damageWords(body: SealedBody): void {
		for (let index = 0; index < body.length; index++) {
			const word = body[index]!;
			// Another operand, another operation, and what no field can be.
			for (const damage of [
				word + 1,
				word - 1,
				word + 256,
				word - 256,
				0,
				-1,
				2 ** 31 - 1,
			]) {
				const damaged = Int32Array.from(body);
				damaged[index] = damage;
				try {
					verifyHir(damaged, names);
				} catch (error) {
					if (error instanceof VerificationError || error instanceof NameTableError)
						continue;
					wrong.push(`${index}=${damage}: verifying throws ${String(error)}`);
					continue;
				}
				try {
					lowered(damaged, names, 0);
				} catch (error) {
					wrong.push(`${index}=${damage}: lowering throws ${String(error)}`);
				}
			}
		}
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
