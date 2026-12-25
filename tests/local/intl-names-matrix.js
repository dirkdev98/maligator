// Prints how DisplayNames names codes for a matrix of options, as a JSON object of
// answers by locale, options and code. A code without a name has the answer null.
const LOCALES = [
	"en",
	"en-GB",
	"nl",
	"de",
	"de-CH",
	"fr",
	"ja",
	"zh",
	"zh-Hant",
	"zh-HK",
	"ar",
	"ar-EG",
	"th",
	"fa",
	"ko",
	"pt-BR",
	"pt-PT",
	"sr-Latn",
	"ta",
	"tr",
];
const CODES = {
	language: [
		"en",
		"en-US",
		"en-GB",
		"en-NL",
		"nl",
		"nl-BE",
		"de-AT",
		"de-CH",
		"fr-CA",
		"pt-BR",
		"es-419",
		"zh",
		"zh-Hans",
		"zh-Hant",
		"zh-Hant-HK",
		"zh-Latn",
		"yue",
		"sr-Latn-RS",
		"uz-Arab-AF",
		"ku",
		"fa-AF",
		"ro-MD",
		"ar-001",
		"ca-valencia",
		"de-DE-1996",
		"en-Latn-GB-scouse",
		"tlh",
		"mul",
		"nv-Xxxx-ZZ",
		"xyz",
	],
	region: [
		"US",
		"GB",
		"NL",
		"CZ",
		"MK",
		"CI",
		"HK",
		"PS",
		"BA",
		"UN",
		"EU",
		"001",
		"150",
		"419",
		"XK",
		"AC",
		"ZZ",
		"QX",
	],
	script: [
		"Latn",
		"Cyrl",
		"Arab",
		"Aran",
		"Hans",
		"Hant",
		"Jpan",
		"Zsye",
		"Zzzz",
		"Qaaa",
		"Xxxx",
	],
	currency: [
		"USD",
		"EUR",
		"JPY",
		"GBP",
		"CNY",
		"TWD",
		"BRL",
		"INR",
		"IRR",
		"XAF",
		"DEM",
		"XXX",
		"QQQ",
	],
	calendar: [
		"gregory",
		"buddhist",
		"chinese",
		"ethiopic",
		"ethioaa",
		"islamic",
		"islamic-civil",
		"islamic-umalqura",
		"iso8601",
		"japanese",
		"roc",
		"foo",
	],
	dateTimeField: [
		"era",
		"year",
		"quarter",
		"month",
		"weekOfYear",
		"weekday",
		"day",
		"dayPeriod",
		"hour",
		"minute",
		"second",
		"timeZoneName",
	],
};

const answers = {};
function name(locale, options, codes) {
	const names = new Intl.DisplayNames(locale, options);
	const byOptions = (answers[locale] ??= {});
	byOptions[JSON.stringify(options)] = Object.fromEntries([
		...codes.map((code) => [code, names.of(code) ?? null]),
		["resolved", JSON.stringify(names.resolvedOptions())],
	]);
}
for (const locale of LOCALES)
	for (const [type, codes] of Object.entries(CODES))
		for (const style of ["long", "short", "narrow"]) {
			const options = { type, style, fallback: "none" };
			name(locale, options, codes);
			if (type === "language")
				name(locale, { ...options, languageDisplay: "standard" }, codes);
		}
// A code instead of a name, and codes in other spellings.
for (const [type, codes] of Object.entries({
	language: ["xyz", "xyz-NL", "nl-Xxxx", "NL-be", "iw", "sh", "zh-tw"],
	region: ["QX", "us", "BU"],
	script: ["Xxxx", "latn"],
	currency: ["QQQ", "eur"],
	calendar: ["foo", "GREGORY", "islamicc"],
}))
	name("nl", { type }, codes);
console.log(JSON.stringify(answers));
