#!/usr/bin/env node
import { closeSync, mkdirSync, openSync, writeFileSync, writeSync } from "node:fs";
import * as path from "node:path";
import { parseArgs } from "node:util";
import { resolveBuildConfig } from "../src/build-config.ts";
import { lowerSemanticProgramToCore } from "../src/compiler/core/core-frontend.ts";
import { encodeCoreFunctionRecord } from "../src/compiler/core/core-function-record-codec.ts";
import type { CoreFunctionRecord } from "../src/compiler/core/core-function-record.ts";
import type { CoreFunctionId } from "../src/compiler/core/core-ir.ts";
import type { CorePrimarySessionMeasurement } from "../src/compiler/core/core-primary-execution.ts";
import type { CoreStaticCellQueryObservation } from "../src/compiler/core/core-primary-trace.ts";
import { CorePrimaryTrace } from "../src/compiler/core/core-primary-trace.ts";
import { optimizeCore } from "../src/compiler/core/optimize.ts";
import { analyzeEntrypoint } from "../src/compiler/pipeline/compile-program-common.ts";
import type { Attempt } from "./core-record-transport-measure.ts";
import { runRecordTransportMeasure } from "./core-record-transport-measure.ts";
import type { SelfCompileWorkload } from "./self-compile-workload.ts";
import { readFrozenSelfCompileInput } from "./self-compile-workload.ts";

const USAGE = `Usage: npm run bench:record-transport -- <frozen-input> [--case NAME] [--output DIR]
         [measure options]
       npm run bench:record-transport -- capture <frozen-input> [--case NAME] [--output DIR]
       npm run bench:record-transport -- measure <capture-dir> [--proof-reads]
         [--every N] [--limit N] [--output DIR]

Measures what moving primary attempts to a worker costs. capture compiles a frozen input
(--freeze-input of bench:quick; --case defaults to self-compile) with inline primary
attempts and writes each function record at its dispatch to records.bin (u32 ordinal,
u32 function, u32 byte length, codec v1 bytes) and each attempt's fact count and the
functions its static-cell proofs read to attempts.json. measure prices those attempts on
Node; build scripts/core-record-transport-measure.ts with --production to measure the
native host on the same folder. Without a step, capture runs and then measure.
The capture goes to --output (default .cache/core-record-transport/<time>).`;

/** Collects, per primary session, the other functions its static-cell queries read. */
class ProofReadTrace extends CorePrimaryTrace {
	readonly functions: Array<CoreFunctionId> = [];
	readonly reads: Array<Set<CoreFunctionId>> = [];
	#function: CoreFunctionId | undefined;

	override beginSession(functionId: CoreFunctionId): void {
		super.beginSession(functionId);
		this.#function = functionId;
		this.functions.push(functionId);
		this.reads.push(new Set());
	}

	override endSession(): void {
		super.endSession();
		this.#function = undefined;
	}

	override query(startedAt: number, observation: CoreStaticCellQueryObservation): void {
		super.query(startedAt, observation);
		const own = this.#function;
		if (own === undefined) return;
		const reads = this.reads.at(-1)!;
		for (const id of [
			...observation.writers,
			...observation.analyzed,
			...observation.readers,
		])
			if (id !== own) reads.add(id);
	}
}

function construct(entry: string) {
	const { semantic, facts } = analyzeEntrypoint(
		entry,
		{ stripTypes: (text: string) => text, buildConfig: resolveBuildConfig({}) },
		(_phase, run) => run(),
	);
	return lowerSemanticProgramToCore(semantic, { facts });
}

/**
 * A caller's trace keeps primary sessions serial, so the proof reads come from a traced
 * serial compile of the same input and the records from a second, inline one. Both
 * dispatch in serial order; the capture checks that their ordinals name the same functions.
 */
function traceProofReads(entry: string): ProofReadTrace {
	const origin = process.hrtime.bigint();
	const trace = new ProofReadTrace({
		host: "node",
		clock: "process.hrtime.bigint",
		now: () => Number(process.hrtime.bigint() - origin),
	});
	optimizeCore(construct(entry), { mode: "full", primaryTrace: trace });
	return trace;
}

export function captureRecordTransportInputs(
	frozenInput: string,
	workload: string,
	output: string,
) {
	const input = readFrozenSelfCompileInput(frozenInput);
	if (!Object.hasOwn(input.entries, workload))
		throw new Error(`--case expects one of ${Object.keys(input.entries).join(", ")}`);
	const entry = path.join(
		input.root,
		"program",
		input.entries[workload as SelfCompileWorkload],
	);
	const trace = traceProofReads(entry);
	const sessions: Array<CorePrimarySessionMeasurement> = [];
	mkdirSync(output, { recursive: true });
	const fd = openSync(path.join(output, "records.bin"), "w");
	const header = Buffer.alloc(12);
	let ordinal = 0;
	let bytes = 0;
	try {
		optimizeCore(construct(entry), {
			mode: "full",
			primaryExecution: {
				mode: "inline",
				roundTripRecord(record: CoreFunctionRecord) {
					if (trace.functions[ordinal] !== record.function)
						throw new Error(`traced and inline compiles differ at ordinal ${ordinal}`);
					const encoded = encodeCoreFunctionRecord(record);
					header.writeUInt32LE(ordinal++, 0);
					header.writeUInt32LE(record.function, 4);
					header.writeUInt32LE(encoded.length, 8);
					writeSync(fd, header);
					writeSync(fd, encoded);
					bytes += encoded.length;
					return record;
				},
				onSession(measurement) {
					sessions.push(measurement);
				},
			},
		});
	} finally {
		closeSync(fd);
	}
	if (sessions.length !== ordinal || trace.functions.length !== ordinal)
		throw new Error(
			`captured ${ordinal} records, ${sessions.length} sessions and ${trace.functions.length} traced sessions`,
		);
	const attempts: Array<Attempt> = sessions.map((session, index) => {
		if (session.ordinal !== index)
			throw new Error(`session ${session.ordinal} reported out of dispatch order`);
		return {
			ordinal: index,
			facts: Object.values(session.projectedReads).reduce((sum, count) => sum + count, 0),
			reads: [...trace.reads[index]!].sort((left, right) => left - right),
		};
	});
	writeFileSync(path.join(output, "attempts.json"), `${JSON.stringify(attempts)}\n`);
	return {
		output,
		records: ordinal,
		bytes,
		facts: attempts.reduce((sum, attempt) => sum + attempt.facts, 0),
		attemptsWithReads: attempts.filter((attempt) => attempt.reads.length > 0).length,
		reads: attempts.reduce((sum, attempt) => sum + attempt.reads.length, 0),
	};
}

async function main(): Promise<void> {
	const args = process.argv.slice(2);
	const step = args[0] === "capture" || args[0] === "measure" ? args.shift() : undefined;
	if (step === "measure") return runRecordTransportMeasure(args);
	const { positionals, values } = parseArgs({
		args,
		allowPositionals: true,
		options: {
			case: { type: "string", default: "self-compile" },
			output: { type: "string" },
			"proof-reads": { type: "boolean", default: false },
			every: { type: "string" },
			limit: { type: "string" },
			help: { type: "boolean", short: "h" },
		},
	});
	if (values.help === true || positionals.length !== 1) {
		console.log(USAGE);
		process.exitCode = values.help === true ? 0 : 2;
		return;
	}
	const output =
		values.output ??
		path.join(
			".cache",
			"core-record-transport",
			new Date().toISOString().replaceAll(":", "-"),
		);
	console.log(
		JSON.stringify(
			captureRecordTransportInputs(path.resolve(positionals[0]!), values.case, output),
		),
	);
	if (step === "capture") return;
	await runRecordTransportMeasure([
		output,
		...(values["proof-reads"] ? ["--proof-reads"] : []),
		...(values.every === undefined ? [] : ["--every", values.every]),
		...(values.limit === undefined ? [] : ["--limit", values.limit]),
	]);
}

if (import.meta.main) await main();
