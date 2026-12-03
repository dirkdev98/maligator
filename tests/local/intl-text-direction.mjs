const node = process.argv.includes("--node-oracle");
for (const tag of [
	"AbCdE-Hebr-UK-u-co-phonebk",
	"ABCDEF",
	"abcdefg-Latn",
	"abcdefgh-t-abcdefg-us",
]) {
	const locale = new Intl.Locale(tag);
	console.log(
		String(locale),
		locale.baseName,
		locale.language,
		String(locale.maximize()),
		String(locale.minimize()),
	);
}
console.log(String(new Intl.Locale("en-GB", { language: "AbCdEfGh" })));
console.log(
	Intl.ListFormat.supportedLocalesOf(["abcde", "de"]).join(),
	new Intl.ListFormat(["abcde", "de"]).resolvedOptions().locale,
);
for (const tag of ["abcde-Arab", "und", "pa-PK", "ar-Latn", "en-Hebr"]) {
	console.log(tag, new Intl.Locale(tag).getTextInfo().direction);
}
// Node's ICU supplies an LTR fallback when CLDR has no ordering for the script.
for (const tag of ["abcdefgh", "ar-Zyyy", "en-Zzzz", "en-Qaaq", "en-Brai"]) {
	const info = new Intl.Locale(tag).getTextInfo();
	if (!Object.hasOwn(info, "direction") || info.direction !== (node ? "ltr" : undefined))
		throw new Error(tag);
}
