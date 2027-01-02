import { HELPERS } from "./abi.ts";
import type { FamilyAnalysis } from "./analysis.ts";
import { BUILTINS } from "./builtins.ts";
import { callsProgram, mayCollect, mayReenter } from "./effects.ts";
import { Op, successors } from "./ir.ts";
import type { ArgumentVectors, FamilyIr } from "./ir.ts";
import { liveAfter } from "./liveness.ts";
import type { Liveness } from "./liveness.ts";
import type { Label } from "./machine.ts";
import type { ReturnPosition } from "./positions.ts";
import {
	captureVectors,
	exactRootCandidates,
	frameInputRoots,
	liveRootCandidates,
} from "./root-map.ts";
import type { RootInputs } from "./root-map.ts";
import {
	Effect,
	HELPER_ROWS,
	NATIVE_RUNTIME_ENTRIES,
	operationAnswer,
	pathsOf,
	RUNTIME,
	runtimeEntrySymbol,
	UNKNOWN_CALL,
} from "./runtime-operations.ts";
import type {
	HelperRole,
	OperationPath,
	OperationRow,
	ExitAnswer,
} from "./runtime-operations.ts";
import { ANY } from "./value-types.ts";

/**
 * What a call out of compiled code does and asks of the code that makes it. Both backends
 * publish roots, name a position and look for an exception by this one description, so
 * an exit cannot be a leaf in one of them and collect in the other.
 */
export interface Exit {
	/** The collector may run during the call. */
	readonly collects: boolean;
	/** Code of the program may run during the call and change every object it reaches. */
	readonly reenters: boolean;
	/** The call itself may change a binding or a property. */
	readonly writes: boolean;
	/**
	 * The runtime polls for a collection once that code returned to it, or no poll could
	 * collect then. Otherwise the function that makes the call has to, as it returns.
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
	readonly answer: ExitAnswer;
	/** The types of the value it returns, or `ANY` when no operation goes by them. */
	readonly returns: number;
}

/** An exit that code takes: its description, looked up once, and what it calls. */
export interface TakenExit {
	readonly symbol: string;
	readonly exit: Exit;
	/** What a trace taken during the call shows of the function, or nothing to leave it out. */
	readonly shown: Pick<ReturnPosition, "entry" | "constructs"> | undefined;
	/** Where the values are read that the collector still needs, unless it can't run during it. */
	readonly read?: number | undefined;
	/** Where what it enters returns to with an exception. Otherwise the code after it tests. */
	readonly handler: Label | undefined;
}

function exitFromRow(row: OperationRow): Exit {
	const collects = (row.effects & Effect.collects) !== 0;
	const reenters = (row.effects & Effect.reenters) !== 0;
	return {
		collects,
		reenters,
		writes: (row.effects & Effect.writes) !== 0,
		polls: row.polls,
		rooted: row.rooted ?? false,
		traces: row.traces ?? (reenters || row.exception !== "never"),
		answer: operationAnswer(row),
		returns: typeof row.returns === "number" ? row.returns : row.returns(ANY),
	};
}

const ANYTHING = exitFromRow(UNKNOWN_CALL);
const HELPERS_BY_SYMBOL = new Map<string, HelperRole>([
	...(Object.keys(HELPERS) as Array<HelperRole>).map(
		(role) => [HELPERS[role], role] as const,
	),
	...[...NATIVE_RUNTIME_ENTRIES.keys()].map((symbol) => [symbol, "runtime"] as const),
]);
const HELPER_EXITS = new Map(
	[...HELPER_ROWS].map(([role, row]) => [role, exitFromRow(row)] as const),
);

// The native builtin call always tests completion, including after a tag test.
const BUILTIN_EXITS = BUILTINS.map((row) => exitFromRow({ ...row, answer: "test" }));

function isHelper(by: OperationPath["by"]): by is HelperRole {
	return Object.hasOwn(HELPERS, by);
}

/** By operation, paths through helpers that machine code may call, by ABI role. */
const NATIVE_HELPERS = RUNTIME.map((operation) => {
	const helpers = new Map<HelperRole, OperationPath>();
	for (const path of pathsOf(operation, "native"))
		if (isHelper(path.by)) helpers.set(path.by, path);
	return helpers;
});

const RUNTIME_EXITS = NATIVE_HELPERS.map(
	(paths) => new Map([...paths].map(([role, row]) => [role, exitFromRow(row)] as const)),
);

/** Describes a native exit, with the operation index for indexed helper ABIs. */
export function exitOf(
	symbol: string,
	caller?: { readonly ir: Pick<FamilyIr, "op" | "a">; readonly index: number },
): Exit {
	const role = HELPERS_BY_SYMBOL.get(symbol);
	if (role === undefined) return ANYTHING;
	if (caller !== undefined) {
		const { ir, index } = caller;
		const op = ir.op[index]!;
		const argument = ir.a[index]!;
		if (op === Op.Runtime) {
			const exit = RUNTIME_EXITS[argument]?.get(role);
			if (exit !== undefined) return exit;
		}
		if ((role === "builtin" || role === "native") && op === Op.BuiltinCall)
			return BUILTIN_EXITS[argument] ?? ANYTHING;
	}
	return HELPER_EXITS.get(role) ?? ANYTHING;
}

const OPERATION_NAMES: ReadonlySet<string> = new Set(RUNTIME.map(({ name }) => name));

function requirePath(where: string, operation: number, symbol: string): void {
	const { name } = RUNTIME[operation]!;
	const role = HELPERS_BY_SYMBOL.get(symbol);
	const path = role && NATIVE_HELPERS[operation]!.get(role);
	if (path === undefined)
		throw new Error(`${where} calls ${symbol} for ${name}, which has no such path`);
	if (role === "runtime" && NATIVE_RUNTIME_ENTRIES.get(symbol) !== operation)
		throw new Error(`${where} calls ${symbol} for ${name}, which has a different entry`);
	// One can go through another for a part of what it does, which its row has to say.
	if (role !== name && OPERATION_NAMES.has(role!) && path.auxiliary !== true)
		throw new Error(`${where} calls ${symbol} for ${name}, but it performs ${role}`);
}

/** The helper that performs runtime operation `operation` whole, and how it gets the operands. */
export function nativeCall(operation: number) {
	for (const { by, passes } of NATIVE_HELPERS[operation]!.values())
		if (passes !== undefined && isHelper(by))
			return {
				symbol:
					by === "runtime" ? runtimeEntrySymbol(RUNTIME[operation]!.name) : HELPERS[by],
				passes,
			};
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
	/** The callee constructs, which a stack trace can't tell from the function itself. */
	readonly constructs?: boolean;
	/** The original source offset when one operation performs several checked steps. */
	readonly position?: number;
	/** The call goes into a function, not a helper, and all of those leave for a handler. */
	readonly enters?: boolean;
	/** What its helper has to keep, as `KEEP_GENERAL` and `KEEP_DOUBLE`, when no operation takes it. */
	readonly kept?: number;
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
 * anything that does more, however the call finds its roots. `pollingReturns` has to
 * know a call of the program that the runtime doesn't poll for.
 */
export function exitRead(
	ir: Pick<FamilyIr, "name" | "op" | "a" | "blockStart">,
	taker: Taker,
	symbol: string,
	exit: Exit,
): number {
	const { collects, reenters, polls } = exit;
	if (taker === "end") return NO_READ;
	if (typeof taker !== "number") {
		if (reenters)
			throw new Error(`${ir.name}: a check of the stack calls a helper that may do more`);
		return taker === "entry" ? 0 : 2 * pollPosition(ir, taker.poll);
	}
	if (collects && !mayCollect(ir, taker))
		throw new Error(`${ir.name}: v${taker} calls a helper that may collect`);
	if (reenters && !mayReenter(ir, taker))
		throw new Error(`${ir.name}: v${taker} calls a helper that may run other code`);
	if (reenters && !polls && !callsProgram(ir, taker))
		throw new Error(
			`${ir.name}: v${taker} calls a helper that may run other code, but nothing polls after it`,
		);
	if (ir.op[taker] === Op.Runtime)
		requirePath(`${ir.name}: v${taker}`, ir.a[taker]!, symbol);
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
