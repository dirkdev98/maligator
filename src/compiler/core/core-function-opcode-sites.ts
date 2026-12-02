import type { CoreInstructionId, CoreOpcodeId } from "./core-ir.ts";

export class CoreFunctionOpcodeSites {
	readonly #first = new Array<number | undefined>();
	readonly #next: Uint32Array;
	readonly #opcodes: Array<CoreOpcodeId> = [];

	constructor(instructionOpcodes: ReadonlyArray<number>) {
		this.#next = new Uint32Array(instructionOpcodes.length);
		for (
			let instruction = instructionOpcodes.length - 1;
			instruction >= 0;
			instruction--
		) {
			const opcode = instructionOpcodes[instruction]!;
			if (opcode < 0) continue;
			const next = this.#first[opcode];
			if (next === undefined) this.#opcodes.push(opcode as CoreOpcodeId);
			else this.#next[instruction] = next + 1;
			this.#first[opcode] = instruction;
		}
	}

	get opcodes(): ReadonlyArray<CoreOpcodeId> {
		return this.#opcodes;
	}

	hasAny(opcodes: ArrayLike<number>): boolean {
		for (let index = 0; index < opcodes.length; index++)
			if (this.#first[opcodes[index]!] !== undefined) return true;
		return false;
	}

	/** Sites of `opcodes` in instruction ID order, which passes choose candidates in. */
	instructions(opcodes: ReadonlyArray<CoreOpcodeId>): Array<CoreInstructionId> {
		const result: Array<CoreInstructionId> = [];
		const heads: Array<number> = [];
		for (const opcode of opcodes) {
			const first = this.#first[opcode];
			if (first !== undefined) heads.push(first);
		}
		// Each chain ascends, so repeatedly taking the lowest head merges them in order.
		while (heads.length > 0) {
			let lowest = 0;
			for (let index = 1; index < heads.length; index++)
				if (heads[index]! < heads[lowest]!) lowest = index;
			const site = heads[lowest]!;
			result.push(site as CoreInstructionId);
			const next = this.#next[site]! - 1;
			if (next >= 0) heads[lowest] = next;
			else {
				heads[lowest] = heads[heads.length - 1]!;
				heads.pop();
			}
		}
		return result;
	}
}
