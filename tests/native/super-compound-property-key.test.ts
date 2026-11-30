import { execFileSync } from "node:child_process";
import { expect, it } from "vitest";
import {
	buildBackendPairFromOneProgramImage,
	runToStdout,
} from "../../src/test-harness.ts";

const fixture = "tests/local/super-compound-property-key.mjs";

it("checks the super base before coercion and reuses the converted property key", () => {
	const expected = JSON.parse(
		execFileSync(process.execPath, [fixture], { encoding: "utf8" }),
	) as Array<{
		nullBase: boolean;
		trace: Array<string>;
	}>;
	for (const observation of expected) {
		// V8 can coerce the key on a null base and again on a write. ECMAScript
		// requires a coercible base and retains the first conversion in the reference.
		const firstConversion = observation.trace.indexOf("string");
		observation.trace = observation.trace.filter(
			(event, index) =>
				event !== "string" || (!observation.nullBase && index === firstConversion),
		);
	}
	const binaries = buildBackendPairFromOneProgramImage({
		fixture,
		name: "super-compound-property-key",
		evalEnabled: false,
	});
	for (const backend of ["compiled", "interpreted"] as const) {
		expect(JSON.parse(runToStdout(binaries[backend])), backend).toEqual(expected);
	}
});
