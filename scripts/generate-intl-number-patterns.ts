import { readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CLDR_RELEASE, CldrSource, RecordTable } from "./cldr-records.ts";

const digest = "57d3dc2090e9f140076983853acb3d58fa3680fc7de5df3e30cd9e05710fbd50";
const [directory, root, output] = process.argv.slice(2);
if (directory === undefined || root === undefined || output === undefined) {
	throw new Error(
		`Usage: node scripts/generate-intl-number-patterns.ts <extracted cldr-${CLDR_RELEASE}-json-full.zip> <common/main/root.xml of release-48-2> <runtime/intl-data/src/number_patterns.rs>`,
	);
}

/** The records of symbols, and CLDR's names of them. */
const SYMBOLS = {
	decimal: "decimal",
	group: "group",
	plus: "plusSign",
	minus: "minusSign",
	percent: "percentSign",
	approximately: "approximatelySign",
	exponent: "exponential",
	infinity: "infinity",
	nan: "nan",
	currencyDecimal: "currencyDecimal",
	currencyGroup: "currencyGroup",
};

type Patterns = Record<string, string>;
interface Numbers {
	readonly symbols?: Patterns;
	readonly decimalFormats?: {
		readonly standard: string;
		readonly long: { readonly decimalFormat: Patterns };
		readonly short: { readonly decimalFormat: Patterns };
	};
	readonly percentFormats?: { readonly standard: string };
	readonly currencyFormats?: {
		readonly standard: string;
		readonly accounting: string;
		readonly short?: { readonly standard: Patterns };
	} & Record<`unitPattern-count-${string}`, string>;
	readonly miscPatterns?: { readonly range: string };
}

/**
 * The records of a numbering system: its symbols, the patterns of each style, the text
 * between the ends of a range, a currency's name next to an amount under `name/` and the
 * plural category, and the compact patterns under their style, the magnitude of the number
 * and the plural category. CLDR's `0` and `1` are the numbers themselves.
 */
function records(numbers: Numbers): Map<string, string> {
	const result = new Map<string, string>();
	const add = (key: string, value: string | undefined) => {
		if (value !== undefined) result.set(key, value);
	};
	for (const [key, name] of Object.entries(SYMBOLS)) add(key, numbers.symbols?.[name]);
	const { decimalFormats, percentFormats, currencyFormats, miscPatterns } = numbers;
	add("decimalPattern", decimalFormats?.standard);
	add("percentPattern", percentFormats?.standard);
	add("currencyPattern", currencyFormats?.standard);
	add("accountingPattern", currencyFormats?.accounting);
	add("range", miscPatterns?.range);
	const counted = (style: string, patterns: Patterns | undefined) => {
		for (const [key, pattern] of Object.entries(patterns ?? {})) {
			const [name, category] = key.split("-count-");
			// ICU puts the space next to a currency code itself.
			if (category === undefined || category.includes("-alt-")) continue;
			const other = patterns![`${name}-count-other`];
			// The runtime reads the pattern of `other` where it finds none.
			if (category !== "other" && pattern === other) continue;
			add(
				`${style}/${style === "name" ? "" : `${name!.length - 1}/`}${category}`,
				pattern,
			);
		}
	};
	const { short: compactCurrency, ...currencyNames } = currencyFormats ?? {};
	counted("name", currencyNames);
	counted("short", decimalFormats?.short.decimalFormat);
	counted("long", decimalFormats?.long.decimalFormat);
	counted("currency", compactCurrency?.standard);
	return result;
}

const source = new CldrSource(directory);

/** The numbering systems that the root locale has data of, which the JSON leaves out. */
function rootSystems(): Array<[string, Numbers]> {
	const xml = source.xml(root!);
	const section = (tag: string, system: string) =>
		new RegExp(`<${tag} numberSystem="${system}">(.*?)</${tag}>`, "s").exec(xml)![1]!;
	const patterns = (text: string) =>
		[...text.matchAll(/<pattern>(.*?)<\/pattern>/g)].map(([, pattern]) => pattern!);
	return ["arab", "arabext"].map((system) => {
		const [percent] = patterns(section("percentFormats", system));
		const [currency, ...others] = patterns(section("currencyFormats", system));
		if (others.length > 0) throw new Error(`${system} has more patterns of a currency`);
		return [
			system,
			{
				symbols: Object.fromEntries(
					[...section("symbols", system).matchAll(/<(\w+)>(.*?)<\/\1>/g)].map(
						([, name, symbol]) => [name!, symbol!],
					),
				),
				...(percent === undefined ? {} : { percentFormats: { standard: percent } }),
				...(currency === undefined
					? {}
					: { currencyFormats: { standard: currency, accounting: currency } }),
			},
		];
	});
}

const locales = source.sortLocales(
	readdirSync(join(directory, "cldr-numbers-full", "main")),
);
const table = new RecordTable(source);
const systems = new Map<string, Map<string, Numbers>>(
	rootSystems().map(([system, numbers]) => [system, new Map([["und", numbers]])]),
);
const latin = new Map<string, Map<string, string>>();
for (const locale of locales) {
	const { numbers } = source.main<{
		numbers: Record<string, unknown> & {
			defaultNumberingSystem: string;
			minimumGroupingDigits: string;
		};
	}>("numbers", locale, "numbers");
	for (const key of Object.keys(numbers)) {
		const [part, system] = key.split("-numberSystem-");
		if (system === undefined) continue;
		if (!systems.has(system)) systems.set(system, new Map());
		const locales = systems.get(system)!;
		locales.set(locale, { ...locales.get(locale), [part!]: numbers[key] });
	}
	const own = records(systems.get("latn")!.get(locale) ?? {});
	own.set("system", numbers.defaultNumberingSystem);
	own.set("minimumGrouping", numbers.minimumGroupingDigits);
	latin.set(locale, own);
	table.add("latn", locale, own);
}
for (const [system, locales] of systems)
	if (system !== "latn")
		// The runtime reads what a numbering system leaves out from the Latin one.
		for (const [locale, numbers] of locales)
			table.add(system, locale, new Map([...latin.get(locale)!, ...records(numbers)]), [
				"latn",
			]);
source.verify(digest);
const text = table.source("scripts/generate-intl-number-patterns.ts", digest);
writeFileSync(output, text);
console.log(JSON.stringify({ output, rows: table.size, bytes: Buffer.byteLength(text) }));
