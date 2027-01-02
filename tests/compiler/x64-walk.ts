import { KEPT_HELPERS, KEPT_REGISTERS, SHARED_CODE } from "../../src/compiler/abi.ts";
import { elfSymbol, writeElfObject } from "../../src/compiler/elf.ts";
import { SHARED_BODIES } from "../../src/compiler/shared-code.ts";
import { X64Machine, roles } from "../../src/compiler/x64/machine.ts";
import { disassemble } from "./x64-disassembler.ts";
import type { Disassembly } from "./x64-disassembler.ts";

export const CALLEE_SAVED = ["rbx", "rbp", "r12", "r13", "r14", "r15"];
const CONDITION_CODES = [
	"o",
	"no",
	"b",
	"ae",
	"e",
	"ne",
	"be",
	"a",
	"s",
	"ns",
	"p",
	"np",
	"l",
	"ge",
	"le",
	"g",
];
/** Reads every operand and writes only flags. */
const COMPARES = new Set(["cmp", "test", "ucomisd", "bt"]);
/** Writes the first operand without reading it. */
const REPLACES = new Set([
	"mov",
	"movabs",
	"movzx",
	"tzcnt",
	"bsr",
	"movsx",
	"movsxd",
	"lea",
	"movsd",
	"movss",
	"movapd",
	"movq",
	"sqrtsd",
	"cvtsi2sd",
	"cvttsd2si",
	"cvtss2sd",
	"cvtsd2ss",
	...CONDITION_CODES.map((code) => `set${code}`),
]);
/** Reads the first operand and writes it. */
const UPDATES = new Set([
	"add",
	"sub",
	"and",
	"or",
	"xor",
	"imul",
	"neg",
	"not",
	"shl",
	"shr",
	"shrd",
	"rol",
	"ror",
	"sar",
	"bswap",
	"btr",
	"addsd",
	"subsd",
	"mulsd",
	"divsd",
	"minsd",
	"maxsd",
	"andpd",
	"orpd",
	"xorpd",
	"xorps",
	"pcmpeqd",
	"psllq",
	"psrlq",
	...CONDITION_CODES.map((code) => `cmov${code}`),
]);
/** The result does not depend on the register when both operands name it. */
const CLEARS = new Set(["xor", "sub", "xorpd", "xorps", "pcmpeqd"]);
/** What an instruction with at most one operand reads and writes besides it. */
const IMPLICIT: Record<string, { reads: Array<string>; writes: Array<string> }> = {
	nop: { reads: [], writes: [] },
	cdq: { reads: ["rax"], writes: ["rdx"] },
	cqo: { reads: ["rax"], writes: ["rdx"] },
	idiv: { reads: ["rax", "rdx"], writes: ["rax", "rdx"] },
	imul: { reads: ["rax"], writes: ["rax", "rdx"] },
};

/** Every register name, at every width, to the whole register it is part of. */
const REGISTER = new Map<string, string>();
["a", "c", "d", "b"].forEach((letter) => {
	for (const name of [`r${letter}x`, `e${letter}x`, `${letter}x`, `${letter}l`])
		REGISTER.set(name, `r${letter}x`);
});
["sp", "bp", "si", "di"].forEach((pair) => {
	for (const name of [`r${pair}`, `e${pair}`, pair, `${pair}l`])
		REGISTER.set(name, `r${pair}`);
});
for (let number = 8; number < 16; number++)
	for (const suffix of ["", "d", "w", "b"])
		REGISTER.set(`r${number}${suffix}`, `r${number}`);
for (let number = 0; number < 16; number++) REGISTER.set(`xmm${number}`, `xmm${number}`);

const REGISTERS = new Set(REGISTER.values());
const RETURNED = new Set(["rax", "xmm0"]);
const LOST_IN_CALLS = [...REGISTERS].filter(
	(register) =>
		register !== "rsp" && !CALLEE_SAVED.includes(register) && !RETURNED.has(register),
);

const PRESERVED_DOUBLES = new Set(KEPT_REGISTERS.x64.double.map((reg) => `xmm${reg}`));
const KEPT_GENERAL_ENTRIES = new Set(
	KEPT_HELPERS.map((name) => `${name.slice(1)}_kept_general`),
);
const KEPT_ALL_ENTRIES = new Set(KEPT_HELPERS.map((name) => `${name.slice(1)}_kept`));
const LOST_EXCEPT_GENERAL = LOST_IN_CALLS.filter((reg) => reg !== "rsi" && reg !== "rdi");
const LOST_EXCEPT_KEPT = LOST_EXCEPT_GENERAL.filter((reg) => !PRESERVED_DOUBLES.has(reg));

const clobbers = (symbol: string | undefined) => {
	if (symbol === undefined) return LOST_IN_CALLS;
	if (KEPT_ALL_ENTRIES.has(symbol)) return LOST_EXCEPT_KEPT;
	if (KEPT_GENERAL_ENTRIES.has(symbol)) return LOST_EXCEPT_GENERAL;
	return LOST_IN_CALLS;
};

/** The registers a memory operand's address is made of. */
const addressRegisters = (operand: string) =>
	(/\[(.*)\]/.exec(operand)?.[1] ?? "")
		.split(/[ *]/)
		.flatMap((part) => REGISTER.get(part) ?? []);

/** A value this code produced. */
const OWN = "own";
/** What a call left behind, or on some path the caller's own value. */
const LOST = "lost";
/** What the caller's own values are read as. The VM comes in r13, for this function to read too. */
const isCallers = (value: string) =>
	value === LOST || (value.startsWith("entry ") && value !== "entry r13");

/** Whether a call can have stored a frame word that this code did not store itself. */
const isFilled = ({ areas }: AbstractState, word: number) =>
	[...areas].some(([area, end]) => area <= word && word < end);

interface AbstractState {
	/** The body this code is in, of those the function calls itself, and the RSP it starts with. */
	body: { start: number; rsp: number } | undefined;
	/** RSP as an offset from its value at entry, where it points at the return address. */
	rsp: number;
	/** `entry <register>`, `kept <register>`, `frame <offset>`, `OWN` or `LOST`. */
	registers: Map<string, string>;
	/**
	 * The frame addresses this code took on each path here, for a call to store from, and
	 * where the unstored words behind each ended then.
	 */
	areas: Map<number, number>;
	/** The value of every frame word that was stored on each path here, by RSP offset. */
	stack: Map<number, string>;
}

const clone = (state: AbstractState): AbstractState => ({
	body: state.body,
	rsp: state.rsp,
	registers: new Map(state.registers),
	areas: new Map(state.areas),
	stack: new Map(state.stack),
});

const meet = (left: string, right: string) => {
	if (left === right) return left;
	return isCallers(left) || isCallers(right) ? LOST : OWN;
};

/** The offset of the memory an operand names at a constant distance from RSP or the frame pointer. */
const frameOffset = (state: AbstractState, operand: string) => {
	const match = /\[(rsp|rbp)(?: ([+-]) 0x([0-9a-f]+))?\]$/.exec(operand);
	if (!match) return undefined;
	const base =
		match[1] === "rsp"
			? state.rsp
			: Number(/^frame (-?\d+)$/.exec(state.registers.get("rbp")!)?.[1]);
	if (Number.isNaN(base)) return undefined;
	return base + (match[2] === "-" ? -1 : 1) * Number.parseInt(match[3] ?? "0", 16);
};

/** Past its return address, code no longer belongs to the body. */
const leaveBody = (state: AbstractState) => {
	if (state.body === undefined || state.rsp <= state.body.rsp) return;
	state.body = undefined;
	for (const [register, value] of state.registers)
		if (value === `kept ${register}`) state.registers.set(register, OWN);
};

/** Registers written on the paths that can return to a shared body's caller. */
const sharedWrites = (
	instructions: Disassembly["instructions"],
	start: number,
	symbols: ReadonlyMap<number, string>,
): { written: ReadonlySet<string>; calls: boolean } | undefined => {
	const end = instructions.findIndex(
		({ mnemonic }, index) => index >= start && mnemonic === "ret",
	);
	if (end < 0) return undefined;
	const body = instructions.slice(start, end);
	const isWithin = (target: number) =>
		target >= instructions[start]!.offset && target <= instructions[end]!.offset;
	const written = new Set<string>();
	let calls = false;
	for (let index = 0; index < body.length; index++) {
		const { mnemonic, operands, target, offset } = body[index]!;
		if (mnemonic === "call") {
			const symbol = symbols.get(offset);
			if (symbol === undefined) return undefined;
			calls = true;
			clobbers(symbol).forEach((reg) => written.add(reg));
			RETURNED.forEach((reg) => written.add(reg));
			continue;
		}
		const continued = mnemonic === "jmp" ? writesOfPack(symbols.get(offset)) : undefined;
		if (continued !== undefined) {
			continued.forEach((reg) => written.add(reg));
			continue;
		}
		if (target !== undefined && !isWithin(target)) {
			// A shared miss can discard its return address and leave the function.
			// Other edges out may reach code we have not visited.
			if (mnemonic !== "jmp") return undefined;
			const previous = body[index - 1];
			if (previous?.mnemonic !== "add" || previous.operands.join(",") !== "rsp,0x8")
				return undefined;
		}
		const register = REGISTER.get(operands[0] ?? "");
		const reads = COMPARES.has(mnemonic) || mnemonic === "push";
		if (register !== undefined && !reads) written.add(register);
		if (operands.length <= 1)
			IMPLICIT[mnemonic]?.writes.forEach((name) => written.add(name));
	}
	// It puts the frame pointer back that it moved for its call.
	if (body.some(({ mnemonic }) => mnemonic === "leave")) written.delete("rbp");
	return { written, calls };
};

const disassemblyOf = (emit: (typeof SHARED_BODIES)[keyof typeof SHARED_BODIES]) => {
	const asm = new X64Machine();
	asm.beginShared();
	const end = asm.label();
	emit(asm, { roles, float16: false, realms: true }, () => asm.jump(end));
	asm.bind(end);
	asm.returnFromShared();
	const { code, relocations } = asm.finish();
	const { bytes } = writeElfObject({
		text: { bytes: code, relocations },
		symbols: [{ name: "body", section: "text", offset: 0, size: code.length }],
	});
	return disassemble(bytes);
};

/** The symbols that the calls and jumps of code go to, by where those start. */
const symbolTargets = ({ relocations }: Disassembly): ReadonlyMap<number, string> =>
	new Map(relocations.get(".text")?.map(({ offset, symbol }) => [offset - 1, symbol]));

const bodies = new Map(
	(Object.keys(SHARED_BODIES) as Array<keyof typeof SHARED_BODIES>).map((name) => [
		elfSymbol(SHARED_CODE[name]),
		SHARED_BODIES[name],
	]),
);

/** The comparisons in the pack's bodies that decide nothing, as two roles are one register here. */
export const emptyComparisons = () =>
	[...bodies].flatMap(([symbol, emit]) =>
		disassemblyOf(emit)
			.instructions.filter(
				({ mnemonic, operands: [a, b] }) => mnemonic === "cmp" && a === b,
			)
			.map(({ offset }) => `${symbol} at ${offset.toString(16)}`),
	);

const packWrites = new Map<string, ReadonlySet<string>>();
/** The registers that the pack's body behind `symbol` writes, if it is one. */
const writesOfPack = (symbol: string | undefined) => {
	const emit = symbol === undefined ? undefined : bodies.get(symbol);
	if (emit === undefined) return undefined;
	const known = packWrites.get(symbol!);
	if (known !== undefined) return known;
	const read = disassemblyOf(emit);
	const { written } = sharedWrites(read.instructions, 0, symbolTargets(read))!;
	packWrites.set(symbol!, written);
	return written;
};

const wordOf = (offset: number) => offset - (((offset % 8) + 8) % 8);

/**
 * What every path through a function does to the stack and the registers, from
 * objdump's instructions alone. A call made with RSP 16-byte aligned sees an offset of
 * 8 modulo 16. `undefinedReads` are the reads of a register that a symbol call may have
 * changed, of a callee-saved register that still belongs to the caller, and of a frame
 * word that some path left alone and no call can have stored. An instruction this model
 * does not classify fails the analysis. `handlers` tells where a callee goes with an
 * exception, by where it returns to without one.
 */
export function walkPaths(read: Disassembly, handlers: ReadonlyMap<number, number>) {
	const instructions = read.instructions;
	const symbolCalls = symbolTargets(read);
	const indexOf = new Map(
		instructions.map((instruction, index) => [instruction.offset, index]),
	);
	const targets = new Set([
		...instructions.map(({ target }) => target),
		...handlers.values(),
	]);
	/** The states at branch targets and behind branches; other code has one way in. */
	const states = new Map<number, AbstractState>();
	const calls = new Map<number, number>();
	const returns = new Map<number, AbstractState>();
	const undefinedReads = new Map<string, string>();
	const bodyReturns = new Map<number, AbstractState>();
	const pending: Array<number> = [];
	const flow = (offset: number, state: AbstractState) => {
		const known = states.get(offset);
		if (!known) {
			states.set(offset, clone(state));
			pending.push(offset);
			return;
		}
		if (known.body?.start !== state.body?.start)
			throw new Error(`a shared body runs into ${offset.toString(16)}`);
		if (known.rsp !== state.rsp)
			throw new Error(
				`stack depth ${known.rsp} and ${state.rsp} meet at ${offset.toString(16)}`,
			);
		let changed = false;
		for (const [register, value] of known.registers) {
			const met = meet(value, state.registers.get(register)!);
			if (met === value) continue;
			known.registers.set(register, met);
			changed = true;
		}
		// One path can store the words that a call on the other one fills.
		for (const [slot, value] of state.stack) {
			if (known.stack.has(slot) || !isFilled(known, slot) || isFilled(state, slot))
				continue;
			known.stack.set(slot, meet(value, OWN));
			changed = true;
		}
		for (const [slot, value] of known.stack) {
			const other = state.stack.get(slot) ?? (isFilled(state, slot) ? OWN : undefined);
			const met = other === undefined ? undefined : meet(value, other);
			if (met === value) continue;
			if (met === undefined) known.stack.delete(slot);
			else known.stack.set(slot, met);
			changed = true;
		}
		for (const [area, end] of known.areas) {
			const other = state.areas.get(area);
			if (other !== undefined && other <= end) continue;
			if (other === undefined) known.areas.delete(area);
			else known.areas.set(area, other);
			changed = true;
		}
		if (changed) pending.push(offset);
	};
	flow(0, {
		body: undefined,
		rsp: 0,
		registers: new Map(
			[...REGISTERS].map((register) => [
				register,
				CALLEE_SAVED.includes(register) ? `entry ${register}` : OWN,
			]),
		),
		areas: new Map(),
		stack: new Map(),
	});
	let straight: { offset: number; state: AbstractState } | undefined;
	while (straight !== undefined || pending.length > 0) {
		const offset = straight?.offset ?? pending.pop()!;
		const index = indexOf.get(offset);
		if (index === undefined)
			throw new Error(`branch into an instruction at ${offset.toString(16)}`);
		const instruction = instructions[index]!;
		const state = straight?.state ?? clone(states.get(offset)!);
		straight = undefined;
		const next = instructions[index + 1]?.offset;
		const { mnemonic, operands } = instruction;
		const [first, second] = operands;
		const text = `${offset.toString(16)}: ${mnemonic} ${operands.join(", ")}`;
		const undefinedRead = (what: string) =>
			undefinedReads.set(`${offset} ${what}`, `${text} reads ${what}`);
		const readRegister = (register: string) => {
			if (register !== "rsp" && isCallers(state.registers.get(register)!))
				undefinedRead(`${register}, which is ${state.registers.get(register)}`);
		};
		const readOperand = (operand: string | undefined) => {
			if (operand === undefined) return;
			const register = REGISTER.get(operand);
			if (register !== undefined) readRegister(register);
			addressRegisters(operand).forEach(readRegister);
			const at = frameOffset(state, operand);
			// From the return address up the caller stored it.
			if (at === undefined || at >= 0) return;
			const word = wordOf(at);
			const stored = state.stack.get(word);
			if (stored === LOST) undefinedRead("a frame word that is lost");
			else if (stored === undefined && !isFilled(state, word))
				undefinedRead("a frame word that some path does not store");
		};
		const valueOf = (operand: string | undefined) => {
			const register = REGISTER.get(operand ?? "");
			if (register !== undefined) return state.registers.get(register)!;
			const at = frameOffset(state, operand ?? "");
			return at === undefined ? OWN : (state.stack.get(wordOf(at)) ?? OWN);
		};
		const writeOperand = (operand: string, value: string) => {
			const register = REGISTER.get(operand);
			if (register === "rsp")
				throw new Error(`unmodeled RSP write at ${offset.toString(16)}`);
			if (register !== undefined) {
				state.registers.set(register, value);
				return;
			}
			addressRegisters(operand).forEach(readRegister);
			const at = frameOffset(state, operand);
			if (at === undefined) return;
			state.stack.set(wordOf(at), value);
		};
		const successors: Array<number> = [];
		if (mnemonic === "ret") {
			(state.body === undefined ? returns : bodyReturns).set(offset, state);
			continue;
		}
		const conditional =
			mnemonic.startsWith("j") && CONDITION_CODES.includes(mnemonic.slice(1));
		if (mnemonic === "jmp" || conditional) {
			if (instruction.target === undefined)
				throw new Error(`missing branch target at ${text}`);
			successors.push(instruction.target);
			if (conditional) successors.push(next!);
		} else {
			successors.push(next!);
			const isLocal = instruction.target !== undefined && !symbolCalls.has(offset);
			if (mnemonic === "call" && isLocal) {
				const body = {
					...clone(state),
					body: { start: instruction.target, rsp: state.rsp - 8 },
					rsp: state.rsp - 8,
				};
				for (const register of CALLEE_SAVED)
					if (state.registers.get(register) === OWN)
						body.registers.set(register, `kept ${register}`);
				flow(instruction.target, body);
				const writes = sharedWrites(
					instructions,
					indexOf.get(instruction.target)!,
					symbolCalls,
				);
				if (writes === undefined || writes.calls) {
					// The body calculates its role results freshly. An external call
					// overwrites its modelled clobbers before the body returns.
					for (const register of writes?.written ?? LOST_IN_CALLS)
						state.registers.set(register, LOST);
					for (const register of RETURNED) state.registers.set(register, OWN);
				} else {
					for (const register of writes.written) state.registers.set(register, OWN);
				}
			} else if (mnemonic === "call") {
				if (instruction.target === undefined) readOperand(first);
				calls.set(offset, state.rsp);
				const symbol = symbolCalls.get(offset);
				const written = writesOfPack(symbol);
				if (written === undefined)
					clobbers(symbol).forEach((register) => state.registers.set(register, LOST));
				const handler = handlers.get(next!);
				if (handler !== undefined) {
					// Where the result would be is nothing there.
					const thrown = clone(state);
					for (const register of RETURNED) thrown.registers.set(register, LOST);
					flow(handler, thrown);
				}
				for (const register of written ?? RETURNED) state.registers.set(register, OWN);
			} else if (mnemonic === "push") {
				state.rsp -= 8;
				state.stack.set(state.rsp, valueOf(first));
			} else if (mnemonic === "pop") {
				const value = state.stack.get(state.rsp) ?? LOST;
				state.stack.delete(state.rsp);
				state.rsp += 8;
				writeOperand(first!, value);
			} else if (mnemonic === "leave") {
				const frame = /^frame (-?\d+)$/.exec(state.registers.get("rbp")!);
				if (!frame)
					throw new Error(`leave without a frame pointer at ${offset.toString(16)}`);
				state.rsp = Number(frame[1]);
				state.registers.set("rbp", state.stack.get(state.rsp) ?? LOST);
				state.rsp += 8;
			} else if (mnemonic === "mov" && first === "rbp" && second === "rsp")
				state.registers.set("rbp", `frame ${state.rsp}`);
			else if ((mnemonic === "sub" || mnemonic === "add") && first === "rsp") {
				const match = /^(-?)0x([0-9a-f]+)$/.exec(second ?? "");
				if (!match) throw new Error(`RSP adjusted by ${second}`);
				const amount = (match[1] ? -1 : 1) * Number.parseInt(match[2]!, 16);
				state.rsp += mnemonic === "sub" ? -amount : amount;
				leaveBody(state);
			} else if (
				mnemonic === "mov" &&
				!REGISTER.has(second!) &&
				frameOffset(state, first!) === state.rsp &&
				instructions[index - 1]?.mnemonic === "sub" &&
				instructions[index - 1]!.operands[0] === "rsp"
			) {
				// The prologue touches each page of a large frame; the word has no value yet.
			} else if (COMPARES.has(mnemonic)) operands.forEach(readOperand);
			else if (mnemonic in IMPLICIT && operands.length <= 1) {
				operands.forEach(readOperand);
				IMPLICIT[mnemonic]!.reads.forEach(readRegister);
				IMPLICIT[mnemonic]!.writes.forEach((register) => writeOperand(register, OWN));
			} else if (
				mnemonic === "mov" &&
				isCallers(state.registers.get(REGISTER.get(second ?? "") ?? "") ?? OWN) &&
				frameOffset(state, first!) !== undefined
			)
				writeOperand(first!, valueOf(second));
			else if (mnemonic === "lea") {
				addressRegisters(second!).forEach(readRegister);
				const area = frameOffset(state, second!);
				if (area !== undefined) {
					// Results can come back in the words that passed the arguments.
					let start = area;
					while (state.stack.has(start)) start += 8;
					let end = 0;
					for (const word of state.stack.keys())
						if (word > start && word < end) end = word;
					state.areas.set(area, end);
				}
				writeOperand(first!, OWN);
			} else if (
				REPLACES.has(mnemonic) ||
				(mnemonic === "imul" && operands.length === 3)
			) {
				operands.slice(1).forEach(readOperand);
				writeOperand(first!, mnemonic === "mov" ? valueOf(second) : OWN);
			} else if (UPDATES.has(mnemonic)) {
				if (!(CLEARS.has(mnemonic) && first === second)) operands.forEach(readOperand);
				writeOperand(first!, OWN);
			} else
				throw new Error(`unclassified instruction ${mnemonic} at ${offset.toString(16)}`);
		}
		if (successors.length === 1 && successors[0] === next && !targets.has(next))
			straight = { offset: next!, state };
		else for (const successor of successors) flow(successor, state);
	}
	for (const [offset, state] of bodyReturns) {
		const start = states.get(state.body!.start)!;
		for (const register of CALLEE_SAVED)
			if (state.registers.get(register) !== start.registers.get(register))
				throw new Error(
					`a shared body changes ${register} before ${offset.toString(16)}`,
				);
	}
	return {
		calls: [...calls].map(([offset, rsp]) => ({ offset, rsp })),
		returns: [...returns].map(([offset, state]) => ({ offset, state })),
		bodies: [...bodyReturns.values()].map(({ body }) => body!.start),
		undefinedReads: [...undefinedReads.values()],
	};
}
