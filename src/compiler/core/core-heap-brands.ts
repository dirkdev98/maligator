import { NUMERIC_TYPED_ARRAY_KINDS } from "../shared/compiler-instruction.ts";
import type { CompilerNumericTypedArrayKind } from "../shared/compiler-instruction.ts";

export type CoreNumericTypedArrayKind = CompilerNumericTypedArrayKind;
export type CoreExactCollectionBrand = "Map" | "Set" | "WeakMap" | "WeakSet";
export type CoreExactHeapBrand =
	| CoreNumericTypedArrayKind
	| CoreExactCollectionBrand
	| "Array";

// Null has no normal result yet; undefined has no brand constraint.
export type CoreHeapBrandState = CoreExactHeapBrand | null | undefined;

const numericTypedArrayKindNames: ReadonlySet<string> = new Set(
	NUMERIC_TYPED_ARRAY_KINDS,
);

export function coreNumericTypedArrayKind(
	value: unknown,
): CoreNumericTypedArrayKind | undefined {
	return typeof value === "string" && numericTypedArrayKindNames.has(value)
		? (value as CoreNumericTypedArrayKind)
		: undefined;
}

export function coreExactCollectionBrand(
	value: unknown,
): CoreExactCollectionBrand | undefined {
	return value === "Map" || value === "Set" || value === "WeakMap" || value === "WeakSet"
		? value
		: undefined;
}

export function coreExactHeapBrand(value: unknown): CoreExactHeapBrand | undefined {
	return value === "Array"
		? value
		: (coreExactCollectionBrand(value) ?? coreNumericTypedArrayKind(value));
}

export function joinCoreHeapBrands(
	left: CoreHeapBrandState,
	right: CoreHeapBrandState,
): CoreHeapBrandState {
	return left === null ? right : right === null || left === right ? left : undefined;
}
