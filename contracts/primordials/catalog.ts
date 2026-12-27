export type PrimordialValue =
	| number
	| readonly ["string" | "bits" | "bigint" | "runtime", string];

export type PrimordialProperty = readonly [
	key: string | readonly [symbol: number],
	flags: number,
	value: PrimordialValue | null,
	getter: number,
	setter: number,
];

export type PrimordialNode = readonly [
	id: string,
	prototype: number,
	flags: number,
	implementation: string | null,
	properties: ReadonlyArray<PrimordialProperty>,
	aliases: ReadonlyArray<string>,
];

export const PRIMORDIAL_NODE_LOCKED = 1;
export const PRIMORDIAL_NODE_CALLABLE = 2;

/** Runtime primordial graph whose shared node indices survive catalog refreshes. */
export interface PrimordialCatalog {
	/** Indexed by node number. A removed node leaves a null row behind. */
	readonly nodes: ReadonlyArray<PrimordialNode | null>;
	readonly roots: ReadonlyArray<readonly [string, PrimordialValue]>;
}
