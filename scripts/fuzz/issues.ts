import { execFileSync } from "node:child_process";
import { regenerate } from "./replay.ts";
import type { Repro } from "./replay.ts";
import { classify, config, engines } from "./runner.ts";
import type { CaseResult } from "./runner.ts";

export interface Issue {
	number: number;
	state: "open" | "closed";
	created_at: string;
	body: string | null;
}
export interface Finding {
	repro: Repro;
	source: string;
	result: CaseResult;
}
export interface Replay {
	number: number;
	repro: Repro;
	result: CaseResult;
}
export interface Report {
	tested: string;
	run: string;
	link: string;
	node: string;
	complete: boolean;
	findings: Array<Finding>;
	replays: Array<Replay>;
}
export function marker(issue: Issue): Repro | undefined {
	const match = /^<!-- maligator-fuzz-v1 (\{[^\n]{1,2048}\}) -->$/m.exec(
		issue.body ?? "",
	);
	if (!match) return;
	try {
		const value = JSON.parse(match[1]!) as Repro;
		if (
			typeof value.signature === "string" &&
			/^[a-f0-9]{64}$/.test(value.signature) &&
			typeof value.generator === "string" &&
			/^[a-f0-9]{40}$/.test(value.generator) &&
			typeof value.digest === "string" &&
			/^[a-f0-9]{64}$/.test(value.digest) &&
			Number.isInteger(value.seed) &&
			value.seed >= 0 &&
			value.seed <= 0xffffffff &&
			Array.isArray(value.recipe) &&
			value.recipe.length <= 32 &&
			value.recipe.every((n) => Number.isInteger(n) && n >= 0 && n <= 255)
		) {
			return {
				signature: value.signature,
				seed: value.seed,
				generator: value.generator,
				digest: value.digest,
				recipe: value.recipe,
			};
		}
	} catch {
		return;
	}
}

type Decision =
	| { action: "close" | "duplicate" | "recurrence"; number: number }
	| { action: "create" | "cap"; finding: Finding };
export function decisions(
	issues: Array<Issue>,
	report: Report,
	date: string,
): Array<Decision> {
	// Completeness gates nothing here: each finding is a repeated divergence, and each close
	// needs its own replay to agree on every configuration.
	const actions: Array<Decision> = [];
	let open = issues.filter((i) => i.state === "open").length;
	let opened = issues.filter(
		(i) =>
			marker(i) &&
			(i.created_at.startsWith(date) ||
				i.body?.includes(`<!-- fuzz-run ${report.run} -->`)),
	).length;
	const seen = new Set<string>();
	for (const issue of issues) {
		const repro = marker(issue);
		if (
			!repro ||
			issue.state !== "open" ||
			report.findings.some((f) => f.repro.signature === repro.signature)
		)
			continue;
		const replay = report.replays.find(
			(r) =>
				r.number === issue.number &&
				r.repro.digest === repro.digest &&
				r.repro.signature === repro.signature &&
				r.repro.generator === repro.generator &&
				r.repro.seed === repro.seed &&
				r.repro.recipe.length === repro.recipe.length &&
				r.repro.recipe.every((choice, index) => choice === repro.recipe[index]),
		);
		if (
			replay?.result.verdict === "agreement" &&
			engines.every(
				(e) =>
					replay.result.outcomes[e].status === "success" &&
					replay.result.outcomes[e].runs === 2,
			)
		) {
			actions.push({ action: "close", number: issue.number });
			open--;
		}
	}
	for (const finding of report.findings) {
		const signature = finding.repro.signature;
		if (
			!signature ||
			finding.result.verdict !== "divergence" ||
			finding.result.signature !== signature ||
			seen.has(signature)
		)
			continue;
		seen.add(signature);
		const prior = issues.find((i) => marker(i)?.signature === signature);
		if (prior)
			actions.push({
				action: prior.state === "open" ? "duplicate" : "recurrence",
				number: prior.number,
			});
		else if (open > 5 || opened >= 3) actions.push({ action: "cap", finding });
		else {
			actions.push({ action: "create", finding });
			open++;
			opened++;
		}
	}
	return actions;
}

function gh(args: Array<string>, input?: string): string {
	return execFileSync("gh", args, {
		encoding: "utf8",
		input,
		maxBuffer: 64 * 1024 * 1024,
		timeout: 60_000,
	});
}
const api = "repos/{owner}/{repo}";
export function listIssues(): Array<Issue> {
	const pages = JSON.parse(
		gh([
			"api",
			"--paginate",
			"--slurp",
			`${api}/issues?state=all&labels=fuzz&per_page=100`,
		]),
	) as Array<Array<Issue & { pull_request?: unknown }>>;
	return pages.flat().filter((issue) => !issue.pull_request);
}

export function issueBody(finding: Finding, report: Report): string {
	const { repro, result } = finding;
	const command = `npm run fuzz -- replay --seed ${repro.seed} --recipe ${repro.recipe.join(",")} --generator ${repro.generator} --digest ${repro.digest}`;
	return [
		`<!-- maligator-fuzz-v1 ${JSON.stringify(repro)} -->`,
		`<!-- fuzz-run ${report.run} -->`,
		`First differing observation: \`${result.observation}\`. Agreement groups: ${result.groups.map((g) => g.join(" + ")).join(" / ")}.`,
		`Tested at \`${report.tested}\` with ${report.node}. [Run](${report.link}).`,
		`Build config: \`${JSON.stringify(config)}\`\n\nSeed: ${repro.seed}\n\nGenerator: \`${repro.generator}\`\n\nSource SHA-256: \`${repro.digest}\``,
		`\`\`\`sh\n${command}\n\`\`\``,
		`\`\`\`js\n${finding.source}\`\`\``,
		...engines.map((engine) => {
			const o = result.outcomes[engine];
			return `### ${engine}\n\n${o.status} (${o.runs} executions)\n\n${o.toolchain?.join("\n") ?? ""}\n\n\`\`\`text\n${o.output}\`\`\``;
		}),
	].join("\n\n");
}

export async function reconcile(report: Report, dryRun: boolean): Promise<Array<string>> {
	for (const { repro, source, result } of report.findings) {
		const program = await regenerate(
			repro.seed,
			repro.recipe,
			report.tested,
			repro.digest,
		);
		if (
			repro.generator !== report.tested ||
			program.source !== source ||
			classify(program, result.outcomes).signature !== repro.signature
		)
			throw new Error("Finding does not match the recorded generator or observations");
	}
	const actions = decisions(listIssues(), report, new Date().toISOString().slice(0, 10));
	let labelReady = false;
	return actions.map((decision) => {
		if ("number" in decision) {
			if (!dryRun && decision.action === "close")
				gh([
					"api",
					"-X",
					"PATCH",
					`${api}/issues/${decision.number}`,
					"-f",
					"state=closed",
					"-f",
					"state_reason=completed",
				]);
			return `${decision.action} #${decision.number}`;
		}
		const { finding } = decision;
		if (!dryRun && decision.action === "create") {
			if (!labelReady) {
				if (
					gh(["api", "--paginate", `${api}/labels?per_page=100`, "--jq", ".[].name"])
						.split("\n")
						.every((n) => n !== "fuzz")
				)
					gh(["api", `${api}/labels`, "-f", "name=fuzz", "-f", "color=1d76db"]);
				labelReady = true;
			}
			gh(
				["api", "-X", "POST", `${api}/issues`, "--input", "-"],
				JSON.stringify({
					title: `Fuzz disagreement at ${finding.result.observation} (${finding.repro.signature.slice(0, 12)})`,
					body: issueBody(finding, report),
					labels: ["fuzz"],
				}),
			);
		}
		return `${decision.action} ${finding.repro.signature}`;
	});
}
