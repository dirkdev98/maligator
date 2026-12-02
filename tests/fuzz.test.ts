import { execFileSync } from "node:child_process";
import { expect, it } from "vitest";
import { familyNames, generate } from "../scripts/fuzz/generator.ts";
import type { Program } from "../scripts/fuzz/generator.ts";
import { decisions, issueBody } from "../scripts/fuzz/issues.ts";
import type { Finding, Issue, Report } from "../scripts/fuzz/issues.ts";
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
