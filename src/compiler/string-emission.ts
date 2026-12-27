import { Op } from "./ir.ts";
import { emitRuntime } from "./ssa.ts";
import type { SsaBuilder } from "./ssa.ts";

/** Preserves UTF-16 code units through the UTF-8 property-name table. */
export function emitString(builder: SsaBuilder, text: string, position: number): number {
	if (text.isWellFormed())
		return builder.emit(Op.String, position, builder.propertyName(text));
	// The site name table is UTF-8. Encode each UTF-16 unit separately so an
	// unpaired surrogate survives the trip through a native or portable image.
	let hex = "";
	for (let index = 0; index < text.length; index++)
		hex += text.charCodeAt(index).toString(16).padStart(4, "0");
	return emitRuntime(builder, "stringCodeUnits", position, [
		builder.emit(Op.String, position, builder.propertyName(hex)),
	]);
}
