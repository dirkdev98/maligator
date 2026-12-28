// Portions derived from TypeScript tsc/internal/scanner/scanner.go (Apache-2.0); see THIRD_PARTY_NOTICES.md.
// Copyright (c) Microsoft Corporation. From microsoft/TypeScript at revision
// 89f33179f4362995cc4a9d523e49493f52127b31: Scan, ReScanGreaterThanToken, ReScanLessThanToken,
// ReScanSlashToken, ReScanTemplateToken, Mark and Rewind, with the functions they scan
// identifiers, strings, templates, escapes and numbers with.
// Changed by Maligator: translated from Go to TypeScript, restructured around one mutable
// scanner that decodes values on request, with checkpoints as integers on a shared stack, and
// extended with Annex B HTML-like comments.

import { dropFrom, extend, lastOf, newIntegers, pushTo } from "./columns.ts";
import type { Checkpoints, Integers } from "./columns.ts";
import { idPartRanges, idStartRanges } from "./identifier-tables.ts";
import { ASCII_ID_PART } from "./names.ts";
import type { NameTable } from "./names.ts";
import { keywords, Token, TokenFlag, wordToken } from "./tokens.ts";

/** Receives every scanner diagnostic. `start` and `end` are UTF-16 offsets into the source. */
type ScanErrorHandler = (message: string, start: number, end: number) => void;

// This spelling also counts in trivia, even when the access that needs it contains escapes.
const MODULE_REQUIRE = /\bmodule\s*(?:\?\.\s*\[?|[.[])\s*["']?require\b/;
const MODULE_REQUIRE_AT = new RegExp(MODULE_REQUIRE.source, "y");

export function spellsModuleRequire(text: string): boolean {
	return MODULE_REQUIRE.test(text);
}

/** True when `cp` lies in one of the sorted inclusive pairs of `ranges`. */
function inRanges(ranges: ReadonlyArray<number>, cp: number): boolean {
	let low = 0;
	let high = ranges.length / 2 - 1;
	while (low <= high) {
		const mid = (low + high) >> 1;
		if (cp < ranges[mid * 2]!) high = mid - 1;
		else if (cp > ranges[mid * 2 + 1]!) low = mid + 1;
		else return true;
	}
	return false;
}

function isIdStart(cp: number): boolean {
	if (cp < 128)
		return (cp >= 97 && cp <= 122) || (cp >= 65 && cp <= 90) || cp === 36 || cp === 95;
	return inRanges(idStartRanges, cp);
}

function isIdPart(cp: number): boolean {
	if (cp < 128)
		return (
			(cp >= 97 && cp <= 122) ||
			(cp >= 65 && cp <= 90) ||
			(cp >= 48 && cp <= 57) ||
			cp === 36 ||
			cp === 95
		);
	return inRanges(idPartRanges, cp);
}

function isLineTerminator(ch: number): boolean {
	return ch === 10 || ch === 13 || ch === 0x2028 || ch === 0x2029;
}

function hasLineTerminator(text: string, start: number, end: number): boolean {
	for (let at = start; at < end; at++)
		if (isLineTerminator(text.charCodeAt(at))) return true;
	return false;
}

function isWhitespace(ch: number): boolean {
	return (
		ch === 32 ||
		ch === 9 ||
		ch === 11 ||
		ch === 12 ||
		ch === 0xa0 ||
		ch === 0xfeff ||
		ch === 0x1680 ||
		(ch >= 0x2000 && ch <= 0x200a) ||
		ch === 0x202f ||
		ch === 0x205f ||
		ch === 0x3000
	);
}

function isDigit(ch: number): boolean {
	return ch >= 48 && ch <= 57;
}

function hexValue(ch: number): number {
	if (ch >= 48 && ch <= 57) return ch - 48;
	if (ch >= 97 && ch <= 102) return ch - 87;
	if (ch >= 65 && ch <= 70) return ch - 55;
	return -1;
}

/**
 * The punctuators that `scan` takes as long as it can. `>` never merges there, see
 * `rescanGreaterThan`, and the ones that start with a dot or have one depend on more.
 */
const PUNCTUATORS: ReadonlyArray<readonly [string, Token]> = [
	["{", Token.OpenBrace],
	["}", Token.CloseBrace],
	["(", Token.OpenParen],
	[")", Token.CloseParen],
	["[", Token.OpenBracket],
	["]", Token.CloseBracket],
	[".", Token.Dot],
	[";", Token.Semicolon],
	[",", Token.Comma],
	[":", Token.Colon],
	["~", Token.Tilde],
	["@", Token.At],
	["?", Token.Question],
	["??", Token.QuestionQuestion],
	["??=", Token.QuestionQuestionEquals],
	["<", Token.LessThan],
	["<=", Token.LessThanEquals],
	["<<", Token.LessThanLessThan],
	["<<=", Token.LessThanLessThanEquals],
	[">", Token.GreaterThan],
	["=", Token.Equals],
	["=>", Token.EqualsGreaterThan],
	["==", Token.EqualsEquals],
	["===", Token.EqualsEqualsEquals],
	["!", Token.Exclamation],
	["!=", Token.ExclamationEquals],
	["!==", Token.ExclamationEqualsEquals],
	["+", Token.Plus],
	["++", Token.PlusPlus],
	["+=", Token.PlusEquals],
	["-", Token.Minus],
	["--", Token.MinusMinus],
	["-=", Token.MinusEquals],
	["*", Token.Asterisk],
	["*=", Token.AsteriskEquals],
	["**", Token.AsteriskAsterisk],
	["**=", Token.AsteriskAsteriskEquals],
	["/", Token.Slash],
	["/=", Token.SlashEquals],
	["%", Token.Percent],
	["%=", Token.PercentEquals],
	["^", Token.Caret],
	["^=", Token.CaretEquals],
	["&", Token.Ampersand],
	["&=", Token.AmpersandEquals],
	["&&", Token.AmpersandAmpersand],
	["&&=", Token.AmpersandAmpersandEquals],
	["|", Token.Bar],
	["|=", Token.BarEquals],
	["||", Token.BarBar],
	["||=", Token.BarBarEquals],
];

// These are data because V8 drops the optimized code of a function when a branch in it runs for
// the first time. With a branch for each punctuator, every process compiled `scan` over and over.
/** By an ASCII code unit: the punctuator that it is, or 0. */
const PUNCTUATOR = new Uint8Array(128);
/** By a punctuator and the ASCII code unit after it: the longer one they are together, or 0. */
const LONGER = new Uint8Array(128 * 128);
for (const [text, token] of PUNCTUATORS) {
	const last = text.charCodeAt(text.length - 1);
	if (text.length === 1) PUNCTUATOR[last] = token;
	else {
		const shorter = PUNCTUATORS.find(([other]) => other === text.slice(0, -1))![1];
		LONGER[(shorter << 7) | last] = token;
	}
}

/** What `scan` does at an ASCII code unit. The first is for all it can't tell from that alone. */
const START_OTHER = 0;
const START_WORD = 1;
const START_SPACE = 2;
const START_LINE = 3;
/** A punctuator that is never a part of a longer one. */
const START_SINGLE = 4;
const START_JOINED = 5;
const START = new Uint8Array(128);
for (let unit = 0; unit < 128; unit++) {
	const token = PUNCTUATOR[unit]!;
	if (isIdStart(unit)) START[unit] = START_WORD;
	else if (isWhitespace(unit)) START[unit] = START_SPACE;
	else if (isLineTerminator(unit)) START[unit] = START_LINE;
	else if (token !== 0 && !"./?<-".includes(String.fromCharCode(unit)))
		START[unit] = LONGER.subarray(token << 7, (token + 1) << 7).some(
			(longer) => longer !== 0,
		)
			? START_JOINED
			: START_SINGLE;
}

/** The grammatical context a skim carries forward from its last token. */
export const Before = {
	operator: 0,
	literal: 1,
	statement: 2,
	property: 3,
	head: 4,
	forHead: 5,
	functionExpression: 6,
	functionDeclaration: 7,
	functionExpressionBody: 8,
	functionDeclarationBody: 9,
	classExpression: 10,
	classDeclaration: 11,
	arrowBody: 12,
	asyncArrowBody: 13,
	asyncWord: 14,
	asyncStatement: 15,
	asyncParameters: 16,
	paren: 17,
	catchHead: 18,
	member: 19,
	memberName: 20,
	asyncMember: 21,
	memberBody: 22,
	staticMember: 23,
	label: 24,
	jump: 25,
	jumpLabel: 26,
} as const;

export const SkimMode = {
	await: 1 << 8,
	yield: 1 << 9,
	types: 1 << 10,
} as const;

const SKIM_KIND = 0xff;
const LOOP_HEAD = 1 << 11;
const FUNCTION_ASYNC = 1 << 12;
const FUNCTION_GENERATOR = 1 << 13;
const MEMBERS = 1 << 14;
const CASE_TEST = 1 << 15;
const CONCISE_ARROW = 1 << 16;
const ENCLOSING_AWAIT = 1 << 17;
const ENCLOSING_YIELD = 1 << 18;
/** In the type of what a function, a declared one or a member returns, ahead of its body. */
const EXPRESSION_RETURN = 1 << 19;
const DECLARATION_RETURN = 1 << 20;
const MEMBER_RETURN = 1 << 21;
const RETURN_TYPE = EXPRESSION_RETURN | DECLARATION_RETURN | MEMBER_RETURN;
const SUSPENSION = SkimMode.await | SkimMode.yield;
const FUNCTION_KIND = FUNCTION_ASYNC | FUNCTION_GENERATOR;
const CONCISE_CONTEXT = CONCISE_ARROW | ENCLOSING_AWAIT | ENCLOSING_YIELD;
const OWN_BRACKET_CONTEXT =
	LOOP_HEAD | FUNCTION_KIND | MEMBERS | CASE_TEST | CONCISE_CONTEXT | RETURN_TYPE;

// The first read of a property of `Before` in a branch has V8 drop the optimized code of `skim`,
// and that of a constant does not.
const {
	operator: OPERATOR,
	literal: LITERAL,
	statement: STATEMENT,
	property: PROPERTY,
	member: MEMBER,
} = Before;

/** What the parts of a skim return when it ends, or when the word was nothing to them. */
const STOP = -1;
const GO_ON = -2;

function isValueBefore(kind: number): boolean {
	return (
		kind === Before.literal ||
		kind === Before.paren ||
		kind === Before.asyncParameters ||
		kind === Before.asyncWord ||
		kind === Before.asyncStatement ||
		kind === Before.label
	);
}

function isMemberBefore(kind: number): boolean {
	return (
		kind >= Before.member && kind <= Before.staticMember && kind !== Before.memberBody
	);
}

function returnTypeOf(body: number): number {
	switch (body) {
		case Before.functionExpressionBody:
			return EXPRESSION_RETURN;
		case Before.functionDeclarationBody:
			return DECLARATION_RETURN;
		case Before.memberBody:
			return MEMBER_RETURN;
		default:
			return 0;
	}
}

function bodyAfter(mode: number): number {
	if (mode & EXPRESSION_RETURN) return Before.functionExpressionBody;
	return mode & DECLARATION_RETURN ? Before.functionDeclarationBody : Before.memberBody;
}

/** Whether a type follows the word in a type, and not the body of the function it is for. */
function isBeforeType(word: Token | undefined): boolean {
	switch (word) {
		case Token.Extends:
		case Token.Is:
		case Token.Keyof:
		case Token.Readonly:
			return true;
		default:
			return false;
	}
}

function skimIdentifier(before: number, lineBreak: boolean): number {
	if (before === Before.statement) return Before.label;
	if (before === Before.asyncWord && !lineBreak) return Before.asyncParameters;
	return Before.literal;
}

function skimWordContext(
	word: Token | undefined,
	before: number,
	mode: number,
	lineBreak: boolean,
): number {
	if (mode & RETURN_TYPE)
		return mode | (isBeforeType(word) ? Before.operator : Before.literal);
	if (before === Before.jump) return mode | Before.jumpLabel;
	if (isMemberBefore(before)) {
		if (before === Before.asyncMember && !lineBreak) mode |= FUNCTION_ASYNC;
		if (word === Token.Async && before === Before.member)
			return mode | Before.asyncMember;
		if (word === Token.Static && before === Before.member)
			return mode | Before.staticMember;
		return mode | Before.memberName;
	}
	const context = word === undefined ? 0 : WORD_CONTEXT[word]!;
	if (context !== 0) return mode | context;
	switch (word) {
		case Token.Class:
			return (
				mode |
				(before === Before.statement ? Before.classDeclaration : Before.classExpression)
			);
		case Token.Function: {
			const async =
				!lineBreak && (before === Before.asyncWord || before === Before.asyncStatement);
			const declaration =
				before === Before.statement || (async && before === Before.asyncStatement);
			return (
				(mode & ~FUNCTION_KIND) |
				(async ? FUNCTION_ASYNC : 0) |
				(declaration ? Before.functionDeclaration : Before.functionExpression)
			);
		}
		case Token.Async:
			return (
				mode | (before === Before.statement ? Before.asyncStatement : Before.asyncWord)
			);
		case Token.Await:
			return mode | (mode & SkimMode.await ? Before.operator : Before.literal);
		case Token.Yield:
			return mode | (mode & SkimMode.yield ? Before.operator : Before.literal);
		case Token.Case:
		case Token.Default:
			return mode | CASE_TEST | Before.operator;
		case Token.As:
		case Token.Satisfies:
			return (
				mode |
				(mode & SkimMode.types && !lineBreak && isValueBefore(before)
					? Before.operator
					: Before.literal)
			);
		case Token.Delete:
		case Token.In:
		case Token.Instanceof:
		case Token.New:
		case Token.Return:
		case Token.Throw:
		case Token.Typeof:
		case Token.Void:
			return mode | Before.operator;
		default:
			return mode | skimIdentifier(before, lineBreak);
	}
}

/** The context after the words that always have the same one, and 0 for the others. */
const WORD_CONTEXT = new Uint8Array(256);
for (const [context, words] of [
	[Before.head, [Token.If, Token.While, Token.Switch, Token.With]],
	[Before.forHead, [Token.For]],
	[Before.catchHead, [Token.Catch]],
	[Before.statement, [Token.Do, Token.Else, Token.Try, Token.Finally]],
	[Before.jump, [Token.Break, Token.Continue, Token.Debugger]],
] as const)
	for (const word of words) WORD_CONTEXT[word] = context;

function enterConciseArrow(mode: number, async: boolean): number {
	if (!(mode & CONCISE_ARROW))
		mode |=
			CONCISE_ARROW |
			(mode & SkimMode.await ? ENCLOSING_AWAIT : 0) |
			(mode & SkimMode.yield ? ENCLOSING_YIELD : 0);
	return (mode & ~SUSPENSION) | (async ? SkimMode.await : 0);
}

function exitConciseArrow(mode: number): number {
	if (!(mode & CONCISE_ARROW)) return mode;
	return (
		(mode & ~(CONCISE_CONTEXT | SUSPENSION)) |
		(mode & ENCLOSING_AWAIT ? SkimMode.await : 0) |
		(mode & ENCLOSING_YIELD ? SkimMode.yield : 0)
	);
}

const skimKeywords = new Array<Array<readonly [string, Token]> | undefined>(11 * 26);
for (const [word, token] of keywords) {
	if (word.length <= 10)
		(skimKeywords[word.length * 26 + word.charCodeAt(0) - 97] ??= []).push([word, token]);
}

function skimKeyword(
	text: string,
	start: number,
	end: number,
	first: number,
): Token | undefined {
	if (first < 97 || first > 122 || end - start > 10) return undefined;
	const group = skimKeywords[(end - start) * 26 + first - 97];
	if (group !== undefined)
		for (let index = 0; index < group.length; index++) {
			const [word, token] = group[index]!;
			if (text.startsWith(word, start)) return token;
		}
	return undefined;
}

/** What a bracket opens, for `opens`. */
export const Opens = {
	/** Only what comes further on can tell. */
	unknown: 0,
	/** What a `=` after it assigns to. */
	pattern: 1,
	/** An array or object, as no `=` comes after it. */
	literal: 2,
	/** An array or object, as one of its parts is hardly ever assigned to. */
	value: 3,
	/** What something assigns to, as one of its names has a default. */
	target: 4,
} as const;

/** How many brackets `opens` goes into, as each of those has it look again. */
const MOST_OPEN = 8;
/** By code unit, 1 for one that starts a value which isn't a name. */
const VALUE_START = new Uint8Array(128);
for (const ch of "0123456789\"'`(!~+-/") VALUE_START[ch.charCodeAt(0)] = 1;

/** By code unit, 1 for one that starts a value at the start of a `(`, and no parameter. */
const GROUP_START = new Uint8Array(128);
for (const ch of "0123456789\"'`(!~+-") GROUP_START[ch.charCodeAt(0)] = 1;
/** By code unit, 1 for one that no parameter has after its name, besides those of operators. */
const GROUP_GOES_ON = new Uint8Array(128);
for (const ch of ".([`!\"'") GROUP_GOES_ON[ch.charCodeAt(0)] = 1;
/** What can come after the `?` of an optional parameter: `:`, `,`, `)` and `=`. */
const OPTIONAL_END: ReadonlyArray<number> = [58, 44, 41, 61];
/** By code unit, 1 for one that starts an operator between two values, and nothing else. */
const OPERATOR_START = new Uint8Array(128);
for (const ch of "+-*%&|^<>") OPERATOR_START[ch.charCodeAt(0)] = 1;

function isWordAt(text: string, at: number): boolean {
	const ch = text.charCodeAt(at);
	return ch >= 128 || ch === 92 || ASCII_ID_PART[ch] === 1;
}

/** Whether an operator is at `at` that takes the value before it, or the arrow of a function. */
function isOperatorAt(text: string, at: number): boolean {
	const ch = text.charCodeAt(at);
	if (ch !== 61) return OPERATOR_START[ch] === 1;
	const next = text.charCodeAt(at + 1);
	return next === 61 || next === 62;
}

/** Whether a word is one that stands for a value. */
function isValueWord(text: string, start: number, end: number): boolean {
	const word = skimKeyword(text, start, end, text.charCodeAt(start));
	return (
		word === Token.True ||
		word === Token.False ||
		word === Token.Null ||
		word === Token.This
	);
}

/** Where a comment that no line terminator ends stops, or the text. */
function lineCommentEnd(text: string, start: number): number {
	let at = start;
	while (at < text.length && !isLineTerminator(text.charCodeAt(at))) at++;
	return at;
}

/** Where the word or number at `start` ends. The dots of a number belong to it. */
function wordEnd(text: string, start: number, trackEscapes = false): number {
	const isNumber = isDigit(text.charCodeAt(start));
	let at = start;
	let escaped = false;
	while (at < text.length) {
		const ch = text.charCodeAt(at);
		if (ch === 92) {
			escaped = true;
			at = Math.min(at + 2, text.length);
			if (text.charCodeAt(at) === 123)
				while (at < text.length && text.charCodeAt(at++) !== 125);
		} else if (ch < 128) {
			if (ASCII_ID_PART[ch] !== 1 && ch !== 35 && (ch !== 46 || !isNumber)) break;
			at++;
		} else {
			const cp = text.codePointAt(at)!;
			if (!isIdPart(cp)) break;
			at += cp > 0xffff ? 2 : 1;
		}
	}
	return trackEscapes && escaped ? ~at : at;
}

/** Where the string that `quote` starts right before `start` ends, or its line. */
function stringEnd(text: string, start: number, quote: number): number {
	let at = start;
	while (at < text.length) {
		const ch = text.charCodeAt(at++);
		if (ch === quote) return at;
		if (ch === 92)
			at += text.charCodeAt(at) === 13 && text.charCodeAt(at + 1) === 10 ? 2 : 1;
		else if (ch === 10 || ch === 13) return at - 1;
	}
	return text.length;
}

/** Where the piece of a template from `start` on ends, with the backtick or the `${` after it. */
function templatePieceEnd(text: string, start: number): number {
	let at = start;
	while (at < text.length) {
		const ch = text.charCodeAt(at++);
		if (ch === 96) return at;
		if (ch === 92) at++;
		else if (ch === 36 && text.charCodeAt(at) === 123) return at + 1;
	}
	return text.length;
}

/**
 * Where the body of the regular expression from `start` on ends, with the `/` after it, or `start`
 * the bitwise complement of the stopping offset if it is unterminated.
 */
function regExpBodyEnd(text: string, start: number): number {
	let inClass = false;
	let at = start;
	while (at < text.length) {
		const ch = text.charCodeAt(at);
		if (isLineTerminator(ch)) break;
		at++;
		if (ch === 92) {
			if (at < text.length && !isLineTerminator(text.charCodeAt(at))) at++;
		} else if (ch === 91) inClass = true;
		else if (ch === 93) inClass = false;
		else if (ch === 47 && !inClass) return at;
	}
	return ~at;
}

interface ScannerOptions {
	readonly module: boolean;
	readonly names: NameTable;
	readonly onError: ScanErrorHandler;
	/** What to collect the line starts in, which is empty again for the next scanner that has it. */
	readonly lineStarts?: Integers;
}

/**
 * The lexical scanner. It holds one current token in mutable fields; decoded values are
 * computed on request. Line starts are collected as line terminators are crossed, and going
 * back to a checkpoint truncates them, so rescanning never records a line twice.
 */
export class Scanner {
	readonly text: string;
	/** Annex B HTML-like comments are only recognized for the Script goal. */
	readonly module: boolean;
	private readonly names: NameTable;
	private onError: ScanErrorHandler;

	/** Where the current token ends, and the next one starts to be looked for. */
	pos = 0;
	token: Token = Token.EndOfFile;
	tokenStart = 0;
	/** Where the token before the current one ends. */
	previousEnd = 0;
	flags = 0;
	/**
	 * What `names` calls the current identifier, keyword or private name, which has its `#`. That
	 * of a string is negative if it takes `stringName` to tell.
	 */
	name = 0;
	/** Lexical contexts immediately inside and after the bracket found by `skim`. */
	skimInside: number = Before.operator;
	skimAfter: number = Before.literal;
	skimAngles = 0;
	skimQuestions = 0;
	/** Offsets at which each line starts; `lineStarts[0]` is 0. */
	readonly lineStarts: Integers;

	constructor(text: string, options: ScannerOptions) {
		this.text = text;
		this.lineStarts = options.lineStarts ?? newIntegers();
		this.lineStarts.length = 0;
		pushTo(this.lineStarts, 0);
		this.module = options.module;
		this.names = options.names;
		this.onError = options.onError;
		if (text.charCodeAt(0) === 35 && text.charCodeAt(1) === 33) {
			this.pos = 2;
			while (this.pos < text.length && !isLineTerminator(text.charCodeAt(this.pos)))
				this.pos++;
		}
	}

	/** Saves the state for a `rewind` to come back to, on top of those saved before. */
	mark(checkpoints: Checkpoints): void {
		const at = extend(checkpoints, 7);
		const { values } = checkpoints;
		values[at] = this.pos;
		values[at + 1] = this.token;
		values[at + 2] = this.tokenStart;
		values[at + 3] = this.previousEnd;
		values[at + 4] = this.flags;
		values[at + 5] = this.name;
		values[at + 6] = this.lineStarts.length;
	}

	/** Goes back to the last state saved, and takes it off. */
	rewind(checkpoints: Checkpoints): void {
		const at = dropFrom(checkpoints, 7);
		const { values } = checkpoints;
		this.pos = values[at]!;
		this.token = values[at + 1] as Token;
		this.tokenStart = values[at + 2]!;
		this.previousEnd = values[at + 3]!;
		this.flags = values[at + 4]!;
		this.name = values[at + 5]!;
		this.lineStarts.length = values[at + 6]!;
	}

	/**
	 * Has the next token be the first one from `end` on. `lines` are the starts of the lines
	 * before that which no token was read on yet.
	 */
	skipTo(end: number, lines: ReadonlyArray<number>): void {
		for (const line of lines) this.newLine(line);
		this.pos = end;
	}

	/** Reports `[start, end)`, or the character at `start`, if the text has one there. */
	private error(message: string, start: number, end = start + 1): void {
		this.onError(message, start, Math.min(end, this.text.length));
	}

	/** Records a line start at `next`, the offset just past a line terminator. */
	private newLine(next: number): void {
		if (next > lastOf(this.lineStarts)) pushTo(this.lineStarts, next);
	}

	/** Consumes the line terminator at `pos`, counting CR LF as one line as V8 does. */
	private skipLineTerminator(): void {
		const ch = this.text.charCodeAt(this.pos);
		this.pos += ch === 13 && this.text.charCodeAt(this.pos + 1) === 10 ? 2 : 1;
		this.newLine(this.pos);
	}

	private codePointAt(pos: number): number {
		return this.text.codePointAt(pos) ?? -1;
	}

	spellsModuleRequireAt(start: number): boolean {
		MODULE_REQUIRE_AT.lastIndex = start;
		return MODULE_REQUIRE_AT.test(this.text);
	}

	scan(): Token {
		const { text } = this;
		let at = this.pos;
		this.previousEnd = at;
		this.flags = 0;
		for (;;) {
			if (at >= text.length) {
				this.tokenStart = this.pos = at;
				return (this.token = Token.EndOfFile);
			}
			const ch = text.charCodeAt(at);
			const start = ch < 128 ? START[ch]! : START_OTHER;
			if (start === START_SPACE) {
				at++;
				continue;
			}
			if (start === START_WORD) {
				this.tokenStart = at;
				const name = this.names.internWord(text, at);
				if (name < 0) {
					this.pos = at;
					return this.scanIdentifierOrKeyword();
				}
				this.name = name;
				this.pos = this.names.wordEnd;
				return (this.token = wordToken(name));
			}
			if (start === START_SINGLE) {
				this.tokenStart = at;
				this.pos = at + 1;
				return (this.token = PUNCTUATOR[ch] as Token);
			}
			if (start === START_LINE) {
				at += ch === 13 && text.charCodeAt(at + 1) === 10 ? 2 : 1;
				this.newLine(at);
				this.flags = TokenFlag.PrecedingLineBreak;
				continue;
			}
			this.tokenStart = this.pos = at;
			if (start === START_JOINED)
				return this.scanPunctuator(PUNCTUATOR[ch]!, text.charCodeAt(at + 1));
			if (this.scanOther(ch)) return this.token;
			at = this.pos;
		}
	}

	/** Takes a token at `pos`, or trivia. Returns whether it was a token. */
	private scanOther(ch: number): boolean {
		const { text } = this;
		const next = text.charCodeAt(this.pos + 1);
		switch (ch) {
			case 47: // /
				if (next === 47) {
					this.pos = lineCommentEnd(text, this.pos + 2);
					return false;
				}
				if (next === 42) {
					this.skipBlockComment();
					return false;
				}
				break;
			case 60: // <
				if (!this.module && text.startsWith("<!--", this.pos)) {
					this.pos = lineCommentEnd(text, this.pos + 4);
					return false;
				}
				break;
			case 45: // -
				if (
					!this.module &&
					text.startsWith("-->", this.pos) &&
					(this.previousEnd === 0 || isAfterLineBreak(this))
				) {
					// Only whitespace and comments may come before `-->` on its line.
					this.pos = lineCommentEnd(text, this.pos + 3);
					return false;
				}
				break;
			case 46: // .
				if (isDigit(next)) {
					this.scanNumber();
					return true;
				}
				if (next === 46 && text.charCodeAt(this.pos + 2) === 46) {
					this.fixed(3, Token.DotDotDot);
					return true;
				}
				break;
			case 63: // ?
				// `a?.5:b` is a conditional, not optional chaining.
				if (next === 46 && !isDigit(text.charCodeAt(this.pos + 2))) {
					this.fixed(2, Token.QuestionDot);
					return true;
				}
				break;
			case 34:
			case 39:
				this.scanString(ch);
				return true;
			case 96:
				this.pos++;
				this.scanTemplatePiece(true);
				return true;
			case 35: // #
				this.scanPrivateName();
				return true;
			default:
				if (isDigit(ch)) this.scanNumber();
				else if (isLineTerminator(ch)) {
					this.skipLineTerminator();
					this.flags |= TokenFlag.PrecedingLineBreak;
					return false;
				} else if (isWhitespace(ch)) {
					this.pos++;
					return false;
				} else this.scanIdentifierOrKeyword();
				return true;
		}
		this.scanPunctuator(PUNCTUATOR[ch]!, next);
		return true;
	}

	/** Takes the longest punctuator that starts with `token`, which `next` comes after. */
	private scanPunctuator(token: number, next: number): Token {
		let end = this.pos + 1;
		while (next < 128) {
			const longer = LONGER[(token << 7) | next]!;
			if (longer === 0) break;
			token = longer;
			next = this.text.charCodeAt(++end);
		}
		this.pos = end;
		return (this.token = token as Token);
	}

	/**
	 * Goes on to the next bracket or part of a template, for a look ahead that asks where brackets
	 * end. It names nothing, records no lines and reports no errors, as the parser scans all of it
	 * afterwards. In valid code it finds the same brackets as `scan`.
	 *
	 * `before` carries a `Before` context and the surrounding `SkimMode` bits. In a loop head the
	 * caller can also ask to stop at `;`, `?`, `:` and the operators `in` and `of`.
	 */
	skim(before: number, head: boolean, angles = 0, questions = 0): Token {
		const { text } = this;
		let mode = before & ~SKIM_KIND;
		before &= SKIM_KIND;
		let at = this.pos;
		for (;;) {
			at = this.skipTrivia(at);
			if (at >= text.length) return this.skimmed(at, 0, Token.EndOfFile);
			const ch = text.charCodeAt(at);
			const lineBreak = isAfterLineBreak(this);
			if (lineBreak && (before === Before.jump || before === Before.jumpLabel))
				before = STATEMENT;
			if (
				ch !== 123 &&
				(before === Before.arrowBody || before === Before.asyncArrowBody)
			) {
				mode = enterConciseArrow(mode, before === Before.asyncArrowBody);
				before = OPERATOR;
				questions = 0;
			}
			if (ch >= 128 || ASCII_ID_PART[ch] === 1 || ch === 35 || ch === 92) {
				const start = at;
				const end = wordEnd(text, start, true);
				at = end < 0 ? ~end : end;
				if (at === start) at++;
				if (before === Before.property) {
					before = LITERAL;
					continue;
				}
				if (
					before === Before.functionExpression ||
					before === Before.functionDeclaration ||
					before === Before.classExpression ||
					before === Before.classDeclaration
				)
					continue;
				const word = skimKeyword(text, start, at, ch);
				if (before === Before.forHead && word === Token.Await) continue;
				if ((head || (mode & LOOP_HEAD) !== 0) && angles === 0 && isValueBefore(before)) {
					const next = this.skimLoopWord(
						word,
						start,
						at,
						end < 0,
						before,
						mode,
						head,
						questions,
					);
					if (next === STOP) return this.token;
					if (next !== GO_ON) {
						before = next;
						continue;
					}
				}
				if (word === undefined && before !== Before.jump && !isMemberBefore(before)) {
					before = skimIdentifier(before, lineBreak);
				} else {
					const context = skimWordContext(word, before, mode, lineBreak);
					before = context & SKIM_KIND;
					mode = context & ~SKIM_KIND;
				}
				continue;
			}
			switch (ch) {
				case 40:
					return this.skimParen(at, before, mode, angles, questions);
				case 91:
					return this.skimBracket(at, before, mode, angles, questions);
				case 123:
					return this.skimBrace(at, before, mode, angles, questions);
				case 41:
				case 93:
				case 125:
					return this.skimmed(at, 1, PUNCTUATOR[ch] as Token);
				case 34:
				case 39:
					at = stringEnd(text, at + 1, ch);
					before = LITERAL;
					continue;
				case 46: // .
					if (text.startsWith("...", at)) {
						at += 2;
						before = OPERATOR;
					} else if (
						before !== Before.classExpression &&
						before !== Before.classDeclaration
					)
						before = PROPERTY;
					break;
				case 44:
					before = OPERATOR;
					if (angles === 0) {
						mode = exitConciseArrow(mode) & ~(FUNCTION_KIND | RETURN_TYPE);
						questions = 0;
						if (mode & MEMBERS) before = MEMBER;
					}
					break;
				default:
					at = this.skimOperator(ch, at, before, mode, head, angles, questions);
					if (at === STOP) return this.token;
					before = this.skimAfter & SKIM_KIND;
					mode = this.skimAfter & ~SKIM_KIND;
					angles = this.skimAngles;
					questions = this.skimQuestions;
					continue;
			}
			at++;
		}
	}

	/**
	 * Goes past a token that few skims meet, or that asks more than one question. Returns where it
	 * ends and leaves the context in the fields for a bracket, or returns `STOP` if the skim ends.
	 */
	private skimOperator(
		ch: number,
		at: number,
		before: number,
		mode: number,
		head: boolean,
		angles: number,
		questions: number,
	): number {
		const { text } = this;
		const start = at++;
		switch (ch) {
			case 96:
				at = templatePieceEnd(text, at);
				if (text.charCodeAt(at - 1) === 123) {
					this.skimInside = mode & ~OWN_BRACKET_CONTEXT;
					mode |= Before.literal;
					this.skimBoundary(
						start,
						at - start,
						Token.TemplateHead,
						mode,
						angles,
						questions,
					);
					return STOP;
				}
				before = Before.literal;
				break;
			case 47: // /
				if (!isValueBefore(before)) {
					const end = regExpBodyEnd(text, at);
					at = end < 0 ? ~end : wordEnd(text, end);
					before = Before.literal;
				} else {
					if (text.charCodeAt(at) === 61) at++;
					before = Before.operator;
				}
				angles = 0;
				break;
			case 42: // *
				if (
					before === Before.functionExpression ||
					before === Before.functionDeclaration ||
					isMemberBefore(before)
				)
					mode |= FUNCTION_GENERATOR;
				else before = Before.operator;
				break;
			case 43: // +
			case 45: // -
				// `++` and `--` can be on either side of a value.
				if (text.charCodeAt(at) === ch) at++;
				else before = Before.operator;
				angles = 0;
				break;
			case 33: // !
				if (
					!(mode & SkimMode.types) ||
					isAfterLineBreak(this) ||
					text.charCodeAt(at) === 61
				)
					before = Before.operator;
				break;
			case 60: // <
				if (
					mode & SkimMode.types &&
					(angles > 0 || isValueBefore(before)) &&
					text.charCodeAt(at) !== 61
				)
					angles++;
				before = Before.operator;
				break;
			case 62: // >
				before = angles === 1 ? Before.literal : Before.operator;
				if (angles > 0) angles--;
				break;
			case 61: // =
				if (text.charCodeAt(at) === 62) {
					at++;
					if (mode & RETURN_TYPE) before = Before.operator;
					else
						before =
							before === Before.asyncParameters
								? Before.asyncArrowBody
								: Before.arrowBody;
				} else before = Before.operator;
				break;
			case 63: // ?
				before = Before.operator;
				if (text.charCodeAt(at) === 63) at++;
				else if (text.charCodeAt(at) === 46 && !isDigit(text.charCodeAt(at + 1))) {
					at++;
					before = Before.property;
				} else {
					if (mode & (CONCISE_ARROW | CASE_TEST)) questions++;
					if (head) {
						this.skimBoundary(start, 1, Token.Question, mode, angles, questions);
						return STOP;
					}
				}
				break;
			case 58: {
				const type = mode & SkimMode.types ? returnTypeOf(before) : 0;
				if (type !== 0) {
					mode |= type;
					before = Before.operator;
					break;
				}
				// The test of a `case` can have a conditional expression, whose own colon this is.
				if (questions > 0) {
					questions--;
					before = Before.operator;
				} else {
					mode = exitConciseArrow(mode);
					before =
						before === Before.label || mode & CASE_TEST
							? Before.statement
							: Before.operator;
					mode &= ~CASE_TEST;
				}
				if (head) {
					this.skimBoundary(start, 1, Token.Colon, mode | before, angles, questions);
					return STOP;
				}
				break;
			}
			case 59:
				if (head) {
					this.skimmed(start, 1, Token.Semicolon);
					return STOP;
				}
				mode = exitConciseArrow(mode) & ~(FUNCTION_KIND | CASE_TEST | RETURN_TYPE);
				before = mode & MEMBERS ? Before.member : Before.statement;
				break;
			default:
				before = Before.operator;
		}
		this.skimAfter = mode | before;
		this.skimAngles = angles;
		this.skimQuestions = questions;
		return at;
	}

	/**
	 * Decides whether the word in `[start, end)` is the operator of a loop head. Returns the
	 * context after it if it is, `GO_ON` if not, and `STOP` if the skim ends there.
	 */
	private skimLoopWord(
		word: Token | undefined,
		start: number,
		end: number,
		escaped: boolean,
		before: number,
		mode: number,
		head: boolean,
		questions: number,
	): number {
		const operator =
			word === Token.Of || word === Token.In
				? word
				: escaped
					? this.escapedIterationOperator(start, end)
					: undefined;
		if (operator === undefined) return GO_ON;
		// `async of =>` has a parameter named `of`, even in a classic for initializer.
		if (
			operator === Token.Of &&
			(before === Before.asyncWord || before === Before.asyncStatement) &&
			this.text.startsWith("=>", this.skipTrivia(end))
		)
			return Before.asyncParameters;
		if (!head) return Before.operator;
		this.skimBoundary(start, end - start, operator, mode, 0, questions);
		return STOP;
	}

	private skimParen(
		at: number,
		before: number,
		mode: number,
		angles: number,
		questions: number,
	): Token {
		this.skimInside =
			(mode & ~OWN_BRACKET_CONTEXT) | (before === Before.forHead ? LOOP_HEAD : 0);
		let after: number = Before.paren;
		switch (before) {
			case Before.functionExpression:
				after = Before.functionExpressionBody;
				break;
			case Before.functionDeclaration:
				after = Before.functionDeclarationBody;
				break;
			case Before.head:
			case Before.forHead:
			case Before.catchHead:
				after = Before.statement;
				break;
			case Before.classExpression:
			case Before.classDeclaration:
				after = before;
				break;
			case Before.asyncWord:
			case Before.asyncStatement:
				after = Before.asyncParameters;
				break;
			default:
				if (isMemberBefore(before)) after = Before.memberBody;
		}
		return this.skimBoundary(at, 1, Token.OpenParen, mode | after, angles, questions);
	}

	private skimBracket(
		at: number,
		before: number,
		mode: number,
		angles: number,
		questions: number,
	): Token {
		this.skimInside = mode & ~OWN_BRACKET_CONTEXT;
		let after: number = Before.literal;
		if (isMemberBefore(before)) {
			after = Before.memberName;
			if (before === Before.asyncMember) mode |= FUNCTION_ASYNC;
		} else if (before === Before.classExpression || before === Before.classDeclaration) {
			after = before;
		}
		return this.skimBoundary(at, 1, Token.OpenBracket, mode | after, angles, questions);
	}

	private skimBrace(
		at: number,
		before: number,
		mode: number,
		angles: number,
		questions: number,
	): Token {
		if (mode & RETURN_TYPE) {
			if (angles > 0 || before === Before.operator) {
				this.skimInside = (mode & ~OWN_BRACKET_CONTEXT) | MEMBERS | Before.member;
				const after = mode | Before.literal;
				return this.skimBoundary(at, 1, Token.OpenBrace, after, angles, questions);
			}
			before = bodyAfter(mode);
			mode &= ~RETURN_TYPE;
		}
		const functionBody =
			before === Before.functionExpressionBody ||
			before === Before.functionDeclarationBody ||
			before === Before.memberBody;
		const arrowBody = before === Before.arrowBody || before === Before.asyncArrowBody;
		const block =
			functionBody ||
			arrowBody ||
			before === Before.statement ||
			before === Before.paren ||
			before === Before.asyncParameters ||
			before === Before.catchHead ||
			before === Before.staticMember;
		let inside = mode & ~OWN_BRACKET_CONTEXT;
		if (functionBody || arrowBody) {
			inside &= ~SUSPENSION;
			if (before === Before.asyncArrowBody || (functionBody && mode & FUNCTION_ASYNC))
				inside |= SkimMode.await;
			if (functionBody && mode & FUNCTION_GENERATOR) inside |= SkimMode.yield;
		}
		this.skimInside = inside | (block ? Before.statement : MEMBERS | Before.member);
		const declaration =
			before === Before.functionDeclarationBody ||
			before === Before.classDeclaration ||
			before === Before.statement ||
			before === Before.catchHead;
		const after =
			before === Before.memberBody || before === Before.staticMember
				? Before.member
				: declaration
					? Before.statement
					: Before.literal;
		return this.skimBoundary(
			at,
			1,
			Token.OpenBrace,
			(mode & ~FUNCTION_KIND) | after,
			angles,
			questions,
		);
	}

	private skimBoundary(
		start: number,
		length: number,
		token: Token,
		after: number,
		angles: number,
		questions: number,
	): Token {
		this.skimAfter = after;
		this.skimAngles = angles;
		this.skimQuestions = questions;
		return this.skimmed(start, length, token);
	}

	/** The parser reports an escaped iteration operator only if it can find that boundary. */
	private escapedIterationOperator(start: number, end: number): Token | undefined {
		this.skimmed(start, end - start, Token.Identifier);
		this.flags |= TokenFlag.Escaped;
		const word = this.identifierName();
		return word === "in" ? Token.In : word === "of" ? Token.Of : undefined;
	}

	private skimmed(start: number, length: number, token: Token): Token {
		this.tokenStart = start;
		this.pos = start + length;
		return (this.token = token);
	}

	/** Goes on in a template after a substitution, and says whether another one starts. */
	skimTemplate(): boolean {
		this.pos = templatePieceEnd(this.text, this.pos);
		return this.text.charCodeAt(this.pos - 1) === 123;
	}

	/** Whether the next unescaped word spells a contextual keyword. */
	followsWord(word: string, sameLine: boolean): boolean {
		const flags = this.flags;
		const at = this.skipTrivia(this.pos);
		const lineBreak = isAfterLineBreak(this);
		this.flags = flags;
		return (
			(!sameLine || !lineBreak) &&
			this.text.startsWith(word, at) &&
			wordEnd(this.text, at) === at + word.length
		);
	}

	/**
	 * What follows a skimmed bracket when it distinguishes a pattern, an arrow head,
	 * a TypeScript signature or a continued value.
	 */
	follower(types = false): Token | undefined {
		const { text } = this;
		const at = this.skipTrivia(this.pos);
		const next = text.charCodeAt(at + 1);
		switch (text.charCodeAt(at)) {
			case 58:
				return types && this.token === Token.CloseParen ? Token.Colon : undefined;
			case 123:
				return types && this.token === Token.CloseParen ? Token.OpenBrace : undefined;
			case 61: // =
				if (next === 62)
					return isAfterLineBreak(this) ? undefined : Token.EqualsGreaterThan;
				return next === 61 ? undefined : Token.Equals;
			case 46: // .
				return next === 46 || isDigit(next) ? undefined : Token.Dot;
			case 63: // ?
				return next === 46 && !isDigit(text.charCodeAt(at + 2)) ? Token.Dot : undefined;
			case 33: // !
				return next === 61 ? undefined : Token.Dot;
			case 60: // < for type arguments, also as `<<`.
				return next === 61 || (next === 60 && text.charCodeAt(at + 2) === 61)
					? undefined
					: Token.Dot;
			case 40:
			case 91:
			case 96:
				return Token.Dot;
			default:
				return undefined;
		}
	}

	/**
	 * Whether the first token in the current `(`, or the one after a name there, says that it groups
	 * a value and has no parameters. If not, only what is after its `)` can tell. This leaves
	 * `pos` where it stopped, which the caller has to put back.
	 */
	opensGroup(): boolean {
		const { text, flags } = this;
		let at = this.skipTrivia(this.pos);
		let isGroup = GROUP_START[text.charCodeAt(at)] === 1;
		if (!isGroup && isWordAt(text, at)) {
			at = this.skipTrivia(wordEnd(text, at));
			const ch = text.charCodeAt(at);
			if (ch === 63) {
				at = this.skipTrivia(at + 1);
				isGroup = !OPTIONAL_END.includes(text.charCodeAt(at));
			} else
				isGroup = isWordAt(text, at) || isOperatorAt(text, at) || GROUP_GOES_ON[ch] === 1;
		}
		this.flags = flags;
		this.pos = at;
		return isGroup;
	}

	/**
	 * What the current `[` or `{` opens, as far as its first parts can tell. Only `Opens.pattern`
	 * and `Opens.literal` are certain. The others go by what sources have, so the parser has to
	 * find out by itself if one was wrong, which is once a `=` does or doesn't come after it. This
	 * leaves `pos` where it stopped, which the caller has to put back.
	 */
	opens(): number {
		const { flags } = this;
		const opens = this.opensAt(this.skipTrivia(this.pos), this.token === Token.OpenBrace);
		this.flags = flags;
		return opens;
	}

	private opensAt(at: number, isObject: boolean): number {
		const { text } = this;
		/** By bit, 1 for an object among the brackets around the current one, from the inside out. */
		let objects = 0;
		let depth = 0;
		for (;;) {
			let ch = text.charCodeAt(at);
			if (ch === 44) {
				at = this.skipTrivia(at + 1);
				continue;
			}
			if (ch === (isObject ? 125 : 93)) {
				at = this.skipTrivia(at + 1);
				ch = text.charCodeAt(at);
				if (depth-- === 0)
					return this.stopAt(
						at,
						ch === 61 && !isOperatorAt(text, at) ? Opens.pattern : Opens.literal,
					);
				isObject = (objects & 1) === 1;
				objects >>= 1;
				if (ch === 44 || ch === 93 || ch === 125) continue;
				return this.stopAt(at, isOperatorAt(text, at) ? Opens.value : Opens.unknown);
			}
			const isRest = ch === 46 && text.startsWith("...", at);
			if (isRest) at = this.skipTrivia(at + 3);
			else if (isObject) {
				if (ch === 42) return this.stopAt(at, Opens.value);
				if (ch === 34 || ch === 39) at = stringEnd(text, at + 1, ch);
				else if (isWordAt(text, at)) at = wordEnd(text, at);
				else return this.stopAt(at, Opens.unknown);
				at = this.skipTrivia(at);
				ch = text.charCodeAt(at);
				if (ch === 44 || ch === 125) continue;
				if (ch === 61) return this.stopAt(at, Opens.target);
				// A method, or a word ahead of one.
				if (ch !== 58) return this.stopAt(at, Opens.value);
				at = this.skipTrivia(at + 1);
			}
			ch = text.charCodeAt(at);
			if (ch === 91 || ch === 123) {
				if (++depth > MOST_OPEN) return this.stopAt(at, Opens.unknown);
				objects = (objects << 1) | Number(isObject);
				isObject = ch === 123;
				at = this.skipTrivia(at + 1);
				continue;
			}
			if (VALUE_START[ch] === 1) return this.stopAt(at, Opens.value);
			if (!isWordAt(text, at)) return this.stopAt(at, Opens.unknown);
			const start = at;
			let end = wordEnd(text, at);
			at = this.skipTrivia(end);
			let isTarget = !isValueWord(text, start, end);
			while (text.charCodeAt(at) === 46) {
				at = this.skipTrivia(at + 1);
				end = wordEnd(text, at);
				if (end === at) return this.stopAt(at, Opens.unknown);
				at = this.skipTrivia(end);
				isTarget = true;
			}
			ch = text.charCodeAt(at);
			if (ch === 44 || ch === 93 || ch === 125) {
				if (!isTarget || (isRest && ch === 44)) return this.stopAt(at, Opens.value);
			} else if (ch === 91)
				return this.stopAt(at, isObject ? Opens.value : Opens.unknown);
			// A default, or in TypeScript a `!`.
			else if ((ch === 61 || ch === 33) && !isOperatorAt(text, at))
				return this.stopAt(at, Opens.unknown);
			else return this.stopAt(at, Opens.value);
		}
	}

	private stopAt(at: number, opens: number): number {
		this.pos = at;
		return opens;
	}

	/** Where the token from `at` on starts. The flags say whether it is on another line. */
	private skipTrivia(at: number): number {
		const { text } = this;
		this.flags = 0;
		for (; at < text.length; at++) {
			const ch = text.charCodeAt(at);
			// Most tokens start right here, with something that isn't any of these.
			if (ch > 32 && ch < 128 && ch !== 47 && (this.module || (ch !== 60 && ch !== 45)))
				return at;
			if (isLineTerminator(ch)) this.flags = TokenFlag.PrecedingLineBreak;
			else if (isWhitespace(ch)) continue;
			else if (ch === 47 && text.charCodeAt(at + 1) === 42) {
				const end = text.indexOf("*/", at + 2);
				if (end < 0) return text.length;
				if (hasLineTerminator(text, at, end)) this.flags = TokenFlag.PrecedingLineBreak;
				at = end + 1;
			} else if (
				(ch === 47 && text.charCodeAt(at + 1) === 47) ||
				(ch === 60 && text.startsWith("<!--", at)) ||
				(ch === 45 && isAfterLineBreak(this) && text.startsWith("-->", at))
			)
				at = lineCommentEnd(text, at) - 1;
			else return at;
		}
		return at;
	}

	private fixed(length: number, kind: Token): Token {
		this.pos += length;
		return (this.token = kind);
	}

	private skipBlockComment(): void {
		const start = this.pos;
		this.pos += 2;
		for (;;) {
			if (this.pos >= this.text.length) {
				this.error("Unterminated comment", start, this.pos);
				return;
			}
			const ch = this.text.charCodeAt(this.pos);
			if (ch === 42 && this.text.charCodeAt(this.pos + 1) === 47) {
				this.pos += 2;
				return;
			}
			if (isLineTerminator(ch)) {
				this.skipLineTerminator();
				this.flags |= TokenFlag.PrecedingLineBreak;
			} else this.pos++;
		}
	}

	private scanPrivateName(): Token {
		this.pos++;
		const next = this.text.charCodeAt(this.pos);
		if (next < 128 && START[next] === START_WORD) {
			const name = this.names.internWord(this.text, this.tokenStart);
			if (name >= 0) {
				this.name = name;
				this.pos = this.names.wordEnd;
				return (this.token = Token.PrivateName);
			}
		}
		const cp = this.peekIdentifierCodePoint();
		if (cp < 0 || !isIdStart(cp)) {
			this.error("Invalid character", this.tokenStart);
			return (this.token = Token.Unknown);
		}
		this.scanIdentifierRest();
		this.token = Token.PrivateName;
		this.name = this.names.intern(`#${this.identifierName()}`);
		return this.token;
	}

	/** The code point at `pos`, resolving a `\u` escape without consuming it; -1 if invalid. */
	private peekIdentifierCodePoint(): number {
		if (this.text.charCodeAt(this.pos) !== 92) return this.codePointAt(this.pos);
		const save = this.pos;
		const cp = this.readUnicodeEscape(false);
		this.pos = save;
		return cp;
	}

	/** Takes a word that `internWord` can't. */
	private scanIdentifierOrKeyword(): Token {
		const cp = this.peekIdentifierCodePoint();
		if (cp < 0 || !isIdStart(cp)) {
			this.error("Invalid character", this.pos);
			this.pos += cp > 0xffff ? 2 : 1;
			return (this.token = Token.Unknown);
		}
		this.scanIdentifierRest();
		// `identifierName` reads the kind, which is still that of the token before.
		this.token = Token.Identifier;
		this.name = this.names.intern(this.identifierName());
		return (this.token = wordToken(this.name));
	}

	private scanIdentifierRest(): void {
		let first = true;
		while (this.pos < this.text.length) {
			const ch = this.text.charCodeAt(this.pos);
			if (ch === 92) {
				const escapeStart = this.pos;
				const cp = this.readUnicodeEscape(true);
				if (cp < 0) continue;
				if (!(first ? isIdStart(cp) : isIdPart(cp)))
					this.error("Invalid identifier escape", escapeStart, this.pos);
				this.flags |= TokenFlag.Escaped;
			} else {
				const cp = this.codePointAt(this.pos);
				if (!(first ? isIdStart(cp) : isIdPart(cp))) return;
				this.pos += cp > 0xffff ? 2 : 1;
			}
			first = false;
		}
	}

	/** Reads `\uXXXX` or `\u{...}` at `pos`. Returns -1 and optionally reports when malformed. */
	private readUnicodeEscape(report: boolean): number {
		const start = this.pos;
		if (this.text.charCodeAt(this.pos + 1) !== 117) {
			this.pos++;
			if (report) this.error("Invalid escape", start, this.pos);
			return -1;
		}
		this.pos += 2;
		const cp = this.readHexEscapeBody();
		if (cp < 0 && report) this.error("Invalid Unicode escape sequence", start, this.pos);
		return cp;
	}

	/** Reads the part of a `\u` escape after the `u`. */
	private readHexEscapeBody(): number {
		const text = this.text;
		if (text.charCodeAt(this.pos) === 123) {
			this.pos++;
			let value = 0;
			let digits = 0;
			for (;;) {
				const d = hexValue(text.charCodeAt(this.pos));
				if (d < 0) break;
				value = value * 16 + d;
				digits++;
				this.pos++;
			}
			if (digits === 0 || text.charCodeAt(this.pos) !== 125 || value > 0x10ffff)
				return -1;
			this.pos++;
			return value;
		}
		let value = 0;
		for (let i = 0; i < 4; i++) {
			const d = hexValue(text.charCodeAt(this.pos));
			if (d < 0) return -1;
			value = value * 16 + d;
			this.pos++;
		}
		return value;
	}

	/** The identifier or private name of the current token with escapes resolved, without `#`. */
	identifierName(): string {
		const start =
			this.token === Token.PrivateName ? this.tokenStart + 1 : this.tokenStart;
		if (!(this.flags & TokenFlag.Escaped)) return this.text.slice(start, this.pos);
		let out = "";
		let i = start;
		while (i < this.pos) {
			if (this.text.charCodeAt(i) === 92) {
				const save = this.pos;
				this.pos = i;
				const cp = this.readUnicodeEscape(false);
				i = this.pos;
				this.pos = save;
				if (cp >= 0) out += String.fromCodePoint(cp);
			} else out += this.text[i++];
		}
		return out;
	}

	private scanNumber(): Token {
		const text = this.text;
		const start = this.pos;
		const ch = text.charCodeAt(start);
		if (ch === 48) {
			const next = text.charCodeAt(start + 1) | 32;
			const radix = next === 120 ? 16 : next === 111 ? 8 : next === 98 ? 2 : 0;
			if (radix !== 0) {
				this.pos += 2;
				if (this.scanDigits(radix) === 0) this.error("Digit expected", this.pos);
				return this.finishNumber(true);
			}
			if (isDigit(text.charCodeAt(start + 1))) {
				// Legacy octal (`017`) or non-octal decimal (`089`); separators are not allowed.
				this.pos++;
				let octal = true;
				while (isDigit(text.charCodeAt(this.pos))) {
					if (text.charCodeAt(this.pos) >= 56) octal = false;
					this.pos++;
				}
				this.flags |= TokenFlag.LegacyOctal;
				if (text.charCodeAt(this.pos) === 95)
					this.error("Numeric separators are not allowed here", this.pos);
				if (!octal && text.charCodeAt(this.pos) === 46) {
					this.pos++;
					this.scanDigits(10);
					this.flags |= TokenFlag.Scientific;
				}
				if (!octal) this.scanExponent();
				return this.finishNumber(false);
			}
		}
		// A decimal literal starting with 0 is the single digit `0`, so `0_1` is an error.
		if (ch === 48 && text.charCodeAt(start + 1) === 95)
			this.error("Numeric separators are not allowed here", start + 1);
		if (ch !== 46) this.scanDigits(10);
		if (text.charCodeAt(this.pos) === 46) {
			this.pos++;
			this.flags |= TokenFlag.Scientific;
			if (text.charCodeAt(this.pos) === 95)
				this.error("Numeric separators are not allowed here", this.pos);
			this.scanDigits(10);
			this.scanExponent();
			return this.finishNumber(false);
		}
		this.scanExponent();
		return this.finishNumber((this.flags & TokenFlag.Scientific) === 0);
	}

	private scanExponent(): void {
		const text = this.text;
		if ((text.charCodeAt(this.pos) | 32) !== 101) return;
		this.pos++;
		this.flags |= TokenFlag.Scientific;
		if (text.charCodeAt(this.pos) === 43 || text.charCodeAt(this.pos) === 45) this.pos++;
		if (this.scanDigits(10) === 0) this.error("Digit expected", this.pos);
	}

	/** Scans digits with separators, reporting misplaced `_`. Returns the digit count. */
	private scanDigits(radix: number): number {
		const text = this.text;
		let count = 0;
		let lastSeparator = false;
		for (;;) {
			const ch = text.charCodeAt(this.pos);
			if (ch === 95) {
				if (count === 0 || lastSeparator)
					this.error(
						lastSeparator
							? "Multiple consecutive numeric separators are not permitted"
							: "Numeric separators are not allowed here",
						this.pos,
					);
				lastSeparator = true;
				this.pos++;
				continue;
			}
			const d = hexValue(ch);
			if (d < 0 || d >= radix) break;
			lastSeparator = false;
			count++;
			this.pos++;
		}
		if (lastSeparator)
			this.error("Numeric separators are not allowed here", this.pos - 1);
		return count;
	}

	private finishNumber(allowBigInt: boolean): Token {
		let kind: Token = Token.NumericLiteral;
		if (this.text.charCodeAt(this.pos) === 110) {
			if (!allowBigInt || this.flags & TokenFlag.LegacyOctal)
				this.error("Invalid BigInt literal", this.pos);
			this.pos++;
			kind = Token.BigIntLiteral;
		}
		const cp = this.codePointAt(this.pos);
		if (cp >= 0 && (isIdStart(cp) || isDigit(cp) || cp === 92))
			this.error(
				"An identifier or keyword cannot immediately follow a numeric literal",
				this.pos,
			);
		return (this.token = kind);
	}

	/** The value of the current numeric literal; for a BigInt, its digits in `bigIntValue`. */
	numberValue(): number {
		if (this.pos - this.tokenStart < 10 && (this.flags & TokenFlag.LegacyOctal) === 0) {
			let value = 0;
			let at = this.tokenStart;
			for (; at < this.pos; at++) {
				const ch = this.text.charCodeAt(at);
				if (!isDigit(ch)) break;
				value = value * 10 + ch - 48;
			}
			if (at === this.pos) return value;
		}
		const raw = this.text.slice(this.tokenStart, this.pos).replaceAll("_", "");
		if (this.flags & TokenFlag.LegacyOctal) {
			return /[89]/.test(raw) ? Number(raw) : Number.parseInt(raw, 8);
		}
		return Number(raw);
	}

	bigIntValue(): bigint {
		return BigInt(this.text.slice(this.tokenStart, this.pos - 1).replaceAll("_", ""));
	}

	private scanString(quote: number): Token {
		const text = this.text;
		this.name = this.names.internString(text, this.pos + 1, quote);
		if (this.name >= 0) {
			this.pos = this.names.wordEnd;
			return (this.token = Token.StringLiteral);
		}
		this.pos++;
		for (;;) {
			if (this.pos >= text.length) {
				this.flags |= TokenFlag.Unterminated;
				this.error("Unterminated string literal", this.tokenStart, this.pos);
				break;
			}
			const ch = text.charCodeAt(this.pos);
			if (ch === quote) {
				this.pos++;
				break;
			}
			if (ch === 10 || ch === 13) {
				this.flags |= TokenFlag.Unterminated;
				this.error("Unterminated string literal", this.tokenStart, this.pos);
				break;
			}
			if (ch === 92) {
				this.flags |= TokenFlag.Escaped;
				this.scanEscape(false);
				continue;
			}
			this.pos++;
			// U+2028 and U+2029 may appear in strings but still start a line for positions.
			if (ch === 0x2028 || ch === 0x2029) this.newLine(this.pos);
		}
		return (this.token = Token.StringLiteral);
	}

	/**
	 * Validates one escape sequence at `pos` and returns its cooked text, or undefined when it is
	 * invalid. In a template, an invalid escape sets `InvalidTemplateEscape` instead of reporting,
	 * because only the parser knows whether the template is tagged.
	 */
	private scanEscape(template: boolean): string | undefined {
		const text = this.text;
		const start = this.pos;
		this.pos++;
		const ch = text.charCodeAt(this.pos);
		this.pos++;
		switch (ch) {
			case 110:
				return "\n";
			case 116:
				return "\t";
			case 114:
				return "\r";
			case 98:
				return "\b";
			case 102:
				return "\f";
			case 118:
				return "\v";
			case 13:
				if (text.charCodeAt(this.pos) === 10) this.pos++;
				this.newLine(this.pos);
				return "";
			case 10:
			case 0x2028:
			case 0x2029:
				this.newLine(this.pos);
				return "";
			case 120: {
				const hi = hexValue(text.charCodeAt(this.pos));
				const lo = hexValue(text.charCodeAt(this.pos + 1));
				if (hi < 0 || lo < 0)
					return this.invalidEscape(
						template,
						start,
						"Invalid hexadecimal escape sequence",
					);
				this.pos += 2;
				return String.fromCharCode(hi * 16 + lo);
			}
			case 117: {
				const cp = this.readHexEscapeBody();
				if (cp < 0)
					return this.invalidEscape(template, start, "Invalid Unicode escape sequence");
				return String.fromCodePoint(cp);
			}
			case 56:
			case 57:
				if (template)
					return this.invalidEscape(
						template,
						start,
						"\\8 and \\9 are not allowed in templates",
					);
				this.flags |= TokenFlag.LegacyOctal;
				return String.fromCharCode(ch);
			default:
				if (ch >= 48 && ch <= 55) {
					if (ch === 48 && !isDigit(text.charCodeAt(this.pos))) return "\0";
					if (template)
						return this.invalidEscape(
							template,
							start,
							"Octal escape sequences are not allowed in templates",
						);
					let value = ch - 48;
					const max = ch <= 51 ? 2 : 1;
					for (let i = 0; i < max; i++) {
						const d = text.charCodeAt(this.pos);
						// Not a number at the end of the text.
						if (!(d >= 48 && d <= 55)) break;
						value = value * 8 + d - 48;
						this.pos++;
					}
					this.flags |= TokenFlag.LegacyOctal;
					return String.fromCharCode(value);
				}
				if (Number.isNaN(ch)) {
					this.pos--;
					return undefined;
				}
				// Of a surrogate pair this is the first half. The second stands for itself.
				return text[start + 1];
		}
	}

	private invalidEscape(template: boolean, start: number, message: string): undefined {
		if (template) this.flags |= TokenFlag.InvalidTemplateEscape;
		else this.error(message, start, this.pos);
		return undefined;
	}

	/** The cooked value of the current string literal. */
	stringValue(): string {
		if (!(this.flags & TokenFlag.Escaped))
			return this.text.slice(this.tokenStart + 1, this.pos - 1);
		return this.cook(this.tokenStart + 1, this.contentEnd(), false) ?? "";
	}

	/** What `names` calls the value of the current string literal. */
	stringName(): number {
		if (this.name >= 0) return this.name;
		return this.flags & TokenFlag.Escaped
			? this.names.intern(this.stringValue())
			: this.names.intern(this.text, this.tokenStart + 1, this.pos - 1);
	}

	private contentEnd(): number {
		return this.flags & TokenFlag.Unterminated ? this.pos : this.pos - 1;
	}

	/** Decodes `[from, to)`, part of the current token, again. */
	private cook(from: number, to: number, template: boolean): string | undefined {
		const { pos, flags, text } = this;
		let out = "";
		/** Where what stands for itself starts, up to the current position. */
		let plain = from;
		this.pos = from;
		let ok = true;
		while (this.pos < to) {
			const ch = text.charCodeAt(this.pos);
			if (ch === 92) {
				out += text.slice(plain, this.pos);
				const part = this.scanEscapeSilently(template);
				if (part === undefined) ok = false;
				else out += part;
				plain = this.pos;
			} else if (template && ch === 13) {
				// Templates normalize CR and CR LF to LF in both cooked and raw values.
				out += `${text.slice(plain, this.pos)}\n`;
				this.pos += text.charCodeAt(this.pos + 1) === 10 ? 2 : 1;
				plain = this.pos;
			} else this.pos++;
		}
		out += text.slice(plain, to);
		this.pos = pos;
		this.flags = flags;
		return ok ? out : undefined;
	}

	private scanEscapeSilently(template: boolean): string | undefined {
		const onError = this.onError;
		this.onError = () => {};
		try {
			return this.scanEscape(template);
		} finally {
			this.onError = onError;
		}
	}

	/** Scans a template piece starting after `` ` `` or `}`. */
	private scanTemplatePiece(head: boolean): Token {
		const text = this.text;
		for (;;) {
			if (this.pos >= text.length) {
				this.flags |= TokenFlag.Unterminated;
				this.error("Unterminated template literal", this.tokenStart, this.pos);
				return (this.token = head ? Token.NoSubstitutionTemplate : Token.TemplateTail);
			}
			const ch = text.charCodeAt(this.pos);
			if (ch === 96) {
				this.pos++;
				return (this.token = head ? Token.NoSubstitutionTemplate : Token.TemplateTail);
			}
			if (ch === 36 && text.charCodeAt(this.pos + 1) === 123) {
				this.pos += 2;
				return (this.token = head ? Token.TemplateHead : Token.TemplateMiddle);
			}
			if (ch === 92) {
				this.flags |= TokenFlag.Escaped;
				this.scanEscape(true);
				continue;
			}
			if (isLineTerminator(ch)) {
				if (ch === 13) this.flags |= TokenFlag.CarriageReturn;
				this.skipLineTerminator();
				continue;
			}
			this.pos++;
		}
	}

	/** Bounds of the current template piece's characters, excluding delimiters. */
	private templateContent(): [number, number] {
		const from = this.tokenStart + 1;
		let to = this.pos;
		if (!(this.flags & TokenFlag.Unterminated))
			to -=
				this.token === Token.TemplateHead || this.token === Token.TemplateMiddle ? 2 : 1;
		return [from, to];
	}

	/** The cooked value of the current template piece, or undefined when it holds an invalid escape. */
	templateCooked(): string | undefined {
		const [from, to] = this.templateContent();
		return this.cook(from, to, true);
	}

	/** What `names` calls the cooked value of the current template piece, or -1 without one. */
	templateName(): number {
		const [from, to] = this.templateContent();
		if ((this.flags & (TokenFlag.Escaped | TokenFlag.CarriageReturn)) === 0)
			return this.names.intern(this.text, from, to);
		const cooked = this.cook(from, to, true);
		return cooked === undefined ? -1 : this.names.intern(cooked);
	}

	/** The raw value of the current template piece, with CR and CR LF normalized to LF. */
	templateRaw(): string {
		const [from, to] = this.templateContent();
		return this.text.slice(from, to).replace(/\r\n?/g, "\n");
	}

	/** The source of the current RegExp literal split into body and flags. */
	regExpParts(): { body: string; flags: string } {
		const raw = this.text.slice(this.tokenStart, this.pos);
		const close = raw.lastIndexOf("/");
		return { body: raw.slice(1, close), flags: raw.slice(close + 1) };
	}

	/** Merges the current `>` with following `>` and `=` into the longest operator. */
	rescanGreaterThan(): Token {
		if (this.token !== Token.GreaterThan) return this.token;
		const text = this.text;
		this.pos = this.tokenStart + 1;
		if (text.charCodeAt(this.pos) === 62) {
			if (text.charCodeAt(this.pos + 1) === 62) {
				if (text.charCodeAt(this.pos + 2) === 61)
					return this.fixed(3, Token.GreaterThanGreaterThanGreaterThanEquals);
				return this.fixed(2, Token.GreaterThanGreaterThanGreaterThan);
			}
			if (text.charCodeAt(this.pos + 1) === 61)
				return this.fixed(2, Token.GreaterThanGreaterThanEquals);
			return this.fixed(1, Token.GreaterThanGreaterThan);
		}
		if (text.charCodeAt(this.pos) === 61) return this.fixed(1, Token.GreaterThanEquals);
		return this.token;
	}

	/** Splits `<<` back into `<`, for a TypeScript type-argument list such as `f<<T>() => T>()`. */
	rescanLessThan(): Token {
		if (this.token !== Token.LessThanLessThan) return this.token;
		this.pos = this.tokenStart + 1;
		return (this.token = Token.LessThan);
	}

	/** Rescans the current `/` or `/=` as a RegExp literal, at a primary-expression position. */
	rescanSlash(): Token {
		if (this.token !== Token.Slash && this.token !== Token.SlashEquals) return this.token;
		const end = regExpBodyEnd(this.text, this.tokenStart + 1);
		this.pos = end < 0 ? ~end : end;
		if (end < 0) {
			this.flags |= TokenFlag.Unterminated;
			this.error("Unterminated regular expression literal", this.tokenStart, this.pos);
		} else {
			let seen = 0;
			for (;;) {
				const cp = this.codePointAt(this.pos);
				if (cp < 0) break;
				if (cp === 92) {
					this.error("Invalid regular expression flags", this.pos);
					this.pos++;
					continue;
				}
				if (!isIdPart(cp)) break;
				const bit = "dgimsuvy".indexOf(String.fromCodePoint(cp));
				if (bit < 0 || seen & (1 << bit))
					this.error("Invalid regular expression flags", this.pos);
				else seen |= 1 << bit;
				this.pos += cp > 0xffff ? 2 : 1;
			}
			if ((seen & (1 << 5)) !== 0 && (seen & (1 << 6)) !== 0)
				this.error(
					"The 'u' and 'v' regular expression flags cannot be combined",
					this.tokenStart,
					this.pos,
				);
		}
		return (this.token = Token.RegExpLiteral);
	}

	/** Rescans from the current `}` as a template continuation. */
	rescanTemplateContinuation(): Token {
		if (this.token !== Token.CloseBrace) return this.token;
		this.pos = this.tokenStart + 1;
		this.flags &= TokenFlag.PrecedingLineBreak;
		return this.scanTemplatePiece(false);
	}

	/** Reports the first invalid escape of the current template piece; call for untagged templates. */
	reportInvalidTemplateEscape(): void {
		if (!(this.flags & TokenFlag.InvalidTemplateEscape)) return;
		const [from, to] = this.templateContent();
		const { pos, flags } = this;
		this.pos = from;
		while (this.pos < to) {
			if (this.text.charCodeAt(this.pos) !== 92) {
				this.pos++;
				continue;
			}
			const start = this.pos;
			if (this.scanEscapeSilently(true) === undefined) {
				this.error("Invalid escape sequence in template", start, this.pos);
				break;
			}
		}
		this.pos = pos;
		this.flags = flags;
	}
}

/** Whether `token` is the current token. */
export function isAt(scanner: Scanner, token: Token): boolean {
	return scanner.token === token;
}

/** Whether the current token is the first one on its line. */
export function isAfterLineBreak(scanner: Scanner): boolean {
	return (scanner.flags & TokenFlag.PrecedingLineBreak) !== 0;
}
