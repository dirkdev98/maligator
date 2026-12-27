import type { Choices } from "./syntax.ts";

/** A node of a parsed program, by where it is in the text. */
export interface SyntaxSpan {
	readonly kind: string;
	/** The field of the node around it that has it. */
	readonly field: string;
	readonly start: number;
	readonly end: number;
	readonly children: ReadonlyArray<SyntaxSpan>;
}

/** Undefined for a text that doesn't parse. */
export type ReadSyntax = (text: string) => SyntaxSpan | undefined;

export function spansIn(root: SyntaxSpan): ReadonlyArray<SyntaxSpan> {
	const found = [root];
	for (const span of found) found.push(...span.children);
	return found;
}

const isStatement = ({ kind }: SyntaxSpan) =>
	(/Statement$|Declaration$/.test(kind) && !/^(?:Import|Export)/.test(kind)) ||
	kind === "StaticBlock";
const isExpression = ({ kind, field }: SyntaxSpan) =>
	(/Expression$|Literal$/.test(kind) || kind === "Identifier") &&
	![
		"id",
		"key",
		"params",
		"param",
		"label",
		"property",
		"meta",
		"local",
		"exported",
		"imported",
	].includes(field) &&
	!(
		field === "left" ||
		field === "argument" ||
		(field === "value" && kind === "FunctionExpression")
	);
const isInList = ({ field, kind }: SyntaxSpan) =>
	[
		"params",
		"arguments",
		"elements",
		"properties",
		"declarations",
		"cases",
		"specifiers",
		"expressions",
	].includes(field) ||
	(field === "body" && /Statement$|Declaration$|Definition$|StaticBlock$/.test(kind));
const isList = (span: SyntaxSpan) =>
	isStatement(span) && (span.field === "body" || span.field === "consequent");

function replaced(
	text: string,
	{ start, end }: { start: number; end: number },
	by: string,
) {
	return text.slice(0, start) + by + text.slice(end);
}

const NAMES = [
	"a",
	"b",
	"c",
	"f",
	"arguments",
	"eval",
	"undefined",
	"require",
	"module",
	"exports",
	"Array",
	"Object",
	"async",
	"let",
];

const STATEMENT_WRAPS: ReadonlyArray<(text: string) => string> = [
	(text) => `{ ${text} }`,
	(text) => `{ { ${text} } }`,
	(text) => `function f() { ${text} }`,
	(text) => `function f(a, b) { ${text} } f();`,
	(text) => `(function (a) { ${text} })();`,
	(text) => `((a) => { ${text} })();`,
	(text) => `(async () => { ${text} })();`,
	(text) => `(function* () { ${text} })();`,
	(text) => `if (a) { ${text} } else { b; }`,
	(text) => `for (;;) { ${text} break; }`,
	(text) => `for (let a of b) { ${text} }`,
	(text) => `for (var a in b) { ${text} }`,
	(text) => `while (a) { ${text} }`,
	(text) => `try { ${text} } catch (a) { b; }`,
	(text) => `try { a; } catch (b) { ${text} }`,
	(text) => `try { a; } finally { ${text} }`,
	(text) => `switch (a) { case b: ${text} default: a; }`,
	(text) => `with (a) { ${text} }`,
	(text) => `l: { ${text} }`,
	(text) => `class C { static { ${text} } }`,
	(text) => `class C { m(a) { ${text} } }`,
	(text) => `class C extends B { constructor() { ${text} super(); } }`,
	(text) => `({ m(a) { ${text} } });`,
	(text) => `const g = () => { ${text} };`,
];
const EXPRESSION_WRAPS: ReadonlyArray<(text: string) => string> = [
	(text) => `(() => ${text})`,
	(text) => `(() => ${text})()`,
	(text) => `(function () { return ${text}; })`,
	(text) => `(function a() { return ${text}; })()`,
	(text) => `(a, ${text})`,
	(text) => `(a = ${text})`,
	(text) => `(a ? ${text} : b)`,
	(text) => `(a && ${text})`,
	(text) => `(a ?? ${text})`,
	(text) => `[${text}][0]`,
	(text) => `({ p: ${text} }).p`,
	(text) => `f(${text})`,
	(text) => `a?.(${text})`,
	(text) => `(class { static p = ${text}; }).p`,
	(text) => `((b = ${text}) => b)()`,
	(text) => `(${text})`,
	(text) => `\`t\${${text}}\``,
];
const BINDING_WRAPS: ReadonlyArray<(name: string) => string> = [
	(name) => `[${name}]`,
	(name) => `{ ${name} }`,
	(name) => `{ ${name} = a }`,
	(name) => `[${name} = () => ${name}]`,
	(name) => `{ p: ${name}, ...b }`,
	(name) => `[, ...${name}]`,
];

/**
 * A program like `text` with one change to what its names mean or where its code stands. The
 * same text comes back if the change that was drawn has nothing to work on.
 */
export function mutate(text: string, read: ReadSyntax, choices: Choices): string {
	const root = read(text);
	if (root === undefined) return text;
	const spans = spansIn(root);
	const textOf = ({ start, end }: SyntaxSpan) => text.slice(start, end);
	const identifiers = spans.filter(({ kind }) => kind === "Identifier");
	const statements = spans.filter(isList);
	const expressions = spans.filter(isExpression);
	const oneOf = (options: ReadonlyArray<SyntaxSpan>) =>
		options.length === 0 ? undefined : choices.of(options);
	const rename = (names: ReadonlyMap<string, string>) => {
		let result = text;
		const seen = new Set<number>();
		for (const span of [...identifiers].sort((a, b) => b.start - a.start)) {
			const to = names.get(textOf(span));
			// The two nodes of a shorthand property are at one place.
			if (to === undefined || seen.has(span.start) || span.field === "property") continue;
			seen.add(span.start);
			result = replaced(result, span, to);
		}
		return result;
	};
	return choices.weighted<() => string>([
		[
			4,
			() => {
				const span = oneOf(identifiers);
				return span === undefined
					? text
					: rename(new Map([[textOf(span), choices.of(NAMES)]]));
			},
		],
		[
			3,
			() => {
				const span = oneOf(identifiers);
				const other = oneOf(identifiers);
				if (span === undefined || other === undefined) return text;
				return rename(
					new Map([
						[textOf(span), textOf(other)],
						[textOf(other), textOf(span)],
					]),
				);
			},
		],
		[
			4,
			() => {
				const span = oneOf(identifiers);
				const other = oneOf(identifiers);
				if (span === undefined || other === undefined) return text;
				return replaced(
					text,
					span,
					choices.chance(0.7) ? textOf(other) : choices.of(NAMES),
				);
			},
		],
		[
			5,
			() => {
				const span = oneOf(statements);
				return span === undefined
					? text
					: replaced(text, span, choices.of(STATEMENT_WRAPS)(textOf(span)));
			},
		],
		[
			4,
			() => {
				const span = oneOf(expressions);
				return span === undefined
					? text
					: replaced(text, span, choices.of(EXPRESSION_WRAPS)(textOf(span)));
			},
		],
		[
			4,
			() => {
				const span = oneOf(statements);
				const at = oneOf(statements);
				if (span === undefined || at === undefined) return text;
				if (at.start > span.start && at.end <= span.end) return text;
				const moved = textOf(span);
				const [first, second] = at.start < span.start ? [at, span] : [span, at];
				return first === at
					? `${text.slice(0, first.start)}${moved} ${text.slice(first.start, second.start)}${choices.chance(0.7) ? ";" : moved}${text.slice(second.end)}`
					: `${text.slice(0, first.start)};${text.slice(first.end, second.start)}${moved} ${text.slice(second.start)}`;
			},
		],
		[
			2,
			() => {
				const span = oneOf(expressions);
				const other = oneOf(expressions);
				return span === undefined || other === undefined
					? text
					: replaced(text, span, `(${textOf(other)})`);
			},
		],
		[
			2,
			() => {
				const span = oneOf(
					identifiers.filter(({ field }) => field === "id" || field === "params"),
				);
				return span === undefined
					? text
					: replaced(text, span, choices.of(BINDING_WRAPS)(textOf(span)));
			},
		],
		[
			2,
			() => {
				const span = oneOf(identifiers.filter(({ field }) => field === "params"));
				return span === undefined
					? text
					: replaced(
							text,
							span,
							`${textOf(span)} = ${textOf(oneOf(expressions) ?? span)}`,
						);
			},
		],
		[
			2,
			() => {
				const span = oneOf(spans.filter(({ kind }) => kind === "VariableDeclaration"));
				return span === undefined
					? text
					: replaced(
							text,
							span,
							textOf(span).replace(
								/^(?:var|let|const)\b/,
								choices.of(["var", "let", "const"]),
							),
						);
			},
		],
		[
			1,
			() => {
				const span = oneOf(statements);
				return span === undefined ? text : replaced(text, span, ";");
			},
		],
	])();
}

/**
 * The smallest program found for which `isKept` still holds, by taking nodes and then tokens
 * out until nothing more can go. `most` bounds how many programs it tries.
 */
export function reduceProgram(
	source: string,
	read: ReadSyntax,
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
	const reduceNodes = () => {
		let hasChanged = false;
		for (let index = 0; ; index++) {
			const root = read(text);
			if (root === undefined) return hasChanged;
			const spans = spansIn(root).filter((span) => span !== root);
			spans.sort((a, b) => b.end - b.start - (a.end - a.start) || a.start - b.start);
			const span = spans[index];
			if (span === undefined || tries >= most) return hasChanged;
			for (const next of smaller(text, span))
				if (attempt(next)) {
					hasChanged = true;
					index = Math.max(-1, index - 2);
					break;
				}
		}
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
	while (reduceNodes() || reduceTokens());
	const tidy = text.replace(/\s+/g, " ").trim();
	return attempt(tidy) ? tidy : text;
}

const TOKENS = /[\w$#]+|"[^"]*"|'[^']*'|`[^`$]*`|=>|\.\.\.|\?\.|[^\s\w]/g;

/** Texts in which the node is gone or has something smaller in its place. */
function* smaller(text: string, span: SyntaxSpan): Generator<string> {
	if (isInList(span)) {
		const after = /^\s*,/.exec(text.slice(span.end));
		const before = /,\s*$/.exec(text.slice(0, span.start));
		if (after)
			yield replaced(text, { start: span.start, end: span.end + after[0].length }, "");
		else if (before) yield replaced(text, { start: before.index, end: span.end }, "");
		yield replaced(text, span, "");
	}
	const inside = spansIn(span).slice(1);
	if (isStatement(span)) {
		yield replaced(text, span, ";");
		if (inside.length > 0) {
			// What the statement has in its blocks can often stand without them.
			const own = inside.filter(isStatement);
			for (const each of own.slice(0, 6)) {
				const body = text.slice(each.start, each.end);
				yield replaced(text, span, body);
				if (each.kind === "BlockStatement") yield replaced(text, span, body.slice(1, -1));
			}
			for (const each of inside.filter(isExpression).slice(0, 4))
				yield replaced(text, span, `(${text.slice(each.start, each.end)});`);
		}
		return;
	}
	if (!isExpression(span) && span.field !== "init" && span.field !== "right") return;
	if (span.kind !== "Identifier")
		for (const simple of ["a", "0"]) yield replaced(text, span, simple);
	for (const each of inside.filter(isExpression).slice(0, 6)) {
		yield replaced(text, span, text.slice(each.start, each.end));
		yield replaced(text, span, `(${text.slice(each.start, each.end)})`);
	}
}
