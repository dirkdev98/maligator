import { compileDynamicSource } from "./dynamic-source.ts";
import type { EvalScopeLayout } from "./eval-scope.ts";

/**
 * The entry of the runtime compiler component, which eval-enabled executables run
 * once per isolate in a private realm. That realm's global object defines
 * `__malRuntimeCompiler` before this runs; reading the global object itself would
 * make the component carry every installer.
 */
declare global {
	var __malRuntimeCompiler: unknown;
}

/**
 * Returns the image of eval's code, or the name and message of the
 * error eval throws instead: `SyntaxError` when the text is not a valid Script,
 * `EvalError` when it uses what eval does not run yet.
 */
__malRuntimeCompiler = (
	text: string,
	mutablePrimordials: boolean,
	realms: boolean,
	preciseRoots: boolean,
	layout: string | undefined,
): Uint8Array | [string, string] => {
	const result = compileDynamicSource({
		text,
		goal: "script",
		...(layout === undefined
			? { context: "indirect-eval" as const }
			: {
					context: "direct-eval" as const,
					layout: JSON.parse(layout) as EvalScopeLayout,
				}),
		origin: "eval",
		policy: { mutablePrimordials, realms, preciseRoots },
	});
	if (result.kind === "image") return result.image;
	const [first] = result.diagnostics;
	const syntax = result.diagnostics.every(
		({ earlyError }) => earlyError?.name === "SyntaxError",
	);
	return [syntax ? "SyntaxError" : "EvalError", first!.message];
};
