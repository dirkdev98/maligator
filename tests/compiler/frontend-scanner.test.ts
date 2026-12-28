import { expect, test } from "vitest";
import { Checkpoints } from "../../src/compiler/frontend/columns.ts";
import { NameTable } from "../../src/compiler/frontend/names.ts";
import { noParseWork } from "../../src/compiler/frontend/parse-work.ts";
import { parseProgram } from "../../src/compiler/frontend/parser.ts";
import { Rejection } from "../../src/compiler/frontend/rejection.ts";
import { Before, Scanner, SkimMode } from "../../src/compiler/frontend/scanner.ts";
import { PatternProbe } from "../../src/compiler/frontend/statements-scan.ts";
import { Token, TokenFlag } from "../../src/compiler/frontend/tokens.ts";

interface ScanError {
	message: string;
	start: number;
}

function scanner(
	text: string,
	module = true,
	names = new NameTable(0),
): { scanner: Scanner; errors: Array<ScanError> } {
	const errors: Array<ScanError> = [];
	const result = new Scanner(text, {
		module,
		names,
		onError: (message, start) => errors.push({ message, start }),
	});
	return { scanner: result, errors };
}

/** Every token of `text` as `[kind, start, end]`, ending before end of file. */
function tokens(text: string, module = true): Array<[Token, number, number]> {
	const { scanner: s } = scanner(text, module);
	const out: Array<[Token, number, number]> = [];
	while (s.scan() !== Token.EndOfFile) out.push([s.token, s.tokenStart, s.tokenEnd]);
	return out;
}

function kinds(text: string, module = true): Array<Token> {
	return tokens(text, module).map(([kind]) => kind);
}

function errorsOf(text: string): Array<ScanError> {
	const { scanner: s, errors } = scanner(text);
	while (s.scan() !== Token.EndOfFile);
	return errors;
}

function first(text: string): Scanner {
	const { scanner: s } = scanner(text);
	s.scan();
	return s;
}

test("statements scan into tokens with UTF-16 positions", () => {
	expect(tokens("let 𝑥 = a?.b;")).toEqual([
		[Token.Let, 0, 3],
		[Token.Identifier, 4, 6],
		[Token.Equals, 7, 8],
		[Token.Identifier, 9, 10],
		[Token.QuestionDot, 10, 12],
		[Token.Identifier, 12, 13],
		[Token.Semicolon, 13, 14],
	]);
});

test("a question mark before a digit stays a conditional", () => {
	expect(kinds("a?.5:b")).toEqual([
		Token.Identifier,
		Token.Question,
		Token.NumericLiteral,
		Token.Colon,
		Token.Identifier,
	]);
});

test("compound punctuators scan greedily except greater-than", () => {
	expect(kinds("**= ??= &&= ||= <<= ... => !== >>")).toEqual([
		Token.AsteriskAsteriskEquals,
		Token.QuestionQuestionEquals,
		Token.AmpersandAmpersandEquals,
		Token.BarBarEquals,
		Token.LessThanLessThanEquals,
		Token.DotDotDot,
		Token.EqualsGreaterThan,
		Token.ExclamationEqualsEquals,
		Token.GreaterThan,
		Token.GreaterThan,
	]);
});

test("greater-than rescans into the longest shift or comparison", () => {
	for (const [text, kind] of [
		[">>>=", Token.GreaterThanGreaterThanGreaterThanEquals],
		[">>>", Token.GreaterThanGreaterThanGreaterThan],
		[">>=", Token.GreaterThanGreaterThanEquals],
		[">>", Token.GreaterThanGreaterThan],
		[">=", Token.GreaterThanEquals],
		["> =", Token.GreaterThan],
	] as const) {
		const s = first(text);
		expect([s.rescanGreaterThan(), s.tokenEnd]).toEqual([
			kind,
			text === "> =" ? 1 : text.length,
		]);
	}
});

test("double less-than rescans to a single less-than", () => {
	const s = first("<<T>");
	expect([s.rescanLessThan(), s.tokenEnd, s.scan()]).toEqual([
		Token.LessThan,
		1,
		Token.LessThan,
	]);
});

test("slash rescans to a RegExp literal with an unnested class and flags", () => {
	const s = first("/[/]\\//gu.x");
	expect([s.rescanSlash(), s.tokenEnd]).toEqual([Token.RegExpLiteral, 9]);
	expect(s.regExpParts()).toEqual({ body: "[/]\\/", flags: "gu" });
	expect(s.scan()).toBe(Token.Dot);
});

test("slash-equals rescans to a RegExp literal", () => {
	const s = first("/=a/");
	expect([s.token, s.rescanSlash(), s.tokenEnd]).toEqual([
		Token.SlashEquals,
		Token.RegExpLiteral,
		4,
	]);
});

test("a RegExp literal cut by a line break is unterminated", () => {
	const { scanner: s, errors } = scanner("/ab\n/");
	s.scan();
	s.rescanSlash();
	expect(s.flags & TokenFlag.Unterminated).toBeTruthy();
	expect(errors.map((e) => e.start)).toEqual([0]);
});

test("repeated or unknown RegExp flags are reported", () => {
	const { scanner: s, errors } = scanner("/a/gg");
	s.scan();
	s.rescanSlash();
	expect(errors.map((e) => e.start)).toEqual([4]);
});

test("closing brace rescans to a template middle and tail", () => {
	const { scanner: s } = scanner("`a${x}b${y}c`");
	expect(s.scan()).toBe(Token.TemplateHead);
	expect(s.templateCooked()).toBe("a");
	s.scan();
	s.scan();
	expect([s.rescanTemplateContinuation(), s.templateCooked()]).toEqual([
		Token.TemplateMiddle,
		"b",
	]);
	s.scan();
	s.scan();
	expect([s.rescanTemplateContinuation(), s.templateCooked(), s.tokenEnd]).toEqual([
		Token.TemplateTail,
		"c",
		13,
	]);
});

test("templates cook escapes and normalize line endings in raw text", () => {
	const s = first("`\\x41\r\n\\u{1F600}`");
	expect(s.templateCooked()).toBe("A\n😀");
	expect(s.templateRaw()).toBe("\\x41\n\\u{1F600}");
});

test("an invalid template escape is a flag until the parser reports it", () => {
	const { scanner: s, errors } = scanner("`\\unicode`");
	s.scan();
	expect(s.flags & TokenFlag.InvalidTemplateEscape).toBeTruthy();
	expect(s.templateCooked()).toBeUndefined();
	expect(errors).toEqual([]);
	s.reportInvalidTemplateEscape();
	expect(errors.map((e) => e.start)).toEqual([1]);
});

test("strings cook every escape form", () => {
	expect(first(String.raw`'\n\t\x41\u0042\u{43}\0\'\q'`).stringValue()).toBe(
		"\n\tABC\0'q",
	);
});

test("an escaped high surrogate takes nothing after it along", () => {
	expect(first("'\\\uD800\\n'").stringValue()).toBe("\uD800\n");
	expect(first("'\\\u{1F600}\\n'").stringValue()).toBe("\u{1F600}\n");
	expect(tokens("'\\\uD800'x")).toEqual([
		[Token.StringLiteral, 0, 4],
		[Token.Identifier, 4, 5],
	]);
	expect(kinds("`\\\uD800${x")).toEqual([Token.TemplateHead, Token.Identifier]);
});

test("neither a token nor an error ends past a text that stops anywhere", () => {
	const text = String.raw`"\1\12\377\x41\u0041\u{41}\
\0\8a" 0x1F 0b1n 1_0.5e+3 017 089.5 a\u0062 #\u{62} ${"`"}\x41\u{42}${"`"} /[/]\//gu`;
	for (let length = 0; length <= text.length; length++) {
		const ends: Array<number> = [];
		const s = new Scanner(text.slice(0, length), {
			module: true,
			names: new NameTable(0),
			onError: (_message, _start, end) => ends.push(end),
		});
		do {
			s.scan();
			ends.push(s.tokenEnd);
		} while (s.token !== Token.EndOfFile);
		expect([length, Math.max(...ends)]).toEqual([length, length]);
	}
});

test("a line continuation in a string adds nothing and starts a line", () => {
	const s = first("'a\\\r\nb'");
	expect(s.stringValue()).toBe("ab");
	expect([...s.lineStarts.copy()]).toEqual([0, 5]);
});

test("legacy octal string escapes are flagged and decoded", () => {
	const s = first(String.raw`'\101\8'`);
	expect(s.flags & TokenFlag.LegacyOctal).toBeTruthy();
	expect(s.stringValue()).toBe("A8");
});

test("a string cut by a line break is unterminated", () => {
	const { scanner: s, errors } = scanner("'ab\nc'");
	s.scan();
	expect([s.tokenEnd, s.flags & TokenFlag.Unterminated ? 1 : 0, errors.length]).toEqual([
		3, 1, 1,
	]);
});

test("numeric literals decode in every radix", () => {
	for (const [text, value] of [
		["0x1F", 31],
		["0o17", 15],
		["0b101", 5],
		["1_000.5e-1", 100.05],
		[".5", 0.5],
		["017", 15],
		["089", 89],
	] as const)
		expect([text, first(text).numberValue()]).toEqual([text, value]);
});

test("legacy octal and non-octal decimal literals are flagged", () => {
	expect(first("017").flags & TokenFlag.LegacyOctal).toBeTruthy();
	expect(first("08.5").flags & TokenFlag.LegacyOctal).toBeTruthy();
});

test("BigInt literals scan as one token", () => {
	const s = first("0x1_Fn");
	expect([s.token, s.tokenEnd, s.bigIntValue()]).toEqual([Token.BigIntLiteral, 6, 31n]);
});

test("numeric literal early errors are reported at their offset", () => {
	for (const [text, start] of [
		["1__0", 2],
		["1_", 1],
		["0_1", 1],
		["1.5n", 3],
		["017n", 3],
		["3in", 1],
		["0x", 2],
		["1e", 2],
	] as const)
		expect([text, errorsOf(text).map((e) => e.start)]).toEqual([text, [start]]);
});

test("escaped identifiers resolve to their name and keep the keyword kind with a flag", () => {
	const s = first("\\u{6C}et");
	expect([s.token, s.identifierName(), s.flags & TokenFlag.Escaped ? 1 : 0]).toEqual([
		Token.Let,
		"let",
		1,
	]);
	expect(first("let").flags & TokenFlag.Escaped).toBe(0);
});

test("an escape that is not an identifier character is reported", () => {
	expect(errorsOf("a\\u002D").map((e) => e.start)).toEqual([1]);
});

test("non-ASCII identifier parts continue a name and other symbols do not", () => {
	expect(tokens("ä\u200Cb·\u{1F600}")).toEqual([
		[Token.Identifier, 0, 4],
		[Token.Unknown, 4, 6],
	]);
});

test("identifiers of the Unicode version Test262 pins scan as names", () => {
	expect(tokens("\u0558 _\u05C8")).toEqual([
		[Token.Identifier, 0, 1],
		[Token.Identifier, 2, 4],
	]);
	expect(errorsOf("\\u0558 _\\u05C8")).toEqual([]);
});

test("a word has one name however it is spelled", () => {
	const names = new NameTable(0);
	const { scanner: s } = scanner("ab \\u0061b l\\u0065t let", true, names);
	const found: Array<number> = [];
	while (s.scan() !== Token.EndOfFile) found.push(s.name);
	const ab = names.intern("ab");
	const letName = names.intern("let");
	expect(found).toEqual([ab, ab, letName, letName]);
});

test("a known word keeps its number when the scanner reads it again", () => {
	const names = new NameTable(0);
	const harbour = names.intern("harbour");
	const { scanner: s } = scanner("quay harbour quay ma\u00eet ma\u00eet", true, names);
	const found: Array<number> = [];
	while (s.scan() !== Token.EndOfFile) found.push(s.name);
	expect(found).toEqual([harbour + 1, harbour, harbour + 1, harbour + 2, harbour + 2]);
	expect([names.intern("quay"), names.intern("ma\u00eet")]).toEqual([
		harbour + 1,
		harbour + 2,
	]);
});

test("names get consecutive numbers in the order they are first seen, however many there are", () => {
	const names = new NameTable(0);
	const first = names.size;
	const words = Array.from({ length: 5_000 }, (_, index) => `berth${index}`);
	const { scanner: s } = scanner(`${words.join(" ")} ${words.join(" ")}`, true, names);
	const found: Array<number> = [];
	while (s.scan() !== Token.EndOfFile) found.push(s.name - first);
	const numbers = words.map((_, index) => index);
	expect(found).toEqual([...numbers, ...numbers]);
	expect(words.map((_, index) => names.text(first + index))).toEqual(words);
});

test("the number of a private name is that of its text with the hash sign", () => {
	const names = new NameTable(0);
	const { scanner: s } = scanner("#keel #ke\\u0065l keel", true, names);
	const found: Array<number> = [];
	while (s.scan() !== Token.EndOfFile) found.push(s.name);
	const privateKeel = names.intern("#keel");
	expect(found).toEqual([privateKeel, privateKeel, names.intern("keel")]);
	expect(found[2]).not.toBe(privateKeel);
});

test("private names scan with their name", () => {
	const s = first("#x\\u0031");
	expect([s.token, s.tokenEnd, s.identifierName()]).toEqual([Token.PrivateName, 8, "x1"]);
});

test("contextual TypeScript keywords have their own kinds", () => {
	expect(kinds("satisfies as type readonly")).toEqual([
		Token.Satisfies,
		Token.As,
		Token.Type,
		Token.Readonly,
	]);
});

test("each line terminator starts a line and CR LF counts once", () => {
	const { scanner: s } = scanner("a\r\nb\rc\nd\u2028e\u2029f");
	while (s.scan() !== Token.EndOfFile);
	expect([...s.lineStarts.copy()]).toEqual([0, 3, 5, 7, 9, 11]);
});

test("a line separator inside a string starts a line", () => {
	expect([...first("'a\u2028b'").lineStarts.copy()]).toEqual([0, 3]);
});

test("a line break inside a block comment marks the next token", () => {
	const s = scanner("a /*\n*/ b").scanner;
	s.scan();
	s.scan();
	expect([s.token, s.hasPrecedingLineBreak()]).toEqual([Token.Identifier, true]);
});

test("a hashbang at the start is skipped", () => {
	expect(tokens("#!/usr/bin/env node\nx")).toEqual([[Token.Identifier, 20, 21]]);
});

test("HTML-like comments apply to scripts only", () => {
	expect(kinds("x <!-- y\n--> z\nw", false)).toEqual([
		Token.Identifier,
		Token.Identifier,
	]);
	expect(kinds("x <!-- y")).toEqual([
		Token.Identifier,
		Token.LessThan,
		Token.Exclamation,
		Token.MinusMinus,
		Token.Identifier,
	]);
});

test("an HTML close comment may follow whitespace and comments at the start of a script", () => {
	expect(kinds("  --> a\nx", false)).toEqual([Token.Identifier]);
	expect(kinds("/* a */ /* b */--> c\nx", false)).toEqual([Token.Identifier]);
	expect(kinds("x --> y", false)).toEqual([
		Token.Identifier,
		Token.MinusMinus,
		Token.GreaterThan,
		Token.Identifier,
	]);
});

test("going back to a checkpoint restores the token and the line table", () => {
	const { scanner: s } = scanner("a\nb\nc");
	const checkpoints = new Checkpoints();
	s.scan();
	s.mark(checkpoints);
	s.scan();
	s.scan();
	expect([...s.lineStarts.copy()]).toEqual([0, 2, 4]);
	s.rewind(checkpoints);
	expect([s.token, s.tokenStart, [...s.lineStarts.copy()]]).toEqual([
		Token.Identifier,
		0,
		[0],
	]);
	expect([s.scan(), s.tokenStart, s.hasPrecedingLineBreak()]).toEqual([
		Token.Identifier,
		2,
		true,
	]);
	expect([...s.lineStarts.copy()]).toEqual([0, 2]);
});

test("checkpoints nest to any depth, whether an inner one is used or dropped", () => {
	const text = Array.from({ length: 100 }, (_, index) => `x${index}`).join("\n");
	const { scanner: s } = scanner(text);
	const checkpoints = new Checkpoints();
	/** Marks at every token, goes back to every other mark, and returns where each one was. */
	const visit = (depth: number): Array<number> => {
		if (s.scan() === Token.EndOfFile) return [];
		const here = s.tokenStart;
		const before = checkpoints.length;
		s.mark(checkpoints);
		const inner = visit(depth + 1);
		if (depth % 2 === 0) {
			s.rewind(checkpoints);
			expect(s.tokenStart).toBe(here);
		} else checkpoints.length = before;
		return [here, ...inner];
	};
	expect(visit(0)).toHaveLength(100);
	expect(checkpoints.length).toBe(0);
	expect([...s.lineStarts.copy()]).toEqual([0]);
});

/** The brackets of `text` that a skim stops at. */
function skimmed(text: string, module = true): string {
	const { scanner: s, errors } = scanner(text, module);
	const opened: Array<number> = [];
	let found = "";
	let before: number = Before.statement | SkimMode.types;
	while (s.skim(before, false) !== Token.EndOfFile) {
		const bracket = text[s.tokenStart]!;
		found += bracket;
		if ("([{".includes(bracket)) {
			opened.push(s.skimAfter);
			before = s.skimInside;
		} else before = opened.pop()!;
	}
	expect(errors).toEqual([]);
	return found;
}

test.for([
	["strings", `( "[\\"[" '[' )`, "()"],
	["templates without substitutions", "( `[\\`[` )", "()"],
	["comments", "( /* [ */ // [\n )", "()"],
	["regular expressions", "( /[/[]\\/\\[/g )", "()"],
	["a regular expression after a word that a value follows", "( typeof /\\[/ )", "()"],
	["a regular expression after the head of a statement", "{ if (x) /\\[/ }", "{()}"],
	["a regular expression after a block", "{ else { } /\\[/ }", "{{}}"],
	["a regular expression after an operator", "( a ++ - /\\[/ )", "()"],
	["a regular expression that a loop goes over", "for (a of /\\[/)", "()"],
	["a name with an escape", "( \\u{61}b )", "()"],
] as const)("a skim passes the brackets in %s", ([, text, brackets]) => {
	expect(skimmed(text)).toBe(brackets);
});

test.for([
	["a word", "a / [ / b", "["],
	["a number that ends with a dot", "1. / [ / b", "["],
	["a call", "f(x) / [ / b", "()["],
	["an object", "x = { } / [ / b", "{}["],
	["a property that is spelled like an operator", "a.in / [ / b", "["],
	["a method that is spelled like a statement", "a.if(x) / [ / b", "()["],
	["a postfix operator", "a++ / [ / b", "["],
	["an asserted value", "a! / [ / b", "["],
	["a string", "'' / [ / b", "["],
	["a variable called `of`", "c = of / [ / b", "["],
	["a variable called `yield`", "c = yield / [", "["],
] as const)("a skim takes a slash after %s for a division", ([, text, brackets]) => {
	expect(skimmed(text)).toBe(brackets);
});

test("a skim passes HTML-like comments of scripts only", () => {
	const text = "<!-- [\n--> [\n(";
	expect([skimmed(text, false), skimmed(text)]).toEqual(["(", "[[("]);
});

test("a skim leaves the names and the lines to the scan that follows it", () => {
	const names = new NameTable(0);
	const { size } = names;
	const { scanner: s } = scanner("mast\n+ sail )", true, names);
	expect(s.skim(Before.operator, false)).toBe(Token.CloseParen);
	expect([names.size, [...s.lineStarts.copy()]]).toEqual([size, [0]]);
});

/** What the parser made the scanner do for `depth` arrays in each other. */
function nestedArrayWork(depth: number): { tokens: number; scannedUnits: number } {
	const work = noParseWork();
	const text = `berth = ${"[".repeat(depth)}quay${"]".repeat(depth)}`;
	parseProgram(text, { goal: "module", names: new NameTable(0), work });
	return { tokens: work.tokens, scannedUnits: work.scannedUnits };
}

test("a look ahead over a literal takes in the literals inside it and makes no tokens", () => {
	const [twenty, forty] = [nestedArrayWork(20), nestedArrayWork(40)];
	expect(forty.tokens - twenty.tokens).toBe(20 * 2);
	// Each bracket is read twice: by the look ahead and by the scan. What tells most literals
	// apart from a pattern reads the first few once more, however many there are.
	expect(forty.scannedUnits - twenty.scannedUnits).toBe(20 * 2 * 2);
});

test.for([
	["a division by a property that is spelled like an operator", "[tide.in / 2]"],
	["a quote in a regular expression after a head", `[() => { if (a) /"/.test(b) }]`],
] as const)("a look ahead leaves %s to the parser", ([, literal]) => {
	const names = new NameTable(0);
	const program = parseProgram(`berth = ${literal}`, { goal: "module", names });
	expect(program).not.toBeInstanceOf(Rejection);
});

test.for([
	["of", "for (of of of);", Token.Of],
	["in", "for (let in of);", Token.In],
	["of with an escape", "for (a o\\u0066 b);", Token.Of],
	["in inside a conditional", "for (a = b ? c in d : e; ;);", Token.Semicolon],
	["in inside brackets", "for (a = [b in c]; ;);", Token.Semicolon],
	["of after an optional access", "for (a?.b[`${c}`].d of e);", Token.Of],
] as const)("the look ahead over the head of a loop finds %s", ([, text, iteration]) => {
	const { scanner: s } = scanner(text, false);
	s.scan();
	s.scan();
	s.scan();
	const checkpoints = new Checkpoints();
	expect(new PatternProbe().iteration(s, checkpoints, false)).toBe(iteration);
	expect([s.tokenStart, checkpoints.length]).toEqual([5, 0]);
});

test.for([
	[
		"a function expression in an arrow default",
		"(x = function() {} / a) => x / b",
		"javascript",
	],
	["a class expression in an arrow default", "(x = class {} / a) => x / b", "javascript"],
	[
		"a sloppy yield identifier in an arrow default",
		"(x = yield / a) => x / b",
		"javascript",
	],
	[
		"a sloppy await identifier in an arrow default",
		"(x = await / a) => x / b",
		"javascript",
	],
	["a division in an array assignment pattern", "[c = yield / a] = b / c", "javascript"],
	[
		"a division in an object assignment pattern",
		"({v: c = function() {} / a} = b / c)",
		"javascript",
	],
	[
		"a division in an iteration pattern",
		"for ([c = function() {} / a] of b / c);",
		"javascript",
	],
	["type arguments before division", "const f = (x = fn<T> / a) => x / b", "typescript"],
	[
		"a type assertion before division",
		"const f = (x: number = a as Foo<number> / 2) => x / 2",
		"typescript",
	],
	[
		"a comment after a control keyword",
		'(x = () => {if /**/ (a) /"/}) => x',
		"javascript",
	],
	["a non-ASCII prefix on a call", "(x = πif(a) / b) => x / c", "javascript"],
	["a non-ASCII iteration target", "(x = () => {for(π of /]/) {}}) => x", "javascript"],
	["a comment after a property access", "for (obj./**/in of xs);", "javascript"],
	[
		"a regexp awaited in a concise async arrow",
		'(x = [async () => await /"/]) => x',
		"javascript",
	],
	[
		"a regexp awaited in an object method",
		'(x = { async f(){ await /"/ } }) => x',
		"javascript",
	],
	[
		"a regexp yielded in an object method",
		'(x = { *f(){ yield /"/ } }) => x',
		"javascript",
	],
	["a regexp after a labeled block", '(x = () => { quay: {} /"/ }) => x', "javascript"],
	[
		"a regexp after a switch case block",
		'(x = () => { switch(i){ case 1: {} /"/ }}) => x',
		"javascript",
	],
	[
		"a regexp expression after a labeled break",
		'(x = () => { quay: while(true){ break quay\n /"/ } }) => x',
		"javascript",
	],
	[
		"a class expression extending a property",
		"(x = class extends pier.base {} / a) => x / b",
		"javascript",
	],
	[
		"object type arguments before division",
		"const f = (x = fn<{ n: number }> / a) => x / b",
		"typescript",
	],
	[
		"a division after a `case` that has a conditional expression",
		"for ((function () { switch (a) { case b ? c : (d): { quay / 2 } } }).x in y);",
		"javascript",
	],
	[
		"a division in a function that returns a type",
		"(x = function (): Tide { quay / 2 }) => x",
		"typescript",
	],
	[
		"a division in a method that returns an object type",
		"[x = { berth(): { n: Tide[] } { return quay / 2 } }] = y",
		"typescript",
	],
	[
		"a regexp yielded in a method that returns a type",
		'(x = { *f(a): a is { n: Tide } { yield /"/ } }) => x',
		"typescript",
	],
] as const)("the parser accepts %s", ([, source, dialect]) => {
	expect(
		parseProgram(source, { goal: "script", names: new NameTable(0), dialect }),
	).not.toBeInstanceOf(Rejection);
});

test("one bracket lookahead reads nested divisions in linear work", () => {
	const depth = 128;
	const source = `[${"yield / [".repeat(depth)}1${"]".repeat(depth + 1)}`;
	let reads = 0;
	const text = Object.assign(Object(source) as object, {
		charCodeAt(at: number) {
			reads++;
			return source.charCodeAt(at);
		},
	}) as unknown as string;
	const { scanner: s } = scanner(text, false);
	s.scan();
	expect(new PatternProbe().assignment(s, new Checkpoints())).toBe(false);
	expect(reads).toBeLessThan(source.length * 12);
});
