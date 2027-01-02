import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	buildBackendPairFromOneProgramImage,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/commonjs-export-bindings/main.cjs";
const outDir = mkdtempSync(join(tmpdir(), "mal-commonjs-export-bindings-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

let pair: ReturnType<typeof buildBackendPairFromOneProgramImage>;
beforeAll(() => {
	pair = buildBackendPairFromOneProgramImage({
		fixture,
		outDir,
		name: "commonjs-export-bindings",
		nativeStackRoots: "precise",
		config: resolveBuildConfig({
			engine: { eval: false, realms: false, primordials: "locked" },
		}),
	});
}, 120_000);

describe.each(["compiled", "interpreted"] as const)(
	"CommonJS exports in %s code",
	(backend) => {
		test.each([
			["reads writes from an importer", "write"],
			["reads writes from the exporting module", "mutable"],
			["reads named fields written by Object.assign", "assign"],
			["rejects a write to frozen exports", "freeze"],
			["calls a replacement getter at every read", "define"],
			["looks up a replacement proxy", "proxy"],
			["looks up deleted export and enum names again", "delete"],
			["enumerates the public descriptors in insertion order", "reflection"],
			["reads partial exports during a circular require", "cycle"],
			["keeps the ES import snapshot after later CommonJS writes", "snapshot"],
			["reads a lexical export again after the cycle has completed", "getter-cycle"],
			["calls a redefined forwarding getter on each read", "getter-redefine"],
			["uses the replacement proxy only for subsequent requires", "getter-replace"],
			["reads writes to the data field behind a forwarding getter", "forwarding-write"],
			[
				"runs a forwarding getter after deleting and redefining its source",
				"forwarding-redefine",
			],
			[
				"preserves the descriptor and rejects assignment to a getter without a setter",
				"getter-readonly",
			],
			[
				"sees live changes through require and the prior snapshot through import",
				"getter-live",
			],
		] as const)("%s", (_behavior, scenario) => {
			const env = { ...STRESS_ENV, BINDING_CASE: scenario };
			expect(runToStdout(pair[backend], { env })).toBe(
				nodeReferenceOutput([fixture], {
					env: { ...process.env, BINDING_CASE: scenario },
				}),
			);
		});
	},
);
