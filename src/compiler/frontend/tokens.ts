// Portions derived from TypeScript tsc/internal/ast/kind_generated.go, tsc/internal/ast/tokenflags.go, tsc/internal/scanner/scanner.go (Apache-2.0); see THIRD_PARTY_NOTICES.md.
// Copyright (c) Microsoft Corporation. From microsoft/TypeScript at revision
// 89f33179f4362995cc4a9d523e49493f52127b31: the inventories of Kind, TokenFlags and
// textToKeyword.
// Changed by Maligator: translated from Go to TypeScript, renamed, renumbered and reduced to
// what the frontend scans.

/** Token kinds of the frontend scanner. Keywords form one contiguous range, see `isKeyword`. */
export const Token = Object.freeze({
	EndOfFile: 0,
	Identifier: 1,
	PrivateName: 2,
	NumericLiteral: 3,
	BigIntLiteral: 4,
	StringLiteral: 5,
	RegExpLiteral: 6,
	NoSubstitutionTemplate: 7,
	TemplateHead: 8,
	TemplateMiddle: 9,
	TemplateTail: 10,
	/** A character no token starts with; the error callback has the details. */
	Unknown: 11,

	OpenBrace: 20,
	CloseBrace: 21,
	OpenParen: 22,
	CloseParen: 23,
	OpenBracket: 24,
	CloseBracket: 25,
	Dot: 26,
	DotDotDot: 27,
	Semicolon: 28,
	Comma: 29,
	LessThan: 30,
	GreaterThan: 31,
	LessThanEquals: 32,
	GreaterThanEquals: 33,
	EqualsEquals: 34,
	ExclamationEquals: 35,
	EqualsEqualsEquals: 36,
	ExclamationEqualsEquals: 37,
	EqualsGreaterThan: 38,
	Plus: 39,
	Minus: 40,
	Asterisk: 41,
	AsteriskAsterisk: 42,
	Slash: 43,
	Percent: 44,
	PlusPlus: 45,
	MinusMinus: 46,
	LessThanLessThan: 47,
	GreaterThanGreaterThan: 48,
	GreaterThanGreaterThanGreaterThan: 49,
	Ampersand: 50,
	Bar: 51,
	Caret: 52,
	Exclamation: 53,
	Tilde: 54,
	AmpersandAmpersand: 55,
	BarBar: 56,
	Question: 57,
	QuestionQuestion: 58,
	QuestionDot: 59,
	Colon: 60,
	At: 61,
	Equals: 62,
	PlusEquals: 63,
	MinusEquals: 64,
	AsteriskEquals: 65,
	AsteriskAsteriskEquals: 66,
	SlashEquals: 67,
	PercentEquals: 68,
	LessThanLessThanEquals: 69,
	GreaterThanGreaterThanEquals: 70,
	GreaterThanGreaterThanGreaterThanEquals: 71,
	AmpersandEquals: 72,
	BarEquals: 73,
	CaretEquals: 74,
	AmpersandAmpersandEquals: 75,
	BarBarEquals: 76,
	QuestionQuestionEquals: 77,

	// Reserved words.
	Await: 100,
	Break: 101,
	Case: 102,
	Catch: 103,
	Class: 104,
	Const: 105,
	Continue: 106,
	Debugger: 107,
	Default: 108,
	Delete: 109,
	Do: 110,
	Else: 111,
	Enum: 112,
	Export: 113,
	Extends: 114,
	False: 115,
	Finally: 116,
	For: 117,
	Function: 118,
	If: 119,
	Import: 120,
	In: 121,
	Instanceof: 122,
	New: 123,
	Null: 124,
	Return: 125,
	Super: 126,
	Switch: 127,
	This: 128,
	Throw: 129,
	True: 130,
	Try: 131,
	Typeof: 132,
	Var: 133,
	Void: 134,
	While: 135,
	With: 136,
	Yield: 137,
	// Strict-mode reserved words.
	Implements: 138,
	Interface: 139,
	Let: 140,
	Package: 141,
	Private: 142,
	Protected: 143,
	Public: 144,
	Static: 145,
	// Contextual keywords of JavaScript and TypeScript.
	Abstract: 146,
	Accessor: 147,
	As: 148,
	Asserts: 149,
	Assert: 150,
	Async: 151,
	Declare: 152,
	From: 153,
	Get: 154,
	Infer: 155,
	Is: 156,
	Keyof: 157,
	Module: 158,
	Namespace: 159,
	Never: 160,
	Of: 161,
	Out: 162,
	Override: 163,
	Readonly: 164,
	Require: 165,
	Satisfies: 166,
	Set: 167,
	Type: 168,
	Unique: 169,
	Unknown_: 170,
	Using: 171,
	Global: 172,
	Any: 173,
	Boolean: 174,
	Number: 175,
	String: 176,
	Symbol: 177,
	Object: 178,
	Bigint: 179,
	Undefined: 180,
	Constructor: 181,
	Target: 182,
	Meta: 183,
	Defer: 184,
	Source: 185,
} as const);

/**
 * V8 makes a hash table of a literal with 128 or more properties, so that each `Token.x` would be
 * a lookup, until something reads one of them from an object that inherits it.
 */
void (Object.create(Token) as typeof Token).EndOfFile;

export type Token = (typeof Token)[keyof typeof Token];

const firstKeyword = Token.Await;
const lastKeyword = Token.Source;
const firstContextual = Token.Abstract;

/** Keyword spelling to token kind. A keyword token keeps its kind when written with escapes; the
 * scanner then sets `TokenFlag.Escaped`, which the parser must check where the spelling matters. */
export const keywords: ReadonlyMap<string, Token> = new Map<string, Token>(
	Object.entries(Token)
		.filter(([, kind]) => kind >= firstKeyword && kind <= lastKeyword)
		.map(([name, kind]) => [name.replace(/_$/, "").toLowerCase(), kind]),
);

const keywordCount = keywords.size;

/** The number that `NameTable` gives to the word of a keyword token. */
export function keywordName(kind: Token): number {
	return kind - firstKeyword;
}

/** The kind of the word that `NameTable` gives the number `name`. */
export function wordToken(name: number): Token {
	return name < keywordCount ? ((firstKeyword + name) as Token) : Token.Identifier;
}

function isKeyword(kind: Token): boolean {
	return kind >= firstKeyword && kind <= lastKeyword;
}

/** True for keywords that may also be used as identifiers in some context. */
export function isContextualKeyword(kind: Token): boolean {
	return kind >= firstContextual && kind <= lastKeyword;
}

/** True for words that are never identifiers. `await` depends on the goal and the function. */
export function isReservedWord(kind: Token): boolean {
	return kind >= Token.Break && kind <= Token.With;
}

/** True for words that only strict code reserves. */
export function isStrictReservedWord(kind: Token): boolean {
	return kind >= Token.Yield && kind <= Token.Static;
}

/** True for any identifier-like token, including every keyword. */
export function isIdentifierOrKeyword(kind: Token): boolean {
	return kind === Token.Identifier || isKeyword(kind);
}

/** Flags of the current token. */
export const TokenFlag = {
	PrecedingLineBreak: 1 << 0,
	/** The identifier, keyword, string or template contains an escape sequence. */
	Escaped: 1 << 1,
	/** Legacy octal integer (`017`), non-octal decimal (`08`), or legacy octal/`\8` string escape. */
	LegacyOctal: 1 << 2,
	Unterminated: 1 << 3,
	/** A template piece holds an escape that is only valid in a tagged template. */
	InvalidTemplateEscape: 1 << 4,
	/** A decimal literal with a fraction or exponent. */
	Scientific: 1 << 5,
	/** A template piece has a CR, which its value doesn't. */
	CarriageReturn: 1 << 6,
} as const;
