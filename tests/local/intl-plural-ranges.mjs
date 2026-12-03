const nodeOracle = process.argv.includes("--node-oracle");
const english = new Intl.PluralRules("en", { maximumFractionDigits: 0 });
// Node applies the range table to equal formatted endpoints. ECMA-402 returns their single category.
const equalCategory = nodeOracle ? "other" : "one";
for (const [start, end] of [
	[1, 1],
	[0.9, 1.2],
]) {
	const actual = english.selectRange(start, end);
	if (actual !== equalCategory)
		throw new Error(`equal endpoints returned ${actual}, expected ${equalCategory}`);
}

for (const [locale, options] of [
	["sl", { maximumFractionDigits: 1 }],
	["pl", { minimumFractionDigits: 1 }],
	["ar", { maximumSignificantDigits: 1 }],
	["en", { type: "ordinal" }],
]) {
	const rules = new Intl.PluralRules(locale, options);
	console.log(
		locale,
		rules.select(1.2),
		rules.selectRange(1, 2),
		rules.selectRange(4, 1),
		rules.selectRange(2.51, 3.49),
		rules.selectRange(-Infinity, 2),
	);
}
const configured = new Intl.PluralRules("en", {
	minimumFractionDigits: 2,
	maximumFractionDigits: 2,
	roundingMode: "ceil",
});
const resolved = configured.resolvedOptions();
resolved.pluralCategories.pop();
console.log(
	resolved.minimumFractionDigits,
	resolved.maximumFractionDigits,
	resolved.roundingMode,
	configured.resolvedOptions().pluralCategories.join(),
);
const calls = [];
function endpoint(label, value) {
	return {
		valueOf() {
			calls.push(label);
			return value;
		},
	};
}
for (const pair of [
	[endpoint("left", NaN), endpoint("right", 7)],
	[endpoint("unused", 1), undefined],
	[null, Symbol()],
]) {
	try {
		english.selectRange(...pair);
	} catch (error) {
		console.log(error.name);
	}
}
console.log(calls.join());
