// Math functions that the program calls without the compiler knowing which one it is. Every
// line must match Node.

const call = (fn, args) => {
	switch (args.length) {
		case 0:
			return fn();
		case 1:
			return fn(args[0]);
		case 2:
			return fn(args[0], args[1]);
		default:
			return fn(args[0], args[1], args[2]);
	}
};
const show = (value) => (Object.is(value, -0) ? "-0" : String(value));
const order = [];
const converted = (value) => ({
	valueOf() {
		order.push(value);
		return value;
	},
});
const failing = {
	valueOf() {
		throw new RangeError("while converting");
	},
};

const functions = [
	Math.floor,
	Math.trunc,
	Math.round,
	Math.fround,
	Math.sign,
	Math.clz32,
	Math.imul,
	Math.pow,
	Math.atan2,
];
for (const fn of functions) {
	for (const args of [
		[],
		[-0],
		[1.5],
		[2, 3],
		[2, 3, 5],
		[NaN, -0],
		[Infinity, 2],
		[converted(2), converted(3)],
		["4", 2],
		[4, "2"],
		[2, undefined],
		[1n, 2],
		[2, Symbol("s")],
		[2, failing],
		[failing, 2],
	]) {
		let answer;
		try {
			answer = show(call(fn, args));
		} catch (error) {
			answer = error.name;
		}
		console.log(fn.name, args.length, answer, order.splice(0).join());
	}
}

const { floor } = Math;
Math.floor = (value) => value * 10;
console.log(call(Math.floor, [1.5]), call(floor, [1.5]));
