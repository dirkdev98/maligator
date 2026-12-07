const left = [1];
const right = [2];
const empty = [].values();
const count = Number(process.argv[2]);
let calls = 0;
left[Symbol.iterator] = function () {
	if (this !== left) throw new Error("iterator receiver");
	calls++;
	return empty;
};
function drain(source) {
	let value;
	for (const item of source) value = item;
	return value;
}
for (let i = 0; i < count; i++) drain(left);
const other = Symbol();
right[other] = left[Symbol.iterator];
console.log(calls, drain(right));
right[Symbol.iterator] = function* () {
	yield 3;
};
console.log(drain(right));
let reads = 0;
Object.defineProperty(right, Symbol.iterator, {
	configurable: true,
	get() {
		reads++;
		return function* () {
			yield 4;
		};
	},
});
console.log(drain(right), reads);
delete right[Symbol.iterator];
console.log(drain(right));
