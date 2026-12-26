import { readFileSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { stripVTControlCharacters } from "node:util";

const usage = `usage: node scripts/test-suite-durations.ts RUN_LOG...

Updates tests/test-suite-durations.json from GitHub Actions logs, either
\`gh run view RUN_ID --log\` output or per-job logs prefixed with "JOB<TAB>STEP<TAB>".
Linux jobs record separate x64 and ARM64 tables. macOS jobs record the darwin table;
sanitizer jobs record a separate "-sanitizer" table for that platform. Each file and
stage keeps two durations: the median of its observations for pushes that find the
caches warm, and the longest for pushes that rebuild them. The tables only balance CI
shards; stage entries weight stages that run without test files.`;

const logs = process.argv.slice(2);
if (logs.length === 0 || logs.includes("-h") || logs.includes("--help")) {
	console.log(usage);
	process.exit(logs.length === 0 ? 1 : 0);
}

const platforms: ReadonlyArray<[RegExp, string]> = [
	[/^Linux ARM64\b/, "linux-arm64"],
	[/^(Linux|(?:Extended CI \/ )?Slow unit integration)\b/, "linux-x64"],
	[/^macOS\b/, "darwin"],
];
// Vitest prints `✓ native tests/native/x.test.ts (3 tests) 1234ms` per file; package
// tests print their `packages/<name>/tests/...` path.
const fileLine =
	/[✓×]\s+(?:\w+\s+)?((?:packages\/[^/\s]+\/)?tests\/\S+\.test\.ts) \([^)]*\)\s+(\d+)ms/;
// CommandProgress prints `[test-suite] [2/3] NAME · shard 1/2 passed in 8m 28s`.
const stageLine =
	/\[test-suite\] \[\d+\/\d+\] (.+?)(?: · shard \d+\/\d+)? (?:passed in|failed after) (\d+m \d+s|[\d.]+s|\d+ms)$/;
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
}
const tables = new Map<string, Table>();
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
		const file = fileLine.exec(message);
		const stage = stageLine.exec(message);
		if (file === null && stage === null) continue;
		const table = tables.get(platform) ?? {
			files: new Map(),
			stages: new Map(),
		};
		tables.set(platform, table);
		if (file !== null) observe(table.files, file[1]!, Number(file[2]) / 1000);
		if (stage !== null) observe(table.stages, stage[1]!, seconds(stage[2]!));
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

// A compiler or runtime change rebuilds the native compile cache and the runtime
// pack, which slows files unevenly. The longest observation stands for that rebuild;
// the planner balances it alongside the median, because a plan cannot tell which push
// it serves.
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
const document = JSON.parse(readFileSync(output, "utf8")) as {
	schema: number;
	platforms: Record<
		string,
		{ files: Record<string, [number, number]>; stages: Record<string, [number, number]> }
	>;
};
if (document.schema !== 5) throw new Error("expected duration schema 5");
Object.assign(
	document.platforms,
	Object.fromEntries(
		[...tables]
			.sort(([left], [right]) => (left < right ? -1 : 1))
			.map(([platform, table]) => [
				platform,
				{
					files: { ...document.platforms[platform]?.files, ...summarize(table.files) },
					stages: { ...document.platforms[platform]?.stages, ...summarize(table.stages) },
				},
			]),
	),
);
for (const table of Object.values(document.platforms)) {
	table.files = Object.fromEntries(Object.entries(table.files).sort());
	table.stages = Object.fromEntries(Object.entries(table.stages).sort());
}
// Pairs stay on one line, as the formatter keeps them.
const pair = /\[\n\t+([\d.]+),\n\t+([\d.]+)\n\t+\]/g;
writeFileSync(
	output,
	`${JSON.stringify(document, null, "\t").replace(pair, "[$1, $2]")}\n`,
);
for (const [platform, table] of tables) {
	console.log(
		`[test-suite-durations] ${platform}: ${table.files.size} files, ${table.stages.size} stages`,
	);
}
console.log(`[test-suite-durations] ${output}`);
