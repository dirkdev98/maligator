import { isDeepStrictEqual } from "node:util";
import { test262Counts, test262Fold, test262RowsByFile } from "./inventory.ts";
import type { Test262Counts, Test262Row } from "./inventory.ts";
import type { Test262Variant } from "./policy.ts";
import { test262ComparableFrozen, test262SelectionDigest } from "./report.ts";
import type { Test262CombinedReport } from "./report.ts";
import type { Test262Output, Test262Result } from "./types.ts";
import { test262PassEvidence } from "./verdict.ts";

export type Test262AuditFault =
	| "incomplete"
	| "inventory"
	| "duplicate"
	| "missing-key"
	| "fold"
	| "counts"
	| "unknown"
	| "aborted"
	| "harness-error"
	| "timeout"
	| "wrong-diagnostic"
	| "skipped-pass"
	| "missing-shard"
	| "shard-overlap"
	| "selection"
	| "frozen";

export interface Test262AuditFinding {
	readonly fault: Test262AuditFault;
	readonly message: string;
	readonly path?: string;
	readonly strictness?: Test262Variant;
}

/**
 * A per-key reference from an earlier accepted run or the frozen selection: either
 * the planned action or the observed verdict.
 */
export type Test262Reference = ReadonlyMap<string, "execute" | "skip" | Test262Result>;

export function test262ReferenceKey(path: string, strictness: Test262Variant): string {
	return `${path}\0${strictness}`;
}

export interface Test262AuditInput {
	readonly reports: ReadonlyArray<{
		readonly report: Test262CombinedReport;
		readonly rows: ReadonlyArray<Test262Row>;
	}>;
	readonly baseline: Readonly<Test262Output["results"]>;
	readonly reference?: Test262Reference;
}

const VARIANTS: ReadonlyArray<Test262Variant> = ["strict", "sloppy"];

/** Verdicts that leave a key without a language verdict an accepted run can rely on. */
const UNACCEPTABLE: Partial<Record<Test262Result, Test262AuditFault>> = {
	UNKNOWN: "unknown",
	NOT_RUN: "aborted",
	HARNESS_ERROR: "harness-error",
	TIMEOUT: "timeout",
};

function auditReport(
	{ report, rows }: Test262AuditInput["reports"][number],
	input: Test262AuditInput,
	findings: Array<Test262AuditFinding>,
): void {
	const label = report.shard
		? `shard ${report.shard.index}/${report.shard.count}`
		: "report";
	const fail = (finding: Test262AuditFinding) => findings.push(finding);
	if (!report.complete)
		fail({ fault: "incomplete", message: `${label} is not a complete run` });
	if (rows.length !== report.inventory.rows)
		fail({
			fault: "inventory",
			message: `${label} lists ${report.inventory.rows} inventory rows; ${rows.length} were read`,
		});
	const seen = new Set<string>();
	for (const row of rows) {
		const where = { path: row.path, strictness: row.strictness };
		if (seen.has(row.key)) {
			fail({
				fault: "duplicate",
				message: `${label} reports ${row.key} more than once`,
				...where,
			});
			continue;
		}
		seen.add(row.key);
		if (
			row.corpus !== report.corpus.revision ||
			row.backend !== report.backend ||
			row.mode !== report.mode ||
			row.policy !== report.policy
		)
			fail({
				fault: "inventory",
				message: `${row.key} has other dimensions than ${label}`,
				...where,
			});
		const unacceptable = UNACCEPTABLE[row.verdict];
		if (unacceptable !== undefined)
			fail({
				fault: unacceptable,
				message: `${row.key} is ${row.verdict}${row.reason ? `: ${row.reason}` : ""}`,
				...where,
			});
		if (row.verdict === "PASSED" && !test262PassEvidence(row.expected, row.actual))
			fail({
				fault: "wrong-diagnostic",
				message: `${row.key} passed with ${JSON.stringify(row.actual ?? null)}, but the test requires ${JSON.stringify(row.expected)}`,
				...where,
			});
		if (row.verdict === "SKIPPED" && !row.skipReason)
			fail({
				fault: "inventory",
				message: `${row.key} is skipped without a reason`,
				...where,
			});
		const referenced = input.reference?.get(
			test262ReferenceKey(row.path, row.strictness),
		);
		if (
			row.verdict === "SKIPPED" &&
			referenced !== undefined &&
			referenced !== "skip" &&
			referenced !== "SKIPPED"
		)
			fail({
				fault: "skipped-pass",
				message: `${row.key} is skipped (${row.skipReason}); the reference ${referenced === "execute" ? "executed" : `recorded ${referenced} for`} it`,
				...where,
			});
	}
	const files = test262RowsByFile(rows);
	for (const path of Object.keys(report.results)) {
		const fileRows = files.get(path) ?? [];
		for (const strictness of VARIANTS)
			if (!fileRows.some((row) => row.strictness === strictness))
				fail({
					fault: "missing-key",
					message: `${label} has no ${strictness} row for ${path}`,
					path,
					strictness,
				});
		const folded = test262Fold(fileRows.map(({ verdict }) => verdict));
		if (fileRows.length > 0 && folded !== report.results[path])
			fail({
				fault: "fold",
				message: `${path} folds to ${folded} but ${label} reports ${report.results[path]}`,
				path,
			});
		if (input.baseline[path] === "PASSED" && report.results[path] === "SKIPPED")
			fail({
				fault: "skipped-pass",
				message: `${path} passed in the baseline and is now skipped`,
				path,
			});
	}
	for (const path of files.keys())
		if (report.results[path] === undefined)
			fail({
				fault: "inventory",
				message: `${path} has rows but no folded result`,
				path,
			});
	const counts: Test262Counts = test262Counts(rows);
	if (!isDeepStrictEqual(counts, report.counts))
		fail({
			fault: "counts",
			message: `${label} counts ${JSON.stringify(report.counts)} disagree with its rows ${JSON.stringify(counts)}`,
		});
	if (counts.eligible !== 2 * report.selectedTests)
		fail({
			fault: "counts",
			message: `${label} selects ${report.selectedTests} files but has ${counts.eligible} keys`,
		});
}

/**
 * Checks that a set of reports is acceptable evidence: complete, every selected key
 * exactly once with a verdict backed by its own evidence, no timeout, harness error
 * or unknown, no previously passing test or executed variant now skipped, and shards
 * that cover the recorded selection exactly once under the same frozen inputs.
 */
export function auditTest262(input: Test262AuditInput): {
	findings: Array<Test262AuditFinding>;
	counts: Test262Counts;
} {
	const findings: Array<Test262AuditFinding> = [];
	if (input.reports.length === 0)
		findings.push({ fault: "missing-shard", message: "no Test262 reports to audit" });
	for (const entry of input.reports) auditReport(entry, input, findings);
	const [first] = input.reports;
	if (first !== undefined) {
		for (const { report } of input.reports) {
			if (
				!isDeepStrictEqual(
					test262ComparableFrozen(report.frozen),
					test262ComparableFrozen(first.report.frozen),
				)
			)
				findings.push({
					fault: "frozen",
					message: "reports were produced from different frozen inputs",
				});
			if (!isDeepStrictEqual(report.selection, first.report.selection))
				findings.push({
					fault: "selection",
					message: "reports describe different selections",
				});
		}
		const shards = input.reports.map(({ report }) => report.shard);
		const count = first.report.shard?.count ?? 1;
		if (shards.some((shard) => (shard?.count ?? 1) !== count))
			findings.push({
				fault: "selection",
				message: "reports use different shard counts",
			});
		const reported = new Map<number, number>();
		for (const shard of shards)
			reported.set(shard?.index ?? 1, (reported.get(shard?.index ?? 1) ?? 0) + 1);
		for (let index = 1; index <= count; index++) {
			const times = reported.get(index) ?? 0;
			if (times === 0)
				findings.push({
					fault: "missing-shard",
					message: `no report for shard ${index} of ${count}`,
				});
			else if (times > 1)
				findings.push({
					fault: "duplicate",
					message: `shard ${index} of ${count} reported ${times} times`,
				});
		}
		const union = new Set<string>();
		for (const { report } of input.reports)
			for (const path of Object.keys(report.results)) {
				if (union.has(path))
					findings.push({
						fault: "shard-overlap",
						message: `${path} appears in more than one report`,
						path,
					});
				union.add(path);
			}
		const selection = first.report.selection;
		if (
			union.size !== selection.files ||
			test262SelectionDigest(union) !== selection.digest
		)
			findings.push({
				fault: "selection",
				message: `reports cover ${union.size} files; the selection has ${selection.files} (digest ${selection.digest.slice(0, 12)})`,
			});
	}
	return {
		findings,
		counts: test262Counts(input.reports.flatMap(({ rows }) => rows)),
	};
}
