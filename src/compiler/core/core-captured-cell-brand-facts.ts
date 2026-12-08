import type { CoreExactHeapBrand } from "./core-heap-brands.ts";
import type { CoreProgram } from "./core-store.ts";

const installed = new WeakMap<CoreProgram, ReadonlyMap<string, CoreExactHeapBrand>>();

// Like global slot brands, these are installed before any analysis that reads them is cached.
export function installCoreCapturedCellBrands(
	program: CoreProgram,
	brands: ReadonlyMap<string, CoreExactHeapBrand>,
): void {
	installed.set(program, brands);
}

/** Brands keyed `owner:index` of the captured cells every store fills with that brand. */
export function coreCapturedCellBrands(
	program: CoreProgram,
): ReadonlyMap<string, CoreExactHeapBrand> | undefined {
	return installed.get(program);
}
