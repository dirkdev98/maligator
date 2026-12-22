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

const fixture = "tests/local/branching-constructor-receivers.js";
const outDir = mkdtempSync(
	path.join(os.tmpdir(), "mal-branching-constructor-receivers-"),
);
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

describe("class constructors whose bodies branch before storing their fields", () => {
	let expected: string;
	let compiled: string;
	let interpreted: string;

	beforeAll(() => {
		expected = nodeReferenceOutput([fixture]);
		({ compiled, interpreted } = buildBackendPairFromOneProgramImage({
			fixture,
			name: "branching-constructor-receivers",
			production: true,
			config: resolveBuildConfig({ engine: { primordials: "mutable" } }),
			outDir,
		}));
	}, 600_000);

	function expectFewReceivers(allocationCase: string): void {
		const invocation = resolveHarnessExecutionInvocation(compiled);
		const result = spawnSync(invocation.executable, invocation.args, {
			env: {
				...process.env,
				BRANCHING_CONSTRUCTOR_CASE: allocationCase,
				MAL_GC_STATS: "1",
				MAL_GC_AT_EXIT: "1",
			},
			encoding: "utf8",
			timeout: 20_000,
		});
		expect(result.status, result.stderr).toBe(0);
		const constructed = Number(
			result.stdout.match(new RegExp(`^${allocationCase} -?\\d+ (\\d+)$`, "m"))?.[1],
		);
		const receivers = Number(result.stderr.match(/object_slot_coallocations=(\d+)/)?.[1]);
		expect(constructed).toBeGreaterThan(1000);
		expectMissingOptimization("scalar-replace nonescaping class receivers", () => {
			expect(receivers).toBeLessThan(constructed / 8);
		});
	}

	it("allocates no receiver when an if/else stores a field in either arm", () => {
		expectFewReceivers("if-else");
	});

	it("allocates no receiver when a conditional expression picks the stored value", () => {
		expectFewReceivers("conditional");
	});

	it("allocates no receiver when every switch case stores the same field", () => {
		expectFewReceivers("switch");
	});

	it("allocates no receiver when a class field precedes the branching stores", () => {
		expectFewReceivers("with-field");
	});

	it("allocates no receiver when a derived body stores a field in either arm after super()", () => {
		expectFewReceivers("derived-if-else");
	});

	it("scalar-replaces the receiver when a method reads fields from both arms after super()", () => {
		expectFewReceivers("derived-branch-method");
	});

	it("allocates no receiver when a derived class's parent stores a field in either arm", () => {
		expectFewReceivers("derived-branching-parent");
	});

	it("allocates no receiver when a derived body runs as one path after a branching parent", () => {
		expectFewReceivers("derived-linear-after-branching-parent");
	});

	it("allocates no receiver for two derived classes that extend one parent", () => {
		expectFewReceivers("shared-parent");
	});

	it("matches Node on both backends across prototype changes, escaping receivers and differing field orders", () => {
		expect(runToStdout(compiled)).toBe(expected);
		expect(runToStdout(interpreted)).toBe(expected);
	});
});
