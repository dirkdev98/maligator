import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { parseArgs } from "node:util";
import {
	checkKeptAnswers,
	FamilyAnalysis,
	observeAnalyses,
	observeAnalysisStorage,
} from "../../../src/compiler/analysis.ts";
import type {
	AnalysisConsumer,
	AnalysisCounters,
	Question,
	QuestionCounts,
} from "../../../src/compiler/analysis.ts";
import { observeForgottenMemory } from "../../../src/compiler/available.ts";
import { observeCalls, observeResults } from "../../../src/compiler/calls.ts";
import { observeCaptureKinds } from "../../../src/compiler/capture-vectors.ts";
import { observeContracts, publishContracts } from "../../../src/compiler/contracts.ts";
import { observeCopies } from "../../../src/compiler/copies.ts";
import type { CopyDecision, CopyRejection } from "../../../src/compiler/copies.ts";
import { Op, READ_CONTEXT } from "../../../src/compiler/ir.ts";
import type { FamilyIr } from "../../../src/compiler/ir.ts";
import { observeStages } from "../../../src/compiler/profile.ts";
import { observeRecords } from "../../../src/compiler/records.ts";
import { pathsOf, RUNTIME, UNKNOWN } from "../../../src/compiler/runtime-operations.ts";
import { observeValueWork } from "../../../src/compiler/value-answers.ts";
import { ANY, Type } from "../../../src/compiler/value-types.ts";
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
 *
 * It also counts where the compiler stops knowing: what the callee of each described call
 * comes to, what keeps the object of each record, which operations make the walk over
 * available values distrust memory, and, in the SSA that code generation gets, the values
 * of any kind by the operation that makes them and the runtime operations that a row leaves
 * undescribed. The times per backend stage are indicative. `--json <file>` writes every
 * table to that file.
 *
 * With `--check` every answer that a rewrite keeps is also computed from nothing and
 * compared, so the build fails at the rewrite that reported too little. The counts of
 * such a run include that work, so they compare with no other run.
 *
 * With `--contracts` the build derives the contract of every function, and the run counts
 * how many close on their own and what opens each of the others first. An ordinary build
 * derives none, so the other counts of such a run compare only with a run that asked too.
 */
const { values, positionals } = parseArgs({
	allowPositionals: true,
	options: {
		pack: { type: "string" },
		copies: { type: "boolean", default: false },
		check: { type: "boolean", default: false },
		contracts: { type: "boolean", default: false },
		json: { type: "string" },
	},
});
const [entry] = positionals;
if (entry === undefined)
	throw new Error(
		"usage: analyses.ts <entry> [--pack <file>] [--copies] [--check] [--contracts] [--json <file>]",
	);

type Row = QuestionCounts & { revisions: number; repeated: number };
const rows = new Map<`${AnalysisConsumer}.${Question}`, Row>();
const storage: Record<
	string,
	{
		count: number;
		copiedBytes: number;
		keptBytes: number;
		waitTotal: number;
		longestWait: number;
	}
> = {};
observeAnalysisStorage((consumer, question, event, copied, owned, producer, age = 0) => {
	const path =
		event === "read"
			? `${producer ?? "rewrite/verifier"} -> ${consumer}`
			: (consumer ?? "rewrite/verifier");
	const row = (storage[`${question} ${event} ${path}`] ??= {
		count: 0,
		copiedBytes: 0,
		keptBytes: 0,
		waitTotal: 0,
		longestWait: 0,
	});
	row.count++;
	row.copiedBytes += copied;
	row.keptBytes += owned;
	row.waitTotal += age;
	row.longestWait = Math.max(row.longestWait, age);
});
const valueWork: Record<string, { requests: number; visits: number; bytes: number }> = {};
observeValueWork((what, visits, bytes) => {
	const row = (valueWork[what] ??= { requests: 0, visits: 0, bytes: 0 });
	row.requests++;
	row.visits += visits;
	row.bytes += bytes;
});
const rebuilds: Record<string, number> = {};
const computed = new WeakMap<FamilyIr, Set<Question>>();
let peakLiveBytes = 0;
/** Counted since the observer began, so the last report holds the totals of the build. */
let counters: AnalysisCounters | undefined;
observeAnalyses(({ ir, consumer, questions, rebuilt, liveBytes, counters: counted }) => {
	counters = counted;
	peakLiveBytes = Math.max(peakLiveBytes, liveBytes);
	if (BACKENDS.has(consumer)) generated.set(ir, consumer);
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

const OP_NAMES = new Map<number, string>(
	Object.entries(Op).map(([name, code]) => [code, name]),
);

function operationName(op: number, a: number): string {
	return op === Op.Runtime
		? `Runtime ${RUNTIME[a]!.name}`
		: (OP_NAMES.get(op) ?? `op ${op}`);
}

function nameOf(ir: FamilyIr, index: number): string {
	const op = ir.op[index]!;
	return op === Op.Call
		? `Call ${ir.callees[ir.a[index]!]!.kind}`
		: operationName(op, ir.a[index]!);
}

/** A value by the operation that makes it, a member read by what it reads from. */
function sourceOf(ir: FamilyIr, value: number): string {
	return ir.op[value] === Op.GetNamed
		? `member of ${nameOf(ir, ir.a[value]!)}`
		: nameOf(ir, value);
}

type Tally = Record<string, number>;

function add(tally: Tally, key: string, amount = 1): void {
	tally[key] = (tally[key] ?? 0) + amount;
}

const callees: Tally = {};
const capturedCallees: Tally = {};
function callSource(ir: FamilyIr, call: number): string {
	const op = ir.op[call]!;
	const value = op === Op.Runtime ? ir.operands[ir.b[call]!]! : ir.a[call]!;
	return op === Op.Call
		? nameOf(ir, call)
		: `${OP_NAMES.get(op)} of ${sourceOf(ir, value)}`;
}

observeCalls((ir, call, found) => {
	const op = ir.op[call]!;
	const value = op === Op.Runtime ? ir.operands[ir.b[call]!]! : ir.a[call]!;
	const callee = callSource(ir, call);
	add(callees, `${found}: ${callee}`);
	if (
		op !== Op.Call &&
		(ir.op[value] === Op.CaptureRead ||
			(ir.op[value] === Op.Runtime && ir.a[value] === READ_CONTEXT))
	)
		add(capturedCallees, `${found === "origins" ? "guessed" : found}: ${callee}`);
});

const results: Tally = {};
observeResults((ir, outcome, value) => {
	const detail =
		value === undefined
			? ""
			: `: ${outcome === "unproven callee" ? callSource(ir, value) : sourceOf(ir, value)}`;
	add(results, outcome + detail);
});

const captures: Tally = {};
const capturedSources: Tally = {};
const capturedConservative: Tally = {};
observeCaptureKinds((place, kinds, stores, reason) => {
	const known =
		kinds === ANY
			? "any"
			: Object.entries(Type)
					.filter(([, bit]) => (kinds & bit) !== 0)
					.map(([name]) => name)
					.join(" | ");
	add(captures, `${place}: ${known}`);
	if (kinds !== ANY) return;
	if (reason !== undefined) add(capturedConservative, `${place}: ${reason}`);
	const sources = new Set(stores.map(({ ir, value }) => sourceOf(ir, value)));
	for (const source of sources) add(capturedSources, `${place}: ${source}`);
});

type ContractRow = {
	families: number;
	withWrites: number;
	edgesWithOutside: number;
	edgesWithoutOutside: number;
	example?: string;
};
const contracts: Record<string, ContractRow> = {};
observeContracts(({ family, contract }) => {
	if (contract === undefined) return;
	const {
		cause,
		firstSite,
		firstOperation,
		writes,
		edgesWithOutside,
		edgesWithoutOutside,
	} = contract;
	const status = cause === undefined ? "closed" : `open / ${cause}`;
	const row = (contracts[status] ??= {
		families: 0,
		withWrites: 0,
		edgesWithOutside: 0,
		edgesWithoutOutside: 0,
		...(cause === undefined
			? {}
			: {
					example:
						firstSite === undefined
							? family
							: `${family}, v${firstSite} ${typeof firstOperation === "number" ? operationName(firstOperation, 0) : firstOperation}`,
				}),
	});
	row.families++;
	row.withWrites += Number(writes);
	row.edgesWithOutside += edgesWithOutside;
	row.edgesWithoutOutside += edgesWithoutOutside;
});

const records: Tally = {};
observeRecords((look, ir, maker, keeper) => {
	const outcome =
		keeper === undefined ? "apart" : `${keeper.because} at ${nameOf(ir, keeper.at)}`;
	add(records, `${look} ${nameOf(ir, maker)}: ${outcome}`);
});

const forgotten: Tally = {};
observeForgottenMemory((op, a) => add(forgotten, operationName(op, a)));

const stageMs: Tally = {};
observeStages({
	now: () => performance.now(),
	add: (stage, elapsedMs) => add(stageMs, stage, elapsedMs),
});

const BACKENDS: ReadonlySet<AnalysisConsumer> = new Set(["arm64", "x64", "portable"]);
/** The SSA that code generation got, each family once. */
const generated = new Map<FamilyIr, AnalysisConsumer>();

const decisions: Array<CopyDecision> = [];
const bodies = new Map<string, CopyRejection | undefined>();
observeCopies({
	call: (decision) => decisions.push(decision),
	body: (symbol, reason) => bodies.set(symbol, reason),
});

checkKeptAnswers(values.check);
publishContracts(values.contracts);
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
	checkKeptAnswers(false);
	publishContracts(false);
}
// The counts below ask analyses of their own, which are no part of the build.
observeAnalyses(undefined);
observeContracts(undefined);
observeAnalysisStorage(undefined);
observeValueWork(undefined);
observeCaptureKinds(undefined);
observeResults(undefined);
observeStages(undefined);

const operations: Tally = {};
const anything: Tally = {};
const undescribed: Tally = {};
for (const [ir, consumer] of generated) {
	const analysis = FamilyAnalysis.begin(ir, consumer);
	const types = analysis.speculativeTypes;
	const { userStart } = analysis.uses;
	const engine = consumer === "portable" ? "portable" : "native";
	for (let index = 0; index < ir.length; index++) {
		const op = ir.op[index]!;
		add(operations, nameOf(ir, index));
		if (types[index] === ANY && userStart[index + 1]! > userStart[index]!)
			add(anything, sourceOf(ir, index));
		if (
			op === Op.Runtime &&
			pathsOf(RUNTIME[ir.a[index]!]!, engine).some(({ effects }) => effects === UNKNOWN)
		)
			add(undescribed, RUNTIME[ir.a[index]!]!.name);
	}
	analysis.finish();
}

const outcomes: Tally = {};
for (const { caller, callee, position, outcome } of decisions) {
	const reason =
		outcome ?? (bodies.has(callee) ? (bodies.get(callee) ?? "no gain") : "not analyzed");
	add(outcomes, reason);
	if (values.copies) console.log(`${caller} @${position} ${callee}: ${reason}`);
}

/** The largest counts first, and only as many as a screen shows. */
function largest(tally: Tally, shown = 40): Tally {
	const sorted = Object.entries(tally).sort(([, left], [, right]) => right - left);
	const rest = sorted.slice(shown).reduce((sum, [, count]) => sum + count, 0);
	return Object.fromEntries(
		rest === 0 ? sorted : [...sorted.slice(0, shown), ["(others)", rest]],
	);
}

const tables = {
	questions: Object.fromEntries(rows),
	rebuilds,
	storage,
	valueWork,
	reused: counters?.reused ?? {},
	lost: counters?.lost ?? {},
	restarts: counters?.restarts ?? {},
	peakLiveBytes,
	copies: outcomes,
	callees,
	results,
	capturedCallees,
	captures,
	capturedSources,
	capturedConservative,
	contracts,
	records,
	forgotten,
	families: generated.size,
	operations,
	anything,
	undescribed,
	stageMs,
};
console.table(tables.questions);
console.table(rebuilds);
console.log("answers lost, by what the rewrite reported");
console.table(tables.lost);
console.log("solves that went on from an earlier one");
console.table(tables.restarts);
console.log(`peak live bytes: ${peakLiveBytes}`);
console.table(outcomes);
if (values.contracts) {
	console.log("contracts");
	console.table(contracts);
}
for (const name of [
	"callees",
	"results",
	"capturedCallees",
	"captures",
	"capturedSources",
	"capturedConservative",
	"records",
	"forgotten",
] as const) {
	console.log(name);
	console.table(largest(tables[name]));
}
console.log(`code generation got ${generated.size} families`);
for (const name of ["operations", "anything", "undescribed", "stageMs"] as const) {
	console.log(name);
	console.table(largest(tables[name]));
}
if (values.json !== undefined) {
	const report = path.resolve(values.json);
	mkdirSync(path.dirname(report), { recursive: true });
	writeFileSync(report, `${JSON.stringify(tables, null, "\t")}\n`);
	console.log(`report: ${report}`);
}
