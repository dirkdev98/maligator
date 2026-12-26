import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { buildNativeBinary, HOST_MAIN, runToStdout } from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/node-net-poll-phase.mjs";
const outDir = mkdtempSync(join(tmpdir(), "mal-node-net-poll-phase-"));
let binary: string;
beforeAll(() => {
	binary = buildNativeBinary({
		fixture,
		name: "node-net-poll-phase",
		mainFile: HOST_MAIN,
		outDir,
	});
});
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

it("runs the data events one poll found before their setImmediate callbacks, as Node does", () => {
	for (const output of [
		nodeReferenceOutput([fixture], { timeout: 30000 }),
		runToStdout(binary, { timeoutMs: 30000 }),
	]) {
		const rounds = output.trimEnd().split("\n");
		expect(rounds).toHaveLength(3);
		for (const round of rounds) {
			const events = round.split(", ");
			const data = events.slice(0, 2);
			expect(data.toSorted()).toEqual(["data a", "data b"]);
			expect(events.slice(2)).toEqual(
				data.map((event) => event.replace("data ", "immediate ")),
			);
		}
	}
});
