import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { artifactDigest, artifactProducer } from "./artifact-store.ts";
import type { ResolvedBuildConfig } from "./build-config.ts";
import { parseCliArgs } from "./cli.ts";
import { compilerImplementationDigestForRoot } from "./compiler-cache-identity.ts";
import { stripCompactTypes } from "./compiler/frontend/compact-type-strip.ts";
import { ESTREE_STOP, traverseEstree } from "./compiler/frontend/estree-traversal.ts";
import { buildModuleGraph } from "./compiler/frontend/module-graph.ts";
import { compileEntrypoint } from "./compiler/pipeline/compile-program.ts";
import { emitProgramTranslationUnits } from "./compiler/target/emit-program-image.ts";
import { lowerNativeStorage } from "./compiler/target/lower-native-storage.ts";
import { executionTarget, resolveExecution } from "./platform/execution.ts";

/** How the Wasm engine build compiles its entry for wasm32-wasip1. */
export function wasmCompileOptions(root: string, config: ResolvedBuildConfig) {
	const command = parseCliArgs(["build"]);
	if (command.kind !== "build") throw new Error("Expected build command");
	const execution = resolveExecution(command, config, {
		compiled: true,
		optimization: "full",
		target: executionTarget("wasm32-wasip1"),
	});
	return {
		buildConfig: config,
		execution,
		stripTypes: stripCompactTypes,
		entryGoal: "module" as const,
		coreInstrumentation: "off" as const,
		// The embedded compiler has no process environment to read for MAL_DEBUG or MAL_VERIFY.
		transformSource: {
			files: new Set([path.resolve(root, "src/compiler/shared/debug-env.ts")]),
			transform: () =>
				"export const debugEnabled = false;\nexport function verificationEnabled() { return false; }",
		},
	};
}

export function prepareWasmSource(
	root: string,
	entry: string,
	config: ResolvedBuildConfig,
	cache: string,
) {
	const compileOptions = wasmCompileOptions(root, config);
	const entryPath = path.resolve(root, entry);
	const graph = buildModuleGraph(entryPath, compileOptions);
	let pathSensitive = false;
	for (const module of graph.modules.values()) {
		if (module.goal === "cjs") pathSensitive = true;
		traverseEstree(module.parsed.ast, (node) => {
			if (node.type === "MetaProperty" && node.meta.name === "import") {
				pathSensitive = true;
				return ESTREE_STOP;
			}
		});
	}
	const modulePath = (file: string): string =>
		path.isAbsolute(file) && !pathSensitive ? path.relative(root, file) : file;
	const sourceIdentity = artifactDigest(
		JSON.stringify({
			entry: modulePath(graph.entry),
			modules: [...graph.modules].map(([file, module]) => ({
				path: modulePath(file),
				source: artifactDigest(module.source),
				goal: module.goal,
				dependencies: module.dependencies.map((dependency) => ({
					...dependency,
					resolvedPath:
						dependency.resolvedPath === null ? null : modulePath(dependency.resolvedPath),
				})),
			})),
			evaluationOrder: graph.evaluationOrder.map(modulePath),
		}),
	);
	const parser = createRequire(path.join(root, "package.json")).resolve("meriyah");
	const compilerHash = artifactDigest(
		JSON.stringify({
			implementation: compilerImplementationDigestForRoot(path.join(root, "src"), cache),
			parser: artifactDigest(readFileSync(parser)),
		}),
	);
	return {
		sourceIdentity,
		compilerHash,
		producer: artifactProducer(
			"wasm-source",
			2,
			artifactDigest(readFileSync(path.join(root, "src/wasm-source.ts"))),
		),
		compile(log: (message: string) => void) {
			const image = compileEntrypoint(entryPath, {
				...compileOptions,
				runPhase(phase, execute) {
					log(`Compiler: ${phase}`);
					return execute();
				},
			});
			// The reactor ignores the dev runner's entry path; observable module paths remain keyed.
			// Wasm cannot scan its own stack, so its roots stay in shadow frames.
			const portable = lowerNativeStorage(
				{
					...image,
					runtime: { ...image.runtime, entrypointPath: modulePath(entryPath) },
				},
				"precise",
			);
			return emitProgramTranslationUnits(portable, { debugInfo: false });
		},
	};
}
