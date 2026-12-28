import type { FrontendProfile } from "./frontend-profile.ts";

export function isLineTerminator(code: number): boolean {
	return code === 0x0a || code === 0x0d || code === 0x2028 || code === 0x2029;
}

/** Where each line of `text` starts, by ECMAScript's line terminators, as V8 counts lines. */
export function lineStarts(text: string): Int32Array {
	const starts = [0];
	const { length } = text;
	for (let at = 0; at < length; at++) {
		const code = text.charCodeAt(at);
		if ((code > 0x0d && code < 0x2028) || !isLineTerminator(code)) continue;
		if (code === 0x0d && text.charCodeAt(at + 1) === 0x0a) at++;
		starts.push(at + 1);
	}
	return Int32Array.from(starts);
}

const ESCAPE =
	/\\(?:u\{([\da-f]+)\}|u([\da-f]{4})|x([\da-f]{2})|([0-3]?[0-7]{1,2})|(\r\n|[^]))/giu;

/** The `words` that names or string literals in `text` may spell, also through escapes. */
export function spelledIn(
	text: string,
	words: Iterable<string>,
	frontend: FrontendProfile | undefined,
	cause: string,
): ReadonlySet<string> {
	const found = new Set<string>();
	const missing = [...words].filter((word) => {
		frontend?.screen(cause, text);
		if (!text.includes(word)) return true;
		found.add(word);
		return false;
	});
	if (missing.length === 0) return found;
	frontend?.screen(cause, text);
	if (!text.includes("\\")) return found;
	frontend?.screen("escape-decode", text);
	const decoded = withoutEscapes(text);
	for (const word of missing) {
		frontend?.screen(cause, decoded);
		if (decoded.includes(word)) found.add(word);
	}
	return found;
}

/** The `text` of a program with what each escape in its names and strings stands for. */
export function withoutEscapes(text: string): string {
	return text.replace(
		ESCAPE,
		(
			_,
			braced: string | undefined,
			unicode: string | undefined,
			hex: string | undefined,
			octal: string | undefined,
			other: string,
		) => {
			const digits = braced ?? unicode ?? hex;
			if (digits === undefined && octal === undefined)
				return isLineTerminator(other.charCodeAt(0)) ? "" : other;
			const code = digits === undefined ? parseInt(octal!, 8) : parseInt(digits, 16);
			// A tagged template may hold an escape that is no code point.
			return code <= 0x10ffff ? String.fromCodePoint(code) : "";
		},
	);
}
