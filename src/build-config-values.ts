import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { BuildConfigError } from "./build-config-error.ts";
import type { MaligatorBuildConfig, MaligatorFfiLibrary } from "./public-api.d.ts";

/**
 * An entry native code calls instead of the function object: the C symbol takes the
 * VM and `arity` boxed arguments and returns the result, leaving a throw pending.
 */
export interface FfiDirectEntry {
	readonly symbol: string;
	readonly arity: number;
	/** Argument conversion or a reachable C callback can enter JavaScript. */
	readonly callsUserCode: boolean;
	/** A typed scalar sibling; callers must prove every input conversion. */
	readonly scalar?: FfiScalarEntry;
	/** The result every normal completion produces, when it is a primitive. */
	readonly result?: FfiDirectResult;
	/**
	 * Struct arguments, which the binding reads before the C call and never keeps, with
	 * the struct's field names in order. A caller may lend storage it reuses afterwards.
	 */
	readonly borrows?: ReadonlyArray<FfiDirectBorrow>;
	/**
	 * For a struct result, its field names in order: the binding also has an entry, named
	 * by `ffiIntoSymbol`, that writes the fields into a compiled caller's stack object
	 * instead of creating the object. It takes the arguments, then the stack object and
	 * its field slots.
	 */
	readonly into?: { readonly fields: ReadonlyArray<string> };
}

export type FfiScalarValue =
	| { readonly kind: "integer"; readonly bits: number; readonly signed: boolean }
	| { readonly kind: "number" }
	| { readonly kind: "boolean" };

/** The numeric typed array a C pointer parameter lends its elements from. */
export type FfiViewArray =
	| "Int8Array"
	| "Uint8Array"
	| "Int16Array"
	| "Uint16Array"
	| "Int32Array"
	| "Uint32Array"
	| "BigInt64Array"
	| "BigUint64Array"
	| "Float32Array"
	| "Float64Array";

/**
 * A typed array whose storage the scalar entry receives as its data pointer and
 * element count. Callers check the view where they call and take the checked entry
 * for anything else, such as a detached, resizable or misaligned view.
 */
export type FfiScalarView = {
	readonly kind: "view";
	readonly array: FfiViewArray;
	/** C may write the elements, so an immutable buffer takes the checked entry. */
	readonly writable: boolean;
	/** An earlier view parameter whose C count this view shares; their lengths must match. */
	readonly sameLength?: number;
};

export type FfiScalarParameter = FfiScalarValue | FfiScalarView;

export interface FfiScalarEntry {
	readonly symbol: string;
	readonly parameters: ReadonlyArray<FfiScalarParameter>;
	readonly result: FfiScalarValue | { readonly kind: "undefined" };
}

/** The scalar sibling keeps the checked entry's import identity. */
export function ffiScalarSymbol(directSymbol: string): string {
	return directSymbol.replace(/^mal_ffi_direct/, "mal_ffi_scalar");
}

export function ffiScalarCType(type: FfiScalarEntry["result"]): string {
	switch (type.kind) {
		case "undefined":
			return "void";
		case "boolean":
			return "bool";
		case "number":
			return "double";
		case "integer":
			return type.signed ? "int32_t" : "uint32_t";
	}
}

/** The entry of a binding that writes a struct result into a caller's stack object. */
export function ffiIntoSymbol(directSymbol: string): string {
	return directSymbol.replace(/^mal_ffi_direct/, "mal_ffi_into");
}

export interface FfiDirectBorrow {
	readonly argument: number;
	readonly fields: ReadonlyArray<string>;
}

/** A binding's primitive result; integers come from a C type, so their range is exact. */
export type FfiDirectResult =
	| { readonly kind: "integer"; readonly minimum: number; readonly maximum: number }
	| { readonly kind: "number" }
	| { readonly kind: "boolean" }
	| { readonly kind: "bigint" }
	| { readonly kind: "undefined" };

/** The host module a configured C library provides as `maligator:ffi/<name>`. */
export interface FfiModule {
	readonly id: string;
	readonly exports: ReadonlyArray<string>;
	readonly installer: string;
	/** Direct entries of the function exports, by export name. */
	readonly direct: Readonly<Record<string, FfiDirectEntry>>;
	readonly callbacks?: FfiCallbackReach;
}

/**
 * Present when a configured library binds a callback, which lets any native call
 * reenter JavaScript. A program whose closed source imports none of `exports`, in
 * any library, can register no callback and calls through `withoutCallbacks`.
 */
export interface FfiCallbackReach {
	readonly exports: ReadonlyArray<string>;
	readonly withoutCallbacks: Readonly<Record<string, FfiDirectEntry>>;
}

export type EvalPolicy = false | "compile-check" | true;

export function assertEvalRegexp(policy: EvalPolicy, regexp: boolean): void {
	if (policy === true && !regexp) {
		throw new BuildConfigError(
			"The embedded compiler runs in the application's isolate and needs the RegExp engine. " +
				'With `engine.regexp: false`, set `engine.eval` to `false` or `"compile-check"`.',
		);
	}
}

export interface ResolvedBuildConfig {
	entry: string | undefined;
	outputName: string | undefined;
	modules: { aliases: Record<string, string>; conditions: Array<string> };
	engine: {
		primordials: "locked" | "mutable";
		eval: EvalPolicy;
		realms: boolean;
		regexp: boolean;
		temporal: boolean;
		intl: { enabled: boolean; features: Array<string>; languages: Array<string> };
	};
	ffi: Record<string, MaligatorFfiLibrary>;
	/** Derived from the libraries' headers before compilation; empty until then. */
	ffiModules: ReadonlyArray<FfiModule>;
}

/**
 * Package `exports` conditions a server program resolves with, besides `import` or
 * `require` for the edge and the always-matching `default`. Never `browser`.
 */
export const DEFAULT_EXPORT_CONDITIONS: ReadonlyArray<string> = ["maligator", "node"];

/**
 * The module of `defineBuild` and `defineLibrary`. Every program resolves it to the
 * compiler's own copy, so a config compiles whether or not `node_modules` holds it.
 */
export const HELPER_MODULE = "@maligator/cli";

/** `modules.aliases` with each target that names a file as an absolute path. */
export function projectAliases(
	{ modules }: Pick<ResolvedBuildConfig, "modules">,
	projectRoot: string,
): Record<string, string> {
	return Object.fromEntries(
		Object.entries(modules.aliases).map(([specifier, target]) => [
			specifier,
			target.startsWith("file:")
				? fileURLToPath(target)
				: /^(?:\.{1,2}(?:\/|$)|\/)/.test(target)
					? path.resolve(projectRoot, target)
					: target,
		]),
	);
}

/** Apply defaults over a validated config. Absent fields take the product default. */
export function resolveBuildConfig(config: MaligatorBuildConfig): ResolvedBuildConfig {
	const evalPolicy = config.engine?.eval ?? false;
	const regexp = config.engine?.regexp ?? true;
	assertEvalRegexp(evalPolicy, regexp);
	return {
		entry: config.entry,
		outputName: config.outputName,
		modules: {
			aliases: { ...(config.modules?.aliases ?? {}) },
			conditions: [...(config.modules?.conditions ?? DEFAULT_EXPORT_CONDITIONS)],
		},
		engine: {
			primordials: config.engine?.primordials ?? "locked",
			eval: evalPolicy,
			realms: config.engine?.realms ?? false,
			regexp,
			// Temporal carries calendar and time-zone data, so product builds opt in.
			temporal: config.engine?.temporal ?? false,
			intl: {
				enabled: config.engine?.intl?.enabled ?? false,
				features: config.engine?.intl?.features ?? [],
				languages: config.engine?.intl?.languages ?? [],
			},
		},
		ffi: { ...(config.ffi ?? {}) },
		ffiModules: [],
	};
}
