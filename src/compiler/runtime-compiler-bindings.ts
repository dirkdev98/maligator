import type {
	compileDynamicSource,
	DynamicFunctionPrefix,
	SourceFiles,
} from "./dynamic-source.ts";
import type { EvalScopeLayout } from "./eval-scope.ts";
import { ModuleLoader } from "./module-loader.ts";
import type { ModuleHost } from "./module-loader.ts";

/**
 * The runtime runs the component in a private realm, whose global object defines both
 * bindings before that; reading the global object itself would make the component carry
 * every installer.
 */
declare global {
	var __malRuntimeCompiler: unknown;
	/** The runtime's `ModuleHost`, which the component replaces with the operations on it. */
	var __malModuleLoader: unknown;
}

type LoaderOperation =
	| "load"
	| "resolveRequire"
	| "resolveUrl"
	| "compileCommonJS"
	| "fileUrl";

/** Gives the runtime the operations of the component, which compile with `compile` and `files`. */
export function installRuntimeCompiler(
	compile: typeof compileDynamicSource,
	files: SourceFiles,
): void {
	const moduleHost = __malModuleLoader as ModuleHost;
	let moduleLoader: ModuleLoader | undefined;

	__malModuleLoader = <Operation extends LoaderOperation>(
		operation: Operation,
		...operands: Parameters<ModuleLoader[Operation]>
	) => {
		moduleLoader ??= new ModuleLoader(moduleHost, files);
		switch (operation) {
			case "load":
				return moduleLoader.load(...(operands as Parameters<ModuleLoader["load"]>));
			case "resolveRequire":
				return moduleLoader.resolveRequire(
					...(operands as Parameters<ModuleLoader["resolveRequire"]>),
				);
			case "resolveUrl":
				return moduleLoader.resolveUrl(
					...(operands as Parameters<ModuleLoader["resolveUrl"]>),
				);
			case "compileCommonJS":
				return moduleLoader.compileCommonJS(
					...(operands as Parameters<ModuleLoader["compileCommonJS"]>),
				);
			case "fileUrl":
				return moduleLoader.fileUrl(...(operands as Parameters<ModuleLoader["fileUrl"]>));
		}
	};

	/**
	 * Returns a verified image, or the name and message of a compilation error. The
	 * result depends on these arguments alone, so the runtime reuses it for an equal call.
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
		shadowedPrimordials: boolean,
	): Uint8Array | [string, string] => {
		const policy = { mutablePrimordials, realms, preciseRoots };
		const result = compile(
			prefix === undefined
				? {
						text,
						goal: "script",
						...(layout === undefined
							? {
									context: script
										? ("global-script" as const)
										: ("indirect-eval" as const),
								}
							: {
									context: "direct-eval" as const,
									layout: JSON.parse(layout) as EvalScopeLayout,
								}),
						origin: script ? "script" : "eval",
						policy,
						shadowedPrimordials,
					}
				: {
						body: text,
						goal: "function",
						prefix,
						parameters,
						origin: "Function",
						policy,
						shadowedPrimordials,
					},
		);
		if (result.kind === "image") return result.image;
		// The specification reports an early error whatever else the compiler cannot compile.
		const early = result.diagnostics.find(
			({ earlyError }) => earlyError?.name === "SyntaxError",
		);
		return early === undefined
			? ["EvalError", result.diagnostics[0]!.message]
			: ["SyntaxError", early.message.replace(/^syntax error: /, "")];
	};
}
