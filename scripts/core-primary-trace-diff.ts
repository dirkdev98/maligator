import { createHash } from "node:crypto";
import {
	createReadStream,
	mkdirSync,
	readFileSync,
	readdirSync,
	writeFileSync,
} from "node:fs";
import * as path from "node:path";
import { createInterface } from "node:readline";
import { isDeepStrictEqual, parseArgs } from "node:util";
import { createGunzip } from "node:zlib";
import type { CoreStaticCellQueryResult } from "../src/compiler/core/core-primary-trace.ts";

const help = `usage: npm run bench:primary-trace-diff -- BEFORE.ndjson AFTER.ndjson
         [--before-report JSON --after-report JSON] [--before-c DIR --after-c DIR]
         [--output DIR]

Compares two schema 1 Core primary traces (plain or gzip). Match primary sessions by
name and occurrence in primary order. With unequal name counts, match only unique input
sizes within that name. Query and refresh sites use phase, pass and occurrence. Captured
keys use the matched owner and slot. Global slots and untraced IDs retain their numbers.

Writes diff.txt and diff.json (default .cache/core-primary-trace-diff/<after>). Pass
bench/self-compile.mts stdout and its C output directory for each arm to compare the
non-timing optimizer report and per-unit C bytes. Use the same absolute input root when
collecting both arms to keep embedded source paths comparable.`;

type MemoCounts = Readonly<Record<"facts" | "prechecks" | "properties", number>>;
type Size = Readonly<Record<string, number>>;
type Answer = Exclude<CoreStaticCellQueryResult, "memo-hit">;

interface Header {
	kind: "header";
	schema: number;
	host: string;
	functions: number;
	phases: Array<string>;
}

interface Session {
	kind: "session";
	ordinal: number;
	function: number;
	name: string | null;
	size: { before: Size; after: Size };
	phaseNs: Array<number>;
	totalNs: number;
	sharedNs: number;
	changeSets: number;
	edits: number;
	queries: { local: number; memoHit: number; shared: number; denied: number };
	published: { revisions: number; mask: number; versions: Array<string> };
}

interface Loop {
	kind: "loop";
	beforeNs: number;
	primaryNs: number;
	afterNs: number;
}

interface Budget {
	visits: number;
	limit: number;
	firstBind: { session: number | null; seq: number } | null;
	firstDenial: { session: number | null; seq: number } | null;
}

interface Summary {
	kind: "summary";
	sessions: number;
	queries?: number;
	budgets: { proof: Budget; precheck: Budget };
}

interface Site {
	session: number | null;
	phase: string | null;
	pass: string | null;
	ns: number;
}

interface Query extends Site {
	kind: "query";
	seq: number;
	key: string;
	op: string;
	requested: string | null;
	depth?: number;
	answer: Answer;
	result: CoreStaticCellQueryResult;
	writers: Array<number>;
	readers: number;
	analyzed: Array<number>;
	visits: { proof: [number, number]; precheck: [number, number] };
	memo?: MemoCounts;
}

interface Refresh extends Site {
	kind: "refresh";
	dirty: Array<number>;
	dataChanged: boolean;
	cleared: MemoCounts;
	rescanned: number;
}

interface IndexedRefresh {
	record: Refresh;
	dirty: Array<string>;
	observedMemoGrowth: Record<keyof MemoCounts, Array<string>>;
}

type TraceEvent =
	| Session
	| Loop
	| Header
	| Summary
	| Query
	| Refresh
	| { kind: "budget" };
const memoTables = ["facts", "prechecks", "properties"] as const;

/** A schema 1 trace must finish with its declared sessions and query records. */
export async function readPrimaryDiffTrace(
	lines: AsyncIterable<string> | Iterable<string>,
) {
	let header: Header | undefined;
	let loop: Loop | undefined;
	let summary: Summary | undefined;
	const sessions: Array<Session> = [];
	const events: Array<Query | Refresh> = [];
	const functions = new Set<number>();
	let queries = 0;
	let lineNumber = 0;
	for await (const line of lines) {
		lineNumber++;
		if (line.trim() === "") continue;
		if (summary !== undefined)
			throw new Error(`unexpected record after summary at line ${lineNumber}`);
		let record: TraceEvent;
		try {
			record = JSON.parse(line) as TraceEvent;
		} catch (error) {
			throw new Error(`invalid trace JSON at line ${lineNumber}`, { cause: error });
		}
		switch (record.kind) {
			case "header":
				if (header !== undefined || record.schema !== 1)
					throw new Error(`expected a single schema 1 header at line ${lineNumber}`);
				header = record;
				break;
			case "loop":
				if (loop !== undefined) throw new Error("duplicate primary loop record");
				loop = record;
				break;
			case "summary":
				summary = record;
				break;
			case "session":
				if (record.ordinal !== sessions.length || functions.has(record.function))
					throw new Error(
						`invalid session ordinal or duplicate function at line ${lineNumber}`,
					);
				sessions.push(record);
				functions.add(record.function);
				break;
			case "query":
				queries++;
				events.push(record);
				break;
			case "refresh":
				events.push(record);
				break;
			case "budget":
				break;
			default:
				throw new Error(`unknown primary trace record at line ${lineNumber}`);
		}
	}
	if (header === undefined || loop === undefined || summary === undefined)
		throw new Error("primary trace is missing its header, loop or summary");
	if (
		sessions.length !== header.functions ||
		sessions.length !== summary.sessions ||
		(summary.queries !== undefined && summary.queries !== queries)
	)
		throw new Error("primary trace counts do not match its header or summary");
	if (sessions.some((session) => session.phaseNs.length !== header.phases.length))
		throw new Error("primary trace session timings do not match its phases");
	if (events.some(({ session }) => session !== null && sessions[session] === undefined))
		throw new Error("primary trace event references an unknown session ordinal");
	return { header, loop, summary, sessions, events, queries };
}

type Trace = Awaited<ReturnType<typeof readPrimaryDiffTrace>>;

function groupBy<T, K>(items: ReadonlyArray<T>, keyOf: (item: T) => K): Map<K, Array<T>> {
	const groups = new Map<K, Array<T>>();
	for (const item of items) {
		const key = keyOf(item);
		const group = groups.get(key);
		if (group === undefined) groups.set(key, [item]);
		else group.push(item);
	}
	return groups;
}

function sizeKey(size: Size): string {
	return JSON.stringify(
		Object.keys(size)
			.sort()
			.map((key) => [key, size[key]]),
	);
}

function matchSessions(before: Trace, after: Trace) {
	const beforeNames = groupBy(before.sessions, (session) => session.name);
	const afterNames = groupBy(after.sessions, (session) => session.name);
	const beforeKeys = before.sessions.map(({ ordinal }) =>
		JSON.stringify(["before", ordinal]),
	);
	const afterKeys = after.sessions.map(({ ordinal }) =>
		JSON.stringify(["after", ordinal]),
	);
	const pairs: Array<{ key: string; before: Session; after: Session }> = [];
	for (const [name, originals] of beforeNames) {
		const variants = afterNames.get(name) ?? [];
		// With added same-name sessions the nth occurrence may shift. Only use shapes
		// that identify exactly one member in each trace in that case.
		const bySize =
			originals.length !== variants.length
				? {
						before: groupBy(originals, (session) => sizeKey(session.size.before)),
						after: groupBy(variants, (session) => sizeKey(session.size.before)),
					}
				: undefined;
		for (const [index, original] of originals.entries()) {
			let variant = variants[index];
			if (bySize !== undefined) {
				const shape = sizeKey(original.size.before);
				const candidates = bySize.after.get(shape);
				variant =
					bySize.before.get(shape)?.length === 1 && candidates?.length === 1
						? candidates[0]
						: undefined;
			}
			if (variant === undefined) continue;
			const key = JSON.stringify(["matched", name, index + 1]);
			beforeKeys[original.ordinal] = key;
			afterKeys[variant.ordinal] = key;
			pairs.push({ key, before: original, after: variant });
		}
	}
	pairs.sort((left, right) => left.before.ordinal - right.before.ordinal);
	return { pairs, beforeKeys, afterKeys };
}

function sessionLocation(session: Session) {
	return { ordinal: session.ordinal, function: session.function, name: session.name };
}

function sessionWork(session: Session) {
	const { size, edits, changeSets, queries, published } = session;
	return { size, edits, changeSets, queries, published };
}

function sessionTiming(session: Session) {
	const { phaseNs, totalNs, sharedNs } = session;
	return { phaseNs, totalNs, sharedNs };
}

function traceEvents(trace: Trace, sessionKeys: ReadonlyArray<string>) {
	const functionKeys = new Map(
		trace.sessions.map((session) => [session.function, sessionKeys[session.ordinal]!]),
	);
	const functionKey = (id: number) =>
		functionKeys.get(id) ?? JSON.stringify(["untraced", id]);
	const functionSet = (ids: ReadonlyArray<number>) =>
		[...new Set(ids.map(functionKey))].sort();
	const cellKey = (key: string) => {
		const [, owner, slot] = /^captured:(\d+):(\d+)$/.exec(key) ?? [];
		return owner === undefined ? key : `captured:${functionKey(Number(owner))}:${slot}`;
	};
	const queries = new Map<string, Array<Query>>();
	const refreshes = new Map<string, Array<IndexedRefresh>>();
	const memoGrowth = {
		facts: new Set<string>(),
		prechecks: new Set<string>(),
		properties: new Set<string>(),
	};
	let refreshCount = 0;
	let clearing = 0;
	let dataChanges = 0;
	let refreshNs = 0;
	let rescanned = 0;
	let memoHits = 0;
	const cleared = { facts: 0, prechecks: 0, properties: 0 };
	for (const event of trace.events) {
		const session = event.session === null ? null : sessionKeys[event.session];
		const site = [session, event.phase, event.pass];
		if (event.kind === "query") {
			const key = JSON.stringify([
				...site,
				event.op,
				cellKey(event.key),
				event.requested,
				event.depth ?? 0,
			]);
			const group = queries.get(key);
			if (group === undefined) queries.set(key, [event]);
			else group.push(event);
			if (event.result === "memo-hit") memoHits++;
			for (const table of memoTables) {
				if ((event.memo?.[table] ?? 0) > 0) memoGrowth[table].add(event.key);
			}
			continue;
		}
		const key = JSON.stringify(site);
		const record = {
			record: event,
			dirty: functionSet(event.dirty),
			observedMemoGrowth: {
				facts: [...memoGrowth.facts].sort(),
				prechecks: [...memoGrowth.prechecks].sort(),
				properties: [...memoGrowth.properties].sort(),
			},
		};
		const group = refreshes.get(key);
		if (group === undefined) refreshes.set(key, [record]);
		else group.push(record);
		refreshCount++;
		if (event.dataChanged) dataChanges++;
		if (memoTables.some((table) => event.cleared[table] > 0)) clearing++;
		for (const table of memoTables) {
			cleared[table] += event.cleared[table];
			memoGrowth[table].clear();
		}
		rescanned += event.rescanned;
		refreshNs += event.ns;
	}
	return {
		queries,
		refreshes,
		functionSet,
		counts: {
			refreshCount,
			clearing,
			dataChanges,
			cleared,
			rescanned,
			refreshNs,
			memoHits,
		},
	};
}

function* occurrences<T>(
	before: ReadonlyMap<string, Array<T>>,
	after: ReadonlyMap<string, Array<T>>,
) {
	for (const key of new Set([...before.keys(), ...after.keys()])) {
		const left = before.get(key) ?? [];
		const right = after.get(key) ?? [];
		for (let index = 0; index < Math.max(left.length, right.length); index++)
			yield {
				key,
				occurrence: index + 1,
				before: left[index] ?? null,
				after: right[index] ?? null,
			};
	}
}

function queryWork(
	query: Query,
	functions: (ids: ReadonlyArray<number>) => Array<string>,
) {
	const { result, answer, writers, readers, analyzed, visits, memo } = query;
	return {
		result,
		answer,
		writers: functions(writers),
		readers,
		analyzed: functions(analyzed),
		proofVisits: visits.proof[1] - visits.proof[0],
		precheckVisits: visits.precheck[1] - visits.precheck[0],
		memo,
	};
}

function refreshWork(refresh: IndexedRefresh) {
	const { dataChanged, cleared, rescanned } = refresh.record;
	return { dirty: refresh.dirty, dataChanged, cleared, rescanned };
}

function traceTotals(trace: Trace, alignment: ReturnType<typeof traceEvents>) {
	return {
		host: trace.header.host,
		sessions: trace.sessions.length,
		queries: trace.queries,
		loop: trace.loop,
		phaseNs: trace.header.phases.map((_, phase) =>
			trace.sessions.reduce((ns, session) => ns + session.phaseNs[phase]!, 0),
		),
		sharedNs: trace.sessions.reduce((ns, session) => ns + session.sharedNs, 0),
		budgets: trace.summary.budgets,
		...alignment.counts,
	};
}

/** Compares structural work and recorded outcomes independently of elapsed time. */
export function diffPrimaryTraces(before: Trace, after: Trace) {
	const phases = before.header.phases;
	if (!isDeepStrictEqual(phases, after.header.phases))
		throw new Error("primary trace phases differ");
	if (before.header.host !== after.header.host)
		throw new Error("primary trace hosts differ");
	const { pairs, beforeKeys, afterKeys } = matchSessions(before, after);
	const a = traceEvents(before, beforeKeys);
	const b = traceEvents(after, afterKeys);
	const sessions = pairs.flatMap((pair) => {
		const left = sessionWork(pair.before);
		const right = sessionWork(pair.after);
		return isDeepStrictEqual(left, right)
			? []
			: [
					{
						key: pair.key,
						before: {
							...sessionLocation(pair.before),
							...left,
							...sessionTiming(pair.before),
						},
						after: {
							...sessionLocation(pair.after),
							...right,
							...sessionTiming(pair.after),
						},
					},
				];
	});
	const phaseTimingChanges = pairs
		.filter((pair) => !isDeepStrictEqual(pair.before.phaseNs, pair.after.phaseNs))
		.map((pair) => ({
			session: sessionLocation(pair.before),
			beforeNs: pair.before.phaseNs,
			afterNs: pair.after.phaseNs,
		}));
	const queryChanges = [];
	for (const pair of occurrences(a.queries, b.queries)) {
		const left = pair.before === null ? null : queryWork(pair.before, a.functionSet);
		const right = pair.after === null ? null : queryWork(pair.after, b.functionSet);
		if (isDeepStrictEqual(left, right)) continue;
		queryChanges.push({
			site: pair.key,
			occurrence: pair.occurrence,
			before: pair.before === null ? null : { ...pair.before, work: left },
			after: pair.after === null ? null : { ...pair.after, work: right },
		});
	}
	const refreshChanges = [];
	for (const pair of occurrences(a.refreshes, b.refreshes)) {
		const left = pair.before === null ? null : refreshWork(pair.before);
		const right = pair.after === null ? null : refreshWork(pair.after);
		if (isDeepStrictEqual(left, right)) continue;
		refreshChanges.push({
			site: pair.key,
			occurrence: pair.occurrence,
			before: pair.before,
			after: pair.after,
		});
	}
	return {
		schema: 1,
		phases,
		totals: { before: traceTotals(before, a), after: traceTotals(after, b) },
		matchedSessions: pairs.length,
		removedSessions: before.sessions
			.filter(({ ordinal }) => beforeKeys[ordinal]!.startsWith('["before",'))
			.map(sessionLocation),
		addedSessions: after.sessions
			.filter(({ ordinal }) => afterKeys[ordinal]!.startsWith('["after",'))
			.map(sessionLocation),
		sessionWorkChanges: sessions,
		phaseTimingChanges,
		refreshChanges,
		queryChanges,
		queryAnswersChanged: queryChanges.filter(
			({ before, after }) =>
				before !== null && after !== null && before.answer !== after.answer,
		).length,
	};
}

async function readTraceFile(file: string) {
	const input = createReadStream(file);
	const stream = file.endsWith(".gz") ? input.pipe(createGunzip()) : input;
	if (stream !== input) input.on("error", (error) => stream.destroy(error));
	try {
		return await readPrimaryDiffTrace(
			createInterface({ input: stream, crlfDelay: Infinity }),
		);
	} catch (error) {
		throw new Error(
			`${file}: ${error instanceof Error ? error.message : String(error)}`,
			{ cause: error },
		);
	} finally {
		stream.destroy();
		input.destroy();
	}
}

type ReportValue =
	| null
	| boolean
	| number
	| string
	| Array<ReportValue>
	| { [key: string]: ReportValue };

function readOptimizer(file: string) {
	const { optimizer } = JSON.parse(
		readFileSync(file, "utf8"),
		(key, value: ReportValue) =>
			typeof value === "number" && /(?:Ms|Ns)$/.test(key) ? undefined : value,
	) as { optimizer?: Record<string, ReportValue> };
	if (
		optimizer === undefined ||
		optimizer === null ||
		typeof optimizer !== "object" ||
		Array.isArray(optimizer)
	)
		throw new Error(`missing optimizer report in ${file}`);
	return optimizer;
}

function reportObject(
	value: ReportValue | undefined,
): value is Record<string, ReportValue> {
	return (
		value !== null &&
		value !== undefined &&
		typeof value === "object" &&
		!Array.isArray(value)
	);
}

function diffReport(
	before: ReportValue | undefined,
	after: ReportValue | undefined,
	location: Array<string | number> = [],
): Array<{
	path: Array<string | number>;
	before?: ReportValue;
	after?: ReportValue;
}> {
	if (Array.isArray(before) && Array.isArray(after) && before.length === after.length)
		return before.flatMap((value, index) =>
			diffReport(value, after[index], [...location, index]),
		);
	if (reportObject(before) && reportObject(after))
		return [...new Set([...Object.keys(before), ...Object.keys(after)])]
			.sort()
			.flatMap((key) => diffReport(before[key], after[key], [...location, key]));
	return isDeepStrictEqual(before, after) ? [] : [{ path: location, before, after }];
}

function cUnits(directory: string) {
	const units = new Map(
		readdirSync(directory)
			.filter((file) => file.endsWith(".c"))
			.sort()
			.map((file) => {
				const bytes = readFileSync(path.join(directory, file));
				return [
					file,
					{
						bytes: bytes.length,
						sha256: createHash("sha256").update(bytes).digest("hex"),
					},
				] as const;
			}),
	);
	if (units.size === 0) throw new Error(`no C units in ${directory}`);
	return units;
}

function diffC(beforeDirectory: string, afterDirectory: string) {
	const before = cUnits(beforeDirectory);
	const after = cUnits(afterDirectory);
	const changes = [...new Set([...before.keys(), ...after.keys()])]
		.sort()
		.flatMap((file) => {
			const left = before.get(file) ?? null;
			const right = after.get(file) ?? null;
			return isDeepStrictEqual(left, right) ? [] : [{ file, before: left, after: right }];
		});
	return { before: before.size, after: after.size, changes };
}

function textSummary(
	result: ReturnType<typeof diffPrimaryTraces>,
	report: ReturnType<typeof diffReport> | null,
	c: ReturnType<typeof diffC> | null,
): string {
	const { before, after } = result.totals;
	const ms = (ns: number) => (ns / 1e6).toFixed(2);
	const rollup = (counts: MemoCounts) =>
		`${counts.facts} facts, ${counts.prechecks} prechecks, ${counts.properties} properties`;
	return `${[
		`${before.host} primary loop ${ms(before.loop.primaryNs)} -> ${ms(after.loop.primaryNs)} ms (instrumented)`,
		...result.phases.map(
			(phase, index) =>
				`  ${phase} ${ms(before.phaseNs[index]!)} -> ${ms(after.phaseNs[index]!)} ms`,
		),
		`${result.matchedSessions} matched sessions, ${result.sessionWorkChanges.length} work changes, ${result.removedSessions.length} removed, ${result.addedSessions.length} added`,
		`${result.phaseTimingChanges.length} sessions with different observed phase times`,
		`${before.refreshCount} -> ${after.refreshCount} refreshes, ${before.clearing} -> ${after.clearing} clearing entries, ${result.refreshChanges.length} records changed`,
		`  ${before.dataChanges} -> ${after.dataChanges} data-version refreshes, ${before.rescanned} -> ${after.rescanned} rescans, ${ms(before.refreshNs)} -> ${ms(after.refreshNs)} ms`,
		`  ${rollup(before.cleared)} -> ${rollup(after.cleared)} cleared`,
		`${before.queries} -> ${after.queries} queries, ${before.memoHits} -> ${after.memoHits} memo hits, ${result.queryChanges.length} records changed, ${result.queryAnswersChanged} paired answers changed`,
		`  ${before.budgets.proof.visits} -> ${after.budgets.proof.visits} proof visits, ${before.budgets.precheck.visits} -> ${after.budgets.precheck.visits} precheck visits`,
		`  ${ms(before.sharedNs)} -> ${ms(after.sharedNs)} ms in shared static-cell work`,
		report === null
			? "Optimizer report omitted"
			: `${report.length} non-timing optimizer report fields changed`,
		c === null
			? "C output omitted"
			: `${c.changes.length} C units changed, added or removed (${c.before} -> ${c.after} units)`,
		"Cleared counts are exact. Observed memo growth lists query keys associated with growth since the previous refresh. Nested queries can overlap those observations.",
		"Query answers record outcome classes. The trace carries neither the payload of proved values nor source positions for resolving shifted global slots.",
	].join("\n")}\n`;
}

async function main() {
	const { positionals, values } = parseArgs({
		allowPositionals: true,
		options: {
			help: { type: "boolean", short: "h" },
			"before-report": { type: "string" },
			"after-report": { type: "string" },
			"before-c": { type: "string" },
			"after-c": { type: "string" },
			output: { type: "string" },
		},
	});
	if (values.help) {
		console.log(help);
		return;
	}
	const [before, after] = positionals;
	const {
		"before-report": beforeReport,
		"after-report": afterReport,
		"before-c": beforeC,
		"after-c": afterC,
	} = values;
	if (
		positionals.length !== 2 ||
		before === undefined ||
		after === undefined ||
		(beforeReport === undefined) !== (afterReport === undefined) ||
		(beforeC === undefined) !== (afterC === undefined)
	)
		throw new Error(help);
	const traces = await Promise.all([readTraceFile(before), readTraceFile(after)]);
	const result = diffPrimaryTraces(...traces);
	const optimizer =
		beforeReport === undefined || afterReport === undefined
			? null
			: diffReport(readOptimizer(beforeReport), readOptimizer(afterReport));
	const cUnits =
		beforeC === undefined || afterC === undefined ? null : diffC(beforeC, afterC);
	const output =
		values.output ??
		path.join(
			".cache",
			"core-primary-trace-diff",
			path.basename(after).replace(/\.ndjson(?:\.gz)?$/, ""),
		);
	mkdirSync(output, { recursive: true });
	const json = path.join(output, "diff.json");
	const text = path.join(output, "diff.txt");
	writeFileSync(json, `${JSON.stringify({ ...result, optimizer, cUnits }, null, 2)}\n`);
	const summary = textSummary(result, optimizer, cUnits);
	writeFileSync(text, summary);
	process.stdout.write(`${summary}\n${text}\n${json}\n`);
}

if (import.meta.main) {
	main().catch((error: unknown) => {
		console.error(error instanceof Error ? error.message : String(error));
		process.exitCode = 1;
	});
}
