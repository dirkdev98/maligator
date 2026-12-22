import { describe, expect, it } from "vitest";
import { test262BaselineFromReport } from "../scripts/test262-baseline.ts";
import { mergeTest262ShardReports } from "../scripts/test262-merge.ts";
import type { Test262Output } from "../src/test262/types.ts";

const previous: Test262Output = {
	sha: "pinned-revision",
	summary: { PASSED: 1, FAILED: 2, SKIPPED: 1 },
	results: {
		"test/a.js": "PASSED",
		"test/b.js": "FAILED",
		"test/c.js": "SKIPPED",
		"test/d.js": "FAILED",
	},
};

function shardReport(
	index: number,
	results: Record<string, "PASSED" | "FAILED" | "SKIPPED">,
	overrides: Record<string, unknown> = {},
): Record<string, unknown> {
	const improvements = Object.entries(results)
		.filter(
			([file, verdict]) => previous.results[file] === "FAILED" && verdict === "PASSED",
		)
		.map(([file]) => file);
	return {
		schemaVersion: 3,
		corpus: { revision: "pinned-revision", tree: "pinned-tree" },
		backend: "compiled",
		mode: "normal",
		policy: "complete",
		complete: true,
		selectedTests: Object.keys(results).length,
		shard: { index, count: 2 },
		baseline: { digest: "head-baseline-digest" },
		summary: {},
		skips: Object.fromEntries(
			Object.entries(results)
				.filter(([, verdict]) => verdict === "SKIPPED")
				.map(([file]) => [file, "requires CanBlock=true"]),
		),
		code: { compiledFiles: 2, functionCount: 5, instructionCount: 11 },
		plan: { files: 4, keys: 8, digest: "plan-digest" },
		counts: {
			eligible: 2 * Object.keys(results).length,
			executed: 1,
			skipped: { "variant: no sloppy execution": 1 },
			unknown: 0,
			aborted: 0,
			verdicts: { PASSED: 1 },
		},
		regressions: [],
		improvements,
		transitions: improvements.map((path) => ({ path, from: "FAILED", to: "PASSED" })),
		legacy: [],
		inventory: { file: `inventory-${index}.jsonl`, digest: "inventory-digest", rows: 2 },
		frozen: {
			compiler: { identity: "compiler" },
			host: { node: `v${index}` },
			policy: {},
		},
		results,
		...overrides,
	};
}

const first = shardReport(1, { "test/a.js": "PASSED", "test/c.js": "SKIPPED" });
const second = shardReport(2, { "test/b.js": "PASSED", "test/d.js": "FAILED" });

describe("Test262 shard report merge", () => {
	it("builds the complete report the baseline import accepts", () => {
		const merged = mergeTest262ShardReports([second, first]);

		expect(merged).toMatchObject({
			selectedTests: 4,
			summary: { PASSED: 2, SKIPPED: 1, FAILED: 1 },
			code: { compiledFiles: 4, functionCount: 10, instructionCount: 22 },
			counts: {
				eligible: 8,
				executed: 2,
				skipped: { "variant: no sloppy execution": 2 },
			},
			regressions: [],
			improvements: ["test/b.js"],
			transitions: [{ path: "test/b.js", from: "FAILED", to: "PASSED" }],
			inventories: [
				expect.objectContaining({ shard: 1, file: "inventory-1.jsonl" }),
				expect.objectContaining({ shard: 2, file: "inventory-2.jsonl" }),
			],
		});
		expect(
			test262BaselineFromReport(
				merged,
				{
					revision: "pinned-revision",
					tree: "pinned-tree",
					paths: new Set(Object.keys(previous.results)),
				},
				previous,
				"head-baseline-digest",
			).results,
		).toEqual({
			"test/a.js": "PASSED",
			"test/b.js": "PASSED",
			"test/c.js": "SKIPPED",
			"test/d.js": "FAILED",
		});
	});

	it("keeps every shard's regressions", () => {
		const regressed = shardReport(
			1,
			{ "test/a.js": "FAILED", "test/c.js": "SKIPPED" },
			{
				regressions: ["test/a.js"],
			},
		);

		expect(mergeTest262ShardReports([regressed, second]).regressions).toEqual([
			"test/a.js",
		]);
	});

	it("names the shard whose report is missing", () => {
		expect(() => mergeTest262ShardReports([first])).toThrow(/no report for shard 2 of 2/);
	});

	it("names a shard that reported twice", () => {
		expect(() => mergeTest262ShardReports([first, first, second])).toThrow(
			/more than one report for shard 1 of 2/,
		);
	});

	it.each([
		[
			"overlapping shards",
			[first, shardReport(2, { "test/a.js": "PASSED", "test/d.js": "FAILED" })],
			/overlap at test\/a\.js/,
		],
		[
			"a different baseline",
			[first, { ...second, baseline: { digest: "older-baseline-digest" } }],
			/different baselines/,
		],
		[
			"an incomplete shard",
			[first, { ...second, complete: false }],
			/must be a complete/,
		],
		[
			"different corpus revisions",
			[
				first,
				{ ...second, corpus: { revision: "another-revision", tree: "pinned-tree" } },
			],
			/different corpora/,
		],
		[
			"different corpus trees",
			[
				first,
				{ ...second, corpus: { revision: "pinned-revision", tree: "another-tree" } },
			],
			/different corpora/,
		],
		[
			"different compilers",
			[
				first,
				{
					...second,
					frozen: {
						...(second.frozen as Record<string, unknown>),
						compiler: { identity: "other" },
					},
				},
			],
			/different frozen inputs/,
		],
		[
			"shards dispatched from different plans",
			[first, { ...second, plan: { files: 4, keys: 8, digest: "other-plan" } }],
			/dispatched from different plans/,
		],
		[
			"shards that leave planned keys unreported",
			[
				first,
				{
					...second,
					counts: { ...(second.counts as Record<string, unknown>), eligible: 3 },
				},
			],
			/do not cover every planned key/,
		],
		[
			"a shard without its raw inventory",
			[first, { ...second, inventory: undefined }],
			/must name its raw inventory/,
		],
	])("rejects %s", (_name, reports, reason) => {
		expect(() => mergeTest262ShardReports(reports)).toThrow(reason);
	});
});
