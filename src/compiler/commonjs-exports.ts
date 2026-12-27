// The CommonJS entry is the JavaScript lexer, which the package gives no `import`: its
// ES module needs WebAssembly.
import lexer from "../../node_modules/cjs-module-lexer/lexer.js";
import { runGrammar } from "./frontend-grammar.ts";
import type { FrontendProfile } from "./frontend-profile.ts";

const { parse } = lexer;

export function detectCommonJSExports(
	file: string,
	source: () => string,
	profile?: FrontendProfile,
): ReturnType<typeof parse> {
	if (file.endsWith(".json")) return { exports: [], reexports: [] };
	try {
		const text = source();
		return runGrammar(
			profile,
			"commonjs-exports",
			"commonjs-discovery",
			text,
			parse,
			undefined,
		);
	} catch (error) {
		// Discovery is advisory: compiling the module reports the syntax it rejects.
		// Any other failure means the lexer cannot run on this host, which must not
		// pass for a module without named exports.
		if (!isSyntaxRejection(error)) throw error;
		return { exports: [], reexports: [] };
	}
}

/** Whether a CommonJS module that exports what it requires from `file` has the names in it. */
export function forwardsNames(file: string): boolean {
	return !/\.(?:m[jt]s|node)$/u.test(file);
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
