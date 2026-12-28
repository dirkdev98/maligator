import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, test } from "vitest";
import { buildBackendPairs, runToStdout, STRESS_ENV } from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const FIXTURES = [
	["captured copies and cells", "tests/local/capture-kinds.cjs"],
	[
		"a captured parameter written through `arguments`",
		"tests/local/capture-kinds-arguments.cjs",
	],
] as const;
const outDir = mkdtempSync(join(tmpdir(), "mal-capture-kinds-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

let pairs: ReturnType<typeof buildBackendPairs>;
beforeAll(() => {
	pairs = buildBackendPairs(
		FIXTURES.map(([, fixture], at) => ({ fixture, name: `capture-kinds-${at}` })),
		{ outDir },
	);
}, 120_000);

test.each(FIXTURES.map(([what, fixture], at) => [what, fixture, at] as const))(
	"%s behave as in Node in native and portable code",
	(_, fixture, at) => {
		const { compiled, interpreted } = pairs[at]!;
		const expected = nodeReferenceOutput([fixture]);
		for (const executable of [compiled, interpreted])
			expect(runToStdout(executable, { env: STRESS_ENV, timeoutMs: 60_000 })).toBe(
				expected,
			);
	},
	120_000,
);
