import { Op } from "../ir.ts";
import type { SsaBuilder } from "../ssa.ts";
import { HirOp } from "./hir.ts";
import type { BodyReader } from "./hir.ts";
import type { Locals } from "./locals.ts";
import type { TailCalls } from "./tail-calls.ts";

/** Stands for a block or variable that there is no need for. */
const NONE = -1;
/** What the stack has for a function, or for an object with a method, that no code has to read. */
export const UNREAD = -1;

/**
 * Lowers the operations that make blocks. It knows where the regions around the current
 * operation go on, on stacks of numbers, so code can nest without calls inside calls.
 *
 * What a condition does with the value of `&&`, `||` or `!` is only known further on. The
 * operands of the first two then branch on their own, and `!` swaps the blocks that they go to: a
 * value for the whole would be tested once more. So the first of such operators looks ahead for
 * all that are about the same value. It passes what is between them by the spans of the regions
 * and never looks at an operator twice.
 */
export class ControlFlow {
	readonly #builder: SsaBuilder;
	readonly #reader: BodyReader;
	readonly #locals: Locals;
	/** The offset in the module that the positions of the body count from. */
	readonly #origin: number;
	/** The value of each operand of the operations further on. */
	readonly #stack: Int32Array;
	readonly #tails: TailCalls | undefined;
	/** Per open region, innermost last: what its end needs, which the start of each pushes. */
	readonly #regions: Array<number> = [];
	/** Per open region that a jump can leave: the block after it, and the one of `continue`. */
	readonly #targets: Array<number> = [];
	/**
	 * Per operation further on that a look ahead passed, the next one last: the blocks for when
	 * its value holds and for when it doesn't, or `NONE` if something needs the value itself, the
	 * block of its right operand, the position to branch at and its index.
	 */
	readonly #tests: Array<number> = [];
	/** For `#lookAhead` only: what it passed, by index, and whether something negates that. */
	readonly #passed: Array<number> = [];
	/** Whether the last value is the opposite of what the current test is about. */
	#isNegated = false;
	/** Whether the operands of the last value have branched on their own, so that it has none. */
	#isDecided = false;

	constructor(
		builder: SsaBuilder,
		reader: BodyReader,
		locals: Locals,
		origin: number,
		stack: Int32Array,
		tails: TailCalls | undefined,
	) {
		this.#builder = builder;
		this.#reader = reader;
		this.#locals = locals;
		this.#origin = origin;
		this.#stack = stack;
		this.#tails = tails;
	}

	/**
	 * Lowers the current operation of the reader, which it can move, with `height` values on the
	 * stack. Returns how many there are after it.
	 */
	lower(height: number): number {
		const builder = this.#builder;
		const reader = this.#reader;
		const stack = this.#stack;
		const regions = this.#regions;
		const targets = this.#targets;
		const { op, operand } = reader;
		const position = this.#position;
		switch (op) {
			case HirOp.And:
			case HirOp.Or: {
				const left = stack[height - 1]!;
				this.#lookAhead();
				const tests = this.#tests;
				tests.pop();
				const at = tests.pop()!;
				const right = tests.pop()!;
				const otherwise = tests.pop()!;
				const then = tests.pop()!;
				if (then === NONE) {
					this.#startValue(op, left, position);
					break;
				}
				if (op === HirOp.And) this.#branch(left, right, otherwise, at);
				else this.#branch(left, then, right, at);
				this.#enter(right);
				regions.push(NONE, NONE, then, otherwise, at);
				break;
			}
			case HirOp.Coalesce:
				this.#startValue(op, stack[height - 1]!, position);
				break;
			case HirOp.EndLogical: {
				const at = regions.pop()!;
				const otherwise = regions.pop()!;
				const then = regions.pop()!;
				const join = regions.pop()!;
				const result = regions.pop()!;
				const right = stack[--height]!;
				if (join !== NONE) stack[height - 1] = this.#join(join, result, right, position);
				else if (then === NONE) this.#return(right);
				else {
					this.#branch(right, then, otherwise, at);
					this.#isDecided = true;
				}
				break;
			}
			case HirOp.Choose: {
				const otherwise = this.#test(stack[height - 1]!, position);
				if (this.#tails?.has(reader.pc)) regions.push(NONE, NONE, otherwise);
				else regions.push(builder.newVariable(), builder.newBlock(), otherwise);
				break;
			}
			case HirOp.Otherwise: {
				const otherwise = regions.pop()!;
				const join = regions.at(-1)!;
				const value = stack[--height]!;
				if (join === NONE) this.#return(value);
				else {
					builder.write(regions.at(-2)!, value);
					builder.jump(join, position);
				}
				this.#enter(otherwise);
				break;
			}
			case HirOp.EndChoose: {
				const join = regions.pop()!;
				const result = regions.pop()!;
				const value = stack[--height]!;
				if (join === NONE) this.#return(value);
				else stack[height - 1] = this.#join(join, result, value, position);
				break;
			}
			case HirOp.Chain: {
				const value = stack[height - 1]!;
				regions.push(builder.newBlock());
				// What is known without a read is never null or undefined.
				if (value !== UNREAD) this.#link(value, position);
				break;
			}
			case HirOp.ChainLink:
				this.#link(stack[height - 1]!, position);
				break;
			case HirOp.EndChain:
			case HirOp.EndDeleteChain: {
				const skipped = regions.pop()!;
				const result = builder.newVariable();
				const join = builder.newBlock();
				builder.write(result, stack[height - 1]!);
				builder.jump(join, position);
				this.#enter(skipped);
				stack[height - 1] = this.#join(
					join,
					result,
					op === HirOp.EndChain
						? builder.emit(Op.Undefined, position)
						: // There is nothing to delete, which counts as done where the `delete` is.
							builder.emit(Op.Boolean, this.#positionBefore(), 1),
					position,
				);
				break;
			}
			case HirOp.If:
				regions.push(this.#test(stack[--height]!, position));
				break;
			case HirOp.Else: {
				const otherwise = regions.pop()!;
				const join = builder.newBlock();
				builder.jump(join, position);
				this.#enter(otherwise);
				regions.push(join);
				break;
			}
			case HirOp.EndIf:
				this.#leave(regions.pop()!, position);
				break;
			case HirOp.While:
				regions.push(builder.enterLoop(position));
				break;
			case HirOp.WhileBody:
				targets.push(this.#test(stack[--height]!, position), regions.pop()!);
				break;
			case HirOp.EndWhile: {
				const header = targets.pop()!;
				builder.jump(header, position);
				builder.seal(header);
				this.#enter(targets.pop()!);
				break;
			}
			case HirOp.Do:
				regions.push(builder.enterLoop(position));
				targets.push(builder.newBlock(), builder.newBlock());
				break;
			case HirOp.DoTest: {
				// The test isn't in the loop: a jump in it can only be to something around that.
				const test = targets.pop()!;
				regions.push(targets.pop()!);
				this.#leave(test, position);
				break;
			}
			case HirOp.EndDo: {
				const exit = regions.pop()!;
				const body = regions.pop()!;
				this.#branch(stack[--height]!, body, exit, position);
				builder.seal(body);
				this.#enter(exit);
				break;
			}
			case HirOp.For:
				this.#locals.startRound(reader.position, position);
				regions.push(builder.enterLoop(position));
				break;
			case HirOp.ForTest:
			case HirOp.ForEver: {
				let exit: number;
				if (op === HirOp.ForTest) exit = this.#test(stack[--height]!, position);
				else {
					exit = builder.newBlock();
					this.#leave(builder.newBlock(), position);
				}
				const { pc } = reader;
				regions.push(exit, pc);
				targets.push(exit, builder.newBlock());
				// The body runs before the update that comes first here: `EndFor` goes back to that.
				reader.seek(pc + operand);
				break;
			}
			case HirOp.EndFor: {
				const update = targets.pop()!;
				targets.pop();
				this.#leave(update, position);
				this.#locals.startRound(reader.position, position);
				reader.seek(regions.at(-1)!);
				break;
			}
			case HirOp.ForBody: {
				regions.pop();
				const exit = regions.pop()!;
				const header = regions.pop()!;
				builder.jump(header, position);
				builder.seal(header);
				this.#enter(exit);
				reader.seek(reader.pc + operand);
				break;
			}
			case HirOp.Label:
				targets.push(builder.newBlock(), NONE);
				break;
			case HirOp.EndLabel:
				targets.pop();
				this.#leave(targets.pop()!, position);
				break;
			case HirOp.Break:
				builder.jump(targets.at(-2 * operand - 2)!, position);
				break;
			case HirOp.Continue:
				builder.jump(targets.at(-2 * operand - 1)!, position);
				break;
			default:
				throw new Error(`HIR operation ${op} has no lowering`);
		}
		return height;
	}

	/**
	 * Negates the last value `times` for the current operation of the reader, if that only tests
	 * it. Returns whether it does.
	 */
	negate(times: number): boolean {
		switch (this.#reader.op) {
			case HirOp.And:
			case HirOp.Or:
				this.#lookAhead();
				if (this.#tests.at(-5) === NONE) return false;
				break;
			case HirOp.EndLogical:
				if (this.#regions.at(-3) === NONE) return false;
				break;
			default:
				if (!this.#isTest()) return false;
		}
		// It means nothing if the operands have branched, to blocks that the look ahead has swapped.
		if (times % 2 === 1) this.#isNegated = !this.#isNegated;
		return true;
	}

	/** Whether the current operation does nothing with its operand but test it. */
	#isTest(): boolean {
		switch (this.#reader.op) {
			case HirOp.Choose:
			case HirOp.If:
			case HirOp.WhileBody:
			case HirOp.EndDo:
			case HirOp.ForTest:
				return true;
			default:
				return false;
		}
	}

	/** Has the current `And` or `Or` as the last one of `#tests`. */
	#lookAhead(): void {
		const builder = this.#builder;
		const reader = this.#reader;
		const tests = this.#tests;
		const passed = this.#passed;
		const { pc } = reader;
		if (tests.at(-1) === pc) return;
		/** Whether it is one of an assignment, which needs its value to store that. */
		let isAssignment: boolean;
		// Each next operator here has the value of the one before it for its left operand.
		do {
			const at = reader.pc;
			reader.seek(at + reader.operand);
			isAssignment = reader.operand === 1;
			let isNegated = 0;
			while (reader.next() && reader.op === HirOp.Not) isNegated ^= 1;
			passed.push(at, isNegated);
		} while (!isAssignment && (reader.op === HirOp.And || reader.op === HirOp.Or));
		let then = NONE;
		let otherwise = NONE;
		let position = this.#position;
		if (isAssignment) {
			// It has no use for blocks.
		} else if (reader.op === HirOp.EndLogical) {
			position = this.#regions.at(-1)!;
			otherwise = this.#regions.at(-2)!;
			then = this.#regions.at(-3)!;
		} else if (reader.op === HirOp.EndDo) {
			then = this.#regions.at(-2)!;
			otherwise = this.#regions.at(-1)!;
		} else if (this.#isTest()) {
			then = builder.newBlock();
			otherwise = builder.newBlock();
			tests.push(then, otherwise, NONE, position, reader.pc);
		}
		while (passed.length > 0) {
			if (passed.pop() === 1) [then, otherwise] = [otherwise, then];
			const at = passed.pop()!;
			const right = then === NONE ? NONE : builder.newBlock();
			tests.push(then, otherwise, right, position, at);
			reader.seek(at);
			if (reader.op === HirOp.And) then = right;
			else otherwise = right;
		}
		reader.seek(pc);
	}

	/**
	 * Branches at the current operation on `value`, unless its operands did so, and goes on where
	 * it holds. Returns the block for where it doesn't.
	 */
	#test(value: number, position: number): number {
		const builder = this.#builder;
		const tests = this.#tests;
		let then: number;
		let otherwise: number;
		if (tests.at(-1) === this.#reader.pc) {
			tests.length -= 3;
			otherwise = tests.pop()!;
			then = tests.pop()!;
		} else {
			then = builder.newBlock();
			otherwise = builder.newBlock();
		}
		this.#branch(value, then, otherwise, position);
		this.#enter(then);
		return otherwise;
	}

	#branch(value: number, then: number, otherwise: number, position: number): void {
		if (!this.#isDecided)
			if (this.#isNegated) this.#builder.branch(value, otherwise, then, position);
			else this.#builder.branch(value, then, otherwise, position);
		this.#isDecided = false;
		this.#isNegated = false;
	}

	/** Goes on with the right operand of `op`, or to its end with `left` as the value. */
	#startValue(op: number, left: number, position: number): void {
		const builder = this.#builder;
		const isTail = this.#tails?.has(this.#reader.pc) === true;
		const result = isTail ? NONE : builder.newVariable();
		const right = builder.newBlock();
		const join = builder.newBlock();
		if (!isTail) builder.write(result, left);
		if (op === HirOp.And) builder.branch(left, right, join, position);
		else if (op === HirOp.Or) builder.branch(left, join, right, position);
		else
			builder.branch(builder.emit(Op.IsNullish, position, left), right, join, position);
		if (isTail) {
			this.#enter(join);
			this.#return(left);
		}
		this.#enter(right);
		this.#regions.push(result, isTail ? NONE : join, NONE, NONE, position);
	}

	/**
	 * Returns `value` from inside of the expression that has it, unless the operation before the
	 * current one, which gave it, did so itself.
	 */
	#return(value: number): void {
		const { pc } = this.#reader;
		const tails = this.#tails!;
		if (!tails.has(pc - 1))
			this.#builder.emit(Op.Return, this.#origin + tails.get(pc)!, value);
	}

	/** Ends the last branch to `join`, where `result` is `value`, and returns that of them all. */
	#join(join: number, result: number, value: number, position: number): number {
		this.#builder.write(result, value);
		this.#leave(join, position);
		return this.#builder.read(result, position);
	}

	/** Skips the rest of the optional chain if `value` is null or undefined. */
	#link(value: number, position: number): void {
		const builder = this.#builder;
		const next = builder.newBlock();
		builder.branch(
			builder.emit(Op.IsNullish, position, value),
			this.#regions.at(-1)!,
			next,
			position,
		);
		this.#enter(next);
	}

	/** Goes on in `block`, which nothing further on leads to. */
	#enter(block: number): void {
		this.#builder.seal(block);
		this.#builder.switchTo(block);
	}

	/** Goes to `block` and on in it, as the last that leads to it. */
	#leave(block: number, position: number): void {
		this.#builder.jump(block, position);
		this.#enter(block);
	}

	/** Where the current operation is, as an offset in the module. */
	get #position(): number {
		return this.#origin + this.#reader.position;
	}

	#positionBefore(): number {
		const reader = this.#reader;
		const { pc } = reader;
		reader.seek(pc - 1);
		const position = this.#position;
		reader.seek(pc);
		return position;
	}
}
