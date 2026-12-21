import { stripTypeScriptTypes } from "node:module";
import { parse } from "cjs-module-lexer";
import { isTypeScript } from "./source.ts";

export function detectCommonJSExports(
	file: string,
	source: Uint8Array,
): ReturnType<typeof parse> {
	if (file.endsWith(".json")) return { exports: [], reexports: [] };
	try {
		const text = new TextDecoder().decode(source);
		return parse(
			isTypeScript(file) ? stripTypeScriptTypes(text, { mode: "strip" }) : text,
		);
	} catch {
		// The lexer is advisory. Full parsing reports syntax errors during compilation.
		return { exports: [], reexports: [] };
	}
}

export function isCommonJSNamedExport(name: string): boolean {
	return name !== "default" && name !== "module.exports";
}
