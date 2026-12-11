import { builtinOperationDescriptor } from "./builtin-registry.ts";
import { builtinInvocationSummary } from "./builtin-semantics.ts";
import { knownBuiltinCallProves, knownFact } from "./compiler-facts.ts";
import type { FactProof, KnownBuiltinCall } from "./compiler-facts.ts";
import { getPrimordialCatalog } from "./primordial-catalog-data.ts";
import type { PrimordialNode } from "./primordial-catalog-types.ts";

export interface KnownOperation {
	readonly id: string;
	readonly node: number;
	readonly constructable: boolean;
	readonly implementation: string | null;
	readonly semantics: ReturnType<typeof builtinInvocationSummary>;
}

let operations: ReadonlyArray<KnownOperation> | undefined;
let indices: ReadonlyMap<string, number> | undefined;

export function knownOperations(): ReadonlyArray<KnownOperation> {
	if (operations === undefined) {
		operations = getPrimordialCatalog().nodes.flatMap((node, index) => {
			if (node === null || (node[2] & 3) !== 3) return [];
			const split = node[0].lastIndexOf(".");
			return [
				{
					id: node[0],
					node: index,
					constructable: (node[2] & 4) !== 0,
					implementation: node[3],
					semantics: builtinInvocationSummary(
						node[0].slice(0, split),
						node[0].slice(split + 1),
					),
				},
			];
		});
	}
	return operations;
}

export function knownOperationIndex(id: string): number | undefined {
	indices ??= new Map(knownOperations().map((operation, index) => [operation.id, index]));
	return indices.get(id);
}

function knownOperationCallSemantics(operation: KnownOperation) {
	return {
		effects: [
			"coerce",
			"property-access",
			"call-user-code",
			"allocate",
			"throw",
			"safepoint",
		] as const,
		result:
			builtinOperationDescriptor(operation.id)?.result ?? operation.semantics.result,
		lowerings: ["generic-known-operation"],
	};
}

// Availability and world-policy validity remain the consumer's proof obligations.
export function knownOperationCallProves(
	call: KnownBuiltinCall | undefined,
	id: string,
): boolean {
	if (knownBuiltinCallProves(call, id)) return true;
	if (
		call?.operation !== id ||
		call.identity.kind !== "known" ||
		call.identity.value !== id ||
		call.semantics.kind !== "known"
	)
		return false;
	const operation = knownOperations()[knownOperationIndex(id) ?? -1];
	if (operation === undefined) return false;
	const expected = knownOperationCallSemantics(operation);
	const actual = call.semantics.value;
	return (
		actual.result === expected.result &&
		actual.effects.join("\0") === expected.effects.join("\0") &&
		actual.lowerings.join("\0") === expected.lowerings.join("\0")
	);
}

export function knownOperationCall(id: string, functionId: number): KnownBuiltinCall {
	return knownOperationCallWithProof(id, {
		scope: { kind: "function", id: functionId },
		dependencies: [
			{ kind: "world", fact: "primordials.locked" },
			{ kind: "world", fact: "realms.disabled" },
		],
		obligations: [],
		origin: "captured-primordial-identity",
	});
}

/**
 * The binding guard establishes the executing realm's captured builtin. Later
 * consumers can recheck its identity epoch; a single-realm proof also retains its
 * world restriction.
 */
export function guardedKnownOperationCall(
	id: string,
	functionId: number,
	singleRealm = true,
): KnownBuiltinCall {
	return knownOperationCallWithProof(id, {
		scope: { kind: "function", id: functionId },
		dependencies: [
			{ kind: "epoch", family: "watched-methods" },
			...(singleRealm ? ([{ kind: "world", fact: "realms.disabled" }] as const) : []),
		],
		obligations: [],
		origin: "guarded-primordial-binding",
	});
}

function knownOperationCallWithProof(id: string, proof: FactProof): KnownBuiltinCall {
	const operation = knownOperations()[knownOperationIndex(id) ?? -1];
	if (operation === undefined) throw new Error(`Unknown semantic operation ${id}`);
	return {
		operation: id,
		identity: knownFact(id, proof),
		semantics: knownFact(knownOperationCallSemantics(operation), proof),
	};
}

export interface PrimordialBinding {
	readonly parent: number;
	readonly kind: "intrinsic" | "prototype" | "value" | "getter" | "setter";
	readonly key: string | { readonly symbol: number };
}

export function primordialBindings(): ReadonlyArray<PrimordialBinding | undefined> {
	const catalog = getPrimordialCatalog();
	const bindings: Array<PrimordialBinding | undefined> = new Array<
		PrimordialBinding | undefined
	>(catalog.nodes.length);
	const queue: Array<number> = [];
	const bind = (index: number, binding: PrimordialBinding) => {
		if (bindings[index] !== undefined) return;
		bindings[index] = binding;
		queue.push(index);
	};
	const intrinsic = (node: PrimordialNode) =>
		node[5].find((alias) => alias.startsWith("MAL_INTRINSIC_"));
	for (const [index, node] of catalog.nodes.entries()) {
		if (node === null) continue;
		const key = intrinsic(node);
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

export const knownArgumentModes = [
	"array-like",
	"nullable-array-like",
	"array",
	"iterable",
] as const;
export type KnownArgumentMode = (typeof knownArgumentModes)[number];

export function knownOperationFlags(operation: {
	readonly construct?: true;
	readonly argumentMode?: KnownArgumentMode;
}): number {
	return (
		(operation.construct ? 1 : 0) |
		((operation.argumentMode === undefined
			? 0
			: knownArgumentModes.indexOf(operation.argumentMode) + 1) <<
			1)
	);
}
