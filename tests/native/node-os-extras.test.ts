import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildNativeBinary, HOST_MAIN, runToStdout } from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/node-os.mjs";
const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-node-os-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

/** The first core this process may use, which needn't be the machine's first. */
function allowedCore(): string {
	const status = readFileSync("/proc/self/status", "utf8");
	return /^Cpus_allowed_list:\s*(\d+)/m.exec(status)![1]!;
}

describe("node:os interfaces, priority, constants and processors", () => {
	let expected: string;
	const binaries: Record<string, string> = {};

	beforeAll(() => {
		expected = nodeReferenceOutput([fixture]);
		for (const compiled of [true, false]) {
			binaries[compiled ? "compiled" : "interpreted"] = buildNativeBinary({
				fixture,
				name: `node-os-${compiled ? "compiled" : "interpreted"}`,
				mainFile: HOST_MAIN,
				outDir,
				compiled,
			});
		}
	}, 600_000);

	it.each(["compiled", "interpreted"])("matches Node when %s", (variant) => {
		expect(runToStdout(binaries[variant]!)).toBe(expected);
	});

	it.runIf(process.platform === "linux")("counts only the cores it may use", () => {
		const onOneCore = (...command: ReadonlyArray<string>) =>
			execFileSync("taskset", ["--cpu-list", allowedCore(), ...command], {
				encoding: "utf8",
			});
		const output = onOneCore(binaries.compiled!);
		expect(output).toContain(`processors [${os.cpus().length},1,1]`);
		expect(output).toBe(onOneCore(process.execPath, fixture));
	});
});
