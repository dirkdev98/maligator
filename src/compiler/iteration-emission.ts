import { NO_SOURCE, Op, ResumeMode } from "./ir.ts";
import {
	beginCleanup,
	Completion,
	createCatchProtection,
	dispatchFinally,
	emitThrow,
	enterProtection,
	landProtection,
	leaveProtection,
	suspend,
} from "./protected-regions.ts";
import type {
	EmitReturn,
	FinallyProtection,
	ProtectionStack,
} from "./protected-regions.ts";
import { emitRuntime } from "./ssa.ts";
import type { SsaBuilder } from "./ssa.ts";

export type ForOfMode = "sync" | "async" | "entries";

export interface ForOfLoop {
	readonly value: number;
	readonly breakTarget: number;
	readonly continueTarget: number;
	/** Both destinations use this depth, before the frontend opens any body regions. */
	readonly depth: number;
	readonly cleanup: FinallyProtection;
	readonly iterator: number;
	readonly exit: number;
	readonly position: number;
	readonly async: boolean;
}

/**
 * The iterator's acquisition, step and result reads run before the loop protects
 * its binding and body. A failure during these protocol operations does not close
 * this iterator. The runtime can step an unobservable built-in array iterator
 * without calling `next`.
 */
export function beginForOf(
	builder: SsaBuilder,
	stack: ProtectionStack,
	iterable: number,
	mode: ForOfMode,
	position: number,
	iteratorAt: number,
	acquireAt = iteratorAt,
): ForOfLoop {
	const async = mode === "async";
	const iterator = emitRuntime(
		builder,
		mode === "entries" ? "entriesIterator" : async ? "getAsyncIterator" : "getIterator",
		acquireAt,
		[iterable],
	);
	const header = builder.enterLoop(position);
	const body = builder.newBlock();
	const closing = builder.newBlock();
	const exit = builder.newBlock();
	const result = async
		? emitRuntime(builder, "iteratorResult", iteratorAt, [
				suspend(
					builder,
					stack,
					iteratorInvoke(
						builder,
						iterator,
						builder.number(ResumeMode.next, iteratorAt),
						builder.emit(Op.Undefined, iteratorAt),
						false,
						iteratorAt,
					),
					iteratorAt,
				),
			])
		: emitRuntime(builder, "iteratorStep", iteratorAt, [iterator]);
	builder.branch(
		async
			? iteratorField(builder, result, "done", iteratorAt)
			: builder.emit(Op.IsEmpty, iteratorAt, result),
		exit,
		body,
		position,
	);
	builder.seal(body);
	builder.switchTo(body);
	const value = async ? iteratorField(builder, result, "value", iteratorAt) : result;
	const cleanup = beginCleanup(builder, stack, NO_SOURCE);
	return {
		value,
		breakTarget: closing,
		continueTarget: header,
		depth: stack.length,
		cleanup,
		iterator,
		exit,
		position,
		async,
	};
}

/** Closes the loop's protection after the binding and body have finished emitting. */
export function finishForOf(
	builder: SsaBuilder,
	stack: ProtectionStack,
	loop: ForOfLoop,
	emitReturn?: EmitReturn,
): void {
	const {
		continueTarget: header,
		breakTarget: closing,
		exit,
		position,
		cleanup,
		iterator,
		async,
	} = loop;
	builder.jump(header, position);
	leaveProtection(builder, stack);
	landProtection(builder, cleanup, position);
	builder.seal(header);
	closeOnExit(builder, stack, cleanup, iterator, position, undefined, async, emitReturn);
	builder.seal(closing);
	if (builder.entered(closing)) {
		builder.switchTo(closing);
		iteratorClose(builder, stack, iterator, position, async);
		builder.jump(exit, position);
	}
	builder.seal(exit);
	builder.switchTo(exit);
}

/** Quiet closing preserves a pending throw even if the close itself fails. */
export function iteratorClose(
	builder: SsaBuilder,
	stack: ProtectionStack | undefined,
	iterator: number,
	position: number,
	async: boolean,
	quietly = false,
): void {
	if (!async) {
		emitRuntime(builder, quietly ? "iteratorCloseQuietly" : "iteratorClose", position, [
			iterator,
		]);
		return;
	}

	const done = builder.newBlock();
	const close = builder.newBlock();
	const rescue = quietly ? createCatchProtection(builder, done) : undefined;
	if (rescue) {
		const attempt = builder.newBlock();
		builder.jump(attempt, position);
		builder.seal(attempt);
		builder.switchTo(attempt);
		enterProtection(builder, (stack ??= []), rescue);
	}
	const result = iteratorInvoke(
		builder,
		iterator,
		builder.number(ResumeMode.return, position),
		builder.emit(Op.Undefined, position),
		false,
		position,
	);
	builder.branch(builder.emit(Op.IsEmpty, position, result), done, close, position);
	builder.seal(close);
	builder.switchTo(close);
	emitRuntime(builder, "iteratorResult", position, [
		suspend(builder, stack, result, position),
	]);
	builder.jump(done, position);
	if (rescue) {
		leaveProtection(builder, stack!);
		landProtection(builder, rescue, position);
	}
	builder.seal(done);
	builder.switchTo(done);
}

/**
 * Close before resuming an abrupt completion unless the iterator already finished.
 * A pending throw wins over a close error. For a return or jump the close error wins.
 * No completion continues after this cleanup.
 */
export function closeOnExit(
	builder: SsaBuilder,
	stack: ProtectionStack,
	cleanup: FinallyProtection,
	iterator: number,
	position: number,
	done?: number,
	async = false,
	emitReturn?: EmitReturn,
): void {
	builder.seal(cleanup.entry);
	if (!builder.entered(cleanup.entry)) return;
	builder.switchTo(cleanup.entry);
	const completion = builder.read(cleanup.completion, position);
	const thrown = cleanup.codes.delete(Completion.throw);
	if (thrown) {
		const rest = cleanup.codes.size > 0 ? builder.newBlock() : undefined;
		if (rest !== undefined) {
			const quiet = builder.newBlock();
			const isThrow = builder.emit(
				Op.StrictEq,
				position,
				completion,
				builder.number(Completion.throw, position),
			);
			builder.branch(isThrow, quiet, rest, position);
			builder.seal(quiet);
			builder.switchTo(quiet);
		}
		closeUnlessDone(builder, stack, iterator, position, done, async, true);
		emitThrow(builder, stack, builder.read(cleanup.value, position), position);
		if (rest !== undefined) {
			builder.seal(rest);
			builder.switchTo(rest);
		}
	}
	if (cleanup.codes.size > 0) {
		closeUnlessDone(builder, stack, iterator, position, done, async, false);
		dispatchFinally(builder, stack, cleanup, undefined, position, emitReturn);
	}
}

function closeUnlessDone(
	builder: SsaBuilder,
	stack: ProtectionStack,
	iterator: number,
	position: number,
	done: number | undefined,
	async: boolean,
	quietly: boolean,
): void {
	if (done === undefined) {
		iteratorClose(builder, stack, iterator, position, async, quietly);
		return;
	}
	const open = builder.newBlock();
	const after = builder.newBlock();
	builder.branch(builder.read(done, position), after, open, position);
	builder.seal(open);
	builder.switchTo(open);
	iteratorClose(builder, stack, iterator, position, async, quietly);
	builder.jump(after, position);
	builder.seal(after);
	builder.switchTo(after);
}

export function iteratorInvoke(
	builder: SsaBuilder,
	iterator: number,
	mode: number,
	value: number,
	passValue: boolean,
	position: number,
): number {
	return emitRuntime(builder, "iteratorInvoke", position, [
		iterator,
		mode,
		value,
		builder.emit(Op.Boolean, position, Number(passValue)),
	]);
}

export function iteratorField(
	builder: SsaBuilder,
	result: number,
	field: "done" | "value",
	position: number,
): number {
	return builder.emit(Op.GetNamed, position, result, builder.propertyName(field));
}
