import { existsSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CLDR_RELEASE, CldrSource, RecordTable } from "./cldr-records.ts";

// ICU4X's date patterns are precomputed for a few semantic skeletons and leave out what
// ECMA-402 lets a program ask for: numeric widths, a name next to a number, two-digit
// years, fractions of a second and the parts that both ends of a range share. Its names
// leave out the parts of the day, such as "in the morning".
const digest = "01a337fcc710a7d3a83bbc7b569d8db94ec5ab5d5f25349481481df9723d1752";
const [directory, root, output] = process.argv.slice(2);
if (directory === undefined || root === undefined || output === undefined) {
	throw new Error(
		`Usage: node scripts/generate-intl-date-patterns.ts <extracted cldr-${CLDR_RELEASE}-json-full.zip> <common/main/root.xml of release-48-2> <runtime/intl-data/src/date_patterns.rs>`,
	);
}

/** By their Unicode identifiers, the calendars and the file of each. */
const CALENDARS = [
	["gregory", "dates", "gregorian"],
	["generic", "dates", "generic"],
	["buddhist", "cal-buddhist", "buddhist"],
	["chinese", "cal-chinese", "chinese"],
	["coptic", "cal-coptic", "coptic"],
	["dangi", "cal-dangi", "dangi"],
	["ethioaa", "cal-ethiopic", "ethiopic-amete-alem"],
	["ethiopic", "cal-ethiopic", "ethiopic"],
	["hebrew", "cal-hebrew", "hebrew"],
	["indian", "cal-indian", "indian"],
	["islamic", "cal-islamic", "islamic"],
	["japanese", "cal-japanese", "japanese"],
	["persian", "cal-persian", "persian"],
	["roc", "cal-roc", "roc"],
] as const;
const STYLES = ["full", "long", "medium", "short"] as const;
/** In the order of the fields of a skeleton, where ICU has no name in CLDR for some. */
const APPENDS = [
	"Era",
	"Year",
	"Month",
	"Day-Of-Week",
	"Day",
	undefined,
	"Hour",
	"Minute",
	"Second",
	undefined,
	"Timezone",
];
const NAMES = [
	"era",
	"year",
	"month",
	"weekday",
	"day",
	"dayperiod",
	"hour",
	"minute",
	"second",
	undefined,
	"zone",
];

/** In the order of `intl_date_names.rs`, which finds a part of the day by this index. */
const DAY_PERIODS = [
	"noon",
	"morning1",
	"morning2",
	"afternoon1",
	"afternoon2",
	"evening1",
	"evening2",
	"night1",
	"night2",
];

type Styles = Record<
	(typeof STYLES)[number],
	string | { _value: string; _numbers?: string }
>;
type DayPeriods = Record<"abbreviated" | "wide" | "narrow", Record<string, string>>;
interface Calendar {
	readonly dayPeriods?: { readonly format: DayPeriods };
	readonly dateFormats: Styles;
	readonly timeFormats: Styles;
	readonly "dateTimeFormats-atTime"?: { readonly standard: Record<string, string> };
	readonly dateTimeFormats: {
		readonly medium: string;
		readonly availableFormats: Record<string, string>;
		readonly appendItems: Record<string, string>;
		readonly intervalFormats: Record<string, string | Record<string, string>>;
	};
}

const source = new CldrSource(directory);
const dayPeriodRuleSet = source.supplemental<
	Record<string, Record<string, { _at?: string; _from?: string; _before?: string }>>
>("dayPeriodRuleSet", "dayPeriods");
/**
 * The part of the day of each hour, and then `noon` where that is a part of its own. ICU
 * doesn't write `midnight`, which can be the start of a day as well as its end.
 */
function dayPeriodRules(locale: string): string | undefined {
	if (locale === "und") return undefined;
	const rules = dayPeriodRuleSet[locale];
	// ICU looks these up by the tag alone, so `zh-Hant` has those of `zh`.
	if (rules === undefined)
		return locale.includes("-")
			? dayPeriodRules(locale.slice(0, locale.lastIndexOf("-")))
			: undefined;
	const hours = new Array<number>(24);
	let noon = "";
	for (const [name, { _at, _from, _before }] of Object.entries(rules)) {
		if (name === "midnight") continue;
		const index = DAY_PERIODS.indexOf(name);
		if (index < 0) throw new Error(`Unsupported part of the day: ${name}`);
		if (_at !== undefined) {
			if (name !== "noon" || _at !== "12:00") throw new Error(`${name} is at ${_at}`);
			noon = String(index);
			continue;
		}
		const end = Number.parseInt(_before!, 10) % 24;
		for (let hour = Number.parseInt(_from!, 10); ; hour = (hour + 1) % 24) {
			hours[hour] = index;
			if ((hour + 1) % 24 === end) break;
		}
	}
	if (hours.includes(undefined!)) throw new Error(`${locale} leaves out an hour`);
	return hours.join("") + noon;
}
const letters = (pattern: string) =>
	(pattern.replaceAll(/'[^']*'/g, "").match(/[A-Za-z]/g) ?? []).join("");
/** Whether every field is one that the runtime writes, which leaves out weeks and quarters. */
const written = (fields: string) => /^[GyUurMLEcedabBhHkKmsSzvOZ]+$/.test(fields);

/**
 * The records of a calendar: a key and a pattern. Keys of a digit and the index of a style
 * or field stand for `dateStyle` (0) and `timeStyle` (1) patterns, a range of times on a
 * date and the text between the ends of a range (2), and what appends a field (3). Other
 * keys are skeletons, and with a slash the field in which the ends of a range differ.
 */
function records(calendar: Calendar): Map<string, string> {
	const { dateTimeFormats: formats } = calendar;
	const result = new Map<string, string>();
	const add = (key: string, value: string | undefined) => {
		if (value === undefined) return;
		// ICU's generator reads the narrow space as a plain one, and V8 replaces the rest.
		const text = value.replaceAll("\u202f", " ");
		if (/[\n"]/.test(text)) throw new Error(`Unsupported pattern: ${value}`);
		result.set(key, text);
	};
	for (const [kind, styles] of [calendar.dateFormats, calendar.timeFormats].entries())
		for (const [index, style] of STYLES.entries()) {
			const value = styles[style];
			add(
				`${kind}${index}`,
				typeof value === "string"
					? value
					: value._value + (value._numbers === undefined ? "" : `\t${value._numbers}`),
			);
		}
	add("20", formats.medium);
	add("21", formats.intervalFormats.intervalFormatFallback as string);
	for (const [index, name] of APPENDS.entries())
		if (name !== undefined) add(`3${index.toString(16)}`, formats.appendItems[name]);
	for (const [skeleton, pattern] of Object.entries(formats.availableFormats))
		if (written(skeleton) && written(letters(pattern))) add(skeleton, pattern);
	for (const [skeleton, patterns] of Object.entries(formats.intervalFormats))
		if (typeof patterns !== "string" && written(skeleton))
			for (const [field, pattern] of Object.entries(patterns))
				if (/^[A-Za-z]$/.test(field)) add(`${skeleton}/${field}`, pattern);
	return result;
}

/**
 * What every calendar takes from the Gregorian one: what joins a date and a time (4), the
 * names of the fields (5), and which parts a day has (60) with their names by width.
 */
function shared(locale: string, calendar: Calendar): Array<[string, string]> {
	const { fields } = source.main<{
		dates: { fields: Record<string, { displayName?: string }> };
	}>("dates", locale, "dateFields").dates;
	return [
		...STYLES.map((style, index): [string, string] => [
			`4${index}`,
			calendar["dateTimeFormats-atTime"]!.standard[style]!,
		]),
		...NAMES.flatMap((name, index): Array<[string, string]> => {
			const text = name === undefined ? undefined : fields[name]?.displayName;
			return text === undefined ? [] : [[`5${index.toString(16)}`, text]];
		}),
		...dayPeriodNames(locale, calendar.dayPeriods!.format),
	];
}

function dayPeriodNames(locale: string, names: DayPeriods): Array<[string, string]> {
	const rules = dayPeriodRules(locale);
	return [
		...(rules === undefined ? [] : [["60", rules] satisfies [string, string]]),
		...[names.abbreviated, names.wide, names.narrow].map(
			(width, index): [string, string] => [
				`6${index + 3}`,
				DAY_PERIODS.map((name) => width[name] ?? "")
					.join("|")
					.replace(/\|+$/, ""),
			],
		),
	];
}

const locales = source.sortLocales(
	readdirSync(join(directory, "cldr-dates-full", "main")).filter((name) =>
		existsSync(join(directory, "cldr-dates-full", "main", name, "ca-gregorian.json")),
	),
);
const table = new RecordTable(source);
for (const [calendar, part, file] of CALENDARS)
	for (const locale of locales) {
		const data = source.main<{ dates: { calendars: Record<string, Calendar> } }>(
			part,
			locale,
			`ca-${file}`,
		).dates.calendars[file]!;
		const full = records(data);
		if (calendar === "gregory")
			for (const [key, value] of shared(locale, data)) full.set(key, value);
		table.add(
			calendar,
			locale,
			full,
			calendar === "gregory" || calendar === "generic" ? [] : ["generic"],
		);
	}

/** The ISO 8601 calendar, the same for every locale, which the JSON data leaves out. */
function isoCalendar(): Calendar {
	const xml = /<calendar type="iso8601">(.*?)<\/calendar>/s.exec(source.xml(root!))![1]!;
	const each = (tag: string, attribute: string, text = xml) =>
		[
			...text.matchAll(new RegExp(`<${tag} ${attribute}="([^"]+)">(.*?)</${tag}>`, "gs")),
		].map(([, key, body]): [string, string] => [key!, body!]);
	const patterns = (tag: string) =>
		Object.fromEntries(
			each(tag, "type").map(([style, body]) => [
				style,
				/<pattern>(.*?)<\/pattern>/.exec(body)![1]!,
			]),
		);
	return {
		dateFormats: patterns("dateFormatLength") as Styles,
		timeFormats: patterns("timeFormatLength") as Styles,
		dateTimeFormats: {
			medium: patterns("dateTimeFormatLength").medium!,
			availableFormats: Object.fromEntries(each("dateFormatItem", "id")),
			appendItems: Object.fromEntries(each("appendItem", "request")),
			intervalFormats: {
				intervalFormatFallback:
					/<intervalFormatFallback>(.*?)<\/intervalFormatFallback>/.exec(xml)![1]!,
				...Object.fromEntries(
					each("intervalFormatItem", "id").map(([skeleton, body]) => [
						skeleton,
						Object.fromEntries(each("greatestDifference", "id", body)),
					]),
				),
			},
		},
	};
}
table.add("iso8601", "und", records(isoCalendar()));

source.verify(digest);
const text = table.source("scripts/generate-intl-date-patterns.ts", digest);
writeFileSync(output, text);
console.log(JSON.stringify({ output, rows: table.size, bytes: Buffer.byteLength(text) }));
