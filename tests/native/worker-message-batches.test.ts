import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildNativeBinary, runToStdout, STRESS_ENV } from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/worker-message-batches/main.mjs";

// Each scenario prints one "label: result" line.
function scenarios(stdout: string): Map<string, string> {
	const lines = stdout.trimEnd().split("\n");
	expect(lines.at(-1)).toBe("done");
	return new Map(
		lines.slice(0, -1).map((line) => {
			const separator = line.indexOf(": ");
			return [line.slice(0, separator), line.slice(separator + 2)];
		}),
	);
}

describe("Node-policy ports delivering queued messages in batches", () => {
	let outDir: string;
	let node: Map<string, string>;
	const runs: Array<{ env: string; scenarios: Map<string, string> }> = [];

	beforeAll(() => {
		outDir = mkdtempSync(path.join(os.tmpdir(), "mal-worker-message-batches-"));
		node = scenarios(nodeReferenceOutput([fixture]));
		const binary = buildNativeBinary({ fixture, name: "worker-message-batches", outDir });
		for (const [name, env] of [
			["default", {}],
			["gc stress", STRESS_ENV],
		] as const) {
			runs.push({
				env: name,
				scenarios: scenarios(runToStdout(binary, { env, timeoutMs: 60_000 })),
			});
		}
	}, 600_000);
	afterAll(() => rmSync(outDir, { recursive: true, force: true }));

	function matchesNode(label: string): void {
		const expected = node.get(label);
		expect(expected, `Node: ${label}`).toBeDefined();
		for (const run of runs) {
			const actual = run.scenarios.get(label);
			expect(actual, `${run.env}: ${label}`).toBeDefined();
			expect(actual, `${run.env}: ${label}`).toBe(expected);
		}
	}

	it("runs nextTicks and microtasks after every message of a same-thread burst", () => {
		matchesNode("same-thread turns");
	});

	it("runs nextTicks and microtasks after every message of a worker backlog", () => {
		matchesNode("worker backlog broken turn");
	});

	it("keeps a racing worker burst in order", () => {
		matchesNode("worker burst");
	});

	it("receiveMessageOnPort takes the next queued message in the middle of a burst", () => {
		matchesNode("receive during burst");
	});

	it("delivers messages queued before the port closes, then close", () => {
		matchesNode("close during burst");
		matchesNode("peer close after burst");
	});

	it("carries a transferred port's undelivered messages in order", () => {
		matchesNode("transfer during burst");
		matchesNode("transfer to worker during burst");
	});
});
