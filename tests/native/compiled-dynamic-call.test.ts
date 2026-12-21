import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import { buildNativeBinary, runToStdout, STRESS_ENV } from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/compiled-dynamic-call.cjs";

describe("runtime-selected compiled calls", () => {
	const outDir = mkdtempSync(join(tmpdir(), "mal-compiled-dynamic-call-"));
	let expected: Record<string, unknown>;
	const actual: Array<Record<string, unknown>> = [];

	beforeAll(() => {
		expected = JSON.parse(nodeReferenceOutput([fixture])) as Record<string, unknown>;
		const binary = buildNativeBinary({
			fixture,
			name: "compiled-dynamic-call",
			outDir,
			nativeStackRoots: "precise",
			config: resolveBuildConfig({ engine: { eval: false, primordials: "mutable" } }),
		});
		for (const env of [{}, STRESS_ENV]) {
			actual.push(JSON.parse(runToStdout(binary, { env })) as Record<string, unknown>);
		}
	});
	afterAll(() => rmSync(outDir, { recursive: true, force: true }));

	it.each([
		["captures", "passes each closure's environment and keeps its values alive"],
		["receivers", "applies strict and sloppy receiver rules"],
		["bindings", "binds mapped arguments and rest parameters"],
		["newTarget", "preserves new.target for calls and construction"],
		["errors", "rejects classes by name and propagates callback exceptions"],
		["wrappers", "dispatches bound functions, proxies and native builtins"],
		["generators", "starts and resumes generator and async generator calls"],
		["promises", "returns and rejects async promises"],
		["stack", "reports the callee and its caller in stack traces"],
		["overflow", "throws a RangeError for recursive calls"],
	])("%s %s", (key) => {
		for (const output of actual) expect(output).toHaveProperty(key, expected[key]);
	});
});
