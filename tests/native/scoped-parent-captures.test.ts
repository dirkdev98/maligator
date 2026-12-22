import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	buildBackendPairFromOneProgramImage,
	resolveHarnessExecutionInvocation,
	runToStdout,
} from "../../src/test-harness.ts";
import { expectMissingOptimization } from "../helpers/missing-optimization.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/scoped-parent-captures.js";
const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-scoped-parent-captures-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

describe("derived classes whose parent captures the function that declares them", () => {
	let expected: string;
	let compiled: string;
	let interpreted: string;
	let compiledOutput: string;
	let interpretedOutput: string;

	beforeAll(() => {
		expected = nodeReferenceOutput([fixture]);
		({ compiled, interpreted } = buildBackendPairFromOneProgramImage({
			fixture,
			name: "scoped-parent-captures",
			production: true,
			config: resolveBuildConfig({ engine: { primordials: "mutable" } }),
			outDir,
		}));
		compiledOutput = runToStdout(compiled);
		interpretedOutput = runToStdout(interpreted);
	}, 600_000);

	function expectFewReceivers(allocationCase: string): void {
		const invocation = resolveHarnessExecutionInvocation(compiled);
		const result = spawnSync(invocation.executable, invocation.args, {
			env: {
				...process.env,
				SCOPED_PARENT_CASE: allocationCase,
				MAL_GC_STATS: "1",
				MAL_GC_AT_EXIT: "1",
			},
			encoding: "utf8",
			timeout: 20_000,
		});
		expect(result.status, result.stderr).toBe(0);
		const constructed = Number(
			result.stdout.match(new RegExp(`^${allocationCase} .* (\\d+)$`, "m"))?.[1],
		);
		const receivers = Number(result.stderr.match(/object_slot_coallocations=(\d+)/)?.[1]);
		expect(constructed).toBeGreaterThan(1000);
		expectMissingOptimization("scalar-replace nonescaping class receivers", () => {
			expect(receivers).toBeLessThan(constructed / 8);
		});
	}

	it("allocates no receiver for a default constructor whose parent writes a binding of the declaring function", () => {
		expectFewReceivers("defaulted");
	});

	it("allocates no receiver for an explicit derived constructor whose parent writes a binding of the declaring function", () => {
		expectFewReceivers("explicit");
	});

	function expectLineMatchesNode(label: string): void {
		const line = (output: string) =>
			output.split("\n").find((candidate) => candidate.startsWith(`${label} `));
		expect(line(expected)).toBeDefined();
		expect(line(compiledOutput)).toBe(line(expected));
		expect(line(interpretedOutput)).toBe(line(expected));
	}

	it("matches Node on both backends for parents that write a binding of the declaring function", () => {
		expectLineMatchesNode("defaulted");
		expectLineMatchesNode("explicit");
	});

	it("constructs through a parent swapped in with Object.setPrototypeOf from another call", () => {
		expectLineMatchesNode("swapped-parent");
	});

	it("runs a parent inherited from another call of the declaring function on that call's bindings", () => {
		expectLineMatchesNode("inherited-parent");
	});
});
