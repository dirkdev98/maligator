import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, it } from "vitest";
import {
	assertExactLines,
	buildNativeBinary,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";

describe("Shaped accessors", () => {
	const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-shaped-accessors-"));
	let binaries: Array<string>;

	beforeAll(() => {
		binaries = [true, false].map((compiled) =>
			buildNativeBinary({
				fixture: "tests/local/shaped-accessors.cjs",
				name: `shaped-accessors-${compiled ? "compiled" : "interpreted"}`,
				outDir,
				compiled,
			}),
		);
	}, 600_000);

	afterAll(() => rmSync(outDir, { recursive: true, force: true }));

	const cases = [
		[
			"uses each receiver's accessor after the getter replaces itself",
			"getterReplacesItself",
		],
		[
			"uses the class receiver when calling a warm static setter",
			"staticSetterUsesReceiver",
		],
		["reads value after the iterator's done getter", "iteratorReadsValueAfterDone"],
		["spreads string getters before symbol getters", "spreadUsesOwnKeysOrder"],
		[
			"keeps both accessor endpoints live through dictionary growth",
			"accessorEndpointsSurviveDictionaryGrowth",
		],
		["propagates a getter throw from a warm site", "throwingGetterCrossesWarmSite"],
	] as const;

	it.each(cases)("%s", (_description, name) => {
		for (const binary of binaries) {
			const stress =
				name === "accessorEndpointsSurviveDictionaryGrowth" ? STRESS_ENV : {};
			const env = { ...stress, SHAPED_ACCESSOR_CASE: name };
			assertExactLines(runToStdout(binary, { env }), [name]);
		}
	});
});
