// Range and position arguments go through ToIntegerOrInfinity and a clamp to the
// receiver's length. Fractions, signed zeros, NaN, infinities and doubles beyond
// 2^52 must clamp exactly, through direct calls and through `.call`.
const positions = [
	0,
	-0,
	1,
	-1,
	0.5,
	-0.5,
	1.9,
	-1.9,
	2,
	-2,
	3,
	-3,
	4,
	-4,
	7,
	-7,
	NaN,
	Infinity,
	-Infinity,
	2 ** 31,
	-(2 ** 31),
	2 ** 52 + 0.5,
	2 ** 53,
	-(2 ** 53),
	1e300,
	-1e300,
	Number.MIN_VALUE,
	-Number.MIN_VALUE,
	undefined,
	"2",
	"-1.5",
	null,
	true,
];
const subjects = ["", "x", "éa", " ab a ", "a\u{1F680}b"];
const show = (value) => (Object.is(value, -0) ? "-0" : String(value));
const rows = [];
for (const s of subjects) {
	for (const a of positions) {
		const parts = [
			s.slice(a),
			s.substring(a),
			s.substr(a),
			s.at(a),
			s.charAt(a),
			show(s.charCodeAt(a)),
			s.indexOf("a", a),
			s.lastIndexOf("a", a),
		];
		for (const b of positions) {
			parts.push(
				s.slice(a, b),
				s.substring(a, b),
				s.substr(a, b),
				String.prototype.slice.call(s, a, b),
				String.prototype["substring"].call(s, a, b),
			);
		}
		rows.push(JSON.stringify(parts));
	}
}

const bytes = Uint8Array.of(10, 11, 12, 13, 14);
for (const a of positions) {
	const typed = [];
	for (const b of positions) {
		typed.push(
			Array.from(bytes.subarray(a, b)).join(","),
			Array.from(bytes.slice(a, b)).join(","),
			bytes.buffer.slice(a, b).byteLength,
		);
	}
	rows.push(JSON.stringify(typed));
}

function target(a, b, c) {}
for (const length of [-0.5, -0, 0.5, 2.5, -2.5, NaN, Infinity, -Infinity]) {
	Object.defineProperty(target, "length", { value: length, configurable: true });
	rows.push(`bound length ${show(length)} ${show(target.bind(null, 1).length)}`);
}

let checksum = 0;
for (const row of rows) {
	for (let i = 0; i < row.length; i++)
		checksum = (checksum * 31 + row.charCodeAt(i)) >>> 0;
}
console.log(rows.length, checksum);
console.log(rows[0]);
console.log(rows[rows.length - 9]);
for (const row of rows.slice(-8)) console.log(row);
