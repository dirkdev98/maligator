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

// Fields passed to array, Map and string methods, as integers and as mixed types.
const numbers = [2, 5, 6, 2];
const keyed = new Map([
	["a", 1],
	["b", 2],
	[7, 3],
]);
const text = "hello world";
function calls(index) {
	const shape = index % 3;
	const target =
		shape === 0
			? { x: 2, key: "a", needle: "lo", at: 1 }
			: shape === 1
				? { at: 4, needle: "wor", x: 5, key: "b" }
				: { x: 6, key: 7, needle: "z", at: 0 };
	return [
		numbers.indexOf(target.x),
		numbers.includes(target.x),
		numbers.lastIndexOf(target.x),
		keyed.get(target.key),
		text.indexOf(target.needle),
		text.includes(target.needle),
		text.charAt(target.at),
		text.slice(target.at, target.at + 3),
	].join(",");
}

// A read field that later merges with a value of another type.
function reassigned(index) {
	const target = (index & 1) === 0 ? { x: index & 7, y: 1 } : { y: 2, x: index >> 1 };
	let value = target.x;
	if ((index & 2) === 2) value = "text";
	return value;
}

const lines = [];
let sum = 0;
for (let index = 0; index < 12; index++) {
	lines.push(mixed(index), calls(index), String(reassigned(index)));
	sum += numeric(index);
}
lines.push(String(sum));
console.log(lines.join("\n"));
console.log("merged-literal-reads PASS");
