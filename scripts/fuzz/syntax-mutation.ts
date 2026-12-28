interface Span {
	readonly start: number;
	readonly end: number;
}

/**
 * What can be a statement of `text`, by its brackets and semicolons only. Who takes one out sees
 * whether a program is left, so a wrong one costs no more than a try.
 */
export function statementSpans(text: string): ReadonlyArray<Span> {
	const spans: Array<Span> = [];
	/** Per open bracket, and before those for the program: where the next statement in it starts. */
	const starts = [0];
	for (const { 0: token, index } of text.matchAll(TOKENS)) {
		const end = index + token.length;
		if ("([{".includes(token)) starts.push(end);
		else if (")]}".includes(token)) {
			const start = starts.length > 1 ? starts.pop()! : 0;
			if (start < index) spans.push({ start, end: index });
		}
		if (token !== ";" && token !== "}") continue;
		spans.push({ start: starts.at(-1)!, end });
		starts[starts.length - 1] = end;
	}
	return spans;
}

function replaced(
	text: string,
	{ start, end }: { start: number; end: number },
	by: string,
) {
	return text.slice(0, start) + by + text.slice(end);
}

/**
 * The smallest program found for which `isKept` still holds, by taking statements and then tokens
 * out until nothing more can go. `most` bounds how many programs it tries.
 */
export function reduceProgram(
	source: string,
	read: (text: string) => ReadonlyArray<Span>,
	isKept: (text: string) => boolean,
	most = 3000,
): string {
	let text = source;
	let tries = 0;
	const tried = new Set([source]);
	const attempt = (next: string) => {
		if (next.length > text.length || tried.has(next) || tries >= most) return false;
		tried.add(next);
		tries++;
		if (!isKept(next)) return false;
		text = next;
		return true;
	};
	const reduceStatements = () => {
		const spans = [...read(text)].sort(
			(a, b) => b.end - b.start - (a.end - a.start) || a.start - b.start,
		);
		for (const span of spans) {
			if (tries >= most) break;
			if (attempt(replaced(text, span, "")) || attempt(replaced(text, span, ";")))
				return true;
		}
		return false;
	};
	const reduceTokens = () => {
		let hasChanged = false;
		for (const width of [8, 4, 2, 1])
			for (let index = 0; ; index++) {
				const tokens = [...text.matchAll(TOKENS)];
				if (index >= tokens.length || tries >= most) break;
				const first = tokens[index]!;
				const last = tokens[Math.min(index + width, tokens.length) - 1]!;
				const next = text.slice(0, first.index) + text.slice(last.index + last[0].length);
				if (attempt(next)) {
					hasChanged = true;
					index--;
				}
			}
		return hasChanged;
	};
	while (reduceStatements() || reduceTokens());
	const tidy = text.replace(/\s+/g, " ").trim();
	return attempt(tidy) ? tidy : text;
}

const TOKENS = /[\w$#]+|"[^"]*"|'[^']*'|`[^`$]*`|=>|\.\.\.|\?\.|[^\s\w]/g;
