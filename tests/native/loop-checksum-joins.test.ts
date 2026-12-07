import { execFileSync } from "node:child_process";
import { beforeAll, expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	buildBackendPairFromOneProgramImage,
	runToStdout,
} from "../../src/test-harness.ts";

const fixture = "tests/local/loop-checksum-joins.mjs";
let pair: ReturnType<typeof buildBackendPairFromOneProgramImage>;

beforeAll(() => {
	pair = buildBackendPairFromOneProgramImage({
		fixture,
		name: "loop-checksum-joins",
		production: true,
		toolchainBridge: false,
		config: resolveBuildConfig({
			engine: { primordials: "locked", eval: false, realms: false },
		}),
	});
});

it("keeps a wrapping checksum in signed integer storage through a protected loop", () => {
	const { native, runtime } = pair.programImage;
	const fn = native.functions.find(
		({ body }) =>
			String.fromCharCode(...(runtime.stringConstants[body.nameStringIndex] ?? [])) ===
			"checksum",
	)!;
	const entry = fn.directEntries.find(({ parameterRepresentations }) =>
		parameterRepresentations.includes("number"),
	)!;
	const ret = fn.body.instructions.find((op) => op.opcode === "RETURN")!;
	expect(entry.resultRepresentation).toBe("number");
	expect(entry.registerRepresentations[ret.value]).toBe("int32");
});

it("matches Node through throws, bound coercions and counter writes", () => {
	const expected = execFileSync(process.execPath, [fixture], { encoding: "utf8" });
	for (const binary of [pair.compiled, pair.interpreted])
		expect(runToStdout(binary)).toBe(expected);
});
