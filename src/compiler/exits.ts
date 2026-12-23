import { HELPERS } from "./abi.ts";
import type { FamilyAnalysis } from "./analysis.ts";
import { mayCollect } from "./effects.ts";
import { Op, successors } from "./ir.ts";
import type { FamilyIr } from "./ir.ts";
import { liveAfter } from "./regalloc.ts";
import type { Liveness } from "./regalloc.ts";
import {
	captureVectors,
	exactRootCandidates,
	frameInputRoots,
	liveRootCandidates,
} from "./root-map.ts";
import type { RootInputs } from "./root-map.ts";

/**
 * What a call out of compiled code asks of the code that makes it. Both backends
 * publish roots, store a position and test for an exception by this one description,
 * so an exit cannot be a leaf in one of them and collect in the other.
 */
const Exit = {
	/**
	 * May allocate or run code that does, and the collector runs then: what the function
	 * still needs has to be a root.
	 */
	collects: 1,
	/**
	 * May capture a stack trace, in code of the program or for an error it creates: the
	 * frame has to name the site's position.
	 */
	traces: 2,
	/** May come back with an exception pending, which goes to the site's own handler. */
	throws: 4,
	/**
	 * Always comes back with an exception pending, so the code after it leaves for the
	 * handler without a test, and a shared body for it never returns to a site.
	 */
	leaves: 8,
} as const;

/** What a call nobody described asks, and so does every call of a function. */
const ANYTHING = Exit.collects | Exit.traces | Exit.throws;

const HELPER_EXITS: ReadonlyMap<string, number> = new Map([
	[HELPERS.toBoolean, 0],
	// Flattening a string takes memory that the collector does not hand out.
	[HELPERS.strictEquals, 0],
	[HELPERS.stringEqualsCodeUnit, 0],
	[HELPERS.codeUnit, 0],
	[HELPERS.cachedCodeUnit, 0],
	[HELPERS.captureStore, 0],
	[HELPERS.catch, 0],
	[HELPERS.resume, 0],
	// The value it throws has its trace already.
	[HELPERS.throw, Exit.throws | Exit.leaves],
	// Code asks for these once it found the binding empty.
	[HELPERS.throwUninitialized, ANYTHING | Exit.leaves],
	[HELPERS.moduleRead, ANYTHING | Exit.leaves],
	// These intern or create a value the program does not see being made.
	[HELPERS.string, Exit.collects],
	[HELPERS.functionValue, Exit.collects],
	[HELPERS.typeof, Exit.collects],
	// The prologue stored the position that an overflow at the entry is traced to. The
	// answer is a flag, and a refusal leaves the function past every handler.
	[HELPERS.enter, Exit.collects],
	// These two collect, but nothing of the function needs a root: one runs before there
	// is a frame, the other once only the result is left, which it roots itself.
	[HELPERS.stackOverflow, Exit.throws | Exit.leaves],
	[HELPERS.leave, 0],
	[HELPERS.leaveFields, 0],
]);

const exitOf = (helper: string): number => HELPER_EXITS.get(helper) ?? ANYTHING;

/** Whether what is live across a call of `helper` has to be published first. */
export function exitCollects(helper: string): boolean {
	return (exitOf(helper) & Exit.collects) !== 0;
}

/** Whether a stack trace may name the site of a call of `helper`. */
export function exitTraces(helper: string): boolean {
	return (exitOf(helper) & Exit.traces) !== 0;
}

/** Whether the code after a call of `helper` has to test for a pending exception. */
export function exitThrows(helper: string): boolean {
	return (exitOf(helper) & Exit.throws) !== 0;
}

/** Whether a call of `helper` always throws, so nothing after it runs. */
export function exitLeaves(helper: string): boolean {
	return (exitOf(helper) & Exit.leaves) !== 0;
}

/**
 * Whether sites can call `helper` from one body. A site hands the body its operands,
 * cache and position, but two things stay its own: where a pending exception goes
 * next, unless that is out of the function for all of them, and which references are
 * live, which only exact roots name.
 */
export function exitIsShared(
	helper: string,
	site: { readonly leavesFunction: boolean; readonly preciseRoots: boolean },
): boolean {
	return !site.preciseRoots && (site.leavesFunction || !exitThrows(helper));
}

/** One reference the collector has to find while an exit is taken. */
export interface LiveReference {
	/** The SSA value it is, or -1 for a word of the frame that bypasses SSA. */
	readonly value: number;
	/** The offset of that word. */
	readonly word: number;
	/** Whether it is a pointer without a tag, null when it is empty. */
	readonly raw: boolean;
}

export interface LiveReferences {
	readonly references: ReadonlyArray<LiveReference>;
	/** Whether the argument vector and the captures are live, which roots have fields for. */
	readonly args: boolean;
	readonly env: boolean;
}

/** What else a site knows about its exit. */
export interface ExitSite {
	/** Words of the frame that the operation's own code filled before it. */
	readonly words?: ReadonlyArray<number>;
	/** The exit follows the last use of the operands: only what outlives them is live. */
	readonly usedOperands?: boolean;
}

/** The live references at the exits of a family, for a build with exact roots. */
export interface ExitRoots {
	/** The most references an operation has live, without the words its site adds. */
	readonly capacity: number;
	/** What is live at the exit at `read`, or only the site's words at `NO_READ`. */
	at(read: number, site: ExitSite): LiveReferences;
}

/** The read position of an exit that belongs to no operation. */
export const NO_READ = -1;

/** The read position of the exits of operation `index`, which has to expect a collection. */
export function operationRead(ir: FamilyIr, index: number): number {
	if (!mayCollect(ir.op[index]!))
		throw new Error(`${ir.name}: v${index} calls a helper that may collect`);
	return 2 * index;
}

/** The operation whose operands are live while the loop at `header` polls. */
export function pollPosition(ir: FamilyIr, header: number): number {
	let index = ir.blockStart[header]!;
	while (ir.op[index] === Op.Phi) index++;
	return index;
}

/** The read positions at which a family may collect: its entry, its polls and its operations. */
function collectingReads(ir: FamilyIr): ReadonlyArray<number> {
	const reads = new Set<number>([0]);
	for (let block = 0; block < ir.blocks; block++)
		for (const target of successors(ir, block))
			if (target <= block) reads.add(2 * pollPosition(ir, target));
	for (let index = 0; index < ir.length; index++)
		if (mayCollect(ir.op[index]!)) reads.add(2 * index);
	return [...reads].sort((a, b) => a - b);
}

/**
 * Describes the exits of a family once its values have homes: `located` says which
 * ones, `live` when, and `frame` where the words are that bypass SSA.
 */
export function describeExitRoots(
	analysis: FamilyAnalysis,
	located: Uint8Array,
	live: Liveness,
	frame: RootInputs,
	vectorReads: ReadonlyMap<number, number>,
): ExitRoots {
	const { ir } = analysis;
	const reads = collectingReads(ir);
	const values = exactRootCandidates(ir, located, liveRootCandidates(live, reads));
	const words = frameInputRoots(ir, new Set(reads), frame, vectorReads);
	const vectors = captureVectors(ir, analysis.phis);
	// Another word can have this place in a frame that is never resumed.
	const entryState = ir.op[0] === Op.Resuming ? frame.entryState : undefined;
	let capacity = 0;
	for (const read of reads)
		capacity = Math.max(capacity, values.get(read)!.length + words.get(read)!.size);
	return {
		capacity,
		at(read, { words: own = [], usedOperands = false }) {
			const references: Array<LiveReference> = [];
			const inFrame = new Set<number>();
			if (read !== NO_READ) {
				const candidates = values.get(read);
				if (candidates === undefined)
					throw new Error(`${ir.name}: no root map for read position ${read}`);
				for (const value of candidates)
					if (!usedOperands || liveAfter(live, value, read))
						references.push({ value, word: -1, raw: vectors[value] === 1 });
				for (const word of words.get(read)!) inFrame.add(word);
			}
			for (const word of own) inFrame.add(word);
			for (const word of inFrame)
				if (word !== frame.args && word !== frame.env)
					references.push({ value: -1, word, raw: word === entryState });
			return {
				references,
				args: frame.args !== undefined && inFrame.has(frame.args),
				env: inFrame.has(frame.env),
			};
		},
	};
}
