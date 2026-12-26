import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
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

const fixture = "tests/local/record-columns.mjs";
const outDir = mkdtempSync(join(tmpdir(), "mal-record-columns-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));
const commonjsFixture = join(outDir, "record-columns.cjs");
writeFileSync(commonjsFixture, readFileSync(fixture, "utf8"));

function expected(scenario: string, fixture: string): string {
	return nodeReference(JSON.stringify([fixture, scenario]), () =>
		nodeReferenceOutput([fixture], {
			env: { ...process.env, RECORD_COLUMNS_CASE: scenario },
		}),
	);
}

describe.each([fixture, commonjsFixture])("private record arrays in %s", (fixture) => {
	let pair: ReturnType<typeof buildBackendPairFromOneProgramImage>;
	let precise: string;
	let mutable: string;
	beforeAll(() => {
		const shared = {
			fixture,
			outDir,
		};
		const config = resolveBuildConfig({
			engine: { eval: false, realms: false },
		});
		pair = buildBackendPairFromOneProgramImage({
			...shared,
			name: "record-columns",
			config,
		});
		precise = buildNativeBinary({
			...shared,
			name: "record-columns-precise",
			config,
			nativeStackRoots: "precise",
		});
		mutable = buildNativeBinary({
			...shared,
			name: "record-columns-mutable",
			config: resolveBuildConfig({
				engine: { primordials: "mutable", eval: false, realms: false },
			}),
		});
	});
	it.each([
		["ordinary", "updates private nested records across repeated traversals"],
		["changedKind", "keeps earlier writes when a carried value changes kind"],
		["earlyReturn", "keeps written fields after an early return"],
		["throw", "keeps written fields while propagating an exception"],
		["aliases", "observes writes through another path to the same object"],
		["external", "updates externally supplied objects immediately"],
		["captured", "updates a captured object shared by multiple rows"],
		["escaped", "publishes the final fields of escaped records"],
		["specialNumbers", "preserves signed zero across stores"],
	])("%s: %s", (scenario) => {
		const oracle = expected(scenario, fixture);
		for (const binary of [pair.compiled, pair.interpreted, precise])
			expect(runToStdout(binary, { env: { RECORD_COLUMNS_CASE: scenario } })).toBe(
				oracle,
			);
	});
	it.each(["ordinary", "changedKind", "earlyReturn", "throw"])(
		"keeps %s records reachable through GC polls",
		(scenario) => {
			const oracle = expected(scenario, fixture);
			for (const binary of [pair.compiled, pair.interpreted, precise])
				expect(
					runToStdout(binary, { env: { ...STRESS_ENV, RECORD_COLUMNS_CASE: scenario } }),
				).toBe(oracle);
		},
	);
	it("preserves mutable Array iteration", () => {
		expect(
			runToStdout(mutable, { env: { RECORD_COLUMNS_CASE: "mutableIterator" } }),
		).toBe(expected("mutableIterator", fixture));
	});
});

it("preserves observed record identity in private record arrays", () => {
	const fixture = "tests/local/private-record-array.mjs";
	const pair = buildBackendPairFromOneProgramImage({
		fixture,
		name: "private-record-array",
		outDir,
		mainFile: HOST_MAIN,
		production: true,
		config: resolveBuildConfig({}),
	});
	const env = { ...STRESS_ENV, RECORD_ARRAY_ITERATIONS: "23" };
	const expected = nodeReferenceOutput([fixture], { env: { ...process.env, ...env } });
	for (const binary of [pair.compiled, pair.interpreted])
		expect(runToStdout(binary, { env })).toBe(expected);
}, 600000);
