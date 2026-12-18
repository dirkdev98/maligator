import { parentPort } from "node:worker_threads";
import {
	decodeCoreFunctionRecord,
	encodeCoreFunctionRecord,
} from "../src/compiler/core/core-function-record-codec.ts";
import type { CoreFunctionRecord } from "../src/compiler/core/core-function-record.ts";
import type {
	TransportReply,
	TransportRequest,
} from "./core-record-transport-measure.ts";

if (parentPort === null) throw new Error("Run core-record-transport-worker as a worker");
const port = parentPort;
const now = () => Number(process.hrtime.bigint());
const retained = new Map<number, { record: CoreFunctionRecord; revision: number }>();
// Worker-side timings return in one message at the end, so no sample pays for its own report.
const timings: Array<number> = [];

/** Records unpacking the input, packing the result and posting it, in that order. */
function reply(
	message: TransportReply,
	transfer: Array<ArrayBuffer>,
	started: number,
	unpacked: number,
) {
	const ready = now();
	port.postMessage(message, transfer);
	timings.push(message.sample, unpacked - started, ready - unpacked, now() - ready);
}

/** Reads every packed fact, as a session would before it runs. */
function unpackFacts(facts: Uint32Array): number {
	let total = 0;
	for (let index = 0; index < facts.length; index += 3)
		total += facts[index]! ^ facts[index + 1]! ^ facts[index + 2]!;
	return total;
}

function packResult(record: CoreFunctionRecord): ArrayBuffer {
	return encodeCoreFunctionRecord(record).buffer as ArrayBuffer;
}

port.on("message", (request: TransportRequest) => {
	const started = now();
	switch (request.kind) {
		case "ping":
			reply({ kind: "ping", sample: request.sample }, [], started, started);
			return;
		case "clone":
			reply(
				{ kind: "clone", sample: request.sample, record: request.records[0]! },
				[],
				started,
				started,
			);
			return;
		case "packed": {
			const records = request.records.map((buffer) =>
				decodeCoreFunctionRecord(new Uint8Array(buffer)),
			);
			unpackFacts(request.facts);
			const unpacked = now();
			const output = packResult(records[0]!);
			reply(
				{ kind: "packed", sample: request.sample, record: output },
				[output],
				started,
				unpacked,
			);
			return;
		}
		case "install":
			for (const [index, buffer] of request.records.entries())
				retained.set(request.functions[index]!, {
					record: decodeCoreFunctionRecord(new Uint8Array(buffer)),
					revision: request.revisions[index]!,
				});
			port.postMessage({ kind: "installed", sample: request.sample });
			return;
		case "retained": {
			const records = request.functions.map((id, index) => {
				const body = retained.get(id);
				if (body === undefined || body.revision !== request.revisions[index])
					throw new Error(`Stale retained body for function ${id}`);
				return body.record;
			});
			unpackFacts(request.facts);
			const unpacked = now();
			const output = packResult(records[0]!);
			retained.clear();
			reply(
				{ kind: "packed", sample: request.sample, record: output },
				[output],
				started,
				unpacked,
			);
			return;
		}
		case "finish":
			port.postMessage({ kind: "timings", sample: request.sample, timings });
			port.close();
	}
});
