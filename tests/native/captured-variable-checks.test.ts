import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	buildBackendPairFromOneProgramImage,
	runToStdout,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/captured-variable-checks.cjs";
const outDir = mkdtempSync(join(tmpdir(), "mal-captured-variable-checks-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

describe("a variable that a function shares with the code around it", () => {
	let binaries: ReturnType<typeof buildBackendPairFromOneProgramImage>;
	beforeAll(() => {
		binaries = buildBackendPairFromOneProgramImage({
			fixture,
			name: "captured-variable-checks",
			outDir,
			evalEnabled: true,
		});
	}, 600_000);

	it.each(["compiled", "interpreted"] as const)(
		"throws until its declaration ran, and never after that, in %s code",
		(backend) => {
			expect(runToStdout(binaries[backend])).toBe(nodeReferenceOutput([fixture]));
		},
	);
});
