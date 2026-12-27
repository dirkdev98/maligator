import { Worker } from "node:worker_threads";
import { describe, expect, test } from "vitest";
import {
	attach,
	BodyReader,
	detach,
	encode,
	Header,
	HirOp,
	LocalKind,
	MAX_OPERAND,
	NameTableError,
	OperandKind,
	OPERATIONS,
	popsOf,
} from "../../src/compiler/frontend/hir.ts";
import type { Operation } from "../../src/compiler/frontend/hir.ts";
import { lowerBody } from "../../src/compiler/frontend/lower.ts";
import { NameTable } from "../../src/compiler/frontend/names.ts";
import { printHir } from "../../src/compiler/frontend/print-hir.ts";
import type { Rejection } from "../../src/compiler/frontend/rejection.ts";
import { verifyHir } from "../../src/compiler/frontend/verify-hir.ts";
import { BodyWriter } from "../../src/compiler/frontend/writer.ts";
import { VerificationError } from "../../src/compiler/verify-ssa.ts";
import { lowered, MODULE, parsed } from "./frontend-testing.ts";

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
	["bindings", (writer: BodyWriter) => writer.local(1, LocalKind.variable, 30)],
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
		expect(() => read(before.functions[1]!.body, after.names)).toThrow(NameTableError);
	});

	test("don't attach to a damaged body", () => {
		const { functions, names } = parsed(F);
		const detached = detach(functions[0]!.body, names);
		const longer = Int32Array.from(detached.body);
		const cutOff = longer.slice(0, 3);
		longer[Header.operations] = 1_000_000;
		for (const body of [longer, cutOff, new Int32Array()])
			expect(() => attach({ ...detached, body }, new NameTable())).toThrow(
				VerificationError,
			);
	});

	test("don't attach without a text for each", () => {
		const { functions, names } = parsed(F);
		const detached = detach(functions[0]!.body, names);
		expect(() =>
			attach({ ...detached, names: detached.names.slice(1) }, new NameTable()),
		).toThrow(VerificationError);
	});
});

describe("the lowerer takes what the validator accepts:", () => {
	/**
	 * A function that evaluates `operation` on as many numbers as it takes, and little else but
	 * `use`, which takes one value and leaves one.
	 */
	function minimalBody(
		code: number,
		operation: Operation,
		use: (writer: BodyWriter) => void = () => {},
	) {
		const { names, writer } = writerOfF();
		const operand = {
			[OperandKind.none]: 0,
			[OperandKind.local]: writer.local(names.intern("a"), LocalKind.variable, 1),
			[OperandKind.integer]: 1,
			[OperandKind.constant]: writer.constant(1.5, 1),
			[OperandKind.name]: writer.name(names.intern("1"), 1),
			[OperandKind.boolean]: 1,
			[OperandKind.arguments]: 2,
			[OperandKind.depth]: 1,
		}[operation.operand];
		// A depth is of a value that stays where it is, under as many others.
		const kept = operation.operand === OperandKind.depth ? operand + 1 : 0;
		const pops = popsOf(operation, operand);
		for (let count = 0; count < kept + pops; count++) writer.emit(HirOp.SmallInt, 1, 1);
		writer.emit(code as HirOp, operand, 1);
		const left = kept + operation.pushes;
		if (left > 0) use(writer);
		for (let count = 1; count < left; count++) writer.emit(HirOp.StrictEq, 0, 1);
		if (left > 0) writer.emit(HirOp.Drop, 0, 1);
		return { body: writer.seal({ ...FACTS, parameters: 1 }), names };
	}

	const operations = OPERATIONS.flatMap((operation, code) =>
		operation === undefined ? [] : [[operation.name, code, operation] as const],
	);

	test.for(operations)("%s", ([, code, operation]) => {
		const { body, names } = minimalBody(code, operation);
		expect(() => lowered(body, names, 0)).not.toThrow();
	});

	// The text of a constructor is made of the operations that its value comes from.
	test.for(operations)("a construction of -%s", ([, code, operation]) => {
		const { body, names } = minimalBody(code, operation, (writer) => {
			writer.emit(HirOp.Neg, 0, 1);
			writer.emit(HirOp.ConstructorText, 0, 1);
			writer.emit(HirOp.Construct, 0, 1);
		});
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

	test.for([0, 3])("%d words of its header", (length) => {
		expectViolation(({ body }) => body.slice(0, length));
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
	] as const)("half a character in the name of %s", ([, write]) => {
		const named = (text: string) => (writer: BodyWriter, names: NameTable) =>
			write(writer, names.intern(text));
		expectVerdict(false, named("a\ud800"));
		expectVerdict(true, named("a\ud83d\ude00"));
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
		`function f(a) { "s"; let b = a.c, d = 10n; { const e = 1.5; d += e } b[a](d, "t").c++; return new a.b(typeof b) }`,
	);
	const { body } = functions[0]!;
	const wrong: Array<string> = [];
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
	expect(wrong).toEqual([]);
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
		const ids = [new NameTable().id, new NameTable().id, ...threads.flat()];
		expect(new Set(ids).size).toBe(ids.length);
	});

	test.for([1, 2_047, 2_048, 1_000_000])("fits in a body on thread %d", (thread) => {
		const names = new NameTable(thread);
		const { functions } = parsed("function f(x) { return x }", { ...MODULE, names });
		expect(() => verifyHir(functions[0]!.body, names)).not.toThrow();
	});
});
