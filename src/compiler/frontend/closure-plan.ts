import type { FunctionHir } from "./hir.ts";

/**
 * What only the whole of a function tells about its bindings and the functions in it: which
 * bindings they share a cell for, and when those of declarations are made. The lowerer takes it
 * as given. It decides nothing itself, as the text of a function further on can change either.
 *
 * Positions count from the start of the function, as those of its body do.
 */
export interface ClosurePlan {
	/** The cells among the parameters, `var`s and functions of the function itself. */
	readonly variables: ReadonlyArray<Cell>;
	/** What happens further on, in order. */
	readonly steps: ReadonlyArray<PlanStep>;
}

/**
 * A binding that lives in a context. The function and all functions in it then find the same
 * one, where any other binding is a copy that a function takes when it is made.
 */
export interface Cell {
	/** The slot of the local. */
	readonly slot: number;
	/** From where on a function can have the context, which may lie between two positions. */
	readonly captured: number;
}

/** What comes before the first operation at `at` or after it. */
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

/** A function that can be lowered, with those in it. */
export interface PlannedFunction extends FunctionHir {
	readonly plan: ClosurePlan;
	readonly functions: ReadonlyArray<PlannedFunction>;
}

/** The plan of a function that shares nothing with others and has none to make early. */
export const NO_CLOSURES: ClosurePlan = { variables: [], steps: [] };
