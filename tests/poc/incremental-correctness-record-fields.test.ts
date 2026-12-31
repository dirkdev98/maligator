import { afterAll, describe, test } from "vitest";
import {
	expectConsumedFamilies,
	kept,
	mark,
	setupIncrementalTests,
} from "./incremental-testing.ts";
import type { FamilyProgram } from "./incremental-testing.ts";
import { buildsNative, removeProjects } from "./support.ts";

afterAll(removeProjects);

describe.skipIf(!buildsNative)("incremental correctness across CLI restarts", () => {
	setupIncrementalTests();

	const token = (body: string) => `${kept}export const kept = []
export function token(s) { ${mark} ${body} }
`;
	const passingOn = (own: string) => `import { token } from "./token.js"
${kept}export function pass(s) { ${mark} ${own}; return token(s) }
`;
	const cyclingPass = `import { token } from "./token.js"
${kept}export function pass(s) { ${mark} return s > 5 ? { start: 0, end: 1 } : token(s + 1) }
`;
	const cycling = (own: string, last = "pass(s + 1)") => `import { pass } from "./pass.js"
${kept}export function token(s) { ${mark} ${own}; return ${last} }
`;
	const endReaders = `import { pass } from "./pass.js"
${kept}export function end(s) { ${mark} return pass(s).end + 1 }
export function missing(s) { ${mark} return pass(s).end === undefined }
export function other(s) { return s + 1 }
`;
	const member = (next: string) => `${kept}class Token { end = 1; ${next} }
export function token() { ${mark} return new Token() }
`;
	const size = (
		value: string,
	) => `${kept}export function size(n) { ${mark} return ${value} }
`;
	const observed = (update: string) => `import { size } from "./size.js"
export function use(n) { const p = { start: 1, end: 0 }; ${update}; return p.end + 1 }
export function other(n) { return n + 1 }
`;
	const place = (line: string, made = "new Place(at)") => `${kept}class Place {
	line = 0
	column = 0
	constructor(at) { this.line = ${line}; this.column = at | 0 }
}
class Mark {
	line = 1
	column = "none"
}
export function place(at) { ${mark} return ${made} }
`;
	const placing = (
		literal: string,
		read = "place(i).line",
		noise = 1,
	) => `${kept}function place(i) {
	${mark}
	return ${literal}
}
export function use(i) { return ${read} }
export function other(i) { const at = place(i); return at.line + 1 }
export function noise() { return ${noise} }
`;
	const measuring = (
		result: string,
		left = "{ start: i, end: 9, size: 4 }",
		noise = 1,
	) => `${kept}let last = { start: 0 }
function measure(p) { ${mark} return ${result} }
export function use(i) { return measure(${left}) + 1 }
export function other(i) { return measure({ size: i, end: 5, start: 2 }) }
export function given(p) { return measure(p) }
export function noise() { return [last.start, ${noise}] }
`;
	const spanning = (
		body: string,
		noise = 1,
	) => `${kept}const shared = { end: 9, start: "1" }
function span(i, by) { ${mark} ${body} }
function width(p, by) { ${mark} return (p.end - p.start) * by }
export function use(i) { return width(span(i, 2), 3) + 1 }
export function other(i) { const p = span(i, 4); return width(p, 5) - p.end }
export function noise() { return [shared.end, ${noise}] }
`;

	const programs: Record<string, FamilyProgram> = {
		"a record of which callers read fields": {
			files: {
				"main.js": `import { use, other } from "./place.js"
console.log(use(7), other(7))
`,
				"place.js": placing("{ line: i | 0, column: i * 2 }"),
			},
			edits: [
				{
					change: "a function that no code calls",
					files: { "place.js": placing("{ line: i | 0, column: i * 2 }", undefined, 2) },
					emitted: [],
				},
				{
					change: "the value of a field",
					files: { "place.js": placing("{ line: i | 1, column: i * 2 }", undefined, 2) },
					emitted: ["place.js#place", "place.js#place:fields"],
				},
				{
					change: "the kind of a field",
					files: {
						"place.js": placing("{ line: `l${i}`, column: i * 2 }", undefined, 2),
					},
					emitted: [
						"place.js#other",
						"place.js#place",
						"place.js#place:fields",
						"place.js#use",
					],
				},
				{
					change: "a caller that asks for another field",
					files: {
						"place.js": placing("{ line: `l${i}`, column: i * 2 }", "place(i).column", 2),
					},
					emitted: ["place.js#other", "place.js#place:fields", "place.js#use"],
				},
				{
					change: "a caller that keeps the object",
					files: {
						"place.js": placing("{ line: `l${i}`, column: i * 2 }", "place(i)", 2),
					},
					emitted: ["place.js#other", "place.js#place:fields", "place.js#use"],
				},
				{
					change: "a getter in the object",
					files: {
						"place.js": placing(
							"{ line: `l${i}`, get column() { return i } }",
							"place(i)",
							2,
						),
					},
					emitted: ["place.js#other", "place.js#place", "place.js#place/<get column>"],
				},
			],
		},
		"a record of which a function reads fields": {
			files: {
				"main.js": `import { given, noise, other, use } from "./measure.js"
console.log(use(7), other(7), given({ start: 1, end: "2", size: 3 }), noise())
`,
				"measure.js": measuring("p.end - p.start"),
			},
			edits: [
				{
					change: "another function",
					files: { "measure.js": measuring("p.end - p.start", undefined, 2) },
					emitted: ["measure.js#noise"],
				},
				{
					change: "what it computes from the same fields",
					files: { "measure.js": measuring("p.end * p.start", undefined, 2) },
					emitted: ["measure.js#measure", "measure.js#measure:fields"],
				},
				{
					change: "another field in the place of one",
					files: { "measure.js": measuring("p.size * p.start", undefined, 2) },
					emitted: [
						"measure.js#measure",
						"measure.js#measure:fields",
						"measure.js#other",
						"measure.js#use",
					],
				},
				{
					change: "a caller whose object lacks a field",
					files: { "measure.js": measuring("p.size * p.start", "{ start: i }", 2) },
					// The object of `other` has its fields where both agree on.
					emitted: [
						"measure.js#measure",
						"measure.js#measure:fields",
						"measure.js#other",
						"measure.js#use",
					],
				},
				{
					change: "an object that it saves",
					files: {
						"measure.js": measuring("(last = p).size * p.start", "{ start: i }", 2),
					},
					// Both callers used the entry that takes fields, which is gone.
					emitted: [
						"measure.js#measure",
						"measure.js#noise",
						"measure.js#other",
						"measure.js#use",
					],
				},
				{
					change: "an object that it writes to",
					files: {
						"measure.js": measuring("(p.other = 3, p.size * p.start)", "{ start: i }", 2),
					},
					emitted: ["measure.js#measure", "measure.js#noise"],
				},
				{
					change: "only reads again",
					files: { "measure.js": measuring("p.size * p.start", undefined, 2) },
					emitted: [],
				},
			],
		},
		"a record that one function makes and another reads": {
			files: {
				"main.js": `import { noise, other, use } from "./span.js"
console.log(use(7), other(7), noise())
`,
				"span.js": spanning("return { start: i | 0, end: by * 3 }"),
			},
			edits: [
				{
					change: "another function",
					files: { "span.js": spanning("return { start: i | 0, end: by * 3 }", 2) },
					emitted: ["span.js#noise"],
				},
				{
					change: "the value of a field",
					files: { "span.js": spanning("return { start: i | 8, end: by * 3 }", 2) },
					emitted: ["span.js#span", "span.js#span:fields"],
				},
				{
					change: "the kind of a field",
					files: { "span.js": spanning("return { start: `${i}`, end: by * 3 }", 2) },
					emitted: [
						"span.js#other",
						"span.js#span",
						"span.js#span:fields",
						"span.js#use",
						"span.js#width:fields",
					],
				},
				{
					change: "an object that others have",
					files: {
						"span.js": spanning("return i ? shared : { start: i | 0, end: by * 3 }", 2),
					},
					emitted: [
						// It read a constant of the object, which others can change now.
						"span.js#noise",
						"span.js#other",
						"span.js#span",
						"span.js#span:numbers",
						"span.js#use",
					],
				},
				{
					change: "a getter",
					files: {
						"span.js": spanning(
							"return { start: i | 0, get end() { return by * 3 } }",
							2,
						),
					},
					emitted: [
						"span.js#noise",
						"span.js#other",
						"span.js#span",
						"span.js#span/<get end>",
						"span.js#use",
						// An object with a getter has no fixed place for that name, so it looks for `shared`.
						"span.js#width",
					],
				},
				{
					change: "its own object again",
					files: { "span.js": spanning("return { start: i | 0, end: by * 3 }", 2) },
					emitted: [],
				},
			],
		},
		"a field of a returned object": {
			files: {
				"main.js": `import { end, start, other } from "./readers.js"
import { kept } from "./token.js"
console.log(end(7), start(7), other(7), end(-1), start(-1), kept)
`,
				"token.js": token("return { start: s | 0, end: s + 1 | 0 }"),
				"readers.js": `import { token } from "./token.js"
export function end(s) { return token(s).end + 1 }
export function start(s) { return token(s).start + 1 }
export function other(s) { return s + 1 }
`,
			},
			edits: [
				{
					change: "a value of the same kind",
					files: { "token.js": token("return { start: s | 0, end: s + 2 | 0 }") },
					emitted: ["token.js#token"],
				},
				{
					change: "a string writer of one field",
					files: { "token.js": token("return { start: s | 0, end: `${s}` }") },
					emitted: ["readers.js#end", "token.js#token"],
				},
				{
					change: "a second constructor that disagrees on the other field",
					files: {
						"token.js": token(
							"return s < 0 ? { start: `${s}`, end: `${s}` } : { start: s | 0, end: `${s}` }",
						),
					},
					emitted: ["readers.js#start", "token.js#token"],
				},
				{
					change: "Numbers from both constructors",
					files: {
						"token.js": token(
							"return s < 0 ? { start: 0, end: 1 } : { start: s | 0, end: s | 0 }",
						),
					},
					emitted: ["token.js#token"],
				},
				{
					change: "an escape before the return",
					files: {
						"token.js": token(
							"const made = { start: s | 0, end: s | 0 }; kept.push(made); return made",
						),
					},
					emitted: ["readers.js#end", "readers.js#start", "token.js#token"],
				},
			],
		},
		"a field that its reader found missing": {
			files: {
				"main.js": `import { end, other } from "./readers.js"
console.log(end(7), other(7))
`,
				"token.js": token("return { start: s | 0 }"),
				"readers.js": `import { token } from "./token.js"
export function end(s) { return token(s).end + 1 }
export function other(s) { return s + 1 }
`,
			},
			edits: [
				{
					change: "the field, a Number",
					files: { "token.js": token("return { start: s | 0, end: s + 1 | 0 }") },
					emitted: ["readers.js#end", "token.js#token"],
				},
				{
					change: "a string in the field",
					files: { "token.js": token("return { start: s | 0, end: `${s}` }") },
					emitted: ["readers.js#end", "token.js#token"],
				},
			],
		},
		"a field behind a function that passes a result on": {
			// Every reader here asks for `end` alone. An edit reopens whole modules, so one that
			// reads `start` as well would hide an edit that is noticed only through `start`.
			files: {
				"main.js": `import { end, missing, other } from "./readers.js"
for (const s of [7, -1]) console.log(end(s), missing(s), other(s))
`,
				"token.js": token("return { start: s | 0, end: s + 1 | 0 }"),
				"pass.js": passingOn(""),
				"readers.js": endReaders,
			},
			edits: [
				{
					change: "an object of its own without the field",
					files: { "pass.js": passingOn("if (s < 0) return { start: 0 }") },
					emitted: ["pass.js#pass", "readers.js#end", "readers.js#missing"],
				},
				{
					change: "one with the field, of the same kind",
					files: { "pass.js": passingOn("if (s < 0) return { start: 0, end: 1 }") },
					emitted: ["pass.js#pass"],
				},
				{
					change: "only the call again",
					files: { "pass.js": passingOn("") },
					emitted: [],
				},
			],
		},
		"a field behind two functions that pass on each other's results": {
			files: {
				"main.js": `import { end, missing, other } from "./readers.js"
for (const s of [7, 0, -9]) console.log(end(s), missing(s), other(s))
`,
				"token.js": cycling("if (s < -5) return { start: 0 }"),
				"pass.js": cyclingPass,
				"readers.js": endReaders,
			},
			edits: [
				{
					change: "without the only return that lacks the field",
					files: { "token.js": cycling("") },
					emitted: ["readers.js#end", "readers.js#missing", "token.js#token"],
				},
				{
					change: "that return again",
					files: { "token.js": cycling("if (s < -5) return { start: 0 }") },
					emitted: [],
				},
				{
					change: "a string in its place",
					files: { "token.js": cycling('if (s < -5) return "none"') },
					emitted: ["token.js#token"],
				},
				{
					change: "one function that no longer calls the other",
					files: { "token.js": cycling("", "{ start: s | 0, end: s | 0 }") },
					emitted: ["token.js#token"],
				},
			],
		},
		"a field read after another member": {
			files: {
				"main.js": `import { end, first, last, other } from "./readers.js"
console.log(end(), first(), last(), other(7))
`,
				"token.js": member("next = 0"),
				"readers.js": `import { token } from "./token.js"
export function end() { const made = token(); made.next; return made.end + 1 }
export function first() {
	const plain = token(), one = plain.end + 1, read = token()
	read.next
	return [one, read.end + 1].join("|")
}
export function last() {
	const read = token()
	read.next
	const one = read.end + 1, plain = token()
	return [plain.end + 1, one].join("|")
}
export function other(s) { return s + 1 }
`,
			},
			edits: [
				{
					change: "another value of the member",
					files: { "token.js": member('next = "a"') },
					emitted: ["token.js#<module>/<class Token>", "token.js#token"],
				},
				{
					change: "a getter in place of the member",
					files: { "token.js": member("get next() { return 0 }") },
					emitted: [
						"readers.js#end",
						"readers.js#first",
						"readers.js#last",
						"token.js#<module>",
						"token.js#<module>/<class Token>",
						"token.js#<module>/<get next>",
						"token.js#token",
					],
				},
				{
					change: "a getter that changes the field",
					files: { "token.js": member('get next() { this.end = "next"; return 0 }') },
					emitted: ["token.js#<module>/<get next>"],
				},
				{
					change: "a getter that leaves the field alone again",
					files: { "token.js": member("get next() { return 0 }") },
					emitted: [],
				},
				{
					change: "the member as a value again",
					files: { "token.js": member("next = 0") },
					emitted: [],
				},
			],
		},
		"a record that only its own function observes": {
			files: {
				"main.js": `import { use, other } from "./use.js"
console.log(use(7), use(-1), other(7))
`,
				"size.js": size("n | 0"),
				"use.js": observed("p.end = size(n)"),
			},
			edits: [
				{
					change: "a string that reaches the field",
					files: { "size.js": size("`${n}`") },
					emitted: ["size.js#size", "use.js#use"],
				},
				{
					change: "an update on one path",
					files: { "use.js": observed("if (n > 0) p.end = size(n)") },
					emitted: ["use.js#use"],
				},
				{
					change: "a second name that is still used after a write",
					files: {
						"use.js": observed("let q = { end: 1 }; if (n > 0) q = p; q.end = size(n)"),
					},
					emitted: ["use.js#use"],
				},
				{
					change: "a callback that receives it",
					files: { "use.js": observed("[p].forEach((it) => { it.end = size(n) })") },
					emitted: ["use.js#use", "use.js#use/<arrow 1>"],
				},
				{
					change: "a private record with a Number again",
					files: {
						"size.js": size("n | 0"),
						"use.js": observed("p.end = size(n)"),
					},
					emitted: [],
				},
			],
		},
		"a field that a constructor writes": {
			files: {
				"main.js": `import { line, column, other } from "./readers.js"
console.log(line(7), column(7), other(7), line(-1), column(-1))
`,
				"place.js": place("at | 0"),
				"readers.js": `import { place } from "./place.js"
${kept}export function line(at) { ${mark} return place(at).line + 1 }
export function column(at) { ${mark} return place(at).column + 1 }
export function other(at) { return at + 1 }
`,
			},
			edits: [
				{
					change: "a value of the same kind",
					files: { "place.js": place("at - 1 | 0") },
					emitted: ["place.js#<module>/<class Place>", "place.js#place"],
				},
				{
					change: "a string writer",
					files: { "place.js": place("`${at}`") },
					emitted: [
						"place.js#<module>/<class Place>",
						"place.js#place",
						"readers.js#line",
					],
				},
				{
					change: "a second class that disagrees on the other field",
					files: { "place.js": place("`${at}`", "at < 0 ? new Mark() : new Place(at)") },
					emitted: ["place.js#<module>", "place.js#place", "readers.js#column"],
				},
			],
		},
	};

	test.each(Object.entries(programs))(
		"an edit behind %s compiles exactly the families that consumed it",
		expectConsumedFamilies,
	);
});
