import { createHash } from "node:crypto";
import {
	test262Counts,
	test262Fold,
	test262RowsByFile,
	test262Transitions,
} from "./inventory.ts";
import type {
	Test262Counts,
	Test262Dimensions,
	Test262Folded,
	Test262Row,
	Test262Transition,
} from "./inventory.ts";
import type { Test262Variant } from "./policy.ts";
import type { Test262Output } from "./types.ts";

/**
 * Everything a comparison depends on besides the code under test's behavior, so two
 * reports compare only when these agree.
 */
export interface Test262FrozenInputs {
	readonly corpus: { readonly revision: string; readonly tree: string };
	readonly baseline: {
		readonly commit?: string;
		readonly path: string;
		readonly digest: string;
	};
	readonly runner: { readonly revision: string; readonly sourceDigest: string };
	readonly compiler: { readonly identity: string };
	readonly host: {
		readonly platform: string;
		readonly arch: string;
		readonly cpu: string;
		readonly cores: number;
		readonly memoryBytes: number;
		readonly os: string;
		readonly node: string;
	};
	readonly pack: {
		readonly identity: string;
		readonly target: string;
		readonly realms: boolean;
		readonly runtimeCompiler: boolean;
	};
	readonly policy: {
		readonly policy: string;
		readonly product: string;
		readonly compileDeadlineMs: number;
		readonly runDeadlineMs: number;
		readonly workers: number;
		readonly shuffleSeed?: number;
		readonly measure: boolean;
	};
}

/**
 * The frozen inputs two shards of one comparison must share. The host, worker count
 * and execution order may differ: they cannot change a verdict without the audit
 * seeing it.
 */
export function test262ComparableFrozen(frozen: Test262FrozenInputs) {
	const { host: _host, policy, ...shared } = frozen;
	const { workers: _workers, shuffleSeed: _shuffleSeed, ...comparablePolicy } = policy;
	return { ...shared, policy: comparablePolicy };
}

/** The selection before sharding, so shard reports can prove they cover it together. */
export interface Test262Selection {
	readonly files: number;
	readonly digest: string;
}

export interface Test262Shard {
	readonly index: number;
	readonly count: number;
	readonly selectedTests: number;
}

/**
 * The folded report keeps schema 3's fields for the merge, baseline import, CI summary
 * and failure clusters. `transitions`, `regressions` and `improvements` exist only in
 * a complete report: a partial run has no totals to compare.
 */
export interface Test262CombinedReport extends Omit<Test262Dimensions, "corpus"> {
	readonly schemaVersion: 3;
	/** Schema 3 names the corpus by revision and tree; inventory keys use the revision. */
	readonly corpus: Test262FrozenInputs["corpus"];
	readonly baseline: Test262FrozenInputs["baseline"];
	readonly complete: boolean;
	readonly selectedTests: number;
	readonly selection: Test262Selection;
	readonly shard?: Test262Shard;
	readonly summary: Partial<Record<Test262Folded, number>>;
	readonly skips: Record<string, string>;
	readonly code: NonNullable<Test262Output["code"]>;
	readonly counts: Test262Counts;
	readonly regressions?: Array<string>;
	readonly improvements?: Array<string>;
	readonly transitions?: Array<Test262Transition>;
	readonly legacy?: Array<Test262Transition>;
	readonly results: Record<string, Test262Folded>;
	readonly inventory: {
		readonly file: string;
		readonly digest: string;
		readonly rows: number;
	};
	readonly frozen: Test262FrozenInputs;
	readonly timings?: Record<string, unknown>;
}

/** Digest of a set of corpus paths, independent of the order they were listed in. */
export function test262SelectionDigest(paths: Iterable<string>): string {
	const hash = createHash("sha256");
	for (const path of [...paths].sort()) hash.update(path).update("\0");
	return hash.digest("hex");
}

function summarize<T extends string>(values: Iterable<T>): Partial<Record<T, number>> {
	const summary: Partial<Record<T, number>> = {};
	for (const value of values) summary[value] = (summary[value] ?? 0) + 1;
	return summary;
}

/** Normalized diagnostic buckets, retaining samples. */
function failureGroups(rows: ReadonlyArray<Test262Row>) {
	const groups = new Map<
		string,
		{ reason: string; count: number; samples: Array<string> }
	>();
	for (const { path, reason, verdict } of rows) {
		if (reason === undefined || verdict === "PASSED") continue;
		const key = reason
			.split("\n")[0]!
			.replace(/«[^»]*»/g, "«»")
			.replace(/"[^"]*"/g, '"…"')
			.replace(/'[^']*'/g, "'…'")
			.replace(/-?\b(?:0x[0-9a-f]+|\d+(?:\.\d+)?)\b/gi, "N");
		const group = groups.get(key) ?? { reason: key, count: 0, samples: [] };
		group.count++;
		if (group.samples.length < 5) group.samples.push(path);
		groups.set(key, group);
	}
	return [...groups.values()].sort(
		(a, b) => b.count - a.count || a.reason.localeCompare(b.reason),
	);
}

export interface Test262ReportContext extends Omit<Test262Dimensions, "corpus"> {
	readonly rows: ReadonlyArray<Test262Row>;
	readonly previous: Readonly<Test262Output["results"]>;
	readonly selection: Test262Selection;
	readonly shard?: Test262Shard;
	readonly code: NonNullable<Test262Output["code"]>;
	readonly inventory: Test262CombinedReport["inventory"];
	readonly frozen: Test262FrozenInputs;
	readonly runtimeOutlierThresholdMs: number;
	readonly timings?: Record<string, unknown>;
}

/** The combined folded report of sorted rows, and a detailed report per variant. */
export function buildTest262Reports(context: Test262ReportContext): {
	combined: Test262CombinedReport;
	variants: Record<Test262Variant, Record<string, unknown>>;
} {
	const { rows, previous } = context;
	const counts = test262Counts(rows);
	const complete = counts.unknown === 0 && counts.aborted === 0;
	const files = test262RowsByFile(rows);
	const results: Record<string, Test262Folded> = {};
	const skips: Record<string, string> = {};
	for (const [path, fileRows] of files) {
		const folded = test262Fold(fileRows.map(({ verdict }) => verdict));
		results[path] = folded;
		if (folded === "SKIPPED")
			skips[path] = fileRows.map(({ skipReason }) => skipReason ?? "").join("; ");
	}
	const { transitions, legacy } = test262Transitions(files, previous);
	const dimensions = {
		corpus: context.frozen.corpus,
		backend: context.backend,
		mode: context.mode,
		policy: context.policy,
	};
	const combined: Test262CombinedReport = {
		schemaVersion: 3,
		...dimensions,
		baseline: context.frozen.baseline,
		complete,
		selectedTests: files.size,
		selection: context.selection,
		...(context.shard === undefined ? {} : { shard: context.shard }),
		summary: summarize(Object.values(results)),
		skips,
		code: context.code,
		counts,
		...(complete
			? {
					regressions: transitions
						.filter(({ from, to }) => from === "PASSED" && to !== "PASSED")
						.map(({ path }) => path),
					improvements: transitions
						.filter(({ from, to }) => from === "FAILED" && to === "PASSED")
						.map(({ path }) => path),
					transitions,
					legacy,
				}
			: {}),
		results,
		inventory: context.inventory,
		frozen: context.frozen,
		...(context.timings === undefined ? {} : { timings: context.timings }),
	};
	const variant = (strictness: Test262Variant) => {
		const variantRows = rows.filter((row) => row.strictness === strictness);
		const variantCounts = test262Counts(variantRows);
		return {
			schemaVersion: 3,
			...dimensions,
			variant: strictness,
			baseline: context.frozen.baseline,
			complete: variantCounts.unknown === 0 && variantCounts.aborted === 0,
			totalTests: variantRows.length,
			counts: variantCounts,
			summary: variantCounts.verdicts,
			skips: Object.fromEntries(
				variantRows.flatMap(({ path, skipReason }) =>
					skipReason === undefined ? [] : [[path, skipReason]],
				),
			),
			failures: failureGroups(variantRows),
			diagnostics: Object.fromEntries(
				variantRows.flatMap(({ path, reason, verdict }) =>
					reason === undefined || verdict === "PASSED" ? [] : [[path, reason]],
				),
			),
			runtimeOutliers: variantRows.flatMap(({ path, measurements }) =>
				measurements?.runMs !== undefined &&
				measurements.runMs >= context.runtimeOutlierThresholdMs
					? [{ path, runtimeMs: measurements.runMs }]
					: [],
			),
			results: Object.fromEntries(
				variantRows.map(({ path, verdict }) => [path, verdict]),
			),
			frozen: context.frozen,
		};
	};
	return { combined, variants: { strict: variant("strict"), sloppy: variant("sloppy") } };
}
