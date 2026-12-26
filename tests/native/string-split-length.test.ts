import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	buildBackendPairFromOneProgramImage,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import {
	createNodeReferenceCache,
	nodeReferenceOutput,
} from "../helpers/node-reference.ts";

const nodeReference = createNodeReferenceCache();

const fixture = "tests/local/string-split-length.js";
const protocolFixture = "tests/local/string-split-length-protocol.js";
const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-split-length-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

describe.each(["locked", "mutable"] as const)(
	"literal split length with %s primordials",
	(primordials) => {
		let binaries: Array<string>;
		beforeAll(() => {
			const pair = buildBackendPairFromOneProgramImage({
				fixture,
				outDir,
				name: `split-length-${primordials}`,
				config: resolveBuildConfig({ engine: { primordials } }),
			});
			binaries = [pair.compiled, pair.interpreted];
		});

		it.each([
			["counts empty and trailing fields", "fields"],
			["counts non-overlapping separators", "non-overlapping"],
			["calls an overridden split method", "overridden-method"],
		])("%s", (_description, scenario) => {
			const env = { ...process.env, MAL_TEST_SPLIT_LENGTH: scenario };
			const expected = nodeReference(scenario, () =>
				nodeReferenceOutput([fixture], { env }),
			);
			for (const binary of binaries) {
				expect(runToStdout(binary, { env })).toBe(expected);
				expect(runToStdout(binary, { env: { ...env, ...STRESS_ENV } })).toBe(expected);
			}
		});
	},
);

describe("literal split length with mutable protocols", () => {
	let binaries: Array<string>;
	beforeAll(() => {
		const pair = buildBackendPairFromOneProgramImage({
			fixture: protocolFixture,
			outDir,
			name: "split-length-protocol",
			config: resolveBuildConfig({ engine: { primordials: "mutable", realms: true } }),
		});
		binaries = [pair.compiled, pair.interpreted];
	});

	it.each([
		[
			"looks up String.prototype Symbol.split only for the boxed separator",
			"string-prototype",
		],
		[
			"looks up Object.prototype Symbol.split only for the boxed separator",
			"object-prototype",
		],
	])("%s", (_description, scenario) => {
		const env = { ...process.env, MAL_TEST_SPLIT_LENGTH: scenario };
		const expected = nodeReferenceOutput([protocolFixture], { env });
		for (const binary of binaries) expect(runToStdout(binary, { env })).toBe(expected);
	});
});
