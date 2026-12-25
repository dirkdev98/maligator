// Prints what the services other than DateTimeFormat and DisplayNames do with their options.
const print = (...values) => console.log(...values.map((value) => JSON.stringify(value)));
const text = (parts) =>
	parts.map(({ type, value, source }) => [type, value, source?.[0]].join(":"));

const scenarios = {
	ranges() {
		for (const [locale, options] of [
			["en", {}],
			["en", { style: "currency", currency: "USD" }],
			["en", { style: "currency", currency: "EUR", currencyDisplay: "name" }],
			["nl", { style: "unit", unit: "kilometer", unitDisplay: "long" }],
			["ja", { notation: "compact" }],
			["ar-EG", { style: "percent" }],
			["en", { signDisplay: "always" }],
			["de", { maximumFractionDigits: 0 }],
		]) {
			const format = new Intl.NumberFormat(locale, options);
			for (const [start, end] of [
				[1, 2],
				[2.9, 3.1],
				[-3, 5],
				[1000, 2000000],
				[1, Infinity],
				["9007199254740993", 9007199254740995n],
			])
				print(
					locale,
					options,
					format.formatRange(start, end),
					text(format.formatRangeToParts(start, end)),
				);
		}
		for (const range of [[NaN, 1], [1, NaN], [1], [undefined, 1]])
			try {
				print(new Intl.NumberFormat("en").formatRange(...range));
			} catch (error) {
				print(error.name);
			}
	},
	numbers() {
		for (const [locale, options] of [
			["ja", { notation: "compact" }],
			["de", { notation: "compact", compactDisplay: "long" }],
			// Its thousands have a pattern of their own for negative numbers.
			["sw", { notation: "compact" }],
			["nl", { notation: "compact", style: "currency", currency: "EUR" }],
			["en", { notation: "compact", useGrouping: "always" }],
			["ar", { style: "currency", currency: "EUR" }],
			["en", { style: "currency", currency: "USD", currencyDisplay: "name" }],
			["en", { numberingSystem: "arab" }],
			["en", { numberingSystem: "deva", style: "percent" }],
			["ar", { style: "unit", unit: "degree", unitDisplay: "narrow" }],
			["en-u-nu-arab", { notation: "scientific", signDisplay: "exceptZero" }],
		]) {
			const format = new Intl.NumberFormat(locale, options);
			for (const value of [0, 1, -1234.5, 999999, 12345678, 1e21, NaN])
				print(locale, options, format.format(value), text(format.formatToParts(value)));
		}
	},
	/** A BigInt has no largest value, but text above the largest number is infinite. */
	large() {
		for (const options of [
			{},
			{ style: "percent" },
			{ notation: "scientific" },
			{ maximumSignificantDigits: 3 },
			{ maximumFractionDigits: 100, minimumFractionDigits: 100 },
		]) {
			const format = new Intl.NumberFormat("en", options);
			for (const value of [10n ** 308n, 10n ** 309n + 5n, -(3n ** 2000n), "1e309"])
				print(options, format.format(value));
		}
		print((2n ** 1100n).toLocaleString("de"));
	},
	plurals() {
		for (const locale of ["en", "nl", "de", "ja", "ar", "fr"])
			for (const notation of ["standard", "scientific", "engineering", "compact"])
				for (const type of ["cardinal", "ordinal"]) {
					const rules = new Intl.PluralRules(locale, { type, notation });
					print(
						locale,
						notation,
						type,
						[0, 1, 1.5, 2, 11, 100, 1e6, 1200000, 1e9].map((value) =>
							rules.select(value),
						),
					);
				}
		const { notation, compactDisplay } = new Intl.PluralRules("nl", {
			notation: "compact",
			compactDisplay: "long",
		}).resolvedOptions();
		print(notation, compactDisplay);
		print(new Intl.PluralRules("de-u-nu-arab").resolvedOptions());
	},
	collation() {
		const words = [
			"Ärger",
			"arg",
			"Zoo",
			"a-b",
			"ab",
			"10",
			"2",
			"ångström",
			"ä",
			"A",
			"日本",
			"أب",
		];
		for (const [locale, options] of [
			["en", {}],
			["de", { collation: "phonebk" }],
			["de-u-co-phonebk", {}],
			["sv", {}],
			["da", {}],
			["zh-u-co-stroke", {}],
			["en", { numeric: true }],
			["en-u-kn", {}],
			["en-u-kn", { numeric: false }],
			["en", { caseFirst: "upper" }],
			["en-u-kf-upper", {}],
			["en", { ignorePunctuation: true }],
			["th", {}],
			["en", { sensitivity: "base" }],
			["ar-u-nu-latn", { sensitivity: "case" }],
		]) {
			const collator = new Intl.Collator(locale, options);
			const { locale: resolved, ...rest } = collator.resolvedOptions();
			print(locale, options, [...words].sort(collator.compare), rest);
			// The locale of a collation out of an option differs: ECMA-402 leaves it out.
			if (options.collation === undefined) print(resolved);
		}
		print(["a-b", "ab"].map((word) => new Intl.Collator("th").compare("ab", word)));
		try {
			print(new Intl.Collator("en", null));
		} catch (error) {
			print(error.name);
		}
	},
	segments() {
		const segmenter = new Intl.Segmenter("en-u-nu-arab", { granularity: "word" });
		print(segmenter.resolvedOptions());
		// The second word ends in a combining mark.
		print(
			[...segmenter.segment("Café cafe\u0301 3.14!")].map(({ segment, isWordLike }) => [
				segment,
				isWordLike,
			]),
		);
	},
	digits() {
		for (const locale of ["en-u-nu-arab", "ar-EG", "de"]) {
			print(
				new Intl.RelativeTimeFormat(locale).format(-1234.5, "day"),
				new Intl.DurationFormat(locale, { style: "long" }).format({ years: 1234567 }),
				new Intl.DurationFormat(locale, { style: "narrow" }).format({ hours: -2 }),
			);
			print(
				new Intl.ListFormat(locale).resolvedOptions().locale,
				new Intl.RelativeTimeFormat(locale).resolvedOptions(),
			);
		}
	},
	supported() {
		const uses = {
			// ECMA-402 lets `islamic` resolve to the tabular calendar, which V8 doesn't do.
			calendar: (calendar) =>
				(new Intl.DateTimeFormat("en", { calendar }).resolvedOptions().calendar ===
					"gregory") ===
				(calendar === "gregory"),
			collation: (collation) =>
				["en", "ar", "de", "es", "ja", "si", "zh"].find(
					(locale) =>
						new Intl.Collator(locale, { collation }).resolvedOptions().collation ===
						collation,
				),
			currency: (currency) =>
				new Intl.NumberFormat("en", {
					style: "currency",
					currency,
					maximumFractionDigits: 0,
				}).format(2),
			numberingSystem: (numberingSystem) =>
				new Intl.NumberFormat("en", { numberingSystem }).format(1234567.89),
			timeZone: (timeZone) =>
				new Intl.DateTimeFormat("en", { timeZone }).resolvedOptions().timeZone,
			unit: (unit) => new Intl.NumberFormat("en", { style: "unit", unit }).format(2),
		};
		for (const [key, use] of Object.entries(uses)) {
			// ICU4X has no data of these tailorings, for Lingala and for Korean initials.
			const values = Intl.supportedValuesOf(key).filter(
				(value) => value !== "phonetic" && value !== "searchjl",
			);
			print(
				key,
				values.map((value) => [value, use(value)]),
			);
		}
		try {
			Intl.supportedValuesOf("language");
		} catch (error) {
			print(error.name);
		}
	},
};
const scenario = process.env.INTL_SCENARIO;
if (scenario === undefined) print(Object.keys(scenarios));
else scenarios[scenario]();
