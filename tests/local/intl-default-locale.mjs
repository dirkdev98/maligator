const services = {
	Collator: undefined,
	DateTimeFormat: undefined,
	DisplayNames: { type: "region" },
	DurationFormat: undefined,
	ListFormat: undefined,
	NumberFormat: undefined,
	PluralRules: undefined,
	RelativeTimeFormat: undefined,
	Segmenter: undefined,
};
const locales = Object.entries(services).map(
	([name, options]) => new Intl[name](undefined, options).resolvedOptions().locale,
);
const date = new Date(Date.UTC(2026, 2, 9, 9, 5));
console.log(
	JSON.stringify([
		[...new Set(locales)],
		date.toLocaleDateString(undefined, { timeZone: "UTC", dateStyle: "long" }),
		date.toLocaleTimeString([], { timeZone: "UTC" }),
		(1234.5).toLocaleString(),
	]),
);
