import { deserialize, serialize } from "node:v8";
import { MessageChannel, receiveMessageOnPort, Worker } from "node:worker_threads";
import type { MessagePort } from "node:worker_threads";
import { EarlierNativeProofs } from "./native-render-job.ts";
import type {
	NativeCompilationAvailability,
	NativeRenderAcceptance,
	NativeRenderResult,
	NativeRenderSchedule,
	NativeRenderTables,
} from "./native-render-job.ts";
import type { NativeFastTryAbi } from "./render-native-fast-entry.ts";

/**
 * A helper's share of the first render pass as structured-clone data, without its plans,
 * which travel as a separate payload. Frame position maps travel as entries because
 * cloning a `Map` drops the `captureSourceMap` flag set on it.
 */
export interface NativeRenderHelperInput {
	/** Every speculated function in callee-first order, which ranks proofs. */
	readonly order: ReadonlyArray<number>;
	/** The helper's positions in `order`, ascending. */
	readonly share: ReadonlyArray<number>;
	readonly tables: Omit<NativeRenderTables, "plans" | "framePositions" | "references"> & {
		readonly framePositions: ReadonlyArray<
			readonly [number, ReadonlyArray<readonly [number, number]> | false, boolean]
		>;
		readonly references: ReadonlyArray<
			readonly [number, NonNullable<NativeRenderTables["references"][number]>]
		>;
	};
	readonly availability: NativeCompilationAvailability;
	readonly excludedSymbols: ReadonlySet<string> | undefined;
}

export type NativeRenderHelperPlans = ReadonlyArray<
	readonly [number, NonNullable<NativeRenderTables["plans"][number]>]
>;

/** A proof one side proposed, sent to the other as soon as its render finishes. */
export type NativeRenderProofMessage = readonly [
	functionIndex: number,
	abi: NativeFastTryAbi,
];

export type NativeRenderHelperOutput =
	| {
			readonly results: Uint8Array;
			readonly decodeInputMs: number;
			readonly decodePlansMs: number;
			readonly renderMs: number;
			readonly encodeMs: number;
			readonly proofsReceived: number;
	  }
	| { readonly error: string };

/**
 * Takes every proof the other side has sent so far. A job still reads only those from
 * earlier callee-first positions, through `EarlierNativeProofs`.
 */
export function receiveNativeRenderProofs(
	port: MessagePort,
	proposals: Map<number, NativeFastTryAbi>,
): number {
	let received = 0;
	for (
		let message = receiveMessageOnPort(port);
		message !== undefined;
		message = receiveMessageOnPort(port)
	) {
		const [functionIndex, abi] = message.message as NativeRenderProofMessage;
		proposals.set(functionIndex, abi);
		received++;
	}
	return received;
}

/**
 * The availability records a share's jobs can read: their references' targets, entries
 * and closure sites, and their own direct-target bits. Maps keep the owner's order.
 */
function shareAvailability(
	availability: NativeCompilationAvailability,
	tables: NativeRenderTables,
	order: ReadonlyArray<number>,
): NativeCompilationAvailability {
	const targets = new Set<number>(order);
	const entries = new Set<string>();
	const closures = new Set<string>();
	for (const index of order) {
		const referenced = tables.references[index]!;
		for (const target of referenced.targets) targets.add(target);
		for (const entry of referenced.entries) entries.add(entry);
		for (const closure of referenced.closures ?? []) closures.add(closure);
	}
	const pick = <Key, Value>(map: ReadonlyMap<Key, Value>, keys: ReadonlySet<Key>) =>
		new Map([...map].filter(([key]) => keys.has(key)));
	return {
		directCompiledTargets: new Set(
			[...availability.directCompiledTargets].filter((target) => targets.has(target)),
		),
		fastTryTargets: new Map(),
		bodyEntryTargets: pick(availability.bodyEntryTargets, targets),
		directCompiledEntries: pick(availability.directCompiledEntries, entries),
		directClosures: pick(availability.directClosures, closures),
	};
}

/** Transfers serialized bytes without a copy when they own their whole buffer. */
export function ownedBuffer(bytes: Uint8Array): Array<ArrayBuffer> {
	const { buffer } = bytes;
	return buffer instanceof ArrayBuffer &&
		bytes.byteOffset === 0 &&
		bytes.byteLength === buffer.byteLength
		? [buffer]
		: [];
}

/** What one helper round trip cost, in milliseconds and serialized bytes. */
export interface NativeRenderHelperCosts {
	readonly ownerJobs: number;
	readonly helperJobs: number;
	/** Shared tables, frame positions, references and availability records. */
	readonly inputBytes: number;
	/** The helper's native plans with their storage. */
	readonly planBytes: number;
	readonly resultBytes: number;
	/** Owner encoding the helper's input and plans. */
	readonly encodeInputMs: number;
	readonly encodePlansMs: number;
	/** Helper decoding them. */
	readonly decodeInputMs: number;
	readonly decodePlansMs: number;
	readonly helperRenderMs: number;
	/** Helper encoding its results. */
	readonly encodeResultsMs: number;
	/** Owner decoding the helper's results. */
	readonly decodeResultsMs: number;
	readonly ownerRenderMs: number;
	/** Owner blocked on the helper after rendering its own share. */
	readonly ownerWaitMs: number;
	readonly proofsToHelper: number;
	readonly proofsFromHelper: number;
	/** Owner rechecking and accepting every first-pass job, reruns included. */
	readonly acceptanceMs: number;
	readonly reruns: number;
}

/**
 * Renders the callee-first positions that `helperShare` selects on one
 * `node:worker_threads` helper while the owner renders the rest. Each side sends every
 * proof it proposes to the other at once and reads, before each job, the proofs that
 * arrived from earlier positions; a job that ran before an earlier proof arrived reruns
 * at acceptance. Emission is synchronous, so the owner blocks on an `Atomics` signal and
 * takes the results with `receiveMessageOnPort`.
 */
export function helperNativeRenderSchedule(
	helperShare: (position: number, count: number) => boolean,
	onCosts: (costs: NativeRenderHelperCosts) => void,
): NativeRenderSchedule {
	let pending: Omit<NativeRenderHelperCosts, "acceptanceMs" | "reruns"> | undefined;
	let speculatedAt = 0;
	return {
		speculate({ order, availability, tables, excludedSymbols, job }) {
			const share: Array<number> = [];
			const ownerPositions: Array<number> = [];
			for (let position = 0; position < order.length; position++)
				(helperShare(position, order.length) ? share : ownerPositions).push(position);
			const helperOrder = share.map((position) => order[position]!);
			const signal = new Int32Array(new SharedArrayBuffer(4));
			const results = new MessageChannel();
			const proofs = new MessageChannel();
			const worker = new Worker(
				new URL("./native-render-helper-worker.ts", import.meta.url),
				{
					workerData: { port: results.port2, proofs: proofs.port2, signal },
					transferList: [results.port2, proofs.port2],
				},
			);
			const encodeStart = performance.now();
			const {
				plans: allPlans,
				framePositions: allFramePositions,
				references: allReferences,
				...shared
			} = tables;
			const input: NativeRenderHelperInput = {
				order,
				share,
				tables: {
					...shared,
					framePositions: helperOrder.map((index) => {
						const positions = allFramePositions[index]!;
						return positions === false
							? ([index, false, false] as const)
							: ([index, [...positions], positions.captureSourceMap === true] as const);
					}),
					references: helperOrder.map((index) => [index, allReferences[index]!] as const),
				},
				availability: shareAvailability(availability, tables, helperOrder),
				excludedSymbols,
			};
			const encodedInput = serialize(input);
			const encodeInputMs = performance.now() - encodeStart;
			const plansStart = performance.now();
			const plans: NativeRenderHelperPlans = helperOrder.map(
				(index) => [index, allPlans[index]!] as const,
			);
			const encodedPlans = serialize(plans);
			const encodePlansMs = performance.now() - plansStart;
			const inputBytes = encodedInput.byteLength;
			const planBytes = encodedPlans.byteLength;
			results.port1.postMessage({ input: encodedInput, plans: encodedPlans }, [
				...ownedBuffer(encodedInput),
				...ownedBuffer(encodedPlans),
			]);

			const ownerStart = performance.now();
			const positions = new Map(order.map((index, position) => [index, position]));
			const proposals = new Map<number, NativeFastTryAbi>();
			const speculated: Array<NativeRenderResult | undefined> = [];
			let proofsFromHelper = 0;
			let proofsToHelper = 0;
			for (const position of ownerPositions) {
				proofsFromHelper += receiveNativeRenderProofs(proofs.port1, proposals);
				const result = job(order[position]!, {
					...availability,
					fastTryTargets: new EarlierNativeProofs(proposals, positions, position),
				});
				speculated[position] = result;
				if (result.proof === undefined) continue;
				proposals.set(result.functionIndex, result.proof);
				proofs.port1.postMessage([
					result.functionIndex,
					result.proof,
				] satisfies NativeRenderProofMessage);
				proofsToHelper++;
			}
			const ownerRenderMs = performance.now() - ownerStart;

			const waitStart = performance.now();
			while (Atomics.load(signal, 0) === 0) Atomics.wait(signal, 0, 0);
			const ownerWaitMs = performance.now() - waitStart;
			proofsFromHelper += receiveNativeRenderProofs(proofs.port1, proposals);
			const output = receiveMessageOnPort(results.port1)!
				.message as NativeRenderHelperOutput;
			results.port1.close();
			proofs.port1.close();
			void worker.terminate();
			if ("error" in output)
				throw new Error(`native render helper failed: ${output.error}`);
			const decodeStart = performance.now();
			const helperResults = deserialize(output.results) as Array<NativeRenderResult>;
			const decodeResultsMs = performance.now() - decodeStart;
			for (const [slot, position] of share.entries())
				speculated[position] = helperResults[slot];
			pending = {
				ownerJobs: ownerPositions.length,
				helperJobs: share.length,
				inputBytes,
				planBytes,
				resultBytes: output.results.byteLength,
				encodeInputMs,
				encodePlansMs,
				decodeInputMs: output.decodeInputMs,
				decodePlansMs: output.decodePlansMs,
				helperRenderMs: output.renderMs,
				encodeResultsMs: output.encodeMs,
				decodeResultsMs,
				ownerRenderMs,
				ownerWaitMs,
				proofsToHelper,
				proofsFromHelper,
			};
			speculatedAt = performance.now();
			return speculated;
		},
		accepted({ reruns }: NativeRenderAcceptance) {
			if (pending === undefined) return;
			onCosts({ ...pending, acceptanceMs: performance.now() - speculatedAt, reruns });
			pending = undefined;
		},
	};
}
