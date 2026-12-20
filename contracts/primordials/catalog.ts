import { primordialCatalog } from "./catalog-data.ts";

/**
 * The primordial object graph captured from the runtime after host installation, and
 * the tables derived from it. Generated runtime tables and producer images embed node
 * indices, so a refresh never renumbers a surviving node.
 */
export const PRIMORDIAL_CATALOG_VERSION = 1;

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
export const PRIMORDIAL_NODE_CONSTRUCTABLE = 4;
export const PRIMORDIAL_NODE_SYMBOL = 8;

export interface PrimordialCatalog {
	/** Indexed by node number. A removed node leaves a null row behind. */
	readonly nodes: ReadonlyArray<PrimordialNode | null>;
	readonly roots: ReadonlyArray<readonly [string, PrimordialValue]>;
}

/** A locked, callable primordial the runtime can call by operation index. */
export interface KnownOperation {
	readonly id: string;
	readonly node: number;
	readonly constructable: boolean;
	readonly implementation: string | null;
}

let operations: ReadonlyArray<KnownOperation> | undefined;
let operationIndices: ReadonlyMap<string, number> | undefined;

/** Known operations in operation-index order, which follows node order. */
export function knownOperations(): ReadonlyArray<KnownOperation> {
	const callable = PRIMORDIAL_NODE_LOCKED | PRIMORDIAL_NODE_CALLABLE;
	return (operations ??= primordialCatalog().nodes.flatMap((node, index) =>
		node === null || (node[2] & callable) !== callable
			? []
			: [
					{
						id: node[0],
						node: index,
						constructable: (node[2] & PRIMORDIAL_NODE_CONSTRUCTABLE) !== 0,
						implementation: node[3],
					},
				],
	));
}

export function knownOperationIndex(id: string): number | undefined {
	operationIndices ??= new Map(
		knownOperations().map((operation, index) => [operation.id, index]),
	);
	return operationIndices.get(id);
}

/** How the runtime reaches a node from an intrinsic slot when it materializes it. */
export interface PrimordialBinding {
	readonly parent: number;
	readonly kind: "intrinsic" | "prototype" | "value" | "getter" | "setter";
	readonly key: string | { readonly symbol: number };
}

/**
 * The first path to every node, breadth-first from the intrinsic slots, indexed like
 * the catalog. A node no path reaches stays `undefined`.
 */
export function primordialBindings(): ReadonlyArray<PrimordialBinding | undefined> {
	const catalog = primordialCatalog();
	const bindings = new Array<PrimordialBinding | undefined>(catalog.nodes.length);
	const queue: Array<number> = [];
	const bind = (index: number, binding: PrimordialBinding) => {
		if (bindings[index] !== undefined) return;
		bindings[index] = binding;
		queue.push(index);
	};
	for (const [index, node] of catalog.nodes.entries()) {
		const key = node?.[5].find((alias) => alias.startsWith("MAL_INTRINSIC_"));
		if (key !== undefined) bind(index, { parent: -1, kind: "intrinsic", key });
	}
	for (let cursor = 0; cursor < queue.length; cursor++) {
		const parent = queue[cursor]!;
		const node = catalog.nodes[parent]!;
		if (node[1] >= 0) bind(node[1], { parent, kind: "prototype", key: "" });
		for (const [key, , value, getter, setter] of node[4]) {
			const property = typeof key === "string" ? key : { symbol: key[0] };
			if (typeof value === "number")
				bind(value, { parent, kind: "value", key: property });
			if (getter >= 0) bind(getter, { parent, kind: "getter", key: property });
			if (setter >= 0) bind(setter, { parent, kind: "setter", key: property });
		}
	}
	return bindings;
}
