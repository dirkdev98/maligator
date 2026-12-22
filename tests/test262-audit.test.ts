import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { summarizeTest262Report } from "../scripts/test262-ci.ts";
import { mergeTest262ShardReports } from "../scripts/test262-merge.ts";
import { auditTest262, test262ReferenceKey } from "../src/test262/audit.ts";
import type { Test262AuditInput } from "../src/test262/audit.ts";
import { serializeTest262Inventory, test262Key } from "../src/test262/inventory.ts";
import type { Test262Row } from "../src/test262/inventory.ts";
import type { Test262Variant } from "../src/test262/policy.ts";
import { buildTest262Reports, test262SelectionDigest } from "../src/test262/report.ts";
import type { Test262FrozenInputs } from "../src/test262/report.ts";
import type { Test262Output, Test262Result } from "../src/test262/types.ts";
import type { Test262Expectation, Test262Layer } from "../src/test262/verdict.ts";

const dimensions = {
	corpus: "pinned-revision",
	backend: "compiled",
	mode: "normal",
	policy: "complete",
} as const;

const baseline: Test262Output["results"] = {
	"test/a.js": "PASSED",
	"test/negative.js": "PASSED",
	"test/only-strict.js": "PASSED",
	"test/legacy.js": "FAILED",
};
const files = Object.keys(baseline);

const frozen: Test262FrozenInputs = {
	corpus: { revision: "pinned-revision", tree: "pinned-tree" },
	baseline: { path: "scripts/test262.json", digest: "baseline-digest" },
	runner: { revision: "runner-revision", sourceDigest: "runner-digest" },
	compiler: { identity: "compiler-identity" },
	host: {
		platform: "darwin",
		arch: "arm64",
		cpu: "test cpu",
		cores: 8,
		memoryBytes: 1,
		os: "1",
		node: "v1",
	},
	pack: {
		identity: "pack",
		target: "aarch64-apple-darwin",
		realms: true,
		runtimeCompiler: true,
	},
	policy: {
		policy: "complete",
		product: "portable",
		compileDeadlineMs: 1,
		runDeadlineMs: 1,
		workers: 1,
		measure: false,
	},
};

const NEGATIVE: Test262Expectation = { phase: "parse", error: "SyntaxError" };
const COMPLETION: Test262Expectation = { phase: "completion" };

function row(
	path: string,
	strictness: Test262Variant,
	verdict: Test262Result,
	fields: Partial<Test262Row> = {},
): Test262Row {
	const expected = path === "test/negative.js" ? NEGATIVE : COMPLETION;
	return {
		key: test262Key(dimensions, path, strictness, "script"),
		...dimensions,
		path,
		strictness,
		goal: "script",
		verdict,
		expected,
		...(verdict === "PASSED"
			? {
					actual:
						expected === NEGATIVE
							? { phase: "parse", error: "SyntaxError" }
							: { phase: "completion" },
				}
			: {}),
		...(verdict === "SKIPPED"
			? { layer: "skip", skipReason: "variant: no sloppy execution" }
			: {}),
		reproducer: `node scripts/test262.ts --filter ${path}`,
		...fields,
	};
}

function failed(layer: Test262Layer, owner: string): Partial<Test262Row> {
	return { layer, owner, reason: `${layer} failure` };
}

/** One complete run over the four files; `change` seeds a fault into its rows. */
function runRows(
	change: (rows: Array<Test262Row>) => Array<Test262Row> = (rows) => rows,
) {
	return change([
		row("test/a.js", "strict", "PASSED"),
		row("test/a.js", "sloppy", "PASSED"),
		row("test/legacy.js", "strict", "FAILED", failed("runtime", "SC06")),
		row("test/legacy.js", "sloppy", "FAILED", failed("runtime", "SC06")),
		row("test/negative.js", "strict", "PASSED"),
		row("test/negative.js", "sloppy", "PASSED"),
		row("test/only-strict.js", "strict", "PASSED"),
		row("test/only-strict.js", "sloppy", "SKIPPED"),
	]);
}

function report(
	rows: ReadonlyArray<Test262Row>,
	shard?: { index: number; count: number },
): Test262AuditInput["reports"][number] {
	const inventory = serializeTest262Inventory(rows);
	const { combined } = buildTest262Reports({
		...dimensions,
		rows,
		previous: baseline,
		selection: { files: files.length, digest: test262SelectionDigest(files) },
		...(shard === undefined ? {} : { shard: { ...shard, selectedTests: files.length } }),
		code: { compiledFiles: 0, functionCount: 0, instructionCount: 0 },
		inventory: { file: "inventory.jsonl", digest: inventory.digest, rows: rows.length },
		frozen,
		runtimeOutlierThresholdMs: 5000,
	});
	return { report: combined, rows };
}

/** The interleaved shards of a run, as `--shard i/count` selects them. */
function shards(rows: ReadonlyArray<Test262Row>, count: number) {
	const sorted = [...files].sort();
	return Array.from({ length: count }, (_, index) => {
		const mine = new Set(sorted.filter((_file, position) => position % count === index));
		return report(
			rows.filter(({ path }) => mine.has(path)),
			{ index: index + 1, count },
		);
	});
}

function faults(input: Partial<Test262AuditInput> & Pick<Test262AuditInput, "reports">) {
	return new Set(auditTest262({ baseline, ...input }).findings.map(({ fault }) => fault));
}

describe("Test262 reports", () => {
	it("folds variants per file and lists transitions apart from legacy failures", () => {
		const { report: combined } = report(
			runRows((rows) =>
				rows.map((entry) =>
					entry.path === "test/a.js" && entry.strictness === "sloppy"
						? row("test/a.js", "sloppy", "FAILED", failed("runtime", "SC03"))
						: entry,
				),
			),
		);
		expect(combined.results).toEqual({
			"test/a.js": "FAILED",
			"test/legacy.js": "FAILED",
			"test/negative.js": "PASSED",
			"test/only-strict.js": "PASSED",
		});
		expect(combined.regressions).toEqual(["test/a.js"]);
		expect(combined.transitions).toEqual([
			expect.objectContaining({
				path: "test/a.js",
				from: "PASSED",
				to: "FAILED",
				strictness: "sloppy",
				layer: "runtime",
				owner: "SC03",
			}),
		]);
		expect(combined.legacy?.map(({ path }) => path)).toEqual(["test/legacy.js"]);
		expect(combined.counts).toMatchObject({
			eligible: 8,
			executed: 7,
			skipped: { "variant: no sloppy execution": 1 },
			unknown: 0,
			aborted: 0,
		});
	});

	it("writes shard reports the merge combines into the report the CI summary reads", () => {
		const regressed = runRows((rows) =>
			rows.map((entry) =>
				entry.path === "test/a.js" && entry.strictness === "sloppy"
					? row("test/a.js", "sloppy", "FAILED", failed("runtime", "SC03"))
					: entry,
			),
		);
		const merged = mergeTest262ShardReports(
			shards(regressed, 2).map(({ report: shard }) => shard),
		);
		expect(merged).toMatchObject({
			corpus: frozen.corpus,
			selectedTests: files.length,
			regressions: ["test/a.js"],
		});
		expect(summarizeTest262Report(merged, "https://example.invalid/run")).toMatchObject({
			regressions: 1,
			improvements: 0,
		});
	});

	it("compares no transitions for a run that left keys unstarted", () => {
		const { report: combined } = report(
			runRows((rows) =>
				rows.map((entry) =>
					entry.path === "test/a.js"
						? row("test/a.js", entry.strictness, "NOT_RUN", { layer: "unknown" })
						: entry,
				),
			),
		);
		expect(combined.complete).toBe(false);
		expect(combined.counts.aborted).toBe(2);
		expect(combined).not.toHaveProperty("transitions");
		expect(combined).not.toHaveProperty("regressions");
	});
});

describe("Test262 audit", () => {
	it("accepts a complete run, alone or as interleaved shards", () => {
		expect(auditTest262({ reports: [report(runRows())], baseline }).findings).toEqual([]);
		expect(auditTest262({ reports: shards(runRows(), 2), baseline }).findings).toEqual(
			[],
		);
	});

	it("rejects a negative test credited with the wrong error type or phase", () => {
		for (const actual of [
			{ phase: "parse", error: "ReferenceError" },
			{ phase: "resolution", error: "SyntaxError" },
			{ phase: "completion" },
		] as const)
			expect(
				faults({
					reports: [
						report(
							runRows((rows) =>
								rows.map((entry) =>
									entry.path === "test/negative.js" ? { ...entry, actual } : entry,
								),
							),
						),
					],
				}),
			).toContain("wrong-diagnostic");
	});

	it("rejects a timeout, even of a test the baseline records as failing", () => {
		expect(
			faults({
				reports: [
					report(
						runRows((rows) =>
							rows.map((entry) =>
								entry.path === "test/legacy.js"
									? { ...entry, verdict: "TIMEOUT", layer: "timeout" }
									: entry,
							),
						),
					),
				],
			}),
		).toContain("timeout");
	});

	it("rejects a missing shard", () => {
		const [first, , third] = shards(runRows(), 3);
		expect(faults({ reports: [first!, third!] })).toContain("missing-shard");
	});

	it("rejects a duplicate result within a report and a shard reported twice", () => {
		expect(
			faults({ reports: [report(runRows((rows) => [...rows, rows[0]!]))] }),
		).toContain("duplicate");
		const [first, second] = shards(runRows(), 2);
		expect(faults({ reports: [first!, second!, second!] })).toEqual(
			new Set(["duplicate", "shard-overlap"]),
		);
	});

	it("rejects a previously passing test that is now skipped", () => {
		const skipped = runRows((rows) =>
			rows.map((entry) =>
				entry.path === "test/a.js"
					? row("test/a.js", entry.strictness, "SKIPPED")
					: entry,
			),
		);
		expect(faults({ reports: [report(skipped)] })).toContain("skipped-pass");
	});

	it("rejects a variant the reference executed that is now skipped, though the file still passes", () => {
		const skipped = runRows((rows) =>
			rows.map((entry) =>
				entry.path === "test/a.js" && entry.strictness === "sloppy"
					? row("test/a.js", "sloppy", "SKIPPED")
					: entry,
			),
		);
		const reference = new Map(
			runRows().map(({ path, strictness, verdict }) => [
				test262ReferenceKey(path, strictness),
				verdict,
			]),
		);
		expect(faults({ reports: [report(skipped)] })).toEqual(new Set());
		expect(faults({ reports: [report(skipped)], reference })).toEqual(
			new Set(["skipped-pass"]),
		);
	});

	it.each([
		["UNKNOWN", "unknown"],
		["NOT_RUN", "aborted"],
		["HARNESS_ERROR", "harness-error"],
	] as const)("rejects a %s key", (verdict, fault) => {
		expect(
			faults({
				reports: [
					report(
						runRows((rows) =>
							rows.map((entry, index) => (index === 0 ? { ...entry, verdict } : entry)),
						),
					),
				],
			}),
		).toContain(fault);
	});

	it("rejects a selected file without its second variant", () => {
		expect(faults({ reports: [report(runRows((rows) => rows.slice(1)))] })).toContain(
			"missing-key",
		);
	});

	it("rejects shards built from different frozen inputs", () => {
		const [first, second] = shards(runRows(), 2);
		const changed = {
			...second!,
			report: {
				...second!.report,
				frozen: { ...frozen, compiler: { identity: "another-compiler" } },
			},
		};
		expect(faults({ reports: [first!, changed] })).toContain("frozen");
	});

	it("exits nonzero from the command line and names the fault", () => {
		const directory = mkdtempSync(path.join(os.tmpdir(), "mal-test262-audit-"));
		onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
		const baselineText = JSON.stringify({
			sha: "pinned-revision",
			summary: {},
			results: baseline,
		});
		writeFileSync(path.join(directory, "baseline.json"), baselineText);
		const write = (name: string, rows: ReadonlyArray<Test262Row>) => {
			const inventory = serializeTest262Inventory(rows);
			writeFileSync(path.join(directory, `${name}.jsonl`), inventory.text);
			const { report: combined } = report(rows);
			writeFileSync(
				path.join(directory, `${name}.json`),
				JSON.stringify({
					...combined,
					baseline: {
						path: "baseline.json",
						digest: createHash("sha256").update(baselineText).digest("hex"),
					},
					inventory: { ...combined.inventory, file: `${name}.jsonl` },
				}),
			);
			return path.join(directory, `${name}.json`);
		};
		const audit = (file: string) =>
			spawnSync(
				process.execPath,
				[
					"scripts/test262-audit.ts",
					"--baseline",
					path.join(directory, "baseline.json"),
					file,
				],
				{ encoding: "utf8" },
			);
		const clean = audit(write("clean", runRows()));
		expect(clean.stdout).toContain('"passed":true');
		expect(clean.status).toBe(0);
		const timedOut = audit(
			write(
				"timed-out",
				runRows((rows) =>
					rows.map((entry, index) =>
						index === 0 ? { ...entry, verdict: "TIMEOUT", layer: "timeout" } : entry,
					),
				),
			),
		);
		expect(timedOut.status).toBe(1);
		expect(timedOut.stdout).toContain("timeout:");
	});
});
