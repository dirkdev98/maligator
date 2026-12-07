const map = new Map([[NaN, 7]]);
const intrinsic = Map.prototype.get;
let method = intrinsic;
let reads = 0;
const prototype = {
	__proto__: Map.prototype,
	get get() {
		++reads;
		if (method === null) throw new RangeError();
		return method;
	},
};
Object.setPrototypeOf(map, prototype);

function makeReader(receiver, key) {
	return () => receiver.get(key);
}
const read = makeReader(map, NaN);

let total = 0;
const rounds = Number(process.argv[2]);
for (let i = 0; i < rounds; ++i) total += read();
method = function () {
	return this === map ? 3 : 0;
};
console.log(total, read(), reads);
for (method of [WeakMap.prototype.get, null]) {
	try {
		console.log(read());
	} catch (error) {
		console.log(error.name, reads);
	}
}
Object.defineProperty(prototype, "get", { value: intrinsic });
console.log(read(), reads);
