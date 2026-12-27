import { Op } from "./ir.ts";
import type { JumpTarget } from "./protected-regions.ts";
import type { SsaBuilder } from "./ssa.ts";

export interface SwitchDispatch extends JumpTarget {
	readonly discriminant: number;
	readonly bodies: ReadonlyArray<number>;
	readonly position: number;
}

/** All bodies need targets before a test can branch to one. The switch's break stays inside its resource scope. */
export function beginSwitch(
	builder: SsaBuilder,
	discriminant: number,
	cases: number,
	depth: number,
	position: number,
): SwitchDispatch {
	const block = builder.newBlock();
	const bodies: Array<number> = [];
	for (let index = 0; index < cases; index++) bodies.push(builder.newBlock());
	return { block, depth, discriminant, bodies, position };
}

/** Emit in source order after each non-default test has produced its value. */
export function emitSwitchTest(
	builder: SsaBuilder,
	dispatch: SwitchDispatch,
	index: number,
	test: number,
	position: number,
): void {
	const matches = builder.emit(Op.StrictEq, position, dispatch.discriminant, test);
	const next = builder.newBlock();
	builder.branch(matches, dispatch.bodies[index]!, next, position);
	builder.seal(next);
	builder.switchTo(next);
}

/** Only after every test misses can dispatch enter a default in the middle of the bodies. */
export function finishSwitchTests(
	builder: SsaBuilder,
	dispatch: SwitchDispatch,
	fallback: number,
): void {
	builder.jump(dispatch.bodies[fallback] ?? dispatch.block, dispatch.position);
}

/** Enter in source order so the preceding body has already supplied its fallthrough edge. */
export function beginSwitchCase(
	builder: SsaBuilder,
	dispatch: SwitchDispatch,
	index: number,
): void {
	const body = dispatch.bodies[index]!;
	builder.seal(body);
	builder.switchTo(body);
}

export function finishSwitchCase(
	builder: SsaBuilder,
	dispatch: SwitchDispatch,
	index: number,
): void {
	builder.jump(dispatch.bodies[index + 1] ?? dispatch.block, dispatch.position);
}

export function finishSwitch(builder: SsaBuilder, dispatch: SwitchDispatch): void {
	builder.seal(dispatch.block);
	builder.switchTo(dispatch.block);
}
