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

const fixture = "tests/local/derived-rest-spread.js";
const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-derived-rest-spread-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

describe("derived constructors that spread their rest parameter into super()", () => {
	let expected: string;
	let compiled: string;
	let interpreted: string;

	beforeAll(() => {
		expected = nodeReferenceOutput([fixture]);
		({ compiled, interpreted } = buildBackendPairFromOneProgramImage({
			fixture,
			name: "derived-rest-spread",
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
				DERIVED_REST_SPREAD_CASE: allocationCase,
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

	it("allocates no receiver for an instance whose constructor spreads its rest into super()", () => {
		expectFewReceivers("spread");
	});

	it("allocates no receiver when the rest starts after a leading parameter", () => {
		expectFewReceivers("spread-after-first");
	});

	function expectNodeOutput(iteratorCase: string): void {
		const env = { ...process.env, DERIVED_REST_SPREAD_CASE: iteratorCase };
		const node = nodeReferenceOutput([fixture], { env });
		expect(runToStdout(compiled, { env })).toBe(node);
		expect(runToStdout(interpreted, { env })).toBe(node);
	}

	it("matches Node on both backends, including a parent swapped mid-loop", () => {
		expect(runToStdout(compiled)).toBe(expected);
		expect(runToStdout(interpreted)).toBe(expected);
	});

	it("iterates the rest again once the array iterator is replaced mid-loop", () => {
		expectNodeOutput("iterator-replaced");
	});

	it("iterates the rest when the constructor replaces the array iterator before super()", () => {
		expectNodeOutput("iterator-replaced-before-super");
	});
});
