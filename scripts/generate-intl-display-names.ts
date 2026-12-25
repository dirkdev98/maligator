import { existsSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CLDR_RELEASE, CldrSource, RecordTable } from "./cldr-records.ts";

const digest = "52ebfa1bb4b3e2136fd1a78777e1269dd80d2f004da1466261b9340c15874d51";
const [directory, output] = process.argv.slice(2);
if (directory === undefined || output === undefined) {
	throw new Error(
		`Usage: node scripts/generate-intl-display-names.ts <extracted cldr-${CLDR_RELEASE}-json-full.zip> <runtime/intl-data/src/display_names.rs>`,
	);
}

/** ECMA-402's codes of the fields of a date, and CLDR's. */
const FIELDS = {
	era: "era",
	year: "year",
	quarter: "quarter",
	month: "month",
	weekOfYear: "week",
	weekday: "weekday",
	day: "day",
	dayPeriod: "dayperiod",
	hour: "hour",
	minute: "minute",
	second: "second",
	timeZoneName: "zone",
};
/** What follows the code in the key of a name that only short and narrow names use. */
const SHORT = "/s";
const NARROW = "/n";

type Names = Record<string, string>;
interface LocaleNames {
	readonly localeDisplayNames: {
		readonly languages?: Names;
		readonly territories?: Names;
		readonly scripts?: Names;
		readonly variants?: Names;
		readonly localeDisplayPattern?: { localePattern: string; localeSeparator: string };
		readonly types?: { readonly calendar?: Names };
	};
}

/** The names by code, where CLDR marks a short one with `-alt-short`. */
function named(names: Names | undefined): Map<string, string> {
	const result = new Map<string, string>();
	for (const [key, name] of Object.entries(names ?? {})) {
		const [code, alternative] = key.split("-alt-");
		if (alternative === undefined) result.set(code!, name);
		else if (alternative === "short") result.set(code! + SHORT, name);
	}
	return result;
}

const source = new CldrSource(directory);
const locales = source.sortLocales(
	readdirSync(join(directory, "cldr-localenames-full", "main")).filter((name) =>
		existsSync(join(directory, "cldr-dates-full", "main", name, "dateFields.json")),
	),
);
const table = new RecordTable(source);
for (const locale of locales) {
	const read = (file: string) =>
		existsSync(join(directory, "cldr-localenames-full", "main", locale, `${file}.json`))
			? source.main<LocaleNames>("localenames", locale, file).localeDisplayNames
			: {};
	const languages = named(read("languages").languages);
	// ICU looks an undetermined language up as `root`.
	languages.delete("und");
	table.add("language", locale, languages);
	table.add("region", locale, named(read("territories").territories));
	table.add("script", locale, named(read("scripts").scripts));
	table.add("variant", locale, named(read("variants").variants));
	const { localeDisplayPattern: patterns, types } = read("localeDisplayNames");
	const calendars = named(types?.calendar);
	// The part of a calendar's name that follows the word for a calendar.
	calendars.delete("core");
	table.add("calendar", locale, calendars);
	if (patterns !== undefined)
		table.add(
			"pattern",
			locale,
			new Map([
				["locale", patterns.localePattern],
				["separator", patterns.localeSeparator],
			]),
		);
	const { fields } = source.main<{
		dates: { fields: Record<string, { displayName?: string }> };
	}>("dates", locale, "dateFields").dates;
	const names = new Map<string, string>();
	for (const [code, field] of Object.entries(FIELDS))
		for (const [width, suffix] of [
			["", ""],
			["-short", SHORT],
			["-narrow", NARROW],
		] as const) {
			const name = fields[field + width]?.displayName;
			if (name !== undefined) names.set(code + suffix, name);
		}
	table.add("dateTimeField", locale, names);
}
source.verify(digest);
const text = table.source("scripts/generate-intl-display-names.ts", digest);
writeFileSync(output, text);
console.log(JSON.stringify({ output, rows: table.size, bytes: Buffer.byteLength(text) }));
