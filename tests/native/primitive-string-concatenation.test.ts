import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	assertExactLines,
	buildBackendPairFromOneProgramImage,
	buildNativeBinary,
	HOST_MAIN,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import {
	createNodeReferenceCache,
	nodeReferenceOutput,
} from "../helpers/node-reference.ts";

const nodeReference = createNodeReferenceCache();

describe("String concatenation with proven primitive operands", () => {
	const fixture = "tests/local/primitive-string-concatenation.js";
	const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-primitive-string-concat-"));
	afterAll(() => rmSync(outDir, { recursive: true, force: true }));

	it.each(["mutable", "locked"] as const)(
		"converts primitive operands with %s primordials across suspension and collection",
		(primordials) => {
			const expected = nodeReference(fixture, () => nodeReferenceOutput([fixture]));
			const pair = buildBackendPairFromOneProgramImage({
				fixture,
				name: `primitive-string-concat-${primordials}`,
				config: resolveBuildConfig({ engine: { primordials } }),
				mainFile: HOST_MAIN,
				outDir,
				nativeStackRoots: "precise",
			});
			for (const binary of [pair.compiled, pair.interpreted])
				for (const env of [{}, STRESS_ENV])
					expect(runToStdout(binary, { env })).toBe(expected);
		},
	);
	it.each(["mutable", "locked"] as const)(
		"joins chained `concat` calls on a literal in written order with %s primordials",
		(primordials) => {
			const chains = "tests/local/concat-chains.js";
			const expected = nodeReference(chains, () => nodeReferenceOutput([chains]));
			const pair = buildBackendPairFromOneProgramImage({
				fixture: chains,
				name: `concat-chains-${primordials}`,
				config: resolveBuildConfig({ engine: { primordials } }),
				mainFile: HOST_MAIN,
				outDir,
				nativeStackRoots: "precise",
			});
			for (const binary of [pair.compiled, pair.interpreted])
				for (const env of [{}, STRESS_ENV])
					expect(runToStdout(binary, { env })).toBe(expected);
		},
	);
	it("reports which addition first exceeds the string length limit", () => {
		const overflow = path.join(outDir, "primitive-string-overflow.js");
		const source = [
			'import { constants } from "node:buffer";',
			"function leftFirst(head, number, tail) {",
			'  if (typeof head !== "string" || typeof number !== "number" || typeof tail !== "string") throw 0;',
			"  return (head + number) + tail;",
			"}",
			"function rightFirst(head, number, tail) {",
			'  if (typeof head !== "string" || typeof number !== "number" || typeof tail !== "string") throw 0;',
			"  return head + (number + tail);",
			"}",
			'const full = "x".repeat(constants.MAX_STRING_LENGTH);',
			"const almost = full.slice(1);",
			"function report(run) {",
			"  try { run(); } catch (error) {",
			'    const position = error.stack.split("\\n")[1].match(/:(\\d+:\\d+)\\)$/)[1];',
			"    console.log(error.name, error.message, position);",
			"  }",
			"}",
			'report(() => leftFirst(full, 1, ""));',
			'report(() => leftFirst(almost, 1, "!"));',
			'report(() => rightFirst("", 1, full));',
			'report(() => rightFirst("!", 1, almost));',
		];
		writeFileSync(overflow, source.join("\n"));
		const binary = buildNativeBinary({
			fixture: overflow,
			name: "primitive-string-overflow",
			config: resolveBuildConfig({ engine: { primordials: "locked" } }),
			outDir,
			nativeStackRoots: "precise",
		});
		const positions = source.flatMap((line, at) => {
			if (!line.trimStart().startsWith("return ")) return [];
			const columns = [line.indexOf("+") + 1, line.lastIndexOf("+") + 1];
			if (line.includes("(number")) columns.reverse();
			return columns.map(
				(column) => `RangeError Invalid string length ${at + 1}:${column}`,
			);
		});
		assertExactLines(runToStdout(binary, { env: STRESS_ENV }), positions);
	});
});
