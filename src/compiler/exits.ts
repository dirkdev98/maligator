import { HELPERS } from "./abi.ts";
import type { FamilyAnalysis } from "./analysis.ts";
import { BUILTINS } from "./builtins.ts";
import { mayCollect, mayReenter } from "./effects.ts";
import { Op, successors } from "./ir.ts";
import type { ArgumentVectors, FamilyIr } from "./ir.ts";
import { liveAfter } from "./liveness.ts";
import type { Liveness } from "./liveness.ts";
import {
	captureVectors,
	exactRootCandidates,
	frameInputRoots,
	liveRootCandidates,
} from "./root-map.ts";
import type { RootInputs } from "./root-map.ts";
import { Effect, pathsOf, RUNTIME } from "./runtime-operations.ts";
import type { OperationPath } from "./runtime-operations.ts";
import { ANY, Type } from "./value-types.ts";

/** What the code after a call does about an exception that is pending then. */
type Answer =
	/** Nothing: a call of this kind leaves none behind. */
	| "none"
	/** It tests for one and leaves for the site's own handler. */
	| "test"
	/** There always is one, so it leaves for the handler without a test. */
	| "leave"
	/**
	 * The call returned a flag. When that is false, the program is being stopped or the
	 * function had no stack to start on, and it ends past every handler of its own.
	 */
	| "flag"
	/** It tests, but only the end of the program is pending, which passes every handler. */
	| "terminated"
	/** The function returns with what the call made of it, and its caller tests. */
	| "return";

/**
 * What a call out of compiled code does and asks of the code that makes it. Both backends
 * publish roots, store a position and look for an exception by this one description, so
 * an exit cannot be a leaf in one of them and collect in the other.
 */
export interface Exit {
	/** The collector may run during the call. */
	readonly collects: boolean;
	/** Code of the program may run during the call and change every object it reaches. */
	readonly reenters: boolean;
	/**
	 * The runtime polls for a collection once that code returned to it. Otherwise the
	 * function that makes the call has to, as it returns.
	 */
	readonly polls: boolean;
	/**
	 * What the function still needs is a root without its help. Otherwise it publishes
	 * what is live across a call that collects.
	 */
	readonly rooted: boolean;
	/**
	 * May capture a stack trace, in code of the program or for an error it creates: the
	 * frame has to name the site's position.
	 */
	readonly traces: boolean;
	readonly answer: Answer;
	/** The types of the value it returns, or `ANY` when no operation goes by them. */
	readonly returns: number;
}

/** An exit that code takes: its description, looked up once, and what it calls. */
export interface TakenExit {
	readonly symbol: string;
	readonly exit: Exit;
}

const LEAF: Exit = {
	collects: false,
	reenters: false,
	polls: false,
	rooted: false,
	traces: false,
	answer: "none",
	returns: ANY,
};
/** What a call nobody described asks, and so does every call of a function. */
const ANYTHING: Exit = {
	collects: true,
	reenters: true,
	polls: false,
	rooted: false,
	traces: true,
	answer: "test",
	returns: ANY,
};
/** Runs code of the program only through `mal_vm_call_value` or a poll of its own. */
const POLLS: Exit = { ...ANYTHING, polls: true };
/** Makes an object, or an error when that fails, and runs no code of the program. */
const CREATES: Exit = { ...ANYTHING, reenters: false };
/** Interns or creates a value the program does not see being made. */
const INTERNS: Exit = { ...LEAF, collects: true };

const HELPER_EXITS: ReadonlyMap<string, Exit> = new Map([
	// Flattening a string takes memory that the collector does not hand out.
	[HELPERS.strictEquals, LEAF],
	[HELPERS.stringEqualsCodeUnit, LEAF],
	[HELPERS.getPrototype, { ...LEAF, returns: Type.object | Type.null }],
	[HELPERS.codeUnit, LEAF],
	[HELPERS.cachedCodeUnit, LEAF],
	[HELPERS.captureStore, { ...LEAF, returns: Type.undefined }],
	[HELPERS.storeField, { ...LEAF, returns: Type.undefined }],
	[HELPERS.catch, { ...LEAF, answer: "terminated" }],
	[HELPERS.resume, LEAF],
	// The value it throws has its trace already.
	[HELPERS.throw, { ...LEAF, answer: "leave" }],
	// Code asks for these once it found the binding empty.
	[HELPERS.throwUninitialized, { ...CREATES, answer: "leave", returns: 0 }],
	[HELPERS.moduleRead, { ...CREATES, answer: "leave" }],
	[HELPERS.string, INTERNS],
	[HELPERS.functionValue, INTERNS],
	[HELPERS.typeof, INTERNS],
	[HELPERS.captures, CREATES],
	[HELPERS.closure, CREATES],
	[HELPERS.array, CREATES],
	[HELPERS.arrayAppend, { ...CREATES, returns: Type.undefined }],
	[HELPERS.arrayReserve, { ...CREATES, returns: Type.object }],
	[HELPERS.arrayFrom, { ...ANYTHING, returns: Type.object }],
	[HELPERS.object, CREATES],
	[HELPERS.newContext, { ...CREATES, returns: Type.object }],
	[HELPERS.copyContext, { ...CREATES, returns: Type.object }],
	[HELPERS.newReceiver, { ...CREATES, returns: Type.object }],
	// Without a cell at hand it leaves the collection to `newReceiver`.
	[HELPERS.newInstance, { ...LEAF, returns: Type.object }],
	[HELPERS.learnInstance, { ...LEAF, returns: Type.object }],
	[HELPERS.binary, POLLS],
	[HELPERS.negate, POLLS],
	[HELPERS.unary, POLLS],
	[HELPERS.toNumber, POLLS],
	[HELPERS.number, POLLS],
	[HELPERS.toString, { ...POLLS, returns: Type.string }],
	[HELPERS.propertyKey, POLLS],
	[HELPERS.global, POLLS],
	[HELPERS.globalTypeof, POLLS],
	[HELPERS.setGlobal, POLLS],
	[HELPERS.setGlobalSloppy, POLLS],
	[HELPERS.getNamed, POLLS],
	[HELPERS.setNamed, POLLS],
	[HELPERS.setNamedSloppy, POLLS],
	[HELPERS.getElement, POLLS],
	[HELPERS.presentElement, POLLS],
	[HELPERS.arrayLoop, { ...LEAF, returns: Type.number }],
	[HELPERS.argumentsElement, POLLS],
	[HELPERS.setElement, POLLS],
	[HELPERS.define, { ...POLLS, returns: Type.undefined }],
	[HELPERS.instanceOf, { ...ANYTHING, returns: Type.boolean }],
	[HELPERS.setElementSloppy, POLLS],
	[HELPERS.destructure, POLLS],
	[HELPERS.destructureSkipping, POLLS],
	// The prologue stored the position that an overflow at the entry is traced to.
	[HELPERS.enter, { ...INTERNS, answer: "flag" }],
	// Runs before the function has a frame, and nothing of it is live then.
	[HELPERS.stackOverflow, { ...INTERNS, rooted: true, answer: "leave" }],
	// Only the result is left, which these root themselves.
	[HELPERS.leave, { ...INTERNS, rooted: true, answer: "return" }],
	[HELPERS.leaveFields, { ...INTERNS, rooted: true, answer: "return" }],
	// Resolving a promise reads `constructor` or `then`, which can be getters.
	[HELPERS.await, { ...POLLS, answer: "return" }],
	[HELPERS.generatorComplete, { ...POLLS, answer: "return" }],
	[HELPERS.yield, { ...LEAF, answer: "return" }],
	[HELPERS.getIterator, { ...ANYTHING, returns: Type.object }],
	[HELPERS.entriesIterator, { ...ANYTHING, returns: Type.object }],
	[HELPERS.openIterator, { ...ANYTHING, returns: Type.undefined }],
	[HELPERS.iteratorRest, { ...ANYTHING, returns: Type.object }],
	[HELPERS.iteratorClose, { ...ANYTHING, returns: Type.undefined }],
	[HELPERS.iteratorCloseQuietly, { ...ANYTHING, returns: Type.undefined }],
	[HELPERS.regexpShared, { ...CREATES, returns: Type.object }],
	[HELPERS.loadPrivate, CREATES],
	[HELPERS.storePrivate, { ...CREATES, returns: Type.undefined }],
	[HELPERS.definePrivate, { ...CREATES, returns: Type.undefined }],
	[HELPERS.requirePrivate, { ...CREATES, returns: Type.undefined }],
	[HELPERS.hasPrivate, { ...CREATES, returns: Type.boolean }],
	[HELPERS.hasProperty, { ...ANYTHING, returns: Type.boolean }],
	[HELPERS.forInHas, { ...ANYTHING, returns: Type.boolean }],
	[HELPERS.construct, { ...ANYTHING, returns: Type.object }],
	[HELPERS.superConstruct, { ...ANYTHING, returns: Type.object }],
	[HELPERS.assetHandle, { ...ANYTHING, returns: Type.object }],
]);

/**
 * What the runtime's dispatcher does for each operation it performs. It has no description
 * of its own, as that depends on the operation. The code that calls it always tests for an
 * exception, also after an operation that leaves none.
 */
const DISPATCHER_EXITS: ReadonlyArray<Exit | undefined> = RUNTIME.map(({ paths }) => {
	const path = paths.find(({ by }) => by === "runtime");
	if (path === undefined) return undefined;
	const { collects, reenters } = effectsOfPath(path);
	return {
		collects,
		reenters,
		polls: path.polls,
		rooted: false,
		traces: reenters || path.exception !== "never",
		answer: "test",
		returns: ANY,
	};
});

/** What the runtime does for each function of `BUILTINS`, of which some run code of the program. */
const BUILTIN_EXITS: ReadonlyArray<Exit> = BUILTINS.map((builtin) =>
	effectsOfPath(builtin).reenters ? POLLS : CREATES,
);

function effectsOfPath({ effects }: Pick<OperationPath, "effects">) {
	return {
		collects: (effects & Effect.collects) !== 0,
		reenters: (effects & Effect.reenters) !== 0,
	};
}

/** The helpers that take the operation to perform as their first argument. */
const DISPATCHERS: ReadonlySet<string> = new Set([
	HELPERS.runtime,
	HELPERS.spread,
	HELPERS.spreadRest,
]);

/**
 * The description of a call of `symbol`, which is a helper or a function. For a
 * dispatcher and for a built-in function it depends on the operation that `caller` names.
 */
export function exitOf(
	symbol: string,
	caller?: { readonly ir: Pick<FamilyIr, "op" | "a">; readonly index: number },
): Exit {
	if (DISPATCHERS.has(symbol) && caller?.ir.op[caller.index] === Op.Runtime) {
		const exit = DISPATCHER_EXITS[caller.ir.a[caller.index]!];
		if (exit !== undefined) return exit;
	}
	if (symbol === HELPERS.builtin && caller?.ir.op[caller.index] === Op.BuiltinCall)
		return BUILTIN_EXITS[caller.ir.a[caller.index]!]!;
	return HELPER_EXITS.get(symbol) ?? ANYTHING;
}

const OPERATION_NAMES: ReadonlySet<string> = new Set(RUNTIME.map(({ name }) => name));

/** How a path says that its exceptions are answered. */
const ANSWERS = { never: "none", possible: "test", always: "leave" } as const;

/**
 * Refuses a call of `symbol` that the row of runtime operation `operation` does not have.
 * The helper's own description decides: the passes went by the row, so where the two
 * differ one of them is wrong.
 */
function requirePath(where: string, operation: number, symbol: string, exit: Exit): void {
	const { name } = RUNTIME[operation]!;
	const path = NATIVE_HELPERS[operation]!.get(symbol);
	const call = `${where} calls ${symbol} for ${name}`;
	if (path === undefined) throw new Error(`${call}, which has no such path`);
	// A dispatcher does what the row says.
	if (DISPATCHERS.has(symbol)) return;
	if (path.by !== name && OPERATION_NAMES.has(path.by))
		throw new Error(`${call}, but it performs ${path.by}`);
	const { collects, reenters } = effectsOfPath(path);
	const differs =
		collects !== exit.collects
			? "collection"
			: reenters !== exit.reenters
				? "running other code"
				: path.polls !== exit.polls
					? "polling"
					: ANSWERS[path.exception] !== exit.answer
						? "exceptions"
						: typeof path.returns === "number" && (exit.returns & ~path.returns) !== 0
							? "its result"
							: undefined;
	if (differs !== undefined)
		throw new Error(`${call}, but the two disagree about ${differs}`);
}

function isHelper(by: OperationPath["by"]): by is keyof typeof HELPERS {
	return by in HELPERS;
}

/** By operation, the paths through helpers that machine code may call, by their symbol. */
const NATIVE_HELPERS: ReadonlyArray<ReadonlyMap<string, OperationPath>> = RUNTIME.map(
	(operation) => {
		const helpers = new Map<string, OperationPath>();
		for (const path of pathsOf(operation, "native"))
			if (isHelper(path.by)) helpers.set(HELPERS[path.by], path);
		return helpers;
	},
);

/** The helper that performs runtime operation `operation` whole, and how it gets the operands. */
export function nativeCall(operation: number) {
	for (const { by, passes } of NATIVE_HELPERS[operation]!.values())
		if (passes !== undefined && isHelper(by)) return { by, passes };
	throw new Error(`${RUNTIME[operation]!.name} has no path in machine code`);
}

/** Whether the function has to publish what is live across the call. */
export function publishesRoots({ collects, rooted }: Exit): boolean {
	return collects && !rooted;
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
	const exit = exitOf(helper);
	if (site.preciseRoots && publishesRoots(exit)) return false;
	return site.leavesFunction || exit.answer === "none";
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

/**
 * What takes an exit: the operation with that index, the check of the loop whose first
 * block is `poll`, or the function itself, before its first operation or after its last.
 */
export type Taker = number | { readonly poll: number } | "entry" | "end";

/** What else a site knows about its exit. */
export interface ExitSite {
	/** What takes it, when that isn't the current operation. */
	readonly taker?: Exclude<Taker, number>;
	/** Words of the frame that the site's own code filled before it. */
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

/** The read position of an exit after the last operation. */
const NO_READ = -1;

/**
 * The read position of the exit that `taker` takes to call `symbol`. The passes before
 * this one moved and dropped code by what an operation may do, so its code may not call
 * anything that does more, however the call finds its roots. `leavePolls` says whether
 * the returns of the function poll for a collection, as they have to when it calls code
 * of the program and the runtime doesn't poll for it.
 */
export function exitRead(
	ir: Pick<FamilyIr, "name" | "op" | "a" | "blockStart">,
	taker: Taker,
	symbol: string,
	exit: Exit,
	leavePolls: boolean,
): number {
	const { collects, reenters, polls, traces } = exit;
	if (taker === "end") return NO_READ;
	if (typeof taker !== "number") {
		if (reenters || traces)
			throw new Error(`${ir.name}: a check of the stack calls a helper that may do more`);
		return taker === "entry" ? 0 : 2 * pollPosition(ir, taker.poll);
	}
	if (collects && !mayCollect(ir, taker))
		throw new Error(`${ir.name}: v${taker} calls a helper that may collect`);
	if (reenters && !mayReenter(ir, taker))
		throw new Error(`${ir.name}: v${taker} calls a helper that may run other code`);
	if (reenters && !polls && !leavePolls)
		throw new Error(
			`${ir.name}: v${taker} calls a helper that may run other code, but nothing polls after it`,
		);
	if (ir.op[taker] === Op.Runtime)
		requirePath(`${ir.name}: v${taker}`, ir.a[taker]!, symbol, exit);
	return 2 * taker;
}

/** The operation whose operands are live while the loop at `header` polls. */
function pollPosition(ir: Pick<FamilyIr, "op" | "blockStart">, header: number): number {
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
		if (mayCollect(ir, index)) reads.add(2 * index);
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
	vectors: ArgumentVectors,
): ExitRoots {
	const { ir } = analysis;
	const reads = collectingReads(ir);
	const values = exactRootCandidates(ir, located, liveRootCandidates(live, reads));
	const words = frameInputRoots(ir, new Set(reads), frame, vectors);
	const captures = captureVectors(ir, analysis.phis);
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
						references.push({ value, word: -1, raw: captures[value] === 1 });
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
