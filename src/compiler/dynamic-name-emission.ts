import { Op } from "./ir.ts";
import { emitRuntime } from "./ssa.ts";
import type { SsaBuilder } from "./ssa.ts";

export interface EnvironmentReference {
	readonly base: number;
	readonly name: number;
	readonly receiver: number | undefined;
}

export interface EnvironmentRecord<Location> {
	readonly at: Location;
	readonly isObject: boolean;
}

export function emitWithObject(
	builder: SsaBuilder,
	value: number,
	position: number,
): number {
	return emitRuntime(builder, "withObject", position, [value]);
}

/** Save the winning record and its receiver before evaluating the rest of the expression. */
export function resolveEnvironmentReference<Location>(
	builder: SsaBuilder,
	bindings: ReadonlyArray<EnvironmentRecord<Location>>,
	name: number,
	position: number,
	read: (at: Location) => number,
): EnvironmentReference {
	const base = builder.newVariable();
	const hasObject = bindings.some(({ isObject }) => isObject);
	const mixed = hasObject && bindings.some(({ isObject }) => !isObject);
	const receiver = mixed ? builder.newVariable() : undefined;
	const join = builder.newBlock();
	const absent = mixed ? builder.emit(Op.Undefined, position) : undefined;
	for (const { at, isObject } of bindings) {
		const record = read(at);
		const found = isObject
			? emitRuntime(builder, "withHasBinding", position, [record, name])
			: emitRuntime(builder, "hasProperty", position, [name, record]);
		builder.write(base, record);
		if (receiver !== undefined) builder.write(receiver, isObject ? record : absent!);
		const next = builder.newBlock();
		builder.branch(found, join, next, position);
		builder.seal(next);
		builder.switchTo(next);
	}
	const missing = absent ?? builder.emit(Op.Undefined, position);
	builder.write(base, missing);
	if (receiver !== undefined) builder.write(receiver, missing);
	builder.jump(join, position);
	builder.seal(join);
	builder.switchTo(join);
	const selected = builder.read(base, position);
	return {
		base: selected,
		name,
		receiver:
			receiver !== undefined
				? builder.read(receiver, position)
				: hasObject
					? selected
					: undefined,
	};
}

export function branchEnvironment(
	builder: SsaBuilder,
	reference: EnvironmentReference | undefined,
	position: number,
	hit: (binding: EnvironmentReference) => number,
	miss: () => number,
): number;
export function branchEnvironment(
	builder: SsaBuilder,
	reference: EnvironmentReference | undefined,
	position: number,
	hit: (binding: EnvironmentReference) => void,
	miss: () => void,
): void;
export function branchEnvironment(
	builder: SsaBuilder,
	reference: EnvironmentReference | undefined,
	position: number,
	hit: (binding: EnvironmentReference) => number | void,
	miss: () => number | void,
): number | void {
	if (!reference) return miss();
	const found = builder.newBlock();
	const fallback = builder.newBlock();
	const join = builder.newBlock();
	builder.branch(
		builder.emit(Op.IsNullish, position, reference.base),
		fallback,
		found,
		position,
	);
	builder.seal(found);
	builder.seal(fallback);
	builder.switchTo(found);
	const bound = hit(reference);
	const result = bound === undefined ? undefined : builder.newVariable();
	if (result !== undefined) builder.write(result, bound!);
	builder.jump(join, position);
	builder.switchTo(fallback);
	const outer = miss();
	if (result !== undefined) builder.write(result, outer!);
	builder.jump(join, position);
	builder.seal(join);
	builder.switchTo(join);
	if (result !== undefined) return builder.read(result, position);
}

export function readEnvironmentReference(
	builder: SsaBuilder,
	reference: EnvironmentReference | undefined,
	position: number,
	strict: boolean,
	fallback: () => number,
): number {
	return branchEnvironment(
		builder,
		reference,
		position,
		({ base, name }) =>
			emitRuntime(builder, "withGetBinding", position, [
				base,
				name,
				builder.emit(Op.Boolean, position, Number(strict)),
			]),
		fallback,
	);
}

export function writeEnvironmentReference(
	builder: SsaBuilder,
	reference: EnvironmentReference | undefined,
	position: number,
	value: number,
	strict: boolean,
	fallback: () => void,
): void {
	return branchEnvironment(
		builder,
		reference,
		position,
		({ base, name }) => {
			emitRuntime(builder, "withSetBinding", position, [
				base,
				name,
				value,
				builder.emit(Op.Boolean, position, Number(strict)),
			]);
		},
		fallback,
	);
}

export function deleteEnvironmentReference(
	builder: SsaBuilder,
	reference: EnvironmentReference | undefined,
	position: number,
	fallback: () => number,
): number {
	return branchEnvironment(
		builder,
		reference,
		position,
		({ base, name }) =>
			emitRuntime(builder, "deleteProperty", position, [
				base,
				name,
				builder.emit(Op.Boolean, position, 0),
			]),
		fallback,
	);
}

export function testEnvironmentReference(
	builder: SsaBuilder,
	reference: EnvironmentReference | undefined,
	position: number,
	fallback: () => number,
): number {
	return branchEnvironment(
		builder,
		reference,
		position,
		() => builder.emit(Op.Boolean, position, 1),
		fallback,
	);
}
