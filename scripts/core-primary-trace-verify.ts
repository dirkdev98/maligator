import { readFileSync } from "node:fs";
import { parseArgs, isDeepStrictEqual } from "node:util";
import { CORE_PRIMARY_PHASES } from "../src/compiler/core/core-primary-trace.ts";

export interface PrimaryRun {
	host: "node" | "maligator";
	functions?: number;
	phaseVisits?: ReadonlyArray<number>;
	mode: "serial" | "dispatcher";
	reuse: "forced-miss" | "allowed";
}

function record(value: unknown): Record<string, unknown> {
	if (value === null || typeof value !== "object" || Array.isArray(value))
		throw new Error("expected a trace or run record");
	return value as Record<string, unknown>;
}

function count(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export function readPrimaryRun(stdout: string): PrimaryRun {
	const run = record(record(JSON.parse(stdout)).primary);
	const { host, functions, mode, reuse, phaseVisits } = run;
	if (
		(host !== "node" && host !== "maligator") ||
		(functions !== undefined && (!count(functions) || functions === 0)) ||
		(phaseVisits !== undefined &&
			(!Array.isArray(phaseVisits) || !phaseVisits.every(count))) ||
		(mode !== "serial" && mode !== "dispatcher") ||
		(reuse !== "forced-miss" && reuse !== "allowed")
	)
		throw new Error("invalid primary execution evidence in the driver report");
	return { host, functions, mode, reuse, phaseVisits };
}

/** Verify the dispatch and phase accounting against the driver's separate run evidence. */
export function verifyPrimaryTrace(ndjson: string, stdout: string) {
	const run = readPrimaryRun(stdout);
	const { functions, phaseVisits } = run;
	if (functions === undefined || phaseVisits?.length !== functions)
		throw new Error("driver report omitted primary boundary or phase visit evidence");
	const records = ndjson
		.trim()
		.split("\n")
		.map((line) => record(JSON.parse(line)));
	const [header, loop] = records;
	const summary = records.at(-1);
	if (
		header?.kind !== "header" ||
		header.schema !== 1 ||
		header.host !== run.host ||
		header.functions !== functions ||
		!isDeepStrictEqual(header.phases, CORE_PRIMARY_PHASES)
	)
		throw new Error(
			"trace header disagrees with the run's host, function count or phase order",
		);
	if (
		loop?.kind !== "loop" ||
		!count(loop.beforeNs) ||
		!count(loop.primaryNs) ||
		!count(loop.afterNs) ||
		summary?.kind !== "summary" ||
		summary.sessions !== functions ||
		summary.primaryNs !== loop.primaryNs
	)
		throw new Error("invalid primary loop or summary accounting");

	const workers = new Map<string, { usefulSessions: number; usefulNs: number }>();
	const completed = new Map<string, { usefulSessions: number; usefulNs: number }>();
	let sessions = 0;
	let sessionNs = 0;
	for (const event of records.slice(2, -1)) {
		switch (event.kind) {
			case "session": {
				if (
					sessions >= functions ||
					event.ordinal !== sessions ||
					event.function !== sessions
				)
					throw new Error(`expected session for function ${sessions} in primary order`);
				const phases = event.phaseNs;
				if (
					!Array.isArray(phases) ||
					phases.length !== CORE_PRIMARY_PHASES.length ||
					phases.some((ns: unknown) => !count(ns)) ||
					phaseVisits[sessions] !== CORE_PRIMARY_PHASES.length
				)
					throw new Error(
						`function ${sessions} is missing one of its five primary phases`,
					);
				if (
					!count(event.totalNs) ||
					phases.reduce((total: number, ns: number) => total + ns, 0) > event.totalNs
				)
					throw new Error(`invalid session time for function ${sessions}`);
				sessions++;
				sessionNs += event.totalNs;

				if (event.reuse === "hit" && run.reuse === "forced-miss")
					throw new Error(
						`reuse hit while reuse was forced to miss for function ${event.function}`,
					);
				if (run.mode === "serial") {
					if (event.worker !== undefined && event.worker !== null)
						throw new Error("serial trace assigns work to a worker");
					break;
				}
				if (event.reuse !== "miss" && event.reuse !== "hit")
					throw new Error("dispatch session is missing its reuse decision");
				if (event.worker === null) break;
				if (typeof event.worker !== "string" || event.worker.length === 0)
					throw new Error("dispatch session is missing its completing worker");
				const work = completed.get(event.worker) ?? { usefulSessions: 0, usefulNs: 0 };
				if (event.reuse === "miss") {
					work.usefulSessions++;
					work.usefulNs += event.totalNs;
				}
				completed.set(event.worker, work);
				break;
			}
			case "worker": {
				const { id, usefulSessions, usefulNs } = event;
				if (
					run.mode !== "dispatcher" ||
					typeof id !== "string" ||
					id.length === 0 ||
					workers.has(id) ||
					!count(usefulSessions) ||
					!count(usefulNs)
				)
					throw new Error("invalid or duplicate worker accounting");
				workers.set(id, { usefulSessions, usefulNs });
				break;
			}
			case "query":
			case "refresh":
			case "budget":
				if (
					event.session !== null &&
					(!count(event.session) || event.session >= functions)
				)
					throw new Error(`${event.kind} refers to an unknown primary session`);
				break;
			default:
				throw new Error(`unexpected primary trace record ${String(event.kind)}`);
		}
	}
	if (sessions !== functions)
		throw new Error(`trace accounts for ${sessions} of ${functions} primary sessions`);
	if (run.mode === "serial" && sessionNs > loop.primaryNs)
		throw new Error("serial session time exceeds primary loop time");
	for (const [id, work] of workers) {
		const actual = completed.get(id) ?? { usefulSessions: 0, usefulNs: 0 };
		if (!isDeepStrictEqual(work, actual))
			throw new Error(
				`worker ${id} claims useful work its completed sessions do not account for`,
			);
	}
	for (const id of completed.keys()) {
		if (!workers.has(id)) throw new Error(`missing accounting for worker ${id}`);
	}
	return {
		host: run.host,
		functions,
		mode: run.mode,
		reuse: run.reuse,
		sessions,
		workers: workers.size,
		primaryNs: loop.primaryNs,
	};
}

if (import.meta.main) {
	try {
		const { values, positionals } = parseArgs({
			allowPositionals: true,
			options: {
				run: { type: "string" },
				help: { type: "boolean", short: "h" },
			},
		});
		if (values.help) {
			console.log(
				"Usage: npm run bench:primary-trace-verify -- TRACE.ndjson --run DRIVER-stdout.log",
			);
		} else {
			if (positionals.length !== 1 || values.run === undefined)
				throw new Error("supply one primary trace and --run DRIVER-stdout.log");
			console.log(
				JSON.stringify(
					verifyPrimaryTrace(
						readFileSync(positionals[0]!, "utf8"),
						readFileSync(values.run, "utf8"),
					),
				),
			);
		}
	} catch (error) {
		console.error(error instanceof Error ? error.message : String(error));
		process.exitCode = 2;
	}
}
