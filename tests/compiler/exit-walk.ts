import {
	COMPLETION_THROW,
	VM_COMPLETION_KIND_OFFSET,
	VM_ROOT_FRAME_HEAD_OFFSET,
} from "../../src/compiler/abi.ts";
import {
	cmpWImm,
	decodeLocalBranch,
	isAddImm,
	isBl,
	ldrb,
	RET,
	str,
	tstByte,
} from "../../src/compiler/arm64.ts";
import { exitOf, publishesRoots } from "../../src/compiler/exits.ts";
import { readMachO, relocationsOf } from "../../src/compiler/macho.ts";
import { disassemble } from "./x64-disassembler.ts";

/** One instruction, as far as it takes part in an exit. */
interface Step {
	/** Makes the function's own root frame the newest one, or the one that was before. */
	readonly roots?: "publish" | "withdraw";
	/** The helper or function it calls. */
	readonly calls?: string;
	/** Compares whether an exception is pending, or the flag that a call returned. */
	readonly tests?: "exception" | "flag";
	readonly returns?: boolean;
	/** The instruction it can go to besides the next one. */
	readonly target?: number;
	/** Code of the function that it calls. */
	readonly enters?: number;
	/** Whether the next instruction can't follow it. */
	readonly ends?: boolean;
}

/** Follows every path through a function's machine code. */
interface Code {
	/** Where each `Step` is found, by the address that branches name. */
	step(at: number): Step;
	next(at: number): number;
}

/** The registers that code of either backend keeps the VM in and copies roots through. */
const ARM64 = { vm: 19, scratch: 16 };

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
	return {
		next: (at) => at + 1,
		step(at) {
			const word = words[at]!;
			if (word === RET) return { returns: true, ends: true };
			// Leaving restores the previous frame from memory, entering takes an address.
			if (word === setHead)
				return { roots: isAddImm(words[at - 1]!) ? "publish" : "withdraw" };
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
			return { target: target / 4, ends: word >>> 26 === 0b000101 };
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
	const after = (at: number) => instructions[places.get(at)! + 1]?.offset ?? -1;
	return {
		next: after,
		step(at) {
			const index = places.get(at)!;
			const { mnemonic, operands, target } = instructions[index]!;
			if (mnemonic === "ret") return { returns: true, ends: true };
			if (operands[0] === head)
				return {
					roots: instructions[index - 1]!.mnemonic === "lea" ? "publish" : "withdraw",
				};
			if (mnemonic === "cmp" && operands[0] === "byte ptr [rbx]")
				return { tests: "exception" };
			if (mnemonic === "test" && operands[0] === "al") return { tests: "flag" };
			if (mnemonic === "call") {
				const calls = symbols.get(after(at) - 4);
				return calls === undefined ? { enters: target! } : { calls };
			}
			return target === undefined ? {} : { target, ends: mnemonic === "jmp" };
		},
	};
}

/** What the instructions so far left for those that follow. */
interface State {
	/** Whether the collector sees a root frame of this function. */
	readonly published: boolean;
	/** The call whose exception nothing answered yet. */
	readonly unanswered: string | undefined;
}

const answerTo = ({ unanswered }: State) =>
	unanswered === undefined ? undefined : exitOf(unanswered).answer;

/**
 * Follows every path through the machine code of a function and checks each exit on it by
 * itself: what the call's description asks for is done before the next call, a return or a
 * throw, so nothing later can hide what an exit left behind. Returns the calls it met.
 */
export function walkExits(
	arch: "arm64" | "x86-64",
	object: Uint8Array,
	preciseRoots: boolean,
): ReadonlyArray<string> {
	const code = arch === "arm64" ? arm64Code(object) : x64Code(object);
	const calls = new Map<number, string>();
	const states = new Map<number, State>();
	const open: Array<number> = [];
	const refuse = (at: number, reason: string): never => {
		throw new Error(`the instruction at ${at.toString(16)} ${reason}`);
	};
	const reach = (at: number, state: State) => {
		const known = states.get(at);
		if (known === undefined) {
			states.set(at, state);
			open.push(at);
		} else if (known.published !== state.published || answerTo(known) !== answerTo(state))
			refuse(at, "is reached with different roots or exceptions");
	};
	const clean: State = { published: false, unanswered: undefined };
	reach(0, clean);
	for (let at = open.pop(); at !== undefined; at = open.pop()) {
		let { published, unanswered } = states.get(at)!;
		const answer = answerTo(states.get(at)!);
		const step = code.step(at);
		if (step.roots !== undefined) {
			if (published === (step.roots === "publish")) refuse(at, `${step.roots}s twice`);
			published = !published;
		}
		if (step.calls !== undefined || step.enters !== undefined) {
			// A finished generator still polls before it returns.
			const polls =
				step.calls !== undefined &&
				exitOf(step.calls).rooted &&
				exitOf(step.calls).answer === "return";
			if (unanswered !== undefined && !(polls && answer === "return"))
				refuse(at, `calls on after ${unanswered}`);
			if (step.enters !== undefined) reach(step.enters, clean);
		}
		if (step.calls !== undefined) {
			const exit = exitOf(step.calls);
			calls.set(at, step.calls);
			if (published !== (preciseRoots && publishesRoots(exit)))
				refuse(at, `calls ${step.calls} with${published ? "" : "out"} a root frame`);
			if (exit.answer !== "none") unanswered = step.calls;
		}
		if (step.tests === "exception") {
			if (answer !== "test" && answer !== "terminated")
				refuse(at, `tests for an exception of ${unanswered}`);
			unanswered = undefined;
		}
		// Helpers return flags of other kinds too.
		if (step.tests === "flag" && answer === "flag") unanswered = undefined;
		if (step.target !== undefined && step.ends && answer === "leave")
			unanswered = undefined;
		if (step.returns) {
			if (published) refuse(at, "returns with a root frame");
			if (unanswered !== undefined && answer !== "return" && answer !== "leave")
				refuse(at, `returns after ${unanswered}`);
		}
		const state = { published, unanswered };
		if (step.target !== undefined) reach(step.target, state);
		if (!step.ends) reach(code.next(at), state);
	}
	return [...calls.values()];
}
