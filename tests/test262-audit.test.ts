import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { summarizeTest262Report } from "../scripts/test262-ci.ts";
import { mergeTest262ShardReports } from "../scripts/test262-merge.ts";
import { auditTest262 } from "../src/test262/audit.ts";
import type { Test262AuditInput } from "../src/test262/audit.ts";
import { serializeTest262Inventory, test262Key } from "../src/test262/inventory.ts";
import type { Test262Row } from "../src/test262/inventory.ts";
import { planTest262 } from "../src/test262/plan.ts";
import type { Test262Variant } from "../src/test262/policy.ts";
import { buildTest262Reports } from "../src/test262/report.ts";
import type { Test262FrozenInputs } from "../src/test262/report.ts";
import type {
	Test262Frontmatter,
	Test262Output,
	Test262Result,
} from "../src/test262/types.ts";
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
/** The pinned corpus, in its own order. */
const corpus: Record<string, Test262Frontmatter> = {
	"test/a.js": {},
	"test/legacy.js": {},
	"test/negative.js": { negative: { phase: "parse", type: "SyntaxError" } },
	"test/only-strict.js": { flags: ["onlyStrict"] },
};

function plan(options: { shards?: number; corpus?: string; files?: typeof corpus } = {}) {
	return planTest262(
		Object.entries(options.files ?? corpus).map(([path, frontmatter]) => ({
			path,
			frontmatter,
		})),
		{
			dimensions: { ...dimensions, corpus: options.corpus ?? dimensions.corpus },
			shards: options.shards ?? 1,
		},
	);
}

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

/** A report whose counts, folds and digest all follow from `rows`, faults included. */
function report(
	rows: ReadonlyArray<Test262Row>,
	shard?: { index: number; count: number },
	dispatched = plan({ shards: shard?.count ?? 1, corpus: rows[0]!.corpus }),
): Test262AuditInput["reports"][number] {
	const inventory = serializeTest262Inventory(rows);
	const { combined } = buildTest262Reports({
		...dimensions,
		rows,
		previous: baseline,
		plan: dispatched.identity,
		...(shard === undefined ? {} : { shard }),
		code: { compiledFiles: 0, functionCount: 0, instructionCount: 0 },
		inventory: { file: "inventory.jsonl", digest: inventory.digest, rows: rows.length },
		frozen: { ...frozen, corpus: { ...frozen.corpus, revision: rows[0]!.corpus } },
		runtimeOutlierThresholdMs: 5000,
	});
	return { report: combined, rows };
}

/** The interleaved shards of a run, as `--shard i/count` selects them. */
function shards(rows: ReadonlyArray<Test262Row>, count: number) {
	const files = Object.keys(corpus);
	return Array.from({ length: count }, (_, index) =>
		report(
			rows.filter(({ path }) => files.indexOf(path) % count === index),
			{ index: index + 1, count },
		),
	);
}

function faults(input: Partial<Test262AuditInput> & Pick<Test262AuditInput, "reports">) {
	const { findings } = auditTest262({
		baseline,
		plan: plan({ shards: input.reports[0]!.report.shard?.count ?? 1 }),
		...input,
	});
	return new Set(findings.map(({ fault }) => fault));
}

/** The run's rows with one key replaced. */
function changed(path: string, strictness: Test262Variant, fields: Partial<Test262Row>) {
	return runRows((rows) =>
		rows.map((entry) =>
			entry.path === path && entry.strictness === strictness
				? { ...entry, ...fields }
				: entry,
		),
	);
}

function legacyPass(fields: Partial<Test262Row>) {
	return runRows((rows) =>
		rows.map((entry) =>
			entry.path === "test/legacy.js"
				? row(entry.path, entry.strictness, "PASSED", fields)
				: entry,
		),
	);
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
			selectedTests: Object.keys(corpus).length,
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
	it.each(["regressions", "improvements"] as const)(
		"rejects omitted %s from a complete report even when its folds are correct",
		(kind) => {
			const rows = runRows((entries) =>
				entries.map((entry) =>
					entry.path === "test/a.js"
						? row(entry.path, entry.strictness, "FAILED", failed("runtime", "SC03"))
						: entry.path === "test/legacy.js"
							? row(entry.path, entry.strictness, "PASSED")
							: entry,
				),
			);
			const complete = report(rows);
			expect(faults({ reports: [complete] })).toEqual(new Set());
			expect(
				faults({
					reports: [{ ...complete, report: { ...complete.report, [kind]: [] } }],
				}),
			).toEqual(new Set(["transitions"]));
		},
	);

	it.each(["regressions", "improvements"] as const)(
		"rejects spurious %s from a shard even when its folds are correct",
		(kind) => {
			const [first, second] = shards(runRows(), 2);
			expect(
				faults({
					reports: [
						{ ...first!, report: { ...first!.report, [kind]: ["test/a.js"] } },
						second!,
					],
				}),
			).toEqual(new Set(["transitions"]));
		},
	);
	it.each([{ regressions: "" }, { regressions: null }, { regressions: [0] }])(
		"rejects malformed transition lists %j",
		({ regressions }) => {
			const clean = report(runRows());
			const malformed = JSON.parse(
				JSON.stringify({ ...clean.report, regressions }),
			) as typeof clean.report;
			expect(faults({ reports: [{ ...clean, report: malformed }] })).toEqual(
				new Set(["transitions"]),
			);
		},
	);

	it("accepts a complete run, alone or as interleaved shards", () => {
		expect(faults({ reports: [report(runRows())] })).toEqual(new Set());
		expect(faults({ reports: shards(runRows(), 2) })).toEqual(new Set());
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

	it.each([
		{ actual: { phase: "completion", error: "TypeError" } },
		{ exitCode: 1 },
		{ actual: { phase: "completion", async: "failed" } },
	] satisfies ReadonlyArray<Partial<Test262Row>>)(
		"rejects an improvement with contradictory completion evidence %j",
		(fields) => {
			expect(faults({ reports: [report(legacyPass(fields))] })).toEqual(
				new Set(["wrong-diagnostic"]),
			);
		},
	);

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
			new Set(["duplicate"]),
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

	it("rejects a skip the plan does not contain, though the file still passes", () => {
		const skipped = changed("test/a.js", "sloppy", {
			...row("test/a.js", "sloppy", "SKIPPED"),
			actual: undefined,
		});
		expect(faults({ reports: [report(skipped)] })).toEqual(new Set(["unplanned-skip"]));
	});

	it("rejects a script test that ran as a module", () => {
		const switched = changed("test/a.js", "strict", {
			goal: "module",
			key: test262Key(dimensions, "test/a.js", "strict", "module"),
		});
		expect(faults({ reports: [report(switched)] })).toEqual(
			new Set(["unplanned-key", "missing-key"]),
		);
	});

	it("rejects a pass against an expectation the test does not have", () => {
		const weakened = changed("test/negative.js", "strict", {
			expected: COMPLETION,
			actual: { phase: "completion" },
		});
		expect(faults({ reports: [report(weakened)] })).toEqual(
			new Set(["expectation", "wrong-diagnostic"]),
		);
	});

	it("rejects a run dispatched from a smaller selection than the audit expects", () => {
		const { "test/legacy.js": _omitted, ...rest } = corpus;
		const smaller = report(
			runRows((rows) => rows.filter(({ path }) => path !== "test/legacy.js")),
			undefined,
			plan({ files: rest }),
		);
		expect(faults({ reports: [smaller] })).toEqual(new Set(["plan", "missing-key"]));
	});

	it("rejects a file reported by another shard than planned", () => {
		const [first, second] = shards(runRows(), 2);
		const moved = [...second!.rows, ...first!.rows.slice(0, 2)];
		expect(
			faults({
				reports: [
					report(first!.rows.slice(2), first!.report.shard),
					report(moved, second!.report.shard),
				],
			}),
		).toEqual(new Set(["wrong-shard", "missing-key"]));
	});

	it("holds a changed plan to what an earlier run executed", () => {
		const reference = runRows();
		const audit = (frontmatter: Test262Frontmatter, rows: Array<Test262Row>) => {
			const planned = plan({ files: { ...corpus, "test/a.js": frontmatter } });
			return faults({
				reports: [report(rows, undefined, planned)],
				plan: planned,
				reference,
			});
		};
		expect(
			audit(
				{ flags: ["onlyStrict"] },
				changed("test/a.js", "sloppy", {
					...row("test/a.js", "sloppy", "SKIPPED"),
					actual: undefined,
				}),
			),
		).toEqual(new Set(["skipped-pass"]));
		expect(
			audit(
				{ flags: ["module"] },
				runRows((rows) =>
					rows.map((entry) =>
						entry.path === "test/a.js"
							? {
									...(entry.strictness === "strict"
										? entry
										: row("test/a.js", "sloppy", "SKIPPED")),
									goal: "module",
									key: test262Key(dimensions, "test/a.js", entry.strictness, "module"),
								}
							: entry,
					),
				),
			),
		).toEqual(new Set(["changed-goal", "skipped-pass"]));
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

	it("checks a report against the pinned corpus from the command line", () => {
		const directory = mkdtempSync(path.join(os.tmpdir(), "mal-test262-audit-"));
		onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
		const revision = publishCorpus(path.join(directory, "v1", "test262-corpora"));
		const baselineText = JSON.stringify({
			sha: revision,
			summary: {},
			results: baseline,
		});
		writeFileSync(path.join(directory, "baseline.json"), baselineText);
		const audit = (
			name: string,
			rows: ReadonlyArray<Test262Row>,
			updateInventory = (text: string) => text,
			reference?: string,
		) => {
			const pinned = rows.map((entry) => ({
				...entry,
				corpus: revision,
				key: test262Key(
					{ ...dimensions, corpus: revision },
					entry.path,
					entry.strictness,
					entry.goal,
				),
			}));
			const inventory = updateInventory(serializeTest262Inventory(pinned).text);
			writeFileSync(path.join(directory, `${name}.jsonl`), inventory);
			const { report: combined } = report(pinned);
			const file = path.join(directory, `${name}.json`);
			writeFileSync(
				file,
				JSON.stringify({
					...combined,
					baseline: {
						path: "baseline.json",
						digest: createHash("sha256").update(baselineText).digest("hex"),
					},
					inventory: {
						...combined.inventory,
						file: `${name}.jsonl`,
						digest: createHash("sha256").update(inventory).digest("hex"),
					},
				}),
			);
			const output = path.join(directory, `${name}-audit.json`);
			const result = spawnSync(
				process.execPath,
				[
					"scripts/test262-audit.ts",
					"--corpus",
					revision,
					"--baseline",
					path.join(directory, "baseline.json"),
					...(reference === undefined ? [] : ["--reference", reference]),
					"--output",
					output,
					file,
				],
				{
					encoding: "utf8",
					env: { ...process.env, MALIGATOR_CACHE_DIR: directory },
				},
			);
			return { result, output };
		};
		const reference = path.join(directory, "reference.jsonl");
		writeFileSync(
			reference,
			runRows()
				.map(({ path, strictness, goal, verdict }) =>
					JSON.stringify({ path, strictness, goal, verdict }),
				)
				.join("\n"),
		);
		const clean = audit("clean", runRows(), undefined, reference);
		expect(clean.result.status, clean.result.stderr).toBe(0);
		expect(JSON.parse(readFileSync(clean.output, "utf8"))).toMatchObject({
			passed: true,
		});
		const skipped = audit(
			"skipped",
			changed("test/a.js", "sloppy", {
				...row("test/a.js", "sloppy", "SKIPPED"),
				actual: undefined,
			}),
		);
		expect(skipped.result.status, skipped.result.stderr).toBe(1);
		const verdict = JSON.parse(readFileSync(skipped.output, "utf8")) as {
			passed: boolean;
			faults: Record<string, number>;
		};
		expect(verdict.passed).toBe(false);
		expect(verdict.faults["unplanned-skip"]).toBeGreaterThan(0);
		const missing = audit("missing", runRows(), (text) => `\nnull\n${text}`);
		expect(missing.result.status).toBe(1);
		expect(missing.result.stderr).toContain("missing.jsonl:2: invalid inventory row");
		const invalid = audit("bad-verdict", runRows(), (text) =>
			text.replace('"verdict":"PASSED"', '"verdict":"INVENTED"'),
		);
		expect(invalid.result.status).toBe(1);
		expect(invalid.result.stderr).toContain("bad-verdict.jsonl:1: invalid inventory row");
		const failedExit = audit("failed-exit", legacyPass({ exitCode: 1 }));
		expect(failedExit.result.status).toBe(1);
		expect(failedExit.result.stdout).toMatch(
			/wrong-diagnostic: .*test\/legacy\.js.*\(exit 1\)/,
		);
	});
});

/** Commits `corpus` as a pinned checkout below `directory` and returns its revision. */
function publishCorpus(directory: string): string {
	const checkout = path.join(directory, "checkout");
	for (const [file, { flags, negative }] of Object.entries(corpus)) {
		mkdirSync(path.dirname(path.join(checkout, file)), { recursive: true });
		writeFileSync(
			path.join(checkout, file),
			[
				"/*---",
				`description: ${file}`,
				...(flags === undefined ? [] : [`flags: [${flags.join(", ")}]`]),
				...(negative === undefined
					? []
					: ["negative:", `  phase: ${negative.phase}`, `  type: ${negative.type}`]),
				"---*/",
			].join("\n"),
		);
	}
	const git = (...args: Array<string>) =>
		execFileSync("git", ["-c", "commit.gpgsign=false", ...args], {
			cwd: checkout,
			encoding: "utf8",
		}).trim();
	git("init", "--quiet", "--object-format=sha1");
	git("add", ".");
	git(
		"-c",
		"user.name=Test",
		"-c",
		"user.email=test@localhost",
		"commit",
		"--quiet",
		"--message=corpus",
	);
	const revision = git("rev-parse", "HEAD");
	renameSync(checkout, path.join(directory, revision));
	return revision;
}
