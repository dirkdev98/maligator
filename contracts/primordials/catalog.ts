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

/** Primordial graph whose numeric references are indices into its own nodes. */
export interface PrimordialCatalog {
	readonly nodes: ReadonlyArray<PrimordialNode>;
	readonly roots: ReadonlyArray<readonly [string, PrimordialValue]>;
}
