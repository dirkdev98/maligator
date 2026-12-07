import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	buildBackendPairFromOneProgramImage,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";

const fixture = "tests/local/accessor-calls.mjs";
const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-accessor-calls-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

describe("class accessor calls", () => {
	it("probe for the hinted accessor and keep ordinary semantics for every other receiver", () => {
		const pair = buildBackendPairFromOneProgramImage({
			fixture,
			name: "accessor-calls",
			outDir,
		});
		const probes = new Set<string>();
		for (const fn of pair.programImage.native.functions)
			for (const instruction of fn.body.instructions)
				if (instruction.opcode === "PROBE_READ") probes.add(instruction.readKind);
		expect(probes.has("getter")).toBe(true);
		expect(probes.has("setter")).toBe(true);
		expect(probes.has("has-instance")).toBe(true);
		const { runtime, native } = pair.programImage;
		const probesGetter = (name: string) =>
			native.functions
				.find(
					(fn) =>
						String.fromCharCode(
							...(runtime.stringConstants[fn.body.nameStringIndex] ?? []),
						) === name,
				)
				?.body.instructions.some(
					(op) => op.opcode === "PROBE_READ" && op.readKind === "getter",
				);
		expect(probesGetter("sampleMeter")).toBe(true);
		// The read sits in a helper without a loop until inlining moves it into one.
		expect(probesGetter("readRounds")).toBe(true);
		// Two classes define the getter it reads.
		expect(probesGetter("sumAreas")).toBe(true);
		const expected = execFileSync(process.execPath, [fixture], { encoding: "utf8" });
		for (const binary of [pair.compiled, pair.interpreted]) {
			expect(runToStdout(binary)).toBe(expected);
			expect(runToStdout(binary, { env: STRESS_ENV, timeoutMs: 60000 })).toBe(expected);
		}
	}, 600000);
	it("resolves same-name getters from constructed, literal, super and static-initializer receivers", () => {
		const fixture = "tests/local/receiver-getters.mjs";
		const pair = buildBackendPairFromOneProgramImage({
			fixture,
			name: "receiver-getters",
			outDir,
		});
		const { runtime, native } = pair.programImage;
		for (const name of ["readView", "readCounter", "parentAmount", "readGauge"]) {
			const fn = native.functions.find(
				({ body }) =>
					String.fromCharCode(
						...(runtime.stringConstants[body.nameStringIndex] ?? []),
					) === name,
			);
			expect(
				fn?.body.instructions.some(
					(op) => op.opcode === "PROBE_READ" && op.readKind === "getter",
				),
				name,
			).toBe(true);
		}
		const expected = execFileSync(process.execPath, [fixture], { encoding: "utf8" });
		for (const binary of [pair.compiled, pair.interpreted])
			expect(runToStdout(binary, { env: STRESS_ENV, timeoutMs: 60000 })).toBe(expected);
	}, 600000);
	it("probes setters of constructed, inherited and this receivers outside loops", () => {
		const fixture = "tests/local/receiver-setters.mjs";
		const pair = buildBackendPairFromOneProgramImage({
			fixture,
			name: "receiver-setters",
			outDir,
		});
		const { runtime, native } = pair.programImage;
		for (const name of ["writeSink", "writeInherited", "reset"]) {
			const fn = native.functions.find(
				({ body }) =>
					String.fromCharCode(
						...(runtime.stringConstants[body.nameStringIndex] ?? []),
					) === name,
			);
			expect(
				fn?.body.instructions.some(
					(op) => op.opcode === "PROBE_READ" && op.readKind === "setter",
				),
				name,
			).toBe(true);
		}
		const expected = execFileSync(process.execPath, [fixture], { encoding: "utf8" });
		for (const binary of [pair.compiled, pair.interpreted])
			expect(runToStdout(binary, { env: STRESS_ENV, timeoutMs: 60000 })).toBe(expected);
	}, 600000);
	it("probes the shared getter names that dispatched getters carry into a loop", () => {
		const fixture = "tests/local/dispatched-getter-reads.mjs";
		const pair = buildBackendPairFromOneProgramImage({
			fixture,
			name: "dispatched-getter-reads",
			config: resolveBuildConfig({}),
			production: true,
			outDir,
		});
		const { runtime, native } = pair.programImage;
		const probed = new Set(
			native.functions.flatMap(({ body }) =>
				body.instructions.flatMap((op) =>
					op.opcode === "PROBE_READ" && op.readKind === "getter"
						? [String.fromCharCode(...(runtime.stringConstants[op.stringIndex] ?? []))]
						: [],
				),
			),
		);
		expect([...probed].sort()).toEqual(["amount", "step"]);
		const expected = execFileSync(process.execPath, [fixture], { encoding: "utf8" });
		for (const binary of [pair.compiled, pair.interpreted]) {
			expect(runToStdout(binary)).toBe(expected);
			expect(runToStdout(binary, { env: STRESS_ENV, timeoutMs: 60000 })).toBe(expected);
		}
	}, 600000);
	it("keeps a getter loop's hoisted reads exact when the getter, receiver or captured record changes", () => {
		const fixture = "tests/local/getter-loop-invariants.mjs";
		const pair = buildBackendPairFromOneProgramImage({
			fixture,
			name: "getter-loop-invariants",
			outDir,
		});
		const expected = execFileSync(process.execPath, [fixture], { encoding: "utf8" });
		for (const binary of [pair.compiled, pair.interpreted]) {
			expect(runToStdout(binary)).toBe(expected);
			expect(runToStdout(binary, { env: STRESS_ENV, timeoutMs: 60000 })).toBe(expected);
		}
	}, 600000);
	it("keeps a getter loop exact when its helper's object-literal record or activation changes", () => {
		const fixture = "tests/local/getter-helper-literal-record.mjs";
		const pair = buildBackendPairFromOneProgramImage({
			fixture,
			name: "getter-helper-literal-record",
			outDir,
		});
		const expected = execFileSync(process.execPath, [fixture], { encoding: "utf8" });
		for (const binary of [pair.compiled, pair.interpreted]) {
			expect(runToStdout(binary)).toBe(expected);
			expect(runToStdout(binary, { env: STRESS_ENV, timeoutMs: 60000 })).toBe(expected);
		}
	}, 600000);
});
