import { describe, expect, test } from "vitest";
import {
	attach,
	BodyReader,
	detach,
	encode,
	Header,
	HirOp,
	MAX_OPERAND,
	OperandKind,
	OPERATIONS,
} from "../../src/compiler/frontend/hir.ts";
import type { Operation } from "../../src/compiler/frontend/hir.ts";
import { lowerBody } from "../../src/compiler/frontend/lower.ts";
import { NameTable } from "../../src/compiler/frontend/names.ts";
import { printHir } from "../../src/compiler/frontend/print-hir.ts";
import type { Rejection } from "../../src/compiler/frontend/rejection.ts";
import { verifyHir } from "../../src/compiler/frontend/verify-hir.ts";
import { BodyWriter } from "../../src/compiler/frontend/writer.ts";
import { VerificationError } from "../../src/compiler/verify-ssa.ts";
import { lowered, parsed } from "./frontend-testing.ts";

/** A writer in a function `f` that has no operations yet, at offset 0. */
function writerOfF(): { names: NameTable; writer: BodyWriter } {
	const names = new NameTable();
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
	["bindings", (writer: BodyWriter) => writer.local(1, 30)],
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
	const F = 'function f() { return "B" + "A" }';

	test("detach as exactly the ones that the function uses", () => {
		const { functions, names } = parsed(
			`function other(x, y) { return "z" + x + y }\nfunction f(a, b) { return a + "one" + 10n + a }`,
		);
		expect(detach(functions[1]!.body, names).names).toEqual(["f", "a", "b", "one", "10"]);
	});

	test("attach to a table with other numbers for the same SSA", () => {
		const { functions, names } = parsed(`function first() { return "A" }\n${F}`);
		const { body, start } = functions[1]!;
		const others = new NameTable();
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
				lowerBody(body, names, { family: "f", origin: 0, fixedBuiltins: true }),
		],
	] as const satisfies ReadonlyArray<
		readonly [string, (...args: Parameters<typeof verifyHir>) => unknown]
	>)("are an error for whoever %s it with another table", ([, read]) => {
		const before = parsed(`function pad() { return "A" }\n${F}`);
		const after = parsed(`function pad() { return "B" }\n${F}`);
		expect(() => read(before.functions[1]!.body, before.names)).not.toThrow();
		expect(() => read(before.functions[1]!.body, after.names)).toThrow(/name table/);
	});

	test("don't attach without a text for each", () => {
		const { functions, names } = parsed(F);
		const detached = detach(functions[0]!.body, names);
		expect(() =>
			attach({ ...detached, names: detached.names.slice(1) }, new NameTable()),
		).toThrow(/2 texts for 3 names/);
	});
});

describe("the lowerer takes what the validator accepts:", () => {
	/** A function that evaluates `operation` on as many numbers as it takes, and little else. */
	function minimalBody(code: number, { pops, pushes, operand }: Operation) {
		const { names, writer } = writerOfF();
		const parameter = writer.local(names.intern("a"), 1);
		const operands: Readonly<Record<Operation["operand"], number>> = {
			[OperandKind.none]: 0,
			[OperandKind.local]: parameter,
			[OperandKind.integer]: 1,
			[OperandKind.constant]: writer.constant(1.5, 1),
			[OperandKind.name]: writer.name(names.intern("1"), 1),
			[OperandKind.boolean]: 1,
		};
		for (let count = 0; count < pops; count++) writer.emit(HirOp.SmallInt, 1, 1);
		writer.emit(code as HirOp, operands[operand], 1);
		for (let count = 0; count < pushes; count++) writer.emit(HirOp.Drop, 0, 1);
		return { body: writer.seal({ ...FACTS, parameters: 1 }), names };
	}

	const operations = OPERATIONS.flatMap((operation, code) =>
		operation === undefined ? [] : [[operation.name, code, operation] as const],
	);

	test.for(operations)("%s", ([, code, operation]) => {
		const { body, names } = minimalBody(code, operation);
		expect(() => lowered(body, names, 0)).not.toThrow();
	});
});

describe("the validator rejects a body with", () => {
	interface Damage {
		readonly body: Int32Array;
		readonly reader: BodyReader;
		readonly names: NameTable;
	}

	/** Expects a verified `return a * 1.5 + "b"`, operations 0 to 5, to fail after `damage`. */
	function expectViolation(damage: (parts: Damage) => Int32Array | void): void {
		const { functions, names } = parsed('function f(a) { return a * 1.5 + "b" }');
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

	test("a part of the header", () => {
		expectViolation(({ body }) => body.slice(0, 3));
	});

	test("an unknown operation", () => {
		expectViolation(({ body, reader }) => {
			body[reader.operations] = 0;
		});
	});

	test.for([
		["a local", 0, HirOp.ReadBinding, 1],
		["a slot of another function", 0, HirOp.ReadBinding, -1],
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

	test("a local that no operation initializes", () => {
		expectViolation(({ body }) => {
			body[Header.parameters] = 0;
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
});
