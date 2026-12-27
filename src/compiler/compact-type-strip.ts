import type { FrontendProfile } from "./frontend-profile.ts";

/**
 * Erase types in place: every type span becomes spaces, so the result has the
 * same UTF-16 length, line breaks, and column positions as the input and needs no
 * source map. Throws on syntax outside the strip-only contract.
 */
export function stripCompactTypes(
	source: string,
	filePath = "<typescript>",
	profile?: FrontendProfile,
): string {
	return stripTypes(source, filePath, profile, "type-erasure");
}

function stripTypes(
	source: string,
	filePath: string,
	profile: FrontendProfile | undefined,
	cause: string,
): string {
	const entry = profile?.grammar(cause, "type-erasure", source);
	const nestedBefore = profile?.erasureMs;
	let output: Uint16Array;
	try {
		output = recognizeTypes(source, filePath, profile);
	} finally {
		// Nested namespaces recognize and render within their parent's recognition.
		if (entry) {
			profile!.endGrammar(entry);
			entry.ms -= profile!.erasureMs - nestedBefore!;
			profile!.recognized(entry.bytes, entry.ms);
		}
	}
	const renderStart = profile?.now();
	const result = renderOutput(source, output);
	if (profile) profile.rendered(entry!.bytes, result, profile.now() - renderStart!);
	return result;
}

function recognizeTypes(
	source: string,
	filePath: string,
	profile: FrontendProfile | undefined,
): Uint16Array {
	const code = scanSyntax(source, filePath);
	const output = new Uint16Array(source.length);

	blankAmbientDeclarations(source, code, output, filePath);
	blankTypeOnlyNamespaces(source, code, output, filePath, profile);
	maskErased(source, code, output);
	rejectUnsupported(source, code, filePath);
	blankTopLevelTypeDeclarations(source, code, output, filePath);
	maskErased(source, code, output);
	blankInlineTypeSpecifiers(source, code, output, filePath);
	blankClassSyntax(source, code, output, filePath);
	blankGenericSyntax(source, code, output, filePath);
	blankVariableAnnotations(source, code, output, filePath);
	blankFunctionAnnotations(source, code, output, filePath);
	blankCatchAnnotations(source, code, output, filePath);
	blankMethodAnnotations(source, code, output, filePath);
	blankArrowAnnotations(source, code, output, filePath);
	blankTypeAssertions(source, code, output, filePath);
	blankNonNullAssertions(source, code, output);
	rejectAngleBracketAssertions(source, code, output, filePath);

	return output;
}

interface Word {
	text: string;
	start: number;
	end: number;
}

interface IndexedWord extends Word {
	index: number;
}

const syntaxKeywords = new Set([
	"declare",
	"namespace",
	"module",
	"enum",
	"import",
	"export",
	"type",
	"interface",
	"class",
	"function",
	"const",
	"let",
	"var",
	"catch",
	"as",
	"satisfies",
]);

const maxKeywordLength = new Uint8Array(128);
for (const keyword of syntaxKeywords) {
	const first = keyword.charCodeAt(0);
	maxKeywordLength[first] = Math.max(maxKeywordLength[first]!, keyword.length);
}

/** Whole erased declarations are trivia for the passes that follow them. */
function maskErased(source: string, code: CodeMask, output: Uint16Array): void {
	if (code.declarations.length === 0) return;
	for (let span = 0; span < code.declarations.length; span += 2) {
		const end = code.declarations[span + 1]!;
		for (let i = code.declarations[span]!; i < end; i++) {
			const unit = output[i]!;
			if (unit !== 0 && unit !== source.charCodeAt(i)) code.live[i] = masked;
		}
	}
	code.declarations.length = 0;
	code.anglePairs = undefined;
}

function renderOutput(source: string, output: Uint16Array): string {
	let result = "";
	let copied = 0;
	for (let i = 0; i < output.length;) {
		const unit = output[i]!;
		if (unit === 0) {
			i++;
			continue;
		}
		result += source.slice(copied, i);
		let end = i + 1;
		while (output[end] === unit) end++;
		result += String.fromCharCode(unit).repeat(end - i);
		i = end;
		copied = end;
	}
	return result + source.slice(copied);
}

const regexPrefixWords = new Set([
	"await",
	"case",
	"delete",
	"do",
	"else",
	"in",
	"instanceof",
	"new",
	"of",
	"return",
	"throw",
	"typeof",
	"void",
	"yield",
]);

const controlWords = new Set(["if", "for", "while", "switch", "catch", "with"]);

const methodModifiers = new Set(["async", "get", "set"]);

const expressionPrefixWords = new Set([
	"await",
	"case",
	"class",
	"const",
	"delete",
	"do",
	"else",
	"export",
	"function",
	"import",
	"in",
	"instanceof",
	"let",
	"new",
	"return",
	"throw",
	"typeof",
	"var",
	"void",
	"yield",
]);

const nonGenericTypeWords = new Set([
	"any",
	"bigint",
	"boolean",
	"never",
	"null",
	"number",
	"object",
	"string",
	"symbol",
	"this",
	"undefined",
	"unknown",
	"void",
]);

export class TypeScriptStripError extends SyntaxError {
	readonly offset: number;
	readonly unsupported: boolean;

	constructor(message: string, offset: number, unsupported: boolean) {
		super(message);
		this.offset = offset;
		this.unsupported = unsupported;
	}
}

function fail(filePath: string, offset: number, syntax: string): never {
	throw new TypeScriptStripError(
		`invalid TypeScript, ${syntax} in ${filePath} at offset ${offset}`,
		offset,
		false,
	);
}

function unsupported(offset: number, syntax: string): never {
	throw new TypeScriptStripError(
		`TypeScript ${syntax} is not supported in strip-only mode`,
		offset,
		true,
	);
}

const nonAsciiIdentifierStart = /^[\p{ID_Start}\uD800-\uDFFF]$/u;
const nonAsciiIdentifierPart = /^[\p{ID_Continue}\uD800-\uDFFF]$/u;

/**
 * Identifier characters, judged per UTF-16 code unit: both halves of a
 * surrogate pair count. Outside literals and comments, a backslash only begins
 * a Unicode escape inside an identifier.
 */
const identifierStart = 1;
const identifierDigit = 2;
const asciiIdentifiers = new Uint8Array(128);
asciiIdentifiers.fill(identifierStart, 65, 91);
asciiIdentifiers.fill(identifierStart, 97, 123);
asciiIdentifiers.fill(identifierDigit, 48, 58);
asciiIdentifiers[36] = identifierStart; // $
asciiIdentifiers[92] = identifierStart; // backslash
asciiIdentifiers[95] = identifierStart; // _

function isIdentifierStartAt(
	source: string,
	i: number,
	unit = source.charCodeAt(i),
): boolean {
	return unit < 0x80
		? asciiIdentifiers[unit] === identifierStart
		: isIdentifierStart(source[i]);
}

function isIdentifierPartAt(source: string, i: number): boolean {
	const unit = source.charCodeAt(i);
	return unit < 0x80 ? asciiIdentifiers[unit] !== 0 : isIdentifierPart(source[i]);
}

function isIdentifierStart(char: string | undefined): boolean {
	if (char === undefined) return false;
	const unit = char.charCodeAt(0);
	return unit < 0x80
		? asciiIdentifiers[unit] === identifierStart
		: nonAsciiIdentifierStart.test(char);
}

function isIdentifierPart(char: string | undefined): boolean {
	if (char === undefined) return false;
	const unit = char.charCodeAt(0);
	if (unit < 0x80) return asciiIdentifiers[unit] !== 0;
	return char === "\u200C" || char === "\u200D" || nonAsciiIdentifierPart.test(char);
}

const masked = 0;
const whitespace = 1;
const token = 2;

interface CodeMask {
	// Keep every word's offsets so declaration lookahead can skip erased words.
	// Only the words that can start a syntax scan need text and a record.
	readonly wordRanges: Array<number>;
	readonly syntaxWords: Array<IndexedWord>;
	readonly live: Uint8Array;
	readonly templateEnds: Map<number, number>;
	readonly declarations: Array<number>;
	// These indexes keep their original offsets when a declaration becomes trivia.
	readonly angleSites: Array<number>;
	readonly delimiters: Array<number>;
	readonly lessThan: Array<number>;
	/** A generic arrow can move its opening parenthesis onto the `<`. */
	readonly methodOpens: Array<number>;
	readonly arrows: Array<number>;
	readonly bangs: Array<number>;
	readonly decorators: Array<number>;
	anglePairs: Map<number, number> | undefined;
}

const slash = 0x2f;
const asterisk = 0x2a;
const backslash = 0x5c;
const doubleQuote = 0x22;
const singleQuote = 0x27;
const backtick = 0x60;
const dollar = 0x24;
const openBrace = 0x7b;
const closeBrace = 0x7d;

function scanSyntax(source: string, filePath: string): CodeMask {
	const live = new Uint8Array(source.length);
	const code: CodeMask = {
		wordRanges: [],
		syntaxWords: [],
		live,
		templateEnds: new Map(),
		declarations: [],
		angleSites: [],
		delimiters: [],
		lessThan: [],
		methodOpens: [],
		arrows: [],
		bangs: [],
		decorators: [],
		anglePairs: undefined,
	};
	const markComment = (start: number): number => {
		let i = start + 2;
		if (source.charCodeAt(start + 1) === slash) {
			while (i < source.length && !isLineBreakUnit(source.charCodeAt(i))) i++;
			return i;
		}
		while (
			i < source.length &&
			!(source.charCodeAt(i) === asterisk && source.charCodeAt(i + 1) === slash)
		) {
			i++;
		}
		if (i >= source.length) fail(filePath, start, "unterminated block comments");
		return i + 2;
	};
	const markQuoted = (start: number): number => {
		const quote = source.charCodeAt(start);
		let i = start;
		// Keep the opening quote visible to the syntax scanners while masking the
		// literal body. Type positions may consist entirely of literal types (for
		// example `role: "admin" | "teacher"`), so treating the whole token as
		// trivia made annotation scanners report an empty type.
		live[i++] = token;
		while (i < source.length) {
			const unit = source.charCodeAt(i);
			if (unit === backslash) {
				i += 2;
				continue;
			}
			i++;
			if (unit === quote) return i;
		}
		fail(filePath, start, "unterminated strings");
	};
	const canStartRegex = (position: number, controlClose: number): boolean => {
		let rawPrevious = position - 1;
		while (
			rawPrevious >= 0 &&
			(source[rawPrevious] === " " ||
				source[rawPrevious] === "\t" ||
				source[rawPrevious] === "\n" ||
				source[rawPrevious] === "\r")
		)
			rawPrevious--;
		if (
			rawPrevious >= 0 &&
			!live[rawPrevious] &&
			(source[rawPrevious] === '"' ||
				source[rawPrevious] === "'" ||
				source[rawPrevious] === "`")
		)
			return false;
		const previous = previousCodeIndex(code, position - 1);
		if (previous < 0) return true;
		if (source[previous] === ")") return previous === controlClose;
		if (source[previous] === ">") {
			const open = openAngleBefore(source, code, previous);
			if (
				open >= 0 &&
				(insideAssertionType(source, code, open) ||
					expressionTypeArguments(source, code, open, previous))
			)
				return false;
		}
		// A postfix `!` is a non-null assertion, so `value! / 2` divides.
		if (source[previous] === "!") {
			let operand = previous;
			while (source[operand] === "!") operand = previousCodeIndex(code, operand - 1);
			const word = wordAtPreviousCode(source, code, operand + 1);
			return !(
				(source[operand] === ")" && operand !== controlClose) ||
				source[operand] === "]" ||
				(isIdentifierPart(source[operand]) &&
					(word === undefined || !regexPrefixWords.has(word.text)))
			);
		}
		if ("([{=,:;!?&|+-*%^~<>".includes(source[previous]!)) return true;
		const previousWord = wordAtPreviousCode(source, code, position);
		if (previousWord === undefined || !regexPrefixWords.has(previousWord.text)) {
			return false;
		}
		const beforePrevious = wordAtPreviousCode(source, code, previousWord.start);
		return beforePrevious?.text !== "as" && beforePrevious?.text !== "satisfies";
	};
	const markRegex = (start: number): number => {
		let i = start + 1;
		let inClass = false;
		while (i < source.length) {
			const unit = source.charCodeAt(i);
			if (unit === backslash) {
				i += 2;
				continue;
			}
			if (unit === 91 /* '[' */) inClass = true;
			else if (unit === 93 /* ']' */) inClass = false;
			else if (unit === slash && !inClass) {
				i++;
				while (i < source.length && isIdentifierPartAt(source, i)) i++;
				return i;
			}
			if (unit === 10 /* '\n' */ || unit === 13 /* '\r' */)
				fail(filePath, start, "unterminated regular expressions");
			i++;
		}
		fail(filePath, start, "unterminated regular expressions");
	};
	function markTemplate(start: number): number {
		let i = start;
		live[i++] = token;
		while (i < source.length) {
			const unit = source.charCodeAt(i);
			if (unit === backslash) {
				i += 2;
				continue;
			}
			if (unit === backtick) {
				code.templateEnds.set(start, i + 1);
				return i + 1;
			}
			if (unit === dollar && source.charCodeAt(i + 1) === openBrace) {
				live[i++] = token;
				live[i++] = token;
				code.wordRanges.push(i - 2, i - 1);
				indexPunctuation(code, source, i - 1, openBrace);
				i = scanCode(i, true);
				continue;
			}
			i++;
		}
		fail(filePath, start, "unterminated templates");
	}
	function scanCode(start: number, templateExpression: boolean): number {
		let depth = 1;
		const parens: Array<boolean> = [];
		let controlClose = -1;
		let i = start;
		while (i < source.length) {
			const unit = source.charCodeAt(i);
			if (unit === 32 || (unit >= 9 && unit <= 13)) {
				live[i++] = whitespace;
				continue;
			}
			if (unit === slash) {
				const next = source.charCodeAt(i + 1);
				if (next === slash || next === asterisk) {
					i = markComment(i);
					continue;
				}
				if (canStartRegex(i, controlClose)) {
					i = markRegex(i);
					continue;
				}
			} else if (unit === doubleQuote || unit === singleQuote) {
				i = markQuoted(i);
				continue;
			} else if (unit === backtick) {
				i = markTemplate(i);
				continue;
			} else if (isIdentifierStartAt(source, i, unit)) {
				const wordStart = i;
				live[i++] = token;
				while (i < source.length && isIdentifierPartAt(source, i)) live[i++] = token;
				const length = i - wordStart;
				if (length <= maxKeywordLength[unit]!) {
					const text = source.slice(wordStart, i);
					if (syntaxKeywords.has(text))
						code.syntaxWords.push({
							text,
							start: wordStart,
							end: i,
							index: code.wordRanges.length,
						});
				}
				code.wordRanges.push(wordStart, i);
				continue;
			}
			if (unit === 40) parens.push(opensControlHead(source, code, i));
			if (unit === 41 && parens.pop()) controlClose = i;
			live[i] = unit >= 0x80 && isWhitespaceUnit(unit) ? whitespace : token;
			indexPunctuation(code, source, i++, unit);
			if (templateExpression) {
				if (unit === openBrace) depth++;
				else if (unit === closeBrace && --depth === 0) return i;
			}
		}
		if (templateExpression) fail(filePath, start, "unterminated template expressions");
		return i;
	}

	let start = 0;
	if (source.startsWith("#!")) {
		while (start < source.length && !isLineBreakUnit(source.charCodeAt(start))) start++;
	}
	scanCode(start, false);
	return code;
}

function opensControlHead(source: string, code: CodeMask, open: number): boolean {
	let word = wordAtPreviousCode(source, code, open);
	if (word?.text === "await") {
		word = wordAtPreviousCode(source, code, word.start);
		if (word?.text !== "for") return false;
	}
	if (word === undefined || !controlWords.has(word.text)) return false;
	const before = source[previousCodeIndex(code, word.start - 1)];
	return before !== "." && before !== "#";
}

/** Before scanning finishes, angle pairing must stay within the scanned prefix. */
function openAngleBefore(source: string, code: CodeMask, close: number): number {
	let angles = 0;
	let brackets = 0;
	for (let i = close; i >= 0; i--) {
		if (!code.live[i]) continue;
		const char = source[i]!;
		if (brackets === 0 && char === ">" && source[i - 1] !== "=") angles++;
		else if (brackets === 0 && char === "<" && --angles === 0) {
			return i;
		} else if (char === ")" || char === "]" || char === "}") brackets++;
		else if (char === "(" || char === "[" || char === "{") {
			if (--brackets < 0) return -1;
		} else if (
			brackets === 0 &&
			(char === ";" || (char === "=" && source[i + 1] !== ">"))
		)
			return -1;
	}
	return -1;
}

/** An assertion type also ends an operand, as in `value as Box<T> / 2`. */
function insideAssertionType(source: string, code: CodeMask, open: number): boolean {
	let cursor = open;
	while (cursor > 0) {
		const word = wordAtPreviousCode(source, code, cursor);
		if (word) {
			if (word.text === "as" || word.text === "satisfies") return true;
			cursor = word.start;
			continue;
		}
		const previous = previousCodeIndex(code, cursor - 1);
		if (source[previous] !== ".") return false;
		cursor = previous;
	}
	return false;
}

function indexPunctuation(code: CodeMask, source: string, i: number, unit: number): void {
	switch (unit) {
		case 40: // (
			code.methodOpens.push(i);
			code.delimiters.push(i);
			code.angleSites.push(i);
			break;
		case 41: // )
		case 91: // [
		case 93: // ]
		case 123: // {
		case 125: // }
			code.delimiters.push(i);
			code.angleSites.push(i);
			break;
		case 60: // <
			code.lessThan.push(i);
			code.methodOpens.push(i);
			code.angleSites.push(i);
			break;
		case 62: // >
		case 59: // ;
			code.angleSites.push(i);
			break;
		case 61: // =
			if (source.charCodeAt(i + 1) === 62) code.arrows.push(i);
			break;
		case 33: // !
			code.bangs.push(i);
			break;
		case 64: // @
			code.decorators.push(i);
			break;
	}
}

function adjacentWord(
	source: string,
	code: CodeMask,
	index: number,
	distance: number,
): Word | undefined {
	const step = distance < 0 ? -2 : 2;
	let remaining = Math.abs(distance);
	for (let i = index + step; i >= 0 && i < code.wordRanges.length; i += step) {
		const start = code.wordRanges[i]!;
		if (!code.live[start] || --remaining !== 0) continue;
		const end = code.wordRanges[i + 1]!;
		return { start, end, text: source.slice(start, end) };
	}
	return undefined;
}

function rejectUnsupported(source: string, code: CodeMask, filePath: string): void {
	for (const word of code.syntaxWords) {
		if (!code.live[word.start]) continue;
		if (word.text === "enum") {
			const previous = adjacentWord(source, code, word.index, -1);
			const enumStart = previous?.text === "const" ? previous.start : word.start;
			if (isDeclarationPosition(source, code, enumStart)) {
				const name = wordAt(source, code, nextCodeIndex(code, word.end));
				if (name && source[nextCodeIndex(code, name.end)] === "{") {
					unsupported(enumStart, "enum");
				}
			}
		}
		if (word.text === "import") {
			const immediate = nextCodeIndex(code, word.end);
			if (!isIdentifierStart(source[immediate])) continue;
			const binding = adjacentWord(source, code, word.index, 1);
			if (binding && source[nextCodeIndex(code, binding.end)] === "=") {
				unsupported(word.start, "import equals declaration");
			}
		}
		if (
			word.text === "export" &&
			source[nextCodeIndex(code, word.end)] === "=" &&
			!isClassBodyMember(source, code, word.start)
		) {
			unsupported(word.start, "export assignment");
		}
	}

	for (const i of code.decorators) {
		if (code.live[i]) fail(filePath, i, "decorators");
	}
}

function blankAmbientDeclarations(
	source: string,
	code: CodeMask,
	output: Uint16Array,
	filePath: string,
): void {
	for (const word of code.syntaxWords) {
		if (!code.live[word.start]) continue;
		if (word.text !== "declare") continue;
		// Class member modifiers such as `public` may precede `declare`.
		const modifierStart = classMemberModifiersStart(source, code, word.start);
		if (!isDeclarationPosition(source, code, modifierStart)) continue;
		const immediate = nextCodeIndex(code, word.end);
		if ("(:=;?!<,}".includes(source[immediate]!)) continue;
		const declaration = adjacentWord(source, code, word.index, 1);
		if (!declaration) fail(filePath, word.start, "malformed declare syntax");
		const keyword =
			declaration.text === "const" || declaration.text === "abstract"
				? (adjacentWord(source, code, word.index, 2) ?? declaration)
				: declaration;
		const bodylessModule =
			declaration.text === "module" ? bodylessModuleEnd(source, code, declaration) : -1;
		let end: number;
		if (bodylessModule >= 0) {
			end = bodylessModule;
		} else if (
			keyword.text === "class" ||
			keyword.text === "enum" ||
			declaration.text === "namespace" ||
			declaration.text === "module" ||
			declaration.text === "global"
		) {
			const open =
				keyword.text === "class"
					? findInterfaceBody(source, code, keyword.end)
					: findCodeChar(source, code, "{", keyword.end);
			if (open < 0) fail(filePath, word.start, "malformed ambient declarations");
			const close = matching(source, code, open, "{", "}", filePath);
			const semicolon = nextCodeIndex(code, close + 1);
			end = source[semicolon] === ";" ? semicolon + 1 : close + 1;
		} else if (declaration.text === "type") {
			const name = wordAt(source, code, nextCodeIndex(code, declaration.end));
			if (!name) fail(filePath, word.start, "malformed ambient declarations");
			end = typeAliasEnd(source, code, name, filePath);
		} else if (declaration.text === "interface") {
			const open = findInterfaceBody(source, code, declaration.end);
			if (open < 0) fail(filePath, word.start, "malformed ambient declarations");
			end = matching(source, code, open, "{", "}", filePath) + 1;
		} else {
			end = signatureEnd(source, code, declaration, filePath);
		}
		const start =
			modifierStart < word.start ? modifierStart : declarationStart(source, code, word);
		blankTypeDeclaration(output, source, code, start, end);
	}
}

/** End of `module "name";`, or -1 when the module has a body. */
function bodylessModuleEnd(source: string, code: CodeMask, module: Word): number {
	const name = nextCodeIndex(code, module.end);
	if (source[name] !== '"' && source[name] !== "'") return -1;
	const nameEnd = literalEnd(source, name);
	const next = nextCodeIndex(code, nameEnd);
	if (source[next] === "{") return -1;
	return source[next] === ";" ? next + 1 : nameEnd;
}

/**
 * End of a body-less declaration: an ambient variable or function, or an
 * ambient or abstract class member. It ends at its `;`, or where automatic
 * semicolon insertion ends it after a line break.
 */
function signatureEnd(
	source: string,
	code: CodeMask,
	first: Word,
	filePath: string,
): number {
	const pairs: Record<string, string> = { "{": "}", "[": "]", "(": ")", "<": ">" };
	let i = first.start;
	for (;;) {
		const previousEnd = i;
		i = nextCodeIndex(code, i);
		const char = source[i];
		if (char === undefined) return i;
		if (char === ";") return i + 1;
		if (i > first.end && hasLineBreak(source, previousEnd, i) && !",:=?!".includes(char))
			return previousEnd;
		const close = pairs[char];
		if (close !== undefined) {
			i = matching(source, code, i, char, close, filePath) + 1;
		} else if (char === ":") {
			i = findTypeEnd(source, code, i + 1, [",", ";", "="], filePath);
			if (source[i] !== "," && source[i] !== ";" && source[i] !== "=") return i;
		} else if (char === "=") {
			return findStatementEnd(source, code, i, filePath);
		} else if (char === '"' || char === "'") {
			i = literalEnd(source, i);
		} else if (",?!*".includes(char)) {
			i++;
		} else {
			const name = wordAt(source, code, i);
			if (!name) return findStatementEnd(source, code, i, filePath);
			i = name.end;
		}
	}
}

/** End of `type Name<Parameters> = Type`, at its `;` or its automatic semicolon. */
function typeAliasEnd(
	source: string,
	code: CodeMask,
	name: Word,
	filePath: string,
): number {
	let equals = nextCodeIndex(code, name.end);
	if (source[equals] === "<") {
		equals = nextCodeIndex(code, matching(source, code, equals, "<", ">", filePath) + 1);
	}
	if (source[equals] !== "=") fail(filePath, name.start, "malformed type aliases");
	const end = findTypeEnd(source, code, equals + 1, [";"], filePath);
	return source[end] === ";" ? end + 1 : end;
}

/** Whether `name` begins `type Name<Parameters> =`, the shape of a type alias. */
function startsTypeAlias(source: string, code: CodeMask, name: Word): boolean {
	let next = nextCodeIndex(code, name.end);
	if (source[next] === "<") {
		const close = matchingOrMinusOne(source, code, next, "<", ">");
		if (close < 0) return false;
		next = nextCodeIndex(code, close + 1);
	}
	return source[next] === "=" && source[next + 1] !== "=" && source[next + 1] !== ">";
}

function blankTypeOnlyNamespaces(
	source: string,
	code: CodeMask,
	output: Uint16Array,
	filePath: string,
	profile: FrontendProfile | undefined,
): void {
	for (const word of code.syntaxWords) {
		if (!code.live[word.start]) continue;
		if (
			(word.text !== "namespace" && word.text !== "module") ||
			!isDeclarationPosition(source, code, word.start)
		)
			continue;
		const immediate = nextCodeIndex(code, word.end);
		if (
			!isIdentifierStart(source[immediate]) &&
			source[immediate] !== '"' &&
			source[immediate] !== "'"
		)
			continue;
		const previous = wordAtPreviousCode(source, code, word.start);
		if (previous?.text === "declare") continue;
		const open = findCodeChar(source, code, "{", word.end);
		if (open < 0) fail(filePath, word.start, "malformed namespace declarations");
		const close = matching(source, code, open, "{", "}", filePath);
		const body = source.slice(open + 1, close);
		const strippedBody = stripTypes(body, filePath, profile, "type-erasure-namespace");
		if (!onlyTriviaAndSemicolons(strippedBody)) {
			unsupported(declarationStart(source, code, word), "namespace declaration");
		}
		const semicolon = nextCodeIndex(code, close + 1);
		blankTypeDeclaration(
			output,
			source,
			code,
			declarationStart(source, code, word),
			source[semicolon] === ";" ? semicolon + 1 : close + 1,
		);
	}
}

function declarationStart(source: string, code: CodeMask, word: Word): number {
	const previous = wordAtPreviousCode(source, code, word.start);
	return previous?.text === "export" ? previous.start : word.start;
}

function onlyTriviaAndSemicolons(source: string): boolean {
	for (let i = 0; i < source.length; i++) {
		const char = source[i]!;
		if (!isWhitespace(char) && char !== ";") {
			if (char === "/" && source[i + 1] === "/") {
				i += 2;
				while (i < source.length && !isLineBreakUnit(source.charCodeAt(i))) i++;
				continue;
			}
			if (char === "/" && source[i + 1] === "*") {
				i += 2;
				while (i < source.length && !(source[i] === "*" && source[i + 1] === "/")) i++;
				i++;
				continue;
			}
			return false;
		}
	}
	return true;
}

function isDeclarationPosition(
	source: string,
	code: CodeMask,
	position: number,
): boolean {
	const previous = previousCodeIndex(code, position - 1);
	if (previous < 0) return true;
	if (source[previous] === ";" || source[previous] === "{" || source[previous] === "}")
		return true;
	const previousWord = wordAtPreviousCode(source, code, position);
	if (previousWord?.text === "export" || previousWord?.text === "declare") return true;
	// A line break ends a statement that cannot continue with an identifier, and a
	// contextual keyword only declares when its operand follows on the same line.
	const word = wordAt(source, code, position);
	const next = word === undefined ? -1 : nextCodeIndex(code, word.end);
	return (
		next >= 0 &&
		hasLineBreak(source, previous, position) &&
		!hasLineBreak(source, word!.end, next) &&
		(isIdentifierPart(source[previous]) || ")]'\"`".includes(source[previous]!))
	);
}

function isClassBodyMember(source: string, code: CodeMask, position: number): boolean {
	let depth = 0;
	let bodyOpen = -1;
	for (let i = previousCodeIndex(code, position - 1); i >= 0; i--) {
		if (source[i] === "}") depth++;
		else if (source[i] === "{") {
			if (depth === 0) {
				bodyOpen = i;
				break;
			}
			depth--;
		}
	}
	if (bodyOpen < 0) return false;
	let classWord: Word | undefined;
	for (let wi = code.syntaxWords.length - 1; wi >= 0; wi--) {
		const candidate = code.syntaxWords[wi]!;
		if (
			candidate.text === "class" &&
			code.live[candidate.start] &&
			candidate.end <= bodyOpen
		) {
			classWord = candidate;
			break;
		}
	}
	if (!classWord) return false;
	for (let i = classWord.end; i < bodyOpen; i++) {
		if (code.live[i] && (source[i] === ";" || source[i] === "{" || source[i] === "}")) {
			return false;
		}
	}
	return true;
}

/**
 * Whether `as` renames a binding in an import or export specifier list. The
 * walk back to the list's `{` only crosses specifier names and commas.
 */
function renamesSpecifier(source: string, code: CodeMask, as: Word): boolean {
	let i = previousCodeIndex(code, as.start - 1);
	while (source[i] !== "{") {
		if (source[i] === "," || source[i] === '"' || source[i] === "'") {
			i = previousCodeIndex(code, i - 1);
			continue;
		}
		const name = wordAtPreviousCode(source, code, i + 1);
		if (name === undefined) return false;
		i = previousCodeIndex(code, name.start - 1);
	}
	let keyword = wordAtPreviousCode(source, code, i);
	if (keyword?.text === "type") keyword = wordAtPreviousCode(source, code, keyword.start);
	if (keyword?.text === "import" || keyword?.text === "export") return true;
	// `import name, { a as b } from "module"`
	const comma = previousCodeIndex(code, i - 1);
	if (source[comma] !== ",") return false;
	const binding = wordAtPreviousCode(source, code, comma);
	return (
		binding !== undefined &&
		wordAtPreviousCode(source, code, binding.start)?.text === "import"
	);
}

function blankTopLevelTypeDeclarations(
	source: string,
	code: CodeMask,
	output: Uint16Array,
	filePath: string,
): void {
	let depth = 0;
	let delimiter = 0;
	for (const word of code.syntaxWords) {
		if (!code.live[word.start]) continue;
		if (
			word.text !== "type" &&
			word.text !== "interface" &&
			word.text !== "import" &&
			word.text !== "export"
		)
			continue;
		while (
			delimiter < code.delimiters.length &&
			code.delimiters[delimiter]! < word.start
		) {
			const i = code.delimiters[delimiter++]!;
			if (!code.live[i]) continue;
			const unit = source.charCodeAt(i);
			depth += unit === 123 || unit === 40 || unit === 91 ? 1 : -1;
		}
		if (output[word.start] && output[word.start] !== source.charCodeAt(word.start))
			continue;
		if (depth !== 0) {
			if (word.text !== "type" && word.text !== "interface") continue;
			// Type aliases and interfaces are also erasable block-level declarations.
			// Restrict the compact recognizer to statement boundaries so ordinary
			// runtime uses of contextual names such as `type` remain untouched.
			const before = previousCodeIndex(code, word.start - 1);
			if (!"{;}".includes(source[before]!)) continue;
			if (word.text === "type") {
				const name = wordAt(source, code, nextCodeIndex(code, word.end));
				if (name && startsTypeAlias(source, code, name)) {
					blankTypeDeclaration(
						output,
						source,
						code,
						word.start,
						typeAliasEnd(source, code, name, filePath),
					);
				}
			} else if (word.text === "interface") {
				const name = wordAt(source, code, nextCodeIndex(code, word.end));
				if (name === undefined) continue;
				const open = findInterfaceBody(source, code, name.end);
				if (open < 0 || hasStatementBoundary(source, code, name.end, open)) continue;
				const close = interfaceBodyClose(source, code, open, filePath);
				const semicolon = nextCodeIndex(code, close + 1);
				blankTypeDeclaration(
					output,
					source,
					code,
					word.start,
					source[semicolon] === ";" ? semicolon + 1 : close + 1,
				);
			}
			continue;
		}

		const start = word.start;
		const next = adjacentWord(source, code, word.index, 1);
		if (
			word.text === "import" &&
			next?.text === "type" &&
			nextCodeIndex(code, word.end) === next.start
		) {
			const afterType = nextCodeIndex(code, next.end);
			if (source[afterType] === "{") {
				const close = matching(source, code, afterType, "{", "}", filePath);
				validateNamedTypeSpecifiers(source, code, afterType, close, filePath);
				const from = wordAt(source, code, nextCodeIndex(code, close + 1));
				if (from?.text !== "from") {
					fail(filePath, word.start, "import type declarations without 'from'");
				}
				const end = moduleSpecifierStatementEnd(source, code, from.end, filePath);
				blankTypeDeclaration(output, source, code, start, end);
				continue;
			}
			// `import type from "..."` and `import type, { x } from "..."` are
			// ordinary default imports whose binding is named `type`; they must reach
			// the JavaScript parser unchanged.
			if (source[afterType] === ",") continue;
			let binding = wordAt(source, code, afterType);
			if (
				binding?.text === "from" &&
				!wordAt(source, code, nextCodeIndex(code, binding.end))
			)
				continue;
			if (source[afterType] === "*") {
				const as = wordAt(source, code, nextCodeIndex(code, afterType + 1));
				binding =
					as?.text === "as"
						? wordAt(source, code, nextCodeIndex(code, as.end))
						: undefined;
			}
			const from = binding && wordAt(source, code, nextCodeIndex(code, binding.end));
			if (from?.text !== "from")
				fail(filePath, word.start, "malformed import type declarations");
			const end = moduleSpecifierStatementEnd(source, code, from.end, filePath);
			blankTypeDeclaration(output, source, code, start, end);
			continue;
		}

		if (
			word.text === "export" &&
			next?.text === "type" &&
			nextCodeIndex(code, word.end) === next.start
		) {
			const afterType = nextCodeIndex(code, next.end);
			if (source[afterType] === "*") {
				let from = wordAt(source, code, nextCodeIndex(code, afterType + 1));
				if (from?.text === "as") {
					const namespace = moduleNameAt(source, code, nextCodeIndex(code, from.end));
					from = namespace && wordAt(source, code, nextCodeIndex(code, namespace.end));
				}
				if (from?.text !== "from") {
					fail(filePath, word.start, "export type star declarations without 'from'");
				}
				blankTypeDeclaration(
					output,
					source,
					code,
					start,
					moduleSpecifierStatementEnd(source, code, from.end, filePath),
				);
				continue;
			}
			if (source[afterType] === "{") {
				const close = matching(source, code, afterType, "{", "}", filePath);
				validateNamedTypeSpecifiers(source, code, afterType, close, filePath);
				const afterClose = nextCodeIndex(code, close + 1);
				const from = wordAt(source, code, afterClose);
				let end: number;
				if (from?.text === "from") {
					end = moduleSpecifierStatementEnd(source, code, from.end, filePath);
				} else if (source[afterClose] === ";") {
					end = afterClose + 1;
				} else if (
					afterClose >= source.length ||
					source[afterClose] === "}" ||
					hasLineBreak(source, close, afterClose)
				) {
					end = close + 1;
				} else {
					fail(filePath, word.start, "malformed export type declarations");
				}
				blankTypeDeclaration(output, source, code, start, end);
				continue;
			}
			const name = wordAt(source, code, afterType);
			if (name && startsTypeAlias(source, code, name)) {
				blankTypeDeclaration(
					output,
					source,
					code,
					start,
					typeAliasEnd(source, code, name, filePath),
				);
				continue;
			}
			fail(filePath, word.start, "malformed export type declarations");
		}
		const exported =
			word.text === "export" && next?.text === "default"
				? adjacentWord(source, code, word.index, 2)
				: next;
		if (
			word.text === "export" &&
			exported?.text === "interface" &&
			wordAt(source, code, nextCodeIndex(code, exported.end)) !== undefined
		) {
			const name = wordAt(source, code, nextCodeIndex(code, exported.end));
			if (!name) fail(filePath, word.start, "malformed interface declarations");
			const open = findInterfaceBody(source, code, name.end);
			if (open < 0) {
				fail(filePath, word.start, "malformed interface declarations");
			}
			const close = matching(source, code, open, "{", "}", filePath);
			const semicolon = nextCodeIndex(code, close + 1);
			blankTypeDeclaration(
				output,
				source,
				code,
				start,
				source[semicolon] === ";" ? semicolon + 1 : close + 1,
			);
			continue;
		}

		if (word.text === "type") {
			const name = wordAt(source, code, nextCodeIndex(code, word.end));
			if (name && startsTypeAlias(source, code, name)) {
				blankTypeDeclaration(
					output,
					source,
					code,
					start,
					typeAliasEnd(source, code, name, filePath),
				);
			}
			continue;
		}
		if (word.text === "interface") {
			const name = wordAt(source, code, nextCodeIndex(code, word.end));
			if (!name) continue;
			const open = findInterfaceBody(source, code, name.end);
			if (open < 0) continue;
			const close = interfaceBodyClose(source, code, open, filePath);
			const semicolon = nextCodeIndex(code, close + 1);
			blankTypeDeclaration(
				output,
				source,
				code,
				start,
				source[semicolon] === ";" ? semicolon + 1 : close + 1,
			);
		}
	}
}

function interfaceBodyClose(
	source: string,
	code: CodeMask,
	open: number,
	filePath: string,
): number {
	const members = new TypeSyntax(source, code, open + 1);
	if (!members.members()) fail(filePath, members.at, "malformed interface members");
	return members.end - 1;
}

/**
 * Locate an interface body. It is the first `{` outside type parameters and
 * heritage type arguments, which may themselves contain object types — as in
 * `interface R extends Envelope<{ type: "call" }> { ... }`.
 */
function findInterfaceBody(source: string, code: CodeMask, start: number): number {
	let angles = 0;
	let brackets = 0;
	let parentheses = 0;
	let braces = 0;
	const balanced = (): boolean =>
		angles === 0 && brackets === 0 && parentheses === 0 && braces === 0;
	for (let i = start; i < source.length; i++) {
		if (!code.live[i]) continue;
		const char = source[i]!;
		if (char === "{") {
			if (balanced()) return i;
			braces++;
		} else if (char === "}" && braces > 0) braces--;
		else if (char === "[") brackets++;
		else if (char === "]" && brackets > 0) brackets--;
		else if (char === "(") parentheses++;
		else if (char === ")" && parentheses > 0) parentheses--;
		else if (char === "<") angles++;
		else if (char === ">" && angles > 0 && source[i - 1] !== "=") angles--;
		else if (char === ";" && balanced()) return -1;
	}
	return -1;
}

/**
 * A declaration can separate two lines that would otherwise form one expression.
 * Keep a terminator at its start when the following token can continue the preceding
 * statement. A needless terminator can end a directive prologue.
 */
function blankTypeDeclaration(
	output: Uint16Array,
	source: string,
	code: CodeMask,
	start: number,
	end: number,
): void {
	blank(output, source, start, end);
	// A blanked high surrogate can also replace a low surrogate at the span's edge.
	const finalUnit = source.charCodeAt(end - 1);
	const followingUnit = source.charCodeAt(end);
	code.declarations.push(
		start,
		finalUnit >= 0xd800 &&
			finalUnit <= 0xdbff &&
			followingUnit >= 0xdc00 &&
			followingUnit <= 0xdfff
			? end + 1
			: end,
	);
	const previous = previousCodeIndex(code, start - 1);
	const next = nextSyntaxIndex(source, code, end);
	if (previous >= 0 && source[previous] !== ";" && "([`+-/".includes(source[next] ?? ";"))
		output[start] = 59;
}

/** Index after the string literal that opens at `quote`. */
function literalEnd(source: string, quote: number): number {
	let end = quote + 1;
	while (end < source.length && source[end] !== source[quote]) {
		end += source[end] === "\\" ? 2 : 1;
	}
	return end + 1;
}

function isLineBreakUnit(unit: number): boolean {
	return unit === 10 || unit === 13 || unit === 0x2028 || unit === 0x2029;
}

function isWhitespaceUnit(unit: number): boolean {
	return unit < 0x80
		? unit === 32 || (unit >= 9 && unit <= 13)
		: unit === 0xa0 ||
				unit === 0x1680 ||
				(unit >= 0x2000 && unit <= 0x200a) ||
				unit === 0x2028 ||
				unit === 0x2029 ||
				unit === 0x202f ||
				unit === 0x205f ||
				unit === 0x3000 ||
				unit === 0xfeff;
}

function isWhitespace(char: string): boolean {
	return char !== undefined && isWhitespaceUnit(char.charCodeAt(0));
}

function hasLineBreak(source: string, start: number, end: number): boolean {
	for (let i = start; i < end; i++) {
		if (isLineBreakUnit(source.charCodeAt(i))) return true;
	}
	return false;
}

function hasStatementBoundary(
	source: string,
	code: CodeMask,
	start: number,
	end: number,
): boolean {
	for (let i = start; i < end; i++) {
		if (code.live[i] && (source[i] === ";" || source[i] === "{" || source[i] === "}"))
			return true;
	}
	return false;
}

function moduleNameAt(source: string, code: CodeMask, start: number): Word | undefined {
	const word = wordAt(source, code, start);
	if (word !== undefined) return word;
	const quote = source[start];
	if (quote !== '"' && quote !== "'") return undefined;
	let end = start + 1;
	while (end < source.length) {
		if (source[end] === "\\") end += 2;
		else if (source[end++] === quote)
			return { start, end, text: source.slice(start, end) };
	}
	return undefined;
}

function blankInlineTypeSpecifiers(
	source: string,
	code: CodeMask,
	output: Uint16Array,
	filePath: string,
): void {
	for (const word of code.syntaxWords) {
		if (!code.live[word.start]) continue;
		if (word.text !== "import" && word.text !== "export") continue;
		let open = nextCodeIndex(code, word.end);
		if (word.text === "import" && source[open] !== "{") {
			const defaultBinding = wordAt(source, code, open);
			if (defaultBinding === undefined) continue;
			const comma = nextCodeIndex(code, defaultBinding.end);
			if (source[comma] !== ",") continue;
			open = nextCodeIndex(code, comma + 1);
		}
		if (source[open] !== "{") continue;
		const close = matching(source, code, open, "{", "}", filePath);
		let i = nextCodeIndex(code, open + 1);
		while (i < close) {
			const specifier = moduleNameAt(source, code, i);
			if (!specifier) fail(filePath, i, "malformed named import or export specifiers");
			if (specifier.text === "type") {
				let end = nextCodeIndex(code, specifier.end);
				const imported = moduleNameAt(source, code, end);
				if (!imported) {
					if (source[end] === "," || source[end] === "}") {
						i = source[end] === "," ? nextCodeIndex(code, end + 1) : end;
						continue;
					}
					fail(filePath, i, "malformed inline type specifiers");
				}
				end = nextCodeIndex(code, imported.end);
				const asWord = wordAt(source, code, end);
				if (asWord?.text === "as") {
					const alias = moduleNameAt(source, code, nextCodeIndex(code, asWord.end));
					if (!alias) fail(filePath, end, "malformed inline type specifiers");
					end = nextCodeIndex(code, alias.end);
				}
				if (source[end] === ",") end++;
				blank(output, source, specifier.start, end);
				i = nextCodeIndex(code, end);
				continue;
			}
			i = nextCodeIndex(code, specifier.end);
			const asWord = wordAt(source, code, i);
			if (asWord?.text === "as") {
				const alias = moduleNameAt(source, code, nextCodeIndex(code, asWord.end));
				if (!alias) fail(filePath, i, "malformed named import or export specifiers");
				i = nextCodeIndex(code, alias.end);
			}
			if (source[i] === ",") i = nextCodeIndex(code, i + 1);
			else if (i < close)
				fail(filePath, i, "malformed named import or export specifiers");
		}
	}
}

function blankClassSyntax(
	source: string,
	code: CodeMask,
	output: Uint16Array,
	filePath: string,
): void {
	const modifiers = new Set([
		"public",
		"private",
		"protected",
		"readonly",
		"abstract",
		"override",
	]);
	for (const classWord of code.syntaxWords) {
		if (!code.live[classWord.start]) continue;
		if (classWord.text !== "class") continue;
		const beforeClass = wordAtPreviousCode(source, code, classWord.start);
		if (beforeClass?.text === "abstract") {
			blank(output, source, beforeClass.start, beforeClass.end);
		}

		if (source[previousCodeIndex(code, classWord.start - 1)] === ".") continue;
		let header = nextCodeIndex(code, classWord.end);
		// A class expression may omit its name.
		const name = wordAt(source, code, header);
		if (name !== undefined && name.text !== "extends" && name.text !== "implements")
			header = nextCodeIndex(code, name.end);
		else if (name === undefined && source[header] !== "{" && source[header] !== "<")
			continue;
		if (source[header] === "<") {
			const close = matching(source, code, header, "<", ">", filePath);
			// `class<T>() {}` is a generic method named `class`.
			if (name === undefined && source[nextCodeIndex(code, close + 1)] === "(") continue;
			blank(output, source, header, close + 1);
			header = nextCodeIndex(code, close + 1);
		}
		// Heritage type arguments may contain object types.
		let bodyOpen = findInterfaceBody(source, code, header);
		if (bodyOpen < 0) bodyOpen = findCodeChar(source, code, "{", header);
		if (bodyOpen < 0) fail(filePath, classWord.start, "malformed classes");
		const bodyClose = matching(source, code, bodyOpen, "{", "}", filePath);
		for (let open = header; open < bodyOpen; open++) {
			if (!code.live[open] || source[open] !== "<") continue;
			const close = matchingOrMinusOne(source, code, open, "<", ">");
			if (close < 0 || close >= bodyOpen) {
				fail(filePath, open, "malformed generic class heritage");
			}
			blank(output, source, open, close + 1);
			open = close;
		}
		const implementsWord = findWordInRange(source, code, header, bodyOpen, "implements");
		if (implementsWord) {
			blank(output, source, implementsWord.start, bodyOpen);
		}
		blankClassMembers(source, code, output, bodyOpen, bodyClose, modifiers, filePath);
	}
}

function blankClassMembers(
	source: string,
	code: CodeMask,
	output: Uint16Array,
	bodyOpen: number,
	bodyClose: number,
	modifiers: Set<string>,
	filePath: string,
): void {
	let braces = 0;
	let parentheses = 0;
	let brackets = 0;
	for (let i = bodyOpen + 1; i < bodyClose; i++) {
		if (!code.live[i]) continue;
		let char = source[i]!;
		const atMemberLevel = braces === 0 && parentheses === 0 && brackets === 0;
		let genericOpen = -1;
		let keyStart = -1;
		let optionalMark = -1;
		if (atMemberLevel && (char === "<" || char === "(")) {
			optionalMark = previousCodeIndex(code, i - 1);
			if (source[optionalMark] !== "?" || source[optionalMark - 1] === "?")
				optionalMark = -1;
		}
		if (atMemberLevel && char === "<") {
			keyStart = methodKeyStart(source, code, optionalMark < 0 ? i : optionalMark);
			const genericClose =
				keyStart < 0 ? -1 : matchingOrMinusOne(source, code, i, "<", ">");
			if (genericClose >= 0) {
				const parameters = nextCodeIndex(code, genericClose + 1);
				if (source[parameters] === "(") {
					genericOpen = i;
					i = parameters;
					char = "(";
				}
			}
		}
		// A labelled tuple reads the same in the initializer of a field: `new Set<[a: string]>()`.
		if (
			atMemberLevel &&
			char === "[" &&
			isIndexSignature(source, code, i) &&
			startsClassMember(
				source,
				code,
				output,
				bodyOpen,
				classMemberModifiersStart(source, code, i),
			)
		) {
			const start = classMemberModifiersStart(source, code, i);
			const close = matching(source, code, i, "[", "]", filePath);
			const index = new TypeSyntax(source, code, i, close + 1);
			if (!index.bracketMember()) fail(filePath, index.at, "malformed type annotations");
			const colon = nextCodeIndex(code, close + 1);
			if (source[colon] !== ":") fail(filePath, colon, "malformed index signatures");
			const end = findTypeEnd(source, code, colon + 1, [";", ","], filePath);
			blank(output, source, start, source[end] === ";" ? end + 1 : end);
			i = end - 1;
			continue;
		}
		if (atMemberLevel && char === "(") {
			if (genericOpen < 0)
				keyStart = methodKeyStart(source, code, optionalMark < 0 ? i : optionalMark);
			const memberStart =
				keyStart < 0 ? -1 : classMemberModifiersStart(source, code, keyStart);
			const initializer =
				memberStart < 0 ||
				!startsClassMember(source, code, output, bodyOpen, memberStart);
			if (initializer && genericOpen >= 0) {
				i = genericOpen;
				continue;
			}
			if (initializer) {
				parentheses++;
				continue;
			}
			const close = matching(source, code, i, "(", ")", filePath);
			const after = nextCodeIndex(code, close + 1);
			let memberEnd = after;
			if (source[after] === ":") {
				memberEnd = findTypeEnd(source, code, after + 1, ["{", ";"], filePath);
			}
			// A member without a body is an overload signature, ended by `;` or by
			// automatic semicolon insertion.
			if (source[memberEnd] !== "{") {
				const end = source[memberEnd] === ";" ? memberEnd + 1 : memberEnd;
				blank(output, source, memberStart, end);
				i = end - 1;
				continue;
			}
			if (optionalMark >= 0) blank(output, source, optionalMark, optionalMark + 1);
			if (genericOpen >= 0) blank(output, source, genericOpen, i);
			const key =
				source[keyStart] === '"' || source[keyStart] === "'"
					? source.slice(keyStart, literalEnd(source, keyStart))
					: wordAt(source, code, keyStart)?.text;
			const constructor =
				(key === "constructor" || key === '"constructor"' || key === "'constructor'") &&
				!findWordInRange(source, code, memberStart, keyStart, "static");
			blankParameterAnnotations(source, code, output, i, close, filePath, constructor);
			if (source[after] === ":") {
				blank(output, source, after, trailingTriviaStart(source, code, after, memberEnd));
			}
			i = memberEnd - 1;
			continue;
		}
		if (char === "{") braces++;
		else if (char === "}" && braces > 0) braces--;
		else if (char === "(") parentheses++;
		else if (char === ")" && parentheses > 0) parentheses--;
		else if (char === "[") brackets++;
		else if (char === "]" && brackets > 0) brackets--;
		if (braces !== 0 || parentheses !== 0 || brackets !== 0) continue;

		if (isIdentifierStart(char)) {
			const word = wordAt(source, code, i)!;
			const afterWord = nextCodeIndex(code, word.end);
			const usedAsMemberName = "(<:=;?!,".includes(source[afterWord]!);
			if (usedAsMemberName) {
				i = word.end - 1;
				continue;
			}
			if (word.text === "accessor") {
				fail(filePath, word.start, "auto-accessor class fields");
			}
			if (word.text === "abstract") {
				const start = classMemberModifiersStart(source, code, word.start);
				const end = signatureEnd(source, code, word, filePath);
				blank(output, source, start, end);
				i = end - 1;
				continue;
			}
			if (modifiers.has(word.text)) blank(output, source, word.start, word.end);
			i = word.end - 1;
			continue;
		}
		// An optional field marker; expressions never put `:`, `=`, `;` or `}`
		// directly after a `?` that does not belong to `??`.
		if (char === "?" && source[i - 1] !== "?" && source[i + 1] !== "?") {
			const after = nextCodeIndex(code, i + 1);
			if (
				source[after] === ":" ||
				source[after] === ";" ||
				source[after] === "}" ||
				(source[after] === "=" && source[after + 1] !== "=")
			) {
				blank(output, source, i, i + 1);
				continue;
			}
		}
		if (char === "!" && source[nextCodeIndex(code, i + 1)] === ":") {
			blank(output, source, i, i + 1);
			continue;
		}
		if (char === ":") {
			const end = findTypeEnd(source, code, i + 1, ["=", ";", "{"], filePath);
			blank(output, source, i, trailingTriviaStart(source, code, i, end));
			// Without its annotation, a field named like a modifier would apply to
			// the member on the next line, so it needs its own terminator.
			let keyEnd = previousCodeIndex(code, i - 1);
			if (source[keyEnd] === "?" || source[keyEnd] === "!")
				keyEnd = previousCodeIndex(code, keyEnd - 1);
			const key = wordAtPreviousCode(source, code, keyEnd + 1);
			if (
				key !== undefined &&
				(key.text === "get" || key.text === "set" || key.text === "static") &&
				!"=;}".includes(source[nextCodeIndex(code, end)] ?? "}")
			)
				output[i] = 59;
			i = end - 1;
			continue;
		}
	}
}

const classMemberModifiers = new Set([
	"abstract",
	"accessor",
	"async",
	"declare",
	"get",
	"override",
	"private",
	"protected",
	"public",
	"readonly",
	"set",
	"static",
]);

/** Start of the class member whose key starts at `key`, including its modifiers. */
function classMemberModifiersStart(source: string, code: CodeMask, key: number): number {
	let start = key;
	for (;;) {
		const previous = previousCodeIndex(code, start - 1);
		if (
			source[previous] === "*" ||
			(source[previous] === "#" && previous === start - 1)
		) {
			start = previous;
			continue;
		}
		const word = wordAtPreviousCode(source, code, start);
		if (word === undefined || !classMemberModifiers.has(word.text)) return start;
		start = word.start;
	}
}

/**
 * Whether a class member starts at `start`, rather than an initializer
 * expression of the field before it continuing there. A member follows the
 * body's `{`, a `;`, a method body's `}`, or a line break after a complete
 * field, which automatic semicolon insertion terminates. Members are erased in
 * source order, so an earlier field's type annotation is already blank here.
 */
function startsClassMember(
	source: string,
	code: CodeMask,
	output: Uint16Array,
	bodyOpen: number,
	start: number,
): boolean {
	let previous = start - 1;
	while (
		previous > bodyOpen &&
		(!code.live[previous] || isWhitespaceUnit(outputUnit(output, source, previous)))
	)
		previous--;
	if (previous === bodyOpen || source[previous] === ";" || source[previous] === "}")
		return true;
	return (
		hasLineBreak(source, previous, start) &&
		(isIdentifierPart(source[previous]) || ")]'\"`".includes(source[previous]!))
	);
}

/** Whether the `[` at `open` starts an index signature such as `[key: string]: T`. */
function isIndexSignature(source: string, code: CodeMask, open: number): boolean {
	const name = wordAt(source, code, nextCodeIndex(code, open + 1));
	return name !== undefined && source[nextCodeIndex(code, name.end)] === ":";
}

function findWordInRange(
	source: string,
	code: CodeMask,
	start: number,
	end: number,
	text: string,
): Word | undefined {
	for (let i = start; i < end; i++) {
		if (!code.live[i] || !isIdentifierStart(source[i])) continue;
		const word = wordAt(source, code, i)!;
		if (word.text === text) return word;
		i = word.end - 1;
	}
	return undefined;
}

function wordAtPreviousCode(
	source: string,
	code: CodeMask,
	position: number,
): Word | undefined {
	const end = previousCodeIndex(code, position - 1) + 1;
	const start = previousWordStart(source, code, end - 1);
	return start < 0 ? undefined : { text: source.slice(start, end), start, end };
}

function previousWordStart(source: string, code: CodeMask, last: number): number {
	if (last < 0 || !isIdentifierPartAt(source, last)) return -1;
	let start = last;
	while (start > 0 && code.live[start - 1] && isIdentifierPartAt(source, start - 1))
		start--;
	return start;
}

function blankGenericSyntax(
	source: string,
	code: CodeMask,
	output: Uint16Array,
	filePath: string,
): void {
	const containsExpressionSyntax = (open: number, close: number): boolean => {
		let braces = 0;
		for (let index = open + 1; index < close; index++) {
			if (!code.live[index]) continue;
			// Types admit unions and intersections, but never runtime short-circuit operators.
			if (
				code.live[index + 1] &&
				(source[index] === "|" || source[index] === "&" || source[index] === "?") &&
				source[index + 1] === source[index]
			)
				return true;
			if (source[index] === "{") braces++;
			else if (source[index] === "}") braces--;
			else if (source[index] === ";" && braces === 0) return true;
		}
		return false;
	};
	const functionGenerics = new Set<number>();
	for (const word of code.syntaxWords) {
		if (!code.live[word.start]) continue;
		if (word.text !== "function") continue;
		// `entry.function < limit` compares a member; it opens no generic list.
		if (source[previousCodeIndex(code, word.start - 1)] === ".") continue;
		let i = nextCodeIndex(code, word.end);
		if (source[i] === "*") i = nextCodeIndex(code, i + 1);
		const name = wordAt(source, code, i);
		if (name !== undefined) i = nextCodeIndex(code, name.end);
		if (source[i] !== "<") continue;
		functionGenerics.add(i);
		const close = matching(source, code, i, "<", ">", filePath);
		const parametersOpen = nextCodeIndex(code, close + 1);
		if (source[parametersOpen] !== "(") {
			fail(filePath, i, "malformed generic functions");
		}
		blank(output, source, i, close + 1);
	}

	let skipThrough = -1;
	for (const open of code.lessThan) {
		if (open <= skipThrough || !code.live[open]) continue;
		if (functionGenerics.has(open)) continue;
		const close = matchingOrMinusOne(source, code, open, "<", ">");
		if (close < 0 || !typeArgumentFollower(source, code, close)) continue;
		if (!expressionTypeArguments(source, code, open, close)) continue;
		blank(output, source, open, close + 1);
		skipThrough = close;
	}

	skipThrough = -1;
	for (const open of code.lessThan) {
		if (open <= skipThrough || !code.live[open]) continue;
		const close = matchingOrMinusOne(source, code, open, "<", ">");
		if (close < 0 || containsExpressionSyntax(open, close)) continue;
		const parametersOpen = nextCodeIndex(code, close + 1);
		if (source[parametersOpen] !== "(") continue;
		const parametersClose = matching(source, code, parametersOpen, "(", ")", filePath);
		const after = findArrowAfterParameters(source, code, parametersClose);
		if (after < 0) continue;
		blank(output, source, open, close + 1);
		const prefix = wordAtPreviousCode(source, code, open);
		if (
			prefix?.text === "async" &&
			!hasLineBreak(source, prefix.end, open) &&
			hasLineBreak(source, open, close)
		) {
			output[open] = 40;
			output[parametersOpen] = 32;
		}
		skipThrough = close;
	}
}

/** Expression parsing can roll back a balanced angle pair to ordinary operators. */
function expressionTypeArguments(
	source: string,
	code: CodeMask,
	open: number,
	close: number,
): boolean {
	if (source[open + 1] === "=" || source[close + 1] === "=") return false;
	const before = previousCodeIndex(code, open - 1);
	if (
		!isIdentifierPart(source[before]) &&
		!")]".includes(source[before] ?? " ") &&
		!(source[before] === "." && source[before - 1] === "?")
	)
		return false;
	const type = new TypeSyntax(source, code, open, close + 1);
	return type.arguments() && type.end === close + 1;
}

const binaryTypeArgumentFollowers = new Set(["as", "satisfies", "in", "instanceof"]);
const statementOnlyWords = new Set([
	"break",
	"case",
	"catch",
	"const",
	"continue",
	"debugger",
	"default",
	"do",
	"else",
	"export",
	"finally",
	"for",
	"if",
	"return",
	"switch",
	"throw",
	"try",
	"var",
	"while",
	"with",
]);

/** Use TypeScript's lookahead after a speculative expression type argument list. */
function typeArgumentFollower(source: string, code: CodeMask, close: number): boolean {
	const after = nextSyntaxIndex(source, code, close + 1);
	if (after === source.length) return true;
	const char = source[after]!;
	if (char === "(" || char === "`") return true;
	if (char === "+" || char === "-") return false;
	if (char === "<") return source[after + 1] === "=";
	if (char === ">") return source.startsWith(">>>", after);
	if (hasLineBreak(source, close + 1, after)) return true;
	const word = wordAt(source, code, after);
	if (word !== undefined) {
		return (
			binaryTypeArgumentFollowers.has(word.text) || statementOnlyWords.has(word.text)
		);
	}
	return (
		!"[{'\"!~#@0123456789".includes(char) && !(char === "." && isDigit(source[after + 1]))
	);
}

function findArrowAfterParameters(
	source: string,
	code: CodeMask,
	parametersClose: number,
): number {
	let i = nextCodeIndex(code, parametersClose + 1);
	if (source[i] === "=" && source[i + 1] === ">") return i;
	if (source[i] !== ":") return -1;
	let parentheses = 0;
	let brackets = 0;
	let braces = 0;
	let angles = 0;
	let lastToken = -1;
	for (i++; i < source.length - 1; i++) {
		const char = source[i]!;
		if (!code.live[i] || char === " " || char === "\t" || char === "\n" || char === "\r")
			continue;
		const topLevel = parentheses === 0 && brackets === 0 && braces === 0 && angles === 0;
		if (topLevel && char === "=" && source[i + 1] === ">") return i;
		if (topLevel && ";,)}]".includes(char)) return -1;
		// A line break between two operands ends the statement, so no arrow follows.
		if (
			topLevel &&
			lastToken >= 0 &&
			isIdentifierStart(char) &&
			hasLineBreak(source, lastToken + 1, i) &&
			endsOperand(source, code, lastToken) &&
			!typeOperatorWords.has(
				wordAtPreviousCode(source, code, lastToken + 1)?.text ?? "",
			) &&
			!typeOperatorWords.has(wordAt(source, code, i)!.text)
		)
			return -1;
		if (isIdentifierStart(char)) {
			lastToken = wordAt(source, code, i)!.end - 1;
			i = lastToken;
			continue;
		}
		lastToken = i;
		if (char === "(") parentheses++;
		else if (char === ")" && parentheses > 0) parentheses--;
		else if (char === "[") brackets++;
		else if (char === "]" && brackets > 0) brackets--;
		else if (char === "{") braces++;
		else if (char === "}" && braces > 0) braces--;
		else if (char === "<") angles++;
		else if (char === ">" && angles > 0) angles--;
	}
	return -1;
}

function wordAt(source: string, code: CodeMask, start: number): Word | undefined {
	if (!code.live[start] || !isIdentifierStartAt(source, start)) return undefined;
	let end = start + 1;
	while (end < source.length && code.live[end] && isIdentifierPartAt(source, end)) end++;
	return { text: source.slice(start, end), start, end };
}

function validateNamedTypeSpecifiers(
	source: string,
	code: CodeMask,
	open: number,
	close: number,
	filePath: string,
): void {
	let i = nextCodeIndex(code, open + 1);
	let expectName = true;
	let sawAlias = false;
	while (i < close) {
		if (expectName) {
			const name = wordAt(source, code, i);
			if (!name) fail(filePath, i, "malformed named type specifiers");
			i = nextCodeIndex(code, name.end);
			expectName = false;
			continue;
		}
		if (source[i] === ",") {
			i = nextCodeIndex(code, i + 1);
			expectName = true;
			sawAlias = false;
			continue;
		}
		const asWord = wordAt(source, code, i);
		if (asWord?.text === "as" && !sawAlias) {
			const alias = wordAt(source, code, nextCodeIndex(code, asWord.end));
			if (!alias) fail(filePath, i, "malformed named type specifiers");
			i = nextCodeIndex(code, alias.end);
			sawAlias = true;
			continue;
		}
		fail(filePath, i, "malformed named type specifiers");
	}
	if (expectName && i !== nextCodeIndex(code, open + 1)) {
		// A trailing comma is valid; an empty list is also valid.
		return;
	}
}

function moduleSpecifierStatementEnd(
	source: string,
	code: CodeMask,
	start: number,
	filePath: string,
): number {
	const specifier = nextSyntaxIndex(source, code, start);
	const quote = source[specifier];
	if (quote !== '"' && quote !== "'") {
		fail(filePath, start, "type declarations without a string specifier");
	}
	let end = literalEnd(source, specifier);
	let next = nextCodeIndex(code, end);
	const attributes = wordAt(source, code, next);
	const attributesOpen = attributes && nextCodeIndex(code, attributes.end);
	if (
		(attributes?.text === "with" || attributes?.text === "assert") &&
		source[attributesOpen!] === "{"
	) {
		end = matching(source, code, attributesOpen!, "{", "}", filePath) + 1;
		next = nextCodeIndex(code, end);
	}
	if (source[next] === ";") return next + 1;
	// Without a `;`, the declaration ends where automatic semicolon insertion ends it.
	if (next >= source.length || source[next] === "}" || hasLineBreak(source, end, next))
		return end;
	fail(filePath, start, "type declarations without a terminating semicolon");
}

function blankVariableAnnotations(
	source: string,
	code: CodeMask,
	output: Uint16Array,
	filePath: string,
): void {
	for (const word of code.syntaxWords) {
		if (!code.live[word.start]) continue;
		if (word.text !== "const" && word.text !== "let" && word.text !== "var") continue;
		const before = previousCodeIndex(code, word.start - 1);
		const after = nextCodeIndex(code, word.end);
		if (
			source[before] === "." ||
			source[before] === "#" ||
			"(:=;?!<,}".includes(source[after]!)
		)
			continue;
		// `const` is also the complete type in an `as const` assertion. The
		// assertion pass erases it later; treating it as a declaration here can
		// consume following object-literal properties as variable annotations.
		if (
			word.text === "const" &&
			wordAtPreviousCode(source, code, word.start)?.text === "as"
		)
			continue;
		// `const` is also an erasable modifier on a TypeScript type parameter.
		// Treating `<const Value>` as a declaration starts an annotation scan in the
		// middle of the generic arrow and can erase its complete implementation.
		if (word.text === "const" && source[previousCodeIndex(code, word.start - 1)] === "<")
			continue;
		let i = word.end;
		let nested = 0;
		let initialized = false;
		let lastToken = -1;
		while (i < source.length) {
			const char = source[i]!;
			if (
				!code.live[i] ||
				char === " " ||
				char === "\t" ||
				char === "\n" ||
				char === "\r"
			) {
				i++;
				continue;
			}
			// Automatic semicolon insertion ends the declaration at a line break
			// between two operands. Scanning on would rescan every later statement
			// of a semicolon-less file and read a label as an annotation.
			if (
				nested === 0 &&
				lastToken >= 0 &&
				isIdentifierStart(char) &&
				hasLineBreak(source, lastToken + 1, i) &&
				endsOperand(source, code, lastToken) &&
				!operandContinuationWords.has(wordAt(source, code, i)!.text)
			)
				break;
			if (
				nested === 0 &&
				!initialized &&
				i > after &&
				isIdentifierStart(char) &&
				!isIdentifierPart(source[i - 1])
			) {
				const candidate = wordAt(source, code, i)!;
				if (candidate.text === "in" || candidate.text === "of") break;
			}
			// A declaration ends at the closer of the `for` header or block around
			// it. That delimiter was opened before this local scan, so it must not
			// make the relative nesting depth negative and let the scan consume
			// unrelated statements after the loop or block.
			if (nested === 0 && (char === ";" || char === ")" || char === "]" || char === "}"))
				break;
			if (char === "(" || char === "[" || char === "{") nested++;
			if ((char === ")" || char === "]" || char === "}") && nested > 0) nested--;
			if (
				nested === 0 &&
				initialized &&
				char === "<" &&
				(output[i] !== 0 || insideAssertionType(source, code, i))
			) {
				const close = matchingOrMinusOne(source, code, i, "<", ">");
				if (close >= 0) {
					lastToken = close;
					i = close + 1;
					continue;
				}
			}
			if (nested === 0 && char === "=") initialized = true;
			if (nested === 0 && char === ",") initialized = false;
			if (nested === 0 && char === ":" && !initialized) {
				const end = findTypeEnd(source, code, i + 1, ["=", ",", ";"], filePath);
				if (
					word.text === "const" &&
					(source[end] !== "=" || "=>".includes(source[end + 1] ?? " "))
				)
					fail(filePath, end, "an uninitialized const declaration");
				blank(output, source, i, trailingTriviaStart(source, code, i, end));
				lastToken = previousCodeIndex(code, end - 1);
				i = end;
				continue;
			}
			lastToken = isIdentifierPart(char)
				? (wordAt(source, code, i)?.end ?? i + 1) - 1
				: i;
			i = lastToken + 1;
		}
	}
}

/** Words that join type operands, so a line break around them continues the type. */
const typeOperatorWords = new Set([
	"abstract",
	"asserts",
	"extends",
	"infer",
	"is",
	"keyof",
	"new",
	"readonly",
	"typeof",
	"unique",
]);

/**
 * Words that continue an expression from the previous line. TypeScript ends
 * the expression before an `as` or `satisfies` on a new line.
 */
const operandContinuationWords = new Set(["in", "instanceof", "of"]);

/** Whether the code token ending at `last` can end an operand. */
function endsOperand(source: string, code: CodeMask, last: number): boolean {
	const char = source[last]!;
	if (isIdentifierPart(char))
		return !operandPrefixWords.has(wordAtPreviousCode(source, code, last + 1)!.text);
	return ")]}'\"`".includes(char);
}

function blankFunctionAnnotations(
	source: string,
	code: CodeMask,
	output: Uint16Array,
	filePath: string,
): void {
	for (const word of code.syntaxWords) {
		if (!code.live[word.start]) continue;
		if (word.text !== "function") continue;
		const immediate = nextCodeIndex(code, word.end);
		if (":=;?!,".includes(source[immediate]!)) continue;
		// `base.function` is a member name, not a declaration.
		if (source[previousCodeIndex(code, word.start - 1)] === ".") continue;
		if (source[immediate] === "(") {
			const previous = previousCodeIndex(code, word.start - 1);
			if ("{,;}".includes(source[previous]!)) continue;
		}
		let header = immediate;
		if (source[header] === "*") header = nextCodeIndex(code, header + 1);
		const name = wordAt(source, code, header);
		if (name !== undefined) header = nextCodeIndex(code, name.end);
		if (source[header] === "<") {
			header = nextCodeIndex(
				code,
				matching(source, code, header, "<", ">", filePath) + 1,
			);
		}
		const open = source[header] === "(" ? header : -1;
		if (open < 0) fail(filePath, word.start, "generic or malformed functions");
		const close = matching(source, code, open, "(", ")", filePath);
		blankParameterAnnotations(source, code, output, open, close, filePath);
		const after = nextCodeIndex(code, close + 1);
		let end = after;
		if (source[after] === ":") {
			end = findTypeEnd(source, code, after + 1, ["{", ";"], filePath);
			blank(output, source, after, trailingTriviaStart(source, code, after, end));
		}
		// A body-less `function` is an overload or ambient signature, ended by `;`
		// or by automatic semicolon insertion. It must be erased whole: keeping its
		// header would rebind the implementation's parameter list.
		if (source[end] !== "{" && name !== undefined) {
			blankTypeDeclaration(
				output,
				source,
				code,
				declarationModifierStart(source, code, word.start),
				source[end] === ";" ? end + 1 : end,
			);
		}
	}
}

/** Erase the optional type annotation on a catch-clause binding. */
function blankCatchAnnotations(
	source: string,
	code: CodeMask,
	output: Uint16Array,
	filePath: string,
): void {
	for (const word of code.syntaxWords) {
		if (!code.live[word.start]) continue;
		if (word.text !== "catch") continue;
		const previous = previousCodeIndex(code, word.start - 1);
		if (source[previous] !== "}") continue;
		const open = nextCodeIndex(code, word.end);
		if (source[open] !== "(") continue;
		const close = matching(source, code, open, "(", ")", filePath);
		blankParameterAnnotations(source, code, output, open, close, filePath);
	}
}

const declarationModifiers = new Set(["export", "default", "async", "declare"]);

/** Start of a declaration including the modifier keywords erased along with it. */
function declarationModifierStart(source: string, code: CodeMask, start: number): number {
	let result = start;
	for (;;) {
		const previous = wordAtPreviousCode(source, code, result);
		if (previous === undefined || !declarationModifiers.has(previous.text)) return result;
		result = previous.start;
	}
}

function parameterListHasAnnotation(
	source: string,
	code: CodeMask,
	open: number,
	close: number,
): boolean {
	let nested = 0;
	let initialized = false;
	for (let i = open + 1; i < close; i++) {
		if (!code.live[i]) continue;
		const char = source[i]!;
		if (char === "(" || char === "[" || char === "{") nested++;
		else if (char === ")" || char === "]" || char === "}") nested--;
		else if (nested === 0 && char === "=" && source[i + 1] !== ">") initialized = true;
		else if (nested === 0 && char === ",") initialized = false;
		else if (nested === 0 && !initialized && char === ":") return true;
		else if (
			nested === 0 &&
			!initialized &&
			char === "?" &&
			",)".includes(source[nextCodeIndex(code, i + 1)]!)
		) {
			return true;
		}
	}
	return false;
}

function methodKeyStart(source: string, code: CodeMask, end: number): number {
	const last = previousCodeIndex(code, end - 1);
	const char = source[last];
	if (char === "'" || char === '"') return last;
	if (char === "]") return matchingBackwardOrMinusOne(source, code, last, "[", "]");
	const wordStart = previousWordStart(source, code, last);
	const identifier = wordStart >= 0 && isIdentifierStartAt(source, wordStart);
	if (identifier && source[wordStart - 1] !== ".") return wordStart;
	if (wordStart < 0 && char !== ".") return -1;

	// Decimal points and signed exponents can split a numeric key across word boundaries.
	let start = last;
	while (start >= 0 && code.live[start]) {
		const unit = source.charCodeAt(start);
		const lower = unit | 32;
		if (
			(lower < 97 || lower > 122) &&
			(unit < 48 || unit > 57) &&
			unit !== 95 &&
			unit !== 46 &&
			unit !== 43 &&
			unit !== 45
		)
			break;
		start--;
	}
	const numericStart = source.charCodeAt(start + 1);
	const firstDigit = numericStart === 46 ? source.charCodeAt(start + 2) : numericStart;
	if (firstDigit >= 48 && firstDigit <= 57) {
		const numeric = source.slice(start + 1, last + 1);
		if (!Number.isNaN(Number(numeric.replaceAll("_", "")))) return start + 1;
	}
	return identifier ? wordStart : -1;
}

/**
 * Erase annotations on object-literal methods. Class methods are handled by
 * blankClassMembers and `function` declarations by blankFunctionAnnotations;
 * this scanner recognizes the remaining `name(parameters) [: Return] {` shape.
 */
function blankMethodAnnotations(
	source: string,
	code: CodeMask,
	output: Uint16Array,
	filePath: string,
): void {
	let skipThrough = -1;
	for (const open of code.methodOpens) {
		if (
			open <= skipThrough ||
			!code.live[open] ||
			outputUnit(output, source, open) !== 40
		)
			continue;
		const beforeParameters = previousCodeIndex(code, open - 1);
		let genericOpen = -1;
		if (source[beforeParameters] === ">" && source[beforeParameters - 1] !== "=") {
			genericOpen = matchingBackwardOrMinusOne(source, code, beforeParameters, "<", ">");
			if (genericOpen < 0) continue;
		}
		const keyStart = methodKeyStart(source, code, genericOpen < 0 ? open : genericOpen);
		if (keyStart < 0) continue;
		let beforeDeclaration = previousCodeIndex(code, keyStart - 1);
		if (source[beforeDeclaration] === "*")
			beforeDeclaration = previousCodeIndex(code, beforeDeclaration - 1);
		const modifierStart = previousWordStart(source, code, beforeDeclaration);
		if (
			modifierStart >= 0 &&
			methodModifiers.has(source.slice(modifierStart, beforeDeclaration + 1))
		)
			beforeDeclaration = previousCodeIndex(code, modifierStart - 1);
		// Calls followed by a ternary `:` otherwise look like a method return
		// annotation. A method name must begin an object/class member.
		if (!"{,;}".includes(source[beforeDeclaration]!)) continue;
		const name = wordAt(source, code, keyStart);
		if (name !== undefined && controlWords.has(name.text)) continue;
		const close = matching(source, code, open, "(", ")", filePath);
		const after = nextCodeIndex(code, close + 1);
		let returnTypeEnd = -1;
		if (source[after] === ":") {
			returnTypeEnd = findTypeEnd(source, code, after + 1, ["{", ";"], filePath);
		}
		// An async arrow argument such as `f(a, async (x): T => x)` has the same
		// prefix as a method named `async`. Leave it for blankArrowAnnotations so
		// the runtime `=>` token is never consumed as part of the return type.
		const end = returnTypeEnd < 0 ? after : returnTypeEnd;
		if (source[end] === "=" && source[end + 1] === ">") {
			skipThrough = close;
			continue;
		}
		if (source[end] !== "{") continue;
		if (returnTypeEnd < 0 && !parameterListHasAnnotation(source, code, open, close)) {
			// A comparison expression can end at a line break before a separate block.
			if (
				genericOpen >= 0 &&
				!/[\r\n\u2028\u2029]/u.test(source.slice(close + 1, after))
			) {
				blank(output, source, genericOpen, beforeParameters + 1);
			}
			continue;
		}
		if (genericOpen >= 0) blank(output, source, genericOpen, beforeParameters + 1);
		blankParameterAnnotations(source, code, output, open, close, filePath);
		if (returnTypeEnd >= 0)
			blank(
				output,
				source,
				after,
				trailingTriviaStart(source, code, after, returnTypeEnd),
			);
		skipThrough = close;
	}
}

function blankTypeAssertions(
	source: string,
	code: CodeMask,
	output: Uint16Array,
	filePath: string,
): void {
	let blankedUntil = 0;
	for (const word of code.syntaxWords) {
		if (!code.live[word.start]) continue;
		if (word.start < blankedUntil) continue;
		if (output[word.start] === 32) continue;
		if (
			(word.text !== "as" && word.text !== "satisfies") ||
			renamesSpecifier(source, code, word) ||
			!isTypeAssertionOperator(source, code, word)
		)
			continue;
		const end = findAssertionEnd(source, code, word.end, filePath);
		// A line break after the type ended the statement; without the type, the
		// next line would continue the operand.
		const next = nextCodeIndex(code, end);
		const typeEnd = trailingTriviaStart(source, code, word.start, end);
		blank(output, source, word.start, typeEnd);
		if (hasLineBreak(source, typeEnd, next) && "([`".includes(source[next] ?? ";"))
			output[word.start] = 59;
		blankedUntil = end;
	}
}

function isTypeAssertionOperator(source: string, code: CodeMask, word: Word): boolean {
	const previous = previousCodeIndex(code, word.start - 1);
	const previousWord = wordAtPreviousCode(source, code, word.start);
	if (source[previous] === "!") {
		const operand = previousCodeIndex(code, previous - 1);
		if (!isIdentifierPart(source[operand]) && !")]".includes(source[operand]!))
			return false;
	}
	if (
		previousWord &&
		expressionPrefixWords.has(previousWord.text) &&
		source[previousCodeIndex(code, previousWord.start - 1)] !== "."
	) {
		const beforePrevious = wordAtPreviousCode(source, code, previousWord.start);
		if (beforePrevious?.text !== "as" && beforePrevious?.text !== "satisfies") {
			return false;
		}
	}
	let rawPrevious = word.start - 1;
	while (rawPrevious >= 0 && /\s/u.test(source[rawPrevious]!)) rawPrevious--;
	const angle =
		source[previous] === ">" ? anglePartnerOrMinusOne(source, code, previous) : -1;
	const canEndExpression =
		isIdentifierPart(source[previous]) ||
		")]}".includes(source[previous]!) ||
		(angle >= 0 &&
			(insideAssertionType(source, code, angle) ||
				expressionTypeArguments(source, code, angle, previous))) ||
		"'\"`/!".includes(source[rawPrevious]!);
	if (!canEndExpression || source[previous] === "." || source[previous] === "#") {
		return false;
	}

	const next = nextCodeIndex(code, word.end);
	let rawNext = word.end;
	while (rawNext < source.length && /\s/u.test(source[rawNext]!)) rawNext++;
	return (
		isIdentifierStart(source[next]) ||
		(source[next] !== undefined && source[next] >= "0" && source[next] <= "9") ||
		"({[\"'-|&".includes(source[next]!) ||
		source[rawNext] === "`"
	);
}

function findAssertionEnd(
	source: string,
	code: CodeMask,
	start: number,
	filePath: string,
): number {
	let parentheses = 0;
	let brackets = 0;
	let braces = 0;
	let angles = 0;
	let pendingConditional = 0;
	let conditionalDepth = 0;
	let rawStart = start;
	while (rawStart < source.length && /\s/u.test(source[rawStart]!)) rawStart++;
	let sawType = source[rawStart] === "`";
	let expectsOperand = true;
	let lineBreak = false;
	for (let i = nextCodeIndex(code, start); i < source.length; i++) {
		const char = source[i]!;
		if (char === "\n" || char === "\r" || char === "\u2028" || char === "\u2029") {
			lineBreak = true;
			continue;
		}
		if (!code.live[i] || char === " " || char === "\t") continue;
		const afterLineBreak = lineBreak;
		lineBreak = false;
		const topLevel = parentheses === 0 && brackets === 0 && braces === 0 && angles === 0;
		// As in an annotation, a line break after a complete type ends the
		// expression statement unless a binary type operator continues it.
		if (
			topLevel &&
			sawType &&
			!expectsOperand &&
			afterLineBreak &&
			!"|&.".includes(char) &&
			!(char === "?" && pendingConditional > 0) &&
			!(char === ":" && conditionalDepth > 0)
		)
			return i;
		if (topLevel) {
			if ("|&?:".includes(char) || (char === "=" && source[i + 1] === ">")) {
				expectsOperand = true;
			} else if (!isIdentifierStart(char) && !"([{<".includes(char)) {
				expectsOperand = false;
			}
		}
		if (topLevel && !sawType && char === "-") {
			const next = nextCodeIndex(code, i + 1);
			if (source[next] !== undefined && source[next] >= "0" && source[next] <= "9") {
				sawType = true;
				continue;
			}
		}
		const previous = previousCodeIndex(code, i - 1);
		const next = nextCodeIndex(code, i + 1);
		if (
			topLevel &&
			sawType &&
			((char === "=" && source[next] === ">") ||
				(char === ">" && source[previous] === "="))
		)
			continue;
		if (
			topLevel &&
			sawType &&
			((char === "&" && source[i + 1] === "&") ||
				(char === "|" && source[i + 1] === "|") ||
				char === "!" ||
				char === "^" ||
				char === ">")
		)
			return i;
		if (topLevel && isIdentifierStart(char)) {
			const candidate = wordAt(source, code, i)!;
			if (candidate.text === "extends") pendingConditional++;
			expectsOperand = TYPE_OPERAND_WORDS.has(candidate.text);
			const beforeCandidate = previousCodeIndex(code, i - 1);
			if (
				sawType &&
				(">)]}\"'`0123456789".includes(source[beforeCandidate]!) ||
					isIdentifierPart(source[beforeCandidate]))
			) {
				if (
					candidate.text === "as" ||
					candidate.text === "satisfies" ||
					candidate.text === "in" ||
					candidate.text === "instanceof"
				)
					return i;
			}
			sawType = true;
			i = candidate.end - 1;
			continue;
		}
		if (topLevel && char === "?" && pendingConditional > 0) {
			pendingConditional--;
			conditionalDepth++;
			continue;
		}
		if (topLevel && char === ":" && conditionalDepth > 0) {
			conditionalDepth--;
			continue;
		}
		if (
			topLevel &&
			(char === ";" ||
				char === "," ||
				char === ")" ||
				char === "]" ||
				char === "}" ||
				char === "+" ||
				char === "-" ||
				char === "*" ||
				char === "/" ||
				char === "%" ||
				char === "=" ||
				char === "?" ||
				char === ":")
		) {
			if (!sawType) fail(filePath, start, "empty type assertions");
			return i;
		}
		if (topLevel && sawType && char === "<") {
			const previousWord = wordAtPreviousCode(source, code, i);
			if (previousWord !== undefined && nonGenericTypeWords.has(previousWord.text))
				return i;
			const close = matchingOrMinusOne(source, code, i, "<", ">");
			if (close < 0) return i;
		}
		if (char === "(") parentheses++;
		else if (char === ")" && parentheses > 0) parentheses--;
		else if (char === "[") brackets++;
		else if (char === "]" && brackets > 0) brackets--;
		else if (char === "{") braces++;
		else if (char === "}" && braces > 0) braces--;
		else if (char === "<") angles++;
		else if (char === ">" && angles > 0) angles--;
		if (
			isIdentifierStart(char) ||
			(char >= "0" && char <= "9") ||
			char === '"' ||
			char === "'" ||
			char === "(" ||
			char === "[" ||
			char === "{"
		)
			sawType = true;
	}
	if (sawType) return source.length;
	fail(filePath, start, "empty type assertions");
}

/** Keywords after which an operand, never a postfix or binary operator, follows. */
const operandPrefixWords = new Set([
	"await",
	"case",
	"delete",
	"in",
	"instanceof",
	"new",
	"of",
	"return",
	"throw",
	"typeof",
	"void",
	"yield",
]);

/**
 * Reject `<Type>value`, which strip-only mode does not support. Every type is
 * blank by now, so a `<` that survives where an operand starts can only open
 * such an assertion.
 */
function rejectAngleBracketAssertions(
	source: string,
	code: CodeMask,
	output: Uint16Array,
	filePath: string,
): void {
	for (const i of code.lessThan) {
		if (
			!code.live[i] ||
			output[i] !== 0 ||
			source[i + 1] === "<" ||
			source[i + 1] === "="
		)
			continue;
		let previous = i - 1;
		while (
			previous >= 0 &&
			(!code.live[previous] || isWhitespaceUnit(outputUnit(output, source, previous)))
		)
			previous--;
		if (operandFollows(source, code, output, previous))
			fail(filePath, i, "angle-bracket type assertions");
	}
}

/** Whether an operand, rather than an operator, follows the output token ending at `last`. */
function operandFollows(
	source: string,
	code: CodeMask,
	output: Uint16Array,
	last: number,
): boolean {
	if (last < 0) return true;
	const char = String.fromCharCode(outputUnit(output, source, last));
	if (isIdentifierPart(char))
		return operandPrefixWords.has(wordAtPreviousCode(source, code, last + 1)?.text ?? "");
	if (char === ">") return source[last - 1] === "=";
	// `x++ < y` compares.
	if ((char === "+" || char === "-") && source[last - 1] === char) return false;
	return "=(,[!&|?:+-*/%^~{;".includes(char);
}

function blankNonNullAssertions(
	source: string,
	code: CodeMask,
	output: Uint16Array,
): void {
	for (const bang of code.bangs) {
		let i = bang;
		if (!code.live[i] || source[i + 1] === "=" || source[i - 1] === "!") continue;
		const before = previousCodeIndex(code, i - 1);
		const precedingWord = isIdentifierPart(source[before])
			? wordAtPreviousCode(source, code, i)
			: undefined;
		if (
			(isIdentifierPart(source[before]) &&
				(precedingWord === undefined || !operandPrefixWords.has(precedingWord.text))) ||
			source[before] === ")" ||
			source[before] === "]"
		) {
			blank(output, source, i, i + 1);
			// `value!!` repeats the assertion.
			while (source[i + 1] === "!" && source[i + 2] !== "=") {
				i++;
				blank(output, source, i, i + 1);
			}
		}
	}
}

function blankArrowAnnotations(
	source: string,
	code: CodeMask,
	output: Uint16Array,
	filePath: string,
): void {
	for (const arrow of code.arrows) {
		if (!code.live[arrow] || output[arrow] !== 0 || output[arrow + 1] !== 0) continue;
		const head = findParenthesizedArrowHead(source, code, arrow, filePath);
		if (head !== undefined) {
			const open = matchingBackward(
				source,
				code,
				head.parametersClose,
				"(",
				")",
				filePath,
			);
			if (head.returnColon !== undefined) {
				const type = new TypeSyntax(source, code, head.returnColon + 1, arrow);
				if (!type.returnType() || type.at !== arrow)
					fail(filePath, type.at, "malformed type annotations");
				const typeEnd = trailingTriviaStart(source, code, head.returnColon, arrow);
				blank(output, source, head.returnColon, typeEnd);
				if (hasLineBreak(source, typeEnd, arrow))
					fail(filePath, arrow, "a line break before the arrow");
				if (hasLineBreak(source, head.parametersClose, typeEnd)) {
					// The erased return annotation cannot leave a line break before `=>`.
					output[head.parametersClose] = 32;
					output[typeEnd - 1] = 41;
				}
			}
			blankParameterAnnotations(
				source,
				code,
				output,
				open,
				head.parametersClose,
				filePath,
			);
			continue;
		}
	}
}

function findParenthesizedArrowHead(
	source: string,
	code: CodeMask,
	arrow: number,
	filePath: string,
): { parametersClose: number; returnColon?: number } | undefined {
	const before = previousCodeIndex(code, arrow - 1);
	if (source[before] === ")") {
		// `(x): (() => T) => body` ends its return type, not its parameters, in `)`.
		const open = matchingBackward(source, code, before, "(", ")", filePath);
		const colon = previousCodeIndex(code, open - 1);
		return (
			returnAnnotatedHead(source, code, colon, arrow, filePath) ?? {
				parametersClose: before,
			}
		);
	}

	// Walk back over the return type. It cannot extend past a bracket that encloses
	// the arrow, a top-level comma or `=`, or a statement boundary.
	let parentheses = 0;
	let brackets = 0;
	let braces = 0;
	let angles = 0;
	for (let i = before; i >= 0; i = previousCodeIndex(code, i - 1)) {
		const char = source[i]!;
		const topLevel = parentheses === 0 && brackets === 0 && braces === 0 && angles === 0;
		if (char === ">" && source[previousCodeIndex(code, i - 1)] === "=") {
			if (topLevel) return undefined;
			i = previousCodeIndex(code, i - 1);
			continue;
		}
		if (char === ")") parentheses++;
		else if (char === "]") brackets++;
		else if (char === "}") braces++;
		else if (char === ">") angles++;
		else if (char === "(") {
			if (parentheses === 0) return undefined;
			parentheses--;
		} else if (char === "[") {
			if (brackets === 0) return undefined;
			brackets--;
		} else if (char === "{") {
			if (braces === 0) return undefined;
			braces--;
		} else if (char === "<") {
			if (angles === 0) return undefined;
			angles--;
		}

		if (!topLevel) continue;
		if (char === ";" || char === "," || char === "=") return undefined;
		if (char !== ":") continue;
		const head = returnAnnotatedHead(source, code, i, arrow, filePath);
		if (head !== undefined) return head;
	}
	return undefined;
}

const ARROW_PREFIX_WORDS = new Set([
	"async",
	"await",
	"default",
	"return",
	"throw",
	"yield",
]);

/**
 * The head of `(params): Type => body` when `colon` is such a return annotation's
 * colon. A conditional's own `:` takes the same shape, as in `a ? (b) : c => d`; the
 * parenthesized group then follows a `?`, and the colon only annotates the arrow when
 * the conditional's `:` still follows the arrow.
 */
function returnAnnotatedHead(
	source: string,
	code: CodeMask,
	colon: number,
	arrow: number,
	filePath: string,
): { parametersClose: number; returnColon: number } | undefined {
	if (colon < 0 || source[colon] !== ":") return undefined;
	const parametersClose = previousCodeIndex(code, colon - 1);
	if (source[parametersClose] !== ")") return undefined;
	const open = matchingBackward(source, code, parametersClose, "(", ")", filePath);
	let prefix = previousCodeIndex(code, open - 1);
	// Type parameters sit between an arrow's parameters and what precedes the arrow.
	if (source[prefix] === ">" && source[prefix - 1] !== "=") {
		const typeParameters = matchingBackwardOrMinusOne(source, code, prefix, "<", ">");
		if (typeParameters < 0) return undefined;
		prefix = previousCodeIndex(code, typeParameters - 1);
	}
	const head = { parametersClose, returnColon: colon };
	if (prefix < 0) return head;
	const char = source[prefix]!;
	if (isIdentifierPart(char)) {
		let start = prefix;
		while (start > 0 && isIdentifierPart(source[start - 1])) start--;
		return ARROW_PREFIX_WORDS.has(source.slice(start, prefix + 1)) ? head : undefined;
	}
	if (char === "?") {
		if (source[prefix - 1] === "?") return undefined;
		return conditionalContinuesAfter(source, code, arrow) ? head : undefined;
	}
	if (char === "=") return "=!<>".includes(source[prefix - 1]!) ? undefined : head;
	if (char === ">") return source[prefix - 1] === "=" ? head : undefined;
	return "([{,:;}".includes(char) ? head : undefined;
}

const STATEMENT_WORDS = new Set([
	"break",
	"class",
	"const",
	"continue",
	"do",
	"export",
	"for",
	"function",
	"if",
	"import",
	"let",
	"return",
	"switch",
	"throw",
	"try",
	"var",
	"while",
]);

/** Whether a `:` closing the enclosing conditional follows the arrow at `arrow`. */
function conditionalContinuesAfter(
	source: string,
	code: CodeMask,
	arrow: number,
): boolean {
	let depth = 0;
	let pending = 0;
	for (let i = arrow + 2; i < source.length; i++) {
		const char = source[i]!;
		// A line that opens a statement ends the expression an automatic semicolon closed.
		if (depth === 0 && char === "\n") {
			const next = nextCodeIndex(code, i + 1);
			const word = next < source.length ? wordAt(source, code, next) : undefined;
			if (word !== undefined && STATEMENT_WORDS.has(word.text)) return false;
		}
		if (!code.live[i]) continue;
		if (char === "(" || char === "[" || char === "{") depth++;
		else if (char === ")" || char === "]" || char === "}") {
			if (depth === 0) return false;
			depth--;
		} else if (depth === 0) {
			if (char === "," || char === ";") return false;
			if (
				char === "?" &&
				source[i + 1] !== "." &&
				source[i + 1] !== "?" &&
				source[i - 1] !== "?"
			)
				pending++;
			else if (char === ":") {
				if (pending === 0) return true;
				pending--;
			}
		}
	}
	return false;
}

const parameterPropertyModifiers = new Set([
	"public",
	"private",
	"protected",
	"readonly",
	"override",
]);

function blankParameterAnnotations(
	source: string,
	code: CodeMask,
	output: Uint16Array,
	open: number,
	close: number,
	filePath: string,
	constructor = false,
): void {
	let nested = 0;
	let initialized = false;
	let atParameter = nextCodeIndex(code, open + 1);
	for (let i = open + 1; i < close; i++) {
		if (!code.live[i]) continue;
		const char = source[i]!;
		if (nested === 0 && !initialized && isIdentifierStart(char)) {
			const word = wordAt(source, code, i)!;
			if (constructor && i === atParameter) {
				let binding = word;
				while (parameterPropertyModifiers.has(binding.text)) {
					const next = wordAt(source, code, nextCodeIndex(code, binding.end));
					if (next === undefined) break;
					binding = next;
				}
				if (binding !== word) unsupported(binding.start, "parameter property");
			}
			if (word.text === "this") {
				const colon = nextCodeIndex(code, word.end);
				if (source[colon] === ":") {
					const end = findTypeEnd(source, code, colon + 1, [",", ")"], filePath);
					blank(output, source, word.start, source[end] === "," ? end + 1 : end);
					i = end;
					continue;
				}
			}
			i = word.end - 1;
			continue;
		}
		if (char === "(" || char === "[" || char === "{") nested++;
		if (char === ")" || char === "]" || char === "}") nested--;
		if (nested === 0 && initialized && char === "<") {
			const end = matchingOrMinusOne(source, code, i, "<", ">");
			if (
				end > i &&
				end < close &&
				(output[i] !== 0 ||
					insideAssertionType(source, code, i) ||
					(typeArgumentFollower(source, code, end) &&
						expressionTypeArguments(source, code, i, end)))
			) {
				i = end;
				continue;
			}
		}
		if (nested === 0 && char === "=" && source[i + 1] !== ">") initialized = true;
		if (nested === 0 && char === ",") {
			initialized = false;
			atParameter = nextCodeIndex(code, i + 1);
		}
		if (nested === 0 && !initialized && char === "?") {
			const after = nextCodeIndex(code, i + 1);
			if (":,)".includes(source[after]!)) blank(output, source, i, i + 1);
		}
		if (nested === 0 && !initialized && char === ":") {
			const end = findTypeEnd(source, code, i + 1, [",", ")", "="], filePath);
			blank(output, source, i, trailingTriviaStart(source, code, i, end));
			i = end - 1;
		}
	}
}

/** Words after which an assertion type can take an object operand. */
const TYPE_OPERAND_WORDS = new Set(["extends", "is", "keyof", "readonly"]);

function isDigit(char: string | undefined): boolean {
	return char !== undefined && char >= "0" && char <= "9";
}

const typeNumberLiteral =
	/(?:0[xX][0-9a-fA-F](?:_?[0-9a-fA-F])*n?|0[bB][01](?:_?[01])*n?|0[oO][0-7](?:_?[0-7])*n?|[0-9](?:_?[0-9])*n|(?:[0-9](?:_?[0-9])*(?:\.(?:[0-9](?:_?[0-9])*)?)?|\.[0-9](?:_?[0-9])*)(?:[eE][+-]?[0-9](?:_?[0-9])*)?)/uy;

/**
 * Read the type before erasing it. A balanced span alone can contain invalid
 * types or even runtime calls, which would disappear before the JS parser sees it.
 */
class TypeSyntax {
	readonly source: string;
	readonly code: CodeMask;
	readonly limit: number;
	at: number;
	end: number;

	constructor(source: string, code: CodeMask, start: number, limit = source.length) {
		this.source = source;
		this.code = code;
		this.limit = limit;
		this.at = Math.min(nextCodeIndex(code, start), limit);
		this.end = start;
	}

	advance(end: number): void {
		this.end = end;
		this.at = Math.min(nextCodeIndex(this.code, end), this.limit);
	}

	take(text: string): boolean {
		if (this.at + text.length > this.limit || !this.source.startsWith(text, this.at))
			return false;
		this.advance(this.at + text.length);
		return true;
	}

	peekWord(): Word | undefined {
		return this.at < this.limit ? wordAt(this.source, this.code, this.at) : undefined;
	}

	takeWord(text: string): boolean {
		const word = this.peekWord();
		if (word?.text !== text) return false;
		this.advance(word.end);
		return true;
	}

	lineBreak(): boolean {
		return hasLineBreak(this.source, this.end, this.at);
	}

	type(conditional = true): boolean {
		this.take("|");
		if (!this.intersection(conditional)) return false;
		while (this.take("|")) {
			if (!this.intersection(conditional)) return false;
		}
		if (!conditional || this.lineBreak() || !this.takeWord("extends")) return true;
		return (
			this.type(false) && this.take("?") && this.type() && this.take(":") && this.type()
		);
	}

	intersection(conditional: boolean): boolean {
		this.take("&");
		if (!this.operand(conditional)) return false;
		while (this.take("&")) {
			if (!this.operand(conditional)) return false;
		}
		return true;
	}

	operand(conditional: boolean): boolean {
		if (this.takeWord("keyof") || this.takeWord("readonly") || this.takeWord("unique"))
			return this.operand(conditional);
		if (this.takeWord("infer")) {
			const name = this.peekWord();
			if (name === undefined) return false;
			this.advance(name.end);
			// A following `?` can belong to a conditional type on the inferred type.
			const end = this.end;
			if (this.takeWord("extends")) {
				if (!this.type(false)) return false;
				if (conditional && this.source[this.at] === "?") this.advance(end);
			}
		} else if (!this.primary()) {
			return false;
		}
		while (!this.lineBreak() && this.take("[")) {
			if (!this.take("]") && !(this.type() && this.take("]"))) return false;
		}
		return true;
	}

	primary(): boolean {
		const char = this.source[this.at];
		if (char === "(") {
			const close = matchingOrMinusOne(this.source, this.code, this.at, "(", ")");
			if (close < 0 || close >= this.limit) return false;
			const after = nextCodeIndex(this.code, close + 1);
			if (after <= this.limit && this.source.startsWith("=>", after)) {
				const start = this.at;
				const end = this.end;
				if (this.parameters()) return this.take("=>") && this.returnType();
				this.at = start;
				this.end = end;
			}
			return this.take("(") && this.type() && this.take(")");
		}
		const first = this.peekWord();
		if (
			first?.text === "abstract" &&
			wordAt(this.source, this.code, nextCodeIndex(this.code, first.end))?.text === "new"
		) {
			this.advance(first.end);
		}
		if (char === "<" || this.takeWord("new")) {
			return (
				this.typeParameters() && this.parameters() && this.take("=>") && this.returnType()
			);
		}
		if (this.take("{")) return this.members();
		if (this.take("[")) return this.tuple();
		const templateEnd = this.code.templateEnds.get(this.at);
		if (templateEnd !== undefined) return this.template(templateEnd);
		if (
			char === "-" ||
			char === "'" ||
			char === '"' ||
			isDigit(char) ||
			(char === "." && isDigit(this.source[this.at + 1]))
		) {
			const negative = this.take("-");
			return (!negative && this.stringLiteral()) || this.numberLiteral();
		}
		const query = this.takeWord("typeof");
		const name = this.peekWord();
		if (!name || statementOnlyWords.has(name.text)) return false;
		this.advance(name.end);
		if (
			!query &&
			(name.text === "true" ||
				name.text === "false" ||
				name.text === "this" ||
				name.text === "void" ||
				(this.source[this.at] !== "." && nonGenericTypeWords.has(name.text)))
		) {
			return true;
		}
		if (name.text === "import") {
			if (!this.take("(") || !this.stringLiteral()) return false;
			if (this.take(",") && !this.skipPair("{", "}")) return false;
			if (!this.take(")")) return false;
		}
		while (this.take(".")) {
			const member = this.peekWord();
			if (!member) return false;
			this.advance(member.end);
		}
		return this.source[this.at] !== "<" || this.lineBreak() || this.arguments();
	}

	numberLiteral(): boolean {
		typeNumberLiteral.lastIndex = this.at;
		if (!typeNumberLiteral.test(this.source)) return false;
		this.advance(typeNumberLiteral.lastIndex);
		return true;
	}

	template(end: number): boolean {
		for (let i = this.at + 1; i < end; i++) {
			if (this.source[i] === "\\") {
				i++;
			} else if (this.source[i] === "$" && this.source[i + 1] === "{") {
				this.advance(i + 2);
				if (!this.type() || !this.take("}")) return false;
				i = this.end - 1;
			}
		}
		this.advance(end);
		return true;
	}

	stringLiteral(): boolean {
		const char = this.source[this.at];
		if (char !== "'" && char !== '"') return false;
		this.advance(literalEnd(this.source, this.at));
		return true;
	}

	skipPair(open: string, close: string): boolean {
		const end =
			this.source[this.at] === open
				? matchingOrMinusOne(this.source, this.code, this.at, open, close)
				: -1;
		if (end < 0 || end >= this.limit) return false;
		this.advance(end + 1);
		return true;
	}

	arguments(): boolean {
		if (!this.take("<")) return false;
		while (!this.take(">")) {
			if (!this.type()) return false;
			if (!this.take(",")) return this.take(">");
		}
		return true;
	}

	typeParameters(): boolean {
		if (!this.take("<")) return true;
		while (!this.take(">")) {
			this.takeWord("const");
			this.takeWord("in");
			this.takeWord("out");
			const name = this.peekWord();
			if (!name) return false;
			this.advance(name.end);
			if (this.takeWord("extends") && !this.type()) return false;
			if (this.take("=") && !this.type()) return false;
			if (!this.take(",")) return this.take(">");
		}
		return true;
	}

	parameters(): boolean {
		if (!this.take("(")) return false;
		while (!this.take(")")) {
			this.take("...");
			const name = this.peekWord();
			if (name) this.advance(name.end);
			else if (!this.skipPair("{", "}") && !this.skipPair("[", "]")) return false;
			this.take("?");
			if (this.take(":") && !this.type()) return false;
			if (!this.take(",")) return this.take(")");
		}
		return true;
	}

	returnType(): boolean {
		const subject = this.peekWord();
		if (subject) {
			const asserted =
				subject.text === "asserts"
					? wordAt(this.source, this.code, nextCodeIndex(this.code, subject.end))
					: undefined;
			const end = (asserted ?? subject).end;
			const operator = wordAt(this.source, this.code, nextCodeIndex(this.code, end));
			if (operator?.text === "is" && !hasLineBreak(this.source, end, operator.start)) {
				this.advance(operator.end);
				return this.type();
			}
			if (asserted !== undefined) {
				this.advance(asserted.end);
				return true;
			}
		}
		return this.type();
	}

	tuple(): boolean {
		while (!this.take("]")) {
			this.take("...");
			const label = this.peekWord();
			if (label !== undefined) {
				let colon = nextCodeIndex(this.code, label.end);
				if (this.source[colon] === "?") colon = nextCodeIndex(this.code, colon + 1);
				if (this.source[colon] === ":") this.advance(colon + 1);
			}
			if (!this.type()) return false;
			this.take("?");
			if (!this.take(",")) return this.take("]");
		}
		return true;
	}

	members(): boolean {
		while (!this.take("}")) {
			if (!this.member()) return false;
			if (this.take(";") || this.take(",") || this.lineBreak()) continue;
			return this.take("}");
		}
		return true;
	}

	member(): boolean {
		const sign = this.take("+") || this.take("-");
		const word = this.peekWord();
		if (
			word !== undefined &&
			(word.text === "readonly" || word.text === "get" || word.text === "set")
		) {
			const next = nextCodeIndex(this.code, word.end);
			if (
				sign ||
				this.source[next] === "[" ||
				this.source[next] === "'" ||
				this.source[next] === '"' ||
				isIdentifierStartAt(this.source, next) ||
				isDigit(this.source[next])
			)
				this.advance(word.end);
		} else if (sign) {
			return false;
		}
		const first = this.source[this.at];
		if (first === "[") {
			if (!this.bracketMember()) return false;
		} else if (first !== "<" && first !== "(") {
			const name = this.peekWord();
			if (name) this.advance(name.end);
			else if (!this.stringLiteral() && !this.numberLiteral()) return false;
		}
		if (first === "[" && (this.take("+") || this.take("-"))) {
			if (!this.take("?")) return false;
		} else {
			this.take("?");
		}
		if (this.source[this.at] === "(" || this.source[this.at] === "<") {
			return (
				this.typeParameters() &&
				this.parameters() &&
				(!this.take(":") || this.returnType())
			);
		}
		return !this.take(":") || this.type();
	}

	bracketMember(): boolean {
		const name = wordAt(this.source, this.code, nextCodeIndex(this.code, this.at + 1));
		const separator = name === undefined ? -1 : nextCodeIndex(this.code, name.end);
		if (this.source[separator] === ":") {
			this.advance(separator + 1);
			return this.type() && this.take("]");
		}
		const operator = wordAt(this.source, this.code, separator);
		if (operator?.text !== "in") return this.skipPair("[", "]");
		this.advance(operator.end);
		return this.type() && (!this.takeWord("as") || this.type()) && this.take("]");
	}
}

function findTypeEnd(
	source: string,
	code: CodeMask,
	start: number,
	delimiters: Array<string>,
	filePath: string,
): number {
	const type = new TypeSyntax(source, code, start);
	const returnType = delimiters.includes("{") && !delimiters.includes("=");
	if (!(returnType ? type.returnType() : type.type()))
		fail(filePath, type.at, "malformed type annotations");
	if (
		type.at === source.length ||
		delimiters.includes(source[type.at]!) ||
		(delimiters.includes(";") && source[type.at] === "}") ||
		(returnType && source.startsWith("=>", type.at))
	)
		return type.at;
	if (delimiters.includes(";") && type.lineBreak()) return type.end;
	fail(filePath, type.at, "malformed type annotations");
}
/** Exclude trailing trivia from a span ending at the next syntactic token. */
function trailingTriviaStart(
	source: string,
	code: CodeMask,
	start: number,
	end: number,
): number {
	let i = start;
	let last = start;
	while (i < end) {
		const char = source[i]!;
		if (code.live[i] && (char === '"' || char === "'")) {
			i = literalEnd(source, i);
			last = i;
		} else if (code.live[i] && char === "`") {
			i = code.templateEnds.get(i)!;
			last = i;
		} else if (code.live[i] && !isWhitespace(char)) {
			last = ++i;
		} else {
			i++;
		}
	}
	return last;
}

function outputUnit(output: Uint16Array, source: string, i: number): number {
	return output[i] || source.charCodeAt(i);
}

function blank(output: Uint16Array, source: string, start: number, end: number): void {
	for (let i = start; i < end; i++) {
		const unit = source.charCodeAt(i);
		if (isWhitespaceUnit(unit)) continue;
		// SWC preserves both UTF-8 byte positions and UTF-16 columns with spaces of
		// the same encoding width. A surrogate pair needs two UTF-16 code units.
		if (unit >= 0xd800 && unit <= 0xdbff) {
			const low = source.charCodeAt(i + 1);
			if (low >= 0xdc00 && low <= 0xdfff) {
				output[i++] = 32;
				output[i] = 0xfeff;
				continue;
			}
		}
		output[i] = unit < 0x80 ? 32 : unit < 0x800 ? 0xa0 : 0x2002;
	}
}

function nextCodeIndex(code: CodeMask, start: number): number {
	const live = code.live;
	let i = start;
	while (i < live.length && live[i] !== token) i++;
	return i;
}

function previousCodeIndex(code: CodeMask, start: number): number {
	const live = code.live;
	let i = start;
	while (i >= 0 && live[i] !== token) i--;
	return i;
}

function nextSyntaxIndex(source: string, code: CodeMask, start: number): number {
	let i = start;
	while (i < source.length) {
		const char = source[i]!;
		if (isWhitespace(char)) {
			i++;
			continue;
		}
		if (code.live[i] || (char === "/" && source[i + 1] !== "/" && source[i + 1] !== "*"))
			return i;
		while (i < source.length && !code.live[i]) i++;
	}
	return i;
}

function findCodeChar(
	source: string,
	code: CodeMask,
	char: string,
	start: number,
): number {
	for (let i = start; i < source.length; i++)
		if (code.live[i] && source[i] === char) return i;
	return -1;
}

function findStatementEnd(
	source: string,
	code: CodeMask,
	start: number,
	filePath: string,
): number {
	let parentheses = 0;
	let brackets = 0;
	let braces = 0;
	let angles = 0;
	for (let i = start; i < source.length; i++) {
		if (!code.live[i]) continue;
		const char = source[i]!;
		if (char === "(") parentheses++;
		else if (char === ")" && parentheses > 0) parentheses--;
		else if (char === "[") brackets++;
		else if (char === "]" && brackets > 0) brackets--;
		else if (char === "{") braces++;
		else if (char === "}" && braces > 0) braces--;
		else if (char === "<") angles++;
		else if (char === ">" && angles > 0) angles--;
		else if (
			char === ";" &&
			parentheses === 0 &&
			brackets === 0 &&
			braces === 0 &&
			angles === 0
		) {
			return i + 1;
		}
	}
	fail(filePath, start, "semicolon-less type declarations");
}

function matching(
	source: string,
	code: CodeMask,
	start: number,
	open: string,
	close: string,
	filePath: string,
): number {
	const match = matchingOrMinusOne(source, code, start, open, close);
	if (match < 0) fail(filePath, start, `unbalanced '${open}' syntax`);
	return match;
}

function matchingOrMinusOne(
	source: string,
	code: CodeMask,
	start: number,
	open: string,
	close: string,
): number {
	if (open === "<") return anglePartnerOrMinusOne(source, code, start);
	let depth = 0;
	for (let i = start; i < source.length; i++) {
		if (!code.live[i]) continue;
		if (source[i] === open) depth++;
		if (source[i] === close && --depth === 0) return i;
	}
	return -1;
}

/** The `>` closing the type list that opens at a `<`, or the `<` opening the one a `>` closes; -1 if none. */
function anglePartnerOrMinusOne(source: string, code: CodeMask, angle: number): number {
	let pairs = code.anglePairs;
	if (pairs === undefined) {
		pairs = pairAngles(source, code);
		code.anglePairs = pairs;
	}
	return pairs.get(angle) ?? -1;
}

/**
 * Pair every `<` with the `>` that would close it as a type list, in one pass.
 * Such a list never holds a `;` outside an object type, an unbalanced bracket,
 * or a `>` at another bracket depth, so those end the `<` entries they cut
 * off: a `<` comparison then stays unpaired instead of reaching a `>`
 * statements later. The `>` of an arrow never closes a list.
 */
function pairAngles(source: string, code: CodeMask): Map<number, number> {
	const pairs = new Map<number, number>();
	const opens: Array<number> = [];
	const depths: Array<number> = [];
	let depth = 0;
	for (const i of code.angleSites) {
		if (!code.live[i]) continue;
		const char = source[i]!;
		if (char === "<") {
			opens.push(i);
			depths.push(depth);
		} else if (char === ">" && source[i - 1] !== "=") {
			if (depths[depths.length - 1] === depth) {
				const open = opens.pop()!;
				depths.pop();
				pairs.set(open, i);
				pairs.set(i, open);
			}
		} else if (char === "(" || char === "[" || char === "{") {
			depth++;
		} else if (char === ")" || char === "]" || char === "}" || char === ";") {
			if (char !== ";") depth--;
			while (
				depths.length > 0 &&
				depths[depths.length - 1]! >= depth + (char === ";" ? 0 : 1)
			) {
				opens.pop();
				depths.pop();
			}
		}
	}
	return pairs;
}

function matchingBackward(
	source: string,
	code: CodeMask,
	start: number,
	open: string,
	close: string,
	filePath: string,
): number {
	const match = matchingBackwardOrMinusOne(source, code, start, open, close);
	if (match < 0) fail(filePath, start, `unbalanced '${close}' syntax`);
	return match;
}

function matchingBackwardOrMinusOne(
	source: string,
	code: CodeMask,
	start: number,
	open: string,
	close: string,
): number {
	if (open === "<") return anglePartnerOrMinusOne(source, code, start);
	let depth = 0;
	for (let i = start; i >= 0; i--) {
		if (!code.live[i]) continue;
		if (source[i] === close && !(open === "<" && close === ">" && source[i - 1] === "="))
			depth++;
		if (source[i] === open && --depth === 0) return i;
	}
	return -1;
}
