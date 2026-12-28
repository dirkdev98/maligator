import { CompileError } from "../diagnostics.ts";
import type { Diagnostic } from "../diagnostics.ts";
import type { Rejection } from "./rejection.ts";
import { isReservedWord, isStrictReservedWord, keywords, Token } from "./tokens.ts";

/** The text that a rejection is about, and what it was compiled as. */
export interface RejectedSource {
	readonly file: string;
	readonly text: string;
	readonly commonJS?: boolean;
}

/**
 * Only a `syntax` rejection is an error that the language raises before the code runs, which a
 * dynamic import, `eval` and `Function` throw. The other two say what this compiler can't do.
 */
export function rejectionDiagnostic(
	rejection: Rejection,
	{ file, text, commonJS = false }: RejectedSource,
): Diagnostic {
	const { kind, inTypes, start } = rejection;
	const lines = text.slice(0, start).split(/\r\n|[\n\r\u2028\u2029]/);
	const place = { file, line: lines.length, column: lines.at(-1)!.length + 1 };
	const message = rejectionMessage(rejection, text);
	if (kind === "limit") return { ...place, message: `compiler limit: ${message}` };
	if (kind === "unsupported")
		return {
			...place,
			message: `unsupported ${inTypes ? "TypeScript " : ""}syntax: ${message}`,
		};
	if (inTypes) return { ...place, message: `syntax error: ${message}` };
	return {
		...place,
		earlyError: { phase: "parse", name: "SyntaxError" },
		message: `${commonJS ? "unsupported CommonJS module syntax" : "syntax error"}: ${message}`,
	};
}

export function rejectionError(
	rejection: Rejection,
	source: RejectedSource,
): CompileError {
	return new CompileError([rejectionDiagnostic(rejection, source)]);
}

const UNEXPECTED = /^Unexpected token '([^]+)'$/;

/** What V8 has no words of its own for. */
const NO_TOKEN = "Invalid or unexpected token";

const V8_MESSAGES: ReadonlyMap<string, string> = new Map([
	["Unterminated comment", NO_TOKEN],
	["Invalid character", NO_TOKEN],
	["Digit expected", NO_TOKEN],
	["Invalid BigInt literal", NO_TOKEN],
	["An identifier or keyword cannot immediately follow a numeric literal", NO_TOKEN],
	["Unterminated string literal", NO_TOKEN],
	["Unterminated regular expression literal", "Invalid regular expression: missing /"],
	[
		"Numeric separators are not allowed here",
		"Numeric separators are not allowed at the end of numeric literals",
	],
	[
		"Multiple consecutive numeric separators are not permitted",
		"Only one underscore is allowed as numeric separator",
	],
	[
		"The 'u' and 'v' regular expression flags cannot be combined",
		"Invalid regular expression flags",
	],
]);

/**
 * The words of V8 for a rejection, without what a diagnostic of a build has in front. They depend on what is in the text at its place, which only
 * a rejected text has to be looked at for.
 */
export function rejectionMessage(
	{ message, start, end }: Rejection,
	text: string,
): string {
	const source = text.slice(start, end);
	const token = UNEXPECTED.exec(message)?.[1];
	if (token !== undefined) return unexpectedToken(token);
	switch (message) {
		case "Invalid identifier escape":
			return source.startsWith("\\u") ? "Invalid Unicode escape sequence" : NO_TOKEN;
		case "Invalid escape":
			// An identifier can have a backslash only in front of a `u`.
			return source.startsWith("\\x") ? "Invalid hexadecimal escape sequence" : NO_TOKEN;
		case "Invalid escape sequence in template":
			return /^\\[xu]/.test(source)
				? `Invalid ${source[1] === "x" ? "hexadecimal" : "Unicode"} escape sequence`
				: "Octal escape sequences are not allowed in template strings.";
		case "Octal literals and octal escape sequences are not allowed in strict mode.":
			return legacyOctal(source);
	}
	return V8_MESSAGES.get(message) ?? message;
}

function unexpectedToken(token: string): string {
	if (/^\.?\d/.test(token)) return "Unexpected number";
	if (/^["']/.test(token)) return "Unexpected string";
	if (/^(?:`|\}.)/s.test(token)) return "Unexpected template string";
	if (token === "@") return NO_TOKEN;
	if (token.includes("\\")) return "Keyword must not contain escaped characters";
	const word = keywords.get(token);
	if (word === undefined)
		return /^[#$_\p{ID_Start}]/u.test(token)
			? `Unexpected identifier '${token}'`
			: `Unexpected token '${token}'`;
	if (word === Token.Await || word === Token.Enum) return "Unexpected reserved word";
	if (isReservedWord(word)) return `Unexpected token '${token}'`;
	return isStrictReservedWord(word)
		? "Unexpected strict mode reserved word"
		: `Unexpected identifier '${token}'`;
}

function legacyOctal(literal: string): string {
	if (/^["']/.test(literal)) {
		const escaped = literal.replace(/\\[^0-9]/gs, "");
		return /\\[89]/.test(escaped) && !/\\(?:[1-7]|0\d)/.test(escaped)
			? "\\8 and \\9 are not allowed in strict mode."
			: "Octal escape sequences are not allowed in strict mode.";
	}
	return /^0[0-7]+$/.test(literal)
		? "Octal literals are not allowed in strict mode."
		: "Decimals with leading zeros are not allowed in strict mode.";
}
