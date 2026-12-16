import { hash } from "node:crypto";
import {
	getPrimordialCatalog,
	literalPrimordialBindings,
} from "./primordial-catalog-data.ts";
import { primordialCatalogVersion } from "./primordial-catalog-transport.ts";
import type { PrimordialCatalogPayload } from "./primordial-catalog-transport.ts";
import type { PrimordialValue } from "./primordial-catalog-types.ts";

export const evalCompilerEntrypoint = "compiler/pipeline/eval-compiler-entry.mts";

export function primordialCatalogPayload(): PrimordialCatalogPayload {
	return [getPrimordialCatalog(), literalPrimordialBindings];
}

export function packPrimordialCatalogPayload([
	catalog,
	bindings,
]: PrimordialCatalogPayload): string {
	return `${JSON.stringify(bindings)}\n${JSON.stringify(catalog)}`;
}

export function primordialCatalogCompatibility(
	payload: PrimordialCatalogPayload,
): string {
	// The bootstrap compiler can fold catalog facts and encode node and operation
	// indices. Keep all those inputs, including row order. Opaque runtime values
	// only classify a descriptor as dynamic, irrespective of its captured kind.
	const constant = (value: PrimordialValue | null): PrimordialValue | null =>
		Array.isArray(value) && value[0] === "runtime" ? ["runtime", ""] : value;
	const [catalog, bindings] = payload;
	const semantics = JSON.stringify([
		catalog.nodes.map((node) =>
			node === null
				? null
				: [
						...node.slice(0, 4),
						node[4].map(([key, flags, value, getter, setter]) => [
							key,
							flags,
							constant(value),
							getter,
							setter,
						]),
						node[5],
					],
		),
		catalog.roots.map(([key, value]) => [key, constant(value)]),
		bindings,
	]);
	return hash("sha256", `${primordialCatalogVersion}\0${semantics}`, "hex");
}
