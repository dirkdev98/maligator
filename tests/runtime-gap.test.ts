import { execFileSync, spawnSync } from "node:child_process";
import {
	existsSync,
	mkdtempSync,
	mkdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { PerformanceProcessInterruptedError } from "../scripts/performance-process.ts";
import { loadRuntimeGapCatalog } from "../scripts/runtime-gap-catalog.ts";
import {
	RUNTIME_GAP_EXPERIMENTS,
	runExperimentCommand,
} from "../scripts/runtime-gap-experiment.ts";
import {
	assertRuntimeGapParity,
	calibrationScaleTimeoutCap,
	captureOptionalResource,
	parseGcStats,
	parseKernelOutput,
	RuntimeGapParityError,
	summarizeRuntimeGapCategories,
} from "../scripts/runtime-gap.ts";
import type {
	CompilerHostGapKernelResult,
	KernelOutput,
} from "../scripts/runtime-gap.ts";
import { cleanTestEnvironment } from "../scripts/test-environment.ts";

const catalog = loadRuntimeGapCatalog();
const fixturePaths = new Map(
	catalog.cases.map(({ id, fixturePath }) => [id, fixturePath]),
);

async function experimentPlan(...args: Array<string>): Promise<unknown> {
	const log = vi.spyOn(console, "log").mockImplementation(() => {});
	try {
		await runExperimentCommand([...args, "--plan=json"]);
		expect(log).toHaveBeenCalledTimes(1);
		const output: unknown = log.mock.calls[0]?.[0];
		if (typeof output !== "string") throw new Error("expected a JSON plan");
		return JSON.parse(output);
	} finally {
		log.mockRestore();
	}
}

function runExperimentCli(...args: Array<string>) {
	return spawnSync(process.execPath, ["scripts/performance.ts", "experiment", ...args], {
		encoding: "utf8",
		env: cleanTestEnvironment({ MAL_PERFORMANCE_CANONICAL: "1" }),
	});
}

function fixtureOutput(id: string): {
	readonly id: string;
	readonly operations: number;
	readonly checksum: number;
} {
	const fixturePath = fixturePaths.get(id);
	if (fixturePath === undefined) throw new Error(`unknown runtime-gap case: ${id}`);
	const parsed: unknown = JSON.parse(
		// Checksum parity needs one warmup, not the five blocks used for timing samples.
		execFileSync(process.execPath, [fixturePath, "1", "1"], {
			encoding: "utf8",
		}),
	);
	if (typeof parsed !== "object" || parsed === null) {
		throw new Error("runtime-gap case produced an invalid report");
	}
	return parsed as {
		readonly id: string;
		readonly operations: number;
		readonly checksum: number;
	};
}

describe("runtime-gap case catalog", () => {
	it("accounts for every warmup block when capping calibration scale", () => {
		expect(calibrationScaleTimeoutCap(60_000, 1_000, 5)).toBe(25);
		expect(calibrationScaleTimeoutCap(60_000, 10_000, 5)).toBe(1);
	});

	it("keeps generated operation microcases current", () => {
		execFileSync(
			process.execPath,
			["scripts/generate-runtime-gap-microcases.mts", "--check"],
			{ stdio: "pipe" },
		);
	});

	it("finds the result record when V8 emits a trailing GC trace", () => {
		const record = JSON.stringify({
			schema: 2,
			workload: "runtime-gap-case-v2",
			id: "allocation-case",
			operations: 10,
			checksum: 42,
			elapsedMs: 3,
			measurementStartMs: 100,
			measurementEndMs: 103,
			warmupMs: [1, 1],
		});
		const trace = '[1:0:0] 104 ms: GC: {"pause":0.2,"gc":"s"}';

		expect(parseKernelOutput(`${record}\n${trace}`).checksum).toBe(42);
	});

	it("retains the final GC snapshot with exact zero and decimal counters", () => {
		const stderr = [
			"unrelated diagnostic",
			"[gc-stats] collections=1 total_ms=2.5 max_pause_ms=2.0 worker_cpu_ms=1.5",
			"[gc-stats] collections=2 total_ms=4.25 max_pause_ms=3.0 worker_cpu_ms=0 sync_backstop=1",
			"Maximum resident set size (kbytes): 1024",
		].join("\n");
		expect(parseGcStats(stderr)).toEqual({
			collections: 2,
			total_ms: 4.25,
			max_pause_ms: 3,
			worker_cpu_ms: 0,
			sync_backstop: 1,
		});
		expect(parseGcStats("[other-gc-stats] collections=3\n")).toBeUndefined();
	});

	it("plans the explicit bounded quick suite without writing reports", () => {
		const directory = mkdtempSync(path.join(os.tmpdir(), "mal-runtime-gap-plan-"));
		const output = path.join(directory, "report.json");
		const markdown = path.join(directory, "report.md");
		try {
			const plan = JSON.parse(
				execFileSync(
					process.execPath,
					[
						"scripts/performance.ts",
						"gap",
						"--output",
						output,
						"--markdown",
						markdown,
						"--plan=json",
					],
					{ encoding: "utf8" },
				),
			) as {
				readonly preset: string;
				readonly samples: number;
				readonly targetNodeMs: number;
				readonly cases: ReadonlyArray<{
					readonly id: string;
					readonly suite: string;
				}>;
			};
			expect(plan).toMatchObject({
				preset: "quick",
				samples: 3,
				targetNodeMs: 20,
			});
			expect(plan.cases.map(({ id }) => id)).toEqual(catalog.presets.quick);
			expect(plan.cases.every(({ suite }) => suite === "runtime")).toBe(true);
			expect(existsSync(output)).toBe(false);
			expect(existsSync(markdown)).toBe(false);
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	});

	it("plans an owner selection without implicitly restricting it to the quick preset", () => {
		const owner = catalog.cases.find((entry) => entry.suite === "compiler")!.owner;
		const plan = JSON.parse(
			execFileSync(
				process.execPath,
				["scripts/performance.ts", "gap", "--owner", owner, "--plan=json"],
				{ encoding: "utf8" },
			),
		) as {
			readonly preset: string | null;
			readonly cases: ReadonlyArray<{
				readonly id: string;
				readonly owner: string;
			}>;
		};
		expect(plan.preset).toBeNull();
		expect(plan.cases.map(({ id }) => id)).toEqual(
			catalog.cases.filter((entry) => entry.owner === owner).map(({ id }) => id),
		);
	});

	it.each(["iteration", "split-cursor"])(
		"keeps prepared string %s rope and flat controls matched",
		(operation) => {
			const rope = fixtureOutput(`string-rope-${operation}`);
			const flat = fixtureOutput(`string-flat-${operation}`);
			expect(flat).toMatchObject({
				operations: rope.operations,
				checksum: rope.checksum,
			});
		},
	);

	it.each(["hit", "miss"])("keeps Map %s key-kind probes matched", (outcome) => {
		const objectKey = fixtureOutput(`map-get-${outcome}-4096-selected`);
		for (const kind of ["int", "string", "symbol"]) {
			expect(fixtureOutput(`map-get-${outcome}-4096-selected-${kind}-key`)).toMatchObject(
				{
					operations: objectKey.operations,
					checksum: objectKey.checksum,
				},
			);
		}
	});

	it.each([
		"array-includes-int32-miss-long",
		"array-includes-int32-hit-short",
		"array-index-of-int32-hit-short",
		"array-last-index-of-int32-hit-short",
		"array-includes-mixed-number-hit",
		"array-includes-signed-zero",
		"array-includes-nan",
	])("keeps %s work and checksums deterministic", (id) => {
		const first = fixtureOutput(id);
		const second = fixtureOutput(id);
		expect(second.id).toBe(first.id);
		expect(second.operations).toBe(first.operations);
		expect(second.checksum).toBe(first.checksum);
		expect(first.operations).toBeGreaterThan(0);
	});

	it("records a configurable sequence of warmup blocks", () => {
		const descriptor = catalog.cases.find(({ id }) => id === "pair-indexed-control")!;
		const output = JSON.parse(
			execFileSync(process.execPath, [descriptor.fixturePath, "1", "5"], {
				encoding: "utf8",
			}),
		) as { readonly warmupMs: ReadonlyArray<number> };
		expect(output.warmupMs).toHaveLength(5);
	});

	it("excludes verification work from native allocation snapshots", () => {
		const directory = mkdtempSync(path.join(os.tmpdir(), "mal-runtime-gap-runner-"));
		const fixture = path.join(directory, "allocation-snapshot.mjs");
		const runner = pathToFileURL(path.resolve("bench/runtime-gap/case-runner.mjs")).href;
		try {
			writeFileSync(
				fixture,
				`import { runRuntimeGapCase } from ${JSON.stringify(runner)};
let allocated = 0;
globalThis.__mal_gc_allocated_bytes = () => allocated;
function run(scale) {
	allocated += 10 * scale;
	return { checksum: scale, operations: scale };
}
function verify() {
	allocated += 1_000;
}
runRuntimeGapCase("allocation-snapshot", run, verify);
`,
			);
			const output = JSON.parse(
				execFileSync(process.execPath, [fixture, "1", "1"], {
					encoding: "utf8",
				}),
			) as { readonly allocatedBytes: number };
			expect(output.allocatedBytes).toBe(10);
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	});

	it.each([
		["method-name-collision", "method-name-unrelated-control"],
		[
			"private-field-construction-numeric-private-initializer-32",
			"private-field-construction-numeric-public-initializer-32",
		],
		[
			"fresh-captured-callback-reporting-fresh",
			"fresh-captured-callback-reporting-reused",
		],
		["shared-mutable-capture-lexical-64", "shared-mutable-capture-object-64"],
		[
			"try-finally-call-no-throw-disabled-finally",
			"try-finally-call-no-throw-disabled-control",
		],
		["short-every-captured-16-last-mismatch", "short-every-indexed-16-last-mismatch"],
		["conditional-empty-spread-spread-mixed", "conditional-empty-spread-control-mixed"],
		[
			"spread-computed-update-construct-16-new-frozen-spread",
			"spread-computed-update-construct-16-new-frozen-clone-assign",
		],
		["frozen-array-copy-spread-frozen-32", "frozen-array-copy-spread-mutable-32"],
		["object-entries-small-entries-32", "object-entries-small-keys-32"],
		[
			"object-from-entries-small-builtin-repeated-32",
			"object-from-entries-small-indexed-repeated-32",
		],
		[
			"indirect-typed-array-construction-indirect-multiple-64",
			"indirect-typed-array-construction-direct-64",
		],
		["tiny-splice-extract-splice-8-last", "tiny-splice-extract-indexed-8-last"],
		["short-flatmap-flatmap-16-mixed", "short-flatmap-indexed-16-mixed"],
		["private-field-read-32-last-known", "public-field-read-32-last-known"],
		["private-field-read-32-last-selected", "public-field-read-32-last-selected"],
		["private-method-call-known", "public-method-call-known"],
		["private-method-call-selected", "public-method-call-selected"],
		["weakmap-get-hit-256-known", "map-get-hit-256-known"],
		["weakmap-get-hit-256-selected", "map-get-hit-256-selected"],
		["weakmap-get-miss-256-known", "map-get-miss-256-known"],
		["weakmap-get-miss-256-selected", "map-get-miss-256-selected"],
		["map-get-set-interleaved", "map-get-set-adjacent"],
		["pair-destructure", "pair-indexed-control"],
		["array-at-negative-known", "array-last-index-control-known"],
		["array-at-negative-selected", "array-last-index-control-selected"],
		["typed-array-at-negative-known", "typed-array-last-index-control-known"],
		["typed-array-at-negative-selected", "typed-array-last-index-control-selected"],
	])("keeps %s matched to %s", (target, control) => {
		const targetOutput = fixtureOutput(target);
		const controlOutput = fixtureOutput(control);
		expect(targetOutput.operations).toBe(controlOutput.operations);
		expect(targetOutput.checksum).toBe(controlOutput.checksum);
	});

	it.each([
		"map-operations",
		"memory-versions",
		"array-map",
		"holey-array-traversal",
		"json-stringify-shape-mutation",
		"generator-iterator-semantics",
		"url-parsing",
	])("keeps %s work and checksums deterministic", (id) => {
		const first = fixtureOutput(id);
		const second = fixtureOutput(id);
		expect(second.id).toBe(first.id);
		expect(second.operations).toBe(first.operations);
		expect(second.checksum).toBe(first.checksum);
		expect(first.operations).toBeGreaterThan(0);
	});

	it("keeps rest probes matched to their controls", () => {
		const fixed = fixtureOutput("fixed-arity-parameters");
		const scalarized = fixtureOutput("rest-parameters");
		const dynamic = fixtureOutput("dynamic-rest-parameters");
		expect(scalarized).toMatchObject({
			operations: fixed.operations,
			checksum: fixed.checksum,
		});
		expect(dynamic).toMatchObject({
			operations: fixed.operations,
			checksum: fixed.checksum,
		});

		const length = fixtureOutput("rest-length-parameters");
		const lengthControl = fixtureOutput("fixed-arity-length-control");
		const prefixedLength = fixtureOutput("prefixed-rest-length-parameters");
		expect(length).toMatchObject({
			operations: lengthControl.operations,
			checksum: lengthControl.checksum,
		});
		expect(prefixedLength).toMatchObject({
			operations: length.operations,
			checksum: length.checksum,
		});

		const bounded = fixtureOutput("bounded-rest-selection");
		const boundedControl = fixtureOutput("bounded-fixed-selection-control");
		expect(bounded).toMatchObject({
			operations: boundedControl.operations,
			checksum: boundedControl.checksum,
		});
		const fourWayBounded = fixtureOutput("four-way-bounded-rest-selection");
		const fourWayBoundedControl = fixtureOutput(
			"four-way-bounded-fixed-selection-control",
		);
		expect(fourWayBounded).toMatchObject({
			operations: fourWayBoundedControl.operations,
			checksum: fourWayBoundedControl.checksum,
		});

		const materialized = fixtureOutput("materialized-rest-parameters");
		const arrayControl = fixtureOutput("materialized-array-control");
		expect(materialized).toMatchObject({
			operations: arrayControl.operations,
			checksum: arrayControl.checksum,
		});

		const batched = fixtureOutput("batched-rest-reduction");
		const batchedCached = fixtureOutput("batched-rest-reduction-cached-length");
		const batchedControl = fixtureOutput("batched-array-reduction-control");
		expect(batched).toMatchObject({
			operations: batchedControl.operations,
			checksum: batchedControl.checksum,
		});
		expect(batchedCached).toMatchObject({
			operations: batched.operations,
			checksum: batched.checksum,
		});
	});

	it("keeps holey traversal probes matched to stored-zero controls", () => {
		const holey = fixtureOutput("matched-holey-array-traversal");
		const storedZero = fixtureOutput("matched-stored-zero-array-traversal");
		expect(holey).toMatchObject({
			operations: storedZero.operations,
			checksum: storedZero.checksum,
		});

		const holeyUndefined = fixtureOutput("holey-array-undefined-check");
		const storedZeroUndefined = fixtureOutput(
			"stored-zero-array-undefined-check-control",
		);
		expect(holeyUndefined.operations).toBe(storedZeroUndefined.operations);
		expect(holeyUndefined.checksum).toBeGreaterThan(0);
		expect(storedZeroUndefined.checksum).toBe(0);

		const holeyMembership = fixtureOutput("holey-array-membership");
		const storedZeroMembership = fixtureOutput("stored-zero-array-membership-control");
		expect(holeyMembership.operations).toBe(storedZeroMembership.operations);
		expect(holeyMembership.checksum).toBeGreaterThan(0);
		expect(storedZeroMembership.checksum).toBe(0);
	});

	it("keeps trailing-hole indexOf matched to its stored-zero control", () => {
		const trailingHoles = fixtureOutput("trailing-hole-index-of");
		const storedZero = fixtureOutput("stored-zero-index-of-control");
		expect(trailingHoles).toMatchObject({
			operations: storedZero.operations,
			checksum: storedZero.checksum,
		});
	});

	it("summarizes category ratios without implying workload attribution", () => {
		const makeResult = (
			category: CompilerHostGapKernelResult["category"],
			ratio: number,
		): CompilerHostGapKernelResult =>
			({ category, ratio }) as CompilerHostGapKernelResult;
		const summaries = summarizeRuntimeGapCategories([
			makeResult("allocation-gc", 30),
			makeResult("allocation-gc", 10),
			makeResult("compiler-algorithms", 20),
		]);
		expect(summaries["allocation-gc"]).toEqual({
			cases: 2,
			medianRatio: 20,
			minimumRatio: 10,
			maximumRatio: 30,
		});
		expect(summaries["compiler-algorithms"]).toEqual({
			cases: 1,
			medianRatio: 20,
			minimumRatio: 20,
			maximumRatio: 20,
		});
	});

	it("retains timing when an optional resource probe is unavailable", async () => {
		expect(
			await captureOptionalResource(() => {
				throw new Error("resource tool unavailable");
			}),
		).toEqual({ resourceFailure: "resource tool unavailable" });
		await expect(
			captureOptionalResource(() => {
				throw new RuntimeGapParityError("work differs");
			}),
		).rejects.toThrow(RuntimeGapParityError);
		await expect(
			captureOptionalResource(() => {
				throw new PerformanceProcessInterruptedError("SIGTERM");
			}),
		).rejects.toThrow(PerformanceProcessInterruptedError);
	});

	it("rejects checksum changes in any measured pass", () => {
		const reference = {
			schema: 2,
			workload: "runtime-gap-case-v2",
			id: "case",
			scale: 1,
			operations: 10,
			checksum: 20,
			elapsedMs: 1,
			measurementStartMs: 1,
			measurementEndMs: 2,
			warmupMs: [1, 1],
		} satisfies KernelOutput;
		expect(() =>
			assertRuntimeGapParity(reference, { ...reference, checksum: 21 }),
		).toThrow(RuntimeGapParityError);
	});

	it("scaffolds an ignored experiment and plans only its declared closure", () => {
		const id = `unit-experiment-${process.pid}`;
		const directory = path.join(RUNTIME_GAP_EXPERIMENTS, id);
		rmSync(directory, { recursive: true, force: true });
		try {
			const scaffold = runExperimentCli(
				"new",
				id,
				"--from",
				"numeric-scalar-loops",
				"--control",
				"predictable-branches",
			);
			expect(scaffold.status, scaffold.stderr).toBe(0);
			const result = runExperimentCli("run", id, "--preset", "smoke", "--plan=json");
			expect(result.status, result.stderr).toBe(0);
			const plan = JSON.parse(result.stdout) as {
				readonly cases: ReadonlyArray<{ readonly id: string }>;
			};
			expect(plan.cases.map(({ id: caseId }) => caseId).sort()).toEqual(
				[id, "predictable-branches"].sort(),
			);
			expect(existsSync(path.join(directory, "report.json"))).toBe(false);
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	});

	it.each([
		["primordial-regexp-escaped-records", true],
		["primordial-string-normalize-collation", false],
		["primordial-promise-batch-results", false],
		["intl-list-format-reuse", false],
		["intl-relative-time-reuse", false],
		["intl-duration-text", false],
		["intl-number-reuse", false],
	] as const)(
		"clones %s with runnable work and its required features",
		async (sourceId, regexp) => {
			const id = `unit-clone-${sourceId}-${process.pid}`;
			const directory = path.join(RUNTIME_GAP_EXPERIMENTS, id);
			const original = catalog.cases.find(({ id }) => id === sourceId)!;
			try {
				await runExperimentCommand(["new", id, "--from", sourceId]);
				const plan = (await experimentPlan("run", id)) as {
					readonly cases: ReadonlyArray<(typeof catalog.cases)[number]>;
					readonly buildsByCase: Readonly<Record<string, { readonly engine: unknown }>>;
				};
				expect(plan.cases).toHaveLength(1);
				expect(plan.cases[0]).toMatchObject({ id, methods: original.methods });
				expect(plan.cases[0]!.features).toEqual(original.features);
				expect(plan.buildsByCase[id]!.engine).toMatchObject({
					regexp,
					intl: {
						enabled: true,
					},
				});
				const cloned = JSON.parse(
					execFileSync(process.execPath, [path.join(directory, "case.mjs"), "1", "1"], {
						encoding: "utf8",
					}),
				) as KernelOutput;
				const expected = fixtureOutput(sourceId);
				expect(cloned).toMatchObject({
					id,
					operations: expected.operations,
					checksum: expected.checksum,
				});
			} finally {
				rmSync(directory, { recursive: true, force: true });
			}
		},
	);

	it("rejects scratch dependencies outside the transported two-file closure", async () => {
		const id = `unit-experiment-dependency-${process.pid}`;
		const directory = path.join(RUNTIME_GAP_EXPERIMENTS, id);
		rmSync(directory, { recursive: true, force: true });
		try {
			await runExperimentCommand(["new", id]);
			writeFileSync(path.join(directory, "helper.mjs"), "export const value = 1;\n");
			writeFileSync(
				path.join(directory, "case.mjs"),
				'import { value } from "./helper.mjs"; console.log(value);\n',
			);
			const result = runExperimentCli("run", id, "--plan=json");
			expect(result.status, result.stderr).toBe(1);
			expect(result.stderr).toMatch(/only one source file|self-contained/);
			expect(result.stdout).toBe("");
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	});

	it("refuses to promote over an existing catalog case", () => {
		const id = "numeric-scalar-loops";
		const directory = path.join(RUNTIME_GAP_EXPERIMENTS, id);
		const catalogCase = catalog.cases.find((candidate) => candidate.id === id)!;
		const destination = catalogCase.fixturePath;
		const original = readFileSync(destination, "utf8");
		rmSync(directory, { recursive: true, force: true });
		mkdirSync(directory, { recursive: true });
		const { fixturePath: _fixturePath, ...descriptor } = catalogCase;
		writeFileSync(path.join(directory, "case.mjs"), original);
		writeFileSync(
			path.join(directory, "experiment.json"),
			JSON.stringify({
				schema: 1,
				id,
				case: { ...descriptor, fixture: "case.mjs" },
			}),
		);
		try {
			const result = runExperimentCli("promote", id);
			expect(result.status, result.stderr).toBe(1);
			expect(result.stderr).toContain("promotion target already exists");
			expect(result.stdout).toBe("");
			expect(readFileSync(destination, "utf8")).toBe(original);
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	});
});
