import { execFileSync, spawnSync } from "node:child_process";
import { expect, it } from "vitest";
import { familyNames, generate } from "../scripts/fuzz/generator.ts";
import type { Program } from "../scripts/fuzz/generator.ts";
import { classify } from "../scripts/fuzz/runner.ts";
import type { CaseResult } from "../scripts/fuzz/runner.ts";
import { shrink } from "../scripts/fuzz/shrink.ts";

const seeds = [
	42, 3824943430, 688729335, 677767259, 1902269624, 292829301, 1200876378, 2628676691,
	2967671628, 1589049043, 3082943034, 3105020652, 3621926565, 1272002314, 781694284,
	3079170623, 187112858,
];

function runNode(program: Program): string {
	return execFileSync(process.execPath, ["--input-type=module"], {
		input: program.source,
		encoding: "utf8",
		timeout: 2000,
	});
}

function measure(source: string) {
	const measured = spawnSync(
		process.execPath,
		["--input-type=module", "-", "measure", "64", "128"],
		{
			input: source,
			encoding: "utf8",
			timeout: 2000,
		},
	);
	expect(measured.status).toBe(0);
	return measured;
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

it.each(seeds)(
	"prints the same standalone module from seed %i or its recorded choices",
	(seed) => {
		const program = generate(seed);
		for (const args of [[], ["--recipe", program.choices.join(",")]]) {
			const printed = execFileSync(
				process.execPath,
				["scripts/fuzz.ts", "--seed", String(seed), ...args],
				{ encoding: "utf8" },
			);
			expect(printed).toBe(program.source);
		}
	},
);

it("repeats the ordinary and amplified Node observations for every family", () => {
	const covered = new Set<string>();
	for (const seed of seeds) {
		const program = generate(seed);
		const sample = () => {
			const { stdout, stderr } = measure(program.source);
			expect(stderr).toMatch(/^fuzz-time before 64 [\d.e+-]+$/m);
			expect(stderr).toMatch(/^fuzz-time after 128 [\d.e+-]+$/m);
			return {
				output: stdout,
				hotOutput: stderr.replace(/^fuzz-time .*\n/gm, ""),
				status: "success",
				runs: 2,
			} as const;
		};
		const first = sample();
		expect(program.transitionKind).toBeTruthy();
		expect(
			classify(program, {
				node: first,
				production: sample(),
				interpreted: first,
				development: first,
			}).verdict,
		).toBe("agreement");
		covered.add(program.family);
	}
	expect(covered).toEqual(new Set(familyNames));
});

it("retains successful RegExp tests when the final global match misses", () => {
	const output = runNode(generate(781694284));
	const hits = (phase: string) =>
		Number(new RegExp(`^${phase}\\.matches=number:(\\d+)$`, "m").exec(output)?.[1]);
	expect(output).toContain("after.result=boolean:false\n");
	expect(hits("after")).toBeGreaterThan(hits("before"));
});

it("reduces a surrogate pair disagreement while retaining its observation on replay", async () => {
	const seed = 292829301;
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

it("preserves the original map observations while timing both phases on the same map", () => {
	const program = generate(2967671628, [8, 2, 0, 0, 0]);
	const measured = measure(program.source);
	expect(measured.stdout).toBe(runNode(program));
	expect(measured.stdout).toContain("after.mapped=number:9\n");
	expect(measured.stderr).toContain("after.mapped=number:193\n");
});

it("restores the original push after a timed scenario", () => {
	const program = generate(3082943034);
	const measured = measure(
		`const originalPush = Array.prototype.push;\n${program.source}\nconsole.log(Array.prototype.push === originalPush);`,
	);
	expect(measured.stdout).toContain("before.first=number:1\n");
	expect(measured.stdout).toContain("after.first=number:2\n");
	expect(measured.stdout.trimEnd().split("\n").at(-1)).toBe("true");
	expect(measured.stderr).toContain("before.first=number:1\n");
});

it("reduces a JSON indentation disagreement to a replayable recipe", async () => {
	const seed = 3079170623;
	const original = generate(seed);
	const planted = (program: Program) => {
		const output = runNode(program);
		const observed = output.match(/^after\.result=utf16:.*$/m)?.[0];
		const changed = observed?.includes("000a")
			? output.replace(observed, "after.result=utf16:007b007d")
			: output;
		return observations(program, output, changed);
	};
	const mismatch = planted(original);
	const reduced = await shrink(seed, original, mismatch, (p) =>
		Promise.resolve(planted(p)),
	);
	expect(reduced.program.source.length).toBeLessThan(original.source.length);
	expect(mismatch.observation).toBe("after.result");
	expect(planted(generate(seed, reduced.program.choices)).signature).toBe(
		mismatch.signature,
	);
});
