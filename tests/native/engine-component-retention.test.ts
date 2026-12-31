import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	buildBackendPairFromOneProgramImage,
	buildNativeBinary,
	runToStdout,
} from "../../src/test-harness.ts";

const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-engine-components-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

const fixture = path.join(outDir, "methods.mjs");
writeFileSync(
	fixture,
	[
		`console.log((1234.5).toLocaleString("de-DE"));`,
		`console.log(["z", "\\u00e4"].sort((a, b) => a.localeCompare(b, "de")).join(""));`,
		`console.log("i".toLocaleUpperCase("tr") === "\\u0130");`,
		`console.log(new Date(0).toTemporalInstant().epochMilliseconds);`,
	].join("\n"),
);

it("installs the Intl services and Temporal that locale and Date methods reach", () => {
	const binaries = buildBackendPairFromOneProgramImage({
		fixture,
		name: "engine-component-methods",
		outDir,
		config: resolveBuildConfig({ engine: { intl: { languages: ["de", "tr"] } } }),
	});
	for (const backend of [binaries.compiled, binaries.interpreted]) {
		expect(runToStdout(backend)).toBe("1.234,5\näz\ntrue\n0\n");
	}
});

it("formats in English by default and still maps case for every language", () => {
	const binary = buildNativeBinary({
		fixture,
		name: "engine-component-defaults",
		outDir,
		config: resolveBuildConfig({}),
	});
	expect(runToStdout(binary)).toBe("1,234.5\näz\ntrue\n0\n");
});

it("leaves a component out of a program that doesn't reach it", () => {
	const [reaching, plain] = ["toTemporalInstant().epochMilliseconds", "getTime()"].map(
		(call, index) => {
			const file = path.join(outDir, `component-${index}.mjs`);
			writeFileSync(file, `console.log(new Date(0).${call});\n`);
			const binary = buildNativeBinary({
				fixture: file,
				name: `engine-component-${index}`,
				outDir,
				config: resolveBuildConfig({}),
			});
			expect(runToStdout(binary)).toBe("0\n");
			return statSync(binary).size;
		},
	);
	// Temporal alone takes several hundred kilobytes.
	expect(reaching! - plain!).toBeGreaterThan(256 * 1024);
});
