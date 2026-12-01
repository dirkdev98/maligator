import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
	buildBackendPairFromOneProgramImage,
	HOST_MAIN,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";

const directory = mkdtempSync(path.join(tmpdir(), "mal-fs-order-"));
const fixture = "tests/local/node-fs-callback-order.cjs";
let binaries: ReturnType<typeof buildBackendPairFromOneProgramImage>;
let expected: string;

// The outer timer and immediate race the I/O. Only a completion in the poll phase
// guarantees the inner immediate precedes the inner timer.
function checkpoints(output: string) {
	return output
		.trim()
		.split("\n")
		.map((line) => {
			const [label, trace] = line.split("\t");
			if (trace === undefined) return line;
			const io = label !== "read empty" && label !== "promises.readFile";
			const events = trace.split("|").filter((event) => {
				if (event === "outer immediate" || event === "outer timer") return false;
				return io || (event !== "inner immediate" && event !== "inner timer");
			});
			return [label, ...events];
		});
}

beforeAll(() => {
	expected = execFileSync(process.execPath, [fixture], {
		env: { ...process.env, TMPDIR: directory },
		encoding: "utf8",
	});
	binaries = buildBackendPairFromOneProgramImage({
		fixture,
		name: "node-fs-callback-order",
		outDir: directory,
		mainFile: HOST_MAIN,
		evalEnabled: false,
		realmsEnabled: false,
	});
});
afterAll(() => rmSync(directory, { recursive: true, force: true }));

for (const backend of ["compiled", "interpreted"] as const) {
	it.each([
		{ mode: "normal", env: {} },
		{ mode: "GC stress", env: STRESS_ENV },
	])(`${backend} matches Node's filesystem callback ordering under $mode`, ({ env }) => {
		expect(
			checkpoints(runToStdout(binaries[backend], { env: { ...env, TMPDIR: directory } })),
		).toEqual(checkpoints(expected));
	});
}
