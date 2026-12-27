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
