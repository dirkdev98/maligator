import { setImmediate as nextTurn } from "node:timers/promises";
import { emitNativePlan } from "../compiler/compile.ts";
import type {
	EmittedFamily,
	NativeFamilySource,
	TargetOptions,
} from "../compiler/compile.ts";
import type { FamilyInputs } from "../compiler/facts.ts";
import { tryCompileFamily } from "../compiler/frontend/family-store.ts";
import type {
	CompiledFamily,
	FamilyBatches,
	FamilyOutcome,
	FamilyTask,
} from "../compiler/frontend/family-store.ts";
import type { FamilyInput, ModuleContext } from "../compiler/frontend/family.ts";
import { attach, detach, Header } from "../compiler/frontend/hir.ts";
import type { FunctionHir } from "../compiler/frontend/hir.ts";
import { NameTable } from "../compiler/frontend/names.ts";
import { Rejection } from "../compiler/frontend/rejection.ts";
import { familyIr } from "../compiler/ir.ts";
import type { LimitsProfile } from "../compiler/limits.ts";
import { checkEntries, planPackedFamily } from "../compiler/plan.ts";
import type { PackedFamilyPlanSource } from "../compiler/plan.ts";
import { VerificationError } from "../compiler/verify-ssa.ts";
import {
	claimJob,
	FAMILY_CANCEL,
	FAMILY_CANCELLED,
	FAMILY_IDLE,
	FAMILY_TAKEN_BACK,
	FAMILY_WIRE_LIMIT,
	FIRST_FAMILY_SLOT,
} from "./protocol.ts";
import type {
	FamilyAssignment,
	FamilyOffer,
	FamilyReply,
	JobIdentity,
} from "./protocol.ts";

interface WrittenFunction extends ReturnType<typeof detach> {
	readonly children: ReadonlyArray<number>;
}

interface BatchTask extends Omit<FamilyInput, "written" | "fields"> {
	readonly written: number;
	readonly fields: ReadonlyArray<number>;
	readonly optimize: boolean;
}

interface CompileInput {
	readonly kind: "compile";
	readonly tasks: ReadonlyArray<BatchTask>;
	readonly buffers: ReadonlyArray<ArrayBuffer>;
	readonly written: ReadonlyArray<WrittenFunction>;
	readonly context: ModuleContext;
	readonly limits: LimitsProfile;
	readonly bytes: number;
	readonly operations: number;
	readonly codecMs: number;
}

export interface Emission {
	readonly packed: PackedFamilyPlanSource;
	readonly inputs: FamilyInputs;
	readonly source: NativeFamilySource;
}

interface EmitInput {
	readonly kind: "emit";
	readonly families: ReadonlyArray<Emission>;
	readonly target: TargetOptions;
	readonly buffers: ReadonlyArray<ArrayBuffer>;
	readonly bytes: number;
	readonly operations: number;
	readonly codecMs: number;
}

export type BatchInput = CompileInput | EmitInput;

type WireOutcome =
	| Exclude<FamilyOutcome, Error>
	| {
			readonly rejection: Pick<
				Rejection,
				"kind" | "message" | "start" | "end" | "inTypes"
			>;
	  }
	| { readonly verification: Pick<VerificationError, "subject" | "rule"> };

export interface BatchOutput {
	readonly results: ReadonlyArray<WireOutcome | EmittedFamily>;
	readonly buffers: ReadonlyArray<ArrayBuffer>;
	readonly bytes: number;
}

/** Counts each backing store once. Charge containers and strings conservatively on both hosts. */
function measure(root: unknown): number {
	const seen = new Set<object>();
	const pending = [root];
	let bytes = 0;
	while (pending.length > 0) {
		const value = pending.pop();
		if (typeof value === "string") bytes += 24 + 2 * value.length;
		if (typeof value !== "object" || value === null || seen.has(value)) continue;
		seen.add(value);
		bytes += 64;
		if (ArrayBuffer.isView(value)) {
			if (!seen.has(value.buffer)) {
				seen.add(value.buffer);
				bytes += value.buffer.byteLength;
			}
		} else if (value instanceof Map) {
			bytes += 48 * value.size;
			if (bytes > FAMILY_WIRE_LIMIT) return bytes;
			for (const [key, element] of value) pending.push(key, element);
		} else if (value instanceof Set) {
			bytes += 32 * value.size;
			if (bytes > FAMILY_WIRE_LIMIT) return bytes;
			for (const element of value) pending.push(element);
		} else {
			const fields: Array<unknown> = Array.isArray(value) ? value : Object.values(value);
			bytes += 16 * fields.length;
			if (bytes > FAMILY_WIRE_LIMIT) return bytes;
			for (const field of fields) pending.push(field);
		}
		if (bytes > FAMILY_WIRE_LIMIT) return bytes;
	}
	return bytes;
}

export function emitPreparedFamily(
	{ packed, inputs, source }: Emission,
	target: TargetOptions,
): EmittedFamily {
	const plan = planPackedFamily(packed, inputs, { keepCalls: target.realms === true });
	checkEntries(plan);
	return emitNativePlan(plan, source, target);
}

function detachEmissionBodies(families: ReadonlyArray<Emission>): {
	readonly families: ReadonlyArray<Emission>;
	readonly buffers: ReadonlyArray<ArrayBuffer>;
} {
	const buffers: Array<ArrayBuffer> = [];
	const detached = new Map<Emission["packed"]["body"], Emission["packed"]["body"]>();
	const copies = families.map(({ packed, ...family }) => {
		const body = packed.body;
		let copy = detached.get(body);
		if (copy === undefined) {
			const integers = [
				body.a,
				body.b,
				body.c,
				body.position,
				body.blockStart,
				body.operands,
				body.census,
			];
			const bytes =
				body.constants.byteLength +
				integers.reduce((sum, column) => sum + column.byteLength, 0);
			const buffer = new ArrayBuffer(bytes + body.op.byteLength);
			const constants = new Float64Array(buffer, 0, body.constants.length);
			constants.set(body.constants);
			let at = constants.byteLength;
			function integer(column: Int32Array): Int32Array {
				const view = new Int32Array(buffer, at, column.length);
				view.set(column);
				at += view.byteLength;
				return view;
			}
			const op = new Uint8Array(buffer, bytes, body.op.length);
			op.set(body.op);
			copy = {
				...body,
				a: integer(body.a),
				b: integer(body.b),
				c: integer(body.c),
				position: integer(body.position),
				blockStart: integer(body.blockStart),
				operands: integer(body.operands),
				census: integer(body.census),
				constants,
				op,
			};
			buffers.push(buffer);
			detached.set(body, copy);
		}
		return { ...family, packed: { ...packed, body: copy } };
	});
	return { families: copies, buffers };
}

function encodeInput(
	tasks: ReadonlyArray<FamilyTask>,
	context: ModuleContext,
	names: NameTable,
	limits: LimitsProfile,
): CompileInput | undefined {
	const started = performance.now();
	const indexes = new Map<FunctionHir, number>();
	const functions: Array<FunctionHir> = [];
	function index(written: FunctionHir): number {
		const existing = indexes.get(written);
		if (existing !== undefined) return existing;
		const next = functions.length;
		indexes.set(written, next);
		functions.push(written);
		return next;
	}
	const ready = tasks.map(({ input: { written, fields, ...more }, optimize }) => ({
		...more,
		written: index(written),
		fields: fields.map(index),
		optimize,
	}));
	let hirBytes = 0;
	for (let at = 0; at < functions.length; at++) {
		const hir = functions[at]!;
		hirBytes += hir.body.byteLength;
		if (hirBytes > FAMILY_WIRE_LIMIT) return undefined;
		for (const child of hir.functions) index(child);
	}
	// The body tree is flat on the wire. A parent's class/private analysis may read
	// nested HIR, but no parser indexes or shared NameTable backing stores travel.
	const written = functions.map(({ body, functions: children }) => ({
		...detach(body, names),
		children: children.map(index),
	}));
	let operations = 0;
	for (const { written, fields } of ready) {
		operations += functions[written]!.body[Header.operations]!;
		for (const field of fields) operations += functions[field]!.body[Header.operations]!;
	}
	const input = { tasks: ready, written, context, limits, operations };
	const bytes = measure(input);
	return bytes <= FAMILY_WIRE_LIMIT
		? {
				...input,
				kind: "compile",
				buffers: written.map(({ body }) => body.buffer as ArrayBuffer),
				bytes,
				codecMs: performance.now() - started,
			}
		: undefined;
}

function outputTransfers(results: ReadonlyArray<WireOutcome>): Array<ArrayBuffer> {
	const buffers = new Set<ArrayBuffer>();
	for (const result of results) {
		if (!("product" in result)) continue;
		for (const ir of [result.product.ir, result.optimized?.ir]) {
			if (ir === undefined) continue;
			for (const { buffer } of [
				ir.op,
				ir.a,
				ir.b,
				ir.c,
				ir.position,
				ir.blockStart,
				ir.operands,
				ir.constants,
			])
				if (buffer instanceof ArrayBuffer) buffers.add(buffer);
		}
	}
	return [...buffers];
}

export function runFamilyAssignment(
	assignment: FamilyAssignment,
	slots: Int32Array,
	beforeReply: () => void,
): FamilyReply;
export function runFamilyAssignment(
	assignment: FamilyAssignment,
	slots: Int32Array,
	beforeReply: () => void,
	sliceMs: number,
): FamilyReply | Promise<FamilyReply>;
export function runFamilyAssignment(
	assignment: FamilyAssignment,
	slots: Int32Array,
	beforeReply: () => void,
	sliceMs?: number,
): FamilyReply | Promise<FamilyReply> {
	const run = assignmentSteps(assignment, slots, beforeReply, sliceMs);
	const first = run.next();
	return first.done ? first.value : resume();

	async function resume(): Promise<FamilyReply> {
		for (;;) {
			await nextTurn();
			const step = run.next();
			if (step.done) return step.value;
		}
	}
}

function* assignmentSteps(
	{ familyBatch, claim, input, delayMs }: FamilyAssignment,
	slots: Int32Array,
	beforeReply: () => void,
	sliceMs: number | undefined,
): Generator<void, FamilyReply, void> {
	const clock = () => performance.timeOrigin + performance.now();
	const startedAt = clock();
	let enters = process.threadCpuUsage();
	let until = sliceMs === undefined ? Infinity : performance.now() + sliceMs;
	let cpuUs = 0;
	function noteCpu(): void {
		const used = process.threadCpuUsage(enters);
		cpuUs += used.user + used.system;
	}
	let codecMs = 0;
	let families = 0;
	let output: BatchOutput | undefined;

	const cancelled = () =>
		Atomics.load(claim, 0) === FAMILY_CANCEL ||
		Atomics.load(slots, FAMILY_CANCELLED) >= familyBatch.generation;
	if (!cancelled() && claimJob(claim, 0, familyBatch.batch)) {
		try {
			if (delayMs !== undefined && delayMs > 0) Atomics.wait(claim, 0, 0, delayMs);
			const decoding = performance.now();
			if (input.kind === "emit") {
				const results: Array<EmittedFamily> = [];
				for (const family of input.families) {
					if (cancelled()) break;
					results.push(emitPreparedFamily(family, input.target));
					families++;
					if (sliceMs !== undefined && performance.now() >= until) {
						noteCpu();
						yield;
						enters = process.threadCpuUsage();
						until = performance.now() + sliceMs;
					}
				}
				if (!cancelled() && results.length === input.families.length) {
					const bytes = measure(results);
					if (bytes <= FAMILY_WIRE_LIMIT)
						output = {
							results,
							bytes,
							buffers: results.map(({ object }) => object.buffer as ArrayBuffer),
						};
				}
			} else {
				// A temporary table is sufficient. Inputs intern here by spelling, and
				// everything the owner takes back is already expressed in strings or SSA IDs.
				const names = new NameTable(0);
				const written = input.written.map(
					(
						body,
					): { body: FunctionHir["body"]; functions: ReadonlyArray<FunctionHir> } => ({
						body: attach(body, names),
						functions: [],
					}),
				);
				for (const [at, { children }] of input.written.entries())
					written[at]!.functions = children.map((index) => written[index]!);
				codecMs += performance.now() - decoding;
				const results: Array<WireOutcome> = [];
				for (const { written: index, fields, optimize, ...rest } of input.tasks) {
					if (cancelled()) break;
					const result = tryCompileFamily(
						{
							...rest,
							written: written[index]!,
							fields: fields.map((field) => written[field]!),
						},
						input.context,
						names,
						input.limits,
						undefined,
						optimize,
					);
					families++;
					if (result instanceof Rejection) {
						const { kind, message, start, end, inTypes } = result;
						results.push({ rejection: { kind, message, start, end, inTypes } });
					} else if (result instanceof VerificationError) {
						const { subject, rule } = result;
						results.push({ verification: { subject, rule } });
					} else results.push(result);
					if (sliceMs !== undefined && performance.now() >= until) {
						noteCpu();
						yield;
						enters = process.threadCpuUsage();
						until = performance.now() + sliceMs;
					}
				}
				if (!cancelled() && results.length === input.tasks.length) {
					const encoding = performance.now();
					const bytes = measure(results);
					if (bytes <= FAMILY_WIRE_LIMIT)
						output = { results, bytes, buffers: outputTransfers(results) };
					codecMs += performance.now() - encoding;
				}
			}
		} catch {
			// Infrastructure failures replay on the owner, which can still report
			// an unexpected compiler exception with its normal job error path.
		}
		if (!cancelled()) beforeReply();
	}
	noteCpu();
	return {
		familyDone: familyBatch,
		output,
		families,
		operations: input.operations,
		cpuUs,
		codecMs,
		startedAt,
		finishedAt: clock(),
	};
}

/** A copy of an object has another shape than the original, which makes every pass that reads it slower. */
function received({ product, optimized }: CompiledFamily): CompiledFamily {
	const ir = familyIr(product.ir, product.ir, product.ir);
	return {
		product: { ...product, ir },
		optimized: optimized && {
			...optimized,
			ir:
				optimized.ir === product.ir
					? ir
					: familyIr(optimized.ir, optimized.ir, optimized.ir),
		},
	};
}

interface OfferedBatch {
	readonly claim: Int32Array;
	readonly slot: number;
	cancelled?: true;
	readonly count: number;
	readonly resolve: (value: BatchOutput["results"] | undefined) => void;
}

/** The owner keeps the inputs until an accepted reply replaces them. */
export class FamilyBatchClient implements FamilyBatches {
	readonly minimumUs: number;
	readonly #sliceMs: number;
	#sliceUntil: number;
	readonly #identity: JobIdentity;
	readonly #slots: Int32Array;
	readonly #post: (offer: FamilyOffer) => boolean;
	readonly #pending = new Map<number, OfferedBatch>();
	#batch = 0;
	#remoteFamilies = 0;
	#waitedMs = 0;

	constructor(
		identity: JobIdentity,
		slots: Int32Array,
		minimumUs: number,
		sliceMs: number,
		post: (offer: FamilyOffer) => boolean,
	) {
		this.#identity = identity;
		this.#slots = slots;
		this.minimumUs = minimumUs;
		this.#sliceMs = sliceMs;
		this.#sliceUntil = performance.now() + sliceMs;
		this.#post = post;
	}

	check(): void {
		if (Atomics.load(this.#slots, FAMILY_CANCELLED) >= this.#identity.generation)
			throw new Error("build was cancelled during family lowering");
	}

	isSliceOver(): boolean {
		return performance.now() >= this.#sliceUntil;
	}

	async pause(): Promise<void> {
		if (!this.isSliceOver()) return;
		await nextTurn();
		this.check();
		this.#sliceUntil = performance.now() + this.#sliceMs;
	}

	room(): number {
		return Atomics.load(this.#slots, FAMILY_IDLE);
	}

	offer(
		tasks: ReadonlyArray<FamilyTask>,
		context: ModuleContext,
		names: NameTable,
		limits: LimitsProfile,
		costUs: number,
	) {
		const ticket = this.#offer(
			() => encodeInput(tasks, context, names, limits),
			tasks.length,
			costUs,
		);
		if (ticket === undefined) return undefined;
		return {
			takeBack: ticket.takeBack,
			result: ticket.result.then((results) =>
				results?.map((result): FamilyOutcome => {
					if ("rejection" in result) {
						const { kind, message, start, end, inTypes } = result.rejection;
						return new Rejection(kind, message, start, end, inTypes);
					}
					if ("verification" in result) {
						const { subject, rule } = result.verification;
						return new VerificationError(subject, rule);
					}
					if ("object" in result)
						throw new Error("received a native object during family lowering");
					return received(result);
				}),
			),
		};
	}

	offerEmission(
		prepare: () => ReadonlyArray<Emission>,
		count: number,
		target: TargetOptions,
		operations: number,
		costUs: number,
	) {
		const ticket = this.#offer(
			() => {
				const started = performance.now();
				const families = prepare();
				const data = { families, target, operations };
				const bytes = measure(data);
				// A plan can share storage with the resident module, which the owner
				// still needs if the offer is declined.
				return bytes <= FAMILY_WIRE_LIMIT
					? {
							...data,
							...detachEmissionBodies(families),
							kind: "emit",
							bytes,
							codecMs: performance.now() - started,
						}
					: undefined;
			},
			count,
			costUs,
		);
		if (ticket === undefined) return undefined;
		return {
			takeBack: ticket.takeBack,
			result: ticket.result.then((results) =>
				results?.every((result): result is EmittedFamily => "object" in result)
					? results
					: undefined,
			),
		};
	}

	#offer(encode: () => BatchInput | undefined, count: number, costUs: number) {
		this.check();
		const slots = this.#slots;
		const { job } = this.#identity;
		const familyOffer = { ...this.#identity, batch: ++this.#batch };
		// Reserve before making detached copies. Once posted, the coordinator
		// holds the reservation until it discards the offer or retires the worker.
		let slot = FIRST_FAMILY_SLOT;
		while (slot < slots.length && Atomics.compareExchange(slots, slot, 0, job) !== 0)
			slot++;
		if (slot === slots.length) return undefined;
		let posted = false;
		try {
			const input = encode();
			if (input === undefined) return undefined;
			const claim = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
			Atomics.store(claim, 0, familyOffer.batch);
			let resolve!: OfferedBatch["resolve"];
			const result = new Promise<BatchOutput["results"] | undefined>((done) => {
				resolve = done;
			});
			this.#pending.set(familyOffer.batch, { claim, slot, count, resolve });
			posted = this.#post({ familyOffer, slot, claim, input, costUs });
			if (!posted) {
				this.#pending.delete(familyOffer.batch);
				return undefined;
			}
			return {
				result,
				takeBack: () => {
					if (
						Atomics.compareExchange(claim, 0, familyOffer.batch, FAMILY_TAKEN_BACK) !==
						familyOffer.batch
					)
						return false;
					this.#pending.delete(familyOffer.batch);
					resolve(undefined);
					return true;
				},
			};
		} finally {
			if (!posted) Atomics.compareExchange(slots, slot, job, 0);
		}
	}

	receive({ familyDone, output }: FamilyReply): void {
		const { session, generation, job, attempt } = this.#identity;
		if (
			familyDone.session !== session ||
			familyDone.generation !== generation ||
			familyDone.job !== job ||
			familyDone.attempt !== attempt
		)
			return;
		const pending = this.#pending.get(familyDone.batch);
		if (pending === undefined) return;
		this.#pending.delete(familyDone.batch);
		// Delivery ends the reservation. Until here the reply may still occupy
		// the owner's queue, including while that owner does a long local family.
		if (output !== undefined) Atomics.compareExchange(this.#slots, pending.slot, job, 0);
		const results = output?.results;
		if (
			pending.cancelled ||
			results === undefined ||
			results.length !== pending.count ||
			Atomics.load(this.#slots, FAMILY_CANCELLED) >= generation
		) {
			pending.resolve(undefined);
			return;
		}
		this.#remoteFamilies += results.length;
		pending.resolve(results);
	}

	waited(ms: number): void {
		this.#waitedMs += ms;
	}

	cancelPending(): void {
		for (const pending of this.#pending.values()) {
			pending.cancelled = true;
			Atomics.store(pending.claim, 0, FAMILY_CANCEL);
			Atomics.notify(pending.claim, 0);
			pending.resolve(undefined);
		}
	}

	close() {
		this.cancelPending();
		this.#pending.clear();
		return { remoteFamilies: this.#remoteFamilies, waitedMs: this.#waitedMs };
	}
}
