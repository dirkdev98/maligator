import { execFileSync } from "node:child_process";
import { sides } from "./generator.ts";
import type { Program } from "./generator.ts";
import {
	confirmation,
	perfSignature,
	phaseLabel,
	phases,
	screens,
	validIterations,
} from "./perf.ts";
import { programText, signatureShape, sources } from "./program.ts";
import { regenerate } from "./replay.ts";
import type { Repro } from "./replay.ts";
import { closureComment, recordFailure } from "./resolution.ts";
import { classify, engines } from "./runner.ts";
import type { CaseResult } from "./runner.ts";

export interface Issue {
	number: number;
	category?: "fuzz" | "fuzz-perf";
	state: "open" | "closed";
	body: string | null;
}
export interface Finding extends Pick<
	Program,
	"source" | "files" | "caseParts" | "transitionKind" | "transition" | "shape"
> {
	repro: Repro;
	workload?: string;
	result: CaseResult;
}
export interface Replay {
	transitionKind?: string;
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
			(issue.category === undefined ||
				issue.category === (value.phase ? "fuzz-perf" : "fuzz")) &&
			(value.iterations === undefined || validIterations(value.iterations)) &&
			(value.phase === undefined ||
				(phases.includes(value.phase) && validIterations(value.iterations))) &&
			Number.isInteger(value.seed) &&
			value.seed >= 0 &&
			value.seed <= 0xffffffff &&
			Array.isArray(value.recipe) &&
			value.recipe.length <= 128 &&
			value.recipe.every((n) => Number.isInteger(n) && n >= 0 && n <= 255)
		) {
			return {
				signature: value.signature,
				phase: value.phase,
				iterations: value.iterations
					? { before: value.iterations.before, after: value.iterations.after }
					: undefined,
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
function confirmedFinding({ repro, result }: Finding): boolean {
	if (!repro.phase)
		return result.verdict === "divergence" && result.signature === repro.signature;
	const m = result.measurement;
	return (
		result.verdict === "agreement" &&
		!!m &&
		phases.every((p) => repro.iterations?.[p] === m.iterations[p]) &&
		screens(m.screen, repro.phase) &&
		confirmation(m, repro.phase) === "cliff"
	);
}

function fixedReplay({ repro, result }: Replay): boolean {
	if (result.verdict !== "agreement") return false;
	if (repro.phase && result.config.engine.eval)
		return (
			phases.every((p) => repro.iterations?.[p] === result.iterations?.[p]) &&
			result.outcomes.node.hotOutput !== undefined &&
			result.outcomes.node.hotOutput === result.outcomes.production.hotOutput
		);
	if (repro.phase)
		return (
			phases.every((p) => repro.iterations?.[p] === result.measurement?.iterations[p]) &&
			confirmation(result.measurement, repro.phase) === "under"
		);
	return engines.every(
		(e) => result.outcomes[e].status === "success" && result.outcomes[e].runs === 2,
	);
}

function matchingReplay(issue: Issue, repro: Repro, report: Report): Replay | undefined {
	return report.replays.find(
		(r) =>
			r.number === issue.number &&
			r.repro.digest === repro.digest &&
			r.repro.phase === repro.phase &&
			phases.every((p) => r.repro.iterations?.[p] === repro.iterations?.[p]) &&
			r.repro.signature === repro.signature &&
			r.repro.generator === repro.generator &&
			r.repro.seed === repro.seed &&
			r.repro.recipe.length === repro.recipe.length &&
			r.repro.recipe.every((choice, index) => choice === repro.recipe[index]),
	);
}

export function decisions(issues: Array<Issue>, report: Report): Array<Decision> {
	const actions: Array<Decision> = [];
	const findings = report.findings.filter(
		(f) => !f.repro.phase || !f.result.config.engine.eval,
	);
	let openSlowdowns = issues.filter(
		(i) =>
			i.state === "open" &&
			(i.category === "fuzz-perf" || (i.category === undefined && marker(i)?.phase)),
	).length;
	const seen = new Set<string>();
	for (const issue of issues) {
		const repro = marker(issue);
		if (
			!repro ||
			issue.state !== "open" ||
			findings.some((f) => f.repro.signature === repro.signature)
		)
			continue;
		const replay = matchingReplay(issue, repro, report);
		if (replay && fixedReplay(replay)) {
			actions.push({ action: "close", number: issue.number });
			if (repro.phase) openSlowdowns--;
		}
	}
	const byPriority = [
		...findings.filter((f) => !f.repro.phase),
		...findings.filter((f) => f.repro.phase),
	];
	for (const finding of byPriority) {
		const { signature, phase } = finding.repro;
		if (!signature || seen.has(signature) || !confirmedFinding(finding)) continue;
		seen.add(signature);
		const prior = issues.find((i) => marker(i)?.signature === signature);
		if (prior)
			actions.push({
				action: prior.state === "open" ? "duplicate" : "recurrence",
				number: prior.number,
			});
		else if (phase && openSlowdowns >= 8) actions.push({ action: "cap", finding });
		else {
			actions.push({ action: "create", finding });
			if (phase) openSlowdowns++;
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
	const issues = new Map<number, Issue>();
	for (const category of ["fuzz", "fuzz-perf"] as const) {
		const pages = JSON.parse(
			gh([
				"api",
				"--paginate",
				"--slurp",
				`${api}/issues?state=all&labels=${category}&per_page=100`,
			]),
		) as Array<Array<Issue & { pull_request?: unknown }>>;
		for (const issue of pages.flat())
			if (!issue.pull_request) issues.set(issue.number, { ...issue, category });
	}
	return [...issues.values()];
}

export function issueTitle(finding: Finding): string {
	const { repro, workload, transitionKind, result } = finding;
	const [shape] = signatureShape(finding);
	const where = shape ? `, ${shape}` : "";
	return repro.phase
		? `Fuzz slowdown in ${workload} ${phaseLabel(repro.phase, transitionKind)}${where}`
		: `Fuzz disagreement at ${result.observation}${where} (${repro.signature.slice(0, 12)})`;
}

// The headings follow the label prefix of each part of a multi-operation case.
const caseHeadings = sides.map((side) => side[0]!.toUpperCase() + side.slice(1));

function sourceBlock([name, code]: [string, string]): string {
	return `\`${name}\`\n\n\`\`\`${name.endsWith(".json") ? "json" : "js"}\n${code.trimEnd()}\n\`\`\``;
}

export function issueBody(finding: Finding, report: Report): string {
	const { repro, result } = finding;
	let command = `npm run fuzz -- replay --seed ${repro.seed} --recipe ${repro.recipe.join(",")} --generator ${repro.generator} --digest ${repro.digest}`;
	if (repro.iterations)
		command += ` --iterations ${repro.iterations.before},${repro.iterations.after}`;
	if (repro.phase) command += " --perf";
	const m = result.measurement;
	let details = `First differing observation: \`${result.observation}\`. Agreement groups: ${result.groups.map((g) => g.join(" + ")).join(" / ")}.`;
	if (repro.phase && m) {
		const rows = [
			issueTitle(finding),
			"",
			"The warm phase repeats the operation on the initial state, and the second phase repeats it after the transition.",
			"",
			"| Phase | Iterations | Node screen (ms) | Production screen (ms) | Node confirmation range (ms) | Production confirmation range (ms) | Paired ratios |",
			"| --- | ---: | ---: | ---: | --- | --- | --- |",
		];
		for (const phase of phases) {
			const range = (engine: "node" | "production") => {
				const samples = m.pairs.map((pair) => pair[engine][phase]);
				return `${Math.min(...samples).toFixed(3)} to ${Math.max(...samples).toFixed(3)}`;
			};
			const ratios = m.pairs.map(
				(pair) => `${(pair.production[phase] / pair.node[phase]).toFixed(2)}x`,
			);
			const cells = [
				phaseLabel(phase, finding.transitionKind),
				m.iterations[phase],
				m.screen.node[phase].toFixed(3),
				m.screen.production[phase].toFixed(3),
				range("node"),
				range("production"),
				ratios.join(", "),
			];
			rows.push(`| ${cells.join(" | ")} |`);
		}
		details = rows.join("\n");
	}
	return [
		`<!-- maligator-fuzz-v1 ${JSON.stringify(repro)} -->`,
		`<!-- fuzz-run ${report.run} -->`,
		"## Code under test",
		...(finding.caseParts?.flatMap((part, i, parts) => [
			...(parts.length > 1 ? [`### ${caseHeadings[i]!} case (${part.family})`] : []),
			"**Setup**",
			`\`\`\`js\n${part.setup}\n\`\`\``,
			"**Measured operation**",
			`\`\`\`js\n${part.operation}\n\`\`\``,
		]) ?? [
			`The recorded generator includes ${finding.workload ?? "the case"} in the full program below.`,
		]),
		...(finding.transition
			? [
					(finding.caseParts?.length ?? 0) > 1
						? "**Transition in the left case**"
						: "**Transition**",
					`\`\`\`js\n${finding.transition}\n\`\`\``,
				]
			: []),
		...(finding.shape
			? [
					"**Shape**",
					signatureShape(finding).length
						? `${finding.shape}. The full program below shows the code this shape wraps around the operation.`
						: "plain: the measured loop calls `read()`, which returns the operation.",
				]
			: []),
		...(finding.files
			? ["### Case modules", ...Object.entries(finding.files).map(sourceBlock)]
			: []),
		"## Result",
		details,
		`Tested at \`${report.tested}\` with ${report.node}. [Run](${report.link}).`,
		`Build config: \`${JSON.stringify(result.config)}\`\n\nSeed: ${repro.seed}\n\nGenerator: \`${repro.generator}\`\n\nSource SHA-256: \`${repro.digest}\``,
		`\`\`\`sh\n${command}\n\`\`\``,
		"<details>\n<summary>Full runnable program</summary>",
		"The harness records values with `observe()`, runs the calibration and measurement loops in `sample()`, and selects the run mode from `process.argv`.",
		...Object.entries(sources(finding)).map(sourceBlock),
		"</details>",
		...engines
			.filter((engine) => result.outcomes[engine].status !== "unexecuted")
			.map((engine) => {
				const o = result.outcomes[engine];
				return `### ${engine}\n\n${o.status} (${o.runs} comparison executions)\n\n${o.toolchain?.join("\n") ?? ""}\n\n\`\`\`text\n${o.output}${o.hotOutput ? `\nMeasured loop observations:\n${o.hotOutput}` : ""}\`\`\``;
			}),
	].join("\n\n");
}

export async function reconcile(report: Report, dryRun: boolean): Promise<Array<string>> {
	for (const finding of report.findings) {
		const { repro, result } = finding;
		if (
			repro.generator !== report.tested &&
			!report.replays.some(
				(r) =>
					r.repro.phase &&
					!repro.phase &&
					r.repro.generator === repro.generator &&
					r.repro.digest === repro.digest &&
					r.repro.seed === repro.seed &&
					r.result.signature === repro.signature,
			)
		)
			throw new Error("Historical finding requires its original issue replay");
		const program = await regenerate(
			repro.seed,
			repro.recipe,
			repro.generator,
			repro.digest,
		);
		if (
			programText(program) !== programText(finding) ||
			(repro.phase
				? perfSignature(program, repro.phase) !== repro.signature ||
					classify(program, result.outcomes).verdict !== "agreement"
				: classify(program, result.outcomes).signature !== repro.signature)
		)
			throw new Error("Finding does not match the recorded generator or observations");
	}
	const issues = listIssues();
	const actions = decisions(issues, report);
	let repository: string | undefined;
	const ready = new Set<string>();
	return actions.map((decision) => {
		if ("number" in decision) {
			const issue = issues.find((entry) => entry.number === decision.number)!;
			const endpoint = `${api}/issues/${issue.number}`;
			if (decision.action === "close") {
				const replay = matchingReplay(issue, marker(issue)!, report)!;
				repository ??= gh(["api", api, "--jq", ".html_url"]).trim();
				const body = closureComment(issue, replay, report, repository);
				if (!dryRun) {
					const prior = JSON.parse(
						gh(["api", "--paginate", "--slurp", `${endpoint}/comments?per_page=100`]),
					) as Array<Array<{ body: string }>>;
					if (!prior.some((page) => page.some((comment) => comment.body === body)))
						gh(["api", `${endpoint}/comments`, "--input", "-"], JSON.stringify({ body }));
					gh([
						"api",
						"-X",
						"PATCH",
						endpoint,
						"-f",
						"state=closed",
						"-f",
						"state_reason=completed",
					]);
				}
				return `close #${issue.number}\n\n${body}`;
			}
			if (!dryRun) {
				const body = recordFailure(issue, report.tested);
				if (body !== issue.body)
					gh(["api", "-X", "PATCH", endpoint, "--input", "-"], JSON.stringify({ body }));
			}
			return `${decision.action} #${decision.number}`;
		}
		const { finding } = decision;
		const label = finding.repro.phase ? "fuzz-perf" : "fuzz";
		if (!dryRun && decision.action === "create") {
			if (!ready.has(label)) {
				if (
					gh(["api", "--paginate", `${api}/labels?per_page=100`, "--jq", ".[].name"])
						.split("\n")
						.every((n) => n !== label)
				)
					gh(["api", `${api}/labels`, "-f", `name=${label}`, "-f", "color=1d76db"]);
				ready.add(label);
			}
			gh(
				["api", "-X", "POST", `${api}/issues`, "--input", "-"],
				JSON.stringify({
					title: issueTitle(finding),
					body: issueBody(finding, report),
					labels: [label],
				}),
			);
		}
		return `${decision.action} ${label} ${finding.repro.signature}`;
	});
}
