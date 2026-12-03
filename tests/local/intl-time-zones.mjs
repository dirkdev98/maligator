// V8's ICU exposes older spellings in these territories. Only normalize the
// Node oracle, so returning a Link instead of its primary name fails parity.
const aliases = process.argv.includes("--node-oracle")
	? {
			"Asia/Calcutta": "Asia/Kolkata",
			"Europe/Kiev": "Europe/Kyiv",
			"America/Indianapolis": "America/Indiana/Indianapolis",
			"America/Louisville": "America/Kentucky/Louisville",
		}
	: undefined;
for (const tag of [
	"en",
	"en-ZZ",
	"en-IN",
	"en-UA",
	"en-US",
	"en-GB-u-rg-inzzzz",
	"fr-GP",
]) {
	const locale = new Intl.Locale(tag);
	locale.getTimeZones()?.pop();
	const zones = locale.getTimeZones();
	console.log(
		tag,
		aliases && zones
			? zones
					.map((zone) => aliases[zone] ?? zone)
					.sort()
					.join()
			: zones?.join(),
	);
}
