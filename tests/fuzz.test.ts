import { execFileSync, spawnSync } from "node:child_process";
import { expect, it } from "vitest";
import { familyNames, generate } from "../scripts/fuzz/generator.ts";
import type { Program } from "../scripts/fuzz/generator.ts";
import { decisions, issueBody } from "../scripts/fuzz/issues.ts";
import type { Finding, Issue, Report } from "../scripts/fuzz/issues.ts";
import { confirmation, perfSignature, screens } from "../scripts/fuzz/perf.ts";
import type { Measurement, Pair } from "../scripts/fuzz/perf.ts";
import { classify, digest } from "../scripts/fuzz/runner.ts";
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

it("accepts UTF-16 only as complete code units in value observations", () => {
	const program = generate(2113875956);
	const output = runNode(program);
	for (const invalid of ["utf16:d83", "utf16:d83d-de80", "utf16:🚀", "string:🚀"]) {
		const malformed = output.replace(
			"after.result=utf16:d83dde80",
			`after.result=${invalid}`,
		);
		expect(observations(program, malformed).verdict).toBe("inconclusive");
	}
	const encodedError = output.replace(
		"after.error=undefined:undefined",
		"after.error=utf16:0061",
	);
	expect(observations(program, encodedError).verdict).toBe("inconclusive");
});

const today = "2026-10-12";
const tested = "a".repeat(40);
const success = {
	status: "success",
	output: "after.result=number:1\n",
	runs: 2,
} as const;
const agreed: CaseResult = {
	verdict: "agreement",
	groups: [["node", "production", "interpreted", "development"]],
	outcomes: {
		node: success,
		production: success,
		interpreted: success,
		development: success,
	},
};
function finding(seed: number): Finding {
	const p = generate(seed);
	const signature = digest(String(seed));
	return {
		repro: {
			seed,
			signature,
			digest: digest(p.source),
			recipe: p.choices,
			generator: tested,
		},
		source: p.source,
		result: {
			...agreed,
			verdict: "divergence",
			signature,
			observation: "after.result",
			outcomes: {
				...agreed.outcomes,
				production: { ...success, output: "after.result=number:0\n" },
			},
			groups: [["node", "interpreted", "development"], ["production"]],
		},
	};
}
function report(...seeds: Array<number>): Report {
	return {
		tested,
		node: "Node",
		run: "123",
		link: "https://example.invalid/run",
		complete: true,
		findings: seeds.map(finding),
		replays: [],
	};
}
function issue(seed: number, state: Issue["state"] = "open", date = "2026-10-11"): Issue {
	return {
		number: seed,
		state,
		created_at: date,
		body: issueBody(finding(seed), { ...report(), run: "previous" }),
	};
}

it("deduplicates a finding across shards and after an issue was filed", () => {
	expect(decisions([], report(1, 1), today).map((d) => d.action)).toEqual(["create"]);
	expect(decisions([issue(1)], report(1, 1), today)).toEqual([
		{ action: "duplicate", number: 1 },
	]);
});

it("records a closed signature as a recurrence", () => {
	expect(decisions([issue(2, "closed")], report(2), today)).toEqual([
		{ action: "recurrence", number: 2 },
	]);
});

it("stops filing while more than five fuzz issues are open", () => {
	expect(
		decisions(
			[1, 2, 3, 4, 5].map((n) => issue(n)),
			report(6, 7),
			today,
		).map((d) => d.action),
	).toEqual(["create", "cap"]);
});

it("counts issues already filed tonight toward the three-issue limit on retry", () => {
	expect(
		decisions(
			[issue(1, "closed", today), issue(2, "open", today)],
			report(3, 4),
			today,
		).map((d) => d.action),
	).toEqual(["create", "cap"]);
});

it("reports a production crash where Node completes as a finding", () => {
	const program = generate(42);
	const output = program.labels.map((label) => `${label}=number:1\n`).join("");
	const node = { status: "success", runs: 2, output } as const;
	const crashed = classify(program, {
		node,
		production: {
			status: "execution failure",
			runs: 1,
			output: "Error: process terminated by SIGSEGV: ",
		},
		interpreted: node,
		development: node,
	});
	expect(crashed).toMatchObject({
		verdict: "divergence",
		observation: "production.SIGSEGV",
	});
});

it("files a repeated divergence even when other cases were inconclusive", () => {
	expect(
		decisions([], { ...report(2), complete: false }, today).map((d) => d.action),
	).toEqual(["create"]);
});

it("closes only the recorded case after stable agreement on every configuration", () => {
	const replay = { number: 1, repro: finding(1).repro, result: agreed };
	const close = (entry: typeof replay) =>
		decisions([issue(1)], { ...report(), replays: [entry] }, today);
	expect(close(replay)).toEqual([{ action: "close", number: 1 }]);
	expect(
		close({ ...replay, repro: { ...replay.repro, digest: digest("different source") } }),
	).toEqual([]);
	expect(
		close({
			...replay,
			result: {
				...agreed,
				outcomes: {
					...agreed.outcomes,
					interpreted: { status: "unexecuted", output: "", runs: 0 },
				},
			},
		}),
	).toEqual([]);
	expect(
		close({
			...replay,
			result: {
				...agreed,
				outcomes: { ...agreed.outcomes, development: { ...success, runs: 1 } },
			},
		}),
	).toEqual([]);
});

it("preserves the original map observations while timing both phases on the same map", () => {
	const program = generate(818383601, [8, 2, 0, 0, 0]);
	const measured = spawnSync(
		process.execPath,
		["--input-type=module", "-", "measure", "64", "128"],
		{
			input: program.source,
			encoding: "utf8",
			timeout: 2000,
		},
	);
	expect(measured.status).toBe(0);
	expect(measured.stdout).toBe(runNode(program));
	expect(measured.stdout).toContain("after.mapped=number:9\n");
	expect(measured.stderr).toContain("after.mapped=number:193\n");
});

it("classifies disagreement in the amplified loop as a correctness finding", () => {
	const program = generate(818383601);
	const output = runNode(program);
	const reference = { status: "success", runs: 2, output, hotOutput: output } as const;
	const production = {
		...reference,
		hotOutput: output.replace(/^after.mapped=.*$/m, "after.mapped=number:-1"),
	};
	expect(
		classify(program, {
			node: reference,
			production,
			interpreted: reference,
			development: reference,
		}),
	).toMatchObject({ verdict: "divergence", observation: "hot.after.mapped" });
});

function samplePair(node: number, production: number): Pair {
	return {
		node: { before: 2, after: node },
		production: { before: 2, after: production },
	};
}

function series(...pairs: Array<Pair>): Measurement {
	return { iterations: { before: 1024, after: 4096 }, screen: samplePair(2, 10), pairs };
}

it("screens each phase at an inclusive fivefold slowdown", () => {
	const sample = samplePair(2, 10);
	expect(screens(sample, "before")).toBe(false);
	expect(screens(sample, "after")).toBe(true);
	expect(screens(samplePair(2, 9.99), "after")).toBe(false);
});

it("requires a measurable Node phase on the screen and every confirmation pair", () => {
	const tiny = samplePair(0.99, 5);
	const measurable = samplePair(1, 5);
	expect(screens(tiny, "after")).toBe(false);
	expect(confirmation(series(measurable, measurable, tiny, measurable), "after")).toBe(
		"inconclusive",
	);
	expect(
		confirmation(series(measurable, measurable, measurable, measurable), "after"),
	).toBe("cliff");
});

it("requires every fresh pair on the same side of the threshold", () => {
	const slow = samplePair(2, 10);
	const fast = samplePair(2, 9.9);
	expect(confirmation(series(slow, slow, slow), "after")).toBe("inconclusive");
	expect(confirmation(series(slow, fast, slow, slow), "after")).toBe("inconclusive");
	expect(confirmation(series(fast, fast, fast, fast), "after")).toBe("under");
});

it("rejects noisy confirmations even if every paired ratio is five", () => {
	const slow = samplePair(2, 10);
	expect(confirmation(series(slow, slow, samplePair(4, 20), slow), "after")).toBe(
		"inconclusive",
	);
});

it("groups literal variants of the same operation, phase and transition", () => {
	const original = generate(1510539918);
	const choices = [...original.choices];
	choices[2] = 0;
	choices[3] = 0;
	const variant = generate(1510539918, choices);
	const signature = perfSignature(original, "after");
	expect(original.source).not.toBe(variant.source);
	expect(perfSignature(variant, "after")).toBe(signature);
	const operation = [...choices];
	operation[1] = 0;
	expect(perfSignature(generate(1510539918, operation), "after")).not.toBe(signature);
	const different = [...choices];
	different[4] = 0;
	expect(perfSignature(generate(1510539918, different), "after")).not.toBe(signature);
	expect(perfSignature(original, "before")).not.toBe(signature);
});

function slowdown(
	seed: number,
	m: Measurement = series(...Array<Pair>(4).fill(samplePair(2, 10))),
): Finding {
	const original = finding(seed);
	return {
		...original,
		repro: {
			...original.repro,
			phase: "after",
			iterations: m.iterations,
			signature: perfSignature(generate(seed), "after"),
		},
		result: { ...agreed, measurement: m },
	};
}

it("files only confirmed performance findings with agreeing observations", () => {
	const cliff = slowdown(42);
	const partial = slowdown(42, series(samplePair(2, 10)));
	const actions = (f: Finding) =>
		decisions([], { ...report(), findings: [f] }, today).map((d) => d.action);
	expect(actions(cliff)).toEqual(["create"]);
	expect(actions(partial)).toEqual([]);
	for (const verdict of ["divergence", "inconclusive"] as const) {
		expect(actions({ ...cliff, result: { ...cliff.result, verdict } })).toEqual([]);
	}
});

it("keeps the open-issue cap separate for each label", () => {
	const cliff = slowdown(42);
	const open = [1, 2, 3, 4, 5, 6].map((n) => issue(n));
	const candidates = { ...report(), findings: [finding(7), cliff] };
	const actions = (issues: Array<Issue>) =>
		decisions(issues, candidates, today).map((d) => d.action);
	expect(actions(open)).toEqual(["cap", "create"]);
	expect(actions(open.map((i) => ({ ...i, category: "fuzz-perf", body: null })))).toEqual(
		["create", "cap"],
	);
});

it("counts both labels toward the nightly filing limit", () => {
	const cliffs = [42, 0, 2113875956].map((seed) => slowdown(seed));
	const candidates = { ...report(), findings: [finding(7), ...cliffs] };
	expect(
		decisions([issue(8, "closed", today)], candidates, today).map((d) => d.action),
	).toEqual(["create", "create", "cap", "cap"]);
});

it("closes a performance issue only when its recorded phase and iteration counts recover", () => {
	const cliff = slowdown(42);
	const existing: Issue = {
		...issue(1),
		category: "fuzz-perf",
		body: issueBody(cliff, report()),
	};
	const replay = (m: Measurement) =>
		decisions(
			[existing],
			{
				...report(),
				replays: [
					{
						number: existing.number,
						repro: cliff.repro,
						result: { ...agreed, measurement: m },
					},
				],
			},
			today,
		).map((d) => d.action);
	const under = series(...Array<Pair>(4).fill(samplePair(2, 9)));
	expect(replay(under)).toEqual(["close"]);
	expect(replay({ ...under, pairs: [] })).toEqual([]);
	expect(replay({ ...under, iterations: { before: 64, after: 64 } })).toEqual([]);
	expect(replay(cliff.result.measurement!)).toEqual([]);
});

it("keeps a closed performance signature closed on rediscovery", () => {
	const cliff = slowdown(42);
	const existing: Issue = {
		...issue(1, "closed"),
		category: "fuzz-perf",
		body: issueBody(cliff, report()),
	};
	expect(decisions([existing], { ...report(), findings: [cliff] }, today)).toEqual([
		{ action: "recurrence", number: 1 },
	]);
});
