import { readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CLDR_RELEASE, CldrSource, RecordTable } from "./cldr-records.ts";

const digest = "7bca1c35d16f5b4d0e3218d7e5ef3bc7237062b0ab3547077d657f340e23d0ef";
const [directory, output] = process.argv.slice(2);
if (directory === undefined || output === undefined) {
	throw new Error(
		`Usage: node scripts/generate-intl-currency-names.ts <extracted cldr-${CLDR_RELEASE}-json-full.zip> <runtime/intl-data/src/currency_names.rs>`,
	);
}

/**
 * The records of a currency: its name under its code, and with a suffix the name next to
 * an amount of a plural category, the symbol, the narrow symbol, and the pattern and the
 * separators of a currency that is written in its own way.
 */
function records(
	code: string,
	currency: Record<string, string>,
): Array<[string, string]> {
	const {
		displayName: name = code,
		symbol = code,
		"symbol-alt-narrow": narrow = symbol,
		"displayName-count-other": other = name,
	} = currency;
	const result: Array<[string, string]> = [];
	// The runtime reads the name before the suffix where it finds no record.
	const add = (suffix: string, value: string | undefined, instead?: string) => {
		if (value !== undefined && value !== instead)
			result.push([`${code}${suffix}`, value]);
	};
	add("", name, code);
	add("/other", other, name);
	for (const [key, value] of Object.entries(currency)) {
		const [, category] = key.split("displayName-count-");
		if (category !== undefined && category !== "other") add(`/${category}`, value, other);
	}
	add("/symbol", symbol, code);
	add("/narrow", narrow, symbol);
	add("/pattern", currency.pattern);
	add("/decimal", currency.decimal);
	add("/group", currency.group);
	return result;
}

const source = new CldrSource(directory);
const table = new RecordTable(source);
for (const locale of source.sortLocales(
	readdirSync(join(directory, "cldr-numbers-full", "main")),
)) {
	const { currencies } = source.main<{
		numbers: { currencies: Record<string, Record<string, string>> };
	}>("numbers", locale, "currencies").numbers;
	table.add(
		"",
		locale,
		new Map(
			Object.entries(currencies).flatMap(([code, currency]) => records(code, currency)),
		),
	);
}
source.verify(digest);
const text = table.source("scripts/generate-intl-currency-names.ts", digest);
writeFileSync(output, text);
console.log(JSON.stringify({ output, rows: table.size, bytes: Buffer.byteLength(text) }));
