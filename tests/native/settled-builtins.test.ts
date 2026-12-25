import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	buildBackendPairFromOneProgramImage,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { preparedNativeEvalConfig } from "../helpers/native-eval-config.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-settled-builtins-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

describe.each([
	["settled-builtins", "locked"],
	["settled-builtins", "mutable"],
	["forwarding-calls", "locked"],
	["forwarding-calls", "mutable"],
	["endless-forwarding", "locked"],
	["replaced-builtins", "mutable"],
] as const)("%s with %s primordials", (name, primordials) => {
	const fixture = `tests/local/${name}.mjs`;
	let binaries: Record<"compiled" | "interpreted", string>;
	let expected: string;
	beforeAll(() => {
		binaries = buildBackendPairFromOneProgramImage({
			fixture,
			name: `${name}-${primordials}`,
			outDir,
			config: preparedNativeEvalConfig({ primordials }),
		});
		expected = nodeReferenceOutput([fixture]);
	}, 600_000);

	it.each(["compiled", "interpreted"] as const)(
		"gives what Node gives, %s",
		(backend) => {
			expect(runToStdout(binaries[backend], { timeoutMs: 30_000 })).toBe(expected);
		},
	);

	// A deep stack that every call scans would take minutes.
	it.skipIf(name === "endless-forwarding")(
		"keeps its values alive when every allocation collects",
		() => {
			expect(runToStdout(binaries.compiled, { env: STRESS_ENV, timeoutMs: 60_000 })).toBe(
				expected,
			);
		},
	);
});
