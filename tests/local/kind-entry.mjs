const seen = [];

function compare(left, right) {
	if (left === null || left === undefined) return 7;
	if (right === null || right === undefined) return -7;
	if (typeof left === "symbol") return 4;
	if (typeof right === "symbol") return -4;
	if (left !== left) return 3;
	if (right !== right) return -3;
	if (left > right) return 1;
	if (left < right) return -1;
	return Object.is(left, -0) ? -2 : 0;
}

function order(pairs) {
	const results = [];
	for (const [left, right] of pairs) {
		try {
			if (left !== right) {
				const compared = compare(left, right);
				results.push(compared);
			} else {
				results.push(compare(left, right), "same");
			}
		} catch (error) {
			results.push(error.message, error.stack.includes("compare"));
		}
	}
	return results;
}

const changing = {
	tag: "before",
	valueOf() {
		seen.push(this.tag);
		delete this.tag;
		Object.defineProperty(this, "tag", { value: "after", configurable: true });
		return 2;
	},
};
const trapped = new Proxy(
	Object.freeze({
		valueOf() {
			return 5;
		},
	}),
	{
		get(target, key, receiver) {
			seen.push(String(key));
			return Reflect.get(target, key, receiver);
		},
	},
);
const throws = {
	get valueOf() {
		throw new Error("comparison getter");
	},
};

console.log(
	JSON.stringify(
		order([
			[2, 1],
			[1, 2],
			[2, 2],
			[-0, 0],
			[0, -0],
			[NaN, NaN],
			[NaN, 0],
			[0, NaN],
			[1.25, 1.5],
			[Infinity, 2],
			[-Infinity, 2],
			["2", "11"],
			[false, true],
			[2n, 3n],
			[null, 2],
			[2],
			[Symbol("left"), 2],
			[2, Symbol("right")],
			[changing, 3],
			[changing, 3],
			[trapped, 1],
			[throws, 1],
		]),
	),
	JSON.stringify(seen),
);
