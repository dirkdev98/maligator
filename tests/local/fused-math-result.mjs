// A Math call whose result feeds one operator keeps the Number unboxed on the builtin
// arm. Every operator here must still observe a patched Math, coercing arguments,
// signed zeros, NaN and a result that stays live after its first use.
const show = (value) =>
	Object.is(value, -0)
		? "-0"
		: typeof value === "string"
			? JSON.stringify(value)
			: typeof value === "object" && value !== null
				? `{${Object.keys(value).join(",")}}`
				: String(value);

function sumRounded(values) {
	let total = 0;
	for (let index = 0; index < values.length; index++)
		total = (total + Math.round(values[index])) % 1000003;
	return total;
}
const offsetFloor = (x, offset) => offset - Math.floor(x);
const doubledAbs = (x) => Math.abs(x) * 2;
const prefixed = (prefix, x) => prefix + Math.round(x);
const below = (x, limit) => Math.ceil(x) < limit;
const truncatesTo = (x, y) => Math.trunc(x) === y;
const clampedNext = (x) => Math.max(x, 0) + 1;
const reciprocalRound = (x) => 1 / Math.round(x);
const rootPlusOne = (x) => Math.sqrt(x) + 1;
const reused = (x) => {
	const rounded = Math.round(x);
	return (rounded + 1) * rounded;
};

const order = [];
const tracked = (name, value) => ({
	valueOf() {
		order.push(name);
		return value;
	},
});
const inputs = () => [
	0,
	-0,
	-0.4,
	0.5,
	-0.5,
	2.5,
	-2.5,
	NaN,
	Infinity,
	-Infinity,
	2147483647.5,
	-2147483648.5,
	4503599627370495.5,
	"2.5",
	"",
	null,
	undefined,
	true,
	tracked("input", -3.5),
];
function report(label) {
	order.length = 0;
	const rows = inputs().map((x) =>
		[
			offsetFloor(x, 10),
			doubledAbs(x),
			prefixed("p", x),
			below(x, 1),
			truncatesTo(x, -0),
			clampedNext(x),
			reciprocalRound(x),
			rootPlusOne(x),
			reused(x),
		]
			.map(show)
			.join(" "),
	);
	const sum = sumRounded([0, -0, -0.4, 0.5, 2.5, -2.5, 2147483647.5, "2.5", null, true]);
	console.log(label, show(sum), order.join(","));
	for (const row of rows) console.log(" ", row);
}

report("builtin");
for (const operation of [offsetFloor, doubledAbs, prefixed, reused]) {
	try {
		operation(Symbol("x"), 1);
	} catch (error) {
		console.log(error.constructor.name);
	}
}

const original = {
	round: Math.round,
	floor: Math.floor,
	abs: Math.abs,
	max: Math.max,
	sqrt: Math.sqrt,
};
Math.round = (x) => `r${x}`;
Math.floor = () => NaN;
Math.abs = () => -0;
Math.max = () => tracked("max", 41);
Math.sqrt = () => ({ root: true });
report("patched");
Object.assign(Math, original);
report("restored");

let patches = 0;
const patching = {
	valueOf() {
		patches++;
		Math.round = (x) => x * 10;
		return 1.5;
	},
};
console.log(show(sumRounded([1.5, 2.5, patching, 3.5, 4.5])), patches);
Math.round = original.round;
let total = 0;
for (let index = 0; index < 20000; index++)
	total = (total + Math.round(index / 7) - Math.floor(index / 3)) % 65521;
console.log(total);
