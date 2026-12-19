import * as a from "./arm64.ts";

/**
 * A deterministic stand-in for compiled JavaScript: tens of thousands of real arm64
 * functions with a log-normal size distribution (many small bodies, a long tail),
 * calls between them and never-taken slow paths into runtime helpers. Every
 * function computes a 32-bit value, so `checksum` can check any image against the
 * same model, including images whose functions moved.
 *
 * A function `f(x, depth)` runs its steps on an accumulator, and each call site
 * folds `callee(acc, depth - 1)` into it while `depth` is non-zero.
 */

export function random(seed: number): () => number {
	let state = seed >>> 0;
	return () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let t = state;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return (t ^ (t >>> 14)) >>> 0;
	};
}

export interface ProgramOptions {
	readonly seed: number;
	/** Generated text to produce; the function count follows from the size distribution. */
	readonly textBytes: number;
	readonly helpers: ReadonlyArray<string>;
	readonly depth: number;
}

export interface Program {
	readonly count: number;
	readonly depth: number;
	readonly sizes: Int32Array;
	readonly seeds: Uint32Array;
	/** CSR: calls of function i are `callees[callStart[i] .. callStart[i + 1]]`. */
	readonly callStart: Int32Array;
	readonly callees: Int32Array;
	readonly helperStart: Int32Array;
	readonly helperTargets: Int32Array;
	readonly helperNames: ReadonlyArray<string>;
	/** CSR reverse index: call sites targeting j, packed as `caller * 8 + ordinal`. */
	readonly callerStart: Int32Array;
	readonly callerSites: Int32Array;
}

const PROLOGUE = 20;
const EPILOGUE = 16;
const STEP = 16;
const CALL = 20;
const GUARD = 12;
const SLOW = 8;
const MAX_CALLS = 7;

export const fixedBytes = (calls: number, helpers: number) =>
	PROLOGUE + EPILOGUE + CALL * calls + (GUARD + SLOW) * helpers;

/** Median about 300 bytes, mean about 1.1 KiB, p99 about 13 KiB. */
function sampleSize(next: () => number): number {
	const u1 = (next() + 1) / 4294967297;
	const u2 = next() / 4294967296;
	const z = Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
	const bytes = Math.exp(Math.log(300) + 1.6 * z);
	return Math.max(48, Math.min(256 * 1024, Math.floor(bytes / 4) * 4));
}

export function generateProgram(options: ProgramOptions): Program {
	const next = random(options.seed);
	const sizes: Array<number> = [];
	let total = 0;
	while (total < options.textBytes) {
		const size = sampleSize(next);
		sizes.push(size);
		total += size;
	}
	const count = sizes.length;
	const callStart = new Int32Array(count + 1);
	const helperStart = new Int32Array(count + 1);
	const callees: Array<number> = [];
	const helperTargets: Array<number> = [];
	const seeds = new Uint32Array(count);
	for (let i = 0; i < count; i++) {
		seeds[i] = next();
		const roll = next() % 100;
		let calls = roll < 35 ? 0 : roll < 65 ? 1 : roll < 85 ? 2 : roll < 95 ? 3 : 4;
		let helpers = Math.min(12, Math.floor((sizes[i]! / 400) * ((next() % 1000) / 1000)));
		while (fixedBytes(calls, helpers) > sizes[i]! && helpers > 0) helpers--;
		while (fixedBytes(calls, helpers) > sizes[i]! && calls > 0) calls--;
		callStart[i] = callees.length;
		for (let k = 0; k < calls; k++) {
			let callee: number;
			if (next() % 10 < 7) {
				const offset = 1 + (next() % 256);
				callee = next() & 1 ? i + offset : i - offset;
				if (callee < 0 || callee >= count) callee = i + (callee < 0 ? offset : -offset);
				callee = Math.max(0, Math.min(count - 1, callee));
			} else {
				callee = next() % count;
			}
			if (callee === i) callee = (i + 1) % count;
			callees.push(callee);
		}
		helperStart[i] = helperTargets.length;
		for (let k = 0; k < helpers; k++) {
			const u = (next() % 65536) / 65536;
			helperTargets.push(Math.floor(options.helpers.length * u * u));
		}
	}
	callStart[count] = callees.length;
	helperStart[count] = helperTargets.length;
	const callees32 = Int32Array.from(callees);
	const callerCount = new Int32Array(count + 1);
	for (const callee of callees32) callerCount[callee + 1]!++;
	for (let j = 0; j < count; j++) callerCount[j + 1]! += callerCount[j]!;
	const callerSites = new Int32Array(callees32.length);
	const fill = callerCount.slice();
	for (let i = 0; i < count; i++) {
		for (let k = callStart[i]!; k < callStart[i + 1]!; k++) {
			callerSites[fill[callees32[k]!]!++] = i * (MAX_CALLS + 1) + (k - callStart[i]!);
		}
	}
	return {
		count,
		depth: options.depth,
		sizes: Int32Array.from(sizes),
		seeds,
		callStart,
		callees: callees32,
		helperStart,
		helperTargets: Int32Array.from(helperTargets),
		helperNames: options.helpers,
		callerStart: callerCount,
		callerSites,
	};
}

export const siteCaller = (site: number) => Math.floor(site / (MAX_CALLS + 1));
export const siteOrdinal = (site: number) => site % (MAX_CALLS + 1);

/** A new program in which function `index` has a different body; calls are unchanged. */
export function editFunction(
	program: Program,
	index: number,
	size: number,
	seed: number,
): Program {
	const calls = program.callStart[index + 1]! - program.callStart[index]!;
	const helpers = program.helperStart[index + 1]! - program.helperStart[index]!;
	if (size % 4 !== 0 || size < fixedBytes(calls, helpers)) {
		throw new RangeError(`function ${index} cannot have ${size} bytes`);
	}
	const sizes = program.sizes.slice();
	const seeds = program.seeds.slice();
	sizes[index] = size;
	seeds[index] = seed >>> 0;
	return { ...program, sizes, seeds };
}

/** Byte offsets, within one function, of everything that refers outside it. */
export interface Shape {
	readonly fullSteps: number;
	readonly rotateSteps: number;
	/** Steps completed before each event; calls come first, then helper guards. */
	readonly eventAfter: Int32Array;
	readonly callSites: Int32Array;
	readonly helperSites: Int32Array;
	readonly guardSites: Int32Array;
}

export function shapeOf(program: Program, index: number): Shape {
	const calls = program.callStart[index + 1]! - program.callStart[index]!;
	const helpers = program.helperStart[index + 1]! - program.helperStart[index]!;
	const size = program.sizes[index]!;
	const rest = size - fixedBytes(calls, helpers);
	const fullSteps = Math.floor(rest / STEP);
	const rotateSteps = (rest % STEP) / 4;
	const events = calls + helpers;
	const eventAfter = new Int32Array(events);
	for (let e = 0; e < events; e++) {
		eventAfter[e] = Math.floor(((e + 1) * fullSteps) / (events + 1));
	}
	const callSites = new Int32Array(calls);
	const guardSites = new Int32Array(helpers);
	const helperSites = new Int32Array(helpers);
	let pc = PROLOGUE + 4 * rotateSteps;
	let e = 0;
	for (let step = 0; step <= fullSteps; step++) {
		for (; e < events && eventAfter[e] === step; e++) {
			if (e < calls) {
				callSites[e] = pc + 12;
				pc += CALL;
			} else {
				guardSites[e - calls] = pc + 8;
				pc += GUARD;
			}
		}
		if (step < fullSteps) pc += STEP;
	}
	pc += EPILOGUE;
	for (let h = 0; h < helpers; h++) helperSites[h] = pc + SLOW * h;
	if (pc + SLOW * helpers !== size)
		throw new Error(`shape of ${index} does not fill ${size}`);
	return { fullSteps, rotateSteps, eventAfter, callSites, helperSites, guardSites };
}

interface Steps {
	readonly rotate: Uint8Array;
	readonly constant: Uint32Array;
	readonly eor: Uint8Array;
}

function stepsOf(seed: number, shape: Shape): Steps {
	const next = random(seed);
	const total = shape.rotateSteps + shape.fullSteps;
	const rotate = new Uint8Array(total);
	const constant = new Uint32Array(total);
	const eor = new Uint8Array(total);
	for (let s = 0; s < total; s++) {
		rotate[s] = 1 + (next() % 31);
		if (s >= shape.rotateSteps) {
			constant[s] = next();
			eor[s] = next() & 1;
		}
	}
	return { rotate, constant, eor };
}

const ACC = 19;
const DEPTH = 20;
const SCRATCH = 9;

/**
 * Encodes function `index` at text offset `at`. Calls resolve through `target`,
 * which returns the text offset a call site should branch to (the callee or a
 * range-extension veneer). Helper sites branch to `helper(site, h)`, or keep a
 * zero-displacement BL for the linker when it returns undefined.
 */
export function encodeFunction(
	program: Program,
	index: number,
	at: number,
	out: Buffer,
	target: (site: number, callee: number) => number,
	helper: (site: number, helperIndex: number) => number | undefined,
	shape: Shape = shapeOf(program, index),
): void {
	const steps = stepsOf(program.seeds[index]!, shape);
	const calls = shape.callSites.length;
	const helpers = shape.helperSites.length;
	let pc = at;
	const put = (word: number) => {
		out.writeUInt32LE(word, pc);
		pc += 4;
	};
	put(a.stpPre(29, 30, a.SP, -32));
	put(a.movFromSp(29));
	put(a.stp(ACC, DEPTH, a.SP, 16));
	put(a.movReg(ACC, 0));
	put(a.movReg(DEPTH, 1));
	for (let s = 0; s < shape.rotateSteps; s++) put(a.rorImm(ACC, ACC, steps.rotate[s]!));
	let e = 0;
	const events = calls + helpers;
	for (let step = 0; step <= shape.fullSteps; step++) {
		for (; e < events && shape.eventAfter[e] === step; e++) {
			if (e < calls) {
				const skip = pc + CALL;
				put(a.cbz(DEPTH, pc, skip));
				put(a.movReg(0, ACC));
				put(a.subImm(1, DEPTH, 1));
				const callee = program.callees[program.callStart[index]! + e]!;
				put(a.bl(pc, target(pc, callee)));
				put(a.eorReg(ACC, ACC, 0));
			} else {
				const h = e - calls;
				// TBZ reaches 32 KiB and slow paths sit after the epilogue, so the
				// guard skips an unconditional branch instead.
				put(a.lsrImm(SCRATCH, ACC, 1));
				put(a.tbz(SCRATCH, 31, pc, pc + 8));
				put(a.b(pc, at + shape.helperSites[h]!));
			}
		}
		if (step < shape.fullSteps) {
			const s = shape.rotateSteps + step;
			const c = steps.constant[s]!;
			put(a.movz(SCRATCH, c & 0xffff));
			put(a.movk(SCRATCH, c >>> 16, 16));
			put(steps.eor[s] ? a.eorReg(ACC, ACC, SCRATCH) : a.addReg(ACC, ACC, SCRATCH));
			put(a.rorImm(ACC, ACC, steps.rotate[s]!));
		}
	}
	put(a.movReg(0, ACC));
	put(a.ldp(ACC, DEPTH, a.SP, 16));
	put(a.ldpPost(29, 30, a.SP, 32));
	put(a.RET);
	for (let h = 0; h < helpers; h++) {
		const resume = at + shape.guardSites[h]! + 4;
		const destination = helper(
			pc,
			program.helperTargets[program.helperStart[index]! + h]!,
		);
		put(destination === undefined ? a.BL_BASE : a.bl(pc, destination));
		put(a.b(pc, resume));
	}
	if (pc !== at + program.sizes[index]!)
		throw new Error(`function ${index} encoded wrongly`);
}

const ror = (value: number, amount: number) =>
	((value >>> amount) | (value << (32 - amount))) >>> 0;

/** Evaluates the model of a program; mirrors `encodeFunction` exactly. */
export class Model {
	readonly #program: Program;
	readonly #steps = new Map<number, { shape: Shape; steps: Steps }>();

	constructor(program: Program) {
		this.#program = program;
	}

	#body(index: number) {
		let body = this.#steps.get(index);
		if (body === undefined) {
			const shape = shapeOf(this.#program, index);
			body = { shape, steps: stepsOf(this.#program.seeds[index]!, shape) };
			this.#steps.set(index, body);
		}
		return body;
	}

	call(index: number, input: number, depth: number): number {
		const { shape, steps } = this.#body(index);
		const program = this.#program;
		const calls = shape.callSites.length;
		let acc = input >>> 0;
		for (let s = 0; s < shape.rotateSteps; s++) acc = ror(acc, steps.rotate[s]!);
		let e = 0;
		for (let step = 0; step <= shape.fullSteps; step++) {
			for (; e < calls && shape.eventAfter[e] === step; e++) {
				if (depth !== 0) {
					const callee = program.callees[program.callStart[index]! + e]!;
					acc = (acc ^ this.call(callee, acc, depth - 1)) >>> 0;
				}
			}
			while (e < shape.eventAfter.length && shape.eventAfter[e] === step) e++;
			if (step < shape.fullSteps) {
				const s = shape.rotateSteps + step;
				const c = steps.constant[s]!;
				acc = steps.eor[s] ? (acc ^ c) >>> 0 : (acc + c) >>> 0;
				acc = ror(acc, steps.rotate[s]!);
			}
		}
		return acc;
	}

	/** What the image's main prints after `sum=` for arguments `start count`. */
	checksum(start: number, count: number): string {
		const n = this.#program.count;
		let hash = 0xcbf29ce484222325n;
		for (let i = 0; i < count; i++) {
			const index = ((start + i) >>> 0) % n;
			const result = this.call(index, (index ^ 0x9e3779b9) >>> 0, this.#program.depth);
			hash = ((hash ^ BigInt(result)) * 0x100000001b3n) & 0xffffffffffffffffn;
		}
		return hash.toString(16).padStart(16, "0");
	}
}
