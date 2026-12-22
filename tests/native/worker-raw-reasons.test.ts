import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, expect, it } from "vitest";
import {
	buildBackendPairFromOneProgramImage,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";

const outDir = mkdtempSync(join(tmpdir(), "mal-worker-raw-reasons-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

function outputs(program: string): Array<string> {
	const { compiled, interpreted } = buildBackendPairFromOneProgramImage({
		fixture: `tests/local/worker-raw-reasons/${program}.mjs`,
		name: `worker-raw-reasons-${program}`,
		outDir,
	});
	return [
		runToStdout(compiled),
		runToStdout(compiled, { env: STRESS_ENV }),
		runToStdout(interpreted),
		runToStdout(interpreted, { env: STRESS_ENV }),
	];
}

const REJECTED = `error: error TypeError rejected, closed error 1, same reason true
number: error 42, closed error 1, same reason true
undefined: error undefined, closed error 1, same reason true
object: error {"marker":42}, closed error 1, same reason true
`;
const HANDLED = `error: message handled true, closed completed 0
number: message handled true, closed completed 0
undefined: message handled true, closed completed 0
object: message handled true, closed completed 0
`;

it.each([
	["a program without `process`", "plain"],
	["a program that only looks up `process.on`", "lookup"],
])("gives a raw parent the reason itself, once, in %s", (_, program) => {
	for (const output of outputs(program)) expect(output).toBe(REJECTED);
});

it("gives a raw parent nothing its worker handled itself", () => {
	for (const output of outputs("handled")) expect(output).toBe(HANDLED);
});
