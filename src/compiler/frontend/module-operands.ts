import { HirOp, OPERATIONS, popsOf } from "./hir.ts";
import type { BodyReader } from "./hir.ts";

export function moduleOpAt(reader: BodyReader, pc: number): number {
	reader.seek(pc);
	return reader.op;
}

/** Tracks the producers of stack values, retaining only an operation index per stack entry. */
export class ModuleOperands {
	readonly #stack: Array<number> = [];
	#bottom = 0;

	enter(reader: BodyReader): void {
		const effect = OPERATIONS[reader.op]!;
		this.#bottom = Math.max(0, this.#stack.length - popsOf(effect, reader.operand));
	}

	input(index: number): number {
		return this.#stack[this.#bottom + index] ?? -1;
	}

	leave(reader: BodyReader): void {
		const { op, pc } = reader;
		const stack = this.#stack;
		switch (op) {
			case HirOp.BindingName:
			case HirOp.ArrayMethodText:
			case HirOp.SpreadCallText:
			case HirOp.Chain:
			case HirOp.ChainLink:
			case HirOp.EndChain:
			case HirOp.EndMethodChain:
			case HirOp.EndDeleteChain:
				return;
			case HirOp.PeekNamed:
			case HirOp.PeekElement:
				stack.push(pc);
				return;
			case HirOp.ElementMethod:
				stack[stack.length - 1] = pc;
				return;
			case HirOp.And:
			case HirOp.Or:
			case HirOp.Coalesce:
				return;
			case HirOp.Otherwise:
				stack[stack.length - 2] = stack[stack.length - 1]!;
				stack.pop();
				return;
		}
		stack.length = this.#bottom;
		for (let output = 0; output < OPERATIONS[op]!.pushes; output++) stack.push(pc);
	}
}
