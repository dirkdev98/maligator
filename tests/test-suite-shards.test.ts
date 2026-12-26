import { spawnSync } from "node:child_process";
import {
	copyFileSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import {
	parseShard,
	partitionShards,
	readShardDurations,
} from "../scripts/test-suite-shards.ts";
import type { ShardItem } from "../scripts/test-suite-shards.ts";

function item(id: string, seconds: number): ShardItem {
	return { id, seconds: { typical: seconds, rebuild: seconds } };
}

function load(shard: Array<string>, items: ReadonlyArray<ShardItem>): number {
	return items
		.filter((entry) => shard.includes(entry.id))
		.reduce((total, entry) => total + entry.seconds.typical, 0);
}

describe("test suite timing refresh", () => {
	it("keeps the existing table when a recognized job log has no timings", () => {
		const directory = mkdtempSync(path.join(os.tmpdir(), "mal-timing-refresh-"));
		try {
			mkdirSync(path.join(directory, "scripts"));
			mkdirSync(path.join(directory, "tests"));
			const script = path.join(directory, "scripts", "test-suite-durations.ts");
			const log = path.join(directory, "job.log");
			const output = path.join(directory, "tests", "test-suite-durations.json");
			copyFileSync(
				new URL("../scripts/test-suite-durations.ts", import.meta.url),
				script,
			);
			writeFileSync(log, "Linux x64\tSet up Linux\tSetup aborted\n");
			const previous =
				'{"schema":5,"platforms":{"linux":{"files":{"tests/a.test.ts":[1,2]},"stages":{}}}}\n';
			writeFileSync(output, previous);

			const result = spawnSync(process.execPath, [script, log], { encoding: "utf8" });
			expect(result.status, result.stderr).toBe(1);
			expect(result.stderr).toContain("no Linux or macOS test durations");
			expect(readFileSync(output, "utf8")).toBe(previous);
		} finally {
			rmSync(directory, { force: true, recursive: true });
		}
	});
});

describe("test suite shards", () => {
	const items = [
		item("a", 700),
		item("b", 600),
		item("c", 300),
		item("d", 250),
		item("e", 200),
		item("f", 120),
		item("g", 60),
		item("h", 10),
	];

	it("assigns every item to exactly one shard", () => {
		const shards = partitionShards(items, 3);
		expect(shards).toHaveLength(3);
		expect(shards.flat().sort()).toEqual(items.map((entry) => entry.id).sort());
	});

	it("balances recorded durations across shards", () => {
		const loads = partitionShards(items, 3).map((shard) => load(shard, items));
		expect(Math.max(...loads) - Math.min(...loads)).toBeLessThanOrEqual(150);
	});

	it("assigns work in proportion to each shard's weight", () => {
		const equalFiles = Array.from({ length: 10 }, (_, index) =>
			item(`file-${index}`, 10),
		);
		const shards = partitionShards(equalFiles, 2, [4, 1]);
		expect(shards.map((shard) => load(shard, equalFiles))).toEqual([80, 20]);
	});

	it("selects the same partition regardless of input order", () => {
		expect(partitionShards([...items].reverse(), 3)).toEqual(partitionShards(items, 3));
	});

	it("balances the rebuild duration as well as the typical one", () => {
		const files = [
			item("typical", 120),
			item("short", 60),
			{ id: "rebuilds-1", seconds: { typical: 60, rebuild: 300 } },
			{ id: "rebuilds-2", seconds: { typical: 60, rebuild: 300 } },
		];
		const shards = partitionShards(files, 2);
		expect(
			shards.map((shard) => shard.filter((id) => id.startsWith("rebuilds-")).length),
		).toEqual([1, 1]);
	});

	it("leaves surplus shards empty instead of splitting an item", () => {
		expect(partitionShards([item("only", 5)], 3)).toEqual([["only"], [], []]);
	});

	it.each(["0/2", "3/2", "1/0", "1", "a/b", "1/2/3"])("rejects shard %j", (value) => {
		expect(() => parseShard(value)).toThrow("--shard requires INDEX/COUNT");
	});

	it("parses a shard request", () => {
		expect(parseShard("2/5")).toEqual({ index: 2, count: 5 });
	});

	function withTable<T>(document: unknown, read: (root: string) => T): T {
		const root = mkdtempSync(path.join(os.tmpdir(), "maligator-shard-durations-"));
		try {
			mkdirSync(path.join(root, "tests"));
			writeFileSync(
				path.join(root, "tests/test-suite-durations.json"),
				JSON.stringify(document),
			);
			return read(root);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	}

	it("reads the host platform's file and file-less stage weights", () => {
		const durations = withTable(
			{
				schema: 5,
				platforms: {
					darwin: {
						files: { "a.test.ts": [3, 30] },
						stages: { "full: leak audit": [500, 600] },
					},
					linux: { files: { "a.test.ts": [1, 10] }, stages: {} },
				},
			},
			(root) => readShardDurations(root, "darwin"),
		);
		expect(durations.files.get("a.test.ts")).toEqual({ typical: 3, rebuild: 30 });
		expect(durations.stages.get("full: leak audit")).toEqual({
			typical: 500,
			rebuild: 600,
		});
	});

	it("balances an unrecorded platform with the Linux weights", () => {
		const durations = withTable(
			{ schema: 5, platforms: { linux: { files: { "a.test.ts": [1, 2] } } } },
			(root) => readShardDurations(root, "win32"),
		);
		expect(durations.files.get("a.test.ts")).toEqual({ typical: 1, rebuild: 2 });
	});

	it("weights each file from the most specific table that recorded it", () => {
		const document = {
			schema: 5,
			platforms: {
				darwin: { files: { "a.test.ts": [3, 3] } },
				linux: { files: { "a.test.ts": [1, 1], "b.test.ts": [2, 2] } },
				"linux-sanitizer": { files: { "a.test.ts": [9, 9] } },
			},
		};
		const weight = (platform: NodeJS.Platform, lane?: string, file = "a.test.ts") =>
			withTable(document, (root) => readShardDurations(root, platform, lane)).files.get(
				file,
			)?.typical;

		expect(weight("linux", "sanitizer")).toBe(9);
		expect(weight("darwin", "sanitizer")).toBe(9);
		expect(weight("linux", "native")).toBe(1);
		expect(weight("darwin")).toBe(3);
		expect(weight("linux", "sanitizer", "b.test.ts")).toBe(2);
		expect(weight("darwin", undefined, "b.test.ts")).toBe(2);
	});

	it.each([
		{ schema: 4, platforms: { linux: { files: { "a.test.ts": 1 } } } },
		{ schema: 5, platforms: { linux: { files: { "a.test.ts": 1 } } } },
		{ schema: 5, platforms: { linux: { files: { "a.test.ts": [1, -1] } } } },
		{ schema: 5, platforms: { linux: { files: { "a.test.ts": [1, 2, 3] } } } },
		{ schema: 5, platforms: { linux: { files: "a.test.ts" } } },
		{ schema: 5, platforms: { linux: { stages: { "full: leak audit": [1, "slow"] } } } },
	])("rejects an invalid duration table %j", (document) => {
		expect(() =>
			withTable(document, (root) => readShardDurations(root, "linux")),
		).toThrow();
	});
});
