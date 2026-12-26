import { readFileSync } from "node:fs";
import type { GeneratedFile } from "../contracts/drift.ts";
import { formattedFile } from "../contracts/drift.ts";
import { emitGeneratedFiles } from "./generate-command.ts";
import { isMainModule } from "./main-module.ts";

const INTRINSICS = "runtime/src/intrinsics.c";
const WEB_SURFACE = "runtime/src/runtime/web_surface.h";

function languageGlobals(): Array<readonly [string, string]> {
	const source = readFileSync(INTRINSICS, "utf8");
	return [
		...source.matchAll(
			/^[ \t]*MAL_OPTIONAL_GLOBAL\(\s*(\w+)\s*,\s*MAL_INTRINSIC_\w+\s*,\s*(\w+)\s*\)\s*;/gm,
		),
	].map(([, global, installer]) => [global!, installer!] as const);
}

function webGlobals(): Array<readonly [string, string]> {
	const source = readFileSync(WEB_SURFACE, "utf8");
	const list = /^#define MAL_WEB_GLOBALS\(GLOBAL\)((?:.*\\\n)*.*)$/m.exec(source)?.[1];
	if (list === undefined)
		throw new Error(`${WEB_SURFACE} defines no MAL_WEB_GLOBALS list`);
	return [...list.matchAll(/\bGLOBAL\(\s*(\w+)\s*,\s*(\w+)\s*\)/g)].map(
		([, installer, global]) => [global!, installer!] as const,
	);
}

export async function optionalGlobalFiles(): Promise<Array<GeneratedFile>> {
	const language = languageGlobals();
	const web = webGlobals();
	const entries = [...language, ...web];
	if (
		language.length === 0 ||
		web.length === 0 ||
		new Map(entries).size !== entries.length
	)
		throw new Error("Missing or repeated optional global declarations");
	return [
		await formattedFile(
			"src/driver/image/optional-globals.generated.ts",
			[
				`// Generated from ${INTRINSICS} and ${WEB_SURFACE} by scripts/generate-optional-globals.ts.`,
				"export const OPTIONAL_GLOBAL_INSTALLERS: ReadonlyMap<string, string> =",
				`new Map(${JSON.stringify(language)});`,
				"export const WEB_GLOBAL_INSTALLERS: ReadonlyMap<string, string> =",
				`new Map(${JSON.stringify(web)});`,
			].join("\n"),
		),
	];
}

if (isMainModule(import.meta.url)) emitGeneratedFiles(await optionalGlobalFiles());
