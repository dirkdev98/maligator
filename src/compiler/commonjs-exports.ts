import { createRequire } from "node:module";
import type * as CommonJSLexer from "cjs-module-lexer";

// The CommonJS entry is the JavaScript lexer. The ESM entry requires WebAssembly.
const require = createRequire(import.meta.url);
const { parse } = require("cjs-module-lexer") as typeof CommonJSLexer;

export function detectCommonJSExports(
	file: string,
	source: () => string,
): ReturnType<typeof parse> {
	if (file.endsWith(".json")) return { exports: [], reexports: [] };
	try {
		return parse(source());
	} catch {
		// The lexer is advisory. Full parsing reports syntax errors during compilation.
		return { exports: [], reexports: [] };
	}
}

export function isCommonJSNamedExport(name: string): boolean {
	return name !== "default" && name !== "module.exports";
}
