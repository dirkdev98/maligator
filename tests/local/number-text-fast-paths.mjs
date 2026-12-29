// Radix digits and short decimal texts take shared-string and allocation-free paths;
// their neighbours must keep the general algorithms' results.
const lines = [];
const show = (value) => (Object.is(value, -0) ? "-0" : String(value));

const digitInputs = [0, -0, 1, 7, 9, 10, 15, 35, 36, -1, -7, NaN, Infinity, -Infinity];
// Halves terminate after one digit in an even radix.
const halves = [0.5, -0.5, 1.5, 35.5];
for (let radix = 2; radix <= 36; radix++) {
	const texts = [];
	for (const value of radix % 2 === 0 ? [...digitInputs, ...halves] : digitInputs)
		texts.push(value.toString(radix));
	lines.push(`${radix}: ${texts.join(" ")}`);
}
let counter = 0;
for (let i = 0; i < 40; i++) counter += (i % 36).toString(36).length;
lines.push(`digits ${counter}`);

const decimalTexts = [
	"10",
	"0",
	"-0",
	"+0",
	"+7",
	"-12",
	"007",
	"123456789",
	"1234567890",
	"-999999999",
	"1e3",
	"1.5",
	" 5",
	"5 ",
	"",
	"-",
	"+",
	"0x1f",
	"1234567890123456px",
	"12345678901234567px",
	" -0xFFtail",
	"1.e+oops",
	"　-.5E-9tail",
	"12abc",
	" 7",
	"٣",
];
for (const text of decimalTexts) {
	lines.push(
		`${JSON.stringify(text)} ${show(parseFloat(text))} ${show(Number.parseFloat(text))} ${show(parseInt(text))} ${show(parseInt(text, 10))}`,
	);
}

// Past 64 bits every digit still counts for the rounding, and only once.
const longDigits = [
	["55555555555555555555", 10],
	["24444604664620485000", 10],
	["99999999999999999999999", 10],
	["-9007199254740993" + "0".repeat(200), 10],
	["1" + "0".repeat(400), 10],
	["20000000000001000000", 16],
	["20000000000001000000000000000001", 16],
	["1" + "0".repeat(52) + "1" + "0".repeat(40), 2],
	["1" + "0".repeat(52) + "1" + "0".repeat(39) + "1", 2],
	["7".repeat(40), 8],
	["v".repeat(200), 32],
];
for (const [digits, radix] of longDigits) {
	const wide = `${digits}\u0663`;
	lines.push(`${parseInt(digits, radix)} ${parseInt(wide, radix)}`);
}

// A million fraction zeros take back all but the exponent's last digit.
const cancelledExponent = `0.${"0".repeat(999_999)}1e10000000`;
lines.push(
	`cancelled ${Number(cancelledExponent)} ${parseFloat(cancelledExponent)} ${JSON.parse(cancelledExponent)}`,
);

console.log(lines.join("\n"));
