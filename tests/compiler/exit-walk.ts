import {
	FrameRecord,
	HELPERS,
	HIDDEN_FRAME,
	SHARED_CODE,
	Value,
	VM_COMPLETION_KIND_OFFSET,
	VM_ROOT_FRAME_HEAD_OFFSET,
	VM_WORDS,
	VM_WORDS_OFFSET,
} from "../../src/compiler/abi.ts";
import {
	Assembler,
	Cond,
	decodeLocalBranch,
	FP,
	isAddImm,
	isBl,
	ldpPost,
	ldrb,
	LR,
	movSp,
	movnW,
	movzW,
	RET,
	SP,
	str,
	sturW,
	tstByte,
	ZR,
} from "../../src/compiler/arm64/assembler.ts";
import { readElf } from "../../src/compiler/elf.ts";
import { exitOf, publishesRoots } from "../../src/compiler/exits.ts";
import { readMachO, relocationsOf } from "../../src/compiler/macho.ts";
import { HELPER_SYMBOLS } from "../../src/compiler/runtime-operations.ts";
import { disassemble } from "./x64-disassembler.ts";
import type { Disassembly } from "./x64-disassembler.ts";

/** One instruction, as far as it takes part in an exit. */
interface Step {
	/** Makes the function's own root frame the newest one, or the one that was before. */
	readonly roots?: "publish" | "withdraw";
	/**
	 * Stores the entry of the position table that a trace reads, or the one a site passed.
	 * `HIDDEN_FRAME` leaves the function out of the trace.
	 */
	readonly names?: number | "passed";
	/** The position that a site passes to the shared body it calls. */
	readonly passes?: number;
	/** The helper or function it calls. */
	readonly calls?: string;
	/** Looks whether an exception is pending, or at the flag that a call returned. */
	readonly tests?: "exception" | "flag";
	readonly returns?: boolean;
	/** Puts undefined where the function returns its result. */
	readonly clearsResult?: boolean;
	/** Takes down the function's frame, also from inside a shared body. */
	readonly unwinds?: boolean;
	/** The instruction it can go to besides the next one. */
	readonly target?: number;
	/** What the look before it found when it goes to `target`. */
	readonly on?: "pending" | "clear";
	/** Code of the function that it calls. */
	readonly enters?: number;
	/** Whether the next instruction can't follow it. */
	readonly ends?: boolean;
}

/** Follows every path through a function's machine code. */
interface Code {
	/** Where each `Step` is found, by the address that branches name. */
	readonly step: (at: number) => Step;
	readonly next: (at: number) => number;
	readonly places: ReadonlyArray<number>;
	/** The byte of the object whose lowest bit turns the condition of a branch around. */
	readonly conditionByte: (at: number) => number;
}

/**
 * The helper whose exit a call of `symbol` takes, if it takes one. A call that preserves
 * registers takes the exit of its helper, and the dispatch of a call may do all that the
 * runtime's may. Other code that the pack shares between functions leaves nothing behind.
 */
export function helperOf(symbol: string | undefined): string | undefined {
	if (symbol === undefined) return undefined;
	if (symbol === SHARED_CODE.dispatch) return HELPERS.callMethod;
	if (Object.values<string>(SHARED_CODE).includes(symbol)) return undefined;
	const plain = symbol.replace(/_kept(_general)?$/, "");
	return HELPER_SYMBOLS.has(plain) ? plain : symbol;
}

function called(symbol: string): Step {
	const calls = helperOf(symbol);
	return calls === undefined ? {} : { calls };
}

/** The registers that code of either backend keeps the VM in and copies roots through. */
const ARM64 = { vm: 19, scratch: 16, passed: 3 };

function arm64Code(object: Uint8Array): Code {
	const image = readMachO(object);
	const text = image.sections[0]!;
	const words = new Uint32Array(
		object.slice(text.offset, text.offset + text.size).buffer,
	);
	const symbols = new Map(
		relocationsOf(image, text).map(({ address, symbol }) => [address / 4, symbol]),
	);
	const setHead = str(ARM64.scratch, ARM64.vm, VM_ROOT_FRAME_HEAD_OFFSET);
	const readCompletion = ldrb(ARM64.scratch, ARM64.vm, VM_COMPLETION_KIND_OFFSET);
	const storePosition = sturW(ARM64.scratch, FP, FrameRecord.position);
	const storeNone = sturW(ZR, FP, FrameRecord.position);
	const storePassed = sturW(ARM64.passed, FP, FrameRecord.position);
	const hidden = movnW(ARM64.scratch, 0);
	const unwind = movSp(SP, FP);
	const leave = ldpPost(FP, LR, SP, 16);
	const undefinedResult = constant(0, Value.undefined);
	/** What a MOVZ of a small number into w<to> puts there. */
	const small = (word: number, to: number) =>
		(word & 0xffe0001f) >>> 0 === movzW(to, 0) ? (word >>> 5) & 0xffff : undefined;
	return {
		places: [...words.keys()],
		// CBZ and CBNZ differ in the opcode, B.cond in the condition.
		conditionByte: (at) =>
			text.offset + 4 * at + (testsRegister(words[at]!) === undefined ? 0 : 3),
		next: (at) => at + 1,
		step(at) {
			const word = words[at]!;
			if (word === RET) return { returns: true, ends: true };
			// A shared body also reloads the frame pointer and LR, but only the
			// function's exit releases its local storage before that reload.
			if (
				word === unwind ||
				(words[at + 1] === leave &&
					words[at + 2] === RET &&
					((word & 0xffc003e0) >>> 0 === 0xa8c003e0 ||
						(word & 0xffe00fe0) >>> 0 === 0xf84007e0))
			)
				return { unwinds: true };
			if (undefinedResult.every((each, index) => words[at - index] === each))
				return { clearsResult: true };
			// Leaving restores the previous frame from memory, entering takes an address.
			if (word === setHead)
				return { roots: isAddImm(words[at - 1]!) ? "publish" : "withdraw" };
			if (word === storePosition) {
				const previous = words[at - 1]!;
				return {
					names: previous === hidden ? HIDDEN_FRAME : small(previous, ARM64.scratch),
				};
			}
			if (word === storeNone) return { names: 0 };
			if (word === storePassed) return { names: "passed" };
			const passes = small(word, ARM64.passed);
			if (passes !== undefined) return { passes };
			if (word === readCompletion) return { tests: "exception" };
			if (word === tstByte(0)) return { tests: "flag" };
			const symbol = symbols.get(at);
			if (isBl(word))
				return symbol === undefined
					? { enters: at + (((word & 0x3ffffff) << 6) >> 6) }
					: called(symbol);
			const target = decodeLocalBranch(word, at * 4);
			if (target === undefined) return {};
			return {
				target: target / 4,
				ends: word >>> 26 === 0b000101,
				...arm64Outcome(word, words[at - 1] === readCompletion),
			};
		},
	};
}

/** Whether a CBNZ or a CBZ of a 32-bit register is there, by its mnemonic. */
const testsRegister = (word: number) =>
	word >>> 24 === 0x35 ? "cbnz" : word >>> 24 === 0x34 ? "cbz" : undefined;

/** What a branch goes by: the completion that was just loaded, or a flag that is false. */
function arm64Outcome(word: number, loaded: boolean): Pick<Step, "on"> {
	const register = testsRegister(word);
	if (register !== undefined)
		return loaded && (word & 0x1f) === ARM64.scratch
			? { on: register === "cbnz" ? "pending" : "clear" }
			: {};
	if (word >>> 24 !== 0x54) return {};
	if ((word & 0xf) === Cond.EQ) return { on: "pending" };
	return (word & 0xf) === Cond.NE ? { on: "clear" } : {};
}

/** The instructions that put a value in a register, the last one first. */
function constant(register: number, value: bigint): ReadonlyArray<number> {
	const asm = new Assembler();
	asm.movConstant(register, value);
	return [...new Uint32Array(asm.finish().code.slice().buffer)].toReversed();
}

/** Whether x64 code compares the VM's completion kind with zero here, in memory or once it is loaded. */
export function testsCompletion(
	instructions: Disassembly["instructions"],
	index: number,
): boolean {
	const { mnemonic, operands } = instructions[index]!;
	const kind = "byte ptr [rbx]";
	if (mnemonic === "cmp" && operands[0] === kind) return Number(operands[1]) === 0;
	const loaded = instructions[index - 1]?.operands;
	return (
		mnemonic === "test" &&
		loaded?.[1] === kind &&
		operands.every((operand) => operand === loaded[0])
	);
}

/** `undefined` as objdump writes it: where the VM has it, or as an immediate before that is known. */
const UNDEFINED = [
	`qword ptr [rbx + 0x${(VM_WORDS_OFFSET + 8 * VM_WORDS.indexOf(Value.undefined)).toString(16)}]`,
	`-0x${(-BigInt.asIntN(64, Value.undefined)).toString(16)}`,
];

function x64Code(object: Uint8Array): Code {
	const { instructions, relocations } = disassemble(object);
	const symbols = new Map(
		relocations.get(".text")!.map(({ offset, symbol }) => [offset, `_${symbol}`]),
	);
	const places = new Map(instructions.map(({ offset }, index) => [offset, index]));
	const text = readElf(object).sections.find(({ name }) => name === ".text")!.offset;
	const head = `qword ptr [rbx + 0x${VM_ROOT_FRAME_HEAD_OFFSET.toString(16)}]`;
	const inRecord = (field: number) => `dword ptr [rbp - 0x${(-field).toString(16)}]`;
	const position = inRecord(FrameRecord.position);
	// The prologue names the position of the function itself.
	const entry = instructions.find(({ operands }) => operands[0] === position);
	const after = (at: number) => instructions[places.get(at)! + 1]?.offset ?? -1;
	const small = (operand: string | undefined) =>
		/^(0x)?[0-9a-f]+$/.test(operand ?? "") ? Number(operand) : undefined;
	return {
		places: [...places.keys()],
		// A branch out of reach of the short form has an escape byte in front.
		conditionByte: (at) => text + at + (object[text + at] === 0x0f ? 1 : 0),
		next: after,
		step(at) {
			const index = places.get(at)!;
			const instruction = instructions[index]!;
			const { mnemonic, operands, target } = instruction;
			if (mnemonic === "ret") return { returns: true, ends: true };
			if (mnemonic === "leave") return { unwinds: true };
			if (operands[0] === "rax" && UNDEFINED.includes(operands[1]!))
				return { clearsResult: true };
			if (operands[0] === head)
				return {
					roots: instructions[index - 1]!.mnemonic === "lea" ? "publish" : "withdraw",
				};
			if (operands[0] === position && instruction !== entry)
				return {
					names:
						Number(operands[1]) === HIDDEN_FRAME >>> 0
							? HIDDEN_FRAME
							: (small(operands[1]) ?? "passed"),
				};
			if (mnemonic === "mov" && operands[0] === "ecx" && small(operands[1]) !== undefined)
				return { passes: small(operands[1])! };
			if (testsCompletion(instructions, index)) return { tests: "exception" };
			if (mnemonic === "test" && operands[0] === "al") return { tests: "flag" };
			if (mnemonic === "call") {
				const symbol = symbols.get(after(at) - 4);
				return symbol === undefined ? { enters: target! } : called(symbol);
			}
			if (target === undefined) return {};
			// A completion is zero without an exception, and a flag with one.
			const equal = testsCompletion(instructions, index - 1) ? "clear" : "pending";
			return {
				target,
				ends: mnemonic === "jmp",
				...(mnemonic === "je" && { on: equal }),
				...(mnemonic === "jne" && { on: opposite(equal) }),
			};
		},
	};
}

const opposite = (outcome: "pending" | "clear") =>
	outcome === "pending" ? "clear" : "pending";

/** The exception of the last call, as far as a path through the code knows about it. */
interface Pending {
	readonly call: string;
	/**
	 * Nothing looked yet, the instruction before compared, or there is one: the path is
	 * the edge of a test that found it, or the call always throws.
	 */
	readonly known: "unknown" | "compared" | "thrown";
}

/** What the instructions so far left for those that follow. */
interface State {
	/** Whether the collector sees a root frame of this function. */
	readonly published: boolean;
	readonly pending: Pending | undefined;
	/** Where the shared body that this is part of goes back to. */
	readonly returnsTo: number | undefined;
	/** The jump that led to the shared body that this is part of, when it doesn't go back. */
	readonly jumpedFrom: number | undefined;
	/** The position that a trace would show. */
	readonly position: number | undefined;
	/** The position that the instruction before this one passes to a shared body. */
	readonly passed: number | undefined;
	/** Whether the function would return undefined. */
	readonly isCleared: boolean;
}

/** Whether a handler of the function may catch what the call throws. */
const isCaught = ({ call }: Pending) =>
	exitOf(call).answer === "test" || exitOf(call).answer === "leave";

/** The states that differ in what the code has to do next. */
function kindOf({ pending, isCleared }: State): string {
	if (pending === undefined) return "none";
	if (pending.known === "thrown")
		return `${isCaught(pending) ? "caught" : "ending"}${isCleared ? ", cleared" : ""}`;
	return `${pending.known} ${exitOf(pending.call).answer}`;
}

/** One call on a path through the code. A site that shares a body has its own call of it. */
export interface WalkedCall {
	readonly symbol: string;
	/** The entry of the function's position table that a trace taken during the call shows. */
	readonly position: number | undefined;
	/**
	 * Which entries the first calls have that can follow in the handler where the call's
	 * exception goes, or nothing when that leaves the function.
	 */
	readonly handledAt: () => ReadonlyArray<number>;
}

/**
 * Follows every path through the machine code of a function and checks each exit on it by
 * itself: what the call's description asks for is done before the next call, a return or a
 * throw, so nothing later can hide what an exit left behind. The two edges of a test are
 * different paths: only one with an exception may reach a handler, and it may reach nothing
 * else but the end of the function, which then returns undefined. A shared body continues
 * in the state of each site that calls it or jumps there, and the site in that of the body.
 * Returns the calls it met.
 */
export function walkExits(
	arch: "arm64" | "x86-64",
	object: Uint8Array,
	preciseRoots: boolean,
	launcher = false,
): ReadonlyArray<WalkedCall> {
	const code = arch === "arm64" ? arm64Code(object) : x64Code(object);
	const steps = new Map<number, Step>();
	const stepAt = (at: number) => {
		const known = steps.get(at) ?? code.step(at);
		steps.set(at, known);
		return known;
	};
	const calls = new Map<string, WalkedCall>();
	/** By instruction and the site that a shared body has it for, what each kind of path left there. */
	const states = new Map<string, Map<string, State>>();
	const open: Array<readonly [at: number, state: State]> = [];
	const refuse = (at: number, reason: string): never => {
		throw new Error(`the instruction at ${at.toString(16)} ${reason}`);
	};
	const reach = (at: number, state: State) => {
		const place = `${at} ${state.returnsTo} ${state.jumpedFrom}`;
		const known = states.get(place) ?? new Map<string, State>();
		states.set(place, known);
		const kind = kindOf(state);
		for (const [other, { published }] of known)
			if (
				published !== state.published ||
				// What a handler may catch and what passes every handler leave by one exit.
				(kind !== other && ![kind, other].every((each) => /^(caught|ending)/.test(each)))
			)
				refuse(at, "is reached with different roots or exceptions");
		if (known.has(kind)) return;
		known.set(kind, state);
		open.push([at, state]);
	};
	const { handlersFrom, firstPositions } = destinations(stepAt, code.next);
	reach(0, {
		published: false,
		pending: undefined,
		returnsTo: undefined,
		jumpedFrom: undefined,
		position: launcher ? HIDDEN_FRAME : undefined,
		passed: undefined,
		isCleared: false,
	});
	for (let path = open.pop(); path !== undefined; path = open.pop()) {
		const [at, state] = path;
		let { published, pending, returnsTo, jumpedFrom, position, isCleared } = state;
		const answer = pending && exitOf(pending.call).answer;
		const step = stepAt(at);
		if (pending?.known === "compared" && step.on === undefined)
			refuse(at, `does not branch on the exception of ${pending.call}`);
		if (step.roots !== undefined) {
			if (published === (step.roots === "publish")) refuse(at, `${step.roots}s twice`);
			published = !published;
		}
		if (step.clearsResult === true) isCleared = true;
		const jumps = step.ends === true && step.target !== undefined;
		const passed = step.passes ?? (jumps ? state.passed : undefined);
		if (step.names !== undefined)
			position = step.names === "passed" ? state.passed : step.names;
		if (step.enters !== undefined) {
			if (pending !== undefined) refuse(at, `calls on after ${pending.call}`);
			if (returnsTo !== undefined || jumpedFrom !== undefined)
				refuse(at, "calls a shared body from another");
			reach(step.enters, { ...state, published, returnsTo: code.next(at) });
			continue;
		}
		if (step.calls !== undefined) {
			const symbol = step.calls;
			const exit = exitOf(symbol);
			const catches = symbol === HELPERS.catch;
			if (catches && !(pending?.known === "thrown" && isCaught(pending)))
				refuse(at, "catches without an exception for a handler");
			// The end of a generator takes any exception, and a finished one polls before it returns.
			const finishes =
				exit.answer === "return" &&
				(pending?.known === "thrown" || (exit.rooted && answer === "return"));
			if (pending !== undefined && !catches && !finishes)
				refuse(at, `calls on after ${pending.call}`);
			if (published !== (preciseRoots && publishesRoots(exit)))
				refuse(at, `calls ${symbol} with${published ? "" : "out"} a root frame`);
			if (exit.traces && position === undefined)
				refuse(at, `calls ${symbol} without its position`);
			const after = code.next(at);
			isCleared = false;
			calls.set(`${at} ${returnsTo} ${jumpedFrom}`, {
				symbol,
				position: exit.traces ? position : undefined,
				handledAt: () =>
					exit.answer === "none" || exit.answer === "return"
						? []
						: handlersFrom(after, exit.answer === "leave").flatMap(firstPositions),
			});
			pending =
				exit.answer === "none"
					? undefined
					: { call: symbol, known: exit.answer === "leave" ? "thrown" : "unknown" };
			position = launcher ? HIDDEN_FRAME : undefined;
		}
		if (step.tests === "exception") {
			if (pending?.known !== "unknown" || (answer !== "test" && answer !== "terminated"))
				refuse(at, `tests for an exception of ${pending?.call}`);
			pending = { ...pending!, known: "compared" };
		}
		// Helpers return flags of other kinds too.
		if (step.tests === "flag" && answer === "flag" && pending!.known === "unknown")
			pending = { ...pending!, known: "compared" };
		if (step.unwinds) returnsTo = jumpedFrom = undefined;
		if (step.returns) {
			if (published && returnsTo === undefined) refuse(at, "returns with a root frame");
			if (pending !== undefined && pending.known !== "thrown" && answer !== "return")
				refuse(at, `returns after ${pending.call}`);
			if (pending?.known === "thrown" && !isCleared)
				refuse(at, `returns a value next to an exception of ${pending.call}`);
			if (returnsTo !== undefined) {
				if (pending !== undefined)
					refuse(at, `goes back to a site with an exception of ${pending.call}`);
				reach(returnsTo, {
					...state,
					published,
					returnsTo: undefined,
					position,
					passed: undefined,
				});
			}
			continue;
		}
		const go = (to: number, outcome?: "pending" | "clear") => {
			const found = { ...pending!, known: "thrown" } as const;
			const left =
				pending?.known === "compared" && step.on !== undefined
					? outcome === "pending"
						? found
						: undefined
					: pending;
			reach(to, {
				published,
				pending: left,
				returnsTo,
				jumpedFrom,
				position,
				passed,
				isCleared,
			});
		};
		// Only a site that jumps to a shared body passes it anything.
		if (jumps && passed !== undefined) jumpedFrom = at;
		if (step.target !== undefined) go(step.target, step.on);
		if (!step.ends) go(code.next(at), opposite(step.on ?? "clear"));
	}
	return [...calls.values()];
}

/**
 * The function with one of its tests for an exception turned around, for each of them. Both
 * backends encode a condition and its opposite with a difference of one bit.
 */
export function invertedTests(
	arch: "arm64" | "x86-64",
	object: Uint8Array,
): ReadonlyArray<Uint8Array> {
	const code = arch === "arm64" ? arm64Code(object) : x64Code(object);
	return code.places
		.filter((at) => code.step(at).tests === "exception")
		.map((at) => {
			const inverted = object.slice();
			inverted[code.conditionByte(code.next(at))]! ^= 1;
			return inverted;
		});
}

/** Where exceptions go, read from the branches alone. */
function destinations(stepAt: (at: number) => Step, next: (at: number) => number) {
	/** The instructions at which `stops` ends the paths from `from`. */
	const follow = (from: number, stops: (step: Step) => boolean) => {
		const seen = new Set([from]);
		const found: Array<number> = [];
		for (const at of seen) {
			const step = stepAt(at);
			if (stops(step)) {
				found.push(at);
				continue;
			}
			if (step.target !== undefined) seen.add(step.target);
			if (!step.ends) seen.add(next(at));
		}
		return found;
	};
	/** Where the first test from `from` on goes with an exception, and without one. */
	const edgesOf = (from: number) => {
		let at = from;
		while (stepAt(at).on === undefined) at = next(at);
		const { on, target } = stepAt(at);
		return on === "pending"
			? ([target!, next(at)] as const)
			: ([next(at), target!] as const);
	};
	const handlers = new Map<number, ReadonlyArray<number>>();
	return {
		/** The handlers that the exception of the call before `after` can reach. */
		handlersFrom: (after: number, always: boolean): ReadonlyArray<number> => {
			const from = always ? after : edgesOf(after)[0];
			const known =
				handlers.get(from) ??
				follow(
					from,
					({ calls, returns }) => calls !== undefined || returns === true,
				).filter((at) => stepAt(at).calls === HELPERS.catch);
			handlers.set(from, known);
			return known;
		},
		/** The entries that the first calls with a position name in the code of `handler`. */
		firstPositions: (handler: number): ReadonlyArray<number> => {
			const [, handles] = edgesOf(next(handler));
			return follow(handles, ({ names }) => names !== undefined).flatMap((at) => {
				const { names } = stepAt(at);
				return typeof names === "number" ? [names] : [];
			});
		},
	};
}
