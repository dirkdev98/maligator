import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { batchSucceeded } from "./fuzz/batch.ts";
import type { BatchReport } from "./fuzz/batch.ts";
import { generate, maxPhaseIterations } from "./fuzz/generator.ts";
import { listIssues, reconcile } from "./fuzz/issues.ts";
import { confirmation, phaseLabel, phases } from "./fuzz/perf.ts";
import { programText, writeProgram } from "./fuzz/program.ts";
import { regenerate, revision } from "./fuzz/replay.ts";
import { compare, digest } from "./fuzz/runner.ts";

function integer(
	name: string,
	raw: string | undefined,
	min: number,
	max: number,
): number {
	if (
		!raw ||
		!/^\d+$/.test(raw) ||
		!Number.isSafeInteger(Number(raw)) ||
		Number(raw) < min ||
		Number(raw) > max
	)
		throw new Error(`${name} must be an integer from ${min} through ${max}`);
	return Number(raw);
}
async function main() {
	const { values, positionals } = parseArgs({
		allowPositionals: true,
		options: {
			help: { type: "boolean", short: "h" },
			seed: { type: "string" },
			recipe: { type: "string" },
			generator: { type: "string" },
			digest: { type: "string" },
			perf: { type: "boolean" },
			iterations: { type: "string" },
			cases: { type: "string" },
			base: { type: "string" },
			shard: { type: "string", default: "0" },
			shards: { type: "string", default: "1" },
			issues: { type: "string" },
			minutes: { type: "string" },
			directory: { type: "string" },
			steps: { type: "string" },
			"wire-runner": { type: "string" },
			"dry-run": { type: "boolean" },
			"without-replays": { type: "boolean" },
			apply: { type: "boolean" },
		},
	});
	const [command = "print"] = positionals;
	if (positionals.length > 1) throw new Error("Expected one fuzz command");
	if (values.help) {
		console.log(`Usage: npm run fuzz -- <command> [options]

  print --seed N [--directory PATH]
  replay --seed N [--perf] [--iterations BEFORE,AFTER]
  list
  batch [--cases N] [--minutes N] [--directory PATH]
  edits [--seed N] [--cases N] [--minutes N] [--directory PATH] [--wire-runner PATH]
  edits --seed N --steps STEP[,STEP...]
  reconcile [--directory PATH] [--dry-run | --apply]

For print and replay, --recipe accepts comma-separated choices, --generator selects
a full commit SHA from main's first-parent history, and --digest checks the source.`);
		return;
	}
	if (command === "print" || command === "replay") {
		const seed = integer("seed", values.seed, 0, 0xffffffff);
		const recipe = values.recipe
			?.split(",")
			.map((n) => integer("recipe choice", n, 0, 255));
		const program = values.generator
			? await regenerate(seed, recipe, values.generator, values.digest)
			: generate(seed, recipe);
		if (values.digest && digest(programText(program)) !== values.digest)
			throw new Error("Source digest mismatch");
		if (command === "print") {
			if (values.directory) {
				mkdirSync(values.directory);
				writeProgram(program, values.directory);
			} else process.stdout.write(programText(program));
		} else {
			const counts = values.iterations
				?.split(",")
				.map((n) => integer("phase iterations", n, 1, maxPhaseIterations));
			if (counts && counts.length !== 2)
				throw new Error("--iterations requires before,after");
			if ((values.perf || counts) && !program.transitionKind)
				throw new Error("Historical generator has no phase timing");
			const result = await compare(program, !values.perf, Infinity, {
				confirm: values.perf ? "always" : "never",
				iterations: counts ? { before: counts[0]!, after: counts[1]! } : undefined,
			});
			const phaseResults =
				result.verdict === "agreement" && result.measurement
					? Object.fromEntries(
							phases.map((p) => [p, confirmation(result.measurement, p)]),
						)
					: undefined;
			console.log(JSON.stringify({ ...result, phaseResults }, null, 2));
			if (result.verdict === "inconclusive") process.exitCode = 1;
		}
		return;
	}
	if (command === "list") {
		console.log(JSON.stringify(listIssues()));
		return;
	}
	const directory = resolve(values.directory ?? ".cache/fuzz");
	if (command === "edits") {
		const { runEditBatch } = await import("./fuzz/edit-batch.ts");
		const seed = integer("seed", values.seed ?? "0", 0, 0xffffffff);
		const minutes = values.minutes && integer("minutes", values.minutes, 1, 150);
		const cases = values.cases
			? integer("cases", values.cases, 1, 100_000)
			: minutes
				? undefined
				: values.seed === undefined
					? 300
					: 1;
		if (values.steps !== undefined && (values.seed === undefined || cases !== 1))
			throw new Error("--steps requires exactly one seed");
		const steps =
			values.steps === "0"
				? []
				: values.steps
						?.split(",")
						.map((step) => integer("step", step, 1, Number.MAX_SAFE_INTEGER));
		if (steps?.some((step, index) => index > 0 && step <= steps[index - 1]!))
			throw new Error("--steps requires increasing step numbers");
		const report = runEditBatch({
			directory,
			seed,
			cases,
			minutes: minutes || undefined,
			steps,
			runner: values["wire-runner"] && resolve(values["wire-runner"]),
		});
		if (report.findings > 0 || report.sequences === 0) process.exitCode = 1;
		return;
	}
	const shards = integer("shards", values.shards, 1, 16);
	if (command === "batch") {
		const { batch } = await import("./fuzz/batch.ts");
		const result = await batch({
			directory,
			base: values.base || process.env.GITHUB_RUN_ID || "local",
			count: integer("cases", values.cases ?? "800", 1, 3000),
			shard: integer("shard", values.shard, 0, shards - 1),
			shards,
			issues: values.issues,
			minutes: integer("minutes", values.minutes ?? "45", 1, 50),
		});
		if (!batchSucceeded(result)) process.exitCode = 1;
		return;
	}
	if (command !== "reconcile")
		throw new Error("Use --seed, replay, batch, edits, list or reconcile");
	if (values.apply && values["dry-run"]) throw new Error("Choose --apply or --dry-run");
	const batches = Array.from({ length: shards }, (_, i) => `batch-${i}`);
	// Without replays nothing can close, so a discover-only run is still complete.
	const names = values["without-replays"] ? batches : ["replays", ...batches];
	const tested = process.env.GITHUB_SHA ?? revision();
	const run = process.env.GITHUB_RUN_ID ?? "local";
	const missing = names.filter((name) => !existsSync(join(directory, `${name}.json`)));
	const reports = names
		.filter((name) => !missing.includes(name))
		.map((name) => {
			const report = JSON.parse(
				readFileSync(join(directory, `${name}.json`), "utf8"),
			) as BatchReport;
			if (report.part !== name || report.tested !== tested || report.run !== run)
				throw new Error(`Unexpected report identity: ${name}`);
			report.skipped ??= [];
			return report;
		});
	if (reports.length === 0) throw new Error("No fuzz reports to reconcile");
	const merged = {
		...reports[0]!,
		complete:
			missing.length === 0 &&
			reports.every((r) => r.complete && r.selected === r.exercised),
		findings: reports.flatMap((r) => r.findings),
		replays: reports.flatMap((r) => r.replays),
	};
	const dryRun = !values.apply;
	const actions = await reconcile(merged, dryRun);
	const families = new Set(reports.flatMap((r) => Object.keys(r.familyCounts)));
	const lines = [
		`### Fuzz reconciliation (${dryRun ? "dry run" : "apply"})`,
		"",
		...reports.map(
			(r) => `- ${r.part}: ${r.exercised}/${r.selected}, complete=${r.complete}`,
		),
		...missing.map((name) => `- ${name}: no report`),
		...reports.flatMap((r) =>
			r.skipped.length
				? [`- ${r.part} skipped at the batch deadline: ${r.skipped.join(", ")}`]
				: [],
		),
		...actions.map((action) => `- ${action}`),
		"",
		`| Exercised family | ${reports.map((r) => r.part).join(" | ")} |`,
		`| --- | ${reports.map(() => "---:").join(" | ")} |`,
		...Array.from(
			families,
			(family) =>
				`| ${family} | ${reports.map((r) => r.familyCounts[family] ?? 0).join(" | ")} |`,
		),
		"",
		"Highest measurable production/Node screen ratios",
		"",
		"| Seed | Workload | Phase | Screen | Confirmation |",
		"| ---: | --- | --- | ---: | --- |",
		...reports
			.flatMap((r) => r.worst)
			.sort((a, b) => b.screenRatio - a.screenRatio)
			.slice(0, 10)
			.map(
				(row) =>
					`| ${row.seed} | ${row.workload.replaceAll("|", "\\|")} | ${phaseLabel(row.phase, row.transitionKind)} | ${row.screenRatio.toFixed(2)}x | ${row.confirmation} |`,
			),
	];
	console.log(lines.join("\n"));
	if (process.env.GITHUB_STEP_SUMMARY)
		appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${lines.join("\n")}\n`);
	if (missing.length || !reports.every(batchSucceeded)) process.exitCode = 1;
}
await main();
