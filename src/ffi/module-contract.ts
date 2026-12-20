// The names generated `maligator:ffi/<name>` modules and their C adapters agree on.
// The CLI loads the adapter generator before it decides whether to compile at all, so
// this contract stays outside src/compiler: a rejected build must not load compiler
// code, and the bootstrap import audit holds it to that.
export const FFI_NATIVE_LINK_REQUIRED =
	"FFI libraries require native executable output with a production linker";

/** A library name or undefined for a source module. */
export function ffiModuleName(id: string): string | undefined {
	return /^maligator:ffi\/([a-z][a-z0-9_]*)$/.exec(id)?.[1];
}

/** The C entry that materializes a generated module's export in the current VM. */
export function ffiExportSymbol(library: string, index: number): string {
	return `mal_ffi_export_${library}_${index}`;
}
