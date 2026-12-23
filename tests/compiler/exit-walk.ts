import {
	COMPLETION_THROW,
	FrameRecord,
	HELPERS,
	HIDDEN_FRAME,
	VM_COMPLETION_KIND_OFFSET,
	VM_ROOT_FRAME_HEAD_OFFSET,
} from "../../src/compiler/abi.ts";
import {
	Cond,
	cmpWImm,
	decodeLocalBranch,
	FP,
	isAddImm,
	isBl,
	ldrb,
	movSp,
	movzW,
	RET,
	SP,
	str,
	sturW,
	tstByte,
	ZR,
} from "../../src/compiler/arm64.ts";
import { exitOf, publishesRoots } from "../../src/compiler/exits.ts";
import { readMachO, relocationsOf } from "../../src/compiler/macho.ts";
import { disassemble } from "./x64-disassembler.ts";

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
	/** Compares whether an exception is pending, or the flag that a call returned. */
	readonly tests?: "exception" | "flag";
	readonly returns?: boolean;
	/** Takes down the function's frame, also from inside a shared body. */
	readonly unwinds?: boolean;
	/** The instruction it can go to besides the next one. */
	readonly target?: number;
	/** The outcome of the comparison before it that takes it to `target`. */
	readonly on?: "equal" | "unequal";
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
	const hide = sturW(ARM64.scratch, FP, FrameRecord.function);
	const unwind = movSp(SP, FP);
	/** What a MOVZ of a small number into w<to> puts there. */
	const small = (word: number, to: number) =>
		(word & 0xffe0001f) >>> 0 === movzW(to, 0) ? (word >>> 5) & 0xffff : undefined;
	return {
		next: (at) => at + 1,
		step(at) {
			const word = words[at]!;
			if (word === RET) return { returns: true, ends: true };
			if (word === unwind) return { unwinds: true };
			// Leaving restores the previous frame from memory, entering takes an address.
			if (word === setHead)
				return { roots: isAddImm(words[at - 1]!) ? "publish" : "withdraw" };
			if (word === storePosition) return { names: small(words[at - 1]!, ARM64.scratch) };
			if (word === storeNone) return { names: 0 };
			if (word === hide) return { names: HIDDEN_FRAME };
			if (word === storePassed) return { names: "passed" };
			const passes = small(word, ARM64.passed);
			if (passes !== undefined) return { passes };
			if (
				word === cmpWImm(ARM64.scratch, COMPLETION_THROW) &&
				words[at - 1] === readCompletion
			)
				return { tests: "exception" };
			if (word === tstByte(0)) return { tests: "flag" };
			const symbol = symbols.get(at);
			if (isBl(word))
				return symbol === undefined
					? { enters: at + (((word & 0x3ffffff) << 6) >> 6) }
					: { calls: symbol };
			const target = decodeLocalBranch(word, at * 4);
			if (target === undefined) return {};
			const conditional = word >>> 24 === 0x54;
			const condition = conditional ? word & 0xf : undefined;
			return {
				target: target / 4,
				ends: word >>> 26 === 0b000101,
				...(condition === Cond.EQ && { on: "equal" }),
				...(condition === Cond.NE && { on: "unequal" }),
			};
		},
	};
}

function x64Code(object: Uint8Array): Code {
	const { instructions, relocations } = disassemble(object);
	const symbols = new Map(
		relocations.get(".text")!.map(({ offset, symbol }) => [offset, `_${symbol}`]),
	);
	const places = new Map(instructions.map(({ offset }, index) => [offset, index]));
	const head = `qword ptr [rbx + 0x${VM_ROOT_FRAME_HEAD_OFFSET.toString(16)}]`;
	const inRecord = (field: number) => `dword ptr [rbp - 0x${(-field).toString(16)}]`;
	const position = inRecord(FrameRecord.position);
	const shown = inRecord(FrameRecord.function);
	// The prologue names the position of the function itself.
	const entry = instructions.find(({ operands }) => operands[0] === position);
	const after = (at: number) => instructions[places.get(at)! + 1]?.offset ?? -1;
	return {
		next: after,
		step(at) {
			const index = places.get(at)!;
			const instruction = instructions[index]!;
			const { mnemonic, operands, target } = instruction;
			if (mnemonic === "ret") return { returns: true, ends: true };
			if (mnemonic === "leave") return { unwinds: true };
			if (operands[0] === head)
				return {
					roots: instructions[index - 1]!.mnemonic === "lea" ? "publish" : "withdraw",
				};
			if (operands[0] === position && instruction !== entry)
				return { names: Number(operands[1]) };
			if (operands[0] === shown && Number(operands[1]) === HIDDEN_FRAME >>> 0)
				return { names: HIDDEN_FRAME };
			if (mnemonic === "cmp" && operands[0] === "byte ptr [rbx]")
				return { tests: "exception" };
			if (mnemonic === "test" && operands[0] === "al") return { tests: "flag" };
			if (mnemonic === "call") {
				const calls = symbols.get(after(at) - 4);
				return calls === undefined ? { enters: target! } : { calls };
			}
			if (target === undefined) return {};
			return {
				target,
				ends: mnemonic === "jmp",
				...(mnemonic === "je" && { on: "equal" }),
				...(mnemonic === "jne" && { on: "unequal" }),
			};
		},
	};
}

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
	/** The position that a trace would show, and the one passed to a shared body. */
	readonly position: number | undefined;
	readonly passed: number | undefined;
}

/** Whether a handler of the function may catch what the call throws. */
const isCaught = ({ call }: Pending) =>
	exitOf(call).answer === "test" || exitOf(call).answer === "leave";

/** The states that differ in what the code has to do next. */
function kindOf({ pending }: State): string {
	if (pending === undefined) return "none";
	if (pending.known === "thrown") return isCaught(pending) ? "caught" : "ending";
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
 * else but the end of the function. A shared body continues in the state of its site, and
 * the site in that of the body. Returns the calls it met.
 */
export function walkExits(
	arch: "arm64" | "x86-64",
	object: Uint8Array,
	preciseRoots: boolean,
): ReadonlyArray<WalkedCall> {
	const code = arch === "arm64" ? arm64Code(object) : x64Code(object);
	const steps = new Map<number, Step>();
	const stepAt = (at: number) => {
		const known = steps.get(at) ?? code.step(at);
		steps.set(at, known);
		return known;
	};
	const calls = new Map<string, WalkedCall>();
	/** By instruction and the site of a shared body, what each kind of path left there. */
	const states = new Map<string, Map<string, State>>();
	const open: Array<readonly [at: number, state: State]> = [];
	const refuse = (at: number, reason: string): never => {
		throw new Error(`the instruction at ${at.toString(16)} ${reason}`);
	};
	const reach = (at: number, state: State) => {
		const place = `${at} ${state.returnsTo}`;
		const known = states.get(place) ?? new Map<string, State>();
		states.set(place, known);
		const kind = kindOf(state);
		for (const [other, { published }] of known)
			if (
				published !== state.published ||
				// What a handler may catch and what passes every handler leave by one exit.
				(kind !== other && ![kind, other].every((each) => /^(caught|ending)$/.test(each)))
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
		position: undefined,
		passed: undefined,
	});
	for (let path = open.pop(); path !== undefined; path = open.pop()) {
		const [at, state] = path;
		let { published, pending, returnsTo, position, passed } = state;
		const answer = pending && exitOf(pending.call).answer;
		const step = stepAt(at);
		if (pending?.known === "compared" && step.on === undefined)
			refuse(at, `does not branch on the exception of ${pending.call}`);
		if (step.roots !== undefined) {
			if (published === (step.roots === "publish")) refuse(at, `${step.roots}s twice`);
			published = !published;
		}
		passed = step.passes ?? passed;
		if (step.names !== undefined)
			position = step.names === "passed" ? passed : step.names;
		if (step.enters !== undefined) {
			if (pending !== undefined) refuse(at, `calls on after ${pending.call}`);
			if (returnsTo !== undefined) refuse(at, "calls a shared body from another");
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
			calls.set(`${at} ${returnsTo}`, {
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
			position = undefined;
		}
		if (step.tests === "exception") {
			if (pending?.known !== "unknown" || (answer !== "test" && answer !== "terminated"))
				refuse(at, `tests for an exception of ${pending?.call}`);
			pending = { ...pending!, known: "compared" };
		}
		// Helpers return flags of other kinds too.
		if (step.tests === "flag" && answer === "flag" && pending!.known === "unknown")
			pending = { ...pending!, known: "compared" };
		if (step.unwinds) returnsTo = undefined;
		if (step.returns) {
			if (published) refuse(at, "returns with a root frame");
			if (pending !== undefined && pending.known !== "thrown" && answer !== "return")
				refuse(at, `returns after ${pending.call}`);
			if (returnsTo !== undefined) {
				if (pending !== undefined)
					refuse(at, `goes back to a site with an exception of ${pending.call}`);
				reach(returnsTo, { ...state, published, returnsTo: undefined, position });
			}
			continue;
		}
		const go = (to: number, outcome?: "equal" | "unequal") => {
			const found = { ...pending!, known: "thrown" } as const;
			const left =
				pending?.known === "compared" && step.on !== undefined
					? outcome === "equal"
						? found
						: undefined
					: pending;
			reach(to, { published, pending: left, returnsTo, position, passed });
		};
		if (step.target !== undefined) go(step.target, step.on);
		if (!step.ends) go(code.next(at), step.on === "equal" ? "unequal" : "equal");
	}
	return [...calls.values()];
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
		return on === "equal"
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
