import * as path from "node:path";
import { expect, test } from "vitest";
import { stripCompactTypes } from "../src/compiler/frontend/compact-type-strip.ts";
import { buildModuleGraph } from "../src/compiler/frontend/module-graph.ts";
import type { ModuleGraph } from "../src/compiler/frontend/module-graph.ts";

let evalCompilerGraph: ModuleGraph | undefined;

function evalCompiler(): ModuleGraph {
	return (evalCompilerGraph ??= buildModuleGraph(
		path.resolve("src/compiler/pipeline/eval-compiler-entry.mts"),
		{ stripTypes: stripCompactTypes },
	));
}

function evalCompilerImports(file: string): boolean {
	return evalCompiler().modules.has(path.resolve(file));
}

test("keeps closed-world planning outside the eval compiler import graph", () => {
	for (const file of [
		"src/compiler/target/mapped-function-array-hints.ts",
		"src/compiler/core/core-rest-iteration.ts",
	])
		expect(evalCompilerImports(file)).toBe(false);
});

test("keeps the native C renderer outside the eval compiler import graph", () => {
	expect(evalCompilerImports("src/compiler/target/render-native-c.ts")).toBe(false);
});

// The runtime loads the baked eval compiler without host installers.
test("evaluates no host module in the eval compiler", () => {
	expect(
		evalCompiler().evaluationOrder.filter((module) => module.startsWith("node:")),
	).toEqual([]);
});
