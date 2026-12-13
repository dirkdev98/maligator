import { readFileSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { stripVTControlCharacters } from "node:util";

const usage = `usage: node scripts/test-suite-durations.ts RUN_LOG...

Rebuilds tests/test-suite-durations.json from GitHub Actions logs, either
\`gh run view RUN_ID --log\` output or per-job logs prefixed with "JOB<TAB>STEP<TAB>".
Jobs named "Linux ..." record the linux table and "macOS ..." the darwin table;
sanitizer jobs record a separate "-sanitizer" table for that platform. Each file,
stage and native preparation keeps two durations: the median of its observations for
pushes that find the caches warm, and the longest for pushes that rebuild them. The
tables only balance CI shards; stage entries weight stages that run without test
files, and preparation entries weight the runtimes native global setup builds before
any test.`;

const logs = process.argv.slice(2);
if (logs.length === 0 || logs.includes("-h") || logs.includes("--help")) {
	console.log(usage);
	process.exit(logs.length === 0 ? 1 : 0);
}

const platforms: ReadonlyArray<[RegExp, string]> = [
	[/^Linux\b/, "linux"],
	[/^macOS\b/, "darwin"],
];
// Vitest prints `✓ native tests/native/x.test.ts (3 tests) 1234ms` per file; package
// tests print their `packages/<name>/tests/...` path.
const fileLine =
	/[✓×]\s+(?:\w+\s+)?((?:packages\/[^/\s]+\/)?tests\/\S+\.test\.ts) \([^)]*\)\s+(\d+)ms/;
// CommandProgress prints `[test-suite] [2/3] NAME · shard 1/2 passed in 8m 28s`.
const stageLine =
	/\[test-suite\] \[\d+\/\d+\] (.+?)(?: · shard \d+\/\d+)? (?:passed in|failed after) (\d+m \d+s|[\d.]+s|\d+ms)$/;
const stageStart = /\[test-suite\] \[\d+\/\d+\] (.+?) started$/;
// Native global setup prints `[native-prepare] [2/5] LABEL passed in 6m 9s`. Unit
// tests of that setup print the same lines, so only native stages record them.
const preparationLine =
	/\[native-prepare\] \[\d+\/\d+\] (.+?) (?:passed in|failed after) (\d+m \d+s|[\d.]+s|\d+ms)$/;
// The labels tests/native/setup.ts prints for each preparation it selects. An unknown
// label fails the refresh, so a renamed preparation cannot silently lose its weight.
const preparationLabels = new Map([
	["eval runtime (realms on, primordials mutable, stats off)", "default-eval"],
	["eval runtime (realms off, primordials mutable, stats off)", "realms-disabled"],
	["eval runtime (realms on, primordials locked, stats off)", "locked-realms"],
	["eval runtime (realms on, primordials mutable, stats on)", "perf-stats"],
	["eval runtime (realms on, primordials locked, stats on)", "locked-perf-stats"],
	["eval runtime (product defaults)", "product-eval-defaults"],
	["FFI resource-array runtime", "ffi-resource-arrays"],
	["maligator run development runtime", "development-runner"],
]);
// Downloaded logs can also carry the caret-escaped rendering of colour codes.
const caretColour = /\^\[\[[0-9;]*m/g;

function seconds(duration: string): number {
	const minutes = /^(\d+)m (\d+)s$/.exec(duration);
	if (minutes !== null) return Number(minutes[1]) * 60 + Number(minutes[2]);
	if (duration.endsWith("ms")) return Number(duration.slice(0, -2)) / 1000;
	return Number(duration.slice(0, -1));
}

type Observations = Map<string, Array<number>>;
interface Table {
	files: Observations;
	stages: Observations;
	preparations: Observations;
}
const tables = new Map<string, Table>();
const currentStages = new Map<string, string>();
function observe(table: Observations, name: string, value: number): void {
	table.set(name, [...(table.get(name) ?? []), value]);
}

for (const log of logs) {
	for (const line of readFileSync(log, "utf8").split("\n")) {
		const [job, , raw] = line.split("\t", 3);
		const host = platforms.find(([pattern]) => pattern.test(job ?? ""))?.[1];
		if (host === undefined || raw === undefined) continue;
		const platform = /\bsanitizer\b/.test(job!) ? `${host}-sanitizer` : host;
		const message = stripVTControlCharacters(raw).replace(caretColour, "").trimEnd();
		const table = tables.get(platform) ?? {
			files: new Map(),
			stages: new Map(),
			preparations: new Map(),
		};
		tables.set(platform, table);
		const file = fileLine.exec(message);
		if (file !== null) observe(table.files, file[1]!, Number(file[2]) / 1000);
		const stage = stageLine.exec(message);
		if (stage !== null) observe(table.stages, stage[1]!, seconds(stage[2]!));
		const started = stageStart.exec(message);
		if (started !== null) currentStages.set(job!, started[1]!);
		const preparation = /\bnative\b/.test(currentStages.get(job!) ?? "")
			? preparationLine.exec(message)
			: null;
		if (preparation !== null) {
			const name = preparationLabels.get(preparation[1]!);
			if (name === undefined) {
				throw new Error(`unknown native preparation label: ${preparation[1]}`);
			}
			observe(table.preparations, name, seconds(preparation[2]!));
		}
	}
}
if (tables.size === 0)
	throw new Error("no Linux or macOS test durations found in the given logs");

function median(sorted: Array<number>): number {
	const middle = Math.floor(sorted.length / 2);
	return sorted.length % 2 === 1
		? sorted[middle]!
		: (sorted[middle - 1]! + sorted[middle]!) / 2;
}
const tenths = (seconds: number) => Math.round(seconds * 10) / 10;

// A compiler or runtime change rebuilds the native compile cache and the prepared
// runtimes, which slows files unevenly and turns preparations from seconds into
// minutes. The longest observation stands for that rebuild; the planner balances it
// alongside the median, because a plan cannot tell which push it serves.
function summarize(observations: Observations): Record<string, [number, number]> {
	return Object.fromEntries(
		[...observations]
			.sort(([left], [right]) => (left < right ? -1 : 1))
			.map(([name, values]) => {
				const sorted = [...values].sort((left, right) => left - right);
				return [name, [tenths(median(sorted)), tenths(sorted.at(-1)!)]];
			}),
	);
}

const output = path.resolve(import.meta.dirname, "../tests/test-suite-durations.json");
const document = {
	schema: 5,
	platforms: Object.fromEntries(
		[...tables]
			.sort(([left], [right]) => (left < right ? -1 : 1))
			.map(([platform, table]) => [
				platform,
				{
					files: summarize(table.files),
					stages: summarize(table.stages),
					preparations: summarize(table.preparations),
				},
			]),
	),
};
// Pairs stay on one line, as the formatter keeps them.
const pair = /\[\n\t+([\d.]+),\n\t+([\d.]+)\n\t+\]/g;
writeFileSync(
	output,
	`${JSON.stringify(document, null, "\t").replace(pair, "[$1, $2]")}\n`,
);
for (const [platform, table] of tables) {
	console.log(
		`[test-suite-durations] ${platform}: ${table.files.size} files, ${table.stages.size} stages, ${table.preparations.size} preparations`,
	);
}
console.log(`[test-suite-durations] ${output}`);
