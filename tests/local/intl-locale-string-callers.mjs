const locale = ["en-US"];
const options = { minimumFractionDigits: 2, useGrouping: false };
const bigint = 900719925474099312345n;

console.log(bigint.toLocaleString(locale, options));
console.log(Object(bigint).toLocaleString(locale, options));
console.log([undefined, 3456, bigint, null].toLocaleString(locale, options));
console.log(new Uint16Array([3456, 789]).toLocaleString(locale, options));
console.log(new BigInt64Array([9007199254740993n]).toLocaleString(locale, options));

const nested = [1234];
nested.push(nested, { toLocaleString: () => `joined ${nested.join()}` });
console.log(nested.toLocaleString(locale), nested.toLocaleString(locale));

const report = function (actualLocale, actualOptions) {
	return [
		arguments.length,
		actualLocale === locale,
		actualOptions === options,
		Number(this),
	].join("/");
};
console.log([{ toLocaleString: report }].toLocaleString(locale, options, 123));
console.log([{ toLocaleString: report }].toLocaleString());
Number.prototype.toLocaleString = report;
console.log(new Uint16Array([123, 456]).toLocaleString(locale, options, 123));

Object.defineProperty(Intl.NumberFormat.prototype, "format", {
	get() {
		throw new Error("observable format getter");
	},
});
Intl.NumberFormat = undefined;
console.log(bigint.toLocaleString(locale, options));
try {
	bigint.toLocaleString("bad_locale");
} catch (error) {
	console.log(error.constructor.name);
}
