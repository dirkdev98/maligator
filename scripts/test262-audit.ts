import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { parseArgs } from "node:util";
import { auditTest262 } from "../src/test262/audit.ts";
import type { Test262AuditFinding } from "../src/test262/audit.ts";
import { test262LoadInputIndex } from "../src/test262/cache.ts";
import { TEST262_METADATA } from "../src/test262/constants.ts";
import { test262Checkout } from "../src/test262/files.ts";
import {
	parseTest262Inventory,
	parseTest262Reference,
} from "../src/test262/inventory.ts";
import { planTest262 } from "../src/test262/plan.ts";
import type { Test262CombinedReport } from "../src/test262/report.ts";
import {
	readTest262Manifests,
	selectTest262ManifestFiles,
} from "../src/test262/selection.ts";
import type { Test262Output } from "../src/test262/types.ts";

const usage = `usage: node scripts/test262-audit.ts [options] <combined-report.json>...

Audits complete Test262 reports and their raw inventories, which sit next to each
report, against the plan the pinned corpus requires. Several reports must be the
shards of one selection. Name the selection the run was meant to cover; the reports'
own claims about it are what the audit checks.

Options:
  --corpus <commit>          the corpus the run used (default: the pinned revision)
  --backend compiled|native  the backend the run used (default: compiled)
  --mode normal|gc-stress    the runtime mode the run used (default: normal)
  --manifest <file>          paths the run included; repeat to union manifests
  --exclude-manifest <file>  paths the run omitted; repeat to union manifests
  --filter <substring>       the path filter the run used
  --baseline <file>          the baseline the reports compared against (default: the
                             recorded baseline commit's ${TEST262_METADATA.outputFile})
  --reference <file>         inventory of an earlier accepted run; a key it executed
                             must not be skipped or change its goal
  --output <file>            write the findings and counts as JSON
  -h, --help                 show this help`;

const { values, positionals } = parseArgs({
	allowPositionals: true,
	options: {
		corpus: { type: "string" },
		backend: { type: "string", default: "compiled" },
		mode: { type: "string", default: "normal" },
		manifest: { type: "string", multiple: true, default: [] },
		"exclude-manifest": { type: "string", multiple: true, default: [] },
		filter: { type: "string" },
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
const { backend, mode } = values;
if (backend !== "compiled" && backend !== "native")
	throw new Error("--backend only supports 'compiled' or 'native'");
if (mode !== "normal" && mode !== "gc-stress")
	throw new Error("--mode only supports 'normal' or 'gc-stress'");

const findings: Array<Test262AuditFinding> = [];
const reports = positionals.map((file) => {
	const report = JSON.parse(readFileSync(file, "utf8")) as Test262CombinedReport;
	const inventoryFile = path.join(path.dirname(file), report.inventory.file);
	const inventory = readFileSync(inventoryFile, "utf8");
	if (createHash("sha256").update(inventory).digest("hex") !== report.inventory.digest)
		findings.push({
			fault: "inventory",
			message: `${report.inventory.file} does not match the digest ${file} records`,
		});
	return { report, rows: parseTest262Inventory(inventory, inventoryFile) };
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

const corpus = test262Checkout({ revision: values.corpus ?? TEST262_METADATA.revision });
const plan = planTest262(
	selectTest262ManifestFiles(
		test262LoadInputIndex(corpus).files,
		readTest262Manifests(values.manifest),
		readTest262Manifests(values["exclude-manifest"]),
	).filter((file) => values.filter === undefined || file.path.includes(values.filter)),
	{
		dimensions: { corpus: corpus.revision, backend, mode, policy: "complete" },
		// Every shard of the count they claim must report, so a wrong claim can't hide a key.
		shards: first?.report.shard?.count ?? 1,
	},
);

const audit = auditTest262({
	reports,
	plan,
	baseline,
	...(values.reference === undefined
		? {}
		: {
				reference: parseTest262Reference(
					readFileSync(values.reference, "utf8"),
					values.reference,
				),
			}),
});
findings.push(...audit.findings);
const byFault: Record<string, number> = {};
for (const { fault } of findings) byFault[fault] = (byFault[fault] ?? 0) + 1;
const summary = {
	reports: reports.length,
	plan: plan.identity,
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
