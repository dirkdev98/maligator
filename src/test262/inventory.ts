import { createHash } from "node:crypto";
import type { Test262Policy, Test262Variant } from "./policy.ts";
import { TEST262_RESULTS } from "./types.ts";
import type { Test262Output, Test262Result } from "./types.ts";
import type { Test262Actual, Test262Expectation, Test262Layer } from "./verdict.ts";

export type Test262Folded = Test262Output["results"][string];
export type Test262Goal = "script" | "module";

/** What every row of one run shares, and part of every key. */
export interface Test262Dimensions {
	readonly corpus: string;
	readonly backend: "compiled" | "native";
	readonly mode: "normal" | "gc-stress";
	readonly policy: Test262Policy;
}

/** An infrastructure fault that earned a case its single rerun. */
export interface Test262Attempt {
	readonly cause: "spawn-error" | "worker-lost" | "external-kill";
	readonly detail: string;
}

export interface Test262Measurements {
	readonly stageMs: number;
	readonly compileMs: number;
	readonly runMs?: number;
	readonly imageBytes?: number;
	readonly families?: {
		readonly total: number;
		readonly emitted: number;
		readonly helper: number;
		readonly helperEmitted: number;
	};
	readonly objectBytes?: number;
	readonly helperObjectBytes?: number;
	/** Functions and operations in the built product, for the report's code totals. */
	readonly code?: { readonly functionCount: number; readonly instructionCount: number };
	/** The executed process's peak resident set, when the run measured resources. */
	readonly peakRssBytes?: number;
}

/**
 * One raw inventory row: a single execution key with the evidence behind its verdict.
 * `previous` is the baseline's folded verdict of the file, since the committed
 * baseline does not record variants.
 */
export interface Test262Row extends Test262Dimensions {
	readonly key: string;
	readonly path: string;
	readonly strictness: Test262Variant;
	readonly goal: Test262Goal;
	readonly verdict: Test262Result;
	readonly previous?: Test262Folded;
	readonly layer?: Test262Layer;
	readonly owner?: string;
	readonly expected: Test262Expectation;
	readonly actual?: Test262Actual;
	readonly reason?: string;
	readonly skipReason?: string;
	readonly diagnostic?: string;
	readonly stderr?: string;
	readonly exitCode?: number;
	readonly reproducer: string;
	readonly nextProof?: string;
	readonly attempts?: ReadonlyArray<Test262Attempt>;
	readonly measurements?: Test262Measurements;
}

export function test262Key(
	dimensions: Test262Dimensions,
	path: string,
	strictness: Test262Variant,
	goal: Test262Goal,
): string {
	return [
		dimensions.corpus,
		path,
		strictness,
		goal,
		dimensions.backend,
		dimensions.mode,
		dimensions.policy,
	].join(":");
}

const STRICTNESS_ORDER: Record<Test262Variant, number> = { strict: 0, sloppy: 1 };

/** Report order: by path, strict before sloppy. Completion order never reaches a report. */
export function compareTest262Rows(
	left: Pick<Test262Row, "path" | "strictness">,
	right: Pick<Test262Row, "path" | "strictness">,
): number {
	if (left.path !== right.path) return left.path < right.path ? -1 : 1;
	return STRICTNESS_ORDER[left.strictness] - STRICTNESS_ORDER[right.strictness];
}

/**
 * Folds a file's variant verdicts: it passes only when every executed variant passes
 * and is skipped only when no variant executed. A verdict without evidence, such as
 * NOT_RUN, folds to FAILED; reports of such runs are never complete.
 */
export function test262Fold(verdicts: Iterable<Test262Result>): Test262Folded {
	let passed = false;
	for (const verdict of verdicts) {
		if (verdict === "PASSED") passed = true;
		else if (verdict !== "SKIPPED") return "FAILED";
	}
	return passed ? "PASSED" : "SKIPPED";
}

/**
 * `eligible` counts every selected key; each lands in exactly one of `executed`,
 * `skipped` (by reason), `unknown` (interrupted twice) and `aborted` (never started).
 */
export interface Test262Counts {
	readonly eligible: number;
	readonly executed: number;
	readonly skipped: Record<string, number>;
	readonly unknown: number;
	readonly aborted: number;
	readonly verdicts: Partial<Record<Test262Result, number>>;
}

export function test262Counts(rows: Iterable<Test262Row>): Test262Counts {
	let eligible = 0;
	let executed = 0;
	let unknown = 0;
	let aborted = 0;
	const skipped: Record<string, number> = {};
	const verdicts: Partial<Record<Test262Result, number>> = {};
	for (const row of rows) {
		eligible++;
		verdicts[row.verdict] = (verdicts[row.verdict] ?? 0) + 1;
		if (row.verdict === "SKIPPED") {
			const reason = row.skipReason ?? "unspecified";
			skipped[reason] = (skipped[reason] ?? 0) + 1;
		} else if (row.verdict === "UNKNOWN") unknown++;
		else if (row.verdict === "NOT_RUN") aborted++;
		else executed++;
	}
	return { eligible, executed, skipped, unknown, aborted, verdicts };
}

/** Rows grouped by file in report order. */
export function test262RowsByFile(
	rows: ReadonlyArray<Test262Row>,
): Map<string, Array<Test262Row>> {
	const files = new Map<string, Array<Test262Row>>();
	for (const row of rows) {
		const group = files.get(row.path);
		if (group === undefined) files.set(row.path, [row]);
		else group.push(row);
	}
	return files;
}

export interface Test262Transition {
	readonly path: string;
	readonly from: Test262Folded | "absent";
	readonly to: Test262Folded;
	/** The first variant row that decides `to`, in report order. */
	readonly strictness?: Test262Variant;
	readonly verdict?: Test262Result;
	readonly layer?: Test262Layer;
	readonly owner?: string;
	readonly reason?: string;
}

function decidingRow(rows: ReadonlyArray<Test262Row>, folded: Test262Folded) {
	return folded === "FAILED"
		? rows.find((row) => row.verdict !== "PASSED" && row.verdict !== "SKIPPED")
		: folded === "SKIPPED"
			? rows[0]
			: undefined;
}

/**
 * Folded changes against the baseline over exactly the selected files, plus the
 * failures the baseline already records, kept apart so legacy failures stay visible
 * without counting as regressions.
 */
export function test262Transitions(
	files: ReadonlyMap<string, ReadonlyArray<Test262Row>>,
	previous: Readonly<Test262Output["results"]>,
): { transitions: Array<Test262Transition>; legacy: Array<Test262Transition> } {
	const transitions: Array<Test262Transition> = [];
	const legacy: Array<Test262Transition> = [];
	for (const [path, rows] of files) {
		const to = test262Fold(rows.map(({ verdict }) => verdict));
		const from = previous[path] ?? "absent";
		if (from === to && to !== "FAILED") continue;
		const row = decidingRow(rows, to);
		const transition: Test262Transition = {
			path,
			from,
			to,
			...(row === undefined
				? {}
				: {
						strictness: row.strictness,
						verdict: row.verdict,
						...(row.layer === undefined ? {} : { layer: row.layer }),
						...(row.owner === undefined ? {} : { owner: row.owner }),
						...(row.reason === undefined
							? row.skipReason === undefined
								? {}
								: { reason: row.skipReason }
							: { reason: row.reason }),
					}),
		};
		(from === to ? legacy : transitions).push(transition);
	}
	return { transitions, legacy };
}

export function test262TransitionKind({ from, to }: Test262Transition): string {
	return `${from} -> ${to}`;
}

/** The serialized inventory: one sorted JSON row per line, and its digest. */
export function serializeTest262Inventory(rows: ReadonlyArray<Test262Row>): {
	text: string;
	digest: string;
} {
	const text = rows.map((row) => `${JSON.stringify(row)}\n`).join("");
	return { text, digest: createHash("sha256").update(text).digest("hex") };
}

export type Test262ReferenceRow = Pick<
	Test262Row,
	"path" | "strictness" | "goal" | "verdict"
>;

const verdicts: ReadonlySet<unknown> = new Set(TEST262_RESULTS);
const expectedPhases: ReadonlySet<unknown> = new Set([
	"parse",
	"resolution",
	"runtime",
	"completion",
]);
const actualPhases: ReadonlySet<unknown> = new Set([
	...expectedPhases,
	"compile",
	"compiled",
	"harness",
]);

function isObject(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function referenceRow(
	row: unknown,
): row is Test262ReferenceRow & Record<string, unknown> {
	return (
		isObject(row) &&
		typeof row.path === "string" &&
		row.path.length > 0 &&
		(row.strictness === "strict" || row.strictness === "sloppy") &&
		(row.goal === "script" || row.goal === "module") &&
		verdicts.has(row.verdict)
	);
}

function reportRow(
	row: Test262ReferenceRow & Record<string, unknown>,
): row is Test262Row & Record<string, unknown> {
	return (
		typeof row.key === "string" &&
		typeof row.corpus === "string" &&
		(row.backend === "compiled" || row.backend === "native") &&
		(row.mode === "normal" || row.mode === "gc-stress") &&
		(row.policy === "complete" || row.policy === "bail") &&
		typeof row.reproducer === "string" &&
		isObject(row.expected) &&
		expectedPhases.has(row.expected.phase) &&
		(row.expected.error === undefined || typeof row.expected.error === "string") &&
		(row.expected.async === undefined || row.expected.async === true) &&
		(row.expected.missingHostFeature === undefined ||
			typeof row.expected.missingHostFeature === "string") &&
		(row.actual === undefined ||
			(isObject(row.actual) &&
				actualPhases.has(row.actual.phase) &&
				(row.actual.error === undefined || typeof row.actual.error === "string") &&
				(row.actual.async === undefined ||
					row.actual.async === "complete" ||
					row.actual.async === "failed" ||
					row.actual.async === "missing"))) &&
		(row.skipReason === undefined || typeof row.skipReason === "string") &&
		(row.reason === undefined || typeof row.reason === "string") &&
		(row.exitCode === undefined || Number.isInteger(row.exitCode))
	);
}

function parseInventory<T>(
	text: string,
	file: string,
	parse: (row: unknown) => row is T,
): Array<T> {
	return text.split("\n").flatMap((line, index) => {
		if (line.trim() === "") return [];
		const location = `${file}:${index + 1}`;
		let row: unknown;
		try {
			row = JSON.parse(line);
		} catch (error) {
			throw new Error(`${location}: invalid inventory JSON`, { cause: error });
		}
		if (!parse(row)) throw new Error(`${location}: invalid inventory row`);
		return [row];
	});
}

export function parseTest262Inventory(text: string, file: string): Array<Test262Row> {
	return parseInventory(
		text,
		file,
		(row): row is Test262Row => referenceRow(row) && reportRow(row),
	);
}

export function parseTest262Reference(
	text: string,
	file: string,
): Array<Test262ReferenceRow> {
	return parseInventory(text, file, referenceRow);
}
