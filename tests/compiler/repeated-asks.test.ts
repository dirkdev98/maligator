import { expect, test } from "vitest";
import { GuessedNumber, Op } from "../../src/compiler/ir.ts";
import type { FamilyIr } from "../../src/compiler/ir.ts";
import { planUse } from "./program.ts";

/** What `use` guesses about a value, in order: that it is a string or an int32. */
function guessed(body: string): ReadonlyArray<string> {
	const { ir } = planUse({
		"main.js": `export function use(text, at, call) { ${body} }`,
	});
	return [...ir.op].flatMap((op, index) =>
		op === Op.GuessString
			? [`${ownerOf(ir, index)} is a string`]
			: op === Op.GuessNumber && ir.b[index] === GuessedNumber.index
				? [`${ownerOf(ir, index)} is an int32`]
				: [],
	);
}

const ownerOf = (ir: FamilyIr, guess: number) =>
	["text", "at", "call"][ir.a[ir.a[guess]!]!]!;

test("a reader of a text asks once whether it has a string and an int32", () => {
	expect(
		guessed(`
			if (at >= text.length) return -1
			const unit = text.charCodeAt(at)
			return unit === 13 && text.charCodeAt(at + 1) === 10 ? at + 2 : at + 1`),
	).toEqual(["text is a string", "at is an int32"]);
});

test("a function that cuts a text several times asks once whether it has a string", () => {
	expect(
		guessed(
			"return [text.substr(at), text.substr(0, at), text.substr(1), text.substr(2)]",
		),
	).toEqual(["text is a string"]);
});

test.each([
	["one comparison", 'part === ","', Op.UnitEq],
	["several", 'part === "," || part === ";" || part === ":"', Op.OnlyUnit],
])("a character that %s tests by its unit can be guessed a string", (_, test, op) => {
	const { ir } = planUse({
		"main.js": `export function use(parts) {
			let sum = 0
			for (let i = 0; i < parts.length; i++) {
				const part = parts[i]
				if (part.length === 0 || ${test}) continue
				sum += part.charCodeAt(0) + part.charCodeAt(1)
			}
			return sum
		}`,
	});
	expect([...ir.op]).toEqual(expect.arrayContaining([Op.GuessString, op]));
});

test.each<readonly [string, body: string]>([
	["asks no more than twice", "return at < text.length ? at + 1 : 0"],
	[
		"found what the value is",
		'if (typeof text === "string") return text.charCodeAt(0) + text.length + text.trim().length',
	],
	[
		"does nothing that only a string or an int32 is for",
		"return at < call && at > text ? text[at] : call[at]",
	],
	[
		"is a method beside one by the name of a string method",
		"return [this.match(text), this.match(at), this.match(call), this.match(1)]",
	],
	[
		"is a method beside one that only old programs call on a string",
		"return [this.substr(text), this.substr(at), this.substr(call), this.substr(1)]",
	],
	[
		"does much else between the asks",
		`const long = at >= text.length; ${"call(call.a, call.b); ".repeat(20)} return long || at + 1`,
	],
])("a function that %s guesses nothing", (_, body) => {
	expect(guessed(body)).toEqual([]);
});
