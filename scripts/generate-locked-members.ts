import type { GeneratedFile } from "../contracts/drift.ts";
import { formattedFile } from "../contracts/drift.ts";
import { primordialCatalog } from "../contracts/primordials/catalog-data.ts";
import { PRIMORDIAL_NODE_LOCKED } from "../contracts/primordials/catalog.ts";
import type { PrimordialNode } from "../contracts/primordials/catalog.ts";
import { PRIMORDIAL_GLOBAL_BINDINGS } from "../contracts/runtime/primordial-registry.ts";
import { emitGeneratedFiles, isMainModule } from "./generate-command.ts";

/** The own members of a locked object that no program can assign, delete or redefine. */
function lockedMembers(node: PrimordialNode | undefined): string {
	if (node === undefined || (node[2] & PRIMORDIAL_NODE_LOCKED) === 0) return "";
	return node[4]
		.flatMap(([key, , , , setter]) =>
			typeof key === "string" && setter < 0 ? [key] : [],
		)
		.join(" ");
}

export async function lockedMemberFiles(): Promise<Array<GeneratedFile>> {
	const nodes = new Map(
		primordialCatalog().nodes.flatMap((node) => (node === null ? [] : [[node[0], node]])),
	);
	// A program can bring its own `Temporal` or `Intl` when the build leaves them out.
	const rows = PRIMORDIAL_GLOBAL_BINDINGS.filter(
		({ feature }) => feature === "always" || feature === "regexp",
	).map(({ name }) => [name, lockedMembers(nodes.get(name))]);
	return [
		await formattedFile(
			"src/compiler/locked-members.generated.ts",
			[
				"// Generated from the primordial catalog by scripts/generate-locked-members.ts.",
				"/** The global bindings every build locks, with the names of the own members its value came with. */",
				"export const LOCKED_MEMBERS: ReadonlyMap<string, string> =",
				`new Map(${JSON.stringify(rows)});`,
			].join("\n"),
		),
	];
}

if (isMainModule(import.meta.url)) emitGeneratedFiles(await lockedMemberFiles());
