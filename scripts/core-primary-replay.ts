import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { parseArgs } from "node:util";
import {
	CORE_PRIMARY_PHASES,
	CORE_STATIC_CELL_BUDGET,
} from "../src/compiler/core/core-primary-trace.ts";
import {
	CORE_PROGRAM_FLOW_BODY,
	CORE_PROGRAM_FLOW_CFG,
	CORE_PROGRAM_FLOW_EXCEPTION,
	CORE_PROGRAM_FLOW_MEMORY,
} from "../src/compiler/core/core-store.ts";

const help = `usage: npm run bench:primary-replay -- <trace.ndjson> --reference-wall-ms MS
         (--reference-phases-ms A,B,C,D,E | --reference-primary-ms MS)
         [--reference-label TEXT] [--set name=value ...] [--output DIR]

Replays a Core primary-loop trace (bench/self-compile.mts with MAL_CORE_PRIMARY_TRACE)
with one to four participants and decides whether primary workers can save 5% of the
serial self-compile wall time. The trace's session times are scaled to the reference's
primary phase times; every cost is a named parameter (--set) and appears in the output.
Writes replay.json and replay.txt to DIR (default .cache/core-primary-replay/<trace>).`;

// Mirrors CELL_PROOF_CHANGES in core-static-value-cells.ts: the commit domains whose
// revisions make a static-cell refresh rescan the writer and clear proofs.
const CELL_PROOF_CHANGES =
	CORE_PROGRAM_FLOW_BODY |
	CORE_PROGRAM_FLOW_CFG |
	CORE_PROGRAM_FLOW_EXCEPTION |
	CORE_PROGRAM_FLOW_MEMORY;
const ANY_FLOW_CHANGE = 0x1ff;

export type ReplayModel =
	| "A"
	| "A-merge"
	| "B-wait"
	| "B-retry"
	| "B-estimated"
	| "B-no-retry";
export type ReplaySchedule = "fixed-groups" | "largest-ready-first" | "dynamic-batches";

export const REPLAY_MODELS: ReadonlyArray<ReplayModel> = [
	"A",
	"A-merge",
	"B-wait",
	"B-retry",
	"B-estimated",
	"B-no-retry",
];
export const REPLAY_SCHEDULES: ReadonlyArray<ReplaySchedule> = [
	"fixed-groups",
	"largest-ready-first",
	"dynamic-batches",
];

const MODEL_NOTES: Record<ReplayModel, string> = {
	A: "ordered queries on the owner: a session with any firstSerial event runs on the owner at its turn",
	"A-merge":
		"model A, but a session whose only serial reason is shared-append runs on a worker and merges its appends at commit",
	"B-wait":
		"facts known at dispatch; a session is dispatched only after its recorded relevant dependencies commit (optimistic: the dispatcher cannot know recorded reads in advance)",
	"B-retry":
		"facts known at dispatch, dispatched speculatively; every possibly stale answer fails validation and reruns on the owner (upper bound on retries)",
	"B-estimated":
		"as B-retry, but a cell or data change only invalidates sessions that query a key whose recorded answer class ever changes in the loop; direct reads keep the upper bound (an estimate, not a bound: proved values are not recorded)",
	"B-no-retry":
		"facts known at dispatch, dispatched speculatively; validation always passes (lower bound on retries)",
};

/** Costs and policy knobs of the replay. Times are nanoseconds on the reference host. */
export interface ReplayParameters {
	readonly dispatchNs: number;
	readonly batchNs: number;
	readonly transferNsPerInstruction: number;
	readonly factNs: number;
	readonly validationNsPerFact: number;
	readonly commitNs: number;
	readonly appendMergeNs: number;
	readonly ownerSetupNs: number;
	readonly workerSetupNs: number;
	readonly gcCoresPerParticipant: number;
	readonly cpuQuotaCores: number;
	readonly bandwidthSlowdownPerParticipant: number;
	readonly lookahead: number;
	readonly batchTargetNs: number;
	readonly maxBatchSessions: number;
	readonly maxPacketFacts: number;
	readonly cellChangeMask: number;
	readonly directReadChangeMask: number;
	readonly rescanDependencies: number;
	readonly retryShare: number;
	readonly serialTolerance: number;
}

export const DEFAULT_PARAMETERS: ReplayParameters = Object.freeze({
	dispatchNs: 2_000,
	batchNs: 10_000,
	transferNsPerInstruction: 20,
	factNs: 1_000,
	validationNsPerFact: 500,
	commitNs: 10_000,
	appendMergeNs: 5_000,
	ownerSetupNs: 20_000_000,
	workerSetupNs: 50_000_000,
	gcCoresPerParticipant: 0.08,
	cpuQuotaCores: 8,
	bandwidthSlowdownPerParticipant: 0.05,
	lookahead: 256,
	batchTargetNs: 2_000_000,
	maxBatchSessions: 64,
	maxPacketFacts: 1024,
	cellChangeMask: CELL_PROOF_CHANGES,
	directReadChangeMask: ANY_FLOW_CHANGE,
	rescanDependencies: 1,
	retryShare: 1,
	serialTolerance: 0.005,
});

const PARAMETER_NOTES: Record<keyof ReplayParameters, string> = {
	dispatchNs: "owner bookkeeping per dispatched session; unmeasured",
	batchNs:
		"owner cost per batch message; moving a 1 MiB buffer took 7-8 us per port round trip on the Maligator development runner",
	transferNsPerInstruction:
		"pack or unpack one Core instruction with its values and operands, charged to both sides for input and result; packing was never measured",
	factNs:
		"owner cost to serialize one fact into a packet; computing the answer is the session's traced shared static-cell time, which moves to the owner",
	validationNsPerFact: "owner cost to revalidate one fact at commit; unmeasured",
	commitNs:
		"owner cost to install one staged result and publish its revisions; unmeasured",
	appendMergeNs:
		"owner cost to merge one shared-table append with remapped ids; unmeasured",
	ownerSetupNs:
		"owner cost to snapshot shared tables for workers at loop start; unmeasured",
	workerSetupNs:
		"worker start and shared-table install before its first session; unmeasured",
	gcCoresPerParticipant:
		"cores each computing participant keeps busy beyond its mutator: native self-compile CPU/wall - 1 on ca869175b (83.72 CPU-s over 77.548 s); an older sample measured 153.31 CPU-s over 75.32 s",
	cpuQuotaCores:
		"fixed host CPU quota for the compile; an assumption (the laptop has 11 cores, 5 performance)",
	bandwidthSlowdownPerParticipant:
		"work stretch per additional concurrent participant for memory bandwidth; unmeasured",
	lookahead:
		"sessions past the commit position that dynamic schedules may dispatch (bounds staged results); fixed groups ignore it",
	batchTargetNs: "dynamic and fixed-group batches close at this much session work",
	maxBatchSessions: "dynamic and fixed-group batches close at this many sessions",
	maxPacketFacts: "a model B session needing more facts than this stays on the owner",
	cellChangeMask:
		"commit domains that make a writer's change relevant to static-cell answers (CELL_PROOF_CHANGES)",
	directReadChangeMask:
		"commit domains that make a function's change relevant to a direct read (default: any change)",
	rescanDependencies:
		"1 counts functions the session's own static-cell refresh rescanned as cell dependencies (upper bound); 0 drops them unless they wrote or were analyzed for a query, which can miss a TDZ precheck reader rescanned in the same session",
	retryShare:
		"share of possibly stale B-retry sessions that fail validation, picked by a fixed hash of the ordinal",
	serialTolerance:
		"largest share of the loop allowed outside session times in the serial reproduction",
};

/** The serial reference the trace's times are scaled to. */
export interface SerialReference {
	readonly label: string;
	/** Uninstrumented median wall time of the whole self-compile. */
	readonly wallNs: number;
	/** Time of each primary phase on the reference host, or one total. */
	readonly phaseNs: ReadonlyArray<number> | undefined;
	readonly primaryNs: number;
}

export interface PrimaryTraceSession {
	readonly ordinal: number;
	readonly function: number;
	readonly name: string | null;
	readonly phaseNs: ReadonlyArray<number>;
	readonly totalNs: number;
	readonly sharedNs: number;
	readonly instructionsBefore: number;
	readonly instructionsAfter: number;
	readonly firstSerial: { readonly reason: string; readonly atNs: number } | null;
	readonly reasons: ReadonlyArray<string>;
	readonly appends: number;
	readonly sharedWrites: number;
	readonly publishedMask: number;
	readonly publishesData: boolean;
	readonly queryKeys: number;
	/** Queried keys whose recorded answer class differs somewhere in the loop. */
	readonly changingKeys: number;
	readonly directReadFunctions: number;
	/** Earlier sessions that wrote or were analyzed for a query, or that the cell index read. */
	readonly cellDependencies: ReadonlyArray<number>;
	/** Earlier sessions the cell index only read while the session's refresh rescanned them. */
	readonly rescanDependencies: ReadonlyArray<number>;
	/** Earlier sessions whose functions the session read outside the cell index. */
	readonly directDependencies: ReadonlyArray<number>;
}

export interface PrimaryTrace {
	readonly host: string;
	readonly phases: ReadonlyArray<string>;
	readonly loop: {
		readonly beforeNs: number;
		readonly primaryNs: number;
		readonly afterNs: number;
	};
	readonly sessions: ReadonlyArray<PrimaryTraceSession>;
	readonly budgets: Readonly<
		Record<"proof" | "precheck", { visits: number; limit: number }>
	>;
}

interface SessionRecord {
	ordinal: number;
	function: number;
	name: string | null;
	size: { before: { instructions: number }; after: { instructions: number } };
	phaseNs: Array<number>;
	totalNs: number;
	reads: Array<{
		function: number;
		ordinal: number | null;
		via: "direct" | "cell" | "both";
	}>;
	sharedWriteCounts: Record<string, number>;
	published: { mask: number; versions: Array<string> };
	sharedNs: number;
	firstSerial: { reason: string; atNs: number } | null;
	serial: Record<string, unknown>;
}

interface QueryRecord {
	session: number | null;
	op: string;
	key: string;
	requested: string | null;
	writerOrdinals: Array<number | null>;
	analyzed: Array<number>;
	answer: string;
}

interface SessionQueries {
	readonly keys: Set<string>;
	readonly writers: Set<number>;
	readonly analyzed: Set<number>;
}

/** Parses an NDJSON primary trace (trace schema 1) into per-session replay inputs. */
export function parsePrimaryTrace(text: string): PrimaryTrace {
	let header: { schema: number; host: string; phases: Array<string> } | undefined;
	let loop: PrimaryTrace["loop"] | undefined;
	let budgets: PrimaryTrace["budgets"] | undefined;
	const records: Array<SessionRecord> = [];
	const queries = new Map<number, SessionQueries>();
	const rescans = new Map<number, Set<number>>();
	const answers = new Map<string, string>();
	const changing = new Set<string>();
	for (const line of text.split("\n")) {
		if (line.length === 0) continue;
		const record = JSON.parse(line) as { kind: string };
		switch (record.kind) {
			case "header":
				header = record as unknown as typeof header;
				break;
			case "loop":
				loop = record as unknown as PrimaryTrace["loop"];
				break;
			case "session":
				records.push(record as unknown as SessionRecord);
				break;
			case "query": {
				const query = record as unknown as QueryRecord;
				if (query.session === null) break;
				let entry = queries.get(query.session);
				if (entry === undefined)
					queries.set(
						query.session,
						(entry = { keys: new Set(), writers: new Set(), analyzed: new Set() }),
					);
				const key = `${query.op}\0${query.key}\0${query.requested ?? ""}`;
				entry.keys.add(key);
				const seen = answers.get(key);
				if (seen === undefined) answers.set(key, query.answer);
				else if (seen !== query.answer) changing.add(key);
				for (const writer of query.writerOrdinals)
					if (writer !== null) entry.writers.add(writer);
				for (const functionId of query.analyzed) entry.analyzed.add(functionId);
				break;
			}
			case "refresh": {
				const refresh = record as unknown as {
					session: number | null;
					dirty: Array<number>;
				};
				if (refresh.session === null) break;
				let dirty = rescans.get(refresh.session);
				if (dirty === undefined) rescans.set(refresh.session, (dirty = new Set()));
				for (const functionId of refresh.dirty) dirty.add(functionId);
				break;
			}
			case "summary":
				budgets = (record as unknown as { budgets: PrimaryTrace["budgets"] }).budgets;
				break;
		}
	}
	if (header === undefined || loop === undefined || budgets === undefined)
		throw new Error("primary trace lacks its header, loop or summary record");
	if (header.schema !== 1)
		throw new Error(`unsupported primary trace schema ${header.schema}`);
	if (header.phases.join() !== CORE_PRIMARY_PHASES.join())
		throw new Error(`primary trace phases ${header.phases.join()} differ from Core's`);
	const ordinalOf = new Map<number, number>();
	for (const record of records) ordinalOf.set(record.function, record.ordinal);
	const sessions = records.map((record, index): PrimaryTraceSession => {
		if (record.ordinal !== index)
			throw new Error(
				`session ${index} carries ordinal ${record.ordinal}; the trace is out of order`,
			);
		const earlier = (ordinals: Iterable<number>) =>
			[...new Set([...ordinals].filter((ordinal) => ordinal < index))].sort(
				(left, right) => left - right,
			);
		const sessionQueries = queries.get(index);
		const rescanned = rescans.get(index);
		const cell: Array<number> = [];
		const rescan: Array<number> = [];
		const direct: Array<number> = [];
		let directReadFunctions = 0;
		for (const read of record.reads) {
			if (read.via !== "cell") directReadFunctions++;
			if (read.ordinal === null) continue;
			if (read.via !== "direct")
				(rescanned?.has(read.function) === true &&
				sessionQueries?.writers.has(read.ordinal) !== true &&
				sessionQueries?.analyzed.has(read.function) !== true
					? rescan
					: cell
				).push(read.ordinal);
			if (read.via !== "cell") direct.push(read.ordinal);
		}
		if (sessionQueries !== undefined) {
			cell.push(...sessionQueries.writers);
			for (const functionId of sessionQueries.analyzed) {
				const ordinal = ordinalOf.get(functionId);
				if (ordinal !== undefined) cell.push(ordinal);
			}
		}
		let appends = 0;
		let sharedWrites = 0;
		for (const [tag, count] of Object.entries(record.sharedWriteCounts))
			if (tag.startsWith("append:")) appends += count;
			else sharedWrites += count;
		return {
			ordinal: index,
			function: record.function,
			name: record.name,
			phaseNs: record.phaseNs,
			totalNs: record.totalNs,
			sharedNs: record.sharedNs,
			instructionsBefore: record.size.before.instructions,
			instructionsAfter: record.size.after.instructions,
			firstSerial:
				record.firstSerial === null
					? null
					: { reason: record.firstSerial.reason, atNs: record.firstSerial.atNs },
			reasons: Object.keys(record.serial).sort(),
			appends,
			sharedWrites,
			publishedMask: record.published.mask,
			publishesData: record.published.versions.includes("data"),
			queryKeys: sessionQueries?.keys.size ?? 0,
			changingKeys: [...(sessionQueries?.keys ?? [])].filter((key) => changing.has(key))
				.length,
			directReadFunctions,
			cellDependencies: earlier(cell),
			rescanDependencies: earlier(rescan),
			directDependencies: earlier(direct),
		};
	});
	return { host: header.host, phases: header.phases, loop, sessions, budgets };
}

/** Converts trace nanoseconds to reference nanoseconds, per phase where the reference has phases. */
interface Scaling {
	readonly phaseFactors: ReadonlyArray<number>;
	/** Applies to time outside the five phases, inside or between sessions. */
	readonly overallFactor: number;
	readonly sessionNs: Float64Array;
	/** Loop time outside sessions, per session; the owner pays it at each commit. */
	readonly glueNs: number;
	readonly serialLoopNs: number;
}

function scaling(trace: PrimaryTrace, reference: SerialReference): Scaling {
	const tracePhaseNs = CORE_PRIMARY_PHASES.map((_, phase) =>
		trace.sessions.reduce((sum, session) => sum + session.phaseNs[phase]!, 0),
	);
	const tracePhaseTotal = tracePhaseNs.reduce((sum, ns) => sum + ns, 0);
	const overallFactor = reference.primaryNs / tracePhaseTotal;
	const phaseFactors =
		reference.phaseNs === undefined
			? tracePhaseNs.map(() => overallFactor)
			: tracePhaseNs.map((ns, phase) =>
					ns === 0 ? overallFactor : reference.phaseNs![phase]! / ns,
				);
	const sessionNs = new Float64Array(trace.sessions.length);
	let sessionSum = 0;
	for (const session of trace.sessions) {
		let phases = 0;
		let scaled = 0;
		for (let phase = 0; phase < phaseFactors.length; phase++) {
			phases += session.phaseNs[phase]!;
			scaled += session.phaseNs[phase]! * phaseFactors[phase]!;
		}
		sessionNs[session.ordinal] = scaled + (session.totalNs - phases) * overallFactor;
		sessionSum += session.totalNs;
	}
	const glueNs =
		((trace.loop.primaryNs - sessionSum) * overallFactor) /
		Math.max(1, trace.sessions.length);
	const serialLoopNs =
		sessionNs.reduce((sum, ns) => sum + ns, 0) + glueNs * trace.sessions.length;
	return { phaseFactors, overallFactor, sessionNs, glueNs, serialLoopNs };
}

/**
 * Checks that the trace can stand for the serial loop: sessions in original order, phases
 * inside their session, and loop time outside sessions within `serialTolerance`. One
 * participant must then replay the loop's time exactly and commit in original order.
 */
export function checkSerialReproduction(
	trace: PrimaryTrace,
	parameters: ReplayParameters,
): { sessionSumNs: number; gapNs: number; gapShare: number; replayNs: number } {
	const resolutionNs = 1_000;
	let sessionSumNs = 0;
	for (const session of trace.sessions) {
		const phases = session.phaseNs.reduce((sum, ns) => sum + ns, 0);
		if (phases > session.totalNs + resolutionNs * session.phaseNs.length)
			throw new Error(
				`session ${session.ordinal}: phases take ${phases} ns of a ${session.totalNs} ns session`,
			);
		sessionSumNs += session.totalNs;
	}
	const gapNs = trace.loop.primaryNs - sessionSumNs;
	const gapShare = gapNs / trace.loop.primaryNs;
	if (
		gapNs < -resolutionNs * trace.sessions.length ||
		gapShare > parameters.serialTolerance
	)
		throw new Error(
			`sessions sum to ${sessionSumNs} ns of a ${trace.loop.primaryNs} ns loop (${(gapShare * 100).toFixed(2)}% outside sessions)`,
		);
	const identity: SerialReference = {
		label: "trace",
		wallNs: trace.loop.primaryNs,
		phaseNs: undefined,
		primaryNs: trace.sessions.reduce(
			(sum, session) => sum + session.phaseNs.reduce((inner, ns) => inner + ns, 0),
			0,
		),
	};
	const scaled = scaling(trace, identity);
	const order: Array<number> = [];
	const result = simulate(
		prepareSessions(trace, scaled, ZERO_COSTS, "A", 1),
		1,
		"dynamic-batches",
		"A",
		ZERO_COSTS,
		order,
	);
	const replayNs = result.makespanNs;
	if (Math.abs(replayNs - trace.loop.primaryNs) > resolutionNs)
		throw new Error(
			`one participant replays ${replayNs} ns of a ${trace.loop.primaryNs} ns loop`,
		);
	order.forEach((ordinal, index) => {
		if (ordinal !== index)
			throw new Error(`one participant committed ${ordinal} at position ${index}`);
	});
	if (order.length !== trace.sessions.length)
		throw new Error(
			`one participant committed ${order.length} of ${trace.sessions.length} sessions`,
		);
	return { sessionSumNs, gapNs, gapShare, replayNs };
}

const ZERO_COSTS: ReplayParameters = Object.freeze({
	...DEFAULT_PARAMETERS,
	dispatchNs: 0,
	batchNs: 0,
	transferNsPerInstruction: 0,
	factNs: 0,
	validationNsPerFact: 0,
	commitNs: 0,
	appendMergeNs: 0,
	ownerSetupNs: 0,
	workerSetupNs: 0,
	gcCoresPerParticipant: 0,
	bandwidthSlowdownPerParticipant: 0,
});

/**
 * Work stretch when `active` participants compute at once on average: their mutators and GC
 * helpers share the CPU quota, and each extra one costs memory bandwidth.
 */
export function concurrencyStretch(active: number, parameters: ReplayParameters): number {
	if (active <= 1) return 1;
	const cores =
		(active * (1 + parameters.gcCoresPerParticipant)) / parameters.cpuQuotaCores;
	return (
		Math.max(1, cores) * (1 + parameters.bandwidthSlowdownPerParticipant * (active - 1))
	);
}

function ownerOnly(
	session: PrimaryTraceSession,
	model: ReplayModel,
	parameters: ReplayParameters,
	budgetsCommute: boolean,
): boolean {
	switch (model) {
		case "A":
			return session.firstSerial !== null;
		case "A-merge":
			return session.reasons.some((reason) => reason !== "shared-append");
		default:
			return (
				session.sharedWrites > 0 ||
				session.queryKeys + session.directReadFunctions > parameters.maxPacketFacts ||
				(!budgetsCommute && session.reasons.includes("budget-charge"))
			);
	}
}

/**
 * Budget charges from workers can be summed at commit when no budget binds even if every
 * charged query ran twice (a retry recharges); otherwise charge order decides denials.
 */
function budgetsCommute(trace: PrimaryTrace): boolean {
	return (
		trace.budgets.proof.visits * 2 < trace.budgets.proof.limit &&
		trace.budgets.precheck.visits * 2 < trace.budgets.precheck.limit
	);
}

const STALE_CAUSES = ["cell", "direct", "data"] as const;
type StaleCause = (typeof STALE_CAUSES)[number];

/** Relevant earlier dependencies per session: every one, the latest, and the latest per cause. */
function dependencies(
	trace: PrimaryTrace,
	parameters: ReplayParameters,
): {
	all: Array<Array<number>>;
	latest: Int32Array;
	latestBy: Record<StaleCause, Int32Array>;
	latestEstimated: Int32Array;
} {
	const n = trace.sessions.length;
	const all: Array<Array<number>> = [];
	const latest = new Int32Array(n).fill(-1);
	const latestEstimated = new Int32Array(n).fill(-1);
	const latestBy = {
		cell: new Int32Array(n).fill(-1),
		direct: new Int32Array(n).fill(-1),
		data: new Int32Array(n).fill(-1),
	};
	let dataPublisher = -1;
	for (const session of trace.sessions) {
		const relevant = new Set<number>();
		const j = session.ordinal;
		const cell =
			parameters.rescanDependencies === 0
				? session.cellDependencies
				: [...session.cellDependencies, ...session.rescanDependencies];
		for (const ordinal of cell)
			if ((trace.sessions[ordinal]!.publishedMask & parameters.cellChangeMask) !== 0) {
				relevant.add(ordinal);
				latestBy.cell[j] = Math.max(latestBy.cell[j]!, ordinal);
			}
		for (const ordinal of session.directDependencies)
			if (
				(trace.sessions[ordinal]!.publishedMask & parameters.directReadChangeMask) !==
				0
			) {
				relevant.add(ordinal);
				latestBy.direct[j] = Math.max(latestBy.direct[j]!, ordinal);
			}
		// A program data change clears every cell memo, so any query can see it.
		if (session.queryKeys > 0 && dataPublisher >= 0) {
			relevant.add(dataPublisher);
			latestBy.data[j] = dataPublisher;
		}
		const sorted = [...relevant].sort((left, right) => left - right);
		all.push(sorted);
		latest[j] = sorted.length === 0 ? -1 : sorted[sorted.length - 1]!;
		latestEstimated[j] = session.changingKeys > 0 ? latest[j] : latestBy.direct[j]!;
		if (session.publishesData) dataPublisher = j;
	}
	return { all, latest, latestBy, latestEstimated };
}

interface SimSession {
	readonly ordinal: number;
	readonly owner: boolean;
	/** Whole session on whichever participant runs it, as in the serial loop. */
	readonly work: number;
	/** Worker part when the owner answers the shared queries while preparing the packet. */
	readonly workerWork: number;
	readonly prep: number;
	readonly workerExtra: number;
	readonly commitRemote: number;
	readonly commitLocal: number;
	readonly glue: number;
	readonly facts: number;
	readonly latestDependency: number;
	readonly latestBy: Readonly<Record<StaleCause, number>>;
}

let cachedDependencies:
	| { trace: PrimaryTrace; masks: string; value: ReturnType<typeof dependencies> }
	| undefined;

function dependenciesFor(trace: PrimaryTrace, parameters: ReplayParameters) {
	const masks = `${parameters.cellChangeMask}:${parameters.directReadChangeMask}:${parameters.rescanDependencies}`;
	if (cachedDependencies?.trace !== trace || cachedDependencies.masks !== masks)
		cachedDependencies = { trace, masks, value: dependencies(trace, parameters) };
	return cachedDependencies.value;
}

function prepareSessions(
	trace: PrimaryTrace,
	scaled: Scaling,
	parameters: ReplayParameters,
	model: ReplayModel,
	stretch: number,
): Array<SimSession> {
	const commute = budgetsCommute(trace);
	const { latest, latestBy, latestEstimated } = dependenciesFor(trace, parameters);
	const estimated = model === "B-estimated";
	const modelB = model.startsWith("B");
	return trace.sessions.map((session) => {
		const owner = ownerOnly(session, model, parameters, commute);
		const work = scaled.sessionNs[session.ordinal]! * stretch;
		const shared = modelB
			? Math.min(work, session.sharedNs * scaled.overallFactor * stretch)
			: 0;
		const facts = modelB ? session.queryKeys + session.directReadFunctions : 0;
		const appends = model === "A" ? 0 : session.appends;
		const transfer = parameters.transferNsPerInstruction;
		const validation = parameters.validationNsPerFact * facts;
		const merge = parameters.appendMergeNs * appends;
		return {
			ordinal: session.ordinal,
			owner,
			work,
			workerWork: work - shared,
			prep:
				parameters.dispatchNs +
				transfer * session.instructionsBefore +
				parameters.factNs * facts +
				shared,
			workerExtra: transfer * (session.instructionsBefore + session.instructionsAfter),
			commitRemote:
				parameters.commitNs +
				transfer * session.instructionsAfter +
				validation +
				merge +
				scaled.glueNs,
			commitLocal: parameters.commitNs + validation + merge + scaled.glueNs,
			glue: scaled.glueNs,
			facts,
			latestDependency: !modelB
				? -1
				: estimated
					? latestEstimated[session.ordinal]!
					: latest[session.ordinal]!,
			latestBy: {
				cell:
					modelB && (!estimated || session.changingKeys > 0)
						? latestBy.cell[session.ordinal]!
						: -1,
				direct: modelB ? latestBy.direct[session.ordinal]! : -1,
				data:
					modelB && (!estimated || session.changingKeys > 0)
						? latestBy.data[session.ordinal]!
						: -1,
			},
		};
	});
}

export interface ScheduleResult {
	readonly makespanNs: number;
	readonly owner: {
		readonly ownerOnlyNs: number;
		readonly headNs: number;
		readonly sideNs: number;
		readonly prepNs: number;
		readonly commitNs: number;
		readonly rerunNs: number;
		readonly idleNs: number;
	};
	readonly workerBusyNs: ReadonlyArray<number>;
	readonly ownerOnlySessions: number;
	readonly workerSessions: number;
	readonly ownerSideSessions: number;
	readonly headSessions: number;
	readonly batches: number;
	readonly packetFacts: number;
	readonly possiblyStale: number;
	/** Possibly stale sessions per cause; a session can have several. */
	readonly staleCauses: Readonly<Record<StaleCause, number>>;
	readonly retries: number;
	readonly wastedNs: number;
	readonly maxStaged: number;
}

/** Picks a deterministic, evenly spread `share` of ordinals. */
function retried(ordinal: number, share: number): boolean {
	return share >= 1 || Math.imul(ordinal + 1, 0x9e3779b1) >>> 0 < share * 2 ** 32;
}

const UNSTARTED = 0;
const RUNNING = 1;

/**
 * Event-driven replay with one owner (participant 0) and `participants - 1` workers. The
 * owner commits in original order, runs owner-only sessions and unclaimed heads at their
 * turn, prepares every worker batch, and computes ahead itself only when a session fits
 * before the head's result arrives. Workers only run what the owner hands them.
 */
function simulate(
	sessions: ReadonlyArray<SimSession>,
	participants: number,
	schedule: ReplaySchedule,
	model: ReplayModel,
	parameters: ReplayParameters,
	commitOrder?: Array<number>,
): ScheduleResult {
	const n = sessions.length;
	const workers = participants - 1;
	const status = new Uint8Array(n);
	const finishAt = new Float64Array(n);
	const dispatchedAt = new Int32Array(n);
	const onWorker = new Uint8Array(n);
	const busyUntil = new Float64Array(workers).fill(parameters.workerSetupNs);
	const workerBusy = new Float64Array(workers);
	const owner = {
		ownerOnlyNs: 0,
		headNs: 0,
		sideNs: 0,
		prepNs: 0,
		commitNs: 0,
		rerunNs: 0,
		idleNs: 0,
	};
	const counts = {
		ownerOnlySessions: 0,
		workerSessions: 0,
		ownerSideSessions: 0,
		headSessions: 0,
		batches: 0,
		packetFacts: 0,
		possiblyStale: 0,
		staleCauses: { cell: 0, direct: 0, data: 0 },
		retries: 0,
		wastedNs: 0,
		maxStaged: 0,
	};
	const speculative =
		model === "B-retry" || model === "B-estimated" || model === "B-no-retry";
	const retries = model === "B-retry" || model === "B-estimated";
	const waitsForDependencies = model === "B-wait";
	const groups =
		schedule === "fixed-groups" ? fixedGroups(sessions, participants) : undefined;
	const groupNext = new Int32Array(participants);
	let staged = 0;
	let front = 0;
	let c = 0;
	// Without workers the loop is the serial one and needs no snapshot.
	let t = workers > 0 ? parameters.ownerSetupNs : 0;
	owner.prepNs += t;

	const ready = (j: number) =>
		status[j] === UNSTARTED &&
		j !== c &&
		!sessions[j]!.owner &&
		(!waitsForDependencies || sessions[j]!.latestDependency < c);
	const inWindow = (j: number) => j < c + parameters.lookahead;
	const advanceFront = () => {
		if (front < c) front = c;
		while (front < n && status[front] !== UNSTARTED) front++;
	};
	const takeBatch = (
		participant: number,
		single: boolean,
		fitsNs: number,
	): Array<number> => {
		const batch: Array<number> = [];
		let work = 0;
		const limit = single ? 1 : parameters.maxBatchSessions;
		if (groups !== undefined) {
			const group = groups[participant]!;
			let index = groupNext[participant]!;
			while (index < group.length && status[group[index]!] !== UNSTARTED) index++;
			groupNext[participant] = index;
			while (
				index < group.length &&
				batch.length < limit &&
				work < parameters.batchTargetNs
			) {
				const j = group[index]!;
				if (!ready(j) || sessions[j]!.work > fitsNs) break;
				batch.push(j);
				work += sessions[j]!.work;
				index++;
			}
			return batch;
		}
		advanceFront();
		if (schedule === "largest-ready-first") {
			let best = -1;
			for (let j = front; j < n && inWindow(j); j++)
				if (
					ready(j) &&
					sessions[j]!.work <= fitsNs &&
					(best < 0 || sessions[j]!.work > sessions[best]!.work)
				)
					best = j;
			if (best >= 0) batch.push(best);
			return batch;
		}
		for (
			let j = front;
			j < n && inWindow(j) && batch.length < limit && work < parameters.batchTargetNs;
			j++
		)
			if (ready(j) && sessions[j]!.work <= fitsNs) {
				batch.push(j);
				work += sessions[j]!.work;
			}
		return batch;
	};
	const commit = (j: number, cost: number) => {
		const session = sessions[j]!;
		const stale = speculative && dispatchedAt[j]! <= session.latestDependency;
		if (stale) {
			counts.possiblyStale++;
			for (const cause of STALE_CAUSES)
				if (dispatchedAt[j]! <= session.latestBy[cause]) counts.staleCauses[cause]++;
		}
		if (stale && retries && (model !== "B-retry" || retried(j, parameters.retryShare))) {
			const validation = parameters.validationNsPerFact * session.facts;
			counts.retries++;
			counts.wastedNs += onWorker[j] === 1 ? session.workerWork : session.work;
			owner.commitNs += validation;
			owner.rerunNs += session.work + session.glue;
			t += validation + session.work + session.glue;
		} else {
			owner.commitNs += cost;
			t += cost;
		}
		staged--;
		commitOrder?.push(j);
		c++;
	};

	while (c < n) {
		const head = sessions[c]!;
		if (status[c] === RUNNING && finishAt[c]! <= t) {
			commit(c, onWorker[c] === 1 ? head.commitRemote : head.commitLocal);
			continue;
		}
		// Preparing a batch is short next to a session, so idle workers go first.
		let waiting: Array<number> = [];
		for (let worker = 0; worker < workers; worker++)
			if (busyUntil[worker]! <= t) waiting.push(worker);
		waiting = waiting.sort(
			(left, right) => busyUntil[left]! - busyUntil[right]! || left - right,
		);
		let served = false;
		for (const worker of waiting) {
			const batch = takeBatch(worker + 1, false, Infinity);
			if (batch.length === 0) continue;
			let prep = parameters.batchNs;
			for (const j of batch) prep += sessions[j]!.prep;
			owner.prepNs += prep;
			t += prep;
			counts.batches++;
			let at = t;
			for (const j of batch) {
				const session = sessions[j]!;
				status[j] = RUNNING;
				onWorker[j] = 1;
				dispatchedAt[j] = c;
				at += session.workerExtra + session.workerWork;
				finishAt[j] = at;
				workerBusy[worker] =
					workerBusy[worker]! + session.workerExtra + session.workerWork;
				counts.workerSessions++;
				counts.packetFacts += session.facts;
			}
			busyUntil[worker] = at;
			staged += batch.length;
			counts.maxStaged = Math.max(counts.maxStaged, staged);
			served = true;
			break;
		}
		if (served) continue;
		if (status[c] === UNSTARTED) {
			status[c] = RUNNING;
			const ns = head.work + head.glue;
			if (head.owner) {
				owner.ownerOnlyNs += ns;
				counts.ownerOnlySessions++;
			} else {
				owner.headNs += ns;
				counts.headSessions++;
			}
			t += ns;
			commitOrder?.push(c);
			c++;
			continue;
		}
		// The head runs on a worker: compute ahead only what finishes before its result.
		const headReady = finishAt[c]!;
		const side = takeBatch(0, true, headReady - t);
		if (side.length === 1) {
			const j = side[0]!;
			status[j] = RUNNING;
			dispatchedAt[j] = c;
			t += sessions[j]!.work;
			finishAt[j] = t;
			owner.sideNs += sessions[j]!.work;
			counts.ownerSideSessions++;
			staged++;
			counts.maxStaged = Math.max(counts.maxStaged, staged);
			continue;
		}
		let next = headReady;
		for (let worker = 0; worker < workers; worker++)
			if (busyUntil[worker]! > t && busyUntil[worker]! < next) next = busyUntil[worker]!;
		if (!(next > t) || !Number.isFinite(next))
			throw new Error(
				`replay stalled at session ${c} (${schedule}, ${model}, ${participants})`,
			);
		owner.idleNs += next - t;
		t = next;
	}
	return { makespanNs: t, owner, workerBusyNs: [...workerBusy], ...counts };
}

/** Contiguous ordinal ranges of eligible sessions with equal work; group 0 is the owner's. */
function fixedGroups(
	sessions: ReadonlyArray<SimSession>,
	participants: number,
): Array<Array<number>> {
	const eligible = sessions.filter((session) => !session.owner);
	const total = eligible.reduce((sum, session) => sum + session.work, 0);
	const groups: Array<Array<number>> = Array.from({ length: participants }, () => []);
	let done = 0;
	for (const session of eligible) {
		const group = Math.min(participants - 1, Math.floor((done / total) * participants));
		groups[group]!.push(session.ordinal);
		done += session.work;
	}
	return groups;
}

export interface LowerBound {
	readonly totalNs: number;
	readonly ownerNs: number;
	readonly chainNs: number;
	readonly largestNs: number;
	readonly perParticipantNs: number;
	readonly boundNs: number;
	readonly binding: "work" | "owner" | "chain" | "largest";
}

/**
 * 0.4.1: the loop cannot finish before its work divided over the participants, the owner's
 * mandatory work, the dependency chain under ordered commit, or its largest session. Costs
 * are zero and the work is unstretched. With ordered commit the chain already contains every
 * owner session and the largest one; those terms stay separate to match the page's estimate.
 */
export function lowerBound(
	work: ReadonlyArray<number>,
	glueNs: number,
	owner: ReadonlyArray<boolean>,
	edges: ReadonlyArray<ReadonlyArray<number>> | undefined,
	participants: number,
	forward = false,
): LowerBound {
	const n = work.length;
	const commit = new Float64Array(n);
	const finish = new Float64Array(n);
	let totalNs = 0;
	let ownerNs = 0;
	let largestNs = 0;
	let previous = 0;
	for (let j = 0; j < n; j++) {
		totalNs += work[j]! + glueNs;
		if (owner[j]) ownerNs += work[j]!;
		ownerNs += glueNs;
		largestNs = Math.max(largestNs, work[j]!);
		let start = 0;
		if (owner[j]) start = previous;
		else
			for (const k of edges?.[j] ?? [])
				start = Math.max(start, forward ? finish[k]! : commit[k]!);
		finish[j] = start + work[j]!;
		commit[j] = Math.max(previous, finish[j]!) + glueNs;
		previous = commit[j]!;
	}
	const chainNs = previous;
	const perParticipantNs = totalNs / participants;
	const terms = {
		work: perParticipantNs,
		owner: ownerNs,
		chain: chainNs,
		largest: largestNs,
	};
	let binding: LowerBound["binding"] = "work";
	for (const key of ["owner", "chain", "largest"] as const)
		if (terms[key] > terms[binding]) binding = key;
	return {
		totalNs,
		ownerNs,
		chainNs,
		largestNs,
		perParticipantNs,
		boundNs: terms[binding],
		binding,
	};
}

export interface ReplayRun {
	readonly model: ReplayModel;
	readonly schedule: ReplaySchedule;
	readonly participants: number;
	readonly stretch: number;
	readonly loopNs: number;
	readonly savingNs: number;
	readonly savingShareOfWall: number;
	readonly result: ScheduleResult;
}

export interface ReplayReport {
	readonly trace: {
		readonly host: string;
		readonly sessions: number;
		readonly loop: PrimaryTrace["loop"];
		readonly budgets: PrimaryTrace["budgets"];
	};
	readonly reference: SerialReference;
	readonly parameters: ReplayParameters;
	readonly parameterNotes: Record<keyof ReplayParameters, string>;
	readonly models: Record<ReplayModel, string>;
	readonly scaling: {
		readonly phaseFactors: ReadonlyArray<number>;
		readonly overallFactor: number;
		readonly glueNs: number;
	};
	readonly serial: ReturnType<typeof checkSerialReproduction> & {
		readonly scaledLoopNs: number;
	};
	readonly assumptions: ReadonlyArray<{
		readonly check: string;
		readonly holds: boolean;
		readonly detail: string;
	}>;
	readonly modelA: {
		readonly eligibleNs: number;
		readonly eligibleShare: number;
		readonly eligibleSessions: number;
		readonly largestEligibleNs: number;
		readonly largestSessionNs: number;
		readonly ownerNs: number;
		readonly chainNs: number;
		readonly wastedBeforeRejectionNs: number;
		readonly firstReasons: Record<
			string,
			{ sessions: number; ns: number; beforeNs: number }
		>;
		readonly mergeEligibleNs: number;
		readonly mergeEligibleShare: number;
	};
	readonly modelB: {
		readonly ownerOnlySessions: number;
		readonly ownerOnlyNs: number;
		readonly packetFacts: {
			readonly total: number;
			readonly p50: number;
			readonly p99: number;
			readonly max: number;
		};
		readonly sessionsWithRelevantDependency: number;
		readonly dependencyDistance: {
			readonly p50: number;
			readonly p90: number;
			readonly withinLookahead: number;
		};
		readonly ownerAnswerNs: number;
	};
	readonly bounds: Record<
		string,
		LowerBound & { readonly participants: number; readonly savingNs: number }
	>;
	readonly runs: ReadonlyArray<ReplayRun>;
	readonly sensitivity: ReadonlyArray<{
		readonly parameter: keyof ReplayParameters;
		readonly value: number;
		readonly savings: Record<string, number>;
	}>;
	readonly verdict: {
		readonly neededNs: number;
		readonly optimisticSavingNs: number;
		readonly committedFactsSavingNs: number;
		/** Largest share of possibly stale sessions that may fail validation for B-retry to pass. */
		readonly breakEvenRetryShare: number | null;
		readonly bestDefensible: {
			readonly model: ReplayModel;
			readonly schedule: ReplaySchedule;
			readonly savingNs: number;
		};
		readonly bestOptimistic: {
			readonly model: ReplayModel;
			readonly schedule: ReplaySchedule;
			readonly savingNs: number;
		};
		readonly decision: "stop" | "hold" | "proceed";
		readonly disputed: ReadonlyArray<string>;
	};
}

// Models whose costed schedule may admit a pilot. B-wait knows the recorded reads before
// dispatch and B-no-retry assumes no stale answer, so both only bound what B could reach.
const DEFENSIBLE_MODELS: ReadonlyArray<ReplayModel> = ["A", "A-merge", "B-retry"];
const SENSITIVITY: ReadonlyArray<
	readonly [keyof ReplayParameters, ReadonlyArray<number>]
> = [
	["dispatchNs", [500, 20_000]],
	["batchNs", [2_000, 100_000]],
	["transferNsPerInstruction", [5, 100]],
	["factNs", [250, 5_000]],
	["validationNsPerFact", [100, 2_000]],
	["commitNs", [2_000, 50_000]],
	["appendMergeNs", [1_000, 50_000]],
	["ownerSetupNs", [0, 200_000_000]],
	["workerSetupNs", [0, 500_000_000]],
	["gcCoresPerParticipant", [1.04, 1.5]],
	["cpuQuotaCores", [4, 6, 11]],
	["bandwidthSlowdownPerParticipant", [0, 0.15]],
	["lookahead", [32, 4096]],
	["batchTargetNs", [500_000, 10_000_000]],
	["maxPacketFacts", [64, Number.MAX_SAFE_INTEGER]],
	["directReadChangeMask", [CELL_PROOF_CHANGES]],
	["rescanDependencies", [0]],
];
const SENSITIVITY_MODELS: ReadonlyArray<ReplayModel> = [
	"A-merge",
	"B-wait",
	"B-retry",
	"B-estimated",
	"B-no-retry",
];

function percentile(sorted: ReadonlyArray<number>, share: number): number {
	return sorted.length === 0
		? 0
		: sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * share))]!;
}

export function replayPrimaryTrace(
	trace: PrimaryTrace,
	reference: SerialReference,
	parameters: ReplayParameters = DEFAULT_PARAMETERS,
	options: { readonly sensitivity?: boolean } = {},
): ReplayReport {
	const serialCheck = checkSerialReproduction(trace, parameters);
	const scaled = scaling(trace, reference);
	const serial = { ...serialCheck, scaledLoopNs: scaled.serialLoopNs };
	const sessions = trace.sessions;
	const work = [...scaled.sessionNs];
	const commute = budgetsCommute(trace);
	const deps = dependenciesFor(trace, parameters);

	const run = (
		model: ReplayModel,
		schedule: ReplaySchedule,
		participants: number,
		chosen: ReplayParameters,
	): ReplayRun => {
		// The stretch follows the schedule's average concurrency, which the stretch changes
		// in turn; a few fixed-point steps settle it to well under a percent.
		let stretch = concurrencyStretch(participants, chosen);
		let result = simulate(
			prepareSessions(trace, scaled, chosen, model, stretch),
			participants,
			schedule,
			model,
			chosen,
		);
		for (let step = 0; step < 6; step++) {
			const busy =
				result.makespanNs -
				result.owner.idleNs +
				result.workerBusyNs.reduce((total, ns) => total + ns, 0);
			const next = concurrencyStretch(busy / result.makespanNs, chosen);
			if (Math.abs(next - stretch) < 1e-3) break;
			stretch = next;
			result = simulate(
				prepareSessions(trace, scaled, chosen, model, stretch),
				participants,
				schedule,
				model,
				chosen,
			);
		}
		const savingNs = scaled.serialLoopNs - result.makespanNs;
		return {
			model,
			schedule,
			participants,
			stretch,
			loopNs: result.makespanNs,
			savingNs,
			savingShareOfWall: savingNs / reference.wallNs,
			result,
		};
	};
	const runs: Array<ReplayRun> = [];
	for (const model of REPLAY_MODELS)
		for (const schedule of REPLAY_SCHEDULES)
			for (let participants = 1; participants <= 4; participants++)
				runs.push(run(model, schedule, participants, parameters));
	for (const single of runs)
		if (
			single.participants === 1 &&
			Math.abs(single.loopNs - scaled.serialLoopNs) > 1_000
		)
			throw new Error(
				`${single.model} ${single.schedule} with one participant replays ${single.loopNs} ns of the ${scaled.serialLoopNs} ns serial loop`,
			);

	const ownerA = sessions.map((session) => ownerOnly(session, "A", parameters, commute));
	const ownerMerge = sessions.map((session) =>
		ownerOnly(session, "A-merge", parameters, commute),
	);
	const ownerB = sessions.map((session) =>
		ownerOnly(session, "B-wait", parameters, commute),
	);
	const ownerBUnbounded = sessions.map((session) =>
		ownerOnly(session, "B-wait", { ...parameters, maxPacketFacts: Infinity }, commute),
	);
	const sum = (select: (index: number) => boolean) =>
		work.reduce((total, ns, index) => (select(index) ? total + ns : total), 0);
	const bounds: ReplayReport["bounds"] = {};
	const addBound = (
		name: string,
		owner: ReadonlyArray<boolean>,
		edges: ReadonlyArray<ReadonlyArray<number>> | undefined,
		forward = false,
	) => {
		for (let participants = 1; participants <= 4; participants++) {
			const bound = lowerBound(work, scaled.glueNs, owner, edges, participants, forward);
			bounds[`${name}/${participants}`] = {
				...bound,
				participants,
				savingNs: scaled.serialLoopNs - bound.boundNs,
			};
		}
	};
	addBound("A", ownerA, undefined);
	addBound("A-merge", ownerMerge, undefined);
	addBound("B-oracle", ownerBUnbounded, undefined);
	addBound("B-committed", ownerBUnbounded, deps.all);
	addBound("B-forwarded", ownerBUnbounded, deps.all, true);

	const firstReasons: ReplayReport["modelA"]["firstReasons"] = {};
	let wastedBeforeRejectionNs = 0;
	for (const session of sessions) {
		const reason = session.firstSerial?.reason ?? "none";
		const entry = (firstReasons[reason] ??= { sessions: 0, ns: 0, beforeNs: 0 });
		entry.sessions++;
		entry.ns += work[session.ordinal]!;
		const before = (session.firstSerial?.atNs ?? 0) * scaled.overallFactor;
		entry.beforeNs += before;
		wastedBeforeRejectionNs += before;
	}
	const totalWork = sum(() => true);
	const eligibleNs = sum((index) => !ownerA[index]);
	const mergeEligibleNs = sum((index) => !ownerMerge[index]);
	const factsSorted = sessions
		.map((session) => session.queryKeys + session.directReadFunctions)
		.sort((left, right) => left - right);
	const distances = sessions
		.filter((session) => deps.latest[session.ordinal]! >= 0)
		.map((session) => session.ordinal - deps.latest[session.ordinal]!)
		.sort((left, right) => left - right);

	const assumptions = [
		{
			check: "no session writes another function or program data outside appends",
			holds: sessions.every((session) => session.sharedWrites === 0),
			detail: `${sessions.filter((session) => session.sharedWrites > 0).length} sessions with shared writes; a later function's original body is then what every earlier reader saw`,
		},
		{
			check: "budget charges commute (no budget binds even if every charge ran twice)",
			holds: commute,
			detail: `proof ${trace.budgets.proof.visits} and precheck ${trace.budgets.precheck.visits} of ${CORE_STATIC_CELL_BUDGET} visits`,
		},
		{
			check: "model A eligible sessions read no other function and ask no shared query",
			holds: sessions.every(
				(session) =>
					ownerA[session.ordinal] ||
					(session.queryKeys === 0 &&
						session.cellDependencies.length === 0 &&
						session.rescanDependencies.length === 0 &&
						session.directDependencies.length === 0),
			),
			detail:
				"they can run at any time on the post-barrier state and overlap all owner work",
		},
		{
			check: "the optimizer outside the loop stays serial and unchanged",
			holds: true,
			detail: `trace: ${(trace.loop.beforeNs / 1e6).toFixed(0)} ms before and ${(trace.loop.afterNs / 1e6).toFixed(0)} ms after the loop; the saving is the loop's alone`,
		},
	];

	const pick = (models: ReadonlyArray<ReplayModel>) => {
		let best: ReplayRun | undefined;
		for (const candidate of runs)
			if (
				candidate.participants === 4 &&
				models.includes(candidate.model) &&
				(best === undefined || candidate.savingNs > best.savingNs)
			)
				best = candidate;
		return { model: best!.model, schedule: best!.schedule, savingNs: best!.savingNs };
	};
	const bestDefensible = pick(DEFENSIBLE_MODELS);
	const bestOptimistic = pick(REPLAY_MODELS);
	const neededNs = 0.05 * reference.wallNs;
	const optimisticSavingNs = bounds["B-oracle/4"]!.savingNs;
	const committedFactsSavingNs = bounds["B-committed/4"]!.savingNs;

	const sensitivity: Array<ReplayReport["sensitivity"][number]> = [];
	const disputed = new Set<string>();
	if (options.sensitivity !== false) {
		const bestSchedule = new Map<ReplayModel, ReplaySchedule>();
		for (const model of SENSITIVITY_MODELS) {
			let best: ReplayRun | undefined;
			for (const candidate of runs)
				if (
					candidate.model === model &&
					candidate.participants === 4 &&
					(best === undefined || candidate.savingNs > best.savingNs)
				)
					best = candidate;
			bestSchedule.set(model, best!.schedule);
		}
		const passes = (saving: number) => saving >= neededNs;
		for (const [parameter, values] of SENSITIVITY)
			for (const value of values) {
				const chosen = { ...parameters, [parameter]: value };
				const savings: Record<string, number> = {};
				for (const model of SENSITIVITY_MODELS) {
					const schedule = bestSchedule.get(model)!;
					const saving = run(model, schedule, 4, chosen).savingNs;
					savings[`${model}/${schedule}`] = saving;
					const base = runs.find(
						(candidate) =>
							candidate.model === model &&
							candidate.schedule === schedule &&
							candidate.participants === 4,
					)!.savingNs;
					if (passes(saving) !== passes(base))
						disputed.add(
							`${parameter}=${value} flips ${model} ${passes(saving) ? "to pass" : "to fail"}`,
						);
				}
				sensitivity.push({ parameter, value, savings });
			}
	}

	// Savings fall as the share grows, so bisection finds where B-retry stops reaching 5%.
	const retryPasses = (share: number) =>
		REPLAY_SCHEDULES.some(
			(schedule) =>
				run("B-retry", schedule, 4, { ...parameters, retryShare: share }).savingNs >=
				neededNs,
		);
	let breakEvenRetryShare: number | null = null;
	if (retryPasses(1)) breakEvenRetryShare = 1;
	else if (retryPasses(0)) {
		let low = 0;
		let high = 1;
		for (let step = 0; step < 10; step++) {
			const middle = (low + high) / 2;
			if (retryPasses(middle)) low = middle;
			else high = middle;
		}
		breakEvenRetryShare = low;
	}

	const decision: ReplayReport["verdict"]["decision"] =
		optimisticSavingNs < neededNs
			? "stop"
			: bestDefensible.savingNs >= neededNs
				? "proceed"
				: "hold";
	return {
		trace: {
			host: trace.host,
			sessions: sessions.length,
			loop: trace.loop,
			budgets: trace.budgets,
		},
		reference,
		parameters,
		parameterNotes: PARAMETER_NOTES,
		models: MODEL_NOTES,
		scaling: {
			phaseFactors: scaled.phaseFactors,
			overallFactor: scaled.overallFactor,
			glueNs: scaled.glueNs,
		},
		serial,
		assumptions,
		modelA: {
			eligibleNs,
			eligibleShare: eligibleNs / totalWork,
			eligibleSessions: ownerA.filter((owner) => !owner).length,
			largestEligibleNs: Math.max(0, ...work.filter((_, index) => !ownerA[index])),
			largestSessionNs: Math.max(0, ...work),
			ownerNs: totalWork - eligibleNs,
			chainNs: bounds["A/4"]!.chainNs,
			wastedBeforeRejectionNs,
			firstReasons,
			mergeEligibleNs,
			mergeEligibleShare: mergeEligibleNs / totalWork,
		},
		modelB: {
			ownerOnlySessions: ownerB.filter(Boolean).length,
			ownerOnlyNs: sum((index) => ownerB[index]!),
			packetFacts: {
				total: factsSorted.reduce((total, facts) => total + facts, 0),
				p50: percentile(factsSorted, 0.5),
				p99: percentile(factsSorted, 0.99),
				max: factsSorted.at(-1) ?? 0,
			},
			sessionsWithRelevantDependency: distances.length,
			dependencyDistance: {
				p50: percentile(distances, 0.5),
				p90: percentile(distances, 0.9),
				withinLookahead: distances.filter((distance) => distance <= parameters.lookahead)
					.length,
			},
			ownerAnswerNs:
				sessions.reduce((total, session) => total + session.sharedNs, 0) *
				scaled.overallFactor,
		},
		bounds,
		runs,
		sensitivity,
		verdict: {
			neededNs,
			optimisticSavingNs,
			committedFactsSavingNs,
			breakEvenRetryShare,
			bestDefensible,
			bestOptimistic,
			decision,
			disputed: [...disputed],
		},
	};
}

const ms = (ns: number) => (ns / 1e6).toFixed(0);
// Adding zero turns a rounded -0 into 0.
const s = (ns: number) => (Math.round(ns / 1e7) / 100 + 0).toFixed(2);
const pct = (share: number) => `${(share * 100).toFixed(1)}%`;

export function formatReplayReport(report: ReplayReport): string {
	const lines: Array<string> = [];
	const { reference, verdict } = report;
	lines.push(
		`trace ${report.trace.host}: ${report.trace.sessions} sessions, loop ${ms(report.trace.loop.primaryNs)} ms; reference ${reference.label}: wall ${s(reference.wallNs)} s, primary ${s(reference.primaryNs)} s`,
		`scaling: phases x ${report.scaling.phaseFactors.map((factor) => factor.toFixed(3)).join(" ")}; serial loop replays ${ms(report.serial.replayNs)} ms traced (${pct(report.serial.gapShare)} outside sessions), ${s(report.serial.scaledLoopNs)} s scaled`,
		"",
		"assumptions:",
	);
	for (const assumption of report.assumptions)
		lines.push(
			`  [${assumption.holds ? "ok" : "NO"}] ${assumption.check}: ${assumption.detail}`,
		);
	const a = report.modelA;
	lines.push(
		"",
		`0.2.1 model A: eligible ${s(a.eligibleNs)} s (${pct(a.eligibleShare)}, ${a.eligibleSessions} sessions), with append merge ${s(a.mergeEligibleNs)} s (${pct(a.mergeEligibleShare)})`,
		`  largest eligible ${ms(a.largestEligibleNs)} ms, largest session ${ms(a.largestSessionNs)} ms, owner ${s(a.ownerNs)} s, chain ${s(a.chainNs)} s, wasted before late rejection ${s(a.wastedBeforeRejectionNs)} s`,
	);
	for (const [reason, entry] of Object.entries(a.firstReasons))
		lines.push(
			`  first ${reason.padEnd(28)} ${String(entry.sessions).padStart(6)} sessions ${s(entry.ns).padStart(6)} s, before it ${s(entry.beforeNs)} s`,
		);
	const b = report.modelB;
	lines.push(
		"",
		`0.2.2 model B: ${b.ownerOnlySessions} owner-only sessions (${s(b.ownerOnlyNs)} s); packet facts total ${b.packetFacts.total}, p50 ${b.packetFacts.p50}, p99 ${b.packetFacts.p99}, max ${b.packetFacts.max}; owner answers ${ms(b.ownerAnswerNs)} ms`,
		`  ${b.sessionsWithRelevantDependency} sessions depend on an earlier relevant change; distance p50 ${b.dependencyDistance.p50}, p90 ${b.dependencyDistance.p90}, ${b.dependencyDistance.withinLookahead} within the lookahead`,
		"",
		"0.4.1 lower bounds (zero costs, unstretched), loop s and saving s:",
	);
	for (const name of ["A", "A-merge", "B-oracle", "B-committed", "B-forwarded"]) {
		const row = [1, 2, 3, 4].map((participants) => {
			const bound = report.bounds[`${name}/${participants}`]!;
			return `${s(bound.boundNs)} (${s(bound.savingNs)}, ${bound.binding})`;
		});
		const terms = report.bounds[`${name}/4`]!;
		lines.push(
			`  ${name.padEnd(12)} ${row.join("  ")}  [chain ${s(terms.chainNs)}, owner ${s(terms.ownerNs)}, largest ${ms(terms.largestNs)} ms]`,
		);
	}
	lines.push(
		"",
		"0.2.3 costed schedules, saving s at 1/2/3/4 participants (share of wall at 4):",
	);
	for (const model of REPLAY_MODELS)
		for (const schedule of REPLAY_SCHEDULES) {
			const row = report.runs.filter(
				(candidate) => candidate.model === model && candidate.schedule === schedule,
			);
			const four = row.find((candidate) => candidate.participants === 4)!;
			lines.push(
				`  ${model.padEnd(11)} ${schedule.padEnd(20)} ${row.map((candidate) => s(candidate.savingNs).padStart(6)).join(" ")}  ${pct(four.savingShareOfWall).padStart(6)}  stretch ${four.stretch.toFixed(3)}, stale ${four.result.possiblyStale} (cell ${four.result.staleCauses.cell}, direct ${four.result.staleCauses.direct}, data ${four.result.staleCauses.data}), retries ${four.result.retries}, owner idle ${ms(four.result.owner.idleNs)} ms, prep ${ms(four.result.owner.prepNs)} ms`,
			);
		}
	if (report.sensitivity.length > 0) {
		const columns = Object.keys(report.sensitivity[0]!.savings);
		lines.push("", `sensitivity at 4 participants, saving s (${columns.join(", ")}):`);
		for (const row of report.sensitivity)
			lines.push(
				`  ${`${row.parameter}=${row.value === Number.MAX_SAFE_INTEGER ? "unbounded" : row.value}`.padEnd(42)} ${columns.map((column) => s(row.savings[column]!).padStart(6)).join(" ")}`,
			);
	}
	lines.push(
		"",
		`0.4.2/0.4.3 verdict: ${verdict.decision.toUpperCase()}`,
		`  needed ${s(verdict.neededNs)} s (5% of ${s(reference.wallNs)} s); optimistic bound saves ${s(verdict.optimisticSavingNs)} s (wall ${s(reference.wallNs - verdict.optimisticSavingNs)} s), committed facts bound ${s(verdict.committedFactsSavingNs)} s (wall ${s(reference.wallNs - verdict.committedFactsSavingNs)} s)`,
		`  best defensible ${verdict.bestDefensible.model} ${verdict.bestDefensible.schedule}: ${s(verdict.bestDefensible.savingNs)} s; best optimistic ${verdict.bestOptimistic.model} ${verdict.bestOptimistic.schedule}: ${s(verdict.bestOptimistic.savingNs)} s`,
	);
	lines.push(
		verdict.breakEvenRetryShare === null
			? "  B-retry misses 5% even without retries"
			: `  B-retry reaches 5% while at most ${pct(verdict.breakEvenRetryShare)} of possibly stale sessions fail validation`,
	);
	if (verdict.disputed.length > 0)
		lines.push(`  disputed: ${verdict.disputed.join("; ")}`);
	return `${lines.join("\n")}\n`;
}

function parseNumbers(text: string, option: string): Array<number> {
	const values = text.split(",").map(Number);
	if (values.some((value) => !Number.isFinite(value) || value <= 0))
		throw new Error(`${option} needs positive numbers`);
	return values;
}

function main(): void {
	const { positionals, values } = parseArgs({
		allowPositionals: true,
		options: {
			"reference-wall-ms": { type: "string" },
			"reference-phases-ms": { type: "string" },
			"reference-primary-ms": { type: "string" },
			"reference-label": { type: "string", default: "reference" },
			set: { type: "string", multiple: true, default: [] },
			output: { type: "string" },
			help: { type: "boolean", short: "h" },
		},
	});
	if (values.help || positionals.length !== 1) {
		console.log(help);
		if (!values.help) process.exitCode = 1;
		return;
	}
	const [wallMs] = parseNumbers(values["reference-wall-ms"] ?? "", "--reference-wall-ms");
	const phases =
		values["reference-phases-ms"] === undefined
			? undefined
			: parseNumbers(values["reference-phases-ms"], "--reference-phases-ms");
	if (phases !== undefined && phases.length !== CORE_PRIMARY_PHASES.length)
		throw new Error(`--reference-phases-ms needs ${CORE_PRIMARY_PHASES.length} values`);
	const primaryMs =
		phases?.reduce((total, phase) => total + phase, 0) ??
		parseNumbers(values["reference-primary-ms"] ?? "", "--reference-primary-ms")[0]!;
	const parameters: Record<string, number> = { ...DEFAULT_PARAMETERS };
	for (const assignment of values.set) {
		const [name, value] = assignment.split("=");
		if (
			name === undefined ||
			!(name in DEFAULT_PARAMETERS) ||
			!Number.isFinite(Number(value))
		)
			throw new Error(
				`--set ${assignment}: expected one of ${Object.keys(DEFAULT_PARAMETERS).join(", ")}`,
			);
		parameters[name] = Number(value);
	}
	const tracePath = path.resolve(positionals[0]!);
	const trace = parsePrimaryTrace(readFileSync(tracePath, "utf8"));
	const report = replayPrimaryTrace(
		trace,
		{
			label: values["reference-label"],
			wallNs: wallMs! * 1e6,
			phaseNs: phases?.map((phase) => phase * 1e6),
			primaryNs: primaryMs * 1e6,
		},
		parameters as unknown as ReplayParameters,
	);
	const output = path.resolve(
		values.output ??
			path.join(
				".cache",
				"core-primary-replay",
				path.basename(tracePath).replace(/\.ndjson$/, ""),
			),
	);
	mkdirSync(output, { recursive: true });
	const text = formatReplayReport(report);
	writeFileSync(
		path.join(output, "replay.json"),
		`${JSON.stringify(report, null, "\t")}\n`,
	);
	writeFileSync(path.join(output, "replay.txt"), text);
	process.stdout.write(text);
	console.log(`\nwrote ${path.join(output, "replay.json")} and replay.txt`);
}

if (import.meta.main) main();
