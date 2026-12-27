import { NO_SOURCE, Op } from "./ir.ts";
import { emitRuntime } from "./ssa.ts";
import type { SsaBuilder } from "./ssa.ts";

type InvocationValue = "newTarget" | "callee";

export function emitInvocationValue(
	builder: SsaBuilder,
	field: InvocationValue,
	position: number,
): number {
	return builder.emit(Op.Invocation, position, field === "newTarget" ? 0 : 1);
}

/** A late-discovered capture still has to save its initial value before any suspension. */
export function captureInvocation(
	builder: SsaBuilder,
	field: "receiver" | InvocationValue,
): number {
	const variable = builder.newVariable();
	const value =
		field === "receiver"
			? builder.atEntry(Op.This, NO_SOURCE)
			: builder.atEntry(Op.Invocation, NO_SOURCE, field === "newTarget" ? 0 : 1);
	builder.writeAtEntry(variable, value);
	return variable;
}

export function emitReceiver(
	builder: SsaBuilder,
	form: "direct" | "sloppy" | "global" | "absent",
	position: number,
): number {
	const value =
		form === "global" || form === "absent"
			? builder.emit(Op.Undefined, position)
			: builder.emit(Op.This, position);
	return form === "global" || form === "sloppy"
		? emitRuntime(builder, "sloppyThis", position, [value])
		: value;
}

/** A derived receiver can still contain the empty sentinel in its captured context slot. */
export function readReceiverContext(
	builder: SsaBuilder,
	context: number,
	slot: number,
	position: number,
): number {
	return emitRuntime(builder, "rawContext", position, [
		context,
		builder.number(slot, position),
	]);
}

export function requireReceiver(
	builder: SsaBuilder,
	raw: number,
	position: number,
): number {
	return emitRuntime(builder, "requireThis", position, [raw]);
}

/** Fixed formal inputs belong to the entry block, even when base fields have already branched. */
export function emitParameterInput(
	builder: SsaBuilder,
	index: number,
	rest: boolean,
	position: number,
	tailVariable?: number,
): number {
	if (tailVariable !== undefined) return builder.read(tailVariable, position);
	if (rest) return builder.emit(Op.Rest, position, index);
	return builder.current === 0
		? builder.emit(Op.Param, position, index)
		: builder.atEntry(Op.Param, position, index);
}

/** Save a formal before entering the loop that rebinds it each round. */
export function emitTailParameter(
	builder: SsaBuilder,
	index: number,
	position: number,
): number {
	const variable = builder.newVariable();
	builder.write(variable, builder.emit(Op.Param, position, index));
	return variable;
}

export function emitTailLoopJump(
	builder: SsaBuilder,
	header: number,
	formals: ReadonlyArray<number>,
	values: ReadonlyArray<number>,
	position: number,
): void {
	for (const [index, variable] of formals.entries())
		builder.write(variable, values[index] ?? builder.emit(Op.Undefined, position));
	builder.jump(header, position);
}

/** Map entries are read after the prefix, so the carry list doubles as the emitted operand list. */
export function beginArguments(
	builder: SsaBuilder,
	sloppy: boolean,
	position: number,
	wrapperFormals?: ReadonlyArray<number>,
): Array<number> {
	// A CommonJS wrapper must expose the same prepared require in its arguments object.
	const args =
		wrapperFormals === undefined
			? builder.emit(Op.Rest, position, 0)
			: builder.emit(
					Op.Array,
					position,
					0,
					builder.operandList(wrapperFormals),
					wrapperFormals.length,
				);
	return [
		args,
		builder.emit(Op.Boolean, position, Number(sloppy)),
		sloppy
			? emitInvocationValue(builder, "callee", position)
			: builder.emit(Op.Undefined, position),
	];
}

/** Earlier occurrences of a duplicate formal leave holes in the argument map. */
export function appendArgumentMapping(
	builder: SsaBuilder,
	inputs: Array<number>,
	context: number | undefined,
	position: number,
): void {
	inputs.push(context ?? builder.emit(Op.Undefined, position));
}

export function finishArguments(
	builder: SsaBuilder,
	inputs: ReadonlyArray<number>,
	position: number,
): number {
	return emitRuntime(builder, "argumentsObject", position, inputs);
}
