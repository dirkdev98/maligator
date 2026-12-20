import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
	buildBackendPairFromOneProgramImage,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/local-class-members.mjs";
const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-local-class-members-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

describe("members of a class defined in their calling function", () => {
	it.each([
		{ name: "standalone", provider: false },
		{ name: "with node:http2", provider: true },
	])(
		"match Node $name",
		({ provider }) => {
			const entrypoint = provider
				? path.join(outDir, "local-class-members-http2.mjs")
				: fixture;
			if (provider) {
				writeFileSync(
					entrypoint,
					`import "node:http2";\n${readFileSync(fixture, "utf8")}`,
				);
			}
			const pair = buildBackendPairFromOneProgramImage({
				fixture: entrypoint,
				name: provider ? "local-class-members-http2" : "local-class-members",
				outDir,
			});
			const expected = nodeReferenceOutput([entrypoint]);
			for (const binary of [pair.compiled, pair.interpreted]) {
				expect(runToStdout(binary)).toBe(expected);
				expect(runToStdout(binary, { env: STRESS_ENV, timeoutMs: 60000 })).toBe(expected);
			}
		},
		600000,
	);
});
