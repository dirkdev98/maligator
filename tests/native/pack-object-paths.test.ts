import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	buildBackendPairFromOneProgramImage,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/pack-object-paths.cjs";

describe("captured cells, named field storage and string length", () => {
	const outDir = mkdtempSync(join(tmpdir(), "mal-pack-object-paths-"));
	let expected: Record<string, unknown>;
	let outputs: Array<Record<string, unknown>>;

	beforeAll(() => {
		expected = JSON.parse(nodeReferenceOutput(["--expose-gc", fixture])) as Record<
			string,
			unknown
		>;
		const { compiled, interpreted } = buildBackendPairFromOneProgramImage({
			fixture,
			name: "pack-object-paths",
			outDir,
			nativeStackRoots: "precise",
			config: resolveBuildConfig({ engine: { eval: false, primordials: "mutable" } }),
		});
		outputs = [compiled, interpreted].flatMap((binary) =>
			[{}, STRESS_ENV].map(
				(env) =>
					JSON.parse(
						runToStdout(binary, { env: { ...env, MAL_HOST_GC: "1" } }),
					) as Record<string, unknown>,
			),
		);
	});

	afterAll(() => rmSync(outDir, { recursive: true, force: true }));

	it.each([
		[
			"cellTemporalDeadZone",
			"throws for a captured binding assigned before initialization",
		],
		["storageKinds", "reads and writes fields of compact, embedded and external objects"],
		["prototypeStores", "sends stores to a prototype through the runtime"],
		["stringLength", "reads the length of strings, arrays, wrappers and other receivers"],
	])("%s %s", (key) => {
		for (const output of outputs) expect(output).toHaveProperty(key, expected[key]);
	});
});
