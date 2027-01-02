import { expect, test } from "vitest";
import {
	POSITION_LIMIT,
	PositionInitializer,
	PositionName,
} from "../../src/compiler/abi.ts";
import { analyzeModule } from "../../src/compiler/analyzed-module.ts";
import { encodePositions, verifyPositions } from "../../src/compiler/positions.ts";
import { isAdrp, isBl } from "../../src/driver/image/arm64.ts";
import { sha256 } from "./program.ts";

type Row = readonly [line: number, column: number];

/** The words of an encoded table, after checking that the verifier takes it. */
function wordsOf(
	rows: ReadonlyArray<Row>,
	names: ReadonlyArray<string> = [],
): Array<number> {
	const bytes = encodePositions({
		rows: Int32Array.from(rows.flat()),
		names: names.map((text, row) => ({ row, kind: PositionName.called, text })),
	});
	verifyPositions(bytes, rows.length, (message) => {
		throw new Error(message);
	});
	const view = new DataView(bytes.buffer);
	return Array.from({ length: bytes.length / 4 }, (_, word) =>
		view.getUint32(word * 4, true),
	);
}

const codeIn = (words: ReadonlyArray<number>) =>
	words.filter((word) => isBl(word) || isAdrp(word));

test("a table with names outside ASCII holds no word that looks like a call or an address computation", () => {
	// The UTF-8 of U+0414 and U+0410 ends in the top bytes of a BL and of an ADRP.
	for (const letter of ["\u0414", "\u0410"])
		for (let before = 0; before < 4; before++)
			expect(codeIn(wordsOf([[0, 1]], ["a".repeat(before) + letter.repeat(8)]))).toEqual(
				[],
			);
});

test("a table with long lines and columns holds no word that looks like a call or an address computation", () => {
	// Enough of them for every byte of a difference to take every value.
	const rows = Array.from({ length: 2000 }, (_, row): Row => {
		const column = 1 + ((row * 1_234_577) % POSITION_LIMIT);
		return [row * 8000, row % 2 === 0 ? column : column | PositionInitializer.static];
	});
	expect(codeIn(wordsOf(rows))).toEqual([]);
});

test("a table without names doesn't end in a zero word, wherever its rows end", () => {
	for (let count = 1; count <= 8; count++) {
		const rows = Array.from({ length: count }, (_, row): Row => [0, row + 1]);
		expect(wordsOf(rows).at(-1), `${count} rows`).not.toBe(0);
	}
});

test("a table gives back where each call returns to and where its exception goes", () => {
	const returns = [
		{ offset: 8, entry: 1, constructs: false, handler: 400, dropsException: true },
		{ offset: 40, entry: 3, constructs: true, handler: 400 },
		{ offset: 44, entry: 2, constructs: false, handler: undefined },
		{ offset: 48, entry: 2, constructs: true, handler: undefined },
		{ offset: 4096, entry: 0, constructs: false, handler: 4096 },
		{ offset: 5000, entry: 3, constructs: true, handler: 12 },
		{ offset: 5004, entry: 3, constructs: false, handler: 90_000, dropsException: true },
		{ offset: 90_004, entry: 3, constructs: false, handler: 400 },
	];
	const rows: ReadonlyArray<Row> = [
		[0, 1],
		[0, 9],
		[4, 2],
	];
	const read = (unit: number, listed: typeof returns) =>
		verifyPositions(
			encodePositions(
				{ rows: Int32Array.from(rows.flat()), names: [] },
				{ returns: listed, unit },
			),
			rows.length,
			(message) => {
				throw new Error(message);
			},
		).map(({ offset, handler, ...position }) => ({
			...position,
			offset: offset * unit,
			handler: handler && handler * unit,
		}));
	for (const unit of [1, 4])
		for (const listed of [returns, returns.slice(2, 4), []])
			expect(read(unit, listed)).toMatchObject(listed);
});

test("a return records live frame words and loop membership even when hidden from traces", () => {
	const maps = [[0x7f, 0x01], [0x05]];
	const returns = [
		{ offset: 8, entry: 1, constructs: false, map: 1 },
		{ offset: 12, entry: 0, constructs: false, map: 0, hidden: true, inLoop: true },
		{ offset: 20, entry: 2, constructs: true },
	];
	const read = (frameSize: number) =>
		verifyPositions(
			encodePositions(
				{ rows: Int32Array.of(0, 1, 0, 9), names: [] },
				{ returns, unit: 1, maps: { words: 9, maps } },
			),
			2,
			(message) => {
				throw new Error(message);
			},
			frameSize,
		).map(({ offset, map, hidden, inLoop = false }) => ({ offset, map, hidden, inLoop }));
	expect(read(72)).toEqual([
		{ offset: 8, map: 1, hidden: false, inLoop: false },
		{ offset: 12, map: 0, hidden: true, inLoop: true },
		{ offset: 20, map: undefined, hidden: false, inLoop: false },
	]);
	expect(() => read(64)).toThrow("the maps have 9 words of the frame");
});

test("a function's line counts every ECMAScript line terminator before it", () => {
	const module = analyzeModule(
		"main.js",
		"entry",
		"\r\n\r\u2028\u2029\n function f() { return g(); }\nf();",
		{ digest: sha256 },
	);
	expect(module.origin("f")).toEqual({ line: 6, column: 1 });
});

test("keeps a method's body key when executable code is inserted above its class", () => {
	const source = [
		"class Parcel {",
		"  receive(read) { return read(); }",
		"}",
		"console.log(new Parcel().receive(Date.now));",
	].join("\n");
	const methodBody = (text: string) =>
		analyzeModule("main.mjs", "entry", text, { digest: sha256 }).outline.families.find(
			({ name }) => name.endsWith("/<receive>"),
		)!.body;
	expect(methodBody(`void 0;\n${source}`)).toBe(methodBody(source));
});
