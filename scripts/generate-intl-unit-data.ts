import { mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { CLDR_RELEASE, CldrSource } from "./cldr-records.ts";

const digest = "61b58017a639af683f4769943343d1c59d31fdbd9398d3ec614156130bcfd078";
const [directory, names, patterns] = process.argv.slice(2);
if (directory === undefined || names === undefined || patterns === undefined) {
	throw new Error(
		`Usage: node scripts/generate-intl-unit-data.ts <extracted cldr-${CLDR_RELEASE}-json-full.zip> <runtime/rust/src/intl_unit_names.rs> <runtime/intl-data/src/units.rs>`,
	);
}

// ECMA-402 sanctioned simple identifiers: https://tc39.es/ecma402/#table-sanctioned-simple-unit-identifiers
const simple = [
	"acre",
	"bit",
	"byte",
	"celsius",
	"centimeter",
	"day",
	"degree",
	"fahrenheit",
	"fluid-ounce",
	"foot",
	"gallon",
	"gigabit",
	"gigabyte",
	"gram",
	"hectare",
	"hour",
	"inch",
	"kilobit",
	"kilobyte",
	"kilogram",
	"kilometer",
	"liter",
	"megabit",
	"megabyte",
	"meter",
	"microsecond",
	"mile",
	"mile-scandinavian",
	"milliliter",
	"millimeter",
	"millisecond",
	"minute",
	"month",
	"nanosecond",
	"ounce",
	"percent",
	"petabyte",
	"pound",
	"second",
	"stone",
	"terabit",
	"terabyte",
	"week",
	"yard",
	"year",
];
const widths = ["long", "short", "narrow"] as const;
const plurals = ["zero", "one", "two", "few", "many", "other"] as const;
type Unit = Record<string, string>;
type Units = Record<(typeof widths)[number], Record<string, Unit>>;
type Derivation = { _value0: string; _value1: string };

const source = new CldrSource(directory);
const grammar = source.supplemental<Record<string, Record<string, unknown>>>(
	"grammaticalData",
	"grammaticalFeatures",
);
const sources = readdirSync(join(directory, "cldr-units-full", "main"))
	.sort((a, b) => (a < b ? -1 : 1))
	.map((locale) => ({
		locale,
		units: source.main<{ units: Units }>("units", locale, "units").units,
	}));
source.verify(digest);
if (simple.some((name, index) => index > 0 && simple[index - 1]! >= name)) {
	throw new Error("CLDR binary-search keys must be strictly ordered");
}
const english = sources.find(({ locale }) => locale === "en");
if (english === undefined) throw new Error("Missing English CLDR unit fallback");
const reference = english.units.long;
const byName = new Map(
	Object.keys(reference).map((key) => [key.slice(key.indexOf("-") + 1), key]),
);
const keys = simple.map((name) => {
	const key = byName.get(name);
	if (key === undefined) throw new Error(`Missing sanctioned unit: ${name}`);
	return key;
});
const compounds = [...byName.keys()]
	.map((name) => name.split("-per-"))
	.filter((pair) => pair.length === 2 && pair.every((name) => simple.includes(name)))
	.map(
		([numerator, denominator]) =>
			[simple.indexOf(numerator!), simple.indexOf(denominator!)] as const,
	)
	.sort(([a, b], [c, d]) => a - c || b - d);
for (const [a, b] of compounds) keys.push(byName.get(`${simple[a]}-per-${simple[b]}`)!);

function component(locale: string, feature: "case" | "plural"): string {
	for (const current of source.ancestry(locale)) {
		const value = grammar[current]?.[
			`deriveComponent-feature-${feature}-structure-per`
		] as Derivation | undefined;
		if (value !== undefined) {
			if (value._value0 !== "compound")
				throw new Error(`Unsupported numerator derivation: ${current}`);
			return value._value1;
		}
	}
	throw new Error("Missing CLDR per derivation");
}
function pattern(
	text: string,
	argumentsAllowed: ReadonlyArray<string>,
	required: ReadonlyArray<string> = [],
): string {
	if (text.includes("↑↑↑") || text.includes("∅∅∅") || text.includes("\0"))
		throw new Error("Unresolved CLDR unit inheritance");
	const argumentsFound = [...text.matchAll(/\{([^{}]*)\}/g)].map((match) => match[1]!);
	if (
		text.replace(/\{[^{}]*\}/g, "").includes("{") ||
		text.replace(/\{[^{}]*\}/g, "").includes("}") ||
		argumentsFound.some((value) => !argumentsAllowed.includes(value)) ||
		new Set(argumentsFound).size !== argumentsFound.length ||
		required.some((value) => !argumentsFound.includes(value))
	) {
		throw new Error(`Unsupported CLDR unit pattern: ${text}`);
	}
	return text;
}
const texts = [""];
const textIds = new Map([["", 0]]);
function internText(text: string): number {
	let id = textIds.get(text);
	if (id === undefined) {
		id = texts.length;
		texts.push(text);
		textIds.set(text, id);
	}
	if (id > 0xffff) throw new Error("CLDR pattern index exceeds u16");
	return id;
}
const records: Array<Array<number>> = [];
const recordIds = new Map<string, number>();
const tables: Array<Array<number>> = [];
const tableIds = new Map<string, number>();
function internRow(
	row: Array<number>,
	rows: Array<Array<number>>,
	ids: Map<string, number>,
): number {
	const key = row.join(",");
	let id = ids.get(key);
	if (id === undefined) {
		id = rows.length;
		rows.push(row);
		ids.set(key, id);
	}
	if (id > 0xffff) throw new Error("CLDR row index exceeds u16");
	return id;
}
const locales: Array<[string, Array<number>]> = [];
for (const { locale, units } of sources) {
	const denominatorCase = component(locale, "case");
	const denominatorPlural = component(locale, "plural");
	const localeTables = widths.map((width) => {
		const data = units[width];
		const row = keys.map((key) => {
			const unit = data[key];
			if (unit === undefined || !unit["unitPattern-count-other"])
				throw new Error(`Incomplete CLDR unit: ${locale}/${width}/${key}`);
			const forms = plurals.map((plural) =>
				internText(pattern(unit[`unitPattern-count-${plural}`] ?? "", ["0"])),
			);
			const per = unit.perUnitPattern;
			forms.push(internText(per === undefined ? "" : pattern(per, ["0"], ["0"])));
			const denominator =
				unit[`unitPattern-count-${denominatorPlural}-case-${denominatorCase}`] ??
				unit[`unitPattern-count-${denominatorPlural}`] ??
				unit["unitPattern-count-other"];
			forms.push(internText(pattern(denominator, ["0"]).replace("{0}", "").trim()));
			return internRow(forms, records, recordIds);
		});
		row.push(
			internText(pattern(data.per?.compoundUnitPattern ?? "", ["0", "1"], ["0", "1"])),
		);
		return internRow(row, tables, tableIds);
	});
	locales.push([locale, localeTables]);
}
function rust(text: string): string {
	const escaped = Array.from(text, (character) => {
		if (character === "\\") return "\\\\";
		if (character === '"') return '\\"';
		const code = character.codePointAt(0)!;
		return code < 0x20 || code === 0x7f ? `\\u{${code.toString(16)}}` : character;
	}).join("");
	return `"${escaped}"`;
}

let textBytes = 0;
const offsets = texts.map((text) => {
	const offset = textBytes;
	textBytes += Buffer.byteLength(text);
	return offset;
});
offsets.push(textBytes);
if (textBytes > 0xffffffff) throw new Error("CLDR text exceeds u32 offsets");
const preamble = [
	"// Generated by scripts/generate-intl-unit-data.ts; do not edit.",
	`// CLDR ${CLDR_RELEASE}; sources SHA256 ${digest}.`,
	"// Unicode-3.0; see runtime/vendor/cldr/LICENSE and THIRD_PARTY_NOTICES.md.",
	"#[rustfmt::skip]",
];
const nameLines = [
	...preamble,
	`pub(super) static SIMPLE: &[&str] = &[${simple.map(rust).join(",")}];`,
	"#[rustfmt::skip]",
	`pub(super) static COMPOUNDS: &[(u8,u8)] = &[${compounds.map(([a, b]) => `(${a},${b})`).join(",")}];`,
	"",
];
const lines = [
	...preamble,
	"pub(super) static TEXT: &str = concat!(",
	...texts.map((text) => `    ${rust(text)},`),
	");",
	"#[rustfmt::skip]",
	`pub(super) static OFFSETS: &[u32] = &[${offsets.join(",")}];`,
	"#[rustfmt::skip]",
	"pub(super) static FORMS: &[[u16;8]] = &[",
	...records.map((row) => `    [${row.join(",")}],`),
	"];",
	"#[rustfmt::skip]",
	`pub(super) static TABLES: &[[u16;${keys.length + 1}]] = &[`,
	...tables.map((row) => `    [${row.join(",")}],`),
	"];",
	"#[rustfmt::skip]",
	"pub(super) static LOCALES: &[(&str,[u16;3])] = &[",
	...locales.map(([locale, row]) => `    (${rust(locale)},[${row.join(",")}]),`),
	"];",
	"",
];
for (const [output, text] of [
	[names, nameLines],
	[patterns, lines],
] as const) {
	mkdirSync(dirname(resolve(output)), { recursive: true });
	writeFileSync(output, text.join("\n"));
}
console.log(
	JSON.stringify({
		output: resolve(patterns),
		locales: locales.length,
		patterns: texts.length,
		records: records.length,
		tables: tables.length,
		textBytes,
		tableBytes:
			offsets.length * 4 +
			records.length * 16 +
			tables.reduce((sum, row) => sum + row.length * 2, 0),
		sourceBytes: Buffer.byteLength(lines.join("\n")),
	}),
);
