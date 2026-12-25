// Prints how DateTimeFormat writes dates and ranges for a matrix of options, as a JSON
// object of answers by locale, options and moment. A field is `{type:value}`, and in a range `«` starts the parts
// of its start, `»` those of its end, and `·` those that both share.
const LOCALES = [
	"en-US",
	"en-GB",
	"nl",
	"de",
	"fr",
	"ja",
	"zh",
	"ar",
	"th",
	"fa",
	"ko",
	"pt-BR",
];
const names = ["short", "long", "narrow"];
const numbers = ["numeric", "2-digit"];
const FIELDS = {
	weekday: names,
	era: names,
	year: numbers,
	month: [...numbers, ...names],
	day: numbers,
	dayPeriod: names,
	hour: numbers,
	minute: numbers,
	second: numbers,
	fractionalSecondDigits: [1, 2, 3],
	timeZoneName: [
		"short",
		"long",
		"shortOffset",
		"longOffset",
		"shortGeneric",
		"longGeneric",
	],
};
const date = { year: "numeric", month: "numeric", day: "numeric" };
const time = { hour: "numeric", minute: "numeric" };
const COMBINATIONS = [
	{},
	{ year: "2-digit", month: "2-digit", day: "2-digit" },
	{ year: "numeric", month: "2-digit", day: "2-digit" },
	{ year: "2-digit", month: "numeric" },
	{ year: "numeric", month: "long" },
	{ month: "short", day: "numeric" },
	{ month: "long", day: "2-digit" },
	{ month: "narrow", day: "numeric" },
	{ weekday: "short", day: "numeric" },
	{ weekday: "short", ...date },
	{ weekday: "long", month: "short", day: "numeric" },
	{ weekday: "long", year: "numeric", month: "long", day: "numeric" },
	{ era: "short", ...date },
	{ era: "long", year: "numeric" },
	{ hour: "2-digit", minute: "2-digit" },
	{ hour: "numeric", hour12: true },
	{ hour: "numeric", hour12: false },
	{ ...time, hourCycle: "h11" },
	{ ...time, hourCycle: "h24" },
	{ ...time, dayPeriod: "short" },
	{ ...time, dayPeriod: "long", hour12: true },
	{ ...time, second: "2-digit", fractionalSecondDigits: 3 },
	{ minute: "2-digit", second: "2-digit" },
	{ ...time, timeZoneName: "short" },
	{ weekday: "short", hour: "numeric" },
	{ ...date, ...time },
	{ ...date, month: "long", ...time, second: "numeric", timeZoneName: "long" },
];
const STYLES = ["full", "long", "medium", "short"];
const RANGED = [
	{},
	{ weekday: "short", month: "short", day: "numeric" },
	{ year: "numeric", month: "long" },
	{ era: "short", ...date },
	time,
	{ ...time, hour12: true, timeZoneName: "short" },
	{ minute: "numeric", second: "numeric", fractionalSecondDigits: 1 },
	{ ...date, ...time },
	{ dateStyle: "medium" },
	{ dateStyle: "full", timeStyle: "short" },
	{ timeStyle: "medium" },
];
/** What the ranges start with, and by the largest field that differs what they end with. */
const start = "2026-03-09T09:05:03.042Z";
const ENDS = {
	fraction: "2026-03-09T09:05:03.942Z",
	second: "2026-03-09T09:05:09.042Z",
	minute: "2026-03-09T09:45:03.042Z",
	hour: "2026-03-09T11:05:03.042Z",
	afternoon: "2026-03-09T17:05:03.042Z",
	day: "2026-03-11T09:05:03.042Z",
	month: "2026-04-10T09:05:03.042Z",
	year: "2027-03-09T09:05:03.042Z",
};

const answers = {};
function answer(locale, options, moment, text) {
	const byOptions = (answers[locale] ??= {});
	(byOptions[JSON.stringify(options)] ??= {})[moment] = text;
}
function show(parts) {
	let text = "";
	let source;
	for (const part of parts) {
		if (part.source !== source) {
			text += { startRange: "«", endRange: "»", shared: "·" }[part.source];
			source = part.source;
		}
		text += part.type === "literal" ? part.value : `{${part.type}:${part.value}}`;
	}
	return text;
}
function check(parts, text) {
	if (parts.map((part) => part.value).join("") !== text)
		throw new Error(`the parts of ${text} don't add up to it`);
}
function format(locale, options, moment, name = moment) {
	const formatter = new Intl.DateTimeFormat(locale, { timeZone: "UTC", ...options });
	const parts = formatter.formatToParts(new Date(moment));
	check(parts, formatter.format(new Date(moment)));
	answer(locale, options, name, show(parts));
}
function range(locale, options, from, to, name = `${from}/${to}`) {
	const formatter = new Intl.DateTimeFormat(locale, { timeZone: "UTC", ...options });
	const ends = [new Date(from), new Date(to)];
	const parts = formatter.formatRangeToParts(...ends);
	check(parts, formatter.formatRange(...ends));
	answer(locale, options, name, show(parts));
}
function resolve(locale, options) {
	const formatter = new Intl.DateTimeFormat(locale, { timeZone: "UTC", ...options });
	const resolved = Object.entries(formatter.resolvedOptions());
	const text = resolved.map(([name, value]) => `${name}: ${value}`).join(", ");
	answer(locale, options, "resolved", text);
}

for (const locale of LOCALES) {
	for (const [field, values] of Object.entries(FIELDS))
		for (const value of values) format(locale, { [field]: value }, start, "start");
	for (const options of COMBINATIONS) {
		format(locale, options, start, "start");
		resolve(locale, options);
	}
	for (const dateStyle of STYLES) format(locale, { dateStyle }, start, "start");
	for (const timeStyle of STYLES) format(locale, { timeStyle }, start, "start");
	for (const style of STYLES)
		format(locale, { dateStyle: style, timeStyle: style }, start, "start");
	for (const options of RANGED)
		for (const [name, end] of Object.entries(ENDS))
			range(locale, options, start, end, `to ${name}`);
	resolve(locale, { dateStyle: "long", timeStyle: "short" });
	// Noon, midnight and the parts of the day, which languages divide differently.
	for (const hour of ["00", "02", "05", "10", "12", "14", "17", "20", "23"])
		format(
			locale,
			{ hour: "numeric", hour12: true, dayPeriod: "long" },
			`2026-03-09T${hour}:00Z`,
		);
	for (const hourCycle of ["h11", "h12", "h23", "h24"])
		format(locale, { ...date, ...time, hourCycle }, "2026-03-09T00:30Z");
	range(locale, { ...time, hourCycle: "h24" }, "2026-03-09T00:30Z", "2026-03-10T00:45Z");
	// Before year 1, and before the Gregorian calendar.
	format(locale, { ...date, era: "short" }, "-000043-03-15T00:00Z");
	format(locale, { dateStyle: "long" }, "1500-02-28T00:00Z");
	range(locale, {}, "-000043-03-15T00:00Z", "0014-08-19T00:00Z");
}

// The clocks of a zone go forward, and back over the same hour.
for (const [timeZone, moments] of Object.entries({
	"Europe/Amsterdam": ["2026-03-29T00:59Z", "2026-03-29T01:00Z", "2026-10-25T00:30Z"],
	"America/New_York": ["2026-03-08T06:59Z", "2026-03-08T07:00Z", "2026-11-01T06:30Z"],
	"Australia/Lord_Howe": ["2026-04-04T14:59Z", "2026-04-04T15:00Z"],
	"Asia/Kolkata": ["1941-10-01T00:00Z", "2026-01-01T00:00Z"],
	"+05:45": ["2026-01-01T00:00Z"],
}))
	for (const locale of ["en-GB", "nl"]) {
		for (const moment of moments)
			for (const timeZoneName of ["short", "longOffset", "longGeneric"])
				format(locale, { timeZone, ...date, ...time, timeZoneName }, moment);
		range(
			locale,
			{ timeZone, ...time, timeZoneName: "short" },
			moments[0],
			moments.at(-1),
		);
	}

for (const locale of [
	"en-u-ca-buddhist",
	"zh-u-ca-chinese",
	"en-u-ca-chinese",
	"he-u-ca-hebrew",
	"he-u-ca-hebrew-nu-hebr",
	"ar-SA-u-ca-islamic-umalqura",
	"en-u-ca-indian",
	"ja-u-ca-japanese",
	"en-u-ca-persian-nu-arab",
	"zh-TW-u-ca-roc",
	"en-u-ca-iso8601",
	"en-u-ca-ethiopic",
	"am-u-ca-ethioaa",
	"ar-EG-u-ca-coptic",
	"ko-u-ca-dangi",
]) {
	for (const dateStyle of STYLES) format(locale, { dateStyle }, start, "start");
	for (const options of [
		{},
		{ month: "long", day: "numeric" },
		{ era: "short", ...date, month: "short" },
	])
		format(locale, options, start, "start");
	// A leap month in the Chinese and the Hebrew calendar.
	format(locale, { dateStyle: "long" }, "2023-04-10T00:00Z");
	format(locale, { dateStyle: "long" }, "2024-02-20T00:00Z");
	range(locale, { dateStyle: "medium" }, start, ENDS.month, "to month");
	resolve(locale, {});
}
console.log(JSON.stringify(answers));
