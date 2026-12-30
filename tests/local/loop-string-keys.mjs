// A key of `charCodeAt` that is a Number when the loop starts and later an object, whose
// conversion runs code that gives the string other units or an Array that the loop stores to
// another store. What they had before is overwritten at once.

function made(length, first) {
	let text = "";
	for (let at = 0; at < length; at++) text += String.fromCharCode(first + (at % 20));
	return text;
}
const counted = (length) => Array.from({ length }, (_, at) => at);
const kept = [];

function sum(text, keys, turns) {
	let key = 0;
	let sum = 0;
	for (let turn = 0; turn < turns; turn++) {
		sum = (sum * 31 + text.charCodeAt(key)) | 0;
		key = keys[turn & 3];
	}
	return sum;
}
for (const length of [20, 100, 300, 5000]) {
	const text = made(length, 97);
	let conversions = 0;
	const widens = {
		valueOf() {
			if (conversions++ === 0) {
				text.bold();
				for (let copy = 0; copy < 200; copy++) kept.push(made(length, 33 + (copy % 60)));
			}
			return 2;
		},
	};
	console.log(sum(text, [1, 2, 3, 4], 40), sum(text, [1, widens, 3, 4], 40), conversions);
}

function units(text, keys, out, turns) {
	let key = 0;
	for (let turn = 0; turn < turns; turn++) {
		out[turn] = text.charCodeAt(key);
		key = keys[turn & 3];
	}
}
const out = counted(4096);
let conversions = 0;
const empties = {
	valueOf() {
		if (conversions++ === 0) {
			out.length = 0;
			for (let copy = 0; copy < 300; copy++) kept.push(counted(16));
		}
		return 2;
	},
};
units("abcdefgh", [1, empties, 3, 4], out, out.length);
console.log(out.length, 5 in out, out[4095], conversions);
console.log(
	kept.every((one) => typeof one === "string" || one.every((value, at) => value === at)),
);
