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
	} catch (error) {
		// Discovery is advisory: compiling the module reports the syntax it rejects.
		// Any other failure means the lexer cannot run on this host, which must not
		// pass for a module without named exports.
		if (!isSyntaxRejection(error)) throw error;
		return { exports: [], reexports: [] };
	}
}

/** The lexer and the TypeScript stripper reject source with a plain `Error` or a `SyntaxError`. */
function isSyntaxRejection(error: unknown): boolean {
	return (
		error instanceof SyntaxError ||
		(error instanceof Error && Object.getPrototypeOf(error) === Error.prototype)
	);
}

export function isCommonJSNamedExport(name: string): boolean {
	return name !== "default" && name !== "module.exports";
}
