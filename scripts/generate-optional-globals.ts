import { readFileSync } from "node:fs";
import type { GeneratedFile } from "../contracts/drift.ts";
import { formattedFile } from "../contracts/drift.ts";
import { emitGeneratedFiles, isMainModule } from "./generate-command.ts";

export async function optionalGlobalFiles(): Promise<Array<GeneratedFile>> {
	const source = readFileSync("runtime/src/intrinsics.c", "utf8");
	const entries = [
		...source.matchAll(
			/^[ \t]*MAL_OPTIONAL_GLOBAL\(\s*(\w+)\s*,\s*MAL_INTRINSIC_\w+\s*,\s*(\w+)\s*\)\s*;/gm,
		),
	].map(([, global, installer]) => [global!, installer!] as const);
	if (entries.length === 0 || new Map(entries).size !== entries.length)
		throw new Error("Missing or repeated optional global declarations");
	return [
		await formattedFile(
			"src/driver/image/optional-globals.generated.ts",
			[
				"// Generated from runtime/src/intrinsics.c by scripts/generate-optional-globals.ts.",
				"export const OPTIONAL_GLOBAL_INSTALLERS: ReadonlyMap<string, string> =",
				`new Map(${JSON.stringify(entries)});`,
			].join("\n"),
		),
	];
}

if (isMainModule(import.meta.url)) emitGeneratedFiles(await optionalGlobalFiles());
