import { HirOp } from "./hir.ts";
import type { BodyReader } from "./hir.ts";

/**
 * What only the whole of a function tells about its bindings and the functions in it: which
 * bindings they share a cell for, and when those of declarations are made. The binder finds it
 * and the lowerer takes it as given. It is a part of the sealed body, as nothing outside the
 * function has a say in it.
 */
export interface ClosurePlan {
	/** The cells among the parameters, `var`s and functions of the function itself. */
	readonly variables: ReadonlyArray<Cell>;
	/**
	 * Those among the `var`s and functions of a part that has its own: a body whose parameters run
	 * code, or a static block. By where the scope of that starts in the function.
	 */
	readonly innerVariables: ReadonlyMap<number, ReadonlyArray<Cell>>;
	/**
	 * By the operation that makes a function in a block of sloppy code: the local of the function
	 * around it that gets it too, where it is declared.
	 */
	readonly hoisted: ReadonlyMap<number, number>;
	/** What a direct `eval` in the function or in one in it can name, from the inside out. */
	readonly visible: ReadonlyArray<VisibleScope>;
	/** What happens further on, by the operation that it comes before. */
	readonly steps: ReadonlyArray<PlanStep>;
}

/** The names of a scope that the operations from `from` up to `to` have, each of which has a cell. */
export interface VisibleScope {
	/** Where it starts in the function. */
	readonly start: number;
	readonly from: number;
	readonly to: number;
	/** In the order in which the scope declares them. */
	readonly slots: ReadonlyArray<number>;
	readonly kind: VisibleKind;
}

export const VisibleKind = {
	lexical: 0,
	/** The parameters, `var`s and functions of the function or of a part of it, also if it has none. */
	variables: 1,
	/** The name of a `catch`, which a `var` in its block can have as well. */
	catchName: 2,
	/** The name that a function expression has for itself. */
	self: 3,
} as const;
export type VisibleKind = (typeof VisibleKind)[keyof typeof VisibleKind];

/**
 * A binding that lives in a context. The function and all functions in it then find the same
 * one, where any other binding is a copy that a function takes when it is made.
 */
export interface Cell {
	/** The slot of the local. */
	readonly slot: number;
	/**
	 * From where on a function can have the context, which may lie between two positions. It is
	 * infinite if none ever has it, and only the binding itself needs one.
	 */
	readonly captured: number;
}

/** What comes right before the operation at index `at`. */
export interface PlanStep {
	readonly at: number;
	/**
	 * The cells of a block, a loop or the statements of the function, in the order in which that
	 * declares them. They get one context when the code goes into it.
	 */
	readonly cells: ReadonlyArray<Cell>;
	/**
	 * The functions of declarations that are made here, which can all use each other: the index
	 * of the operation that makes each. Of a name that is declared twice only the last one is
	 * ever made, and one that nothing uses isn't made at all.
	 */
	readonly functions: ReadonlyArray<number>;
	/** The functions are there from the start of their scope, ahead of its first statement. */
	readonly isStart?: true;
}

/** The plan of a function that shares nothing with others and has none to make early. */
const NO_CLOSURES: ClosurePlan = {
	variables: [],
	innerVariables: new Map(),
	hoisted: new Map(),
	visible: [],
	steps: [],
};

/** Stands for an operation and a time that never come. */
export const NEVER = 2 ** 31 - 1;
/** Stand in place of an operation for the variables of a function and those of a part of it. */
export const AT_ENTRY = -2;
export const AT_PART = -1;

/** A step as the binder finds it. Of those at one operation, the one of the outer scope is first. */
export interface DraftStep {
	/** The operation that it comes before, or `AT_ENTRY` or `AT_PART`. */
	readonly at: number;
	readonly start: number;
	readonly depth: number;
	/** The slot of each cell, followed by its time. */
	readonly cells: ReadonlyArray<number>;
	readonly functions: ReadonlyArray<number>;
	/** As in `PlanStep`. */
	readonly isStart?: true;
}

/**
 * The plan as the words of a sealed body: the number of cells of the function itself and those,
 * each with its slot and the time from which on a function can have it, then the number of parts
 * with cells and the same for each after where it starts, then the number of hoisted functions and
 * those, each with its operation and slot, then the number of visible scopes and each of those,
 * and then the steps, each with its operation, how many cells and functions it has, and those.
 * The number of functions is inverted if they are there from the start of their scope.
 * Times count from `origin`.
 */
export function sealPlan(
	steps: Array<DraftStep>,
	hoisted: ReadonlyArray<number>,
	visible: ReadonlyArray<VisibleScope>,
	origin: number,
): ReadonlyArray<number> {
	steps.sort(
		(left, right) =>
			left.at - right.at || left.start - right.start || left.depth - right.depth,
	);
	const words: Array<number> = [];
	const addCells = (cells: ReadonlyArray<number>) => {
		for (let index = 0; index < cells.length; index += 2) {
			const time = cells[index + 1]!;
			words.push(cells[index]!, time === NEVER ? NEVER : time - origin);
		}
	};
	let first = 0;
	const own = steps[first]?.at === AT_ENTRY ? steps[first++]!.cells : [];
	words.push(own.length / 2);
	addCells(own);
	const parts = steps.filter(({ at }) => at === AT_PART);
	first += parts.length;
	words.push(parts.length);
	for (const { start, cells } of parts) {
		words.push(start - origin / 4, cells.length / 2);
		addCells(cells);
	}
	// A scope can have more names than a call can have arguments.
	const addAll = (each: ReadonlyArray<number>) => {
		for (const word of each) words.push(word);
	};
	words.push(hoisted.length / 2);
	addAll(hoisted);
	words.push(visible.length);
	for (const { start, from, to, kind, slots } of visible) {
		words.push(start, from, to, kind, slots.length);
		addAll(slots);
	}
	for (const { at, cells, functions, isStart } of steps.slice(first)) {
		words.push(at, cells.length / 2, isStart ? ~functions.length : functions.length);
		addCells(cells);
		addAll(functions);
	}
	return words;
}

/**
 * The plan of the body of a module, which leaves out the statements in `skip` and treats some
 * `var`s as `lexical`: they are there from the start of the body, like those of a `let`, and that
 * is ahead of the first statement that is left. With `makesFunctions` the body itself makes the
 * functions that it declares, as that of an `eval` does. The plan then has the exact cells, while
 * the place of a function in the text says nothing about when it takes a variable.
 */
export function planInModule(
	plan: ClosurePlan,
	reader: BodyReader,
	skip: ReadonlyMap<number, number>,
	lexical: ReadonlySet<number> | undefined,
	makesFunctions: boolean,
): ClosurePlan {
	const isLexical = ({ slot }: Cell) => lexical?.has(slot) === true;
	const start = plan.steps.find(
		({ cells }) => cells.length > 0 && reader.isOwnLocal(cells[0]!.slot),
	);
	const planned = [...plan.variables.filter(isLexical), ...(start?.cells ?? [])];
	if (planned.length === 0) return plan;
	const cells =
		makesFunctions || plan.visible.length > 0
			? planned
			: cellsLeft(planned, reader, skip);
	const { functions = [] } = start ?? {};
	const steps = plan.steps.filter((step) => step !== start);
	if (cells.length > 0 || functions.length > 0) {
		let at = 0;
		for (let next = skip.get(at); next !== undefined; next = skip.get(at)) at = next;
		cells.sort((left, right) => left.slot - right.slot);
		steps.unshift({ ...start, at, cells, functions });
	}
	return {
		...plan,
		variables: plan.variables.filter((cell) => !isLexical(cell)),
		steps,
	};
}

/**
 * Those of `cells` that the statements left in the body of a module still need. The plan tells
 * where a function of the whole body first takes a variable. When that is in a statement that
 * `skip` leaves out, the ones that are left can all come after the variable has its only value.
 */
function cellsLeft(
	cells: ReadonlyArray<Cell>,
	reader: BodyReader,
	skip: ReadonlyMap<number, number>,
): Array<Cell> {
	/** By slot, the operation and the position of the first function left that takes it. */
	const taken = new Map<number, { readonly pc: number; readonly position: number }>();
	/** By slot, the operation that gives it its value, or nothing where that can change. */
	const settled = new Map<number, number | undefined>();
	const linked: Array<number> = [];
	const { pc: before } = reader;
	let loops = 0;
	/** The function that the next operation can give to a variable. */
	let made = -1;
	reader.seek(-1);
	while (reader.next()) {
		const { pc, op, operand } = reader;
		const next = skip.get(pc);
		if (next !== undefined) {
			reader.seek(next - 1);
			continue;
		}
		loops += LOOPS.get(op) ?? 0;
		if (op === HirOp.Link) linked.push(operand);
		else if (op === HirOp.Function) {
			for (const slot of linked)
				if (!taken.has(slot)) taken.set(slot, { pc, position: reader.position });
			linked.length = 0;
			made = pc;
			continue;
		} else if (GIVES.has(op)) {
			settled.set(operand, loops > 0 || settled.has(operand) ? undefined : pc);
			// Nothing can call a function before the variable that it is the value of has it.
			if (made >= 0 && taken.get(operand)?.pc === made)
				taken.set(operand, { pc: pc + 1, position: reader.position });
		}
		made = -1;
	}
	reader.seek(before);
	return cells.flatMap((cell) => {
		const first = taken.get(cell.slot);
		if (first === undefined) return [];
		if (first.position <= cell.captured) return [cell];
		const value = settled.get(cell.slot);
		return value !== undefined && value < first.pc
			? []
			: [{ slot: cell.slot, captured: first.position }];
	});
}

/** The operations that give a local a value. */
const GIVES: ReadonlySet<number> = new Set([
	HirOp.InitializeBinding,
	HirOp.DeclareFunction,
	HirOp.WriteBinding,
	HirOp.SetBinding,
	HirOp.UpdateBinding,
]);

/** How many more loops are around the code after an operation. */
const LOOPS: ReadonlyMap<number, number> = new Map([
	[HirOp.For, 1],
	[HirOp.ForIn, 1],
	[HirOp.ForOf, 1],
	[HirOp.ForAwaitOf, 1],
	[HirOp.While, 1],
	[HirOp.Do, 1],
	[HirOp.EndFor, -1],
	[HirOp.EndIteration, -1],
	[HirOp.EndWhile, -1],
	[HirOp.EndDo, -1],
]);

/** The plan in the body of `reader`, which most functions have none in. */
export function planOf(reader: BodyReader): ClosurePlan {
	const words = reader.planWords;
	if (words.length === 0) return NO_CLOSURES;
	let at = 0;
	const cells = (count: number) =>
		Array.from({ length: count }, (): Cell => {
			const slot = words[at++]!;
			const time = words[at++]!;
			return { slot, captured: time === NEVER ? Infinity : time / 4 };
		});
	const variables = cells(words[at++]!);
	const innerVariables = new Map(
		Array.from({ length: words[at++]! }, () => {
			const start = words[at++]!;
			return [start, cells(words[at++]!)] as const;
		}),
	);
	const hoisted = new Map(
		Array.from({ length: words[at++]! }, () => [words[at++]!, words[at++]!] as const),
	);
	const visible = Array.from({ length: words[at++]! }, (): VisibleScope => {
		const start = words[at++]!;
		const from = words[at++]!;
		const to = words[at++]!;
		const kind = words[at++]! as VisibleKind;
		const slots = Array.from({ length: words[at++]! }, () => words[at++]!);
		return { start, from, to, slots, kind };
	});
	const steps: Array<PlanStep> = [];
	while (at < words.length) {
		const step = words[at++]!;
		const cellCount = words[at++]!;
		const functionCount = words[at++]!;
		steps.push({
			at: step,
			cells: cells(cellCount),
			functions: Array.from(
				{ length: functionCount < 0 ? ~functionCount : functionCount },
				() => words[at++]!,
			),
			...(functionCount < 0 && { isStart: true }),
		});
	}
	return { variables, innerVariables, hoisted, visible, steps };
}
