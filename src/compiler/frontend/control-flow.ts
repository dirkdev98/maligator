import { Op } from "../ir.ts";
import { beginForOf, finishForOf } from "../iteration-emission.ts";
import type { ForOfLoop } from "../iteration-emission.ts";
import {
	beginCatch,
	beginFinally,
	beginTry,
	emitJump,
	finishTry,
	routeReturn,
} from "../protected-regions.ts";
import type {
	EmitReturn,
	FinallyProtection,
	ProtectionStack,
} from "../protected-regions.ts";
import type { SsaBuilder } from "../ssa.ts";
import { emitGeneratorReturn } from "../suspension-emission.ts";
import {
	beginSwitch,
	beginSwitchCase,
	emitSwitchTest,
	finishSwitch,
	finishSwitchCase,
	finishSwitchTests,
} from "../switch-emission.ts";
import type { SwitchDispatch } from "../switch-emission.ts";
import { emitSuspension } from "./async-suspension.ts";
import type { GeneratorKind } from "./async-suspension.ts";
import { HirOp } from "./hir.ts";
import type { BodyReader } from "./hir.ts";
import type { Locals } from "./locals.ts";
import { beginKeyLoop, entriesInput, finishKeyLoop } from "./statements.ts";
import type { EntriesInput, KeyLoop } from "./statements.ts";
import type { TailCalls } from "./tail-calls.ts";

/** Stands for a block or variable that there is no need for. */
const NONE = -1;
/** What the stack has for a function, or for an object with a method, that no code has to read. */
export const UNREAD = -1;

interface Iteration {
	readonly head: number;
	readonly body: number;
	readonly position: number;
	readonly mode: "keys" | "sync" | "async" | "entries";
	readonly entries: EntriesInput | undefined;
	loop?: ForOfLoop | KeyLoop;
}

interface Selection {
	readonly first: number;
	readonly dispatch: SwitchDispatch;
	readonly fallback: number;
	index: number;
	tests: boolean;
}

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
	/** Per jump region: its break and continue block, each followed by its protection depth. */
	readonly #targets: Array<number> = [];
	protections: ProtectionStack | undefined;
	terminalReturn: EmitReturn | undefined;
	/** The variable for the value of a script, which a `try` keeps across its `finally`. */
	completion: number | undefined;
	/** Set for the body of a generator, which its returns depend on. */
	generator: GeneratorKind | undefined;
	/** Per try statement: its continuation, start position and variable for the caught value. */
	#tries: Array<number> | undefined;
	#finalizers: Array<FinallyProtection> | undefined;
	#iterations: Array<Iteration> | undefined;
	#switches: Array<Selection> | undefined;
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
	lower(height: number, methodReceiver = NONE): number {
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
			case HirOp.Await:
			case HirOp.Yield:
			case HirOp.YieldDelegate:
				stack[height - 1] = emitSuspension(
					builder,
					this.protections,
					this.generator,
					op,
					stack[height - 1]!,
					position,
				);
				break;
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
				if (!this.protections?.length && this.#tails?.has(reader.pc))
					regions.push(NONE, NONE, otherwise);
				else regions.push(builder.newVariable(), builder.newBlock(), otherwise);
				break;
			}
			case HirOp.Otherwise: {
				const otherwise = regions.pop()!;
				const join = regions.at(-1)!;
				const value = stack[--height]!;
				if (join === NONE) this.#return(value);
				else {
					if (value !== UNREAD) builder.write(regions.at(-2)!, value);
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
			case HirOp.EndMethodChain:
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
					op === HirOp.EndDeleteChain
						? builder.emit(Op.Boolean, this.#positionBefore(), 1)
						: builder.emit(Op.Undefined, position),
					position,
				);
				if (op === HirOp.EndMethodChain)
					stack[height - 2] = builder.read(methodReceiver, position);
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
				this.#pushTargets(this.#test(stack[--height]!, position), regions.pop()!);
				break;
			case HirOp.EndWhile: {
				targets.pop();
				const header = targets.pop()!;
				builder.jump(header, position);
				builder.seal(header);
				targets.pop();
				this.#enter(targets.pop()!);
				break;
			}
			case HirOp.Do:
				regions.push(builder.enterLoop(position));
				this.#pushTargets(builder.newBlock(), builder.newBlock());
				break;
			case HirOp.DoTest: {
				// The test isn't in the loop: a jump in it can only be to something around that.
				targets.pop();
				const test = targets.pop()!;
				targets.pop();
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
				this.#pushTargets(exit, builder.newBlock());
				// The body runs before the update that comes first here: `EndFor` goes back to that.
				reader.seek(pc + operand);
				break;
			}
			case HirOp.EndFor: {
				const update = targets.at(-2)!;
				targets.length -= 4;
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
				this.#pushTargets(builder.newBlock(), NONE);
				break;
			case HirOp.EndLabel: {
				const exit = targets.at(-4)!;
				targets.length -= 4;
				this.#leave(exit, position);
				break;
			}
			case HirOp.Break:
				this.#jump(targets.length - 4 * operand - 4, position);
				break;
			case HirOp.Continue:
				this.#jump(targets.length - 4 * operand - 2, position);
				break;
			case HirOp.Try: {
				const { pc } = reader;
				reader.seek(pc + operand);
				const hasCatch = reader.op === HirOp.Catch;
				if (hasCatch) reader.seek(reader.pc + reader.operand);
				const hasFinally = reader.op === HirOp.Finally;
				reader.seek(pc);
				const after = beginTry(
					builder,
					(this.protections ??= []),
					hasCatch,
					hasFinally,
					this.completion,
					position,
				);
				(this.#tries ??= []).push(after, position, NONE);
				break;
			}
			case HirOp.Catch: {
				const tries = this.#tries!;
				tries[tries.length - 1] = beginCatch(
					builder,
					this.protections!,
					tries.at(-3)!,
					this.completion,
					position,
				);
				break;
			}
			case HirOp.Caught:
				stack[height++] = builder.read(this.#tries!.at(-1)!, this.#tries!.at(-2)!);
				break;
			case HirOp.Finally:
				(this.#finalizers ??= []).push(
					beginFinally(
						builder,
						this.protections!,
						this.#tries!.at(-3)!,
						this.completion,
						position,
					),
				);
				break;
			case HirOp.EndTry: {
				const tries = this.#tries!;
				const after = tries.at(-3)!;
				tries.length -= 3;
				const finalizer = this.#finalizers?.at(-1);
				finishTry(
					builder,
					this.protections!,
					after,
					position,
					finalizer?.after === after ? this.#finalizers!.pop() : undefined,
					this.completion,
					this.terminalReturn,
				);
				break;
			}
			case HirOp.LoopObject:
				reader.seek(this.#iterations!.at(-1)!.body);
				break;
			case HirOp.LoopTdz:
				break;
			case HirOp.LoopValue:
				stack[height++] = this.#iterations!.at(-1)!.loop!.value;
				break;
			case HirOp.EndIteration: {
				const iteration = this.#iterations!.pop()!;
				const loop = iteration.loop!;
				targets.length -= 4;
				if ("cleanup" in loop)
					finishForOf(builder, this.protections!, loop, this.terminalReturn);
				else finishKeyLoop(builder, loop, iteration.position);
				break;
			}
			case HirOp.Switch:
				this.#openSwitch(stack[--height]!, position);
				break;
			case HirOp.Case:
				break;
			case HirOp.CaseBody:
			case HirOp.DefaultBody: {
				const selection = this.#switches!.at(-1)!;
				const { dispatch, index, tests } = selection;
				if (tests) {
					if (op === HirOp.CaseBody)
						emitSwitchTest(builder, dispatch, index, stack[--height]!, position);
					reader.seek(reader.pc + operand);
					selection.index++;
				} else beginSwitchCase(builder, dispatch, index);
				break;
			}
			case HirOp.EndCaseBody: {
				const selection = this.#switches!.at(-1)!;
				finishSwitchCase(builder, selection.dispatch, selection.index++);
				this.#seekCaseBody(reader.pc + 1);
				break;
			}
			case HirOp.EndSwitch: {
				const selection = this.#switches!.at(-1)!;
				if (selection.tests) {
					finishSwitchTests(builder, selection.dispatch, selection.fallback);
					selection.index = 0;
					selection.tests = false;
					this.#seekCaseBody(selection.first);
				} else {
					finishSwitch(builder, selection.dispatch);
					this.#switches!.pop();
					targets.length -= 4;
				}
				break;
			}
			default:
				throw new Error(`HIR operation ${op} has no lowering`);
		}
		return height;
	}

	/** Whether the current operation is in the head of a `for`-`in` or `for`-`of`. */
	get isInLoopHead(): boolean {
		const iteration = this.#iterations?.at(-1);
		return iteration !== undefined && this.#reader.pc < iteration.body;
	}

	openIteration(fixed: boolean, isGlobal: (operand: number) => boolean): void {
		const reader = this.#reader;
		const { pc: head, operand, op } = reader;
		const position = this.#position;
		const source = head + operand;
		reader.seek(source);
		const body = source + reader.operand;
		const entries =
			op === HirOp.ForOf && fixed
				? entriesInput(reader, source, body, isGlobal)
				: undefined;
		const mode =
			op === HirOp.ForIn
				? "keys"
				: op === HirOp.ForAwaitOf
					? "async"
					: entries
						? "entries"
						: "sync";
		(this.#iterations ??= []).push({ head, body, position, mode, entries });
		reader.seek(entries === undefined ? source : entries.receiver + 1);
	}

	get skipsEntriesCall(): boolean {
		return this.#iterations?.at(-1)?.entries?.call === this.#reader.pc;
	}

	get namesIteration(): boolean {
		const { mode } = this.#iterations!.at(-1)!;
		return mode !== "keys" && mode !== "entries";
	}

	enterIteration(value: number): void {
		const builder = this.#builder;
		const iteration = this.#iterations!.at(-1)!;
		const { entries, mode, position } = iteration;
		const at = this.#position;
		const loop =
			mode === "keys"
				? beginKeyLoop(builder, value, position)
				: beginForOf(
						builder,
						(this.protections ??= []),
						value,
						mode,
						position,
						at,
						entries === undefined ? at : this.#origin + entries.at,
					);
		iteration.loop = loop;
		this.#pushTargets(loop.breakTarget, loop.continueTarget);
		this.#reader.seek(iteration.head);
	}

	#openSwitch(discriminant: number, position: number): void {
		const reader = this.#reader;
		const { pc, operand } = reader;
		const first = pc + 1;
		const end = pc + operand;
		let count = 0;
		let fallback = -1;
		for (let clause = first; clause < end; count++) {
			reader.seek(clause);
			if (reader.op === HirOp.DefaultBody) fallback = count;
			else reader.seek(clause + reader.operand);
			clause = reader.pc + reader.operand + 1;
		}
		reader.seek(pc);
		const depth = this.protections?.length ?? 0;
		const dispatch = beginSwitch(this.#builder, discriminant, count, depth, position);
		(this.#switches ??= []).push({ first, dispatch, fallback, index: 0, tests: true });
		this.#pushTargets(dispatch.block, NONE, depth);
	}

	#seekCaseBody(pc: number): void {
		const reader = this.#reader;
		reader.seek(pc);
		reader.seek((reader.op === HirOp.Case ? pc + reader.operand : pc) - 1);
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
		const isTail =
			!this.protections?.length && this.#tails?.has(this.#reader.pc) === true;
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
			ControlFlow.returnValue(this, this.#builder, value, this.#origin + tails.get(pc)!);
	}

	/** `hasOperand` is whether the source has the value, and doesn't leave it out. */
	static returnValue(
		flow: ControlFlow | undefined,
		builder: SsaBuilder,
		value: number,
		position: number,
		hasOperand = true,
	): void {
		if (flow?.generator !== undefined) {
			const awaits = flow.generator === "async" && hasOperand;
			emitGeneratorReturn(builder, flow.protections, value, awaits, position);
			return;
		}

		if (routeReturn(builder, flow?.protections, value, position)) return;
		if (flow?.terminalReturn) flow.terminalReturn(value, position);
		else builder.emit(Op.Return, position, value);
	}

	/** Ends the last branch to `join`, where `result` is `value`, and returns that of them all. */
	#join(join: number, result: number, value: number, position: number): number {
		if (value === UNREAD) {
			this.#leave(join, position);
			return UNREAD;
		}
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

	#pushTargets(exit: number, next: number, depth = this.protections?.length ?? 0): void {
		this.#targets.push(exit, depth, next, depth);
	}

	#jump(at: number, position: number): void {
		const block = this.#targets[at]!;
		const depth = this.#targets[at + 1]!;
		if (this.protections && this.protections.length > depth)
			emitJump(this.#builder, this.protections, { block, depth }, position);
		else this.#builder.jump(block, position);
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
