import { compileDynamicSource } from "./dynamic-source.ts";
import type { DynamicFunctionPrefix } from "./dynamic-source.ts";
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
 * Returns a verified image, paired with the original source for a dynamic
 * function, or the name and message of a compilation error.
 */
__malRuntimeCompiler = (
	text: string,
	mutablePrimordials: boolean,
	realms: boolean,
	preciseRoots: boolean,
	layout: string | undefined,
	prefix: DynamicFunctionPrefix | undefined,
	parameters: string,
	script: boolean,
): Uint8Array | [Uint8Array | string, string] => {
	const policy = { mutablePrimordials, realms, preciseRoots };
	const result = compileDynamicSource(
		prefix === undefined
			? {
					text,
					goal: "script",
					...(layout === undefined
						? {
								context: script ? ("global-script" as const) : ("indirect-eval" as const),
							}
						: {
								context: "direct-eval" as const,
								layout: JSON.parse(layout) as EvalScopeLayout,
							}),
					origin: script ? "script" : "eval",
					policy,
				}
			: {
					body: text,
					goal: "function",
					prefix,
					parameters,
					origin: "Function",
					policy,
				},
	);
	if (result.kind === "image")
		return result.functionSource === undefined
			? result.image
			: [result.image, result.functionSource];
	// The specification reports an early error whatever else the compiler cannot compile.
	const early = result.diagnostics.find(
		({ earlyError }) => earlyError?.name === "SyntaxError",
	);
	return early === undefined
		? ["EvalError", result.diagnostics[0]!.message]
		: ["SyntaxError", early.message];
};
