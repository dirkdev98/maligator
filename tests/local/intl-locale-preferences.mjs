for (const tag of [
	"de-AT",
	"zh-TW",
	"ko",
	"ar-EG",
	"fa",
	"bn",
	"en",
	"zz",
	"und-BD",
	"en-u-co-unknown-nu-unknown",
]) {
	const locale = new Intl.Locale(tag);
	locale.getCollations().pop();
	locale.getNumberingSystems().pop();
	// ICU4X has no data of the tailoring that finds Korean words by their initials.
	const collations = locale.getCollations().filter((type) => type !== "searchjl");
	console.log(JSON.stringify([collations, locale.getNumberingSystems()]));
}
// MakeLocaleRecord preserves empty keywords. Node's ICU spells them "yes" in preference lists.
const empty = new Intl.Locale("en-u-co-nu");
const node = process.argv.includes("--node-oracle");
for (const [restriction, list] of [
	[empty.collation, empty.getCollations()],
	[empty.numberingSystem, empty.getNumberingSystems()],
]) {
	if (
		restriction !== (node ? "true" : "") ||
		list.length !== 1 ||
		list[0] !== (node ? "yes" : "")
	)
		throw new Error("empty locale restriction");
}
