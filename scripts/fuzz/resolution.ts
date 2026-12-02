import { execFileSync } from "node:child_process";
import type { Issue, Replay, Report } from "./issues.ts";
import { phaseLabel, phases } from "./perf.ts";
import { engines, root } from "./runner.ts";

const lastFailureMarker = /^<!-- fuzz-last-failure ([0-9a-f]{40}) -->$/m;
const sha = /^[0-9a-f]{40}$/;
const git = (args: Array<string>) =>
	execFileSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });

function lastFailure(issue: Issue): string | undefined {
	const body = issue.body ?? "";
	return (
		lastFailureMarker.exec(body)?.[1] ??
		/^Tested at `([a-f0-9]{40})` with /m.exec(body)?.[1]
	);
}

function onFirstParent(from: string, to: string): boolean {
	return (
		sha.test(from) &&
		sha.test(to) &&
		git(["rev-list", "--first-parent", to]).split("\n").includes(from)
	);
}

export function recordFailure(issue: Issue, tested: string): string | null {
	const from = lastFailure(issue);
	if (from === tested || !sha.test(tested) || (from && !onFirstParent(from, tested)))
		return issue.body;
	const body = issue.body ?? "";
	const marker = `<!-- fuzz-last-failure ${tested} -->`;
	return lastFailureMarker.test(body)
		? body.replace(lastFailureMarker, marker)
		: `${marker}\n\n${body}`;
}

function fixedIn(issue: Issue, tested: string, repository: string): string {
	const from = lastFailure(issue);
	if (!from || !sha.test(tested) || (from !== tested && !onFirstParent(from, tested)))
		return "The last failing revision could not be located on the replay's first-parent history.";
	if (from === tested)
		return `The failure and replay were both recorded at [${tested.slice(0, 9)}](${repository}/commit/${tested}).`;
	const range = `${from}..${tested}`;
	const log = ["log", "--first-parent", "--format=%H %s"];
	const references = git([
		...log,
		"--extended-regexp",
		`--grep=(^|[^[:alnum:]_])#${issue.number}([^0-9]|$)`,
		range,
	]).trimEnd();
	const candidates =
		references ||
		git([...log, "-10", range, "--", "runtime/", "src/", "scripts/fuzz/"]).trimEnd();
	const lines = references
		? []
		: [
				`[Compare ${from.slice(0, 9)} to ${tested.slice(0, 9)}](${repository}/compare/${from}...${tested})`,
			];
	if (lines.length && candidates) lines.push("");
	for (const entry of candidates.split("\n").filter(Boolean)) {
		const commit = entry.slice(0, 40);
		lines.push(
			`- [${commit.slice(0, 9)}](${repository}/commit/${commit}) ${entry.slice(41)}`,
		);
	}
	return lines.join("\n");
}

function replayEvidence(issue: Issue, replay: Replay): string {
	const { result, repro, transitionKind } = replay;
	if (repro.phase && !result.config.engine.eval && result.measurement) {
		const m = result.measurement;
		const rows = [
			"| Phase | Iterations | Replay Node median (ms) | Replay production median (ms) | Replay paired ratios |",
			"| --- | ---: | ---: | ---: | --- |",
		];
		for (const phase of phases) {
			const median = (engine: "node" | "production") => {
				const values = m.pairs.map((pair) => pair[engine][phase]).sort((a, b) => a - b);
				return ((values[1]! + values[2]!) / 2).toFixed(3);
			};
			const ratios = m.pairs.map(
				(pair) => `${(pair.production[phase] / pair.node[phase]).toFixed(2)}x`,
			);
			rows.push(
				`| ${phaseLabel(phase, transitionKind)} | ${m.iterations[phase]} | ${median("node")} | ${median("production")} | ${ratios.join(", ")} |`,
			);
		}
		const filed =
			/^\| Phase \| Iterations \|[^\n]*\n\|[-: |]+\|\n\|[^\n]+\|\n\|[^\n]+\|$/m.exec(
				issue.body ?? "",
			)?.[0];
		return (
			rows.join("\n") +
			(filed ? `\n\nAs filed\n\n${filed}` : "\n\nThe filed issue has no timing table.")
		);
	}
	const runs = engines
		.filter((engine) => result.outcomes[engine].status === "success")
		.map(
			(engine) =>
				`${engine === "node" ? "Node" : engine} (${result.outcomes[engine].runs} ${result.outcomes[engine].runs === 1 ? "run" : "runs"})`,
		);
	const evidence = [
		`Replay observations agreed across ${runs.join(", ")} at the recorded configuration \`${JSON.stringify(result.config)}\`.`,
	];
	if (repro.iterations)
		evidence.push(
			`${phaseLabel("before", transitionKind)}: ${repro.iterations.before} iterations, ${phaseLabel("after", transitionKind)}: ${repro.iterations.after} iterations.`,
		);
	if (repro.phase)
		evidence.push(
			"This eval-enabled replay checked the original and amplified observations.",
		);
	return evidence.join("\n\n");
}

export function closureComment(
	issue: Issue,
	replay: Replay,
	report: Report,
	repository: string,
): string {
	return [
		replayEvidence(issue, replay),
		"**Fixed in**",
		fixedIn(issue, report.tested, repository),
		report.link
			? `[Replay run](${report.link}).`
			: `Local replay at [${report.tested.slice(0, 9)}](${repository}/commit/${report.tested}).`,
	].join("\n\n");
}
