import { execFileSync } from "node:child_process";
import { expect, it } from "vitest";
import { familyNames, generate } from "../scripts/fuzz/generator.ts";
import type { Program } from "../scripts/fuzz/generator.ts";
import { classify } from "../scripts/fuzz/runner.ts";
import type { CaseResult } from "../scripts/fuzz/runner.ts";
import { shrink } from "../scripts/fuzz/shrink.ts";

const seeds = [
	42, 1510539918, 0, 3456789, 1242976499, 2113875956, 59397, 3957050840, 818383601,
];

function runNode(program: Program): string {
	return execFileSync(process.execPath, ["--input-type=module"], {
		input: program.source,
		encoding: "utf8",
		timeout: 2000,
	});
}

function observations(program: Program, node: string, production = node): CaseResult {
	const reference = { status: "success", runs: 2, output: node } as const;
	return classify(program, {
		node: reference,
		interpreted: reference,
		development: reference,
		production: { ...reference, output: production },
	});
}

it("prints the same standalone module from a seed or its recorded choices", () => {
	for (const seed of seeds) {
		const program = generate(seed);
		for (const args of [[], ["--recipe", program.choices.join(",")]]) {
			const printed = execFileSync(
				process.execPath,
				["scripts/fuzz.ts", "--seed", String(seed), ...args],
				{ encoding: "utf8" },
			);
			expect(printed).toBe(program.source);
		}
	}
});

it("finishes both phases with repeatable Node observations for every family", () => {
	const covered = new Set<string>();
	for (const seed of seeds) {
		const program = generate(seed);
		const first = runNode(program);
		expect(first).toContain("before.result=");
		expect(first).toContain("after.result=");
		expect(observations(program, first, runNode(program)).verdict).toBe("agreement");
		covered.add(program.family);
	}
	expect(covered).toEqual(new Set(familyNames));
});

it("reduces a surrogate pair disagreement while retaining its observation on replay", async () => {
	const seed = 2113875956;
	const original = generate(seed);
	const planted = (program: Program) => {
		const output = runNode(program);
		const pair = "after.result=utf16:d83dde80\n";
		const changed = output.includes(pair)
			? output.replace(pair, "after.result=utf16:fffd\n")
			: output.replace(/^before.result=.*$/m, "before.result=undefined:undefined");
		return observations(program, output, changed);
	};
	const originalVerdict = planted(original);
	const reduced = await shrink(seed, original, originalVerdict, (p) =>
		Promise.resolve(planted(p)),
	);
	expect(reduced.program.source.length).toBeLessThan(original.source.length);
	expect(reduced.result.observation).toBe("after.result");
	const replay = generate(seed, reduced.program.choices);
	expect(runNode(replay)).toContain("after.result=utf16:d83dde80\n");
	expect(planted(replay).signature).toBe(originalVerdict.signature);
});
