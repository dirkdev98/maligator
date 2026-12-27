import { NO_SOURCE, Op } from "./ir.ts";
import type { SsaBuilder } from "./ssa.ts";

/** A value or context anchor a closure can take from its defining builder. */
export interface CaptureBinding {
	readonly owner: SsaBuilder;
	readonly variable: number;
	/** Unique among bindings of the same owner. */
	readonly key: string;
	awaited?: Array<{ readonly key: string; readonly vector: number }> | undefined;
	/** A later write to this variable would escape a closure that already took it. */
	taken?: boolean;
}

function captureKey(binding: CaptureBinding, enclosing: SsaBuilder | undefined): string {
	return enclosing === binding.owner
		? binding.key
		: `\0${binding.owner.name}\0${binding.key}`;
}

/** Reads from an enclosing builder, copying a known literal when possible. */
export function readCapture(
	builder: SsaBuilder,
	enclosing: SsaBuilder | undefined,
	captures: Set<CaptureBinding>,
	binding: CaptureBinding,
	position: number,
): number {
	const { owner } = binding;
	if (binding.awaited === undefined) {
		const value = owner.read(binding.variable, position);
		const constant = builder.constantOf(owner, value, position);
		if (constant !== undefined) return constant;
	}
	captures.add(binding);
	return builder.emit(
		Op.CaptureRead,
		position,
		builder.binding(captureKey(binding, enclosing)),
	);
}

/** Builds a closure after its body has discovered captures in first-use order. */
export function emitClosure(
	builder: SsaBuilder,
	enclosing: SsaBuilder | undefined,
	captures: Set<CaptureBinding>,
	childFamily: string,
	childCaptures: ReadonlySet<CaptureBinding>,
	position: number,
): number {
	const keys: Array<string> = [];
	for (const binding of childCaptures) keys.push(captureKey(binding, builder));
	const vector = builder.emit(Op.Captures, position, builder.vector(keys));
	let index = 0;
	for (const binding of childCaptures) {
		const key = keys[index++]!;
		const owned = binding.owner === builder;
		if (owned && binding.awaited !== undefined) {
			binding.awaited.push({ key, vector });
			continue;
		}
		const value = owned
			? builder.read(binding.variable, position)
			: readCapture(builder, enclosing, captures, binding, position);
		if (owned) binding.taken = true;
		storeCapture(builder, key, value, vector, position);
	}
	return builder.emit(Op.Closure, position, builder.closure(childFamily), vector);
}

/** Marks a value before lowering closures that can run only after it is initialized. */
export function tieCapture(binding: CaptureBinding): void {
	binding.awaited = [];
}

/** Fills waiting vectors after the owner has assigned the tied variable. */
export function settleCapture(binding: CaptureBinding): void {
	const vectors = binding.awaited;
	binding.awaited = undefined;
	if (vectors === undefined) return;
	const builder = binding.owner;
	for (const { key, vector } of vectors) {
		const value = builder.read(binding.variable, NO_SOURCE);
		binding.taken = true;
		storeCapture(builder, key, value, vector, NO_SOURCE);
	}
}

function storeCapture(
	builder: SsaBuilder,
	key: string,
	value: number,
	vector: number,
	position: number,
): void {
	builder.emit(Op.CaptureStore, position, builder.binding(key), value, vector);
}
