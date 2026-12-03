const node = process.argv.includes("--node-oracle");

for (const tag of [
	"en",
	"en-u-kb-YES-kc-yes-kh-yes-kk-yes-kn-yes",
	"en-u-kf-true",
	"en-u-kf-lower-kn-false",
	"en-u-kn-other",
	"en-u-kn-yes-extra",
]) {
	const locale = new Intl.Locale(tag);
	console.log(
		JSON.stringify([
			String(locale),
			locale.caseFirst,
			locale.hourCycle,
			locale.numeric,
			Intl.getCanonicalLocales(tag)[0],
		]),
	);
}

// Node 26's ICU treats "yes" as "true" even for keys without the CLDR alias.
const unaliased = "en-u-kf-yes-zz-yes";
const expected = node ? "en-u-kf-zz" : unaliased;
const locale = new Intl.Locale(unaliased);
if (String(locale) !== expected || Intl.getCanonicalLocales(unaliased)[0] !== expected) {
	throw new Error("Unaliased keyword values changed");
}
if (locale.caseFirst !== (node ? "" : "yes"))
	throw new Error("caseFirst unaliased value");

// Node exposes "true" for a bare hour-cycle keyword. ECMA-402 stores the empty type.
if (new Intl.Locale("en-u-hc").hourCycle !== (node ? "true" : "")) {
	throw new Error("hourCycle empty type");
}
