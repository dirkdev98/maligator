import type { BodyReader, FunctionHir } from "./hir.ts";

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
	/** What happens further on, by the operation that it comes before. */
	readonly steps: ReadonlyArray<PlanStep>;
}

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
}

/** The plan of a function that shares nothing with others and has none to make early. */
export const NO_CLOSURES: ClosurePlan = {
	variables: [],
	innerVariables: new Map(),
	hoisted: new Map(),
	steps: [],
};

/** Goes away once `module.ts` hands `FunctionHir` on as it is, whose body has the plan. */
export interface PlannedFunction extends FunctionHir {
	readonly plan?: ClosurePlan;
}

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
}

/**
 * The plan as the words of a sealed body: the number of cells of the function itself and those,
 * each with its slot and the time from which on a function can have it, then the number of parts
 * with cells and the same for each after where it starts, then the number of hoisted functions and those, each with its operation and slot, and then the steps, each with
 * its operation, how many cells and functions it has, and those. Times count from `origin`.
 */
export function sealPlan(
	steps: Array<DraftStep>,
	hoisted: ReadonlyArray<number>,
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
	words.push(hoisted.length / 2, ...hoisted);
	for (const { at, cells, functions } of steps.slice(first)) {
		words.push(at, cells.length / 2, functions.length);
		addCells(cells);
		words.push(...functions);
	}
	return words;
}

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
	const steps: Array<PlanStep> = [];
	while (at < words.length) {
		const step = words[at++]!;
		const cellCount = words[at++]!;
		const functionCount = words[at++]!;
		steps.push({
			at: step,
			cells: cells(cellCount),
			functions: Array.from({ length: functionCount }, () => words[at++]!),
		});
	}
	return { variables, innerVariables, hoisted, steps };
}
