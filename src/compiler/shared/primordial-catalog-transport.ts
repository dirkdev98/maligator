import type { PrimordialCatalog } from "./primordial-catalog-types.ts";

type LiteralBindings = ReadonlyArray<
	readonly [string, string | null, string, string, string]
>;

export type PrimordialCatalogPayload = readonly [PrimordialCatalog, LiteralBindings];

// The runtime supplies the literal bindings and the catalog as separate JSON
// values separated by a newline. Bump when the layout or tuple meanings change.
export const primordialCatalogVersion = "maligator-primordial-catalog-v2";
export const primordialCatalogModule = "compiler/shared/primordial-catalog-data.ts";

let catalog: PrimordialCatalog | undefined;
let packedCatalog: string | undefined;
export let literalPrimordialBindings: LiteralBindings;

export function installPrimordialCatalog(
	payload: string,
	bindings: LiteralBindings,
): void {
	if (packedCatalog !== undefined || catalog !== undefined)
		throw new Error("Eval compiler catalog already installed");
	literalPrimordialBindings = bindings;
	packedCatalog = payload;
}

export function getPrimordialCatalog(): PrimordialCatalog {
	if (catalog !== undefined) return catalog;
	if (packedCatalog === undefined)
		throw new Error("Eval compiler catalog is not installed");
	// Metadata queries and simple evals may never need the descriptor graph.
	catalog = JSON.parse(packedCatalog) as PrimordialCatalog;
	packedCatalog = undefined;
	return catalog;
}
