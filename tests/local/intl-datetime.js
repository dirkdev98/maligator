const collect = globalThis.__mal_collect_garbage ?? globalThis.gc ?? (() => {});
const scenario = process.env.DATETIME_SCENARIO;
const rows = [];
const epoch = Date.UTC(2023, 10, 14, 13, 45, 6);
function parts(formatter, value) {
	const result = formatter.formatToParts(value);
	if (result.map((part) => part.value).join("") !== formatter.format(value))
		throw new Error("date parts must reconstruct formatted text");
	return result;
}
if (scenario === "styles") {
	for (const locale of ["en-US", "de-DE", "fr-FR", "ja-JP", "ar-EG", "fa-IR"])
		for (const options of [
			{ dateStyle: "medium" },
			{ dateStyle: "short" },
			{ timeStyle: "medium" },
			{ timeStyle: "short" },
			{ dateStyle: "medium", timeStyle: "medium" },
		]) {
			rows.push([
				locale,
				options,
				parts(new Intl.DateTimeFormat(locale, options), epoch),
			]);
		}
} else if (scenario === "canonical_options") {
	const locale = "en-US-u-nu-arab";
	const upper = new Intl.DateTimeFormat(locale, {
		numberingSystem: "MATHBOLD",
		dateStyle: "medium",
	});
	const lower = new Intl.DateTimeFormat(locale, {
		numberingSystem: "mathbold",
		dateStyle: "medium",
	});
	// Explicit Unicode option values follow CanonicalizeUValue.
	if (
		upper.resolvedOptions().numberingSystem !== "mathbold" ||
		JSON.stringify(parts(upper, epoch)) !== JSON.stringify(parts(lower, epoch))
	)
		throw new Error("numbering option was not canonicalized");
	rows.push("ok");
} else if (scenario === "locale_methods") {
	for (const [method, locale, options] of [
		["toLocaleDateString", "en-US", { dateStyle: "medium" }],
		["toLocaleDateString", "en-US-u-ca-chinese-nu-arab", { dateStyle: "medium" }],
		[
			"toLocaleDateString",
			"en-US-u-ca-buddhist-nu-arab",
			{ calendar: "gregory", numberingSystem: "mathbold", dateStyle: "medium" },
		],
		["toLocaleTimeString", "ar-EG", { timeStyle: "short" }],
		[
			"toLocaleString",
			"en-US-u-ca-chinese-nu-arab",
			{
				calendar: "gregory",
				numberingSystem: "latn",
				dateStyle: "medium",
				timeStyle: "medium",
			},
		],
	]) {
		const actual = new Date(epoch)[method](locale, options);
		const expected = new Intl.DateTimeFormat(locale, options).format(epoch);
		rows.push([method, actual === expected]);
	}
} else if (scenario === "time_zones") {
	for (const timeZone of ["+0545", "-00", "eUrOpE/AmStErDaM", "America/New_York"]) {
		const options = { timeZone, timeStyle: "short" };
		const formatter = new Intl.DateTimeFormat("en-US", options);
		rows.push(formatter.resolvedOptions().timeZone);
		for (const timestamp of [Date.UTC(2025, 0, 1, 21), Date.UTC(2025, 6, 1, 21)]) {
			rows.push(parts(formatter, timestamp).filter((part) => part.type !== "literal"));
			rows.push(
				new Date(timestamp).toLocaleTimeString("en-US", options) ===
					formatter.format(timestamp),
			);
		}
	}
} else if (scenario === "time_zone_ascii_offset") {
	// Node 26.13 accepts U+2212 and reports "-05:00". UTCOffset uses an ASCII sign.
	try {
		rows.push(
			new Intl.DateTimeFormat("en-US", { timeZone: "\u221205" }).resolvedOptions()
				.timeZone,
		);
	} catch (error) {
		rows.push(error.name);
	}
} else if (scenario === "locale_protocol") {
	const events = [];
	const result = new Date(epoch).toLocaleDateString("en-US-u-ca-buddhist-nu-arab", {
		get calendar() {
			events.push("calendar");
			collect();
			return {
				toString() {
					events.push("calendar string");
					collect();
					return "gregory";
				},
			};
		},
		get numberingSystem() {
			events.push("numberingSystem");
			collect();
			return {
				toString() {
					events.push("numbering string");
					collect();
					return "latn";
				},
			};
		},
		get dateStyle() {
			events.push("dateStyle");
			collect();
			return "medium";
		},
	});
	rows.push([events, result]);
} else if (scenario === "locale_invalid") {
	for (const [method, options] of [
		["toLocaleDateString", { timeStyle: "short" }],
		["toLocaleTimeString", { dateStyle: "medium" }],
	]) {
		try {
			new Date(epoch)[method]("en", options);
			throw new Error("incompatible style accepted");
		} catch (error) {
			rows.push(error.name);
		}
	}
	rows.push(
		new Date(NaN).toLocaleDateString("en", {
			get calendar() {
				throw new Error("invalid Date must bypass options");
			},
		}),
	);
} else if (scenario === "options") {
	const locale = "en-US-u-ca-buddhist-nu-arab";
	for (const options of [
		{ calendar: "gregory", numberingSystem: "latn" },
		{ calendar: "CHINESE", numberingSystem: "mathbold" },
		{ calendar: "foobar", numberingSystem: "foobar" },
		{ calendar: "abc" + "-abc".repeat(80), numberingSystem: "abc" + "-abc".repeat(80) },
	]) {
		const formatter = new Intl.DateTimeFormat(locale, {
			...options,
			dateStyle: "medium",
		});
		const result = formatter.resolvedOptions();
		rows.push([result.calendar, result.numberingSystem, parts(formatter, epoch)]);
	}
} else if (scenario === "option_coercion") {
	const events = [];
	const formatter = new Intl.DateTimeFormat("en-US-u-ca-buddhist-nu-arab", {
		get calendar() {
			events.push("calendar");
			collect();
			return {
				toString() {
					events.push("calendar string");
					collect();
					return "gregory";
				},
			};
		},
		get numberingSystem() {
			events.push("numberingSystem");
			collect();
			return {
				toString() {
					events.push("numbering string");
					collect();
					return "latn";
				},
			};
		},
		get dateStyle() {
			events.push("dateStyle");
			collect();
			return "medium";
		},
	});
	rows.push([events, parts(formatter, epoch)]);
} else if (scenario === "invalid_options") {
	for (const options of [
		null,
		{ calendar: "" },
		{ calendar: "ab" },
		{ calendar: "abc_def" },
		{ numberingSystem: "ab" },
		{ calendar: Symbol() },
		{ numberingSystem: Symbol() },
	]) {
		try {
			new Intl.DateTimeFormat("en-US", options);
			throw new Error("invalid date options accepted");
		} catch (error) {
			rows.push(error.name);
		}
	}
} else if (scenario === "resolved") {
	for (const locale of [
		"en-US",
		"fa-IR",
		"ja-JP-u-ca-japanese",
		"en-US-u-ca-buddhist",
		"en-US-u-nu-mathbold",
		"ar-EG-u-nu-latn",
	]) {
		const result = new Intl.DateTimeFormat(locale, {
			dateStyle: "medium",
		}).resolvedOptions();
		rows.push([result.calendar, result.numberingSystem]);
	}
} else if (scenario === "calendars") {
	for (const locale of [
		"en-US-u-ca-buddhist",
		"ja-JP-u-ca-japanese",
		"ar-EG-u-nu-arab",
		"en-US-u-nu-mathbold",
	]) {
		const formatter = new Intl.DateTimeFormat(locale, { dateStyle: "medium" });
		rows.push([locale, parts(formatter, epoch)]);
	}
} else if (scenario === "clipping") {
	const formatter = new Intl.DateTimeFormat("en-US", { dateStyle: "medium" });
	for (const value of [-1.9, -0.9, 0, 0.9, 1.9, -8640000000000000, 8640000000000000])
		rows.push([String(value), parts(formatter, value)]);
} else if (scenario === "invalid") {
	const formatter = new Intl.DateTimeFormat("en-US", { dateStyle: "medium" });
	for (const value of [
		NaN,
		Infinity,
		-Infinity,
		8640000000000001,
		-8640000000000001,
		1n,
		Symbol(),
	]) {
		try {
			formatter.formatToParts(value);
			throw new Error("invalid date accepted");
		} catch (error) {
			rows.push(error.name);
		}
	}
} else if (scenario === "brand") {
	const method = Intl.DateTimeFormat.prototype.formatToParts;
	if (typeof method !== "function") throw new Error("date parts method is missing");
	let reads = 0;
	const input = {
		valueOf() {
			reads++;
			return epoch;
		},
	};
	for (const receiver of [
		undefined,
		null,
		{},
		new Date(),
		Intl.DateTimeFormat.prototype,
	]) {
		try {
			method.call(receiver, input);
			throw new Error("incompatible receiver accepted");
		} catch (error) {
			rows.push([error.name, reads]);
		}
	}
} else if (scenario === "coercion") {
	let formatter = new Intl.DateTimeFormat("en-US", { dateStyle: "medium" });
	const method = formatter.formatToParts;
	let reads = 0;
	const result = method.call(formatter, {
		[Symbol.toPrimitive](hint) {
			if (hint !== "number") throw new Error("wrong date coercion hint");
			reads++;
			formatter = null;
			collect();
			return epoch;
		},
	});
	rows.push([reads, result]);
	let owner = new Intl.DateTimeFormat("en-US", { dateStyle: "medium" });
	const bound = owner.format;
	owner = null;
	collect();
	rows.push(
		bound({
			valueOf() {
				collect();
				return epoch;
			},
		}),
	);
} else if (scenario === "day_period_range") {
	const formatter = new Intl.DateTimeFormat("en", { dayPeriod: "long", timeZone: "UTC" });
	for (const [first, last] of [
		[8, 15],
		[15, 18],
		[8, 9],
	]) {
		const start = Date.UTC(2024, 0, 1, first);
		const end = Date.UTC(2024, 0, 1, last);
		const startText = formatter.format(start);
		const endText = formatter.format(end);
		const range = formatter.formatRangeToParts(start, end);
		if (range.map(({ value }) => value).join("") !== formatter.formatRange(start, end)) {
			throw new Error("range parts must reconstruct formatted text");
		}
		const periods = range
			.filter(({ type }) => type === "dayPeriod")
			.map(({ value, source }) => [value, source]);
		const shared = first === 8 && last === 9;
		const expected = shared
			? [[startText, "shared"]]
			: [
					[startText, "startRange"],
					[endText, "endRange"],
				];
		if (
			(startText === endText) !== shared ||
			JSON.stringify(periods) !== JSON.stringify(expected)
		) {
			throw new Error("day period sources for " + first + "–" + last);
		}
	}
	rows.push("ok");
} else if (scenario === "range_coercion") {
	const formatter = new Intl.DateTimeFormat("en-US", { dateStyle: "medium" });
	for (const method of ["formatRange", "formatRangeToParts"]) {
		const events = [];
		const marker = new Error("end conversion");
		try {
			formatter[method](
				{
					valueOf() {
						events.push("start");
						collect();
						return NaN;
					},
				},
				{
					valueOf() {
						events.push("end");
						collect();
						throw marker;
					},
				},
			);
		} catch (error) {
			rows.push([events, error === marker]);
		}
	}
} else if (scenario === "read_order") {
	const values = { hour: "numeric", fractionalSecondDigits: 2, formatMatcher: "basic" };
	const reads = [];
	const options = new Proxy(values, {
		get(target, name) {
			reads.push(name);
			collect();
			return target[name];
		},
	});
	rows.push(new Intl.DateTimeFormat("en", options).format(epoch), reads.splice(0));
	rows.push(new Date(epoch).toLocaleTimeString("en", options), reads);
} else if (scenario === "option_errors") {
	for (const options of [
		{ weekday: "numeric" },
		{ era: "2-digit" },
		{ year: "long" },
		{ month: "full" },
		{ day: "short" },
		{ dayPeriod: "numeric" },
		{ hour: "" },
		{ fractionalSecondDigits: 0 },
		{ fractionalSecondDigits: 4 },
		{ timeZoneName: "narrow" },
		{ hourCycle: "h25" },
		{ hour12: "false" },
		{ localeMatcher: "best" },
		{ formatMatcher: "best" },
		{ dateStyle: "numeric" },
		{ timeZone: "Europe/Nowhere" },
		{ dateStyle: "short", year: "numeric" },
		{ timeStyle: "short", fractionalSecondDigits: 3 },
		{ timeStyle: "short", weekday: "invalid" },
		{ dateStyle: "short", hour12: true },
	]) {
		try {
			rows.push(new Intl.DateTimeFormat("en", options).resolvedOptions());
		} catch (error) {
			rows.push([options, error.name]);
		}
	}
} else if (scenario === "date_methods") {
	const methods = ["toLocaleString", "toLocaleDateString", "toLocaleTimeString"];
	for (const locale of ["en-GB", "ja"])
		for (const options of [
			undefined,
			{},
			{ weekday: "short" },
			{ month: "long" },
			{ hour: "numeric" },
			{ year: "2-digit", minute: "numeric" },
			{ era: "short" },
			{ timeZoneName: "short" },
			{ hour12: true },
		])
			for (const method of methods)
				rows.push([method, options, new Date(epoch)[method](locale, options)]);
} else if (scenario === "locale_keys") {
	for (const [locale, options] of [
		["en-u-ca-buddhist-hc-h23-nu-thai", { hour: "numeric" }],
		["en-u-ca-buddhist-hc-h23-nu-thai", { calendar: "gregory", hour: "numeric" }],
		["en-u-ca-buddhist-nu-thai", { calendar: "buddhist", numberingSystem: "latn" }],
		["en-u-hc-h23", { hour: "numeric", hour12: true }],
		["en-u-hc-h23", { hour: "numeric", hourCycle: "h11" }],
		["en-u-hc-h23", {}],
		["ja-u-hc-h12", { timeStyle: "short", hour12: false }],
		["en-u-ca-foo-hc-h25-nu-foo", { hour: "numeric" }],
		["en-u-nu-native", {}],
	]) {
		const formatter = new Intl.DateTimeFormat(locale, options);
		rows.push([formatter.resolvedOptions(), formatter.format(epoch)]);
	}
} else if (scenario === "temporal") {
	const zoned =
		Temporal.Instant.fromEpochMilliseconds(epoch).toZonedDateTimeISO("Asia/Tokyo");
	const values = {
		instant: zoned.toInstant(),
		date: zoned.toPlainDate(),
		dateTime: zoned.toPlainDateTime(),
		time: zoned.toPlainTime(),
		yearMonth: zoned.toPlainDate().withCalendar("gregory").toPlainYearMonth(),
		monthDay: zoned.toPlainDate().withCalendar("gregory").toPlainMonthDay(),
	};
	const all = {
		weekday: "short",
		era: "short",
		year: "numeric",
		month: "short",
		day: "numeric",
		hour: "numeric",
		minute: "numeric",
		timeZoneName: "short",
	};
	const outcome = (run) => {
		try {
			return run();
		} catch (error) {
			return error.name;
		}
	};
	for (const options of [
		{},
		all,
		{ dateStyle: "full" },
		{ timeStyle: "long" },
		{ dateStyle: "long", timeStyle: "short" },
		{ year: "numeric" },
		{ hour: "numeric" },
		{ timeZoneName: "short" },
		{ hour: "numeric", hour12: true },
	]) {
		const formatter = new Intl.DateTimeFormat("en-GB", { timeZone: "UTC", ...options });
		for (const [name, value] of Object.entries(values))
			rows.push([
				name,
				options,
				outcome(() => parts(formatter, value)),
				outcome(() => value.toLocaleString("en-GB", options)),
			]);
		rows.push(outcome(() => zoned.toLocaleString("en-GB", options)));
	}
	rows.push(outcome(() => new Intl.DateTimeFormat("en").format(zoned)));
	rows.push(outcome(() => zoned.toLocaleString("en", { timeZone: "UTC" })));
	rows.push(outcome(() => values.date.toLocaleString("en", { timeZone: "UTC" })));
	for (const calendar of ["iso8601", "gregory", "buddhist"]) {
		const date = Temporal.PlainDate.from("2026-03-09").withCalendar(calendar);
		for (const value of [date, date.toPlainYearMonth(), date.toPlainMonthDay()])
			for (const locale of ["en", "th", "en-u-ca-iso8601"])
				rows.push([calendar, locale, outcome(() => value.toLocaleString(locale))]);
		const inZone = date.toZonedDateTime("UTC");
		rows.push(outcome(() => inZone.toLocaleString("en")));
	}
	for (const timeZone of ["+00:00", "-01:00"])
		for (const timeZoneName of ["short", "longGeneric", "longOffset"])
			rows.push(
				values.instant
					.toZonedDateTimeISO(timeZone)
					.toLocaleString("en", { timeZoneName }),
			);
	const milliseconds = new Intl.DateTimeFormat("en", {
		year: "numeric",
		second: "numeric",
		fractionalSecondDigits: 3,
	});
	rows.push(milliseconds.format(Temporal.PlainDateTime.from("1969-12-31T23:59:59.9999")));
} else if (scenario === "hour12_alone") {
	const formatter = new Intl.DateTimeFormat("ja-u-hc-h12", { hour12: true });
	const time = Temporal.PlainTime.from("13:45:06");
	rows.push(formatter.resolvedOptions().locale, formatter.format(time));
	rows.push(time.toLocaleString("en-GB", { hour12: true }));
	rows.push(time.toLocaleString("en-US", { hourCycle: "h23" }));
} else if (scenario === "own_limits") {
	const first = Temporal.PlainDate.from("-271821-04-19");
	const last = Temporal.PlainDateTime.from("+275760-09-13T23:59");
	rows.push(first.toLocaleString("en"), last.toLocaleString("en"));
} else if (scenario === "zone_links") {
	for (const timeZone of ["gmt", "Etc/UTC", "asia/calcutta", "US/Eastern"])
		rows.push(new Intl.DateTimeFormat("en", { timeZone }).resolvedOptions().timeZone);
} else if (scenario === "temporal_hour_width") {
	const zoned = Temporal.ZonedDateTime.from("2024-03-05T02:30:00[UTC]");
	for (const locale of ["nl", "de", "pl", "en-GB", "it", "en-US", "es", "ja"])
		for (const options of [
			undefined,
			{ hour: "numeric", minute: "numeric" },
			{ hour: "2-digit" },
			{ hour: "2-digit", minute: "2-digit" },
		])
			rows.push([
				locale,
				zoned.toLocaleString(locale, options),
				zoned.toPlainTime().toLocaleString(locale, options),
			]);
	rows.push(zoned.toInstant().toLocaleString("nl", { timeZoneName: "short" }));
	rows.push(zoned.toLocaleString("en-US", { hour: "2-digit", timeZoneName: "short" }));
} else if (scenario === "temporal_range") {
	const formatter = new Intl.DateTimeFormat("en-GB", { timeZone: "UTC" });
	const ends = {
		date: ["2026-03-09", "2026-03-11"].map((text) => Temporal.PlainDate.from(text)),
		time: ["09:00", "17:30"].map((text) => Temporal.PlainTime.from(text)),
		yearMonth: [2026, 2027].map((year) =>
			Temporal.PlainYearMonth.from({ year, month: 3, calendar: "gregory" }),
		),
		instant: [0, 1e9].map((value) => Temporal.Instant.fromEpochMilliseconds(value)),
		number: [0, 1e9],
		zoned: [0, 1e9].map((value) =>
			Temporal.Instant.fromEpochMilliseconds(value).toZonedDateTimeISO("UTC"),
		),
		mixed: [Temporal.PlainDate.from("2026-03-09"), 0],
		missing: [0, undefined],
		reversed: [1e9, 0],
	};
	for (const [name, [start, end]] of Object.entries(ends))
		try {
			rows.push([name, formatter.formatRangeToParts(start, end)]);
			rows.push(formatter.formatRange(start, end));
		} catch (error) {
			rows.push([name, error.name]);
		}
} else if (scenario === "temporal_duration") {
	const duration = Temporal.Duration.from({ hours: 1, minutes: 30, seconds: 5 });
	for (const [locale, options] of [
		["en"],
		["nl", { style: "long" }],
		["de", { style: "digital" }],
	])
		rows.push(
			duration.toLocaleString(locale, options),
			duration.toLocaleString(locale, options) ===
				new Intl.DurationFormat(locale, options).format(duration),
		);
	try {
		duration.toLocaleString("en", { style: "invalid" });
	} catch (error) {
		rows.push(error.name);
	}
} else {
	throw new Error("unknown date-time scenario");
}
console.log(JSON.stringify(rows));
