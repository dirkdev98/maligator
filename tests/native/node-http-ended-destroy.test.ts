import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	buildBackendPairFromOneProgramImage,
	HOST_MAIN,
	resolveHarnessExecutionInvocation,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const outDir = mkdtempSync(join(tmpdir(), "mal-node-http-ended-destroy-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

describe.each([
	["closes the connection", "node-http-ended-destroy"],
	["ends the process", "node-http-ended-exit"],
])("sends what a response wrote before its handler %s", (_, name) => {
	const fixture = `tests/local/${name}.mjs`;
	let binaries: { compiled: string; interpreted: string };
	let expected: string;
	beforeAll(() => {
		binaries = buildBackendPairFromOneProgramImage({
			fixture,
			name,
			mainFile: HOST_MAIN,
			outDir,
		});
		expected = nodeReferenceOutput([fixture], {
			env: { ...process.env, SERVER: JSON.stringify([process.execPath, fixture]) },
		});
	});

	it.each(["compiled", "interpreted"] as const)("in %s code", (backend) => {
		const { executable, args } = resolveHarnessExecutionInvocation(binaries[backend]);
		const SERVER = JSON.stringify([executable, ...args]);
		for (const env of [{ SERVER }, { ...STRESS_ENV, SERVER }])
			expect(runToStdout(binaries[backend], { env })).toBe(expected);
	});
});
