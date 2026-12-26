import * as path from "node:path";
import type { GeneratedFile } from "../contracts/drift.ts";
import { formattedFile, writeGeneratedFiles } from "../contracts/drift.ts";
import { PLATFORM_MODULES } from "../src/platform/catalog.ts";
import { generatePlatformDeclarations } from "../src/platform/generate.ts";
import { emitGeneratedFiles } from "./generate-command.ts";
import { isMainModule } from "./main-module.ts";

export function platformApiFiles(): Promise<Array<GeneratedFile>> {
	return Promise.all([
		formattedFile(
			"src/platform-api.d.ts",
			[
				"// Generated from src/platform/catalog.ts; edit the catalog and regenerate.",
				...PLATFORM_MODULES.filter((module) => !module.internal).map(
					(module) => `import ${JSON.stringify(`./${module.declarationFile}`)};`,
				),
				"",
			].join("\n"),
		),
		...PLATFORM_MODULES.map((module) =>
			formattedFile(
				path.join("src", module.declarationFile),
				generatePlatformDeclarations(module),
			),
		),
	]);
}

export async function generatePlatformApi(): Promise<void> {
	writeGeneratedFiles(await platformApiFiles());
}

if (isMainModule(import.meta.url)) emitGeneratedFiles(await platformApiFiles());
