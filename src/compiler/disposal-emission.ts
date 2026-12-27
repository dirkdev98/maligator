import { NO_SOURCE, Op } from "./ir.ts";
import {
	beginCleanup,
	completeNormally,
	Completion,
	createCatchProtection,
	dispatchFinally,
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

export type DisposalKind = "using" | "await using";

export interface DisposalScope {
	readonly kind: DisposalKind;
	readonly capability: number;
	readonly cleanup: FinallyProtection;
	readonly after: number;
	readonly position: number;
}

/** Capability creation is outside the protection that disposes registered resources. */
export function beginDisposal(
	builder: SsaBuilder,
	stack: ProtectionStack,
	kind: DisposalKind,
	position: number,
): DisposalScope {
	const capability = emitRuntime(builder, "newDisposeCapability", position, []);
	const cleanup = beginCleanup(builder, stack, NO_SOURCE);
	return { kind, capability, cleanup, after: builder.newBlock(), position };
}

/** A failing registration must leave the lexical binding uninitialized. */
export function registerResource(
	builder: SsaBuilder,
	scope: DisposalScope,
	kind: DisposalKind,
	value: number,
	position: number,
): void {
	emitRuntime(builder, "addDisposableResource", position, [
		scope.capability,
		value,
		builder.emit(Op.Boolean, position, Number(kind === "await using")),
	]);
}

/** Close the innermost resource scope while its outer regions, including iterator closing, are still active. */
export function finishDisposal(
	builder: SsaBuilder,
	stack: ProtectionStack,
	{ kind, capability, cleanup, after, position }: DisposalScope,
	emitReturn?: EmitReturn,
): void {
	completeNormally(builder, cleanup, position);
	leaveProtection(builder, stack);
	landProtection(builder, cleanup, position);
	builder.seal(cleanup.entry);
	if (builder.entered(cleanup.entry)) {
		builder.switchTo(cleanup.entry);
		const thrown = cleanup.codes.has(Completion.throw);
		const hasError = thrown
			? builder.emit(
					Op.StrictEq,
					position,
					builder.read(cleanup.completion, position),
					builder.number(Completion.throw, position),
				)
			: builder.emit(Op.Boolean, position, 0);
		const error = thrown
			? builder.read(cleanup.value, position)
			: builder.emit(Op.Undefined, position);
		if (kind === "await using")
			disposeAsync(builder, stack, capability, hasError, error, position);
		else emitRuntime(builder, "disposeScope", position, [capability, hasError, error]);
		dispatchFinally(builder, stack, cleanup, after, position, emitReturn);
	}
	builder.seal(after);
	builder.switchTo(after);
}

/** The runtime runs until the next required Await, or finishes with the accumulated completion. */
function disposeAsync(
	builder: SsaBuilder,
	stack: ProtectionStack,
	capability: number,
	hasError: number,
	error: number,
	position: number,
): void {
	const rejected = builder.newVariable();
	const reason = builder.newVariable();
	builder.write(rejected, hasError);
	builder.write(reason, error);
	const header = builder.enterLoop(position);
	const pending = builder.newBlock();
	const done = builder.newBlock();
	const rescue = createCatchProtection(builder);
	const next = emitRuntime(builder, "disposeScopeStep", position, [
		capability,
		builder.read(rejected, position),
		builder.read(reason, position),
	]);
	builder.branch(builder.emit(Op.IsEmpty, position, next), done, pending, position);
	builder.seal(pending);
	builder.switchTo(pending);
	enterProtection(builder, stack, rescue);
	suspend(builder, stack, next, position);
	leaveProtection(builder, stack);
	builder.write(rejected, builder.emit(Op.Boolean, position, 0));
	builder.write(reason, builder.emit(Op.Undefined, position));
	builder.jump(header, position);
	landProtection(builder, rescue, position);
	builder.seal(rescue.entry);
	builder.switchTo(rescue.entry);
	builder.write(rejected, builder.emit(Op.Boolean, position, 1));
	builder.write(reason, builder.read(rescue.thrown, position));
	builder.jump(header, position);
	builder.seal(header);
	builder.seal(done);
	builder.switchTo(done);
}
