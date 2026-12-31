import {
	InstructionDecoder,
	Opcode,
	RAX,
	RBP,
	RBX,
	RCX,
	RDX,
	R13,
	RSP,
} from "../../../src/compiler/x64/assembler.ts";

/**
 * Upper bounds on what four changes to the x64 backend could save, read from the machine
 * code it emits today. Static counts: `inLoops` counts the instructions that can run again
 * in the same call, which is where a count says something about speed.
 */
export interface X64Ceilings {
	instructions: number;
	codeBytes: number;
	/** Loads whose only use could take the memory operand itself. */
	memoryOperands: {
		loads: number;
		inLoops: number;
		fromFrame: number;
		fromVm: number;
		bytes: number;
	};
	/** Branches with a 32-bit displacement, and what an 8-bit one would save. */
	branches: { long: number; fitShort: number; bytes: number };
	/** Traffic between registers and the frame, which includes saved registers. */
	frame: {
		loads: number;
		stores: number;
		loadsInLoops: number;
		storesInLoops: number;
		/** Reloads of a slot that a register of the same block held since the last call. */
		repeatedLoads: number;
	};
	/** Uses of `r13`, which holds the VM. Without it every block below needs a reload. */
	vm: { uses: number; usesInLoops: number; blocks: number; blocksInLoops: number };
}

export const emptyCeilings = (): X64Ceilings => ({
	instructions: 0,
	codeBytes: 0,
	memoryOperands: {
		loads: 0,
		inLoops: 0,
		fromFrame: 0,
		fromVm: 0,
		bytes: 0,
	},
	branches: { long: 0, fitShort: 0, bytes: 0 },
	frame: { loads: 0, stores: 0, loadsInLoops: 0, storesInLoops: 0, repeatedLoads: 0 },
	vm: { uses: 0, usesInLoops: 0, blocks: 0, blocksInLoops: 0 },
});

/** Adds `part` to `total`, field by field. */
export function addCeilings(total: X64Ceilings, part: X64Ceilings): void {
	const add = (to: Record<string, unknown>, from: Record<string, unknown>) => {
		for (const [name, value] of Object.entries(from))
			if (typeof value === "number") to[name] = (to[name] as number) + value;
			else add(to[name] as Record<string, unknown>, value as Record<string, unknown>);
	};
	add(
		total as unknown as Record<string, unknown>,
		part as unknown as Record<string, unknown>,
	);
}

type Access = "none" | "load" | "store" | "both";

interface Instruction {
	readonly at: number;
	readonly length: number;
	readonly opcode: number;
	readonly wide: boolean;
	/** Registers as bits, with the double registers from bit 16. */
	readonly reads: number;
	readonly writes: number;
	/** Registers that the instruction could read from memory instead. */
	readonly foldable: number;
	readonly access: Access;
	readonly base: number;
	readonly index: number;
	readonly scale: number;
	readonly disp: number;
	readonly target: number;
}

const DOUBLE = 16;
const bit = (register: number) => (register < 0 ? 0 : 1 << register);
const double = (register: number) => (register < 0 ? 0 : 1 << (register + DOUBLE));
const ARGUMENTS = [7, 6, RDX, RCX, 8, 9, 10].reduce(
	(mask, reg) => mask | bit(reg),
	0xff << DOUBLE,
);
const KEPT_BY_CALLS = [RBX, RBP, RSP, 12, R13, 14, 15].reduce(
	(mask, reg) => mask | bit(reg),
	0,
);
const RETURNED = KEPT_BY_CALLS | bit(RAX) | (1 << DOUBLE);
const isCall = ({ opcode }: Instruction) =>
	opcode === Opcode.call || opcode === Opcode.callRegister;
const isJump = ({ opcode }: Instruction) => Opcode.isJmp(opcode) || Opcode.isJcc(opcode);
const endsBlock = (instruction: Instruction) =>
	isJump(instruction) || instruction.opcode === Opcode.ret;

/** The registers and the memory access of the instruction the decoder just read. */
function effects(decoder: InstructionDecoder) {
	const { opcode, reg, rm, base, index } = decoder;
	const memory = base >= 0;
	const address = memory ? bit(base === 16 ? -1 : base) | bit(index) : 0;
	const none = { reads: address, writes: 0, foldable: 0, access: "none" as Access };
	const load = (writes: number, reads = 0) => ({
		...none,
		reads: address | reads,
		writes,
		access: "load" as Access,
	});
	const store = (reads: number) => ({
		...none,
		reads: address | reads,
		access: "store" as Access,
	});
	const group = opcode === 0x80 || opcode === 0x81 || opcode === 0x83;
	if (group || (opcode < 0x40 && (opcode & 7) === 1)) {
		const operation = group ? reg & 7 : opcode >> 3;
		const compares = operation === 7;
		const source = group ? 0 : bit(reg);
		if (memory)
			return {
				...none,
				reads: address | source,
				access: (compares ? "load" : "both") as Access,
			};
		if (!group && operation === 6 && reg === rm) return { ...none, writes: bit(rm) };
		return {
			...none,
			reads: source | bit(rm),
			writes: compares ? 0 : bit(rm),
			foldable: compares ? source | bit(rm) : reg === rm ? 0 : source,
		};
	}
	if (Opcode.isJmp(opcode) || Opcode.isJcc(opcode)) return none;
	if (opcode >= 0x0f90 && opcode <= 0x0f9f)
		return { ...none, reads: bit(rm), writes: bit(rm) };
	if (opcode >= 0x0f40 && opcode <= 0x0f4f)
		return {
			...none,
			reads: address | bit(reg) | bit(rm),
			writes: bit(reg),
			foldable: reg === rm ? 0 : bit(rm),
		};
	switch (opcode) {
		case 0x3b:
			return load(0, bit(reg));
		case Opcode.call:
		case Opcode.ret:
		case Opcode.leave:
			return none;
		case Opcode.callRegister:
			return { ...none, reads: bit(rm), foldable: bit(rm) };
		case Opcode.push:
			return { ...none, reads: bit(reg) };
		case 0xb8:
			return { ...none, writes: bit(reg) };
		case 0x99:
			return { ...none, reads: bit(RAX), writes: bit(RDX) };
		case 0x84:
		case 0x85:
			if (memory) return load(0, bit(reg));
			return { ...none, reads: bit(reg) | bit(rm), foldable: bit(reg) | bit(rm) };
		case 0x88:
			return store(bit(reg));
		case Opcode.movStore:
			return memory ? store(bit(reg)) : { ...none, reads: bit(reg), writes: bit(rm) };
		case Opcode.movImm32:
			return memory ? store(0) : { ...none, writes: bit(rm) };
		case Opcode.movLoad:
		case 0x63:
		case 0x0fb6:
		case 0x0fb7:
		case 0x0fbe:
		case 0x0fbf:
			return memory
				? load(bit(reg))
				: {
						...none,
						reads: bit(rm),
						writes: bit(reg),
						foldable: opcode === 0x63 ? bit(rm) : 0,
					};
		case Opcode.lea:
			return { ...none, writes: bit(reg) };
		case 0xc1:
			return { ...none, reads: bit(rm), writes: bit(rm) };
		case 0xd3:
			return { ...none, reads: bit(rm) | bit(RCX), writes: bit(rm) };
		case 0xf7: {
			const operation = reg & 7;
			if (operation === 0) return { ...none, reads: bit(rm), foldable: bit(rm) };
			if (operation === 2 || operation === 3)
				return { ...none, reads: bit(rm), writes: bit(rm) };
			return {
				...none,
				reads: bit(rm) | bit(RAX) | (operation === 7 ? bit(RDX) : 0),
				writes: bit(RAX) | bit(RDX),
				foldable: rm === RAX || rm === RDX ? 0 : bit(rm),
			};
		}
		case 0x0fba:
			return { ...none, reads: bit(rm), foldable: bit(rm) };
		case 0x0faf:
			return {
				...none,
				reads: bit(reg) | bit(rm),
				writes: bit(reg),
				foldable: reg === rm ? 0 : bit(rm),
			};
		case 0x69:
		case 0x6b:
		case 0x0fbc:
			return { ...none, reads: bit(rm), writes: bit(reg), foldable: bit(rm) };
		case 0x0fc8:
			return { ...none, reads: bit(reg), writes: bit(reg) };
		case 0x0f10:
			return memory
				? load(double(reg))
				: { ...none, reads: double(reg) | double(rm), writes: double(reg) };
		case 0x0f11:
			return store(double(reg));
		case 0x0f2a:
		case 0x0f6e:
			return { ...none, reads: bit(rm), writes: double(reg), foldable: bit(rm) };
		case 0x0f2c:
			return { ...none, reads: double(rm), writes: bit(reg), foldable: double(rm) };
		case 0x0f7e:
			return { ...none, reads: double(reg), writes: bit(rm) };
		case 0x0f28:
			return { ...none, reads: double(rm), writes: double(reg) };
		case 0x0f51:
		case 0x0f5a:
			return memory
				? load(double(reg))
				: {
						...none,
						reads: double(rm),
						writes: double(reg),
						foldable: double(rm),
					};
		case 0x0f54:
		case 0x0f56:
		case 0x0f57:
		case 0x0f76:
			// These take 128 bits, so a slot of eight can't be their operand.
			return reg === rm && opcode !== 0x0f54 && opcode !== 0x0f56
				? { ...none, writes: double(reg) }
				: { ...none, reads: double(reg) | double(rm), writes: double(reg) };
		case 0x0f73:
			return { ...none, reads: double(rm), writes: double(rm) };
		case 0x0f2e:
			return {
				...none,
				reads: double(reg) | double(rm),
				foldable: reg === rm ? 0 : double(rm) | double(reg),
			};
		case 0x0f58:
		case 0x0f59:
		case 0x0f5c:
		case 0x0f5d:
		case 0x0f5e:
		case 0x0f5f:
			return {
				...none,
				reads: address | double(reg) | double(rm),
				writes: double(reg),
				foldable: reg === rm ? 0 : double(rm),
			};
		default:
			throw new Error(`no register effects for x64 opcode ${opcode.toString(16)}`);
	}
}

function decodeAll(code: Uint8Array): Array<Instruction> {
	const decoder = new InstructionDecoder(code);
	const list: Array<Instruction> = [];
	for (let at = 0; at < code.length;) {
		const end = decoder.read(at);
		const { opcode, w, base, index, scale, disp, target } = decoder;
		list.push({
			at,
			length: end - at,
			opcode,
			wide: w || opcode === Opcode.callRegister,
			...effects(decoder),
			base,
			index,
			scale,
			disp,
			target,
		});
		at = end;
	}
	return list;
}

/** Whether a use of `load`'s register reads as many bytes as the load does. */
function sameWidth(load: Instruction, use: Instruction): boolean {
	switch (load.opcode) {
		case 0x0f10:
			return true;
		case 0x0fb6:
			return use.opcode === 0x84;
		case Opcode.movLoad:
			// MOVSXD extends 32 bits to the width its W bit gives.
			return use.opcode === 0x63
				? !load.wide
				: use.opcode !== 0x84 && load.wide === use.wide;
		default:
			return false;
	}
}

/** A store may change what was loaded, unless only one of them is in the frame. */
const mayAlias = (load: Instruction, store: Instruction) =>
	(load.base === RSP) === (store.base === RSP);

/** Per instruction, the registers that something reads after it. */
function liveAfter(
	list: ReadonlyArray<Instruction>,
	indexAt: ReadonlyMap<number, number>,
): Int32Array {
	const before = new Int32Array(list.length + 1);
	const after = new Int32Array(list.length);
	for (let changed = true; changed;) {
		changed = false;
		for (let index = list.length - 1; index >= 0; index--) {
			const instruction = list[index]!;
			const { opcode, target, reads, writes } = instruction;
			let live = Opcode.isJmp(opcode) ? 0 : before[index + 1]!;
			if (opcode === Opcode.ret) live = RETURNED;
			else if (isJump(instruction)) live |= before[indexAt.get(target)!]!;
			after[index] = live;
			// A shared body in the same function may read any register.
			if (isCall(instruction))
				live = target >= 0 ? -1 : (live & KEPT_BY_CALLS) | ARGUMENTS | reads;
			else live = (live & ~writes) | reads;
			if (live !== before[index]) {
				before[index] = live;
				changed = true;
			}
		}
	}
	return after;
}

/**
 * Marks each instruction that can run again after itself. Code between a backward jump and
 * its target isn't enough: a path moved out of line jumps back too, without repeating
 * anything. Tarjan's algorithm, on a stack of its own because functions are long.
 */
function repeated(
	list: ReadonlyArray<Instruction>,
	indexAt: ReadonlyMap<number, number>,
): Uint8Array {
	const marks = new Uint8Array(list.length);
	const order = new Int32Array(list.length);
	const lowest = new Int32Array(list.length);
	const open = new Uint8Array(list.length);
	const component: Array<number> = [];
	const next = (index: number): Array<number> => {
		const instruction = list[index]!;
		const falls = !Opcode.isJmp(instruction.opcode) && instruction.opcode !== Opcode.ret;
		return [
			...(falls && index + 1 < list.length ? [index + 1] : []),
			...(isJump(instruction) ? [indexAt.get(instruction.target)!] : []),
		];
	};
	let visited = 0;
	for (let root = 0; root < list.length; root++) {
		if (order[root] !== 0) continue;
		const path: Array<{ index: number; pending: Array<number> }> = [];
		const enter = (index: number) => {
			order[index] = lowest[index] = ++visited;
			open[index] = 1;
			component.push(index);
			path.push({ index, pending: next(index) });
		};
		enter(root);
		while (path.length > 0) {
			const { index, pending } = path.at(-1)!;
			const target = pending.pop();
			if (target !== undefined) {
				if (order[target] === 0) enter(target);
				else if (open[target]) lowest[index] = Math.min(lowest[index]!, order[target]!);
				if (target === index) marks[index] = 1;
				continue;
			}
			path.pop();
			const parent = path.at(-1)?.index;
			if (parent !== undefined)
				lowest[parent] = Math.min(lowest[parent]!, lowest[index]!);
			if (lowest[index] !== order[index]) continue;
			const members = component.splice(component.lastIndexOf(index));
			for (const member of members) {
				open[member] = 0;
				if (members.length > 1) marks[member] = 1;
			}
		}
	}
	return marks;
}

/** The instruction that could read memory instead of the register loaded at `start`. */
function foldableUse(
	list: ReadonlyArray<Instruction>,
	start: number,
	leaders: ReadonlySet<number>,
	live: Int32Array,
): Instruction | undefined {
	const load = list[start]!;
	const loaded = load.writes;
	const address = bit(load.base) | bit(load.index);
	for (let at = start + 1; at < list.length; at++) {
		const next = list[at]!;
		if (leaders.has(next.at)) return;
		if (next.reads & loaded) {
			const single = next.writes & loaded || !(live[at]! & loaded);
			return single && next.foldable & loaded && sameWidth(load, next) ? next : undefined;
		}
		if (isCall(next) || endsBlock(next)) return;
		if (
			next.writes & (loaded | address) ||
			((next.access === "store" || next.access === "both") && mayAlias(load, next))
		)
			return;
	}
}

/**
 * The bytes that remain when every branch that can take an 8-bit displacement does. All
 * start short and grow when their target is out of reach, which ends at the smallest code.
 */
function relax(list: ReadonlyArray<Instruction>) {
	const mustStayLong = new Set<Instruction>();
	const emittedLong = list.filter(
		(instruction) => isJump(instruction) && instruction.length > 2,
	);
	const positions = new Map<number, number>();
	for (;;) {
		let at = 0;
		for (const instruction of list) {
			positions.set(instruction.at, at);
			at +=
				isJump(instruction) && !mustStayLong.has(instruction) ? 2 : instruction.length;
		}
		const end = list.at(-1)!;
		positions.set(end.at + end.length, at);
		// An already short branch stays in range as the intervening code shrinks.
		const grown = emittedLong.filter((jump) => {
			if (mustStayLong.has(jump)) return false;
			const target = positions.get(jump.target);
			if (target === undefined)
				throw new Error(`branch at ${jump.at} has no instruction at its target`);
			const distance = target - (positions.get(jump.at)! + 2);
			return distance < -128 || distance > 127;
		});
		if (grown.length === 0)
			return {
				long: emittedLong.length,
				fitShort: emittedLong.length - mustStayLong.size,
				size: at,
			};
		for (const jump of grown) mustStayLong.add(jump);
	}
}

export function measureX64(code: Uint8Array): X64Ceilings {
	const result = emptyCeilings();
	const list = decodeAll(code);
	if (list.length === 0) return result;
	result.instructions = list.length;
	result.codeBytes = code.length;

	const leaders = new Set<number>();
	const indexAt = new Map(list.map(({ at }, index) => [at, index]));
	for (const { at, length, target } of list)
		if (target >= 0 && target !== at + length) leaders.add(target);

	const loops = repeated(list, indexAt);
	const live = liveAfter(list, indexAt);
	const held = new Set<number>();
	let blockUsesVm = false;
	for (const [index, instruction] of list.entries()) {
		const { opcode, access, base, disp, reads } = instruction;
		const looped = loops[index]!;
		if (leaders.has(instruction.at) || index === 0 || endsBlock(list[index - 1]!)) {
			held.clear();
			blockUsesVm = false;
		}
		if (isCall(instruction)) held.clear();
		if (base === RSP && opcode !== Opcode.lea && access !== "none") {
			if (access !== "store") {
				result.frame.loads++;
				result.frame.loadsInLoops += looped;
				if (held.has(disp)) result.frame.repeatedLoads++;
			}
			if (access !== "load") {
				result.frame.stores++;
				result.frame.storesInLoops += looped;
			}
			held.add(disp);
		}
		if (reads & bit(R13)) {
			result.vm.uses++;
			result.vm.usesInLoops += looped;
			if (!blockUsesVm) {
				result.vm.blocks++;
				result.vm.blocksInLoops += looped;
			}
			blockUsesVm = true;
		}
		if (access === "load" && instruction.writes !== 0) {
			const use = foldableUse(list, index, leaders, live);
			if (use !== undefined) {
				const row = result.memoryOperands;
				row.loads++;
				row.inLoops += looped;
				if (base === RSP) row.fromFrame++;
				if (base === R13) row.fromVm++;
				// The memory form keeps the address bytes, so the register form is what goes.
				row.bytes += use.length;
			}
		}
	}
	const { long, fitShort, size } = relax(list);
	result.branches = { long, fitShort, bytes: code.length - size };
	return result;
}
