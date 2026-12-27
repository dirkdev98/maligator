import { GLOBAL_FUNCTIONS, builtinOf } from "./builtins.ts";
import { MODULE_BODY } from "./graph.ts";
import { GlobalRead, GlobalWrite, Op, moduleCell } from "./ir.ts";
import type { CellFacts, ConstantRef, OpCode } from "./ir.ts";
import { runtime } from "./runtime-operations.ts";
import type { RuntimeName } from "./runtime-operations.ts";
import type { SsaBuilder } from "./ssa.ts";

export type ModuleBinding =
	| { readonly kind: "host"; readonly slot: number }
	| { readonly kind: "import"; readonly specifier: string; readonly imported: string }
	| { readonly kind: "namespace"; readonly specifier: string; readonly deferred?: true }
	/**
	 * A function declaration, or a module `const` initialized with a function or
	 * arrow expression. `early` is false for such a `const` that the entry body may
	 * call a function before initializing.
	 */
	| {
			readonly kind: "function";
			readonly family: string;
			readonly early: boolean;
			readonly immutable: boolean;
	  }
	| { readonly kind: "constant"; readonly early: boolean }
	| { readonly kind: "module-lexical" }
	/** A binding that can be observed through more than one module or family. */
	| {
			readonly kind: "state";
			/** What its declaration calls it, for a binding with a second name. */
			readonly name?: string;
			readonly slot: number;
			readonly hoisted: boolean;
			readonly mutable: boolean;
			/** What is known of its value; see `CellFacts`. */
			readonly settled?: boolean;
			readonly filled?: boolean;
			readonly kinds?: number;
			readonly family?: string;
	  };

export type ModuleCell = Extract<ModuleBinding, { kind: "state" }>;

/** The static module or global answer, independent of the family that uses it. */
export type ModuleTarget = Readonly<
	| {
			kind: "moduleCell";
			slot: number;
			readFlags: CellFacts;
			mutable: boolean;
			declaredName?: string;
			family?: string;
	  }
	| { kind: "constant"; early: boolean }
	| { kind: "family"; family: string; early: boolean; immutable: boolean }
	| { kind: "moduleLexical" }
	| { kind: "linked"; ref: ConstantRef }
	| { kind: "loaded"; namespaceSlot: number; imported?: string }
	| { kind: "host"; slot: number }
	| { kind: "global" }
>;

/** Reports a name diagnostic at an absolute UTF-16 source offset, or `NO_SOURCE`. */
export type RejectName = (offset: number, message: string) => void;

/** The answer for any spelling absent from the module's bindings. */
export const GLOBAL_MODULE_TARGET = { kind: "global" } as const;

const LOADED_NAMESPACE_FLAGS: CellFacts = { hoisted: true };

/** The primitive values shared by global reads and module constant analysis. */
export const IMMUTABLE_GLOBALS: Readonly<Record<string, number | undefined>> = {
	undefined: undefined,
	NaN: Number.NaN,
	Infinity: Number.POSITIVE_INFINITY,
};

/** A global spelling whose value can be emitted even with mutable primordials. */
export function isImmutableGlobal(name: string): boolean {
	return Object.hasOwn(IMMUTABLE_GLOBALS, name);
}

/** Projects resolved module facts; a namespace slot selects runtime-loaded import access. */
export function projectModuleTarget(
	name: string,
	binding: ModuleBinding | undefined,
	namespaceSlot: number | undefined,
): ModuleTarget {
	switch (binding?.kind) {
		case "state":
			return {
				kind: "moduleCell",
				slot: binding.slot,
				readFlags: {
					hoisted: binding.hoisted,
					settled: binding.settled,
					filled: binding.filled,
					kinds: binding.kinds,
				},
				mutable: binding.mutable,
				declaredName: binding.name,
				family: binding.family,
			};
		case "constant":
		case "host":
			return binding;
		case "function":
			return {
				kind: "family",
				family: binding.family,
				early: binding.early,
				immutable: binding.immutable,
			};
		case "module-lexical":
			return { kind: "moduleLexical" };
		case "import":
			return namespaceSlot === undefined
				? {
						kind: "linked",
						ref: { specifier: binding.specifier, name: binding.imported, local: name },
					}
				: { kind: "loaded", namespaceSlot, imported: binding.imported };
		case "namespace":
			return namespaceSlot === undefined
				? {
						kind: "linked",
						ref: {
							specifier: binding.specifier,
							name: "",
							namespace: true,
							...(binding.deferred ? { deferred: true } : {}),
						},
					}
				: { kind: "loaded", namespaceSlot };
		default:
			return GLOBAL_MODULE_TARGET;
	}
}

function emitRuntime(
	builder: SsaBuilder,
	name: RuntimeName,
	position: number,
	values: ReadonlyArray<number>,
): number {
	return builder.emit(
		Op.Runtime,
		position,
		runtime(name),
		builder.operandList(values),
		values.length,
	);
}

function emitCall(
	builder: SsaBuilder,
	op: OpCode,
	callee: number,
	position: number,
	values: ReadonlyArray<number>,
): number {
	return builder.emit(op, position, callee, builder.operandList(values), values.length);
}

function localCallee(builder: SsaBuilder, family: string): number {
	return builder.callee({ kind: "local", family });
}

/** Reads module state with the diagnostic spelling of its declaration, when available. */
export function emitModuleCellRead(
	builder: SsaBuilder,
	slot: number,
	facts: CellFacts,
	position: number,
	declaredName?: string,
): number {
	return builder.emit(
		Op.ModuleRead,
		position,
		localCallee(builder, MODULE_BODY),
		declaredName === undefined ? -1 : builder.propertyName(declaredName),
		moduleCell(slot, facts),
	);
}

function emitModuleCellStore(
	builder: SsaBuilder,
	op: typeof Op.ModuleInitialize | typeof Op.ModuleAssign,
	slot: number,
	hoisted: boolean,
	position: number,
	rest: ReadonlyArray<number>,
): void {
	// A store's sign marks hoisting; other read facts do not affect it.
	const values = [builder.number(hoisted ? ~slot : slot, position), ...rest];
	emitCall(builder, op, localCallee(builder, MODULE_BODY), position, values);
}

/** Initializes a cell from its declaration, including module setup. */
export function emitModuleCellInitialize(
	builder: SsaBuilder,
	cell: ModuleCell,
	position: number,
	value: number,
): void {
	emitModuleCellStore(builder, Op.ModuleInitialize, cell.slot, cell.hoisted, position, [
		value,
	]);
}

function rejectLate(name: string, offset: number, reject: RejectName): void {
	reject(
		offset,
		`unsupported read of \`${name}\` in a function: the module body may call it before \`${name}\` is initialized`,
	);
}

/**
 * Reads an external name after lexical and dynamic resolution. The mode applies to
 * globals. Supply a separate diagnostic offset when the emit position is synthetic.
 */
export function emitModuleNameRead(
	builder: SsaBuilder,
	target: ModuleTarget,
	name: string,
	position: number,
	mode: number,
	reject: RejectName,
	offset = position,
): number {
	switch (target.kind) {
		case "moduleCell":
			return emitModuleCellRead(
				builder,
				target.slot,
				target.readFlags,
				position,
				target.declaredName ?? name,
			);
		case "constant":
			if (!target.early) {
				rejectLate(name, offset, reject);
				return builder.emit(Op.Undefined, position);
			}
			return builder.emit(
				Op.ConstantRead,
				position,
				builder.constantRef({ specifier: null, name }),
			);
		case "family":
			if (!target.early) {
				rejectLate(name, offset, reject);
				return builder.emit(Op.Undefined, position);
			}
			return builder.emit(
				Op.FunctionValue,
				position,
				localCallee(builder, target.family),
			);
		case "moduleLexical":
			reject(offset, `unsupported read of module binding \`${name}\` in a function`);
			return builder.emit(Op.Undefined, position);
		case "linked":
			return builder.emit(Op.ConstantRead, position, builder.constantRef(target.ref));
		case "loaded": {
			const namespace = emitModuleCellRead(
				builder,
				target.namespaceSlot,
				LOADED_NAMESPACE_FLAGS,
				position,
			);
			return target.imported === undefined
				? namespace
				: builder.emit(
						Op.GetNamed,
						position,
						namespace,
						builder.propertyName(target.imported),
					);
		}
		case "host":
			return emitRuntime(builder, "hostRead", position, [
				builder.number(target.slot, position),
			]);
		case "global":
			if (isImmutableGlobal(name)) {
				const value = IMMUTABLE_GLOBALS[name];
				return value === undefined
					? builder.emit(Op.Undefined, position)
					: builder.number(value, position);
			}
			return builder.emit(Op.Global, position, builder.propertyName(name), mode);
	}
}

/** Stores directly to the global object after any required reference checks. */
export function emitGlobalWrite(
	builder: SsaBuilder,
	name: string,
	position: number,
	value: number,
	strict: boolean,
): void {
	builder.emit(
		Op.SetGlobal,
		position,
		builder.propertyName(name),
		strict ? GlobalWrite.strict : GlobalWrite.sloppy,
		value,
	);
}

/** Stores to a resolved name after evaluation of the RHS and any reference checks. */
export function emitModuleNameWrite(
	builder: SsaBuilder,
	target: ModuleTarget,
	name: string,
	namePosition: number,
	position: number,
	value: number,
	strict: boolean,
	reject: RejectName,
): void {
	switch (target.kind) {
		case "global":
			emitGlobalWrite(builder, name, position, value, strict);
			return;
		case "moduleCell":
			if (target.mutable) {
				const spelling = builder.emit(
					Op.String,
					namePosition,
					builder.propertyName(name),
				);
				emitModuleCellStore(
					builder,
					Op.ModuleAssign,
					target.slot,
					target.readFlags.hoisted,
					position,
					[spelling, value],
				);
				return;
			}
			// A cell assignment still observes the TDZ before throwing for const.
			emitModuleNameRead(builder, target, name, namePosition, GlobalRead.strict, reject);
			break;
		case "family":
			if (target.immutable) break;
		// fall through
		case "moduleLexical":
			reject(namePosition, `unsupported assignment to module binding \`${name}\``);
			builder.emit(Op.Undefined, namePosition);
			return;
	}
	emitRuntime(builder, "assignConstant", position, []);
}

/** Deletes a sloppy unqualified name after dynamic resolution. Static bindings are undeletable. */
export function emitModuleNameDelete(
	builder: SsaBuilder,
	target: ModuleTarget,
	name: string,
	namePosition: number,
	position: number,
	script: boolean,
): number {
	if (target.kind !== "global") return builder.emit(Op.Boolean, position, 0);
	if (script)
		return emitRuntime(builder, "deleteGlobal", position, [
			builder.emit(Op.String, namePosition, builder.propertyName(name)),
		]);
	return emitRuntime(builder, "deleteProperty", position, [
		emitRuntime(builder, "globalObject", position, []),
		builder.emit(Op.String, namePosition, builder.propertyName(name)),
		builder.emit(Op.Boolean, position, 0),
	]);
}

const NUMBER_CALL = -1;
const BOOLEAN_CALL = -2;
const FIRST_BUILTIN_CALL = -3;

/**
 * Prepares a non-optional identifier call with no spreads, after lexical and dynamic
 * resolution. Emits any read required before the arguments. Pass the numeric result
 * to `emitPlainModuleCall` after evaluating all arguments in order. With `undefined`,
 * lower a normal callee read and invocation. With `null`, the callee was rejected;
 * emit an undefined placeholder at its position and skip the arguments.
 */
export function preparePlainModuleCall(
	builder: SsaBuilder,
	target: ModuleTarget,
	name: string,
	namePosition: number,
	arity: number,
	locked: boolean,
	reject: RejectName,
): number | null | undefined {
	if (target.kind === "family") {
		if (!target.early) {
			rejectLate(name, namePosition, reject);
			return null;
		}
		return localCallee(builder, target.family);
	}
	if (target.kind === "moduleCell" && !target.mutable && target.family !== undefined) {
		// The read throws until the const holds its function, and it holds no other.
		emitModuleNameRead(builder, target, name, namePosition, GlobalRead.strict, reject);
		return localCallee(builder, target.family);
	}
	if (target.kind !== "global" || !locked) return undefined;
	if (name === "Number") return NUMBER_CALL;
	if (name === "Boolean") return BOOLEAN_CALL;
	const builtin = builtinOf(GLOBAL_FUNCTIONS, name, arity);
	return builtin < 0 ? undefined : FIRST_BUILTIN_CALL - builtin;
}

/** Emits a prepared plain call using the same builder, after evaluation of the arguments. */
export function emitPlainModuleCall(
	builder: SsaBuilder,
	target: number,
	position: number,
	args: ReadonlyArray<number>,
): number {
	if (target >= 0) return emitCall(builder, Op.Call, target, position, args);
	if (target === NUMBER_CALL) {
		const first = args[0];
		return first === undefined
			? builder.number(0, position)
			: builder.emit(Op.ToNumber, position, first, 1);
	}
	if (target === BOOLEAN_CALL) {
		const first = args[0];
		return first === undefined
			? builder.emit(Op.Boolean, position, 0)
			: builder.emit(Op.Not, position, builder.emit(Op.Not, position, first));
	}
	return emitCall(builder, Op.BuiltinCall, FIRST_BUILTIN_CALL - target, position, args);
}

/** Attaches the statically resolved base to the loader returned by a call. */
export function emitCreatedRequire(
	builder: SsaBuilder,
	position: number,
	value: number,
	base: string,
): number {
	return emitRuntime(builder, "attachCreatedRequire", position, [
		value,
		builder.emit(Op.String, position, builder.propertyName(base)),
	]);
}
