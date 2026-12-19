import { deserialize, serialize } from "node:v8";
import { workerData } from "node:worker_threads";
import type { MessagePort } from "node:worker_threads";
import { ownedBuffer, receiveNativeRenderProofs } from "./native-render-helper.ts";
import type {
	NativeRenderHelperInput,
	NativeRenderHelperOutput,
	NativeRenderHelperPlans,
	NativeRenderProofMessage,
} from "./native-render-helper.ts";
import { createNativeRenderJob, EarlierNativeProofs } from "./native-render-job.ts";
import type { NativeRenderResult, NativeRenderTables } from "./native-render-job.ts";
import type { NativeFramePositions } from "./render-native-c.ts";
import type { NativeFastTryAbi } from "./render-native-fast-entry.ts";

const { port, proofs, signal } = workerData as {
	port: MessagePort;
	proofs: MessagePort;
	signal: Int32Array;
};

function finish(output: NativeRenderHelperOutput, transfer: Array<ArrayBuffer>): void {
	port.postMessage(output, transfer);
	Atomics.store(signal, 0, 1);
	Atomics.notify(signal, 0);
}

port.once("message", (message: { input: Uint8Array; plans: Uint8Array }) => {
	try {
		const decodeStart = performance.now();
		const input = deserialize(message.input) as NativeRenderHelperInput;
		const framePositions: Array<NativeFramePositions | false> = [];
		for (const [index, entries, captureSourceMap] of input.tables.framePositions)
			framePositions[index] =
				entries === false
					? false
					: Object.assign(new Map(entries), captureSourceMap ? { captureSourceMap } : {});
		const references: Array<NativeRenderTables["references"][number]> = [];
		for (const [index, referenced] of input.tables.references)
			references[index] = referenced;
		const decodeInputMs = performance.now() - decodeStart;
		const plansStart = performance.now();
		const plans: Array<NativeRenderTables["plans"][number]> = [];
		for (const [index, plan] of deserialize(message.plans) as NativeRenderHelperPlans)
			plans[index] = plan;
		const decodePlansMs = performance.now() - plansStart;
		const tables: NativeRenderTables = {
			...input.tables,
			plans,
			framePositions,
			references,
		};

		const renderStart = performance.now();
		const job = createNativeRenderJob(tables, input.excludedSymbols);
		const positions = new Map(input.order.map((index, position) => [index, position]));
		const proposals = new Map<number, NativeFastTryAbi>();
		const results: Array<NativeRenderResult> = [];
		let proofsReceived = 0;
		for (const position of input.share) {
			proofsReceived += receiveNativeRenderProofs(proofs, proposals);
			const functionIndex = input.order[position]!;
			const result = job(functionIndex, {
				...input.availability,
				fastTryTargets: new EarlierNativeProofs(proposals, positions, position),
			});
			results.push(result);
			if (result.proof === undefined) continue;
			proposals.set(functionIndex, result.proof);
			proofs.postMessage([
				functionIndex,
				result.proof,
			] satisfies NativeRenderProofMessage);
		}
		const renderMs = performance.now() - renderStart;

		const encodeStart = performance.now();
		const encoded = serialize(results);
		const encodeMs = performance.now() - encodeStart;
		finish(
			{
				results: encoded,
				decodeInputMs,
				decodePlansMs,
				renderMs,
				encodeMs,
				proofsReceived,
			},
			ownedBuffer(encoded),
		);
	} catch (error) {
		finish(
			{ error: error instanceof Error ? (error.stack ?? error.message) : String(error) },
			[],
		);
	}
});
