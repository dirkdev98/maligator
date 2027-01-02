import {
	DEFINITION_SECTION,
	DefinitionField,
	ELF_DEFINITION_SECTION,
	HELPERS,
	SHARED_CODE,
	VM_COMPLETION_KIND_OFFSET,
	VM_ROOT_FRAME_HEAD_OFFSET,
} from "../../src/compiler/abi.ts";
import {
	blr,
	Cond,
	decodeLocalBranch,
	isAddImm,
	isBl,
	ldrb,
	RET,
	str,
	tstByte,
} from "../../src/compiler/arm64/assembler.ts";
import { readElf } from "../../src/compiler/elf.ts";
import { exitOf, publishesRoots } from "../../src/compiler/exits.ts";
import { readMachO, relocationsOf } from "../../src/compiler/macho.ts";
import { verifyPositions } from "../../src/compiler/positions.ts";
import type { ReturnPosition } from "../../src/compiler/positions.ts";
import { HELPER_SYMBOLS } from "../../src/compiler/runtime-operations.ts";
import { disassemble } from "./x64-disassembler.ts";
import type { Disassembly } from "./x64-disassembler.ts";

/** One instruction, as far as it takes part in an exit. */
interface Step {
	/** Makes the function's own root frame the newest one, or the one that was before. */
	readonly roots?: "publish" | "withdraw";
	/** The helper or function it calls. */
	readonly calls?: string;
	/**
	 * The entry of the position table that a trace shows during its call. Without one the
	 * function isn't in the trace.
	 */
	readonly names?: number | undefined;
	/** The call goes into a function, which returns to `lands` when it leaves with an exception. */
	readonly entersFunction?: boolean;
	readonly lands?: number | undefined;
	/** Looks whether an exception is pending, or at the flag that a call returned. */
	readonly tests?: "exception" | "flag";
	readonly returns?: boolean;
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

/** The code of the pack that calls a method, which may do all that the runtime's may. */
const SHARED_CALLS: ReadonlySet<string> = new Set(
	Object.entries(SHARED_CODE)
		.filter(([name]) => name === "dispatch" || name.startsWith("call"))
		.map(([, symbol]) => symbol),
);

/**
 * The helper whose exit a call of `symbol` takes, if it takes one. A call that preserves
 * registers takes the exit of its helper. Code that the pack shares between functions and
 * that calls no method leaves nothing behind.
 */
export function helperOf(symbol: string | undefined): string | undefined {
	if (symbol === undefined) return undefined;
	if (SHARED_CALLS.has(symbol)) return HELPERS.callMethod;
	if (Object.values<string>(SHARED_CODE).includes(symbol)) return undefined;
	const plain = symbol.replace(/_kept(_general)?$/, "");
	return HELPER_SYMBOLS.has(plain) ? plain : symbol;
}

/** An arm64 call of what a register has, as that of a function that the code knows nothing of. */
export const isRegisterCall = (word: number) =>
	(word & ~(31 << 5)) >>> 0 === blr(0) >>> 0;

function called(symbol: string): Step {
	const calls = helperOf(symbol);
	if (calls === undefined) return {};
	return {
		calls,
		entersFunction: SHARED_CALLS.has(symbol) || !HELPER_SYMBOLS.has(calls),
	};
}

/** What a function's position table has for its calls, by where they return to. */
export function positionsOf(object: Uint8Array): ReadonlyMap<number, ReturnPosition> {
	const { sections } = object[0] === 0x7f ? readElf(object) : readMachO(object);
	const bytesOf = (...names: ReadonlyArray<string>) => {
		const { offset, size } = sections.find(({ name }) => names.includes(name))!;
		return object.subarray(offset, offset + size);
	};
	const row = bytesOf(DEFINITION_SECTION, ELF_DEFINITION_SECTION);
	const fields = new DataView(row.buffer, row.byteOffset);
	const table = bytesOf(".text", "__text").subarray(
		fields.getInt32(DefinitionField.positions, true),
	);
	const count = fields.getInt32(DefinitionField.positionCount, true);
	const returns = verifyPositions(table, count, (message) => {
		throw new Error(message);
	});
	return new Map(
		returns
			.filter(({ hidden }) => !hidden)
			.map((position) => [position.offset, position]),
	);
}

/** The registers that code of either backend keeps the VM in and copies roots through. */
const ARM64 = { vm: 20, scratch: 16 };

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
	const positions = positionsOf(object);
	return {
		places: [...words.keys()],
		// CBZ and CBNZ differ in the opcode, B.cond in the condition.
		conditionByte: (at) =>
			text.offset + 4 * at + (testsRegister(words[at]!) === undefined ? 0 : 3),
		next: (at) => at + 1,
		step(at) {
			const word = words[at]!;
			if (word === RET) return { returns: true, ends: true };
			// Leaving restores the previous frame from memory, entering takes an address.
			if (word === setHead)
				return { roots: isAddImm(words[at - 1]!) ? "publish" : "withdraw" };
			if (word === readCompletion) return { tests: "exception" };
			if (word === tstByte(0)) return { tests: "flag" };
			const symbol = symbols.get(at);
			if (isBl(word) || isRegisterCall(word))
				return {
					names: positions.get(at + 1)?.entry,
					lands: positions.get(at + 1)?.handler,
					...(isRegisterCall(word)
						? called(SHARED_CODE.dispatch)
						: symbol === undefined
							? { enters: at + (((word & 0x3ffffff) << 6) >> 6) }
							: called(symbol)),
				};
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

/** Whether x64 code compares the VM's completion kind with zero here, in memory or once it is loaded. */
export function testsCompletion(
	instructions: Disassembly["instructions"],
	index: number,
): boolean {
	const { mnemonic, operands } = instructions[index]!;
	const kind = "byte ptr [r13]";
	if (mnemonic === "cmp" && operands[0] === kind) return Number(operands[1]) === 0;
	const loaded = instructions[index - 1]?.operands;
	return (
		mnemonic === "test" &&
		loaded?.[1] === kind &&
		operands.every((operand) => operand === loaded[0])
	);
}

function x64Code(object: Uint8Array): Code {
	const { instructions, relocations } = disassemble(object);
	const symbols = new Map(
		relocations.get(".text")!.map(({ offset, symbol }) => [offset, `_${symbol}`]),
	);
	const places = new Map(instructions.map(({ offset }, index) => [offset, index]));
	const text = readElf(object).sections.find(({ name }) => name === ".text")!.offset;
	const head = `qword ptr [r13 + 0x${VM_ROOT_FRAME_HEAD_OFFSET.toString(16)}]`;
	const positions = positionsOf(object);
	const after = (at: number) => instructions[places.get(at)! + 1]?.offset ?? -1;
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
			if (operands[0] === head)
				return {
					roots: instructions[index - 1]!.mnemonic === "lea" ? "publish" : "withdraw",
				};
			if (testsCompletion(instructions, index)) return { tests: "exception" };
			if (mnemonic === "test" && operands[0] === "al") return { tests: "flag" };
			if (mnemonic === "call") {
				const symbol = symbols.get(after(at) - 4);
				return {
					names: positions.get(after(at))?.entry,
					lands: positions.get(after(at))?.handler,
					...(symbol === undefined && target !== undefined
						? { enters: target }
						: called(symbol ?? SHARED_CODE.dispatch)),
				};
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
	 * Nothing looked yet, the instruction before compared, or there is one: the path is the edge
	 * of a test that found it or where a callee went with it, or the call always throws. It is
	 * passed on once the function will return to its caller's handler.
	 */
	readonly known: "unknown" | "compared" | "thrown" | "passed on";
}

/** What the instructions so far left for those that follow. */
interface State {
	/** Whether the collector sees a root frame of this function. */
	readonly published: boolean;
	readonly pending: Pending | undefined;
	/** Where the shared body that this is part of goes back to, unless it met an exception. */
	readonly returnsTo: number | undefined;
	/** What a trace shows during a call of that shared body. */
	readonly position: number | undefined;
}

/** Whether a handler of the function may catch what the call throws. */
const isCaught = ({ call }: Pending) =>
	exitOf(call).answer === "test" || exitOf(call).answer === "leave";

/** The states that differ in what the code has to do next. */
function kindOf({ pending }: State): string {
	if (pending === undefined) return "none";
	if (pending.known === "passed on") return pending.known;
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
 * throw, so nothing later can hide what an exit left behind. The two edges of a test, or of a
 * call that goes into a function, are different paths: only one with an exception may reach a
 * handler, and it may reach nothing else but the end of the function, which passes it on to its
 * caller's handler and returns. A shared body continues
 * in the state of each site that calls it, and the site in that of the body.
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
	});
	for (let path = open.pop(); path !== undefined; path = open.pop()) {
		const [at, state] = path;
		let { published, pending } = state;
		const { returnsTo } = state;
		const answer = pending && exitOf(pending.call).answer;
		const step = stepAt(at);
		if (pending?.known === "compared" && step.on === undefined)
			refuse(at, `does not branch on the exception of ${pending.call}`);
		if (step.roots !== undefined) {
			if (published === (step.roots === "publish")) refuse(at, `${step.roots}s twice`);
			published = !published;
		}
		if (step.enters !== undefined) {
			if (pending !== undefined) refuse(at, `calls on after ${pending.call}`);
			if (returnsTo !== undefined) refuse(at, "calls a shared body from another");
			reach(step.enters, {
				...state,
				published,
				returnsTo: code.next(at),
				position: step.names,
			});
			continue;
		}
		if (step.calls === HELPERS.leaveThrown) {
			if (pending?.known !== "thrown")
				refuse(at, "passes on an exception that isn't there");
			if (published) refuse(at, "leaves with a root frame");
			pending = { ...pending!, known: "passed on" };
		} else if (step.calls !== undefined) {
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
			const position = returnsTo === undefined ? step.names : state.position;
			// A function that has no frame yet, or only ends, needn't be in a trace.
			const mayHide =
				launcher || exit.answer === "return" || symbol === HELPERS.stackOverflow;
			if (position === undefined ? exit.traces && !mayHide : launcher || !exit.traces)
				refuse(at, `calls ${symbol} with position ${position}`);
			const after = code.next(at);
			const { lands } = step;
			// Only the launcher's caller finds what its callees throw.
			if ((lands !== undefined) !== (step.entersFunction === true && !launcher))
				refuse(at, `calls ${symbol} with${lands === undefined ? "out" : ""} a handler`);
			calls.set(`${at} ${returnsTo}`, {
				symbol,
				position,
				handledAt: () =>
					exit.answer === "none" || exit.answer === "return"
						? []
						: handlersFrom(
								lands ?? after,
								lands !== undefined || exit.answer === "leave",
							).flatMap(firstPositions),
			});
			if (lands !== undefined)
				reach(lands, {
					published,
					pending: { call: symbol, known: "thrown" },
					returnsTo: undefined,
					position: undefined,
				});
			pending =
				exit.answer === "none" || lands !== undefined
					? undefined
					: { call: symbol, known: exit.answer === "leave" ? "thrown" : "unknown" };
		}
		if (step.tests === "exception") {
			if (
				pending?.known !== "unknown" ||
				(answer !== "test" && answer !== "terminated" && answer !== "return")
			)
				refuse(at, `tests for an exception of ${pending?.call}`);
			pending = { ...pending!, known: "compared" };
		}
		// Helpers return flags of other kinds too.
		if (step.tests === "flag" && answer === "flag" && pending!.known === "unknown")
			pending = { ...pending!, known: "compared" };
		if (step.returns) {
			if (published && returnsTo === undefined) refuse(at, "returns with a root frame");
			if (pending !== undefined && pending.known !== "passed on")
				refuse(at, `returns without passing on an exception of ${pending.call}`);
			if (returnsTo !== undefined) {
				if (pending !== undefined)
					refuse(at, `goes back to a site with an exception of ${pending.call}`);
				reach(returnsTo, {
					...state,
					published,
					returnsTo: undefined,
					position: undefined,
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
			// With an exception a shared body leaves for the end of the function.
			const isShared = left?.known !== "thrown" && left?.known !== "passed on";
			reach(to, {
				published,
				pending: left,
				returnsTo: isShared ? returnsTo : undefined,
				position: isShared ? state.position : undefined,
			});
		};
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
		/** The entries that a trace shows during the first calls in the code of `handler`. */
		firstPositions: (handler: number): ReadonlyArray<number> => {
			const [, handles] = edgesOf(next(handler));
			return follow(handles, ({ names }) => names !== undefined).flatMap((at) => {
				const { names } = stepAt(at);
				return names === undefined ? [] : [names];
			});
		},
	};
}
