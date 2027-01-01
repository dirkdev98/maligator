import { directSource } from "../capture-transport.ts";
import type { CaptureTransport, OwnBinding } from "../capture-transport.ts";
import { NO_SOURCE } from "../ir.ts";
import type { LoweredFamily } from "../lowered-declaration.ts";
import { emitRuntime } from "../ssa.ts";
import type { SsaBuilder } from "../ssa.ts";
import { emitString } from "../string-emission.ts";
import type { HiddenBinding, PrivateName } from "./family.ts";
import { BodyReader, HirOp, operationSet } from "./hir.ts";
import type { FunctionHir } from "./hir.ts";
import type { NameTable } from "./names.ts";

/** Reads a constant that this function has, or that it holds. */
export function readHidden(
	builder: SsaBuilder,
	captures: CaptureTransport,
	{ name, binding, place, constant }: HiddenBinding,
	position: number,
): number {
	if (constant !== undefined) return emitString(builder, constant, position);
	const value = captures.read(binding!, position);
	return place === undefined
		? value
		: emitRuntime(builder, "readContext", position, [
				value,
				builder.number(place, position),
				emitString(builder, name, position),
			]);
}

/** Such a constant in the function that has it. */
export interface OwnHidden {
	readonly hidden: HiddenBinding;
	/** What gets the value, for one that isn't in a cell. */
	readonly own: OwnBinding | undefined;
}

/** Gives a constant its value, ahead of all code that reads it other than from a cell. */
export function initializeHidden(
	builder: SsaBuilder,
	captures: CaptureTransport,
	{ hidden, own }: OwnHidden,
	value: number,
): void {
	const { binding, place } = hidden;
	if (own !== undefined) own.source = directSource(value);
	else
		emitRuntime(builder, "initializeContext", NO_SOURCE, [
			captures.read(binding!, NO_SOURCE),
			builder.number(place!, NO_SOURCE),
			value,
		]);
}

/** What a function has of its own for all classes in it, and what those say of it. */
export class ClassNames {
	/** How many classes it has started with. */
	classes = 0;
	readonly initializers: Array<LoweredFamily["initializers"][number]> = [];
	#declared: Map<string, number> | undefined;
	/** Where each outermost loop of the function starts and ends. */
	#loops: ReadonlyArray<readonly [start: number, end: number]> | undefined;

	/** Whether a loop of the function has the operation that its `reader` is at. */
	isInLoop(reader: BodyReader): boolean {
		this.#loops ??= outermostLoops(reader);
		return this.#loops.some(([start, end]) => start < reader.pc && reader.pc < end);
	}

	/** The key of the next binding called `name`, which has a number from the second one on. */
	keyOf(name: string): string {
		const declared = (this.#declared ??= new Map<string, number>());
		const number = (declared.get(name) ?? 0) + 1;
		declared.set(name, number);
		return number === 1 ? name : `${name}#${number}`;
	}
}

const LOOP_STARTS = operationSet([
	HirOp.While,
	HirOp.Do,
	HirOp.For,
	HirOp.ForIn,
	HirOp.ForOf,
	HirOp.ForAwaitOf,
]);
const LOOP_ENDS = operationSet([
	HirOp.EndWhile,
	HirOp.EndDo,
	HirOp.EndFor,
	HirOp.EndIteration,
]);
const LOOP_ENDPOINTS = LOOP_STARTS.map((isStart, op) => isStart | LOOP_ENDS[op]!);

function outermostLoops({
	body,
	table,
}: BodyReader): ReadonlyArray<readonly [start: number, end: number]> {
	const reader = new BodyReader(body, table);
	const loops: Array<readonly [start: number, end: number]> = [];
	let depth = 0;
	let start = 0;
	while (reader.nextOf(LOOP_ENDPOINTS)) {
		if (LOOP_STARTS[reader.op] === 1) {
			if (depth++ === 0) start = reader.pc;
		} else if (--depth === 0) loops.push([start, reader.pc]);
	}
	return loops;
}

/** The private names of a class for the code that is in it. */
export interface PrivateNamesOf {
	/** Where the class starts in its function. */
	readonly start: number;
	/** Whether the class has a name, which has a scope that starts there too. */
	readonly hasName: boolean;
	readonly privates: ReadonlyMap<string, PrivateName>;
}

const NO_NAMES: ReadonlySet<string> = new Set();
const PRIVATE_NAMES = operationSet([
	HirOp.ClassBody,
	HirOp.EndClass,
	HirOp.PrivateMember,
	HirOp.PrivateKey,
	HirOp.Function,
]);
const freeNames = new WeakMap<FunctionHir, ReadonlySet<string>>();

/** The private names, each with its `#`, that a function takes from the classes around it. */
export function freePrivateNames(
	written: FunctionHir,
	names: NameTable,
): ReadonlySet<string> {
	const pending = [written];
	for (let at = pending.at(-1); at !== undefined; at = pending.at(-1)) {
		const { length } = pending;
		if (!freeNames.has(at))
			for (const each of at.functions) if (!freeNames.has(each)) pending.push(each);
		if (pending.length > length) continue;
		if (!freeNames.has(at)) freeNames.set(at, findFreeNames(at, names));
		pending.pop();
	}
	return freeNames.get(written)!;
}

/** Does so for a function whose own functions are known. */
function findFreeNames(
	{ body, functions }: FunctionHir,
	names: NameTable,
): ReadonlySet<string> {
	const reader = new BodyReader(body, names);
	let used: Set<string> | undefined;
	/** For each class that is open: its names, and those that the code around it uses. */
	const classes: Array<{ declared: Set<string>; around: Set<string> | undefined }> = [];
	while (reader.nextOf(PRIVATE_NAMES)) {
		const { op, operand } = reader;
		if (op === HirOp.ClassBody) {
			classes.push({ declared: new Set(), around: used });
			used = undefined;
		} else if (op === HirOp.EndClass) {
			const { declared, around } = classes.pop()!;
			const inside: Set<string> | undefined = used;
			used = around;
			// A class can use a name ahead of its declaration.
			for (const name of inside ?? NO_NAMES)
				if (!declared.has(name)) (used ??= new Set()).add(name);
		} else if (op === HirOp.PrivateMember)
			classes.at(-1)!.declared.add(reader.name(operand));
		else if (op === HirOp.PrivateKey) (used ??= new Set()).add(reader.name(operand));
		else
			for (const name of freeNames.get(functions[operand]!)!)
				(used ??= new Set()).add(name);
	}
	return used ?? NO_NAMES;
}
