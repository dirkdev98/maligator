import { isDeepStrictEqual } from "node:util";
import {
	test262Counts,
	test262Fold,
	test262Key,
	test262RowsByFile,
} from "./inventory.ts";
import type { Test262Counts, Test262ReferenceRow, Test262Row } from "./inventory.ts";
import type { Test262Plan, Test262PlannedKey } from "./plan.ts";
import { test262FoldedRegressions } from "./policy.ts";
import type { Test262Variant } from "./policy.ts";
import { test262ComparableFrozen } from "./report.ts";
import type { Test262CombinedReport } from "./report.ts";
import type { Test262Output, Test262Result } from "./types.ts";
import { test262PassEvidence } from "./verdict.ts";

export type Test262AuditFault =
	| "incomplete"
	| "inventory"
	| "duplicate"
	| "plan"
	| "missing-key"
	| "unplanned-key"
	| "unplanned-skip"
	| "unplanned-execution"
	| "expectation"
	| "wrong-shard"
	| "missing-shard"
	| "fold"
	| "transitions"
	| "counts"
	| "unknown"
	| "aborted"
	| "harness-error"
	| "timeout"
	| "wrong-diagnostic"
	| "skipped-pass"
	| "changed-goal"
	| "frozen";

export interface Test262AuditFinding {
	readonly fault: Test262AuditFault;
	readonly message: string;
	readonly path?: string;
	readonly strictness?: Test262Variant;
}

export interface Test262AuditInput {
	readonly reports: ReadonlyArray<{
		readonly report: Test262CombinedReport;
		readonly rows: ReadonlyArray<Test262Row>;
	}>;
	/** What the reports had to cover, built from the corpus and never from the reports. */
	readonly plan: Test262Plan;
	readonly baseline: Readonly<Test262Output["results"]>;
	/** Rows of an earlier accepted run, which a changed plan or policy can't argue away. */
	readonly reference?: ReadonlyArray<Test262ReferenceRow>;
}

/** Verdicts that leave a key without a language verdict an accepted run can rely on. */
const UNACCEPTABLE: Partial<Record<Test262Result, Test262AuditFault>> = {
	UNKNOWN: "unknown",
	NOT_RUN: "aborted",
	HARNESS_ERROR: "harness-error",
	TIMEOUT: "timeout",
};

function variantKey(path: string, strictness: Test262Variant): string {
	return `${path}\0${strictness}`;
}

function auditReport(
	{ report, rows }: Test262AuditInput["reports"][number],
	{ plan, baseline }: Test262AuditInput,
	plannedKeys: ReadonlyMap<string, Test262PlannedKey>,
	reference: ReadonlyMap<string, NonNullable<Test262AuditInput["reference"]>[number]>,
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
	const dimensions = {
		corpus: report.corpus.revision,
		backend: report.backend,
		mode: report.mode,
		policy: report.policy,
	};
	if (!isDeepStrictEqual(dimensions, plan.dimensions))
		fail({
			fault: "plan",
			message: `${label} ran ${JSON.stringify(dimensions)}, not the planned ${JSON.stringify(plan.dimensions)}`,
		});
	if (!isDeepStrictEqual(report.plan, plan.identity))
		fail({
			fault: "plan",
			message: `${label} records ${report.plan === undefined ? "no plan" : `plan ${report.plan.digest.slice(0, 12)} of ${report.plan.keys} keys`}; the corpus requires plan ${plan.identity.digest.slice(0, 12)} of ${plan.identity.keys} keys`,
		});
	const shard = report.shard?.index ?? 1;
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
		if (test262Key(row, row.path, row.strictness, row.goal) !== row.key)
			fail({
				fault: "inventory",
				message: `${row.key} does not name the dimensions of its row`,
				...where,
			});
		const planned = plannedKeys.get(row.key);
		if (planned === undefined)
			fail({
				fault: "unplanned-key",
				message: `${label} reports ${row.key}, which the plan does not contain`,
				...where,
			});
		else {
			if (planned.shard !== shard)
				fail({
					fault: "wrong-shard",
					message: `${label} reports ${row.key}, which belongs to shard ${planned.shard}`,
					...where,
				});
			if (!isDeepStrictEqual(row.expected, planned.expected))
				fail({
					fault: "expectation",
					message: `${row.key} expected ${JSON.stringify(row.expected)}; its test requires ${JSON.stringify(planned.expected)}`,
					...where,
				});
			if (
				row.verdict === "SKIPPED" &&
				(planned.skip === undefined || row.skipReason !== planned.skip)
			)
				fail({
					fault: "unplanned-skip",
					message: `${row.key} is skipped (${row.skipReason ?? "no reason"}); the plan ${planned.skip === undefined ? "executes it" : `skips it for ${planned.skip}`}`,
					...where,
				});
			if (row.verdict !== "SKIPPED" && planned.skip !== undefined)
				fail({
					fault: "unplanned-execution",
					message: `${row.key} is ${row.verdict}; the plan skips it (${planned.skip})`,
					...where,
				});
		}
		const unacceptable = UNACCEPTABLE[row.verdict];
		if (unacceptable !== undefined)
			fail({
				fault: unacceptable,
				message: `${row.key} is ${row.verdict}${row.reason ? `: ${row.reason}` : ""}`,
				...where,
			});
		const required = planned?.expected ?? row.expected;
		if (
			row.verdict === "PASSED" &&
			!test262PassEvidence(required, row.actual, row.exitCode)
		)
			fail({
				fault: "wrong-diagnostic",
				message: `${row.key} passed with ${JSON.stringify(row.actual ?? null)}${row.exitCode === undefined ? "" : ` (exit ${row.exitCode})`}, but the test requires ${JSON.stringify(required)}`,
				...where,
			});
		const earlier = reference.get(variantKey(row.path, row.strictness));
		if (earlier !== undefined && earlier.goal !== row.goal)
			fail({
				fault: "changed-goal",
				message: `${row.key} ran as a ${row.goal}; the reference ran it as a ${earlier.goal}`,
				...where,
			});
		if (row.verdict === "SKIPPED" && earlier && earlier.verdict !== "SKIPPED")
			fail({
				fault: "skipped-pass",
				message: `${row.key} is skipped (${row.skipReason}); the reference recorded ${earlier.verdict} for it`,
				...where,
			});
	}
	for (const { key, path, strictness, shard: owner } of plan.keys)
		if (owner === shard && !seen.has(key))
			fail({
				fault: "missing-key",
				message: `${label} has no row for the planned ${key}`,
				path,
				strictness,
			});
	const files = test262RowsByFile(rows);
	const foldedResults = new Map(
		[...files].map(([path, fileRows]) => [
			path,
			test262Fold(fileRows.map(({ verdict }) => verdict)),
		]),
	);
	for (const path of Object.keys(report.results)) {
		const folded = foldedResults.get(path);
		if (folded === undefined) {
			fail({
				fault: "inventory",
				message: `${path} has a folded result but no rows`,
				path,
			});
			continue;
		}
		if (folded !== report.results[path])
			fail({
				fault: "fold",
				message: `${path} folds to ${folded} but ${label} reports ${report.results[path]}`,
				path,
			});
		if (baseline[path] === "PASSED" && report.results[path] === "SKIPPED")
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
	if (report.complete) {
		const transitions = {
			regressions: test262FoldedRegressions(foldedResults, baseline),
			improvements: [...foldedResults]
				.filter(([path, verdict]) => baseline[path] === "FAILED" && verdict === "PASSED")
				.map(([path]) => path),
		};
		for (const kind of ["regressions", "improvements"] as const) {
			const reported = report[kind];
			const expected = transitions[kind];
			if (
				!Array.isArray(reported) ||
				reported.some((entry) => typeof entry !== "string") ||
				!isDeepStrictEqual([...reported].sort(), expected.sort())
			)
				fail({
					fault: "transitions",
					message: `${label} lists ${kind} that disagree with its rows and the baseline`,
				});
		}
	}
	const counts: Test262Counts = test262Counts(rows);
	if (!isDeepStrictEqual(counts, report.counts))
		fail({
			fault: "counts",
			message: `${label} counts ${JSON.stringify(report.counts)} disagree with its rows ${JSON.stringify(counts)}`,
		});
	if (files.size !== report.selectedTests)
		fail({
			fault: "counts",
			message: `${label} selects ${report.selectedTests} files but has rows for ${files.size}`,
		});
}

/**
 * Checks that a set of reports is acceptable evidence. Together they hold every key of
 * the independently built `plan` exactly once, in the shard the plan gives it, executed
 * or skipped as planned, and with a verdict backed by its own evidence against the
 * planned expectation. No key may time out, fail in the harness or stay unknown, no
 * previously passing test may be skipped, and all reports share the same frozen inputs.
 */
export function auditTest262(input: Test262AuditInput): {
	findings: Array<Test262AuditFinding>;
	counts: Test262Counts;
} {
	const findings: Array<Test262AuditFinding> = [];
	const { plan, reports } = input;
	const plannedKeys = new Map(plan.keys.map((planned) => [planned.key, planned]));
	const reference = new Map(
		input.reference?.map((row) => [variantKey(row.path, row.strictness), row]),
	);
	for (const entry of reports)
		auditReport(entry, input, plannedKeys, reference, findings);
	const reported = new Map<number, number>();
	for (const { report } of reports) {
		if (
			!isDeepStrictEqual(
				test262ComparableFrozen(report.frozen),
				test262ComparableFrozen(reports[0]!.report.frozen),
			)
		)
			findings.push({
				fault: "frozen",
				message: "reports were produced from different frozen inputs",
			});
		if ((report.shard?.count ?? 1) !== plan.shards)
			findings.push({
				fault: "plan",
				message: `a report is one of ${report.shard?.count ?? 1} shards; the plan has ${plan.shards}`,
			});
		const index = report.shard?.index ?? 1;
		reported.set(index, (reported.get(index) ?? 0) + 1);
	}
	for (let index = 1; index <= plan.shards; index++) {
		const times = reported.get(index) ?? 0;
		if (times === 0)
			findings.push({
				fault: "missing-shard",
				message: `no report for shard ${index} of ${plan.shards}`,
			});
		else if (times > 1)
			findings.push({
				fault: "duplicate",
				message: `shard ${index} of ${plan.shards} reported ${times} times`,
			});
	}
	return { findings, counts: test262Counts(reports.flatMap(({ rows }) => rows)) };
}
