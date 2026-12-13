import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	buildBackendPairFromOneProgramImage,
	HOST_MAIN,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

describe("reads of merged object literals", () => {
	const fixture = "tests/local/merged-literal-reads.js";
	const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-merged-literal-reads-"));
	afterAll(() => rmSync(outDir, { recursive: true, force: true }));

	it("reads each literal's own fields like the objects in production builds", () => {
		const expected = nodeReferenceOutput([fixture]);
		const pair = buildBackendPairFromOneProgramImage({
			fixture,
			name: "merged-literal-reads",
			mainFile: HOST_MAIN,
			production: true,
			config: resolveBuildConfig({}),
			outDir,
		});
		for (const binary of [pair.compiled, pair.interpreted])
			for (const env of [{}, STRESS_ENV])
				expect(runToStdout(binary, { env })).toBe(expected);
	});

	it("builds a production executable that passes a reassigned literal's field to indexOf", () => {
		const cwd = mkdtempSync(path.join(os.tmpdir(), "mal-merged-literal-call-"));
		const options = { cwd, encoding: "utf8" as const, timeout: 120_000 };
		try {
			writeFileSync(
				path.join(cwd, "main.mjs"),
				`function position(values, flip) {
	let target = { x: 2, y: 3 };
	if (flip) target = { x: 5, y: 7 };
	return values.indexOf(target.x);
}
console.log(position([2, 5], process.argv.length > 2));
`,
			);
			const cli = path.resolve(import.meta.dirname, "../../src/index.ts");
			const binary = execFileSync(
				process.execPath,
				[cli, "build", "main.mjs", "--production"],
				options,
			).trim();
			for (const [args, expected] of [
				[[], "0\n"],
				[["flip"], "1\n"],
			] as const)
				expect(execFileSync(binary, args, options)).toBe(expected);
		} finally {
			rmSync(cwd, { recursive: true, force: true });
		}
	}, 300_000);
});
