import { PositionInitializer, PrivateRefusal } from "./abi.ts";
import { Op } from "./ir.ts";
import type { LoweredFamily } from "./lowered-declaration.ts";
import { emitRuntime } from "./ssa.ts";
import type { SsaBuilder } from "./ssa.ts";

interface ClassDefinition {
	readonly constructorKind: "base" | "derived";
	readonly parent: number | undefined;
	readonly heritage: number | undefined;
	readonly position: number;
}

/** Validate heritage after the private identities exist and before evaluating computed keys. */
export function beginClass(
	builder: SsaBuilder,
	parent: number | undefined,
	position: number,
): ClassDefinition {
	return parent === undefined
		? { constructorKind: "base", parent, heritage: undefined, position }
		: {
				constructorKind: "derived",
				parent,
				heritage: emitRuntime(builder, "classHeritage", position, [parent]),
				position,
			};
}

export function emitClassKey(
	builder: SsaBuilder,
	value: number,
	position: number,
): number {
	return emitRuntime(builder, "key", position, [value]);
}

export function emitClassPrototype(
	builder: SsaBuilder,
	ctor: number,
	position: number,
): number {
	return builder.emit(Op.GetNamed, position, ctor, builder.propertyName("prototype"));
}

/** Static elements can observe or replace the inferred name, so set it before initializing the class homes. */
export function linkClass(
	builder: SsaBuilder,
	{ parent, heritage, position }: ClassDefinition,
	ctor: number,
	inferredKey?: number,
): number {
	if (inferredKey !== undefined) {
		const scratch = builder.emit(
			Op.Object,
			position,
			builder.literal([{ kind: "prototype", name: "" }]),
			builder.operandList([builder.emit(Op.Null, position)]),
			1,
		);
		emitRuntime(builder, "defineMethod", position, [scratch, inferredKey, ctor]);
	}
	const prototype = emitClassPrototype(builder, ctor, position);
	if (parent !== undefined && heritage !== undefined)
		emitRuntime(builder, "classLink", position, [ctor, prototype, parent, heritage]);
	return prototype;
}

/** The construct seam validates the raw result after restoring the caller's realm. */
export function emitDerivedReturn(
	builder: SsaBuilder,
	value: number | undefined,
	rawReceiver: number,
	position: number,
): void {
	const result =
		value === undefined
			? rawReceiver
			: emitRuntime(builder, "derivedReturn", position, [value, rawReceiver]);
	builder.emit(Op.Return, position, result);
}

export function emitClassMethod(
	builder: SsaBuilder,
	home: number,
	key: number,
	value: number,
	kind: "method" | "get" | "set",
	position: number,
): void {
	const operation =
		kind === "get" ? "defineGetter" : kind === "set" ? "defineSetter" : "defineMethod";
	emitRuntime(builder, operation, position, [home, key, value]);
}

export function recordClassInitializer(
	initializers: Array<LoweredFamily["initializers"][number]>,
	start: number,
	end: number,
	isStatic: boolean,
): void {
	initializers.push({
		start,
		end,
		kind: isStatic ? PositionInitializer.static : PositionInitializer.instance,
	});
}

export function emitClassField(
	builder: SsaBuilder,
	receiver: number,
	key: number,
	value: number,
	isPrivate: boolean,
	position: number,
): void {
	// A constant name says by itself that the field is private.
	const operation =
		isPrivate && builder.operation(key) !== Op.String ? "definePrivate" : "defineField";
	emitRuntime(builder, operation, position, [receiver, key, value]);
}

/** A nested class receives the inferred name while it links, before its static elements run. */
export function emitNamedField(
	builder: SsaBuilder,
	receiver: number,
	key: number,
	value: number,
	isClass: boolean,
	position: number,
): void {
	emitRuntime(builder, "literalDefine", position, [
		receiver,
		key,
		value,
		builder.number(isClass ? 0 : 3, position),
	]);
}

export function emitPrivateName(builder: SsaBuilder, position: number): number {
	return emitRuntime(builder, "privateName", position, []);
}

export function emitClassBrand(
	builder: SsaBuilder,
	receiver: number,
	brand: number,
	position: number,
): void {
	emitClassField(
		builder,
		receiver,
		brand,
		builder.emit(Op.Undefined, position),
		true,
		position,
	);
}

function emitPrivateCheck(
	builder: SsaBuilder,
	object: number,
	brand: number,
	writes: boolean,
	position: number,
): void {
	emitRuntime(builder, "requirePrivate", position, [
		object,
		brand,
		builder.emit(Op.Boolean, position, Number(writes)),
	]);
}

function emitPrivateRefusal(
	builder: SsaBuilder,
	name: string,
	refusal: number,
	position: number,
): number {
	return emitRuntime(builder, "refusePrivate", position, [
		builder.emit(Op.String, position, builder.propertyName(name)),
		builder.number(refusal, position),
	]);
}

export function emitPrivateHas(
	builder: SsaBuilder,
	object: number,
	key: number,
	position: number,
): number {
	return emitRuntime(builder, "hasPrivate", position, [object, key]);
}

function emitPrivateRead(
	builder: SsaBuilder,
	object: number,
	key: number,
	position: number,
): number {
	return emitRuntime(builder, "loadPrivate", position, [object, key]);
}

function emitPrivateWrite(
	builder: SsaBuilder,
	object: number,
	key: number,
	value: number,
	position: number,
): void {
	emitRuntime(builder, "storePrivate", position, [object, key, value]);
}

/** Read the accessor only after the brand check, then call it with the original receiver. */
function emitPrivateAccessor(
	builder: SsaBuilder,
	accessor: number,
	receiver: number,
	position: number,
	value?: number,
): number {
	const operands = value === undefined ? [receiver] : [receiver, value];
	return builder.emit(
		Op.CallMethod,
		position,
		accessor,
		builder.operandList(operands),
		operands.length,
	);
}

/** For calls this precedes new.target and argument evaluation. For properties it follows receiver and key evaluation. */
export function emitSuperBase(
	builder: SsaBuilder,
	home: number,
	position: number,
): number {
	return emitRuntime(builder, "getPrototype", position, [home]);
}

export type SuperArguments = "fixed" | "spread" | "iterable";

/** Read the raw receiver after evaluating arguments, since those expressions may themselves call super(). */
export function emitSuperCall(
	builder: SsaBuilder,
	parent: number,
	target: number,
	rawReceiver: number,
	args: ReadonlyArray<number>,
	mode: SuperArguments,
	position: number,
): number {
	const operation =
		mode === "iterable"
			? "superConstructIterable"
			: mode === "spread"
				? "superConstructSpread"
				: "superConstruct";
	return emitRuntime(builder, operation, position, [
		parent,
		target,
		rawReceiver,
		...args,
	]);
}

/** Check the live receiver slot once the parent returns, since a reentrant super() can already have initialized it. */
export function bindSuperReceiver(
	builder: SsaBuilder,
	context: number,
	slot: number,
	receiver: number,
	position: number,
): void {
	emitRuntime(builder, "bindThis", position, [
		context,
		builder.number(slot, position),
		receiver,
	]);
}

export interface SuperReference {
	readonly kind: "super";
	readonly object: number;
	readonly key: number;
	readonly receiver: number;
}

export function prepareSuperProperty(
	builder: SsaBuilder,
	receiver: number,
	key: number,
	home: number,
	position: number,
): SuperReference {
	return { kind: "super", object: emitSuperBase(builder, home, position), key, receiver };
}

export function emitSuperGet(
	builder: SsaBuilder,
	{ object, key, receiver }: SuperReference,
	position: number,
): number {
	return emitRuntime(builder, "superGet", position, [object, key, receiver]);
}

export function emitSuperSet(
	builder: SsaBuilder,
	{ object, key, receiver }: SuperReference,
	value: number,
	strict: boolean,
	position: number,
): void {
	emitRuntime(builder, "superSet", position, [
		object,
		key,
		receiver,
		value,
		builder.emit(Op.Boolean, position, Number(strict)),
	]);
}

/** The functions that a private method or accessor stands for. */
export type PrivateFunctions<Value> = Partial<Record<"method" | "get" | "set", Value>>;

/** What reads each of those functions. */
type PrivateReads = PrivateFunctions<() => number>;

/** The reference of a resolved private field, method or accessor. */
export interface PrivateReference {
	readonly kind: "private";
	readonly name: string;
	readonly object: number;
	/** The name of a field, or the brand of an object that has the methods. */
	readonly key: number;
	/** The constant that the name of a field is. */
	readonly constant?: string;
	readonly methods?: PrivateReads;
	/** The receiver can only be an object with the brand. */
	readonly branded?: boolean;
}

export function mapPrivateFunctions<From, To>(
	{ method, get, set }: PrivateFunctions<From>,
	to: (value: From) => To,
): PrivateFunctions<To> {
	return {
		...(method === undefined ? {} : { method: to(method) }),
		...(get === undefined ? {} : { get: to(get) }),
		...(set === undefined ? {} : { set: to(set) }),
	};
}

/** A getter or setter is reached through its check. An ordinary method can also escape as a value. */
export function privateMethodReceiver<Brand>(
	kind: keyof PrivateFunctions<unknown>,
	brand: Brand,
	escapes: boolean | undefined,
): Brand | undefined {
	return kind !== "method" || escapes === false ? brand : undefined;
}

type RememberPrivateName = (position: number, name: string) => void;

function requirePrivate(
	builder: SsaBuilder,
	{ object, key, name, branded }: PrivateReference,
	writes: boolean,
	position: number,
	rememberName: RememberPrivateName,
): void {
	if (branded) return;
	rememberName(position, name);
	emitPrivateCheck(builder, object, key, writes, position);
}

/** Check the receiver before reading the shared function or invoking an accessor. */
export function readPrivateMember(
	builder: SsaBuilder,
	member: PrivateReference,
	position: number,
	rememberName: RememberPrivateName,
): number {
	const { methods, object, key, name } = member;
	if (methods) {
		requirePrivate(builder, member, false, position, rememberName);
		if (methods.method) return methods.method();
		return methods.get
			? emitPrivateAccessor(builder, methods.get(), object, position)
			: emitPrivateRefusal(builder, name, PrivateRefusal.get, position);
	}
	rememberName(position, name);
	return member.constant === undefined
		? emitPrivateRead(builder, object, key, position)
		: builder.emit(Op.GetNamed, position, object, builder.propertyName(member.constant));
}

export function writePrivateMember(
	builder: SsaBuilder,
	member: PrivateReference,
	value: number,
	position: number,
	rememberName: RememberPrivateName,
): void {
	const { methods, object, key, name } = member;
	if (methods) {
		requirePrivate(builder, member, true, position, rememberName);
		if (methods.set) emitPrivateAccessor(builder, methods.set(), object, position, value);
		else
			emitPrivateRefusal(
				builder,
				name,
				methods.method ? PrivateRefusal.assign : PrivateRefusal.set,
				position,
			);
		return;
	}
	rememberName(position, name);
	if (member.constant === undefined)
		emitPrivateWrite(builder, object, key, value, position);
	else
		builder.emit(
			Op.SetNamed,
			position,
			object,
			builder.propertyName(member.constant),
			value,
		);
}
