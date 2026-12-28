import { Header, verifyLayout } from "../compiler/frontend/hir.ts";
import type { FunctionHir } from "../compiler/frontend/hir.ts";
import { NameTable } from "../compiler/frontend/names.ts";
import type { ParsedProgram } from "../compiler/frontend/parser.ts";
import type { ResidentModule } from "../compiler/frontend/resident.ts";
import { TypeEdits } from "../compiler/frontend/type-syntax-edits.ts";
import { lineStarts } from "../compiler/source-locations.ts";

/**
 * One accepted version of a module as bytes, for a worker that doesn't have it: one of another
 * process, or one that dropped it. The store names it by its digest, and only the record of the
 * module says which one that is. The key of that covers the compiler, so the bytes have no version.
 *
 * All bodies are in one run of words. Names keep the numbers that their table gave them, which
 * nothing outside the bytes uses: restoring makes them a table with the same numbers. Then a
 * body needs no work per name or per operation. What a parse says besides its bodies is written
 * down as it is, without knowing what it means. Only that a body is one object wherever it is
 * matters, as a parse says things of a body in maps that have it as their key.
 */

/** What comes first: how many bytes the words, the data and the text take. */
const PREFIX = 3;
const WORD = Int32Array.BYTES_PER_ELEMENT;
/** The only key of an object that stands for a value which JSON has no form for. */
const TAG = "$";
/** What a body has for its table, which is another one in each worker. */
const NO_TABLE = 0;
/** Every table starts with the same names. */
const FIRST_NAME = new NameTable(0).size;

type Tagged =
	| readonly [kind: "words", column: number]
	| readonly [kind: "map" | "set", entries: ReadonlyArray<unknown>]
	| readonly [kind: "undefined"];

interface Data {
	readonly options: unknown;
	readonly parsed: unknown;
	readonly typeEdits: unknown;
	readonly names: ReadonlyArray<string>;
	/** How many words each column has. They are in this order, right behind each other. */
	readonly lengths: ReadonlyArray<number>;
}

const encoder = new TextEncoder();
/** The text can start with a character that would be a mark of the byte order in a file. */
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/** Resident SSA stays with the participant. Only the parse has a durable encoding. */
export function encodeResident(module: ResidentModule): Uint8Array {
	const { names: table, typeEdits, ...parsed } = module.parsed;
	const { names: _table, ...options } = module.options;
	const names: Array<string> = [];
	for (let name = FIRST_NAME; name < table.size; name++) names.push(table.text(name));
	const columns = new Map<Int32Array, number>();
	const lengths: Array<number> = [];
	const bodies = new Set<Int32Array>();
	let length = 0;
	const json = JSON.stringify(
		// The lengths come last, when all columns are known.
		{ options, parsed, typeEdits: typeEdits?.columns, names, lengths } satisfies Data,
		function (this: unknown, key: string, value: unknown): unknown {
			if (value instanceof Int32Array) {
				if (key === "body") bodies.add(value);
				let column = columns.get(value);
				if (column === undefined) {
					column = lengths.length;
					columns.set(value, column);
					lengths.push(value.length);
					length += value.length;
				}
				return tagged("words", column);
			}
			// Of an object, a field without a value is as good as none.
			if (value === undefined)
				return Array.isArray(this) ? tagged("undefined") : undefined;
			if (typeof value === "number" && !Number.isFinite(value)) throw unwritable(key);
			if (typeof value !== "object" || value === null || Array.isArray(value))
				return value;
			if (value instanceof Map) return tagged("map", [...value]);
			if (value instanceof Set) return tagged("set", [...value]);
			if (Object.getPrototypeOf(value) !== Object.prototype) throw unwritable(key);
			return value;
		},
	);
	const data = encoder.encode(json);
	const text = encoder.encode(module.text);
	const dataStart = (PREFIX + length) * WORD;
	const bytes = new Uint8Array(dataStart + data.length + text.length);
	const words = new Int32Array(bytes.buffer, 0, PREFIX + length);
	words.set([length * WORD, data.length, text.length]);
	let at = PREFIX;
	for (const column of columns.keys()) {
		words.set(column, at);
		if (bodies.has(column)) words[at + Header.table] = NO_TABLE;
		at += column.length;
	}
	bytes.set(data, dataStart);
	bytes.set(text, dataStart + data.length);
	return bytes;
}

function tagged(...value: Tagged): Readonly<Record<typeof TAG, Tagged>> {
	return { [TAG]: value };
}

function unwritable(key: string): Error {
	return new Error(`what a parse has for ${key} can't be written down`);
}

/** The bytes of a version of a module aren't what `encodeResident` makes. */
export class DamagedResident extends Error {
	constructor(rule: string) {
		super(`the stored bodies of a module are damaged: ${rule}`);
		this.name = "DamagedResident";
	}
}

/**
 * Reads what `encodeResident` wrote. It checks that the parts fit each other and the text. What is
 * in a body is for `verifyFunction` to check before anything lowers it, so that one which stays as
 * it is costs nothing per operation.
 */
export function decodeResident(bytes: Uint8Array, names: NameTable): ResidentModule {
	if (bytes.length < PREFIX * WORD) throw new DamagedResident("it is cut off");
	const prefix = copiedWords(bytes.subarray(0, PREFIX * WORD));
	const [wordBytes, dataLength, textLength] = prefix as unknown as [
		number,
		number,
		number,
	];
	const wordStart = PREFIX * WORD;
	const dataStart = wordStart + wordBytes;
	const textStart = dataStart + dataLength;
	if (
		wordBytes < 0 ||
		wordBytes % WORD !== 0 ||
		dataLength < 0 ||
		textLength < 0 ||
		textStart + textLength !== bytes.length
	)
		throw new DamagedResident("the parts don't fill it");
	const words = copiedWords(bytes.subarray(wordStart, dataStart));
	const data = JSON.parse(decoder.decode(bytes.subarray(dataStart, textStart))) as Data;
	for (const text of data.names) {
		const name = names.size;
		if (names.intern(text) !== name) throw new DamagedResident("a name is there twice");
	}
	const columns: Array<Int32Array> = [];
	let end = 0;
	for (const length of data.lengths) {
		if (!Number.isInteger(length) || length < 0 || end + length > words.length)
			throw new DamagedResident("a column is outside of the words");
		columns.push(words.subarray(end, (end += length)));
	}
	if (end !== words.length) throw new DamagedResident("no column has the last words");
	const parsed = restored(data.parsed, columns, names.id) as Omit<
		ParsedProgram,
		"names" | "typeEdits"
	>;
	const typeEdits = restored(data.typeEdits, columns, names.id) as
		| TypeEdits["columns"]
		| undefined;
	const options = restored(data.options, columns, names.id) as Omit<
		ResidentModule["options"],
		"names"
	>;
	const text = decoder.decode(bytes.subarray(textStart));
	verifyPlaces(text, parsed, typeEdits);
	return {
		text,
		options: { ...options, names },
		parsed: {
			...parsed,
			names,
			...(typeEdits === undefined ? {} : { typeEdits: TypeEdits.of(typeEdits) }),
		},
	};
}

/**
 * Checks the places that a parse goes by when it takes functions over. It doesn't look at their
 * text then, so one that ends too late would take the code after it out of the program.
 */
function verifyPlaces(
	text: string,
	{ functions, program, templateSites = [] }: Omit<ParsedProgram, "names" | "typeEdits">,
	typeEdits: TypeEdits["columns"] | undefined,
): void {
	const isAscending = (...places: ReadonlyArray<number>) =>
		places.every(
			(place, index) =>
				Number.isInteger(place) &&
				place >= (places[index - 1] ?? 0) &&
				place <= text.length,
		);
	let last = 0;
	for (const { body, start, end } of functions) {
		if (!isAscending(last, start, end) || start + body[Header.length]! !== end)
			throw new DamagedResident("a function isn't where it says");
		last = end;
	}
	const lines = lineStarts(text);
	if (
		lines.length !== program.lineStarts.length ||
		!lines.every((start, line) => start === program.lineStarts[line])
	)
		throw new DamagedResident("the lines aren't those of the text");
	const { ranges, before, replacements } = typeEdits ?? {
		ranges: [],
		before: [],
		replacements: [],
	};
	if (
		ranges.length !== 2 * replacements.length ||
		before.length !== replacements.length ||
		!replacements.every((_, edit) =>
			isAscending(before[edit]!, ranges[2 * edit]!, ranges[2 * edit + 1]!),
		)
	)
		throw new DamagedResident("a type is outside of the text");
	if (
		!templateSites.every(({ quasi }) => text[quasi] === "`") ||
		!(program.dynamicImports ?? []).every(
			({ start, sourceStart }) =>
				isAscending(start, sourceStart) && text.startsWith("import", start),
		) ||
		![...(program.embedCalls ?? [])].every(([, { start, end }]) =>
			isAscending(start, end),
		)
	)
		throw new DamagedResident("a site isn't where it says");
}

/**
 * Copied, as the bytes can start at any address and the bodies outlive them. Not with `slice`:
 * the store reads a `Buffer`, where that gives another view of the same memory.
 */
function copiedWords(bytes: Uint8Array): Int32Array {
	return new Int32Array(new Uint8Array(bytes).buffer);
}

/** Puts back what stands for another value in `value`, which nothing else has. */
function restored(
	value: unknown,
	columns: ReadonlyArray<Int32Array>,
	table: number,
): unknown {
	if (typeof value !== "object" || value === null) return value;
	if (Array.isArray(value)) {
		for (const [index, item] of value.entries())
			if (typeof item === "object") value[index] = restored(item, columns, table);
		return value;
	}
	const fields = value as Record<string, unknown>;
	const stands = fields[TAG] as Tagged | undefined;
	if (stands !== undefined)
		switch (stands[0]) {
			case "words": {
				const column = columns[stands[1]];
				if (column === undefined) throw new DamagedResident("a column is missing");
				return column;
			}
			case "map":
				return new Map(
					restored(stands[1], columns, table) as ReadonlyArray<[unknown, unknown]>,
				);
			case "set":
				return new Set(restored(stands[1], columns, table) as ReadonlyArray<unknown>);
			case "undefined":
				return undefined;
			default:
				throw new DamagedResident("it has a value of an unknown kind");
		}
	for (const key of Object.keys(fields))
		if (typeof fields[key] === "object")
			fields[key] = restored(fields[key], columns, table);
	if (fields.body instanceof Int32Array) attach(value as FunctionHir, table);
	return value;
}

/** Gives a body its table and checks that it has all of its parts, and the functions in it. */
function attach({ body, functions }: FunctionHir, table: number): void {
	verifyLayout(body);
	if (body[Header.table] !== NO_TABLE || body[Header.functions] !== functions.length)
		throw new DamagedResident("a function and those in it don't fit");
	(body as Int32Array)[Header.table] = table;
}
