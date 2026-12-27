import { Op } from "../ir.ts";
import { emitRuntime } from "../ssa.ts";
import type { SsaBuilder } from "../ssa.ts";

export function emitString(builder: SsaBuilder, text: string, position: number): number {
	if (text.isWellFormed())
		return builder.emit(Op.String, position, builder.propertyName(text));
	const hex = builder.propertyName(codeUnits(text));
	return emitRuntime(builder, "stringCodeUnits", position, [
		builder.emit(Op.String, position, hex),
	]);
}

/**
 * The code units of `text` in hexadecimal. Names reach an image as UTF-8, which has no place
 * for an unpaired surrogate.
 */
function codeUnits(text: string): string {
	let hex = "";
	for (let index = 0; index < text.length; index++)
		hex += text.charCodeAt(index).toString(16).padStart(4, "0");
	return hex;
}
