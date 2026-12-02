import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import type { BatchReport } from "./fuzz/batch.ts";
import { generate } from "./fuzz/generator.ts";
import { listIssues, reconcile } from "./fuzz/issues.ts";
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
			seed: { type: "string" },
			recipe: { type: "string" },
			generator: { type: "string" },
			digest: { type: "string" },
			cases: { type: "string", default: "600" },
			base: { type: "string" },
			shard: { type: "string", default: "0" },
			shards: { type: "string", default: "1" },
			issues: { type: "string" },
			minutes: { type: "string", default: "45" },
			directory: { type: "string" },
			"dry-run": { type: "boolean" },
			apply: { type: "boolean" },
		},
	});
	const [command = "print"] = positionals;
	if (positionals.length > 1) throw new Error("Expected one fuzz command");
	if (command === "print" || command === "replay") {
		const seed = integer("seed", values.seed, 0, 0xffffffff);
		const recipe = values.recipe
			?.split(",")
			.map((n) => integer("recipe choice", n, 0, 255));
		const program = values.generator
			? await regenerate(seed, recipe, values.generator, values.digest)
			: generate(seed, recipe);
		if (values.digest && digest(program.source) !== values.digest)
			throw new Error("Source digest mismatch");
		if (command === "print") process.stdout.write(program.source);
		else {
			const result = await compare(program, true);
			console.log(JSON.stringify(result, null, 2));
			if (result.verdict === "inconclusive") process.exitCode = 1;
		}
		return;
	}
	if (command === "list") {
		console.log(JSON.stringify(listIssues()));
		return;
	}
	const shards = integer("shards", values.shards, 1, 16);
	const directory = resolve(values.directory ?? ".cache/fuzz");
	if (command === "batch") {
		const { batch } = await import("./fuzz/batch.ts");
		const result = await batch({
			directory,
			base: values.base || process.env.GITHUB_RUN_ID || "local",
			count: integer("cases", values.cases, 1, 3000),
			shard: integer("shard", values.shard, 0, shards - 1),
			shards,
			issues: values.issues,
			minutes: integer("minutes", values.minutes, 1, 50),
		});
		if (!result.complete) process.exitCode = 1;
		return;
	}
	if (command !== "reconcile")
		throw new Error("Use --seed, replay, batch, list or reconcile");
	if (values.apply && values["dry-run"]) throw new Error("Choose --apply or --dry-run");
	const names = ["replays", ...Array.from({ length: shards }, (_, i) => `batch-${i}`)];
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
		...actions.map((action) => `- ${action}`),
		"",
		`| Exercised family | ${reports.map((r) => r.part).join(" | ")} |`,
		`| --- | ${reports.map(() => "---:").join(" | ")} |`,
		...Array.from(
			families,
			(family) =>
				`| ${family} | ${reports.map((r) => r.familyCounts[family] ?? 0).join(" | ")} |`,
		),
	];
	console.log(lines.join("\n"));
	if (process.env.GITHUB_STEP_SUMMARY)
		appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${lines.join("\n")}\n`);
	if (!merged.complete) process.exitCode = 1;
}
await main();
