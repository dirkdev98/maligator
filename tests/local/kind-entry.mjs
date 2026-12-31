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

function place(subject, label, rank) {
	if (rank < 2) return `${subject.name} ${label} ${rank}`;
	return place(subject, rank > 8 ? label : subject.name, rank * 0.5 - 0.25);
}

// More integers stay alive over the calls than there are registers, so some arguments are read
// from the frame.
function placeAll(subjects, count) {
	const placed = [];
	let [a, b, c, d, e, f] = [1, 2, 3, 4, 5, 6];
	for (let at = 0; at < count; at++) {
		const subject = subjects[at % subjects.length];
		const label = subject.labels[at & 1];
		placed.push(
			place(subject, label, at),
			place(subject, label, a),
			place(subject, label, d),
		);
		a = (a + b) | 0;
		b = (b ^ c) | 0;
		c = (c + d) | 0;
		d = (d ^ e) | 0;
		e = (e + f) | 0;
		f = (f ^ a) | 0;
	}
	return [...placed, a, b, c, d, e, f];
}

console.log(
	JSON.stringify(
		placeAll(
			[
				{ name: "first", labels: ["even", "odd"] },
				{ name: "second", labels: ["left", "right"] },
			],
			8,
		),
	),
);
