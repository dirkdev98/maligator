function caught(o, a, b) {
	let s = a * b;
	try {
		s += o.x;
	} catch {
		return s + b;
	}
	return s;
}

function read(o, a, b) {
	const number = +a / +b;
	const held = { value: a - b };
	const x = o.x;
	return [held, number * 3, x];
}

function sum(view, a, b) {
	const number = +a / +b;
	let first = 0;
	for (let i = 0; i < 3; i++) first += view[i];
	return [first, number * 3];
}

function fromView(a, b, index) {
	const view = new Float64Array([1.25, 2.5]);
	const key = +index;
	const number = +a / +b;
	const got = view[key];
	return [number * 3, got * 2];
}

const data = { x: 7 };
const thrown = {
	get x() {
		throw new Error("miss");
	},
};
const reentrant = {
	get x() {
		for (let i = 0; i < 128; i++) {
			this.garbage = { next: this.garbage, value: i };
		}
		if (typeof globalThis.gc === "function") globalThis.gc();
		const [held, number, value] = read(data, 25, 4);
		return [held.value, number, value].join("/");
	},
};
const accessors = [
	{
		get 0() {
			if (typeof globalThis.gc === "function") globalThis.gc();
			return "miss";
		},
	},
];

console.log(caught(thrown, 3, 4), caught(data, 3, 4));
console.log(JSON.stringify(read(data, 11, 4)));
console.log(JSON.stringify(read(reentrant, 11, 4)));
console.log(JSON.stringify(sum(new Float64Array([1, 2, 3]), 11, 4)));
console.log(JSON.stringify(sum(accessors[0], 11, 4)));
console.log(JSON.stringify(fromView(11, 4, 1)));
console.log(JSON.stringify(fromView(11, 4, 4)));

function loopWithHeldObject(source, n) {
	const held = { value: n * 2 };
	let total = n;
	for (let i = 0; i < 4; i++) total += source.x + i;
	return [held, total];
}

function callSix(callee, receiver, dynamic) {
	return callee.call(receiver, 1, dynamic, 3, 4, dynamic + 3, 6);
}

function collectSix(a, b, c, d, e, f) {
	return [this.label, a, b, c, d, e, f];
}

console.log(JSON.stringify(loopWithHeldObject(data, 7)));
console.log(
	JSON.stringify(
		loopWithHeldObject(
			{
				get x() {
					if (typeof globalThis.gc === "function") globalThis.gc();
					return 8;
				},
			},
			7,
		),
	),
);
console.log(JSON.stringify(callSix(collectSix, { label: "receiver" }, 2)));
