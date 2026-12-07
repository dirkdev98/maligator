// Records merged from literals of different shapes, read only through their own fields.
function mixed(index) {
	const shape = index % 3;
	const record =
		shape === 0
			? { low: index & 15, high: index * 0.5 }
			: shape === 1
				? { high: index >>> 2, low: -0 }
				: { low: (index & 1) === 0, high: "text" + index, wide: true };
	let total = "";
	for (let step = 0; step < 2; step++) total += `${record.low}/${record.high};`;
	return total;
}

function numeric(index) {
	const record =
		(index & 1) === 0 ? { x: index | 0, y: 1.5 } : { y: index & 7, x: index * 0.25 };
	return record.x + record.y;
}

const lines = [];
let sum = 0;
for (let index = 0; index < 12; index++) {
	lines.push(mixed(index));
	sum += numeric(index);
}
lines.push(String(sum));
console.log(lines.join("\n"));
console.log("merged-literal-reads PASS");
