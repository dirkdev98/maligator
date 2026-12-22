import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import type { Test262Counts, Test262Transition } from "../src/test262/inventory.ts";
import { test262ComparableFrozen } from "../src/test262/report.ts";
import type {
	Test262CombinedReport,
	Test262FrozenInputs,
} from "../src/test262/report.ts";

type Verdict = "FAILED" | "PASSED" | "SKIPPED";

interface ShardReport {
	corpus: { revision: string; tree: string };
	baseline: { commit?: string; digest: string };
	shard: { index: number; count: number; selectedTests: number };
	selection: Test262CombinedReport["selection"];
	results: Record<string, Verdict>;
	skips: Record<string, string>;
	code: { compiledFiles: number; functionCount: number; instructionCount: number };
	counts: Test262Counts;
	regressions: Array<string>;
	improvements: Array<string>;
	transitions: Array<Test262Transition>;
	legacy: Array<Test262Transition>;
	inventory: Test262CombinedReport["inventory"];
	frozen: Test262FrozenInputs;
}

function addCounts(total: Record<string, number>, part: Record<string, number>): void {
	for (const [name, value] of Object.entries(part))
		total[name] = (total[name] ?? 0) + value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function count(value: unknown, name: string): number {
	assert(typeof value === "number" && Number.isSafeInteger(value) && value >= 0, name);
	return value;
}

function strings(value: unknown, name: string): Array<string> {
	assert(Array.isArray(value) && value.every((entry) => typeof entry === "string"), name);
	return value;
}

function parseShardReport(value: unknown): ShardReport {
	assert(
		isRecord(value) &&
			value.schemaVersion === 3 &&
			value.backend === "compiled" &&
			value.mode === "normal" &&
			value.policy === "complete" &&
			value.complete === true,
		"a shard report must be a complete compiled/normal combined Test262 report",
	);
	assert(isRecord(value.shard), "a shard report must name its shard");
	const shard = {
		index: count(value.shard.index, "shard index"),
		count: count(value.shard.count, "shard count"),
		selectedTests: count(value.shard.selectedTests, "shard selection size"),
	};
	assert(
		shard.index >= 1 && shard.index <= shard.count,
		"shard index outside its shard count",
	);
	assert(isRecord(value.baseline) && typeof value.baseline.digest === "string");
	assert(
		isRecord(value.corpus) &&
			typeof value.corpus.revision === "string" &&
			typeof value.corpus.tree === "string",
		"a shard report must identify its corpus revision and tree",
	);
	assert(isRecord(value.results), "a shard report must contain per-test results");
	const results: Record<string, Verdict> = {};
	for (const [file, verdict] of Object.entries(value.results)) {
		assert(
			verdict === "PASSED" || verdict === "FAILED" || verdict === "SKIPPED",
			`invalid folded Test262 result for ${file}`,
		);
		results[file] = verdict;
	}
	assert(count(value.selectedTests, "selected tests") === Object.keys(results).length);
	assert(isRecord(value.skips), "a shard report must contain skip reasons");
	assert(isRecord(value.code), "a shard report must contain code totals");
	assert(
		isRecord(value.selection) &&
			typeof value.selection.digest === "string" &&
			count(value.selection.files, "unsharded selection size") === shard.selectedTests,
		"a shard report must identify the selection it is part of",
	);
	assert(
		isRecord(value.counts) &&
			isRecord(value.counts.skipped) &&
			isRecord(value.counts.verdicts),
		"a shard report must count its keys",
	);
	assert(
		Array.isArray(value.transitions) && Array.isArray(value.legacy),
		"a shard report must list its transitions",
	);
	assert(
		isRecord(value.inventory) && typeof value.inventory.file === "string",
		"a shard report must name its raw inventory",
	);
	assert(isRecord(value.frozen), "a shard report must record its frozen inputs");
	return {
		corpus: { revision: value.corpus.revision, tree: value.corpus.tree },
		baseline: {
			...(typeof value.baseline.commit === "string"
				? { commit: value.baseline.commit }
				: {}),
			digest: value.baseline.digest,
		},
		shard,
		results,
		skips: Object.fromEntries(
			Object.entries(value.skips).map(([file, reason]) => {
				assert(typeof reason === "string", `invalid skip reason for ${file}`);
				return [file, reason];
			}),
		),
		code: {
			compiledFiles: count(value.code.compiledFiles, "compiled files"),
			functionCount: count(value.code.functionCount, "function count"),
			instructionCount: count(value.code.instructionCount, "instruction count"),
		},
		regressions: strings(value.regressions, "regressions"),
		improvements: strings(value.improvements, "improvements"),
		selection: value.selection as unknown as Test262CombinedReport["selection"],
		counts: value.counts as unknown as Test262Counts,
		transitions: value.transitions as Array<Test262Transition>,
		legacy: value.legacy as Array<Test262Transition>,
		inventory: value.inventory as unknown as Test262CombinedReport["inventory"],
		frozen: value.frozen as unknown as Test262FrozenInputs,
	};
}

/**
 * The combined report of a whole selection from the combined reports of all its
 * shards, which must agree on the baseline and cover the selection exactly once.
 */
export function mergeTest262ShardReports(values: ReadonlyArray<unknown>) {
	const reports = values.map(parseShardReport);
	assert(reports.length > 0, "no Test262 shard reports to merge");
	const [first] = reports;
	const shardCount = first!.shard.count;
	for (const report of reports) {
		assert.deepEqual(
			report.corpus,
			first!.corpus,
			"Test262 shards use different corpora",
		);
		assert(
			report.shard.count === shardCount &&
				report.shard.selectedTests === first!.shard.selectedTests,
			"Test262 shard reports describe different selections",
		);
		assert(
			report.baseline.digest === first!.baseline.digest &&
				report.baseline.commit === first!.baseline.commit,
			"Test262 shard reports compare against different baselines",
		);
		assert(
			isDeepStrictEqual(report.selection, first!.selection),
			"Test262 shard reports are parts of different selections",
		);
		assert(
			isDeepStrictEqual(
				test262ComparableFrozen(report.frozen),
				test262ComparableFrozen(first!.frozen),
			),
			"Test262 shard reports were produced from different frozen inputs",
		);
	}
	const reported = new Set<number>();
	for (const { shard } of reports) {
		assert(
			!reported.has(shard.index),
			`Test262 has more than one report for shard ${shard.index} of ${shardCount}`,
		);
		reported.add(shard.index);
	}
	const missing = Array.from({ length: shardCount }, (_, index) => index + 1).filter(
		(index) => !reported.has(index),
	);
	assert(
		missing.length === 0,
		`Test262 has no report for shard ${missing.join(", ")} of ${shardCount}; rerun the failed shard jobs`,
	);
	const results: Record<string, Verdict> = {};
	const skips: Record<string, string> = {};
	const summary: Partial<Record<Verdict, number>> = {};
	for (const report of reports) {
		for (const [file, verdict] of Object.entries(report.results)) {
			assert(results[file] === undefined, `Test262 shards overlap at ${file}`);
			results[file] = verdict;
			summary[verdict] = (summary[verdict] ?? 0) + 1;
		}
		Object.assign(skips, report.skips);
	}
	const selectedTests = Object.keys(results).length;
	assert.equal(
		selectedTests,
		first!.shard.selectedTests,
		"Test262 shards do not cover the whole selection",
	);
	const counts = {
		eligible: 0,
		executed: 0,
		skipped: {} as Record<string, number>,
		unknown: 0,
		aborted: 0,
		verdicts: {} as Record<string, number>,
	};
	for (const report of reports) {
		counts.eligible += report.counts.eligible;
		counts.executed += report.counts.executed;
		counts.unknown += report.counts.unknown;
		counts.aborted += report.counts.aborted;
		addCounts(counts.skipped, report.counts.skipped);
		addCounts(counts.verdicts, report.counts.verdicts);
	}
	const byPath = (left: Test262Transition, right: Test262Transition) =>
		left.path < right.path ? -1 : left.path > right.path ? 1 : 0;
	return {
		schemaVersion: 3,
		backend: "compiled",
		corpus: first!.corpus,
		baseline: first!.baseline,
		mode: "normal",
		policy: "complete",
		complete: true,
		selectedTests,
		summary,
		skips,
		code: {
			compiledFiles: reports.reduce((sum, report) => sum + report.code.compiledFiles, 0),
			functionCount: reports.reduce((sum, report) => sum + report.code.functionCount, 0),
			instructionCount: reports.reduce(
				(sum, report) => sum + report.code.instructionCount,
				0,
			),
		},
		regressions: reports.flatMap((report) => report.regressions).sort(),
		improvements: reports.flatMap((report) => report.improvements).sort(),
		selection: first!.selection,
		counts,
		transitions: reports.flatMap((report) => report.transitions).sort(byPath),
		legacy: reports.flatMap((report) => report.legacy).sort(byPath),
		inventories: reports
			.map(({ shard, inventory }) => ({ shard: shard.index, ...inventory }))
			.sort((left, right) => left.shard - right.shard),
		frozen: first!.frozen,
		results,
	};
}

function main(): void {
	const [output, ...inputs] = process.argv.slice(2);
	if (output === undefined) {
		throw new Error(
			"usage: node scripts/test262-merge.ts <combined.json> <shard.json>...",
		);
	}
	const merged = mergeTest262ShardReports(
		inputs.map((input) => JSON.parse(readFileSync(input, "utf8")) as unknown),
	);
	mkdirSync(path.dirname(output), { recursive: true });
	writeFileSync(output, `${JSON.stringify(merged, null, 2)}\n`);
	console.log(
		`[test262-merge] ${inputs.length} shards, ${merged.selectedTests} tests, ${merged.regressions.length} regressions, ${merged.improvements.length} improvements: ${output}`,
	);
}

if (
	process.argv[1] !== undefined &&
	import.meta.url === pathToFileURL(process.argv[1]).href
) {
	main();
}
