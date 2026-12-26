import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	buildBackendPairFromOneProgramImage,
	buildNativeBinary,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { preparedNativeEvalConfig } from "../helpers/native-eval-config.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-settled-builtins-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));
const nodeOutputs = new Map<string, string>();

describe.each([
	["settled-builtins", "locked"],
	["settled-builtins", "mutable"],
	["direct-builtins", "locked"],
	["direct-builtins", "mutable"],
	["forwarding-calls", "locked"],
	["forwarding-calls", "mutable"],
	["endless-forwarding", "locked"],
	["replaced-builtins", "mutable"],
] as const)("%s with %s primordials", (name, primordials) => {
	const fixture = `tests/local/${name}.mjs`;
	let binaries: Record<"compiled" | "interpreted", string>;
	let expected: string;
	beforeAll(() => {
		binaries = buildBackendPairFromOneProgramImage({
			fixture,
			name: `${name}-${primordials}`,
			outDir,
			config: preparedNativeEvalConfig({ primordials }),
		});
		expected = nodeOutputs.get(fixture) ?? nodeReferenceOutput([fixture]);
		nodeOutputs.set(fixture, expected);
	}, 600_000);

	it.each(["compiled", "interpreted"] as const)(
		"gives what Node gives, %s",
		(backend) => {
			expect(runToStdout(binaries[backend], { timeoutMs: 30_000 })).toBe(expected);
		},
	);

	// A deep stack that every call scans would take minutes.
	it.skipIf(name === "endless-forwarding")(
		"keeps its values alive when every allocation collects",
		() => {
			expect(runToStdout(binaries.compiled, { env: STRESS_ENV, timeoutMs: 60_000 })).toBe(
				expected,
			);
		},
	);
});

it("gives what Node gives for methods and objects of two realms", () => {
	const fixture = "tests/local/direct-builtins-realms.js";
	const binary = buildNativeBinary({
		fixture,
		name: "direct-builtins-realms",
		mainFile: "runtime/test262_main.c",
		outDir,
		config: resolveBuildConfig({
			engine: { primordials: "mutable", realms: true, eval: true },
		}),
	});
	const expected = nodeReferenceOutput([
		"-e",
		`globalThis.$262 = { createRealm: () => ({ global: require("node:vm").runInNewContext("globalThis") }) };
		require(${JSON.stringify(path.resolve(fixture))});`,
	]);
	const env = { MAL_TEST262: "1" };
	expect(runToStdout(binary, { env })).toBe(expected);
	expect(runToStdout(binary, { env: { ...env, ...STRESS_ENV }, timeoutMs: 60_000 })).toBe(
		expected,
	);
}, 600_000);
