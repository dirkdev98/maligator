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
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/iterated-keys-realms.mjs";
const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-iterated-keys-realms-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

describe("names of objects that two realms share", () => {
	let expected: string;
	let binaries: ReturnType<typeof buildBackendPairFromOneProgramImage>;
	beforeAll(() => {
		expected = nodeReferenceOutput([fixture]);
		binaries = buildBackendPairFromOneProgramImage({
			fixture,
			name: "iterated-keys-realms",
			outDir,
			config: resolveBuildConfig({
				engine: { primordials: "mutable", realms: true, eval: true },
			}),
		});
	});

	it.each(["compiled", "interpreted"] as const)(
		"follows the realm of `Object.keys` and of the prototype in %s mode",
		(mode) => {
			expect(runToStdout(binaries[mode])).toBe(expected);
			expect(runToStdout(binaries[mode], { env: STRESS_ENV })).toBe(expected);
		},
	);
});
