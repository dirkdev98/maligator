import { FamilyFlag, hasFamilyFlag, isConstant, Op, Suspension } from "./ir.ts";
import type { FamilyIr } from "./ir.ts";
import type { SsaBuilder } from "./ssa.ts";

/** Each finally assigns break and continue targets codes in first-use order, starting at jump. */
export const Completion = { normal: 0, return: 1, throw: 2, jump: 3 } as const;

export interface JumpTarget {
	readonly block: number;
	readonly depth: number;
}

/**
 * A handler of protected code. Operations that may throw there enter `landing`
 * through exceptional edges, and it takes the pending exception. An explicit throw
 * jumps to `entry` with its value directly.
 */
type Protection = CatchProtection | FinallyProtection;

/** Innermost handler last. Allocate the stack when the first handler opens. */
export type ProtectionStack = Array<Protection>;

export type EmitReturn = (value: number, position: number) => void;

export interface CatchProtection {
	readonly kind: "catch";
	/** Whether a `try` statement wrote it, so the function goes on with its locals. */
	readonly written: boolean;
	readonly landing: number;
	/** The catch clause, entered with the thrown value in variable `thrown`. */
	readonly entry: number;
	readonly thrown: number;
}

/**
 * The finally block is lowered once. Every way into `entry` writes a `Completion`
 * code and, for a return or throw, its value. Once the block completes normally, a
 * dispatch on that code resumes what it interrupted from the finally's own position,
 * so further finally blocks on the way out run in turn.
 */
export interface FinallyProtection {
	readonly kind: "finally";
	/** Whether a `try` statement wrote it, so the function goes on with its locals. */
	readonly written: boolean;
	readonly landing: number;
	readonly entry: number;
	readonly completion: number;
	readonly value: number;
	readonly codes: Set<number>;
	readonly targets: Array<JumpTarget>;
	/** Associates a written finally with its catch when both are on the stack. */
	after?: number;
	interrupted?: number;
}

export function createCatchProtection(
	builder: SsaBuilder,
	entry?: number,
	written = false,
): CatchProtection {
	return {
		kind: "catch",
		written,
		landing: builder.newBlock(),
		entry: entry ?? builder.newBlock(),
		thrown: builder.newVariable(),
	};
}

function createFinallyProtection(
	builder: SsaBuilder,
	written: boolean,
): FinallyProtection {
	return {
		kind: "finally",
		written,
		landing: builder.newBlock(),
		entry: builder.newBlock(),
		completion: builder.newVariable(),
		value: builder.newVariable(),
		codes: new Set(),
		targets: [],
	};
}

/** For an emitter with its own cleanup code, such as a resource scope. */
export function beginCleanup(
	builder: SsaBuilder,
	stack: ProtectionStack,
	position: number,
): FinallyProtection {
	const cleanup = createFinallyProtection(builder, false);
	enterProtection(builder, stack, cleanup, position);
	return cleanup;
}

/** Pass a position when protected code needs a block boundary before its first operation. */
export function enterProtection(
	builder: SsaBuilder,
	stack: ProtectionStack,
	protection: Protection,
	position?: number,
): void {
	stack.push(protection);
	if (position !== undefined) {
		// The entry block can acquire throwing operations later via atEntry.
		const body = builder.newBlock();
		builder.jump(body, position);
		builder.seal(body);
		builder.switchTo(body);
	}
	builder.protect(protection.landing);
}

export function leaveProtection(builder: SsaBuilder, stack: ProtectionStack): void {
	stack.pop();
	selectLanding(builder, stack);
}

/** Change the builder's exceptional edge while keeping the stack used for abrupt completions. */
export function selectLanding(
	builder: SsaBuilder,
	stack: ProtectionStack | undefined,
	skip = 0,
): void {
	builder.protect(stack?.at(-1 - skip)?.landing);
}

/** An unprotected suspension needs an explicit boundary for its resumption. */
export function suspend(
	builder: SsaBuilder,
	stack: ProtectionStack | undefined,
	value: number,
	position: number,
	kind: number = Suspension.await,
): number {
	const resumed = builder.emit(Op.Await, position, value, kind);
	if (!stack?.length) {
		const next = builder.newBlock();
		builder.jump(next, position);
		builder.seal(next);
		builder.switchTo(next);
	}
	return resumed;
}

/** The continuation block identifies the try throughout its clauses. */
export function beginTry(
	builder: SsaBuilder,
	stack: ProtectionStack,
	hasCatch: boolean,
	hasFinally: boolean,
	completion: number | undefined,
	position: number,
): number {
	const cleanup = hasFinally ? createFinallyProtection(builder, true) : undefined;
	const rescue = hasCatch ? createCatchProtection(builder, undefined, true) : undefined;
	const handler = rescue ?? cleanup;
	if (!handler)
		throw new Error(`${builder.name}: a try needs a catch or finally handler`);
	const after = builder.newBlock();
	if (cleanup) cleanup.after = after;
	if (rescue && cleanup) stack.push(cleanup);
	enterProtection(builder, stack, handler, position);
	writeCompletion(builder, completion, undefined, position);
	return after;
}

/** Return the exception variable for the frontend to read and bind under the outer handler. */
export function beginCatch(
	builder: SsaBuilder,
	stack: ProtectionStack,
	after: number,
	completion: number | undefined,
	position: number,
): number {
	const rescue = stack.at(-1);
	if (rescue?.kind !== "catch")
		throw new Error(`${builder.name}: expected a catch handler`);
	const cleanup = stack.at(-2);
	if (cleanup?.kind === "finally" && cleanup.after === after)
		completeNormally(builder, cleanup, position);
	else builder.jump(after, position);
	leaveProtection(builder, stack);
	enterHandler(builder, rescue, position);
	writeCompletion(builder, completion, undefined, position);
	return rescue.thrown;
}

/** Save a script or eval completion across the finalizer's normal exit. */
export function beginFinally(
	builder: SsaBuilder,
	stack: ProtectionStack,
	after: number,
	completion: number | undefined,
	position: number,
): FinallyProtection {
	const cleanup = stack.at(-1);
	if (cleanup?.kind !== "finally" || cleanup.after !== after)
		throw new Error(`${builder.name}: expected a finally handler`);
	completeNormally(builder, cleanup, position);
	leaveProtection(builder, stack);
	enterHandler(builder, cleanup, position);
	if (completion !== undefined) cleanup.interrupted = builder.read(completion, position);
	writeCompletion(builder, completion, undefined, position);
	return cleanup;
}

export function finishTry(
	builder: SsaBuilder,
	stack: ProtectionStack,
	after: number,
	position: number,
	cleanup?: FinallyProtection,
	completion?: number,
	emitReturn?: EmitReturn,
): void {
	if (cleanup) {
		if (cleanup.interrupted !== undefined)
			writeCompletion(builder, completion, cleanup.interrupted, position);
		dispatchFinally(builder, stack, cleanup, after, position, emitReturn);
	} else builder.jump(after, position);
	builder.seal(after);
	builder.switchTo(after);
}

export function writeCompletion(
	builder: SsaBuilder,
	completion: number | undefined,
	value: number | undefined,
	position: number,
): void {
	if (completion === undefined || builder.terminated) return;
	builder.write(completion, value ?? builder.emit(Op.Undefined, position));
}

export function completeNormally(
	builder: SsaBuilder,
	cleanup: FinallyProtection,
	position: number,
): void {
	complete(builder, cleanup, Completion.normal, undefined, position);
}

function enterHandler(
	builder: SsaBuilder,
	protection: Protection,
	position: number,
): void {
	landProtection(builder, protection, position);
	builder.seal(protection.entry);
	builder.switchTo(protection.entry);
}

/** May-throw operations land here with a pending exception. Explicit throws bypass this block. */
export function landProtection(
	builder: SsaBuilder,
	protection: Protection,
	position: number,
): void {
	builder.seal(protection.landing);
	if (!builder.entered(protection.landing)) return;
	builder.switchTo(protection.landing);
	complete(
		builder,
		protection,
		Completion.throw,
		builder.emit(Op.Exception, position),
		position,
	);
}

function complete(
	builder: SsaBuilder,
	protection: Protection,
	code: number,
	value: number | undefined,
	position: number,
): void {
	if (builder.terminated) return;
	if (protection.kind === "catch") {
		if (code !== Completion.throw || value === undefined)
			throw new Error(`${builder.name}: a catch clause entered without an exception`);
		builder.write(protection.thrown, value);
	} else {
		builder.write(protection.completion, builder.number(code, position));
		if (value !== undefined) builder.write(protection.value, value);
		protection.codes.add(code);
	}
	builder.jump(protection.entry, position);
}

/** A terminal finalizer replaces the completion. Otherwise resume it through the outer stack. */
export function dispatchFinally(
	builder: SsaBuilder,
	stack: ProtectionStack,
	cleanup: FinallyProtection,
	after: number | undefined,
	position: number,
	emitReturn?: EmitReturn,
): void {
	if (builder.terminated) return;
	const codes = [...cleanup.codes].sort((left, right) => left - right);
	const normal = codes[0] === Completion.normal;
	const first = normal ? 1 : 0;
	const completion =
		codes.length > first ? builder.read(cleanup.completion, position) : -1;
	for (let index = first; index < codes.length; index++) {
		const code = codes[index]!;
		if (!normal && index === codes.length - 1) {
			resume(builder, stack, cleanup, code, position, emitReturn);
			break;
		}
		const taken = builder.newBlock();
		const rest = builder.newBlock();
		const matches = builder.emit(
			Op.StrictEq,
			position,
			completion,
			builder.number(code, position),
		);
		builder.branch(matches, taken, rest, position);
		builder.seal(taken);
		builder.switchTo(taken);
		resume(builder, stack, cleanup, code, position, emitReturn);
		builder.seal(rest);
		builder.switchTo(rest);
	}
	if (!normal) return;
	if (after === undefined)
		throw new Error(`${builder.name}: a normal completion has no continuation`);
	builder.jump(after, position);
}

function resume(
	builder: SsaBuilder,
	stack: ProtectionStack,
	cleanup: FinallyProtection,
	code: number,
	position: number,
	emitReturn: EmitReturn | undefined,
): void {
	if (code === Completion.return) {
		const value = builder.read(cleanup.value, position);
		if (!routeReturn(builder, stack, value, position)) {
			if (emitReturn) emitReturn(value, position);
			else builder.emit(Op.Return, position, value);
		}
	} else if (code === Completion.throw)
		emitThrow(builder, stack, builder.read(cleanup.value, position), position);
	else emitJump(builder, stack, cleanup.targets[code - Completion.jump]!, position);
}

/** Returns whether a finally intercepted the return. The caller owns the terminal return. */
export function routeReturn(
	builder: SsaBuilder,
	stack: ProtectionStack | undefined,
	value: number,
	position: number,
): boolean {
	if (stack === undefined) return false;
	for (let at = stack.length - 1; at >= 0; at--) {
		const protection = stack[at]!;
		if (protection.kind === "finally") {
			complete(builder, protection, Completion.return, value, position);
			return true;
		}
	}
	return false;
}

export function emitThrow(
	builder: SsaBuilder,
	stack: ProtectionStack | undefined,
	value: number,
	position: number,
): void {
	const protection = stack?.at(-1);
	if (protection) complete(builder, protection, Completion.throw, value, position);
	else builder.emit(Op.Throw, position, value);
}

export function emitJump(
	builder: SsaBuilder,
	stack: ProtectionStack | undefined,
	target: JumpTarget,
	position: number,
): void {
	if (stack !== undefined)
		for (let at = stack.length - 1; at >= target.depth; at--) {
			const protection = stack[at]!;
			if (protection.kind !== "finally") continue;
			let index = protection.targets.findIndex((entry) => entry.block === target.block);
			if (index < 0) index = protection.targets.push(target) - 1;
			complete(builder, protection, Completion.jump + index, undefined, position);
			return;
		}
	builder.jump(target.block, position);
}

/**
 * Per block: 1 when it takes the exception, or only joins jumps to one that does. A handler
 * takes the exception before anything else runs, so nothing can be asked about a value in
 * front of a jump to such a block.
 */
export function landingBlocks(ir: FamilyIr): Uint8Array {
	const lands = new Uint8Array(ir.blocks);
	if (!hasFamilyFlag(ir, FamilyFlag.handlers)) return lands;
	for (let found = true; found;) {
		found = false;
		for (let block = ir.blocks - 1; block >= 0; block--) {
			if (lands[block] === 1) continue;
			let next = ir.blockStart[block]!;
			while (ir.op[next] === Op.Phi || isConstant(ir.op[next]!)) next++;
			const op = ir.op[next];
			if (op !== Op.Exception && !(op === Op.Jump && lands[ir.a[next]!] === 1)) continue;
			lands[block] = 1;
			found = true;
		}
	}
	return lands;
}
