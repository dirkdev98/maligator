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
