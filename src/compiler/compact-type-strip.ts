/**
 * Cache identity of this stripper's erasure behavior. Bump it whenever a change
 * can produce different output for source that already stripped successfully;
 * the compiler includes it in the producer identity of every record.
 */
export const TYPE_STRIPPER_IDENTITY = "compact-type-strip-v11";

/**
 * Erase types in place: every type span becomes spaces, so the result has the
 * same UTF-16 length, line breaks, and column positions as the input and needs no
 * source map. Throws on syntax outside the strip-only contract.
 */
export function stripCompactTypes(source: string, filePath = "<typescript>"): string {
	const code = lexicalCodeMask(source, filePath);
	const output = source.split("");
	let words = scanWords(source, code);

	blankAmbientDeclarations(source, code, output, words, filePath);
	blankTypeOnlyNamespaces(source, code, output, words, filePath);
	words = maskErased(source, code, output, words);
	rejectUnsupported(source, code, words, filePath);
	blankTopLevelTypeDeclarations(source, code, output, words, filePath);
	words = maskErased(source, code, output, words);
	blankInlineTypeSpecifiers(source, code, output, words, filePath);
	blankClassSyntax(source, code, output, words, filePath);
	blankGenericSyntax(source, code, output, words, filePath);
	blankVariableAnnotations(source, code, output, words, filePath);
	blankFunctionAnnotations(source, code, output, words, filePath);
	blankCatchAnnotations(source, code, output, words, filePath);
	blankMethodAnnotations(source, code, output, filePath);
	blankArrowAnnotations(source, code, output, filePath);
	blankTypeAssertions(source, code, output, words, filePath);
	blankNonNullAssertions(source, code, output);
	rejectAngleBracketAssertions(source, code, output, filePath);

	return output.join("");
}

interface Word {
	text: string;
	start: number;
	end: number;
}

/**
 * Turn whole erased declarations into trivia. The later passes recognize
 * annotations and statements by their tokens, and would otherwise read the
 * contents of an erased `declare` or type declaration as live code.
 */
function maskErased(
	source: string,
	code: CodeMask,
	output: Array<string>,
	words: Array<Word>,
): Array<Word> {
	for (let i = 0; i < source.length; i++) {
		if (code[i] && output[i] !== source[i]) code[i] = false;
	}
	anglePairs.delete(code);
	return words.filter((word) => code[word.start]);
}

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
		`Compact TypeScript stripper does not support ${syntax} in ${filePath} at offset ${offset}`,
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
function isIdentifierStart(char: string | undefined): boolean {
	if (char === undefined) return false;
	if (char < "\x80") {
		return (
			(char >= "a" && char <= "z") ||
			(char >= "A" && char <= "Z") ||
			char === "_" ||
			char === "$" ||
			char === "\\"
		);
	}
	return nonAsciiIdentifierStart.test(char);
}

function isIdentifierPart(char: string | undefined): boolean {
	if (char === undefined) return false;
	if (char < "\x80") return isIdentifierStart(char) || (char >= "0" && char <= "9");
	return char === "\u200C" || char === "\u200D" || nonAsciiIdentifierPart.test(char);
}

type CodeMask = Array<boolean> & { readonly templateEnds: Map<number, number> };

function lexicalCodeMask(source: string, filePath: string): CodeMask {
	const code = Object.assign(new Array<boolean>(source.length).fill(true), {
		templateEnds: new Map<number, number>(),
	});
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
	const markComment = (start: number): number => {
		let i = start;
		code[i++] = false;
		code[i++] = false;
		if (source[start + 1] === "/") {
			while (i < source.length && !isLineBreak(source[i]!)) code[i++] = false;
			return i;
		}
		while (i < source.length && !(source[i] === "*" && source[i + 1] === "/")) {
			code[i++] = false;
		}
		if (i >= source.length) fail(filePath, start, "unterminated block comments");
		code[i++] = false;
		code[i++] = false;
		return i;
	};
	const markQuoted = (start: number): number => {
		const quote = source[start]!;
		let i = start;
		// Keep the opening quote visible to the syntax scanners while masking the
		// literal body. Type positions may consist entirely of literal types (for
		// example `role: "admin" | "teacher"`), so treating the whole token as
		// trivia made annotation scanners report an empty type.
		code[i++] = true;
		while (i < source.length) {
			code[i] = false;
			if (source[i] === "\\") {
				i++;
				if (i < source.length) code[i++] = false;
				continue;
			}
			if (source[i++] === quote) return i;
		}
		fail(filePath, start, "unterminated strings");
	};
	const canStartRegex = (position: number): boolean => {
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
			!code[rawPrevious] &&
			(source[rawPrevious] === '"' ||
				source[rawPrevious] === "'" ||
				source[rawPrevious] === "`")
		)
			return false;
		const previous = previousCodeIndex(source, code, position - 1);
		if (previous < 0) return true;
		if (source[previous] === ">" && closesAssertionGeneric(source, code, previous)) {
			return false;
		}
		// A postfix `!` is a non-null assertion, so `value! / 2` divides.
		if (source[previous] === "!") {
			let operand = previous;
			while (source[operand] === "!")
				operand = previousCodeIndex(source, code, operand - 1);
			const word = wordAtPreviousCode(source, code, operand + 1);
			return !(
				source[operand] === ")" ||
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
		let i = start;
		let inClass = false;
		code[i++] = false;
		while (i < source.length) {
			code[i] = false;
			if (source[i] === "\\") {
				i++;
				if (i < source.length) code[i++] = false;
				continue;
			}
			if (source[i] === "[") inClass = true;
			else if (source[i] === "]") inClass = false;
			else if (source[i] === "/" && !inClass) {
				i++;
				while (i < source.length && isIdentifierPart(source[i])) code[i++] = false;
				return i;
			}
			if (source[i] === "\n" || source[i] === "\r")
				fail(filePath, start, "unterminated regular expressions");
			i++;
		}
		fail(filePath, start, "unterminated regular expressions");
	};
	const markTemplateExpression = (start: number): number => {
		let depth = 1;
		let i = start;
		while (i < source.length) {
			const char = source[i]!;
			const next = source[i + 1];
			if (char === "/" && (next === "/" || next === "*")) {
				i = markComment(i);
				continue;
			}
			if (char === "/" && canStartRegex(i)) {
				i = markRegex(i);
				continue;
			}
			if (char === '"' || char === "'") {
				i = markQuoted(i);
				continue;
			}
			if (char === "`") {
				i = markTemplate(i);
				continue;
			}
			if (char === "{") depth++;
			else if (char === "}" && --depth === 0) return i + 1;
			i++;
		}
		fail(filePath, start, "unterminated template expressions");
	};
	function markTemplate(start: number): number {
		let i = start;
		code[i++] = true;
		while (i < source.length) {
			code[i] = false;
			if (source[i] === "\\") {
				i++;
				if (i < source.length) code[i++] = false;
				continue;
			}
			if (source[i] === "`") {
				code[i] = false;
				code.templateEnds.set(start, i + 1);
				return i + 1;
			}
			if (source[i] === "$" && source[i + 1] === "{") {
				code[i++] = true;
				code[i++] = true;
				i = markTemplateExpression(i);
				continue;
			}
			i++;
		}
		fail(filePath, start, "unterminated templates");
	}
	let i = 0;
	// A leading hashbang is host trivia, not code; `#!/usr/bin/env node` would
	// otherwise lex as a regular expression.
	if (source.startsWith("#!")) {
		while (i < source.length && !isLineBreak(source[i]!)) code[i++] = false;
	}
	while (i < source.length) {
		const char = source[i]!;
		const next = source[i + 1];
		if (char === "/" && (next === "/" || next === "*")) {
			i = markComment(i);
		} else if (char === "/" && canStartRegex(i)) {
			i = markRegex(i);
		} else if (char === '"' || char === "'") {
			i = markQuoted(i);
		} else if (char === "`") {
			i = markTemplate(i);
		} else {
			i++;
		}
	}
	return code;
}

/**
 * Whether the `>` at `close` ends type arguments in an `as` or `satisfies`
 * type, as in `value as Box<T> / 2`. The lexer asks this before the code mask
 * is complete, so it scans back instead of using the pairing of `pairAngles`,
 * and stops where a type argument list cannot reach: at a `;` or `=`, or an
 * unbalanced bracket.
 */
function closesAssertionGeneric(source: string, code: CodeMask, close: number): boolean {
	let angles = 0;
	let brackets = 0;
	let open = -1;
	for (let i = close; i >= 0; i--) {
		if (!code[i]) continue;
		const char = source[i]!;
		if (char === ">" && source[i - 1] !== "=") angles++;
		else if (char === "<" && --angles === 0) {
			open = i;
			break;
		} else if (char === ")" || char === "]" || char === "}") brackets++;
		else if (char === "(" || char === "[" || char === "{") {
			if (--brackets < 0) return false;
		} else if (
			brackets === 0 &&
			(char === ";" || (char === "=" && source[i + 1] !== ">"))
		)
			return false;
	}
	if (open < 0) return false;
	let cursor = open;
	while (cursor > 0) {
		const word = wordAtPreviousCode(source, code, cursor);
		if (word) {
			if (word.text === "as" || word.text === "satisfies") return true;
			cursor = word.start;
			continue;
		}
		const previous = previousCodeIndex(source, code, cursor - 1);
		if (source[previous] !== ".") return false;
		cursor = previous;
	}
	return false;
}

function scanWords(source: string, code: CodeMask): Array<Word> {
	const words: Array<Word> = [];
	let i = 0;
	while (i < source.length) {
		if (!code[i] || !isIdentifierStart(source[i])) {
			i++;
			continue;
		}
		const start = i++;
		while (i < source.length && code[i] && isIdentifierPart(source[i])) i++;
		words.push({ text: source.slice(start, i), start, end: i });
	}
	return words;
}

function rejectUnsupported(
	source: string,
	code: CodeMask,
	words: Array<Word>,
	filePath: string,
): void {
	for (let wi = 0; wi < words.length; wi++) {
		const word = words[wi]!;
		const enumStart = words[wi - 1]?.text === "const" ? words[wi - 1]!.start : word.start;
		if (word.text === "enum" && isDeclarationPosition(source, code, enumStart)) {
			const name = wordAt(source, code, nextCodeIndex(source, code, word.end));
			if (name && source[nextCodeIndex(source, code, name.end)] === "{") {
				unsupported(enumStart, "enum");
			}
		}
		if (word.text === "import") {
			const immediate = nextCodeIndex(source, code, word.end);
			if (!isIdentifierStart(source[immediate])) continue;
			const binding = words[wi + 1];
			if (binding && source[nextCodeIndex(source, code, binding.end)] === "=") {
				unsupported(word.start, "import equals declaration");
			}
		}
		if (
			word.text === "export" &&
			source[nextCodeIndex(source, code, word.end)] === "=" &&
			!isClassBodyMember(source, code, words, word.start)
		) {
			unsupported(word.start, "export assignment");
		}
	}

	for (let i = 0; i < source.length; i++) {
		if (!code[i]) continue;
		if (source[i] === "@") fail(filePath, i, "decorators");
		if (source[i] === "?" && source[nextCodeIndex(source, code, i + 1)] === ":") continue;
	}
}

function blankAmbientDeclarations(
	source: string,
	code: CodeMask,
	output: Array<string>,
	words: Array<Word>,
	filePath: string,
): void {
	for (let wi = 0; wi < words.length; wi++) {
		const word = words[wi]!;
		if (word.text !== "declare") continue;
		// Class member modifiers such as `public` may precede `declare`.
		const modifierStart = classMemberModifiersStart(source, code, word.start);
		if (!isDeclarationPosition(source, code, modifierStart)) continue;
		const immediate = nextCodeIndex(source, code, word.end);
		if ("(:=;?!<,}".includes(source[immediate]!)) continue;
		const declaration = words[wi + 1];
		if (!declaration) fail(filePath, word.start, "malformed declare syntax");
		const keyword =
			declaration.text === "const" || declaration.text === "abstract"
				? (words[wi + 2] ?? declaration)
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
			const semicolon = nextCodeIndex(source, code, close + 1);
			end = source[semicolon] === ";" ? semicolon + 1 : close + 1;
		} else if (declaration.text === "type") {
			const name = wordAt(source, code, nextCodeIndex(source, code, declaration.end));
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
	const name = nextCodeIndex(source, code, module.end);
	if (source[name] !== '"' && source[name] !== "'") return -1;
	const nameEnd = literalEnd(source, name);
	const next = nextCodeIndex(source, code, nameEnd);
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
		i = nextCodeIndex(source, code, i);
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
	let equals = nextCodeIndex(source, code, name.end);
	if (source[equals] === "<") {
		equals = nextCodeIndex(
			source,
			code,
			matching(source, code, equals, "<", ">", filePath) + 1,
		);
	}
	if (source[equals] !== "=") fail(filePath, name.start, "malformed type aliases");
	const end = findTypeEnd(source, code, equals + 1, [";"], filePath);
	return source[end] === ";" ? end + 1 : end;
}

/** Whether `name` begins `type Name<Parameters> =`, the shape of a type alias. */
function startsTypeAlias(source: string, code: CodeMask, name: Word): boolean {
	let next = nextCodeIndex(source, code, name.end);
	if (source[next] === "<") {
		const close = matchingOrMinusOne(source, code, next, "<", ">");
		if (close < 0) return false;
		next = nextCodeIndex(source, code, close + 1);
	}
	return source[next] === "=" && source[next + 1] !== "=" && source[next + 1] !== ">";
}

function blankTypeOnlyNamespaces(
	source: string,
	code: CodeMask,
	output: Array<string>,
	words: Array<Word>,
	filePath: string,
): void {
	for (const word of words) {
		if (
			(word.text !== "namespace" && word.text !== "module") ||
			!isDeclarationPosition(source, code, word.start)
		)
			continue;
		const immediate = nextCodeIndex(source, code, word.end);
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
		const strippedBody = stripCompactTypes(body, filePath);
		if (!onlyTriviaAndSemicolons(strippedBody)) {
			unsupported(declarationStart(source, code, word), "namespace declaration");
		}
		const semicolon = nextCodeIndex(source, code, close + 1);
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
				while (i < source.length && source[i] !== "\n") i++;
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
	const previous = previousCodeIndex(source, code, position - 1);
	if (previous < 0) return true;
	if (source[previous] === ";" || source[previous] === "{" || source[previous] === "}")
		return true;
	const previousWord = wordAtPreviousCode(source, code, position);
	if (previousWord?.text === "export" || previousWord?.text === "declare") return true;
	// A line break ends a statement that cannot continue with an identifier, and a
	// contextual keyword only declares when its operand follows on the same line.
	const word = wordAt(source, code, position);
	const next = word === undefined ? -1 : nextCodeIndex(source, code, word.end);
	return (
		next >= 0 &&
		hasLineBreak(source, previous, position) &&
		!hasLineBreak(source, word!.end, next) &&
		(isIdentifierPart(source[previous]) || ")]'\"`".includes(source[previous]!))
	);
}

function isClassBodyMember(
	source: string,
	code: CodeMask,
	words: Array<Word>,
	position: number,
): boolean {
	let depth = 0;
	let bodyOpen = -1;
	for (let i = previousCodeIndex(source, code, position - 1); i >= 0; i--) {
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
	for (let wi = words.length - 1; wi >= 0; wi--) {
		const candidate = words[wi]!;
		if (candidate.text === "class" && candidate.end <= bodyOpen) {
			classWord = candidate;
			break;
		}
	}
	if (!classWord) return false;
	for (let i = classWord.end; i < bodyOpen; i++) {
		if (code[i] && (source[i] === ";" || source[i] === "{" || source[i] === "}")) {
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
	let i = previousCodeIndex(source, code, as.start - 1);
	while (source[i] !== "{") {
		if (source[i] === "," || source[i] === '"' || source[i] === "'") {
			i = previousCodeIndex(source, code, i - 1);
			continue;
		}
		const name = wordAtPreviousCode(source, code, i + 1);
		if (name === undefined) return false;
		i = previousCodeIndex(source, code, name.start - 1);
	}
	let keyword = wordAtPreviousCode(source, code, i);
	if (keyword?.text === "type") keyword = wordAtPreviousCode(source, code, keyword.start);
	if (keyword?.text === "import" || keyword?.text === "export") return true;
	// `import name, { a as b } from "module"`
	const comma = previousCodeIndex(source, code, i - 1);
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
	output: Array<string>,
	words: Array<Word>,
	filePath: string,
): void {
	let depth = 0;
	for (let wi = 0; wi < words.length; wi++) {
		const word = words[wi]!;
		for (let i = wi === 0 ? 0 : words[wi - 1]!.end; i < word.start; i++) {
			if (!code[i]) continue;
			if (source[i] === "{" || source[i] === "(" || source[i] === "[") depth++;
			if (source[i] === "}" || source[i] === ")" || source[i] === "]") depth--;
		}
		if (output[word.start] !== source[word.start]) continue;
		if (depth !== 0) {
			// Type aliases and interfaces are also erasable block-level declarations.
			// Restrict the compact recognizer to statement boundaries so ordinary
			// runtime uses of contextual names such as `type` remain untouched.
			const before = previousCodeIndex(source, code, word.start - 1);
			if (!"{;}".includes(source[before]!)) continue;
			if (word.text === "type") {
				const name = wordAt(source, code, nextCodeIndex(source, code, word.end));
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
				const name = wordAt(source, code, nextCodeIndex(source, code, word.end));
				if (name === undefined) continue;
				const open = findCodeChar(source, code, "{", name.end);
				if (open < 0 || hasStatementBoundary(source, code, name.end, open)) continue;
				const close = matching(source, code, open, "{", "}", filePath);
				const semicolon = nextCodeIndex(source, code, close + 1);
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
		const next = words[wi + 1];
		if (
			word.text === "import" &&
			next?.text === "type" &&
			nextCodeIndex(source, code, word.end) === next.start
		) {
			const afterType = nextCodeIndex(source, code, next.end);
			if (source[afterType] === "{") {
				const close = matching(source, code, afterType, "{", "}", filePath);
				validateNamedTypeSpecifiers(source, code, afterType, close, filePath);
				const from = wordAt(source, code, nextCodeIndex(source, code, close + 1));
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
				!wordAt(source, code, nextCodeIndex(source, code, binding.end))
			)
				continue;
			if (source[afterType] === "*") {
				const as = wordAt(source, code, nextCodeIndex(source, code, afterType + 1));
				binding =
					as?.text === "as"
						? wordAt(source, code, nextCodeIndex(source, code, as.end))
						: undefined;
			}
			const from =
				binding && wordAt(source, code, nextCodeIndex(source, code, binding.end));
			if (from?.text !== "from")
				fail(filePath, word.start, "malformed import type declarations");
			const end = moduleSpecifierStatementEnd(source, code, from.end, filePath);
			blankTypeDeclaration(output, source, code, start, end);
			continue;
		}

		if (
			word.text === "export" &&
			next?.text === "type" &&
			nextCodeIndex(source, code, word.end) === next.start
		) {
			const afterType = nextCodeIndex(source, code, next.end);
			if (source[afterType] === "*") {
				let from = wordAt(source, code, nextCodeIndex(source, code, afterType + 1));
				if (from?.text === "as") {
					const namespace = moduleNameAt(
						source,
						code,
						nextCodeIndex(source, code, from.end),
					);
					from =
						namespace && wordAt(source, code, nextCodeIndex(source, code, namespace.end));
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
				const afterClose = nextCodeIndex(source, code, close + 1);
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
			word.text === "export" && next?.text === "default" ? words[wi + 2] : next;
		if (
			word.text === "export" &&
			exported?.text === "interface" &&
			wordAt(source, code, nextCodeIndex(source, code, exported.end)) !== undefined
		) {
			const name = wordAt(source, code, nextCodeIndex(source, code, exported.end));
			if (!name) fail(filePath, word.start, "malformed interface declarations");
			const open = findInterfaceBody(source, code, name.end);
			if (open < 0) {
				fail(filePath, word.start, "malformed interface declarations");
			}
			const close = matching(source, code, open, "{", "}", filePath);
			const semicolon = nextCodeIndex(source, code, close + 1);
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
			const name = wordAt(source, code, nextCodeIndex(source, code, word.end));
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
			const name = wordAt(source, code, nextCodeIndex(source, code, word.end));
			if (!name) continue;
			const open = findInterfaceBody(source, code, name.end);
			if (open < 0) continue;
			const close = matching(source, code, open, "{", "}", filePath);
			const semicolon = nextCodeIndex(source, code, close + 1);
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
		if (!code[i]) continue;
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
	output: Array<string>,
	source: string,
	code: CodeMask,
	start: number,
	end: number,
): void {
	blank(output, source, start, end);
	const previous = previousCodeIndex(source, code, start - 1);
	const next = nextSyntaxIndex(source, code, end);
	if (previous >= 0 && source[previous] !== ";" && "([`+-/".includes(source[next] ?? ";"))
		output[start] = ";";
}

/** Index after the string literal that opens at `quote`. */
function literalEnd(source: string, quote: number): number {
	let end = quote + 1;
	while (end < source.length && source[end] !== source[quote]) {
		end += source[end] === "\\" ? 2 : 1;
	}
	return end + 1;
}

function isLineBreak(char: string): boolean {
	return char === "\n" || char === "\r" || char === "\u2028" || char === "\u2029";
}

function isWhitespace(char: string): boolean {
	return char < "\x80"
		? char === " " || (char >= "\t" && char <= "\r")
		: /\s/u.test(char);
}

function hasLineBreak(source: string, start: number, end: number): boolean {
	for (let i = start; i < end; i++) {
		if (isLineBreak(source[i]!)) return true;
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
		if (code[i] && (source[i] === ";" || source[i] === "{" || source[i] === "}"))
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
	output: Array<string>,
	words: Array<Word>,
	filePath: string,
): void {
	for (let wi = 0; wi < words.length; wi++) {
		const word = words[wi]!;
		if (word.text !== "import" && word.text !== "export") continue;
		let open = nextCodeIndex(source, code, word.end);
		if (word.text === "import" && source[open] !== "{") {
			const defaultBinding = wordAt(source, code, open);
			if (defaultBinding === undefined) continue;
			const comma = nextCodeIndex(source, code, defaultBinding.end);
			if (source[comma] !== ",") continue;
			open = nextCodeIndex(source, code, comma + 1);
		}
		if (source[open] !== "{") continue;
		const close = matching(source, code, open, "{", "}", filePath);
		let i = nextCodeIndex(source, code, open + 1);
		while (i < close) {
			const specifier = moduleNameAt(source, code, i);
			if (!specifier) fail(filePath, i, "malformed named import or export specifiers");
			if (specifier.text === "type") {
				let end = nextCodeIndex(source, code, specifier.end);
				const imported = moduleNameAt(source, code, end);
				if (!imported) {
					if (source[end] === "," || source[end] === "}") {
						i = source[end] === "," ? nextCodeIndex(source, code, end + 1) : end;
						continue;
					}
					fail(filePath, i, "malformed inline type specifiers");
				}
				end = nextCodeIndex(source, code, imported.end);
				const asWord = wordAt(source, code, end);
				if (asWord?.text === "as") {
					const alias = moduleNameAt(
						source,
						code,
						nextCodeIndex(source, code, asWord.end),
					);
					if (!alias) fail(filePath, end, "malformed inline type specifiers");
					end = nextCodeIndex(source, code, alias.end);
				}
				if (source[end] === ",") end++;
				blank(output, source, specifier.start, end);
				i = nextCodeIndex(source, code, end);
				continue;
			}
			i = nextCodeIndex(source, code, specifier.end);
			const asWord = wordAt(source, code, i);
			if (asWord?.text === "as") {
				const alias = moduleNameAt(source, code, nextCodeIndex(source, code, asWord.end));
				if (!alias) fail(filePath, i, "malformed named import or export specifiers");
				i = nextCodeIndex(source, code, alias.end);
			}
			if (source[i] === ",") i = nextCodeIndex(source, code, i + 1);
			else if (i < close)
				fail(filePath, i, "malformed named import or export specifiers");
		}
	}
}

function blankClassSyntax(
	source: string,
	code: CodeMask,
	output: Array<string>,
	words: Array<Word>,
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
	for (const classWord of words) {
		if (classWord.text !== "class") continue;
		const beforeClass = wordAtPreviousCode(source, code, classWord.start);
		if (beforeClass?.text === "abstract") {
			blank(output, source, beforeClass.start, beforeClass.end);
		}

		if (source[previousCodeIndex(source, code, classWord.start - 1)] === ".") continue;
		let header = nextCodeIndex(source, code, classWord.end);
		// A class expression may omit its name.
		const name = wordAt(source, code, header);
		if (name !== undefined && name.text !== "extends" && name.text !== "implements")
			header = nextCodeIndex(source, code, name.end);
		else if (name === undefined && source[header] !== "{" && source[header] !== "<")
			continue;
		if (source[header] === "<") {
			const close = matching(source, code, header, "<", ">", filePath);
			// `class<T>() {}` is a generic method named `class`.
			if (name === undefined && source[nextCodeIndex(source, code, close + 1)] === "(")
				continue;
			blank(output, source, header, close + 1);
			header = nextCodeIndex(source, code, close + 1);
		}
		// Heritage type arguments may contain object types.
		let bodyOpen = findInterfaceBody(source, code, header);
		if (bodyOpen < 0) bodyOpen = findCodeChar(source, code, "{", header);
		if (bodyOpen < 0) fail(filePath, classWord.start, "malformed classes");
		const bodyClose = matching(source, code, bodyOpen, "{", "}", filePath);
		for (let open = header; open < bodyOpen; open++) {
			if (!code[open] || source[open] !== "<") continue;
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
	output: Array<string>,
	bodyOpen: number,
	bodyClose: number,
	modifiers: Set<string>,
	filePath: string,
): void {
	let braces = 0;
	let parentheses = 0;
	let brackets = 0;
	for (let i = bodyOpen + 1; i < bodyClose; i++) {
		if (!code[i]) continue;
		let char = source[i]!;
		const atMemberLevel = braces === 0 && parentheses === 0 && brackets === 0;
		let genericOpen = -1;
		let keyStart = -1;
		let optionalMark = -1;
		if (atMemberLevel && (char === "<" || char === "(")) {
			optionalMark = previousCodeIndex(source, code, i - 1);
			if (source[optionalMark] !== "?" || source[optionalMark - 1] === "?")
				optionalMark = -1;
		}
		if (atMemberLevel && char === "<") {
			keyStart = methodKeyStart(source, code, optionalMark < 0 ? i : optionalMark);
			const genericClose =
				keyStart < 0 ? -1 : matchingOrMinusOne(source, code, i, "<", ">");
			if (genericClose >= 0) {
				const parameters = nextCodeIndex(source, code, genericClose + 1);
				if (source[parameters] === "(") {
					genericOpen = i;
					i = parameters;
					char = "(";
				}
			}
		}
		if (atMemberLevel && char === "[" && isIndexSignature(source, code, i)) {
			const start = classMemberModifiersStart(source, code, i);
			const close = matching(source, code, i, "[", "]", filePath);
			const colon = nextCodeIndex(source, code, close + 1);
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
			const after = nextCodeIndex(source, code, close + 1);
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
			i = close;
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
			const afterWord = nextCodeIndex(source, code, word.end);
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
			const after = nextCodeIndex(source, code, i + 1);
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
		if (char === "!" && source[nextCodeIndex(source, code, i + 1)] === ":") {
			blank(output, source, i, i + 1);
			continue;
		}
		if (char === ":") {
			const end = findTypeEnd(source, code, i + 1, ["=", ";", "{"], filePath);
			blank(output, source, i, trailingTriviaStart(source, code, i, end));
			// Without its annotation, a field named like a modifier would apply to
			// the member on the next line, so it needs its own terminator.
			let keyEnd = previousCodeIndex(source, code, i - 1);
			if (source[keyEnd] === "?" || source[keyEnd] === "!")
				keyEnd = previousCodeIndex(source, code, keyEnd - 1);
			const key = wordAtPreviousCode(source, code, keyEnd + 1);
			if (
				key !== undefined &&
				(key.text === "get" || key.text === "set" || key.text === "static") &&
				!"=;}".includes(source[nextCodeIndex(source, code, end)] ?? "}")
			)
				output[i] = ";";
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
		const previous = previousCodeIndex(source, code, start - 1);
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
	output: Array<string>,
	bodyOpen: number,
	start: number,
): boolean {
	let previous = start - 1;
	while (previous > bodyOpen && (!code[previous] || /\s/u.test(output[previous]!)))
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
	const name = wordAt(source, code, nextCodeIndex(source, code, open + 1));
	return name !== undefined && source[nextCodeIndex(source, code, name.end)] === ":";
}

function findWordInRange(
	source: string,
	code: CodeMask,
	start: number,
	end: number,
	text: string,
): Word | undefined {
	for (let i = start; i < end; i++) {
		if (!code[i] || !isIdentifierStart(source[i])) continue;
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
	const end = previousCodeIndex(source, code, position - 1) + 1;
	if (end <= 0 || !isIdentifierPart(source[end - 1])) return undefined;
	let start = end - 1;
	while (start > 0 && code[start - 1] && isIdentifierPart(source[start - 1])) start--;
	return { text: source.slice(start, end), start, end };
}

function blankGenericSyntax(
	source: string,
	code: CodeMask,
	output: Array<string>,
	words: Array<Word>,
	filePath: string,
): void {
	const containsExpressionSyntax = (open: number, close: number): boolean => {
		let braces = 0;
		for (let index = open + 1; index < close; index++) {
			if (!code[index]) continue;
			// Types admit unions and intersections, but never runtime short-circuit operators.
			if (
				code[index + 1] &&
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
	for (let wi = 0; wi < words.length; wi++) {
		const word = words[wi]!;
		if (word.text !== "function") continue;
		// `entry.function < limit` compares a member; it opens no generic list.
		if (source[previousCodeIndex(source, code, word.start - 1)] === ".") continue;
		let i = nextCodeIndex(source, code, word.end);
		if (source[i] === "*") i = nextCodeIndex(source, code, i + 1);
		const name = wordAt(source, code, i);
		if (name !== undefined) i = nextCodeIndex(source, code, name.end);
		if (source[i] !== "<") continue;
		functionGenerics.add(i);
		const close = matching(source, code, i, "<", ">", filePath);
		const parametersOpen = nextCodeIndex(source, code, close + 1);
		if (source[parametersOpen] !== "(") {
			fail(filePath, i, "malformed generic functions");
		}
		blank(output, source, i, close + 1);
	}

	for (let open = 0; open < source.length; open++) {
		if (!code[open] || source[open] !== "<") continue;
		if (functionGenerics.has(open)) continue;
		const before = previousCodeIndex(source, code, open - 1);
		if (
			!isIdentifierPart(source[before]) &&
			source[before] !== ")" &&
			source[before] !== "]" &&
			!(source[before] === "." && source[before - 1] === "?")
		)
			continue;
		const close = matchingOrMinusOne(source, code, open, "<", ">");
		if (close < 0 || containsExpressionSyntax(open, close)) continue;
		const after = nextCodeIndex(source, code, close + 1);
		// As in TypeScript, a line break after `>` also ends type arguments.
		const instantiationExpressionFollower =
			after >= source.length ||
			"([`.,;)]}?!+-*/%&|^".includes(source[after]!) ||
			hasLineBreak(source, close + 1, after);
		if (!instantiationExpressionFollower) continue;
		blank(output, source, open, close + 1);
		open = close;
	}

	for (let open = 0; open < source.length; open++) {
		if (!code[open] || source[open] !== "<") continue;
		const close = matchingOrMinusOne(source, code, open, "<", ">");
		if (close < 0 || containsExpressionSyntax(open, close)) continue;
		const parametersOpen = nextCodeIndex(source, code, close + 1);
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
			output[open] = "(";
			output[parametersOpen] = " ";
		}
		open = close;
	}
}

function findArrowAfterParameters(
	source: string,
	code: CodeMask,
	parametersClose: number,
): number {
	let i = nextCodeIndex(source, code, parametersClose + 1);
	if (source[i] === "=" && source[i + 1] === ">") return i;
	if (source[i] !== ":") return -1;
	let parentheses = 0;
	let brackets = 0;
	let braces = 0;
	let angles = 0;
	let lastToken = -1;
	for (i++; i < source.length - 1; i++) {
		const char = source[i]!;
		if (!code[i] || char === " " || char === "\t" || char === "\n" || char === "\r")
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
	if (!code[start] || !isIdentifierStart(source[start])) return undefined;
	let end = start + 1;
	while (end < source.length && code[end] && isIdentifierPart(source[end])) end++;
	return { text: source.slice(start, end), start, end };
}

function validateNamedTypeSpecifiers(
	source: string,
	code: CodeMask,
	open: number,
	close: number,
	filePath: string,
): void {
	let i = nextCodeIndex(source, code, open + 1);
	let expectName = true;
	let sawAlias = false;
	while (i < close) {
		if (expectName) {
			const name = wordAt(source, code, i);
			if (!name) fail(filePath, i, "malformed named type specifiers");
			i = nextCodeIndex(source, code, name.end);
			expectName = false;
			continue;
		}
		if (source[i] === ",") {
			i = nextCodeIndex(source, code, i + 1);
			expectName = true;
			sawAlias = false;
			continue;
		}
		const asWord = wordAt(source, code, i);
		if (asWord?.text === "as" && !sawAlias) {
			const alias = wordAt(source, code, nextCodeIndex(source, code, asWord.end));
			if (!alias) fail(filePath, i, "malformed named type specifiers");
			i = nextCodeIndex(source, code, alias.end);
			sawAlias = true;
			continue;
		}
		fail(filePath, i, "malformed named type specifiers");
	}
	if (expectName && i !== nextCodeIndex(source, code, open + 1)) {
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
	let next = nextCodeIndex(source, code, end);
	const attributes = wordAt(source, code, next);
	const attributesOpen = attributes && nextCodeIndex(source, code, attributes.end);
	if (
		(attributes?.text === "with" || attributes?.text === "assert") &&
		source[attributesOpen!] === "{"
	) {
		end = matching(source, code, attributesOpen!, "{", "}", filePath) + 1;
		next = nextCodeIndex(source, code, end);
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
	output: Array<string>,
	words: Array<Word>,
	filePath: string,
): void {
	for (const word of words) {
		if (word.text !== "const" && word.text !== "let" && word.text !== "var") continue;
		const before = previousCodeIndex(source, code, word.start - 1);
		const after = nextCodeIndex(source, code, word.end);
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
		if (
			word.text === "const" &&
			source[previousCodeIndex(source, code, word.start - 1)] === "<"
		)
			continue;
		let i = word.end;
		let nested = 0;
		let angles = 0;
		let initialized = false;
		let lastToken = -1;
		while (i < source.length) {
			const char = source[i]!;
			if (!code[i] || char === " " || char === "\t" || char === "\n" || char === "\r") {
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
			if (char === "<") angles++;
			if (char === ">" && angles > 0) angles--;
			if (nested === 0 && angles === 0 && char === "=") initialized = true;
			if (nested === 0 && angles === 0 && char === ",") initialized = false;
			if (nested === 0 && angles === 0 && char === ":" && !initialized) {
				const end = findTypeEnd(source, code, i + 1, ["=", ",", ";"], filePath);
				blank(output, source, i, trailingTriviaStart(source, code, i, end));
				lastToken = previousCodeIndex(source, code, end - 1);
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
	output: Array<string>,
	words: Array<Word>,
	filePath: string,
): void {
	for (const word of words) {
		if (word.text !== "function") continue;
		const immediate = nextCodeIndex(source, code, word.end);
		if (":=;?!,".includes(source[immediate]!)) continue;
		// `base.function` is a member name, not a declaration.
		if (source[previousCodeIndex(source, code, word.start - 1)] === ".") continue;
		if (source[immediate] === "(") {
			const previous = previousCodeIndex(source, code, word.start - 1);
			if ("{,;}".includes(source[previous]!)) continue;
		}
		let header = immediate;
		if (source[header] === "*") header = nextCodeIndex(source, code, header + 1);
		const name = wordAt(source, code, header);
		if (name !== undefined) header = nextCodeIndex(source, code, name.end);
		if (source[header] === "<") {
			header = nextCodeIndex(
				source,
				code,
				matching(source, code, header, "<", ">", filePath) + 1,
			);
		}
		const open = source[header] === "(" ? header : -1;
		if (open < 0) fail(filePath, word.start, "generic or malformed functions");
		const close = matching(source, code, open, "(", ")", filePath);
		blankParameterAnnotations(source, code, output, open, close, filePath);
		const after = nextCodeIndex(source, code, close + 1);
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
	output: Array<string>,
	words: Array<Word>,
	filePath: string,
): void {
	for (const word of words) {
		if (word.text !== "catch") continue;
		const previous = previousCodeIndex(source, code, word.start - 1);
		if (source[previous] !== "}") continue;
		const open = nextCodeIndex(source, code, word.end);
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
		if (!code[i]) continue;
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
			",)".includes(source[nextCodeIndex(source, code, i + 1)]!)
		) {
			return true;
		}
	}
	return false;
}

function methodKeyStart(source: string, code: CodeMask, end: number): number {
	const last = previousCodeIndex(source, code, end - 1);
	const char = source[last];
	if (char === "'" || char === '"') return last;
	if (char === "]") return matchingBackwardOrMinusOne(source, code, last, "[", "]");
	const word = wordAtPreviousCode(source, code, end);
	const identifier = word !== undefined && isIdentifierStart(source[word.start]);
	if (identifier && source[word.start - 1] !== ".") return word.start;
	if (word === undefined && char !== ".") return -1;

	// Decimal points and signed exponents can split a numeric key across word boundaries.
	let start = last;
	while (start >= 0 && code[start] && /[\w.+-]/u.test(source[start]!)) start--;
	const numeric = source.slice(start + 1, last + 1);
	return /^(?:[0-9]|\.[0-9])/u.test(numeric) &&
		!Number.isNaN(Number(numeric.replaceAll("_", "")))
		? start + 1
		: identifier
			? word.start
			: -1;
}

/**
 * Erase annotations on object-literal methods. Class methods are handled by
 * blankClassMembers and `function` declarations by blankFunctionAnnotations;
 * this scanner recognizes the remaining `name(parameters) [: Return] {` shape.
 */
function blankMethodAnnotations(
	source: string,
	code: CodeMask,
	output: Array<string>,
	filePath: string,
): void {
	const controlWords = new Set(["if", "for", "while", "switch", "catch", "with"]);
	const methodModifiers = new Set(["async", "get", "set"]);
	for (let open = 0; open < source.length; open++) {
		if (!code[open] || output[open] !== "(") continue;
		const beforeParameters = previousCodeIndex(source, code, open - 1);
		let genericOpen = -1;
		if (source[beforeParameters] === ">" && source[beforeParameters - 1] !== "=") {
			genericOpen = matchingBackwardOrMinusOne(source, code, beforeParameters, "<", ">");
			if (genericOpen < 0) continue;
		}
		let declarationStart = methodKeyStart(
			source,
			code,
			genericOpen < 0 ? open : genericOpen,
		);
		if (declarationStart < 0) continue;
		const name = wordAt(source, code, declarationStart);
		if (name !== undefined && controlWords.has(name.text)) continue;
		let beforeDeclaration = previousCodeIndex(source, code, declarationStart - 1);
		if (source[beforeDeclaration] === "*") {
			declarationStart = beforeDeclaration;
			beforeDeclaration = previousCodeIndex(source, code, beforeDeclaration - 1);
		}
		const modifier = wordAtPreviousCode(source, code, declarationStart);
		if (modifier !== undefined && methodModifiers.has(modifier.text)) {
			declarationStart = modifier.start;
			beforeDeclaration = previousCodeIndex(source, code, declarationStart - 1);
		}
		// Calls followed by a ternary `:` otherwise look like a method return
		// annotation. A method name must begin an object/class member.
		if (!"{,;}".includes(source[beforeDeclaration]!)) continue;
		const close = matching(source, code, open, "(", ")", filePath);
		const after = nextCodeIndex(source, code, close + 1);
		let returnTypeEnd = -1;
		if (source[after] === ":") {
			returnTypeEnd = findTypeEnd(source, code, after + 1, ["{", ";"], filePath);
		}
		// An async arrow argument such as `f(a, async (x): T => x)` has the same
		// prefix as a method named `async`. Leave it for blankArrowAnnotations so
		// the runtime `=>` token is never consumed as part of the return type.
		const end = returnTypeEnd < 0 ? after : returnTypeEnd;
		if (source[end] === "=" && source[end + 1] === ">") {
			open = close;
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
		open = close;
	}
}

function blankTypeAssertions(
	source: string,
	code: CodeMask,
	output: Array<string>,
	words: Array<Word>,
	filePath: string,
): void {
	let blankedUntil = 0;
	for (let wi = 0; wi < words.length; wi++) {
		const word = words[wi]!;
		if (word.start < blankedUntil) continue;
		if (output[word.start] === " ") continue;
		if (
			(word.text !== "as" && word.text !== "satisfies") ||
			renamesSpecifier(source, code, word) ||
			!isTypeAssertionOperator(source, code, word)
		)
			continue;
		const end = findAssertionEnd(source, code, word.end, filePath);
		// A line break after the type ended the statement; without the type, the
		// next line would continue the operand.
		const next = nextCodeIndex(source, code, end);
		const typeEnd = trailingTriviaStart(source, code, word.start, end);
		blank(output, source, word.start, typeEnd);
		if (hasLineBreak(source, typeEnd, next) && "([`".includes(source[next] ?? ";"))
			output[word.start] = ";";
		blankedUntil = end;
	}
}

function isTypeAssertionOperator(source: string, code: CodeMask, word: Word): boolean {
	const previous = previousCodeIndex(source, code, word.start - 1);
	const previousWord = wordAtPreviousCode(source, code, word.start);
	if (source[previous] === "!") {
		const operand = previousCodeIndex(source, code, previous - 1);
		if (!isIdentifierPart(source[operand]) && !")]".includes(source[operand]!))
			return false;
	}
	if (
		previousWord &&
		expressionPrefixWords.has(previousWord.text) &&
		source[previousCodeIndex(source, code, previousWord.start - 1)] !== "."
	) {
		const beforePrevious = wordAtPreviousCode(source, code, previousWord.start);
		if (beforePrevious?.text !== "as" && beforePrevious?.text !== "satisfies") {
			return false;
		}
	}
	let rawPrevious = word.start - 1;
	while (rawPrevious >= 0 && /\s/u.test(source[rawPrevious]!)) rawPrevious--;
	const canEndExpression =
		isIdentifierPart(source[previous]) ||
		")]}".includes(source[previous]!) ||
		(source[previous] === ">" && closesAssertionGeneric(source, code, previous)) ||
		"'\"`/!".includes(source[rawPrevious]!);
	if (!canEndExpression || source[previous] === "." || source[previous] === "#") {
		return false;
	}

	const next = nextCodeIndex(source, code, word.end);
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
	for (let i = nextCodeIndex(source, code, start); i < source.length; i++) {
		const char = source[i]!;
		if (char === "\n" || char === "\r" || char === "\u2028" || char === "\u2029") {
			lineBreak = true;
			continue;
		}
		if (!code[i] || char === " " || char === "\t") continue;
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
			const next = nextCodeIndex(source, code, i + 1);
			if (source[next] !== undefined && source[next] >= "0" && source[next] <= "9") {
				sawType = true;
				continue;
			}
		}
		const previous = previousCodeIndex(source, code, i - 1);
		const next = nextCodeIndex(source, code, i + 1);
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
			const beforeCandidate = previousCodeIndex(source, code, i - 1);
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
	output: Array<string>,
	filePath: string,
): void {
	for (let i = 0; i < source.length; i++) {
		if (!code[i] || output[i] !== "<" || source[i + 1] === "<" || source[i + 1] === "=")
			continue;
		let previous = i - 1;
		while (previous >= 0 && (!code[previous] || /\s/u.test(output[previous]!)))
			previous--;
		if (operandFollows(source, code, output, previous))
			fail(filePath, i, "angle-bracket type assertions");
	}
}

/** Whether an operand, rather than an operator, follows the output token ending at `last`. */
function operandFollows(
	source: string,
	code: CodeMask,
	output: Array<string>,
	last: number,
): boolean {
	const char = output[last];
	if (char === undefined) return true;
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
	output: Array<string>,
): void {
	for (let i = 0; i < source.length; i++) {
		if (!code[i] || source[i] !== "!" || source[i + 1] === "=" || source[i - 1] === "!")
			continue;
		const before = previousCodeIndex(source, code, i - 1);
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
	output: Array<string>,
	filePath: string,
): void {
	for (let arrow = 0; arrow < source.length - 1; arrow++) {
		if (!code[arrow] || output[arrow] !== "=" || output[arrow + 1] !== ">") continue;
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
				const typeEnd = trailingTriviaStart(source, code, head.returnColon, arrow);
				blank(output, source, head.returnColon, typeEnd);
				if (hasLineBreak(source, typeEnd, arrow))
					fail(filePath, arrow, "a line break before the arrow");
				if (hasLineBreak(source, head.parametersClose, typeEnd)) {
					// The erased return annotation cannot leave a line break before `=>`.
					output[head.parametersClose] = " ";
					output[typeEnd - 1] = ")";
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
	const before = previousCodeIndex(source, code, arrow - 1);
	if (source[before] === ")") {
		// `(x): (() => T) => body` ends its return type, not its parameters, in `)`.
		const open = matchingBackward(source, code, before, "(", ")", filePath);
		const colon = previousCodeIndex(source, code, open - 1);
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
	for (let i = before; i >= 0; i = previousCodeIndex(source, code, i - 1)) {
		const char = source[i]!;
		const topLevel = parentheses === 0 && brackets === 0 && braces === 0 && angles === 0;
		if (char === ">" && source[previousCodeIndex(source, code, i - 1)] === "=") {
			if (topLevel) return undefined;
			i = previousCodeIndex(source, code, i - 1);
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
	const parametersClose = previousCodeIndex(source, code, colon - 1);
	if (source[parametersClose] !== ")") return undefined;
	const open = matchingBackward(source, code, parametersClose, "(", ")", filePath);
	let prefix = previousCodeIndex(source, code, open - 1);
	// Type parameters sit between an arrow's parameters and what precedes the arrow.
	if (source[prefix] === ">" && source[prefix - 1] !== "=") {
		const typeParameters = matchingBackwardOrMinusOne(source, code, prefix, "<", ">");
		if (typeParameters < 0) return undefined;
		prefix = previousCodeIndex(source, code, typeParameters - 1);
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
			const next = nextCodeIndex(source, code, i + 1);
			const word = next < source.length ? wordAt(source, code, next) : undefined;
			if (word !== undefined && STATEMENT_WORDS.has(word.text)) return false;
		}
		if (!code[i]) continue;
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
	output: Array<string>,
	open: number,
	close: number,
	filePath: string,
	constructor = false,
): void {
	let nested = 0;
	let initialized = false;
	let atParameter = nextCodeIndex(source, code, open + 1);
	for (let i = open + 1; i < close; i++) {
		if (!code[i]) continue;
		const char = source[i]!;
		if (nested === 0 && !initialized && isIdentifierStart(char)) {
			const word = wordAt(source, code, i)!;
			if (constructor && i === atParameter) {
				let binding = word;
				while (parameterPropertyModifiers.has(binding.text)) {
					const next = wordAt(source, code, nextCodeIndex(source, code, binding.end));
					if (next === undefined) break;
					binding = next;
				}
				if (binding !== word) unsupported(binding.start, "parameter property");
			}
			if (word.text === "this") {
				const colon = nextCodeIndex(source, code, word.end);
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
				source[nextCodeIndex(source, code, end + 1)] === "("
			) {
				i = end;
				continue;
			}
		}
		if (nested === 0 && char === "=" && source[i + 1] !== ">") initialized = true;
		if (nested === 0 && char === ",") {
			initialized = false;
			atParameter = nextCodeIndex(source, code, i + 1);
		}
		if (nested === 0 && !initialized && char === "?") {
			const after = nextCodeIndex(source, code, i + 1);
			if (":,)".includes(source[after]!)) blank(output, source, i, i + 1);
		}
		if (nested === 0 && !initialized && char === ":") {
			const end = findTypeEnd(source, code, i + 1, [",", ")", "="], filePath);
			blank(output, source, i, trailingTriviaStart(source, code, i, end));
			i = end - 1;
		}
	}
}

/** Words a type operand follows, so a top-level `{` after one opens an object type. */
const TYPE_OPERAND_WORDS = new Set(["extends", "is", "keyof", "readonly"]);

function findTypeEnd(
	source: string,
	code: CodeMask,
	start: number,
	delimiters: Array<string>,
	filePath: string,
): number {
	let sawType = false;
	let expectsType = true;
	let parentheses = 0;
	let brackets = 0;
	let braces = 0;
	let angles = 0;
	let lineBreak = false;
	let tokenEnd = start;
	let pendingConditionals = 0;
	let conditionalBranches = 0;
	for (let i = start; i < source.length; i++) {
		const char = source[i]!;
		if (char === "\n" || char === "\r" || char === "\u2028" || char === "\u2029") {
			lineBreak = true;
			continue;
		}
		if (!code[i] || char === " " || char === "\t") continue;
		const afterLineBreak = lineBreak;
		const previousTokenEnd = tokenEnd;
		lineBreak = false;
		tokenEnd = char === '"' || char === "'" ? literalEnd(source, i) : i + 1;
		const topLevel = parentheses === 0 && brackets === 0 && braces === 0 && angles === 0;
		// Only a parenthesized parameter list makes `=>` part of a function type,
		// as in `(x: number) => void`; after any other operand it is the arrow of
		// the function this annotation belongs to.
		if (char === "=" && source[i + 1] === ">") {
			if (topLevel && sawType && source[previousCodeIndex(source, code, i - 1)] !== ")")
				return i;
			if (topLevel) expectsType = true;
			i++;
			continue;
		}
		// Types never contain an unmatched closer, so it ends the enclosing list.
		if (topLevel && sawType && (char === ")" || char === "]" || char === "}")) return i;
		// An object operand can follow a type operator; only a completed return
		// type makes the next top-level brace the function body.
		if (expectsType && topLevel && char === "{" && delimiters.includes("{")) {
			sawType = true;
			braces++;
			continue;
		}
		if (
			parentheses === 0 &&
			brackets === 0 &&
			braces === 0 &&
			angles === 0 &&
			delimiters.includes(char) &&
			// A template interpolation opens part of the type, not the function body.
			!(char === "{" && source[i - 1] === "$" && code[i - 1]) &&
			!(char === "=" && source[i + 1] === ">")
		) {
			if (!sawType || expectsType) fail(filePath, i, "incomplete type annotations");
			return i;
		}
		// A complete type followed by a line break ends where automatic semicolon
		// insertion ends the statement: only binary type operators continue it,
		// because array suffixes, type arguments and `extends` must stay on the
		// line of their operand.
		if (
			topLevel &&
			sawType &&
			!expectsType &&
			afterLineBreak &&
			!"|&.".includes(char) &&
			!(char === "?" && pendingConditionals > 0) &&
			!(char === ":" && conditionalBranches > 0)
		)
			return previousTokenEnd;
		if (topLevel && char === "?" && pendingConditionals > 0) {
			pendingConditionals--;
			conditionalBranches++;
		} else if (topLevel && char === ":" && conditionalBranches > 0) {
			conditionalBranches--;
		}
		if (topLevel && isIdentifierStart(char)) {
			const word = wordAt(source, code, i)!;
			if (word.text === "extends") pendingConditionals++;
			tokenEnd = word.end;
			expectsType = TYPE_OPERAND_WORDS.has(word.text);
			sawType = true;
			i = word.end - 1;
			continue;
		}
		if (topLevel) {
			if (char === "|" || char === "&" || char === "?" || char === ":")
				expectsType = true;
			else if (
				(char >= "0" && char <= "9") ||
				char === '"' ||
				char === "'" ||
				char === "`"
			)
				expectsType = false;
		}
		if (char === "(") parentheses++;
		else if (char === ")" && parentheses > 0) parentheses--;
		else if (char === "[") brackets++;
		else if (char === "]" && brackets > 0) brackets--;
		else if (char === "{") braces++;
		else if (char === "}" && braces > 0) braces--;
		else if (char === "<") angles++;
		else if (char === ">" && angles > 0) angles--;
		if (char === ")" || char === "]" || char === "}" || char === ">") expectsType = false;
		if (
			isIdentifierStart(char) ||
			(char >= "0" && char <= "9") ||
			char === '"' ||
			char === "'" ||
			char === "`" ||
			char === "[" ||
			char === "(" ||
			char === "{"
		)
			sawType = true;
	}
	if (sawType && parentheses === 0 && brackets === 0 && braces === 0 && angles === 0)
		return source.length;
	fail(filePath, start, "unterminated type annotations");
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
		if (code[i] && (char === '"' || char === "'")) {
			i = literalEnd(source, i);
			last = i;
		} else if (code[i] && char === "`") {
			i = code.templateEnds.get(i)!;
			last = i;
		} else if (code[i] && !isWhitespace(char)) {
			last = ++i;
		} else {
			i++;
		}
	}
	return last;
}

function blank(output: Array<string>, source: string, start: number, end: number): void {
	for (let i = start; i < end; i++) {
		const char = source[i]!;
		if (isWhitespace(char)) continue;
		// SWC preserves both UTF-8 byte positions and UTF-16 columns with spaces of
		// the same encoding width. A surrogate pair needs two UTF-16 code units.
		const unit = source.charCodeAt(i);
		if (unit >= 0xd800 && unit <= 0xdbff) {
			const low = source.charCodeAt(i + 1);
			if (low >= 0xdc00 && low <= 0xdfff) {
				output[i++] = " ";
				output[i] = "\uFEFF";
				continue;
			}
		}
		output[i] = unit < 0x80 ? " " : unit < 0x800 ? "\u00A0" : "\u2002";
	}
}

function nextCodeIndex(source: string, code: CodeMask, start: number): number {
	let i = start;
	while (i < source.length && (!code[i] || isWhitespace(source[i]!))) i++;
	return i;
}

function previousCodeIndex(source: string, code: CodeMask, start: number): number {
	let i = start;
	while (i >= 0 && (!code[i] || isWhitespace(source[i]!))) i--;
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
		if (code[i] || (char === "/" && source[i + 1] !== "/" && source[i + 1] !== "*"))
			return i;
		while (i < source.length && !code[i]) i++;
	}
	return i;
}

function findCodeChar(
	source: string,
	code: CodeMask,
	char: string,
	start: number,
): number {
	for (let i = start; i < source.length; i++) if (code[i] && source[i] === char) return i;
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
		if (!code[i]) continue;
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
		if (!code[i]) continue;
		if (source[i] === open) depth++;
		if (source[i] === close && --depth === 0) return i;
	}
	return -1;
}

/** Each code mask's pairs of `<` and `>`, in both directions; `maskErased` invalidates it. */
const anglePairs = new WeakMap<Array<boolean>, Map<number, number>>();

/** The `>` closing the type list that opens at a `<`, or the `<` opening the one a `>` closes; -1 if none. */
function anglePartnerOrMinusOne(source: string, code: CodeMask, angle: number): number {
	let pairs = anglePairs.get(code);
	if (pairs === undefined) {
		pairs = pairAngles(source, code);
		anglePairs.set(code, pairs);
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
	for (let i = 0; i < source.length; i++) {
		if (!code[i]) continue;
		const char = source[i]!;
		if (char === "<") {
			opens.push(i);
			depths.push(depth);
		} else if (char === ">" && source[i - 1] !== "=") {
			if (depths.at(-1) === depth) {
				const open = opens.pop()!;
				depths.pop();
				pairs.set(open, i);
				pairs.set(i, open);
			}
		} else if (char === "(" || char === "[" || char === "{") {
			depth++;
		} else if (char === ")" || char === "]" || char === "}" || char === ";") {
			if (char !== ";") depth--;
			while (depths.length > 0 && depths.at(-1)! >= depth + (char === ";" ? 0 : 1)) {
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
		if (!code[i]) continue;
		if (source[i] === close && !(open === "<" && close === ">" && source[i - 1] === "="))
			depth++;
		if (source[i] === open && --depth === 0) return i;
	}
	return -1;
}
