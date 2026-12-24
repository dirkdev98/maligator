import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { Differential } from "../../bench/poc/regalloc-fuzz/differential.ts";
import { generate, render } from "../../bench/poc/regalloc-fuzz/program.ts";
import type { Program, Size } from "../../bench/poc/regalloc-fuzz/program.ts";
import { reduce } from "../../bench/poc/regalloc-fuzz/reduce.ts";
import { prepareRunner } from "../../src/runtime-pack/runner.ts";
import { allocatesRegisters, buildsNative, preparedPack } from "./support.ts";

/**
 * A fixed sample of the register allocation fuzzer, so CI keeps a few seconds of
 * what `bench/poc/regalloc-fuzz/run.ts` sweeps.
 */
const SAMPLE: ReadonlyArray<readonly [number, Size]> = [
	[1, "medium"],
	[2, "large"],
	[3, "small"],
	[17, "large"],
];

describe.skipIf(!buildsNative)("seeded random programs across allocation modes", () => {
	let directory = "";
	let differential: Differential | undefined;
	beforeAll(() => {
		const pack = preparedPack();
		directory = mkdtempSync(path.join(tmpdir(), "mal-regalloc-fuzz-"));
		differential = new Differential({
			pack,
			runner: prepareRunner(pack),
			directory,
			...(allocatesRegisters ? {} : { modes: ["native", "portable"] as const }),
		});
	}, 30 * 60_000);
	afterAll(async () => {
		await differential?.close();
		if (directory) rmSync(directory, { recursive: true, force: true });
	});

	test.each(SAMPLE)(
		"seed %i (%s) prints what Node prints in each available mode",
		async (seed, size) => {
			const program = generate(seed, size);
			const verdict = await differential!.check(render(program), program.inputs);
			expect(verdict.invalid).toBe(false);
			expect(verdict.signature, JSON.stringify(verdict, null, "\t")).toEqual([]);
		},
		120_000,
	);
});

test("a reduction keeps the failure it was given and removes what the failure does not need", async () => {
	const program = generate(2, "large");
	const failure = (candidate: Program) => render(candidate).includes("Math.imul(");
	expect(failure(program)).toBe(true);

	const { program: reduced, timedOut } = await reduce(
		program,
		(candidate) => Promise.resolve(failure(candidate)),
		Date.now() + 60_000,
	);

	expect(timedOut).toBe(false);
	expect(failure(reduced)).toBe(true);
	expect(reduced.main).toEqual([]);
	expect(reduced.functions.map((func) => func.body.length)).toEqual([1]);
});
