import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { parseArgs } from "node:util";
import { auditTest262, test262ReferenceKey } from "../src/test262/audit.ts";
import type { Test262AuditFinding, Test262Reference } from "../src/test262/audit.ts";
import { TEST262_METADATA } from "../src/test262/constants.ts";
import { parseTest262Inventory } from "../src/test262/inventory.ts";
import type { Test262Variant } from "../src/test262/policy.ts";
import type { Test262CombinedReport } from "../src/test262/report.ts";
import type { Test262Output, Test262Result } from "../src/test262/types.ts";

const usage = `usage: node scripts/test262-audit.ts [options] <combined-report.json>...

Audits complete Test262 reports and their raw inventories, which sit next to each
report. Several reports must be the shards of one selection.

Options:
  --baseline <file>    the baseline the reports compared against (default: the
                       recorded baseline commit's ${TEST262_METADATA.outputFile})
  --reference <file>   per-key JSONL of an earlier run or frozen selection; a key it
                       executed must not be skipped now
  --output <file>      write the findings and counts as JSON
  -h, --help           show this help`;

const { values, positionals } = parseArgs({
	allowPositionals: true,
	options: {
		baseline: { type: "string" },
		reference: { type: "string" },
		output: { type: "string" },
		help: { type: "boolean", short: "h" },
	},
});
if (values.help || positionals.length === 0) {
	console.log(usage);
	process.exit(values.help ? 0 : 2);
}

const findings: Array<Test262AuditFinding> = [];
const reports = positionals.map((file) => {
	const report = JSON.parse(readFileSync(file, "utf8")) as Test262CombinedReport;
	const inventory = readFileSync(
		path.join(path.dirname(file), report.inventory.file),
		"utf8",
	);
	if (createHash("sha256").update(inventory).digest("hex") !== report.inventory.digest)
		findings.push({
			fault: "inventory",
			message: `${report.inventory.file} does not match the digest ${file} records`,
		});
	return { report, rows: parseTest262Inventory(inventory) };
});

const [first] = reports;
const baselineText =
	values.baseline !== undefined
		? readFileSync(values.baseline, "utf8")
		: first?.report.baseline.commit !== undefined
			? execFileSync(
					"git",
					["show", `${first.report.baseline.commit}:${TEST262_METADATA.outputFile}`],
					{ encoding: "utf8", maxBuffer: 32 * 1024 * 1024 },
				)
			: undefined;
if (baselineText === undefined)
	throw new Error("the reports name no baseline commit; pass --baseline");
const baselineDigest = createHash("sha256").update(baselineText).digest("hex");
for (const { report } of reports)
	if (report.baseline.digest !== baselineDigest)
		findings.push({
			fault: "frozen",
			message: `a report compared against baseline ${report.baseline.digest.slice(0, 12)}, not ${baselineDigest.slice(0, 12)}`,
		});
const baseline = (JSON.parse(baselineText) as Test262Output).results;

let reference: Test262Reference | undefined;
if (values.reference !== undefined) {
	const entries = new Map<string, "execute" | "skip" | Test262Result>();
	for (const line of readFileSync(values.reference, "utf8").split("\n")) {
		if (line === "") continue;
		const row = JSON.parse(line) as {
			path: string;
			strictness?: Test262Variant;
			variant?: Test262Variant;
			planned?: "execute" | "skip";
			verdict?: Test262Result;
		};
		const strictness = row.strictness ?? row.variant;
		const value = row.verdict ?? row.planned;
		if (strictness === undefined || value === undefined)
			throw new Error(`reference row without a variant and verdict or plan: ${line}`);
		entries.set(test262ReferenceKey(row.path, strictness), value);
	}
	reference = entries;
}

const audit = auditTest262({
	reports,
	baseline,
	...(reference === undefined ? {} : { reference }),
});
findings.push(...audit.findings);
const byFault: Record<string, number> = {};
for (const { fault } of findings) byFault[fault] = (byFault[fault] ?? 0) + 1;
const summary = {
	reports: reports.length,
	counts: audit.counts,
	faults: byFault,
	passed: findings.length === 0,
};
if (values.output !== undefined) {
	mkdirSync(path.dirname(path.resolve(values.output)), { recursive: true });
	writeFileSync(values.output, `${JSON.stringify({ ...summary, findings }, null, 2)}\n`);
}
console.log(`[test262-audit] ${JSON.stringify(summary)}`);
for (const finding of findings.slice(0, 50))
	console.log(`[test262-audit] ${finding.fault}: ${finding.message}`);
if (findings.length > 50) console.log(`[test262-audit] … ${findings.length - 50} more`);
process.exitCode = findings.length === 0 ? 0 : 1;
