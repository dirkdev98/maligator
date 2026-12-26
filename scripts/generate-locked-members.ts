import type { GeneratedFile } from "../contracts/drift.ts";
import { formattedFile } from "../contracts/drift.ts";
import { primordialCatalog } from "../contracts/primordials/catalog-data.ts";
import {
	PRIMORDIAL_NODE_CALLABLE,
	PRIMORDIAL_NODE_LOCKED,
} from "../contracts/primordials/catalog.ts";
import type { PrimordialNode } from "../contracts/primordials/catalog.ts";
import { PRIMORDIAL_GLOBAL_BINDINGS } from "../contracts/runtime/primordial-registry.ts";
import { emitGeneratedFiles } from "./generate-command.ts";
import { isMainModule } from "./main-module.ts";

/** The own members of a locked object that no program can assign, delete or redefine. */
function lockedMembers(node: PrimordialNode | undefined): string {
	if (node === undefined || (node[2] & PRIMORDIAL_NODE_LOCKED) === 0) return "";
	return node[4]
		.flatMap(([key, , , , setter]) =>
			typeof key === "string" && setter < 0 ? [key] : [],
		)
		.join(" ");
}

const isCallable = (node: PrimordialNode | null | undefined) =>
	((node?.[2] ?? 0) & PRIMORDIAL_NODE_CALLABLE) !== 0;

export async function lockedMemberFiles(): Promise<Array<GeneratedFile>> {
	const catalog = primordialCatalog().nodes;
	const nodes = new Map(
		catalog.flatMap((node) => (node === null ? [] : [[node[0], node]])),
	);
	// A program can bring its own `Temporal` or `Intl` when the build leaves them out.
	const names = PRIMORDIAL_GLOBAL_BINDINGS.filter(
		({ feature }) => feature === "always" || feature === "regexp",
	).map(({ name }) => name);
	const rows = names.map((name) => [name, lockedMembers(nodes.get(name))]);

	const objects = names
		.filter((name) => name !== "globalThis")
		.flatMap((name) => [name, `${name}.prototype`])
		.flatMap((path) => {
			const node = nodes.get(path);
			return node === undefined || (node[2] & PRIMORDIAL_NODE_LOCKED) === 0
				? []
				: [{ path, node }];
		});
	const pathOf = new Map(objects.map(({ path, node }) => [node, path]));
	const functions = [
		["globalThis", names.filter((name) => isCallable(nodes.get(name))).join(" ")],
		...objects.map(({ path, node }) => [
			path,
			node[4]
				.flatMap(([key, , value]) =>
					typeof key === "string" &&
					typeof value === "number" &&
					isCallable(catalog[value])
						? [key]
						: [],
				)
				.join(" "),
		]),
	];
	const prototypes = objects.flatMap(({ path, node }) => {
		const prototype = node[1] < 0 ? null : pathOf.get(catalog[node[1]]!);
		return prototype === undefined ? [] : [[path, prototype]];
	});
	return [
		await formattedFile(
			"src/compiler/locked-members.generated.ts",
			[
				"// Generated from the primordial catalog by scripts/generate-locked-members.ts.",
				"/** The global bindings every build locks, with the names of the own members its value came with. */",
				"export const LOCKED_MEMBERS: ReadonlyMap<string, string> =",
				`new Map(${JSON.stringify(rows)});`,
				"/** The locked objects by path, with the names of the functions each came with. */",
				"export const LOCKED_FUNCTIONS: ReadonlyMap<string, string> =",
				`new Map(${JSON.stringify(functions)});`,
				"/** The prototype of each locked object, both by path. One without a path is left out. */",
				"export const LOCKED_PROTOTYPES: ReadonlyMap<string, string | null> =",
				`new Map(${JSON.stringify(prototypes)});`,
			].join("\n"),
		),
	];
}

if (isMainModule(import.meta.url)) emitGeneratedFiles(await lockedMemberFiles());
