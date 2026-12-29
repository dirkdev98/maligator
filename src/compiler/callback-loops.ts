import { ArrayIterationMethod } from "./abi.ts";
import type { BodyWriter, WithBodies } from "./body-writer.ts";
import type { Growth } from "./code-size.ts";
import { isConstant, Op } from "./ir.ts";
import type { FamilyIr } from "./ir.ts";
import { runtime } from "./runtime-operations.ts";

/**
 * Runs the callback of an array method in the function that passes it. `a.forEach(f)` with a
 * function that is written for the call becomes a loop around the body of `f`, which reads
 * what it captures from where the function has it. The call itself stays for a receiver that
 * is no plain Array, or whose method the program replaced, and only that path still makes
 * the closure.
 *
 * The loop does what the specification has the method do, in the same order: it takes the
 * length once, looks each element up when it gets there, since the callback can change the
 * array and its prototypes, and leaves out those that aren't there where the method does.
 */

/** How the loop of a method treats the elements, and what it gives. */
interface Method {
	/** The method's place in the runtime's list of them. */
	readonly id: number;
	/** Whether a missing element is passed as undefined instead of left out. */
	readonly dense?: true;
	readonly backwards?: true;
	/** The answer of the callback that ends the loop. */
	readonly stopsAt?: boolean;
	readonly gives:
		| "nothing"
		| "whether"
		| "element"
		| "index"
		| "results"
		| "kept"
		| "total";
}

const METHODS: ReadonlyMap<string, Method> = new Map<string, Method>([
	["forEach", { id: ArrayIterationMethod.forEach, gives: "nothing" }],
	["some", { id: ArrayIterationMethod.some, stopsAt: true, gives: "whether" }],
	["every", { id: ArrayIterationMethod.every, stopsAt: false, gives: "whether" }],
	[
		"find",
		{ id: ArrayIterationMethod.find, dense: true, stopsAt: true, gives: "element" },
	],
	[
		"findIndex",
		{ id: ArrayIterationMethod.findIndex, dense: true, stopsAt: true, gives: "index" },
	],
	["map", { id: ArrayIterationMethod.map, gives: "results" }],
	["filter", { id: ArrayIterationMethod.filter, gives: "kept" }],
	["reduce", { id: ArrayIterationMethod.reduce, gives: "total" }],
	[
		"reduceRight",
		{ id: ArrayIterationMethod.reduceRight, backwards: true, gives: "total" },
	],
	[
		"findLast",
		{
			id: ArrayIterationMethod.findLast,
			dense: true,
			backwards: true,
			stopsAt: true,
			gives: "element",
		},
	],
	[
		"findLastIndex",
		{
			id: ArrayIterationMethod.findLastIndex,
			dense: true,
			backwards: true,
			stopsAt: true,
			gives: "index",
		},
	],
]);

const Runtime = {
	arrayAppend: runtime("arrayAppend"),
	arrayAppendHoles: runtime("arrayAppendHoles"),
	arrayLoop: runtime("arrayLoop"),
	arrayReserve: runtime("arrayReserve"),
};

/** How a call of an array method with a function that is written for it runs that function. */
export interface CallbackLoop {
	readonly method: Method;
	/** The operation that makes the function. */
	readonly closure: number;
}

/** The most that any method's loop adds around the body of its callback. */
export const LOOP: Growth = { operations: 22, bytes: 824 };
/** The operations of a loop that end their block when a handler surrounds it. */
export const LOOP_CHECKS = 8;

/** What a compact family and a graph both have of their operations. */
type CallColumns = Pick<FamilyIr, "names"> &
	Readonly<Record<"op" | "a" | "b" | "c" | "operands", ArrayLike<number>>>;

/** The loop that can take the place of a call, as far as the call and its callee tell. */
export function callbackLoop(ir: CallColumns, call: number): CallbackLoop | undefined {
	if (ir.op[call] !== Op.CallMethod) return undefined;
	const read = ir.a[call]!;
	const first = ir.b[call]!;
	const count = ir.c[call]!;
	if (count < 2) return undefined;
	const closure = ir.operands[first + 1]!;
	if (
		ir.op[closure] !== Op.Closure ||
		ir.op[read] !== Op.GetNamed ||
		ir.a[read] !== ir.operands[first]
	)
		return undefined;
	const method = METHODS.get(ir.names[ir.b[read]!]!);
	if (method === undefined) return undefined;
	// Without a first total, it is the first element that is there, or an error.
	if (method.gives === "total" && count < 3) return undefined;
	return { method, closure };
}

/**
 * Writes the loop of a call at the end of `before`. Returns the block that goes on after it.
 */
export function writeLoop(
	writer: BodyWriter,
	call: number,
	method: Method,
	callback: WithBodies,
	captured: (binding: string) => number,
	before: Array<number>,
): Array<number> {
	const { graph } = writer;
	const position = graph.position[call]!;
	const add = (body: Array<number>, op: number, a = 0, b = 0, c = 0): number => {
		const index = writer.operation(op, position, a, b, c);
		body.push(index);
		return index;
	};
	const number = (body: Array<number>, value: number): number =>
		add(body, Op.Number, graph.constants.push(value) - 1);
	const branch = (
		body: Array<number>,
		condition: number,
		truthy: number,
		falsy: number,
	) => add(body, Op.Branch, condition, truthy, falsy);
	const runtimeCall = (
		body: Array<number>,
		code: number,
		operands: ReadonlyArray<number>,
	): number => {
		const first = graph.operands.length;
		graph.operands.push(...operands);
		return add(body, Op.Runtime, code, first, operands.length);
	};

	const first = graph.b[call]!;
	const operands = graph.operands.slice(first, first + graph.c[call]!);
	const receiver = operands[0]!;
	const { gives, stopsAt, backwards = false } = method;
	const total = gives === "total" ? operands[2] : undefined;

	const start = before.length;
	const zero = number(before, 0);
	const one = number(before, 1);
	const length = runtimeCall(before, Runtime.arrayLoop, [
		graph.a[call]!,
		receiver,
		number(before, method.id),
	]);
	const [enter, header, element, run, next, done, miss, after] = Array.from(
		{ length: 8 },
		() => writer.newBlock(),
	) as [number, number, number, number, number, number, number, number];
	const block = (at: number) => graph.blocks[at]!;
	branch(before, add(before, Op.Ge, length, zero), enter, miss);

	const made =
		gives === "results"
			? runtimeCall(block(enter), Runtime.arrayReserve, [length])
			: gives === "kept"
				? add(block(enter), Op.Array)
				: undefined;
	const initial = backwards ? add(block(enter), Op.Sub, length, one) : zero;
	const passed = total === undefined ? [initial] : [initial, total];
	block(enter).push(writer.jump(header, position, passed));

	const index = add(block(header), Op.Phi);
	const soFar = total === undefined ? undefined : add(block(header), Op.Phi);
	const goesOn = backwards
		? add(block(header), Op.Ge, index, zero)
		: add(block(header), Op.Lt, index, length);
	branch(block(header), goesOn, element, done);

	/** Goes on with the next element from the end of a block. */
	const advance = (from: Array<number>, value = soFar) =>
		from.push(writer.jump(next, position, value === undefined ? [] : [value]));
	const value = add(
		block(element),
		Op.PresentElement,
		receiver,
		index,
		method.dense ? 1 : 0,
	);
	if (method.dense) block(element).push(writer.jump(run, position, []));
	else {
		const missing = writer.newBlock();
		branch(block(element), add(block(element), Op.IsEmpty, value), missing, run);
		if (gives === "results")
			runtimeCall(block(missing), Runtime.arrayAppendHoles, [made!, one]);
		advance(block(missing));
	}

	const undefinedValue = add(before, Op.Undefined);
	const given = [...(soFar === undefined ? [] : [soFar]), value, index, receiver];
	const returned = writer.place(callback, block(run), {
		receiver: (total === undefined ? operands[2] : undefined) ?? undefinedValue,
		argument: (at) => given[at] ?? undefinedValue,
		captured,
		call: position,
	});
	for (const { block: from, values } of returned) {
		const answer = values[0]!;
		if (gives === "nothing") advance(from);
		else if (gives === "total") advance(from, answer);
		else if (gives === "results") {
			runtimeCall(from, Runtime.arrayAppend, [made!, answer]);
			advance(from);
		} else {
			const yes = writer.newBlock();
			const no = writer.newBlock();
			branch(from, answer, yes, no);
			const [ends, stays] = stopsAt === false ? [no, yes] : [yes, no];
			if (gives === "kept") {
				runtimeCall(block(ends), Runtime.arrayAppend, [made!, value]);
				advance(block(ends));
			} else {
				const found =
					gives === "element"
						? value
						: gives === "index"
							? index
							: add(block(ends), Op.Boolean, stopsAt ? 1 : 0);
				block(ends).push(writer.jump(after, position, [found]));
			}
			advance(block(stays));
		}
	}

	const nextTotal = total === undefined ? undefined : add(block(next), Op.Phi);
	const nextIndex = add(block(next), backwards ? Op.Sub : Op.Add, index, one);
	block(next).push(
		writer.jump(
			header,
			position,
			nextTotal === undefined ? [nextIndex] : [nextIndex, nextTotal],
		),
	);

	const whole =
		made ??
		soFar ??
		(gives === "whether"
			? add(block(done), Op.Boolean, stopsAt ? 0 : 1)
			: gives === "index"
				? number(block(done), -1)
				: undefinedValue);
	block(done).push(writer.jump(after, position, [whole]));

	const called = writer.operation(
		Op.CallMethod,
		position,
		graph.a[call],
		first,
		graph.c[call],
	);
	block(miss).push(called, writer.jump(after, position, [called]));

	const result = add(block(after), Op.Phi);
	writer.forward.set(call, result);
	// The constants of the loop go ahead of what may leave the block.
	const constants = before.slice(start).filter((at) => isConstant(graph.op[at]!));
	const others = before.slice(start).filter((at) => !isConstant(graph.op[at]!));
	before.splice(start, before.length, ...constants, ...others);
	return block(after);
}
