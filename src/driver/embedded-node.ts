import type { EmbeddedFile } from "maligator:assets";

/**
 * What a compiled driver embeds from the checkout it was built from, bound per host
 * through the package's `#driver/embedded` import. The driver on Node runs from that
 * checkout and reads it instead, so it embeds nothing.
 */
export const embeddedCompilerIdentity: string | undefined = undefined;

export function embeddedLibrarySource(_file: string): EmbeddedFile | undefined {
	return undefined;
}
