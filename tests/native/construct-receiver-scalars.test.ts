import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import type { ProgramImage } from "../../src/compiler/target/program-image.ts";
import {
	buildBackendPairFromOneProgramImage,
	resolveHarnessExecutionInvocation,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/construct-receiver-scalars.js";
const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-construct-receiver-scalars-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

function functionOpcodes(image: ProgramImage, name: string): ReadonlyArray<string> {
	const fn = image.runtime.functions.find(
		(candidate) =>
			String.fromCharCode(
				...(image.runtime.stringConstants[candidate.nameStringIndex] ?? []),
			) === name,
	);
	if (fn === undefined) throw new Error(`No function ${name} in the program image`);
	return fn.instructions.map((instruction) => instruction.opcode);
}

describe("class instances that only their own fields observe", () => {
	let expected: string;
	let compiled: string;
	let interpreted: string;
	let programImage: ProgramImage;

	beforeAll(() => {
		expected = nodeReferenceOutput([fixture]);
		({ compiled, interpreted, programImage } = buildBackendPairFromOneProgramImage({
			fixture,
			name: "construct-receiver-scalars",
			production: true,
			config: resolveBuildConfig({ engine: { primordials: "mutable" } }),
			outDir,
		}));
	}, 600_000);

	it("allocates no receiver for instances read only through defined fields", () => {
		const allocating = [
			"moduleLevelPairs",
			"nestedBoxes",
			"chainedFields",
			"throwingInitializer",
		].filter((name) =>
			functionOpcodes(programImage, name).includes("CREATE_BASE_CONSTRUCT_RECEIVER"),
		);
		expect(allocating).toEqual([]);
	});

	function expectFewReceivers(allocationCase: string): void {
		const invocation = resolveHarnessExecutionInvocation(compiled);
		const result = spawnSync(invocation.executable, invocation.args, {
			env: {
				...process.env,
				CONSTRUCT_RECEIVER_CASE: allocationCase,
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
		expect(receivers).toBeLessThan(constructed / 8);
	}

	it("allocates no receiver for constructor-body assignments read only as fields", () => {
		expectFewReceivers("assigned");
	});

	it("allocates no receiver for a class declared per call", () => {
		expectFewReceivers("nested-assigned");
	});

	it("allocates no receiver for an instance whose prototype method consumes it", () => {
		expectFewReceivers("settled");
	});

	it("allocates no receiver for a per-call class whose method consumes its instance", () => {
		expectFewReceivers("nested-settled");
	});

	it("allocates no receiver for a constructor that assigns its initialized fields", () => {
		expectFewReceivers("initialized");
	});

	it("allocates no receiver for a held instance whose method runs after other code", () => {
		expectFewReceivers("held-settled");
	});

	it("allocates no receiver when a switch over the method result's type consumes it", () => {
		expectFewReceivers("switched-settled");
	});

	it("allocates no receiver for an instance stored to a module binding nothing reads", () => {
		expectFewReceivers("stored-unread");
	});

	it("allocates no receiver for a derived instance read only through its fields", () => {
		expectFewReceivers("derived");
	});

	it("allocates no receiver for an instance of a derived class without a constructor", () => {
		expectFewReceivers("defaulted");
	});

	it("allocates no receiver for a derived instance whose constructor calls code before super()", () => {
		expectFewReceivers("prefixed");
	});

	it("allocates no receiver for a derived instance that its parent's method consumes", () => {
		expectFewReceivers("inherited-method");
	});

	it("matches Node on both backends, including escaping and early-read instances", () => {
		expect(runToStdout(compiled)).toBe(expected);
		expect(runToStdout(interpreted)).toBe(expected);
	});

	it("matches Node under collection stress", () => {
		expect(runToStdout(compiled, { env: STRESS_ENV, timeoutMs: 60_000 })).toBe(expected);
	});
});
