import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { parseArgs } from "node:util";
import { observeAnalyses } from "../../../src/compiler/analysis.ts";
import type {
	AnalysisConsumer,
	Question,
	QuestionCounts,
} from "../../../src/compiler/analysis.ts";
import { observeCopies } from "../../../src/compiler/copies.ts";
import type { CopyDecision, CopyRejection } from "../../../src/compiler/copies.ts";
import type { FamilyIr } from "../../../src/compiler/ir.ts";
import { build } from "../../../src/driver/build.ts";

/**
 * Counts what every compiler pass asks about the families of one application and how
 * much of it is computed: `analyses.ts <entry> [--pack <pack.json>]`. Without a pack
 * it builds the portable image. The counts are exact, so one run compares revisions.
 *
 * Every job runs on this one worker, so the identity of a revision joins the requests
 * its consumers make at different times. `repeated` counts what was computed before
 * about the very same SSA, whatever ran in between.
 *
 * With `--copies` it also lists every resolved call with what became of it: a copy of its
 * callee's body, or the one reason that it stays a call. Only a native build copies.
 */
const { values, positionals } = parseArgs({
	allowPositionals: true,
	options: { pack: { type: "string" }, copies: { type: "boolean", default: false } },
});
const [entry] = positionals;
if (entry === undefined)
	throw new Error("usage: analyses.ts <entry> [--pack <file>] [--copies]");

type Row = QuestionCounts & { revisions: number; repeated: number };
const rows = new Map<`${AnalysisConsumer}.${Question}`, Row>();
const rebuilds: Record<string, number> = {};
const computed = new WeakMap<FamilyIr, Set<Question>>();
let peakLiveBytes = 0;
observeAnalyses(({ ir, consumer, questions, rebuilt, liveBytes }) => {
	peakLiveBytes = Math.max(peakLiveBytes, liveBytes);
	const known = computed.get(ir) ?? new Set();
	computed.set(ir, known);
	if (rebuilt !== undefined) {
		const reason = `${consumer}.${rebuilt.question} because ${rebuilt.because}`;
		rebuilds[reason] = (rebuilds[reason] ?? 0) + 1;
	}
	for (const question of Object.keys(questions) as Array<Question>) {
		const counts = questions[question];
		const name = `${consumer}.${question}` as const;
		const row = rows.get(name) ?? {
			revisions: 0,
			requests: 0,
			computations: 0,
			repeated: 0,
			visits: 0,
			revisits: 0,
			safety: 0,
			bytes: 0,
		};
		rows.set(name, row);
		row.revisions++;
		row.requests += counts.requests;
		row.computations += counts.computations;
		if (counts.computations > 0) {
			if (known.has(question)) row.repeated += counts.computations;
			known.add(question);
		}
		row.visits += counts.visits;
		row.revisits += counts.revisits;
		row.safety += counts.safety;
		row.bytes += counts.bytes;
	}
});

const decisions: Array<CopyDecision> = [];
const bodies = new Map<string, CopyRejection | undefined>();
observeCopies({
	call: (decision) => decisions.push(decision),
	body: (symbol, reason) => bodies.set(symbol, reason),
});

const directory = mkdtempSync(path.join(tmpdir(), "mal-analyses-"));
try {
	await build({
		entry,
		output: path.join(directory, "app"),
		store: path.join(directory, "store"),
		schedule: { helpers: 0, coordinatorCompiles: true, spawn: "eager" },
		persistence: "off",
		...(values.pack === undefined
			? { product: "portable" as const }
			: { pack: path.resolve(values.pack) }),
	});
} finally {
	rmSync(directory, { recursive: true, force: true });
}
console.table(Object.fromEntries(rows));
console.table(rebuilds);
console.log(`peak live bytes: ${peakLiveBytes}`);
const outcomes: Record<string, number> = {};
for (const { caller, callee, position, outcome } of decisions) {
	const reason =
		outcome ?? (bodies.has(callee) ? (bodies.get(callee) ?? "no gain") : "not analyzed");
	outcomes[reason] = (outcomes[reason] ?? 0) + 1;
	if (values.copies) console.log(`${caller} @${position} ${callee}: ${reason}`);
}
console.table(outcomes);
