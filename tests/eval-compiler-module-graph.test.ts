import * as path from "node:path";
import { expect, test } from "vitest";
import { stripCompactTypes } from "../src/compiler/frontend/compact-type-strip.ts";
import { buildModuleGraph } from "../src/compiler/frontend/module-graph.ts";

let evalCompilerModules: ReadonlySet<string> | undefined;

function evalCompilerImports(file: string): boolean {
	evalCompilerModules ??= new Set(
		buildModuleGraph(path.resolve("src/compiler/pipeline/eval-compiler-entry.mts"), {
			stripTypes: stripCompactTypes,
		}).modules.keys(),
	);
	return evalCompilerModules.has(path.resolve(file));
}

test("keeps closed-world planning outside the eval compiler import graph", () => {
	for (const file of [
		"src/compiler/target/mapped-function-array-hints.ts",
		"src/compiler/core/core-rest-iteration.ts",
	])
		expect(evalCompilerImports(file)).toBe(false);
}, 30_000);

test("keeps the native C renderer outside the eval compiler import graph", () => {
	expect(evalCompilerImports("src/compiler/target/render-native-c.ts")).toBe(false);
}, 30_000);
