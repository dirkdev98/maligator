import { DelegateResult } from "./abi.ts";
import { NO_SOURCE, Op, ResumeMode, Suspension } from "./ir.ts";
import { iteratorClose, iteratorField, iteratorInvoke } from "./iteration-emission.ts";
import {
	createCatchProtection,
	emitThrow,
	enterProtection,
	landProtection,
	leaveProtection,
	routeReturn,
	selectLanding,
	suspend,
} from "./protected-regions.ts";
import type { CatchProtection, ProtectionStack } from "./protected-regions.ts";
import { emitRuntime } from "./ssa.ts";
import type { SsaBuilder } from "./ssa.ts";

export interface AsyncEntry {
	readonly promise: number;
	readonly rescue: CatchProtection;
}

/** Parameters' inputs and the arguments object are available before their initialization needs a rescue. */
export function beginAsync(
	builder: SsaBuilder,
	stack: ProtectionStack,
	position: number,
): AsyncEntry {
	const start = builder.newBlock();
	builder.jump(start, position);
	builder.seal(start);
	builder.switchTo(start);
	const promise = emitRuntime(builder, "asyncStart", position, []);
	const rescue = createCatchProtection(builder);
	enterProtection(builder, stack, rescue, position);
	return { promise, rescue };
}

/** Resolve after all intervening finally blocks have run. A throwing thenable rejects the promise itself. */
export function emitAsyncReturn(
	builder: SsaBuilder,
	stack: ProtectionStack | undefined,
	{ promise }: AsyncEntry,
	value: number,
	position: number,
): void {
	builder.protect(undefined);
	emitRuntime(builder, "asyncResolve", position, [promise, value]);
	builder.emit(Op.Return, position, promise);
	selectLanding(builder, stack);
}

/** Body fallthrough resolves with undefined. Its rescue converts escaping exceptions to rejection. */
export function finishAsync(
	builder: SsaBuilder,
	stack: ProtectionStack,
	entry: AsyncEntry,
): void {
	const { promise, rescue } = entry;
	if (!builder.terminated)
		emitAsyncReturn(
			builder,
			stack,
			entry,
			builder.emit(Op.Undefined, NO_SOURCE),
			NO_SOURCE,
		);
	leaveProtection(builder, stack);
	landProtection(builder, rescue, NO_SOURCE);
	builder.seal(rescue.entry);
	if (!builder.entered(rescue.entry)) return;
	builder.switchTo(rescue.entry);
	emitRuntime(builder, "asyncReject", NO_SOURCE, [
		promise,
		builder.read(rescue.thrown, NO_SOURCE),
	]);
	builder.emit(Op.Return, NO_SOURCE, promise);
}

/** Parameter initialization runs at invocation time, before the first resume. */
export function emitGeneratorStart(
	builder: SsaBuilder,
	stack: ProtectionStack | undefined,
	position: number,
): void {
	suspend(
		builder,
		stack,
		builder.emit(Op.Undefined, position),
		position,
		Suspension.start,
	);
}

/** Await an async generator's ordinary return operand under the current protection, before unwinding. */
export function emitGeneratorReturn(
	builder: SsaBuilder,
	stack: ProtectionStack | undefined,
	value: number,
	awaitValue: boolean,
	position: number,
): void {
	const result = awaitValue ? suspend(builder, stack, value, position) : value;
	if (!routeReturn(builder, stack, result, position))
		builder.emit(Op.Return, position, result);
}

/** Resume can return or throw at a yield site, with its surrounding handlers still active. */
export function emitYield(
	builder: SsaBuilder,
	stack: ProtectionStack | undefined,
	value: number,
	async: boolean,
	position: number,
): number {
	const sent = suspend(
		builder,
		stack,
		async ? suspend(builder, stack, value, position) : value,
		position,
		Suspension.yield,
	);
	const mode = builder.emit(Op.ResumeMode, position);
	const returned = builder.newBlock();
	const checkThrow = builder.newBlock();
	builder.branch(
		builder.emit(
			Op.StrictEq,
			position,
			mode,
			builder.number(ResumeMode.return, position),
		),
		returned,
		checkThrow,
		position,
	);
	builder.seal(returned);
	builder.switchTo(returned);
	emitGeneratorReturn(builder, stack, sent, async, position);
	builder.seal(checkThrow);
	builder.switchTo(checkThrow);
	const thrown = builder.newBlock();
	const next = builder.newBlock();
	builder.branch(
		builder.emit(Op.StrictEq, position, mode, builder.number(ResumeMode.throw, position)),
		thrown,
		next,
		position,
	);
	builder.seal(thrown);
	builder.switchTo(thrown);
	emitThrow(builder, stack, sent, position);
	builder.seal(next);
	builder.switchTo(next);
	return sent;
}

/** Forward each resume to the delegate until it completes, preserving synchronous result identity. */
export function emitYieldDelegate(
	builder: SsaBuilder,
	stack: ProtectionStack | undefined,
	iterable: number,
	async: boolean,
	position: number,
): number {
	if (!async) return emitSyncDelegation(builder, stack, iterable, position);
	const undefinedValue = builder.emit(Op.Undefined, position);
	const record = emitRuntime(builder, "getAsyncIterator", position, [iterable]);
	const sent = builder.newVariable();
	const mode = builder.newVariable();
	builder.write(sent, undefinedValue);
	builder.write(mode, builder.number(ResumeMode.next, position));

	const header = builder.enterLoop(position);
	const missing = builder.newBlock();
	const resultBlock = builder.newBlock();
	const receivedMode = builder.read(mode, position);
	const receivedValue = builder.read(sent, position);
	const isReturn = builder.emit(
		Op.StrictEq,
		position,
		receivedMode,
		builder.number(ResumeMode.return, position),
	);
	const invocation = iteratorInvoke(
		builder,
		record,
		receivedMode,
		receivedValue,
		true,
		position,
	);
	builder.branch(
		builder.emit(Op.IsEmpty, position, invocation),
		missing,
		resultBlock,
		position,
	);

	builder.seal(missing);
	builder.switchTo(missing);
	const returnValue = builder.newBlock();
	const missingThrow = builder.newBlock();
	builder.branch(isReturn, returnValue, missingThrow, position);
	builder.seal(returnValue);
	builder.switchTo(returnValue);
	emitGeneratorReturn(builder, stack, receivedValue, async, position);
	builder.seal(missingThrow);
	builder.switchTo(missingThrow);
	iteratorClose(builder, stack, record, position, async);
	emitRuntime(builder, "missingIteratorThrow", position, []);
	emitThrow(builder, stack, undefinedValue, position);

	builder.seal(resultBlock);
	builder.switchTo(resultBlock);
	const result = emitRuntime(builder, "iteratorResult", position, [
		suspend(builder, stack, invocation, position),
	]);
	const done = builder.newBlock();
	const yielding = builder.newBlock();
	builder.branch(
		iteratorField(builder, result, "done", position),
		done,
		yielding,
		position,
	);
	builder.seal(yielding);
	builder.switchTo(yielding);
	const resumed = suspend(
		builder,
		stack,
		iteratorField(builder, result, "value", position),
		position,
		Suspension.yield,
	);
	const resumedMode = builder.emit(Op.ResumeMode, position);
	const unwrap = builder.newBlock();
	const proceed = builder.newBlock();
	builder.branch(
		builder.emit(
			Op.StrictEq,
			position,
			resumedMode,
			builder.number(ResumeMode.return, position),
		),
		unwrap,
		proceed,
		position,
	);
	builder.seal(unwrap);
	builder.switchTo(unwrap);
	delegateAwaitReturn(builder, (stack ??= []), resumed, sent, mode, header, position);
	builder.seal(proceed);
	builder.switchTo(proceed);
	builder.write(sent, resumed);
	builder.write(mode, resumedMode);
	builder.jump(header, position);
	builder.seal(header);

	builder.seal(done);
	builder.switchTo(done);
	const value = iteratorField(builder, result, "value", position);
	const returned = builder.newBlock();
	const next = builder.newBlock();
	builder.branch(isReturn, returned, next, position);
	builder.seal(returned);
	builder.switchTo(returned);
	emitGeneratorReturn(builder, stack, value, false, position);
	builder.seal(next);
	builder.switchTo(next);
	return value;
}

function emitSyncDelegation(
	builder: SsaBuilder,
	stack: ProtectionStack | undefined,
	iterable: number,
	position: number,
): number {
	const first = emitRuntime(builder, "delegateStart", position, [iterable]);
	const record = builder.emit(Op.Element, position, first, 0);
	const status = builder.newVariable();
	const value = builder.newVariable();
	const mode = builder.newVariable();
	const sent = builder.newVariable();
	builder.write(status, first);
	builder.write(value, builder.emit(Op.Element, position, first, 1));
	builder.write(mode, builder.number(ResumeMode.next, position));
	builder.write(sent, builder.emit(Op.Undefined, position));

	const header = builder.enterLoop(position);
	const response = builder.read(status, position);
	const received = builder.read(value, position);
	const is = (code: number) =>
		builder.emit(Op.StrictEq, position, response, builder.number(code, position));
	const returning = builder.emit(
		Op.StrictEq,
		position,
		builder.read(mode, position),
		builder.number(ResumeMode.return, position),
	);
	const missing = builder.newBlock();
	const result = builder.newBlock();
	builder.branch(is(DelegateResult.missing), missing, result, position);
	builder.seal(missing);
	builder.switchTo(missing);
	const returnSent = builder.newBlock();
	const missingThrow = builder.newBlock();
	builder.branch(returning, returnSent, missingThrow, position);
	builder.seal(returnSent);
	builder.switchTo(returnSent);
	emitGeneratorReturn(builder, stack, builder.read(sent, position), false, position);
	builder.seal(missingThrow);
	builder.switchTo(missingThrow);
	iteratorClose(builder, stack, record, position, false);
	emitRuntime(builder, "missingIteratorThrow", position, []);
	emitThrow(builder, stack, builder.emit(Op.Undefined, position), position);

	builder.seal(result);
	builder.switchTo(result);
	const done = builder.newBlock();
	const yielding = builder.newBlock();
	builder.branch(is(DelegateResult.done), done, yielding, position);
	builder.seal(yielding);
	builder.switchTo(yielding);
	const forwarded = builder.newBlock();
	const ordinary = builder.newBlock();
	const again = builder.newBlock();
	const resumed = builder.newVariable();
	builder.branch(is(DelegateResult.forwarded), forwarded, ordinary, position);
	builder.seal(forwarded);
	builder.switchTo(forwarded);
	builder.write(
		resumed,
		suspend(builder, stack, received, position, Suspension.delegate),
	);
	builder.jump(again, position);
	builder.seal(ordinary);
	builder.switchTo(ordinary);
	builder.write(resumed, suspend(builder, stack, received, position, Suspension.yield));
	builder.jump(again, position);
	builder.seal(again);
	builder.switchTo(again);
	const nextMode = builder.emit(Op.ResumeMode, position);
	const nextValue = builder.read(resumed, position);
	builder.write(mode, nextMode);
	builder.write(sent, nextValue);
	const next = emitRuntime(builder, "iteratorDelegate", position, [
		record,
		nextMode,
		nextValue,
	]);
	builder.write(status, next);
	builder.write(value, builder.emit(Op.Element, position, next, 0));
	builder.jump(header, position);
	builder.seal(header);

	builder.seal(done);
	builder.switchTo(done);
	const returned = builder.newBlock();
	const continuing = builder.newBlock();
	builder.branch(returning, returned, continuing, position);
	builder.seal(returned);
	builder.switchTo(returned);
	emitGeneratorReturn(builder, stack, received, false, position);
	builder.seal(continuing);
	builder.switchTo(continuing);
	return received;
}

/** Rejection of the return's operand becomes a throw sent to the delegate. */
function delegateAwaitReturn(
	builder: SsaBuilder,
	stack: ProtectionStack,
	value: number,
	sent: number,
	mode: number,
	header: number,
	position: number,
): void {
	const rescue = createCatchProtection(builder);
	enterProtection(builder, stack, rescue);
	builder.write(sent, suspend(builder, stack, value, position));
	builder.write(mode, builder.number(ResumeMode.return, position));
	builder.jump(header, position);
	leaveProtection(builder, stack);
	landProtection(builder, rescue, position);
	builder.seal(rescue.entry);
	builder.switchTo(rescue.entry);
	builder.write(sent, builder.read(rescue.thrown, position));
	builder.write(mode, builder.number(ResumeMode.throw, position));
	builder.jump(header, position);
}
