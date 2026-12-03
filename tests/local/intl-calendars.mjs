const available = Intl.supportedValuesOf("calendar");
const iran = new Intl.Locale("fa");
const preferred = ["persian", "gregory", "islamic", "islamic-civil", "islamic-tbla"];
if (
	iran.getCalendars().join() !==
	preferred.filter((calendar) => available.includes(calendar)).join()
)
	throw new Error(
		"Iranian calendar preferences must contain the available calendars in CLDR order",
	);
for (const [tag, options] of [
	["en"],
	["ja"],
	["th"],
	["en-u-sd-inka"],
	["en-JP-u-rg-thzzzz-sd-inka"],
	["th-u-ca-coptic"],
	["th", { calendar: "foobar" }],
	["en-u-ca-islamicc"],
	["en", { calendar: "ethiopic-amete-alem" }],
	["th-u-rg-uszzzz"],
	["th-u-rg-zzzzzz"],
]) {
	const locale = new Intl.Locale(tag, options);
	locale.getCalendars().pop();
	console.log(JSON.stringify([locale.calendar, locale.getCalendars()]));
}
// MakeLocaleRecord preserves the empty keyword. ICU in Node spells it "yes".
const empty = new Intl.Locale("en-u-ca");
const calendars = empty.getCalendars();
const nodeSpelling =
	process.argv.includes("--node-oracle") &&
	empty.calendar === "true" &&
	calendars[0] === "yes";
if (
	calendars.length !== 1 ||
	(!nodeSpelling && (empty.calendar !== "" || calendars[0] !== ""))
)
	throw new Error("The empty calendar restriction must be preserved");
