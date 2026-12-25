import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { basename, join } from "node:path";

/**
 * The CLDR release that Node.js 26 formats with. Tables of it make a service answer as
 * Node.js does, which ICU4X's data, of a later release, doesn't.
 */
export const CLDR_RELEASE = "48.2.0";

/** Reads an extracted `cldr-<release>-json-full.zip`, and digests what it has read. */
export class CldrSource {
	readonly #directory: string;
	readonly #digest = createHash("sha256");
	readonly #parents: Record<string, string>;
	readonly #likelySubtags: Record<string, string>;

	constructor(directory: string) {
		this.#directory = directory;
		this.#parents =
			this.supplemental<Record<"parentLocale", Record<string, string>>>(
				"parentLocales",
			).parentLocale;
		this.#likelySubtags = this.supplemental<Record<string, string>>("likelySubtags");
	}

	#read(file: string, name: string): string {
		const bytes = readFileSync(file);
		this.#digest.update(`${name}\0${bytes.length}\0`).update(bytes);
		return bytes.toString("utf8");
	}

	json(...path: ReadonlyArray<string>): unknown {
		return JSON.parse(this.#read(join(this.#directory, ...path), path.join("/")));
	}

	/** CLDR's own source of a file, for what the JSON data leaves out. */
	xml(file: string): string {
		return this.#read(file, basename(file));
	}

	/** The data under `name` of a supplemental file, which mostly has the same name. */
	supplemental<T>(name: string, file = name): T {
		const { supplemental } = this.json("cldr-core", "supplemental", `${file}.json`) as {
			supplemental: Record<string, T>;
		};
		return supplemental[name]!;
	}

	/** A file of a locale, such as `numbers` of `cldr-numbers-full`. */
	main<T>(component: string, locale: string, file: string): T {
		const { main } = this.json(
			`cldr-${component}-full`,
			"main",
			locale,
			`${file}.json`,
		) as {
			main: Record<string, T>;
		};
		return main[locale]!;
	}

	/** Fails when the files read so far are not those that `expected` digests. */
	verify(expected: string): void {
		const actual = this.#digest.digest("hex");
		if (actual !== expected) throw new Error(`CLDR source checksum mismatch: ${actual}`);
	}

	/** CLDR's `nonlikelyScript` rule: a language in another script than its own has no parent. */
	#hasOtherScript(locale: string): boolean {
		const [language, script, ...rest] = locale.split("-");
		return (
			rest.length === 0 &&
			script?.length === 4 &&
			this.#likelySubtags[language!]?.split("-")[1] !== script
		);
	}

	parent(locale: string): string | undefined {
		if (locale === "und") return undefined;
		const listed = this.#parents[locale];
		if (listed !== undefined) return listed;
		if (!locale.includes("-") || this.#hasOtherScript(locale)) return "und";
		return locale.slice(0, locale.lastIndexOf("-"));
	}

	/** The locale itself and what it falls back to. */
	ancestry(locale: string): Array<string> {
		const above = this.parent(locale);
		return above === undefined ? [locale] : [locale, ...this.ancestry(above)];
	}

	/** Parents first, as `RecordTable` needs them. */
	sortLocales(locales: Iterable<string>): Array<string> {
		return [...locales].sort(
			(a, b) => this.ancestry(a).length - this.ancestry(b).length || (a < b ? -1 : 1),
		);
	}
}

/**
 * Rows of text records by table and locale, each without the records that the runtime
 * finds in a locale that this one falls back to.
 */
export class RecordTable {
	readonly #source: CldrSource;
	readonly #stored = new Map<string, Map<string, string>>();
	readonly #rows: Array<
		[table: string, locale: string, above: string, records: Map<string, string>]
	> = [];

	constructor(source: CldrSource) {
		this.#source = source;
	}

	/**
	 * Adds the records of a locale. `others` are the tables that the runtime reads after
	 * those of `table`, for the same locale and its parents.
	 */
	add(
		table: string,
		locale: string,
		records: ReadonlyMap<string, string>,
		others: ReadonlyArray<string> = [],
	): void {
		const above = this.#source.ancestry(locale).slice(1);
		const inherited = new Map<string, string>();
		for (const row of [
			...above.map((parent) => `${table} ${parent}`),
			...others.flatMap((other) =>
				[locale, ...above].map((parent) => `${other} ${parent}`),
			),
		])
			for (const [key, value] of this.#stored.get(row) ?? [])
				if (!inherited.has(key)) inherited.set(key, value);
		const own = new Map<string, string>();
		for (const [key, value] of records)
			if ((inherited.get(key) ?? "") !== value) {
				if (/\n|"#/.test(value)) throw new Error(`Unsupported text: ${value}`);
				own.set(key, value);
			}
		// An empty record hides an inherited one that this locale doesn't have.
		for (const [key, value] of inherited)
			if (value !== "" && !records.has(key)) own.set(key, "");
		if (own.size === 0) return;
		this.#stored.set(`${table} ${locale}`, own);
		const parent = above.find((candidate) => this.#stored.has(`${table} ${candidate}`));
		this.#rows.push([table, locale, parent ?? "", own]);
	}

	/** The Rust source that `runtime/intl-data` writes the data files from. */
	source(generator: string, digest: string): string {
		return [
			`// Generated by ${generator}; do not edit.`,
			`// CLDR ${CLDR_RELEASE}; sources SHA256 ${digest}.`,
			"// Unicode-3.0; see runtime/vendor/cldr/LICENSE and THIRD_PARTY_NOTICES.md.",
			"use crate::source::Row;",
			"",
			"#[rustfmt::skip]",
			"pub(super) static ROWS: &[Row] = &[",
			...this.#rows.map(([table, locale, above, own]) => {
				const records = [...own]
					.sort(([a], [b]) => (a < b ? -1 : 1))
					.map(([key, value]) => `${key}\t${value}`)
					.join("\n");
				const hash = records.includes('"') ? "#" : "";
				return `("${table}", "${locale}", "${above}", r${hash}"${records}"${hash}),`;
			}),
			"];",
			"",
		].join("\n");
	}

	get size(): number {
		return this.#rows.length;
	}
}
