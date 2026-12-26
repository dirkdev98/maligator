import { deepStrictEqual } from "node:assert";
import { execFileSync } from "node:child_process";
import { hash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { isMainModule } from "./main-module.ts";
import { parseShard, partitionShards } from "./test-suite-shards.ts";
import type { ShardItem, ShardRequest } from "./test-suite-shards.ts";

export const DRIVER_ALLOCATION_TEST = "tests/compiler/allocation-differential.test.ts";
export const DRIVER_VITEST_CONFIG = "scripts/test-suite-driver.config.ts";
const root = path.resolve(import.meta.dirname, "..");
const weightsFile = path.join(root, "tests/test-suite-driver-durations.json");
const caseKey = (name: string) => hash("sha256", name).slice(0, 16);

interface DriverCase {
	name: string;
	file: string;
	projectName: string;
	location: { line: number; column: number };
}

function collect(filters: Array<string>): Array<DriverCase> {
	const temporary = mkdtempSync(path.join(tmpdir(), "mal-driver-plan-"));
	const output = path.join(temporary, "cases.json");
	try {
		execFileSync(
			process.execPath,
			[
				"node_modules/vitest/vitest.mjs",
				"list",
				// Line filters run against the locations from runtime collection.
				"--no-staticParse",
				"--configLoader=runner",
				`--config=${DRIVER_VITEST_CONFIG}`,
				"--project=unit",
				"--includeTaskLocation",
				`--json=${output}`,
				...filters,
			],
			{
				cwd: root,
				env: { ...process.env, MAL_TEST_UNIT_FULL_ONLY: "1" },
				stdio: ["ignore", process.stderr, process.stderr],
			},
		);
		const cases = JSON.parse(readFileSync(output, "utf8")) as Array<DriverCase>;
		if (
			cases.length === 0 ||
			cases.some(
				(test) =>
					test.projectName !== "unit" ||
					path.relative(root, test.file) !== DRIVER_ALLOCATION_TEST ||
					!Number.isSafeInteger(test.location?.line) ||
					test.location.line < 1,
			)
		) {
			throw new Error(
				`expected runnable cases with locations in ${DRIVER_ALLOCATION_TEST}`,
			);
		}
		return cases;
	} finally {
		rmSync(temporary, { recursive: true, force: true });
	}
}

function selectCases(shard: ShardRequest): Array<number> {
	const cases = collect([DRIVER_ALLOCATION_TEST]);
	const observed = JSON.parse(readFileSync(weightsFile, "utf8")) as Record<
		string,
		number
	>;
	const recorded = cases
		.flatMap(({ name }) => {
			const duration = observed[caseKey(name)];
			return duration === undefined ? [] : [duration];
		})
		.sort((left, right) => left - right);
	const fallback = recorded[Math.floor(recorded.length / 2)] ?? 1000;
	const lineMilliseconds = new Map<number, number>();
	for (const {
		name,
		location: { line },
	} of cases) {
		const ms = observed[caseKey(name)] ?? fallback;
		lineMilliseconds.set(line, (lineMilliseconds.get(line) ?? 0) + ms);
	}
	// Vitest applies one line filter to all parameterized cases at that location.
	const items: Array<ShardItem> = [...lineMilliseconds].map(([line, ms]) => ({
		id: String(line),
		seconds: { typical: ms / 1000, rebuild: ms / 1000 },
	}));
	const partitions = partitionShards(items, shard.count);
	const allLines = partitions.flat().map(Number);
	deepStrictEqual(
		allLines.sort((a, b) => a - b),
		[...lineMilliseconds.keys()].sort((a, b) => a - b),
	);
	if (partitions.some((partition) => partition.length === 0)) {
		throw new Error("each driver shard must own at least one allocation test location");
	}
	const lines = partitions[shard.index - 1]!.map(Number).sort((a, b) => a - b);
	const selected = new Set(lines);
	const expected = cases.filter(({ location }) => selected.has(location.line));
	const filtered = collect(lines.map((line) => `${DRIVER_ALLOCATION_TEST}:${line}`));
	const identities = (tests: Array<DriverCase>) =>
		tests
			.map(({ location, name }) => `${location.line}:${location.column} ${name}`)
			.sort();
	deepStrictEqual(
		identities(filtered),
		identities(expected),
		"Vitest changed the driver case selection",
	);
	console.error(
		`[driver cases] ${filtered.length}/${cases.length} runnable cases, ${recorded.length} with recorded durations`,
	);
	return lines;
}

interface RecordedReport {
	testResults: Array<{
		name: string;
		assertionResults: Array<{
			ancestorTitles: Array<string>;
			title: string;
			duration?: number;
		}>;
	}>;
}

function refreshWeights(reports: Array<string>): void {
	const observations = new Map<string, Array<number>>();
	for (const file of reports) {
		const { testResults } = JSON.parse(readFileSync(file, "utf8")) as RecordedReport;
		for (const testFile of testResults.filter(({ name }) =>
			name.endsWith(DRIVER_ALLOCATION_TEST),
		)) {
			for (const { ancestorTitles, title, duration } of testFile.assertionResults) {
				if (duration === undefined || !Number.isFinite(duration) || duration <= 0)
					continue;
				const key = caseKey([...ancestorTitles, title].join(" > "));
				observations.set(key, [...(observations.get(key) ?? []), duration]);
			}
		}
	}
	if (observations.size === 0)
		throw new Error("no allocation test durations in the supplied reports");
	const weights = Object.fromEntries(
		[...observations.keys()].sort().map((key) => {
			const values = observations.get(key)!.sort((left, right) => left - right);
			return [key, Math.round(values[Math.floor(values.length / 2)]!)];
		}),
	);
	writeFileSync(weightsFile, `${JSON.stringify(weights, null, "\t")}\n`);
	console.error(`[driver cases] ${weightsFile}, ${observations.size} measured cases`);
}

if (isMainModule(import.meta.url)) {
	const [command, ...args] = process.argv.slice(2);
	if (command === "select" && args.length === 1) {
		console.log(selectCases(parseShard(args[0])).join(","));
	} else if (command === "refresh" && args.length > 0) {
		refreshWeights(args);
	} else {
		throw new Error(
			"usage: test-suite-driver-cases.ts select INDEX/COUNT | refresh VITEST_JSON...",
		);
	}
}
