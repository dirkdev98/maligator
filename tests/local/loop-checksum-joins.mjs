function step(index) {
	if ((index & 3) === 2) throw 17;
	return index & 15;
}

function checksum(limit, start) {
	let value = 2147483647;
	for (let i = start; i < limit; i++) {
		try {
			value = (value + step(i)) | 0;
			value = (value + step(i + 1)) | 0;
		} catch (error) {
			if ((i & 3) === 1) value = (value ^ error) | 0;
		}
	}
	return value;
}

const n = Number(process.argv[2] || "7");
console.log(checksum(n, 0), checksum(2147483648 + n, 2147483646));
for (const limit of [-0, NaN, 2.5, "4"]) console.log(checksum(limit, 0));
let reads = 0;
console.log(
	checksum(
		{
			valueOf() {
				return n - reads++;
			},
		},
		0,
	),
	reads,
);

function capture(limit) {
	const values = [];
	for (let i = 0; i < limit; i++) {
		values.push(() => i);
		if (i === 0) i++;
		if (i === 2) limit = 4;
	}
	return values.map((get) => get()).join(",");
}
console.log(capture(Infinity));
