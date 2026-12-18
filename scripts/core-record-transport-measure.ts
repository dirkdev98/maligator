#!/usr/bin/env node
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { parseArgs } from "node:util";
import { Worker } from "node:worker_threads";
import {
	decodeCoreFunctionRecord,
	encodeCoreFunctionRecord,
} from "../src/compiler/core/core-function-record-codec.ts";
import type { CoreFunctionRecord } from "../src/compiler/core/core-function-record.ts";

export const MEASURE_USAGE = `Usage: node scripts/core-record-transport-measure.ts <capture-dir> [--proof-reads]
         [--every N] [--limit N] [--output DIR]

Prices moving primary function records through a worker port, one attempt in flight:
structured clone of the record objects, codec v1 packed into fixed ArrayBuffers that
transfer, and bodies the worker retained from an earlier pass that only ship a revision
check. Each attempt sends its own record and its facts and gets back its own record;
packing and unpacking are charged. --proof-reads also sends the records its static-cell
proofs read. <capture-dir> holds records.bin and attempts.json from the capture step.
Writes report.json and one transfer-costs-<path>.json per path, for
bench:primary-replay --transfer-costs, to --output (default <capture-dir>/<host>).`;

/** One attempt's message to the worker. Record lists start with the attempt's own function. */
export type TransportRequest =
	| { readonly kind: "ping"; readonly sample: number }
	| {
			readonly kind: "clone";
			readonly sample: number;
			readonly records: ReadonlyArray<CoreFunctionRecord>;
			readonly facts: ReadonlyArray<TransportFact>;
	  }
	| {
			readonly kind: "packed";
			readonly sample: number;
			readonly records: ReadonlyArray<ArrayBuffer>;
			readonly facts: Uint32Array;
	  }
	| {
			readonly kind: "install";
			readonly sample: number;
			readonly functions: ReadonlyArray<number>;
			readonly revisions: ReadonlyArray<number>;
			readonly records: ReadonlyArray<ArrayBuffer>;
	  }
	| {
			readonly kind: "retained";
			readonly sample: number;
			readonly functions: ReadonlyArray<number>;
			readonly revisions: ReadonlyArray<number>;
			readonly facts: Uint32Array;
	  }
	| { readonly kind: "finish"; readonly sample: number };

export type TransportReply =
	| { readonly kind: "ping"; readonly sample: number }
	| {
			readonly kind: "clone";
			readonly sample: number;
			readonly record: CoreFunctionRecord;
	  }
	| { readonly kind: "packed"; readonly sample: number; readonly record: ArrayBuffer };

type WorkerMessage =
	| TransportReply
	| { readonly kind: "installed"; readonly sample: number }
	| {
			readonly kind: "timings";
			readonly sample: number;
			readonly timings: Array<number>;
	  };

/** A projected answer as the owner would ship it: a kind, a key and an answer word. */
interface TransportFact {
	readonly kind: number;
	readonly key: number;
	readonly value: number;
}

export interface CapturedRecord {
	readonly ordinal: number;
	readonly function: number;
	readonly bytes: Uint8Array;
}

/** One primary attempt: its dispatch ordinal, fact count and the functions its proofs read. */
export interface Attempt {
	readonly ordinal: number;
	readonly facts: number;
	readonly reads: ReadonlyArray<number>;
}

const PATHS = ["clone", "packed", "retained"] as const;
type TransportPath = (typeof PATHS)[number];

interface PathSample {
	/** Owner time to build and post the input. */
	ownerSendNs: number;
	/** Owner time to turn the reply into a usable record after delivery. */
	ownerReceiveNs: number;
	/** Worker time from delivery to a usable input. */
	workerUnpackNs: number;
	/** Worker time to pack and post the result. */
	workerPackNs: number;
	/** Deserialization outside both handlers: round trip minus timed parts and port latency. */
	hiddenNs: number;
	roundTripNs: number;
}

interface Sample {
	readonly ordinal: number;
	readonly function: number;
	readonly instructions: number;
	readonly readInstructions: number;
	readonly reads: number;
	readonly facts: number;
	readonly bytes: number;
	readonly readBytes: number;
	readonly pingNs: number;
	readonly paths: Record<TransportPath, PathSample>;
}

export function readCapturedRecords(bytes: Uint8Array): Array<CapturedRecord> {
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	const records: Array<CapturedRecord> = [];
	for (let offset = 0; offset < bytes.length;) {
		if (offset + 12 > bytes.length) throw new Error("Truncated record capture header");
		const length = view.getUint32(offset + 8, true);
		const start = offset + 12;
		if (length > bytes.length - start) throw new Error("Truncated record capture entry");
		records.push({
			ordinal: view.getUint32(offset, true),
			function: view.getUint32(offset + 4, true),
			bytes: bytes.subarray(start, start + length),
		});
		offset = start + length;
	}
	return records;
}

export function quantile(sorted: ReadonlyArray<number>, q: number): number {
	if (sorted.length === 0) return 0;
	return sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))]!;
}

export function distribution(values: ReadonlyArray<number>) {
	const sorted = [...values].sort((a, b) => a - b);
	const sum = values.reduce((total, value) => total + value, 0);
	return {
		count: values.length,
		sumNs: sum,
		meanNs: values.length === 0 ? 0 : sum / values.length,
		medianNs: quantile(sorted, 0.5),
		p90Ns: quantile(sorted, 0.9),
		p99Ns: quantile(sorted, 0.99),
		maxNs: sorted.at(-1) ?? 0,
	};
}

/** Ordinary least squares through the normal equations; returns one coefficient per column. */
export function leastSquares(
	rows: ReadonlyArray<ReadonlyArray<number>>,
	targets: ReadonlyArray<number>,
): Array<number> {
	const width = rows[0]?.length ?? 0;
	const matrix = Array.from({ length: width }, () =>
		new Array<number>(width + 1).fill(0),
	);
	for (const [index, row] of rows.entries()) {
		for (let i = 0; i < width; i++) {
			for (let j = 0; j < width; j++) matrix[i]![j]! += row[i]! * row[j]!;
			matrix[i]![width]! += row[i]! * targets[index]!;
		}
	}
	for (let column = 0; column < width; column++) {
		let pivot = column;
		for (let row = column + 1; row < width; row++)
			if (Math.abs(matrix[row]![column]!) > Math.abs(matrix[pivot]![column]!))
				pivot = row;
		[matrix[column], matrix[pivot]] = [matrix[pivot]!, matrix[column]!];
		const lead = matrix[column]![column]!;
		// A column without variation (no facts or reads in the input) gets no coefficient.
		if (Math.abs(lead) < 1e-9) continue;
		for (let row = 0; row < width; row++) {
			if (row === column) continue;
			const factor = matrix[row]![column]! / lead;
			for (let j = column; j <= width; j++)
				matrix[row]![j]! -= factor * matrix[column]![j]!;
		}
	}
	return matrix.map((row, index) =>
		Math.abs(row[index]!) < 1e-9 ? 0 : row[width]! / row[index]!,
	);
}

function fit(samples: ReadonlyArray<Sample>, cost: (sample: Sample) => number) {
	const [intercept, perInstruction, perReadInstruction, perFact] = leastSquares(
		samples.map((sample) => [
			1,
			sample.instructions,
			sample.readInstructions,
			sample.facts,
		]),
		samples.map(cost),
	);
	const total = samples.reduce((sum, sample) => sum + cost(sample), 0);
	const instructions = samples.reduce(
		(sum, sample) => sum + sample.instructions + sample.readInstructions,
		0,
	);
	return {
		interceptNs: intercept,
		perInstructionNs: perInstruction,
		perReadInstructionNs: perReadInstruction,
		perFactNs: perFact,
		// One rate that keeps the sum, for models that charge only per instruction.
		totalPerInstructionNs: instructions === 0 ? 0 : total / instructions,
	};
}

const now = () => Number(process.hrtime.bigint());

class TransportPort {
	readonly #worker: Worker;
	#pending: ((message: { data: WorkerMessage; at: number }) => void) | undefined;

	constructor() {
		this.#worker = new Worker(
			new URL("./core-record-transport-worker.ts", import.meta.url),
		);
		this.#worker.on("message", (data: WorkerMessage) => {
			const at = now();
			const resolve = this.#pending;
			this.#pending = undefined;
			resolve?.({ data, at });
		});
		this.#worker.on("error", (error) => {
			throw error;
		});
	}

	/** Posts one request; returns the owner's post time and the reply with its delivery time. */
	async request(message: TransportRequest, transfer: Array<ArrayBuffer> = []) {
		const reply = new Promise<{ data: WorkerMessage; at: number }>((resolve) => {
			this.#pending = resolve;
		});
		const started = now();
		this.#worker.postMessage(message, transfer);
		const posted = now();
		return { started, posted, ...(await reply) };
	}

	async close(): Promise<void> {
		await this.#worker.terminate();
	}
}

function syntheticFacts(count: number, seed: number) {
	return Array.from({ length: count }, (_, index) => ({
		kind: index % 7,
		key: (seed * 31 + index) >>> 0,
		value: index & 3,
	}));
}

function packFacts(facts: ReadonlyArray<TransportFact>): Uint32Array {
	const packed = new Uint32Array(facts.length * 3);
	for (const [index, fact] of facts.entries()) {
		packed[index * 3] = fact.kind;
		packed[index * 3 + 1] = fact.key;
		packed[index * 3 + 2] = fact.value;
	}
	return packed;
}

function packRecords(records: ReadonlyArray<CoreFunctionRecord>): Array<ArrayBuffer> {
	return records.map((record) => encodeCoreFunctionRecord(record).buffer as ArrayBuffer);
}

export async function measureRecordTransport(
	captured: ReadonlyArray<CapturedRecord>,
	attempts: ReadonlyArray<Attempt>,
) {
	const byFunction = new Map(captured.map((record) => [record.function, record]));
	const byOrdinal = new Map(captured.map((record) => [record.ordinal, record]));
	const port = new TransportPort();
	const samples: Array<Sample> = [];
	type OwnerTimes = Pick<PathSample, "ownerSendNs" | "ownerReceiveNs" | "roundTripNs">;
	const owner: Array<Record<TransportPath, OwnerTimes>> = [];
	const pings: Array<{ started: number; posted: number; at: number }> = [];
	let revision = 0;
	try {
		for (const [index, attempt] of attempts.entries()) {
			const own = byOrdinal.get(attempt.ordinal);
			if (own === undefined)
				throw new Error(`No captured record for ordinal ${attempt.ordinal}`);
			const readRecords = attempt.reads
				.filter((id) => id !== own.function)
				.map((id) => byFunction.get(id))
				.filter((record) => record !== undefined);
			const inputs = [own, ...readRecords];
			const decoded = inputs.map((record) => decodeCoreFunctionRecord(record.bytes));
			const facts = syntheticFacts(attempt.facts, attempt.ordinal);
			const base = index * 5;
			const times = {} as Record<TransportPath, OwnerTimes>;
			const measure: Record<TransportPath | "ping", () => Promise<void>> = {
				ping: async () => {
					const { started, posted, at } = await port.request({
						kind: "ping",
						sample: base,
					});
					pings[index] = { started, posted, at };
				},
				clone: async () => {
					const reply = await port.request({
						kind: "clone",
						sample: base + 1,
						records: decoded,
						facts,
					});
					times.clone = {
						ownerSendNs: reply.posted - reply.started,
						ownerReceiveNs: 0,
						roundTripNs: reply.at - reply.started,
					};
				},
				packed: async () => {
					const started = now();
					const buffers = packRecords(decoded);
					const packedFacts = packFacts(facts);
					const reply = await port.request(
						{ kind: "packed", sample: base + 2, records: buffers, facts: packedFacts },
						[...buffers, packedFacts.buffer as ArrayBuffer],
					);
					if (reply.data.kind !== "packed") throw new Error("Unexpected packed reply");
					decodeCoreFunctionRecord(new Uint8Array(reply.data.record));
					const done = now();
					times.packed = {
						ownerSendNs: reply.posted - started,
						ownerReceiveNs: done - reply.at,
						roundTripNs: done - started,
					};
				},
				retained: async () => {
					const functions = inputs.map((record) => record.function);
					const revisions = functions.map(() => ++revision);
					const buffers = packRecords(decoded);
					await port.request(
						{ kind: "install", sample: base + 3, functions, revisions, records: buffers },
						buffers,
					);
					const started = now();
					const packedFacts = packFacts(facts);
					const reply = await port.request(
						{
							kind: "retained",
							sample: base + 4,
							functions,
							revisions,
							facts: packedFacts,
						},
						[packedFacts.buffer as ArrayBuffer],
					);
					if (reply.data.kind !== "packed") throw new Error("Unexpected retained reply");
					decodeCoreFunctionRecord(new Uint8Array(reply.data.record));
					const done = now();
					times.retained = {
						ownerSendNs: reply.posted - started,
						ownerReceiveNs: done - reply.at,
						roundTripNs: done - started,
					};
				},
			};
			// Rotate the order so allocation and cache state do not favour one path.
			const order = ["ping", ...PATHS] as const;
			for (let step = 0; step < order.length; step++)
				await measure[order[(step + index) % order.length]!]();
			owner[index] = times;
			samples.push({
				ordinal: attempt.ordinal,
				function: own.function,
				instructions: decoded[0]!.counts.instructions,
				readInstructions: decoded
					.slice(1)
					.reduce((sum, record) => sum + record.counts.instructions, 0),
				reads: readRecords.length,
				facts: attempt.facts,
				bytes: own.bytes.length,
				readBytes: readRecords.reduce((sum, record) => sum + record.bytes.length, 0),
				pingNs: pings[index]!.at - pings[index]!.started,
				paths: {} as Record<TransportPath, PathSample>,
			});
		}
		const { data } = await port.request({ kind: "finish", sample: -1 });
		if (data.kind !== "timings") throw new Error("Missing worker timings");
		const worker = new Map<number, { unpack: number; pack: number; post: number }>();
		for (let index = 0; index < data.timings.length; index += 4)
			worker.set(data.timings[index]!, {
				unpack: data.timings[index + 1]!,
				pack: data.timings[index + 2]!,
				post: data.timings[index + 3]!,
			});
		for (const [index, sample] of samples.entries()) {
			const base = index * 5;
			const ping = pings[index]!;
			const pingWorker = worker.get(base)!;
			// Port latency: wake-up and queueing of an empty message in both directions.
			const latency = Math.max(
				0,
				ping.at - ping.posted - pingWorker.unpack - pingWorker.pack - pingWorker.post,
			);
			for (const [offset, name] of [
				[1, "clone"],
				[2, "packed"],
				[4, "retained"],
			] as const) {
				const times = owner[index]![name];
				const timing = worker.get(base + offset)!;
				const workerUnpackNs = timing.unpack;
				const workerPackNs = timing.pack + timing.post;
				sample.paths[name] = {
					...times,
					workerUnpackNs,
					workerPackNs,
					hiddenNs: Math.max(
						0,
						times.roundTripNs -
							times.ownerSendNs -
							times.ownerReceiveNs -
							workerUnpackNs -
							workerPackNs -
							latency,
					),
				};
			}
		}
	} finally {
		await port.close();
	}
	return samples;
}

export function summarizeRecordTransport(samples: ReadonlyArray<Sample>) {
	const paths = Object.fromEntries(
		PATHS.map((name) => {
			const component = (cost: (value: PathSample) => number) =>
				distribution(samples.map((sample) => cost(sample.paths[name])));
			const sampleCost = (cost: (value: PathSample) => number) => (sample: Sample) =>
				cost(sample.paths[name]);
			return [
				name,
				{
					ownerSend: component((value) => value.ownerSendNs),
					ownerReceive: component((value) => value.ownerReceiveNs),
					workerUnpack: component((value) => value.workerUnpackNs),
					workerPack: component((value) => value.workerPackNs),
					hidden: component((value) => value.hiddenNs),
					roundTrip: component((value) => value.roundTripNs),
					fits: {
						ownerSend: fit(
							samples,
							sampleCost((value) => value.ownerSendNs),
						),
						ownerReceive: fit(
							samples,
							sampleCost((value) => value.ownerReceiveNs),
						),
						workerUnpack: fit(
							samples,
							sampleCost((value) => value.workerUnpackNs),
						),
						workerPack: fit(
							samples,
							sampleCost((value) => value.workerPackNs),
						),
						roundTrip: fit(
							samples,
							sampleCost((value) => value.roundTripNs),
						),
					},
				},
			];
		}),
	);
	return {
		samples: samples.length,
		instructions: samples.reduce((sum, sample) => sum + sample.instructions, 0),
		readInstructions: samples.reduce((sum, sample) => sum + sample.readInstructions, 0),
		reads: samples.reduce((sum, sample) => sum + sample.reads, 0),
		facts: samples.reduce((sum, sample) => sum + sample.facts, 0),
		bytes: samples.reduce((sum, sample) => sum + sample.bytes, 0),
		readBytes: samples.reduce((sum, sample) => sum + sample.readBytes, 0),
		ping: distribution(samples.map((sample) => sample.pingNs)),
		paths,
	};
}

/**
 * Per-session costs on each side for `bench:primary-replay --transfer-costs`. Deserialization
 * that no handler sees is split between the worker's input and the owner's result in
 * proportion to the serialization each side timed for them.
 */
export function replayTransferCosts(samples: ReadonlyArray<Sample>, name: TransportPath) {
	return {
		path: name,
		sessions: samples.map((sample) => {
			const costs = sample.paths[name];
			const serialized = costs.ownerSendNs + costs.workerPackNs;
			const inputShare = serialized === 0 ? 0.5 : costs.ownerSendNs / serialized;
			return {
				ordinal: sample.ordinal,
				ownerInNs: costs.ownerSendNs,
				workerInNs: costs.workerUnpackNs + costs.hiddenNs * inputShare,
				workerOutNs: costs.workerPackNs,
				ownerOutNs: costs.ownerReceiveNs + costs.hiddenNs * (1 - inputShare),
			};
		}),
	};
}

function isCount(value: unknown): value is number {
	return Number.isSafeInteger(value) && (value as number) >= 0;
}

function isAttempt(value: unknown): value is Attempt {
	if (typeof value !== "object" || value === null) return false;
	const attempt = value as Partial<Record<keyof Attempt, unknown>>;
	return (
		isCount(attempt.ordinal) &&
		isCount(attempt.facts) &&
		Array.isArray(attempt.reads) &&
		attempt.reads.every(isCount)
	);
}

export function parseAttempts(text: string): Array<Attempt> {
	const parsed: unknown = JSON.parse(text);
	if (!Array.isArray(parsed) || !parsed.every(isAttempt))
		throw new Error("--attempts expects an array of { ordinal, facts, reads }");
	return parsed;
}

/** Runs the measure step; shared by the Node CLI and a native build of this module. */
export async function runRecordTransportMeasure(
	args: ReadonlyArray<string>,
): Promise<void> {
	const { positionals, values } = parseArgs({
		args: [...args],
		allowPositionals: true,
		options: {
			"proof-reads": { type: "boolean", default: false },
			every: { type: "string" },
			limit: { type: "string" },
			output: { type: "string" },
			help: { type: "boolean", short: "h" },
		},
	});
	if (values.help === true || positionals.length !== 1) {
		console.log(MEASURE_USAGE);
		process.exitCode = values.help === true ? 0 : 2;
		return;
	}
	const input = positionals[0]!;
	const captured = readCapturedRecords(
		new Uint8Array(readFileSync(path.join(input, "records.bin"))),
	);
	const every = Number(values.every ?? 1);
	const limit = Number(values.limit ?? Number.POSITIVE_INFINITY);
	if (!Number.isSafeInteger(every) || every < 1)
		throw new Error("--every expects a positive integer");
	if (Number.isNaN(limit) || limit < 1)
		throw new Error("--limit expects a positive integer");
	const proofReads = values["proof-reads"];
	const attempts = parseAttempts(readFileSync(path.join(input, "attempts.json"), "utf8"))
		.filter((_, index) => index % every === 0)
		.slice(0, limit)
		.map((attempt) => (proofReads ? attempt : { ...attempt, reads: [] }));
	const runtime = typeof process.versions.v8 === "string" ? "node" : "maligator";
	const output =
		values.output ?? path.join(input, `${runtime}${proofReads ? "-proof-reads" : ""}`);
	mkdirSync(output, { recursive: true });
	const samples = await measureRecordTransport(captured, attempts);
	const report = {
		input,
		proofReads,
		every,
		host: {
			runtime,
			versions: process.versions,
			platform: process.platform,
			arch: process.arch,
		},
		summary: summarizeRecordTransport(samples),
		samples,
	};
	const file = path.join(output, "report.json");
	writeFileSync(file, `${JSON.stringify(report)}\n`);
	console.log(JSON.stringify(report.summary, null, 2));
	console.log(`report: ${file}`);
	for (const name of PATHS) {
		const costs = path.join(output, `transfer-costs-${name}.json`);
		writeFileSync(costs, `${JSON.stringify(replayTransferCosts(samples, name))}\n`);
		console.log(`replay transfer costs: ${costs}`);
	}
}

if (import.meta.main) await runRecordTransportMeasure(process.argv.slice(2));
