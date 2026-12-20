/* oxlint-disable no-console -- Compare each conversion with Node's stdout. */
function bitwise(text) {
	const number = Number(text);
	return [number | 0, number >> 0, number >>> 0, ~number].join(" ");
}

for (const text of [
	"NaN",
	"Infinity",
	"-Infinity",
	"-0",
	"2147483648",
	"-2147483649",
	"9007199254740993",
	"9223372036854775808",
	"9223372036854774784",
	"-9223372036854774784",
	"-9223372036854775808",
	"9223372036854777856",
	"-9223372036854777856",
	"1180591620717411565568",
	"1e20",
	"19342813113834071090266112",
	"4294967299.75",
	"-4294967299.75",
	"5e-324",
	"1.7976931348623157e308",
])
	console.log(text, bitwise(text));
