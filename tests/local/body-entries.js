// Calls whose target is known (exact functions and class methods resolved through a
// class layout) enter the callee's body with the declared parameters in registers.
// Every case here must behave as an ordinary call does.

let checksum = 0;
// Never equal to an argument; the branches it guards keep the callees out of the inliner.
const COLD = Symbol("cold");

function add3(a, b, c) {
	if (a === COLD) {
		checksum += a * 1;
		checksum += a * 2;
		checksum += a * 3;
		checksum += a * 4;
		checksum += a * 5;
		checksum += a * 6;
		checksum += a * 7;
		checksum += a * 8;
		checksum += a * 9;
		checksum += a * 10;
		checksum += a * 11;
		checksum += a * 12;
		checksum += a * 13;
		checksum += a * 14;
		checksum += a * 15;
		checksum += a * 16;
		checksum += a * 17;
		checksum += a * 18;
		checksum += a * 19;
		checksum += a * 20;
		checksum += a * 21;
		checksum += a * 22;
		checksum += a * 23;
		checksum += a * 24;
		checksum += a * 25;
		checksum += a * 26;
		checksum += a * 27;
		checksum += a * 28;
		checksum += a * 29;
		checksum += a * 30;
	}
	return a + b + c;
}

function withDefaults(a, b = 10, c = a * 2) {
	if (a === COLD) {
		checksum += a * 1;
		checksum += a * 2;
		checksum += a * 3;
		checksum += a * 4;
		checksum += a * 5;
		checksum += a * 6;
		checksum += a * 7;
		checksum += a * 8;
		checksum += a * 9;
		checksum += a * 10;
		checksum += a * 11;
		checksum += a * 12;
		checksum += a * 13;
		checksum += a * 14;
		checksum += a * 15;
		checksum += a * 16;
		checksum += a * 17;
		checksum += a * 18;
		checksum += a * 19;
		checksum += a * 20;
		checksum += a * 21;
		checksum += a * 22;
		checksum += a * 23;
		checksum += a * 24;
		checksum += a * 25;
		checksum += a * 26;
		checksum += a * 27;
		checksum += a * 28;
		checksum += a * 29;
		checksum += a * 30;
	}
	return [a, b, c].join(",");
}

function arity(a, b) {
	if (a === COLD) {
		checksum += a * 1;
		checksum += a * 2;
		checksum += a * 3;
		checksum += a * 4;
		checksum += a * 5;
		checksum += a * 6;
		checksum += a * 7;
		checksum += a * 8;
		checksum += a * 9;
		checksum += a * 10;
		checksum += a * 11;
		checksum += a * 12;
		checksum += a * 13;
		checksum += a * 14;
		checksum += a * 15;
		checksum += a * 16;
		checksum += a * 17;
		checksum += a * 18;
		checksum += a * 19;
		checksum += a * 20;
		checksum += a * 21;
		checksum += a * 22;
		checksum += a * 23;
		checksum += a * 24;
		checksum += a * 25;
		checksum += a * 26;
		checksum += a * 27;
		checksum += a * 28;
		checksum += a * 29;
		checksum += a * 30;
	}
	return `${typeof a}:${typeof b}`;
}

function sloppyThis() {
	return typeof this;
}

function readsArguments(a) {
	return arguments.length + (a ?? 0);
}

function Point(x, y) {
	if (x === COLD) {
		checksum += x * 1;
		checksum += x * 2;
		checksum += x * 3;
		checksum += x * 4;
		checksum += x * 5;
		checksum += x * 6;
		checksum += x * 7;
		checksum += x * 8;
		checksum += x * 9;
		checksum += x * 10;
		checksum += x * 11;
		checksum += x * 12;
		checksum += x * 13;
		checksum += x * 14;
		checksum += x * 15;
		checksum += x * 16;
		checksum += x * 17;
		checksum += x * 18;
		checksum += x * 19;
		checksum += x * 20;
		checksum += x * 21;
		checksum += x * 22;
		checksum += x * 23;
		checksum += x * 24;
		checksum += x * 25;
		checksum += x * 26;
		checksum += x * 27;
		checksum += x * 28;
		checksum += x * 29;
		checksum += x * 30;
	}
	this.x = x;
	this.y = y;
}

function Boxed(value) {
	if (value === COLD) {
		checksum += value * 1;
		checksum += value * 2;
		checksum += value * 3;
		checksum += value * 4;
		checksum += value * 5;
		checksum += value * 6;
		checksum += value * 7;
		checksum += value * 8;
		checksum += value * 9;
		checksum += value * 10;
		checksum += value * 11;
		checksum += value * 12;
		checksum += value * 13;
		checksum += value * 14;
		checksum += value * 15;
		checksum += value * 16;
		checksum += value * 17;
		checksum += value * 18;
		checksum += value * 19;
		checksum += value * 20;
		checksum += value * 21;
		checksum += value * 22;
		checksum += value * 23;
		checksum += value * 24;
		checksum += value * 25;
		checksum += value * 26;
		checksum += value * 27;
		checksum += value * 28;
		checksum += value * 29;
		checksum += value * 30;
	}
	this.value = value;
	return { boxed: value };
}

function fib(n) {
	return n < 2 ? n : fib(n - 1) + fib(n - 2);
}

function makeCounter(start) {
	let count = start;
	function step(by) {
		count += by;
		return count;
	}
	return function run(times) {
		let last = 0;
		for (let i = 0; i < times; i++) last = step(1);
		return last;
	};
}

class Shape {
	constructor(width, height) {
		this.width = width;
		this.height = height;
	}
	area() {
		if (this.width === COLD) {
			checksum += this.width * 1 - this.height;
			checksum += this.width * 2 - this.height;
			checksum += this.width * 3 - this.height;
			checksum += this.width * 4 - this.height;
			checksum += this.width * 5 - this.height;
			checksum += this.width * 6 - this.height;
			checksum += this.width * 7 - this.height;
			checksum += this.width * 8 - this.height;
			checksum += this.width * 9 - this.height;
			checksum += this.width * 10 - this.height;
			checksum += this.width * 11 - this.height;
			checksum += this.width * 12 - this.height;
			checksum += this.width * 13 - this.height;
			checksum += this.width * 14 - this.height;
			checksum += this.width * 15 - this.height;
			checksum += this.width * 16 - this.height;
			checksum += this.width * 17 - this.height;
			checksum += this.width * 18 - this.height;
			checksum += this.width * 19 - this.height;
			checksum += this.width * 20 - this.height;
			checksum += this.width * 21 - this.height;
			checksum += this.width * 22 - this.height;
			checksum += this.width * 23 - this.height;
			checksum += this.width * 24 - this.height;
			checksum += this.width * 25 - this.height;
			checksum += this.width * 26 - this.height;
			checksum += this.width * 27 - this.height;
			checksum += this.width * 28 - this.height;
			checksum += this.width * 29 - this.height;
			checksum += this.width * 30 - this.height;
		}
		return this.width * this.height;
	}
	scaled(factor) {
		if (factor === COLD) {
			checksum += factor * 1 - this.width;
			checksum += factor * 2 - this.width;
			checksum += factor * 3 - this.width;
			checksum += factor * 4 - this.width;
			checksum += factor * 5 - this.width;
			checksum += factor * 6 - this.width;
			checksum += factor * 7 - this.width;
			checksum += factor * 8 - this.width;
			checksum += factor * 9 - this.width;
			checksum += factor * 10 - this.width;
			checksum += factor * 11 - this.width;
			checksum += factor * 12 - this.width;
			checksum += factor * 13 - this.width;
			checksum += factor * 14 - this.width;
			checksum += factor * 15 - this.width;
			checksum += factor * 16 - this.width;
			checksum += factor * 17 - this.width;
			checksum += factor * 18 - this.width;
			checksum += factor * 19 - this.width;
			checksum += factor * 20 - this.width;
			checksum += factor * 21 - this.width;
			checksum += factor * 22 - this.width;
			checksum += factor * 23 - this.width;
			checksum += factor * 24 - this.width;
			checksum += factor * 25 - this.width;
			checksum += factor * 26 - this.width;
			checksum += factor * 27 - this.width;
			checksum += factor * 28 - this.width;
			checksum += factor * 29 - this.width;
			checksum += factor * 30 - this.width;
		}
		return new Shape(this.width * factor, this.height * factor);
	}
	describe(prefix, suffix = "!") {
		if (prefix === COLD) {
			checksum += prefix * 1 - this.width;
			checksum += prefix * 2 - this.width;
			checksum += prefix * 3 - this.width;
			checksum += prefix * 4 - this.width;
			checksum += prefix * 5 - this.width;
			checksum += prefix * 6 - this.width;
			checksum += prefix * 7 - this.width;
			checksum += prefix * 8 - this.width;
			checksum += prefix * 9 - this.width;
			checksum += prefix * 10 - this.width;
			checksum += prefix * 11 - this.width;
			checksum += prefix * 12 - this.width;
			checksum += prefix * 13 - this.width;
			checksum += prefix * 14 - this.width;
			checksum += prefix * 15 - this.width;
			checksum += prefix * 16 - this.width;
			checksum += prefix * 17 - this.width;
			checksum += prefix * 18 - this.width;
			checksum += prefix * 19 - this.width;
			checksum += prefix * 20 - this.width;
			checksum += prefix * 21 - this.width;
			checksum += prefix * 22 - this.width;
			checksum += prefix * 23 - this.width;
			checksum += prefix * 24 - this.width;
			checksum += prefix * 25 - this.width;
			checksum += prefix * 26 - this.width;
			checksum += prefix * 27 - this.width;
			checksum += prefix * 28 - this.width;
			checksum += prefix * 29 - this.width;
			checksum += prefix * 30 - this.width;
		}
		return `${prefix}${this.width}x${this.height}${suffix}`;
	}
	sum3(a, b, c) {
		if (a === COLD) {
			checksum += a * 1 - this.width;
			checksum += a * 2 - this.width;
			checksum += a * 3 - this.width;
			checksum += a * 4 - this.width;
			checksum += a * 5 - this.width;
			checksum += a * 6 - this.width;
			checksum += a * 7 - this.width;
			checksum += a * 8 - this.width;
			checksum += a * 9 - this.width;
			checksum += a * 10 - this.width;
			checksum += a * 11 - this.width;
			checksum += a * 12 - this.width;
			checksum += a * 13 - this.width;
			checksum += a * 14 - this.width;
			checksum += a * 15 - this.width;
			checksum += a * 16 - this.width;
			checksum += a * 17 - this.width;
			checksum += a * 18 - this.width;
			checksum += a * 19 - this.width;
			checksum += a * 20 - this.width;
			checksum += a * 21 - this.width;
			checksum += a * 22 - this.width;
			checksum += a * 23 - this.width;
			checksum += a * 24 - this.width;
			checksum += a * 25 - this.width;
			checksum += a * 26 - this.width;
			checksum += a * 27 - this.width;
			checksum += a * 28 - this.width;
			checksum += a * 29 - this.width;
			checksum += a * 30 - this.width;
		}
		return this.width + a + (b ?? 0) + (c ?? 0);
	}
	*corners() {
		yield this.width;
		yield this.height;
	}
	async later(value) {
		return value + this.width;
	}
	thrower(message) {
		if (message === COLD) {
			checksum += message * 1 - this.width;
			checksum += message * 2 - this.width;
			checksum += message * 3 - this.width;
			checksum += message * 4 - this.width;
			checksum += message * 5 - this.width;
			checksum += message * 6 - this.width;
			checksum += message * 7 - this.width;
			checksum += message * 8 - this.width;
			checksum += message * 9 - this.width;
			checksum += message * 10 - this.width;
			checksum += message * 11 - this.width;
			checksum += message * 12 - this.width;
			checksum += message * 13 - this.width;
			checksum += message * 14 - this.width;
			checksum += message * 15 - this.width;
			checksum += message * 16 - this.width;
			checksum += message * 17 - this.width;
			checksum += message * 18 - this.width;
			checksum += message * 19 - this.width;
			checksum += message * 20 - this.width;
			checksum += message * 21 - this.width;
			checksum += message * 22 - this.width;
			checksum += message * 23 - this.width;
			checksum += message * 24 - this.width;
			checksum += message * 25 - this.width;
			checksum += message * 26 - this.width;
			checksum += message * 27 - this.width;
			checksum += message * 28 - this.width;
			checksum += message * 29 - this.width;
			checksum += message * 30 - this.width;
		}
		throw new Error(message);
	}
	middle(message) {
		if (message === COLD) {
			checksum += message * 1 - this.width;
			checksum += message * 2 - this.width;
			checksum += message * 3 - this.width;
			checksum += message * 4 - this.width;
			checksum += message * 5 - this.width;
			checksum += message * 6 - this.width;
			checksum += message * 7 - this.width;
			checksum += message * 8 - this.width;
			checksum += message * 9 - this.width;
			checksum += message * 10 - this.width;
			checksum += message * 11 - this.width;
			checksum += message * 12 - this.width;
			checksum += message * 13 - this.width;
			checksum += message * 14 - this.width;
			checksum += message * 15 - this.width;
			checksum += message * 16 - this.width;
			checksum += message * 17 - this.width;
			checksum += message * 18 - this.width;
			checksum += message * 19 - this.width;
			checksum += message * 20 - this.width;
			checksum += message * 21 - this.width;
			checksum += message * 22 - this.width;
			checksum += message * 23 - this.width;
			checksum += message * 24 - this.width;
			checksum += message * 25 - this.width;
			checksum += message * 26 - this.width;
			checksum += message * 27 - this.width;
			checksum += message * 28 - this.width;
			checksum += message * 29 - this.width;
			checksum += message * 30 - this.width;
		}
		return this.thrower(message);
	}
}

class Square extends Shape {
	constructor(side) {
		super(side, side);
	}
	area() {
		return super.area() + 1;
	}
}

class Patched {
	constructor(n) {
		this.n = n;
	}
	value(k) {
		if (k === COLD) {
			checksum += k * 1 - this.n;
			checksum += k * 2 - this.n;
			checksum += k * 3 - this.n;
			checksum += k * 4 - this.n;
			checksum += k * 5 - this.n;
			checksum += k * 6 - this.n;
			checksum += k * 7 - this.n;
			checksum += k * 8 - this.n;
			checksum += k * 9 - this.n;
			checksum += k * 10 - this.n;
			checksum += k * 11 - this.n;
			checksum += k * 12 - this.n;
			checksum += k * 13 - this.n;
			checksum += k * 14 - this.n;
			checksum += k * 15 - this.n;
			checksum += k * 16 - this.n;
			checksum += k * 17 - this.n;
			checksum += k * 18 - this.n;
			checksum += k * 19 - this.n;
			checksum += k * 20 - this.n;
			checksum += k * 21 - this.n;
			checksum += k * 22 - this.n;
			checksum += k * 23 - this.n;
			checksum += k * 24 - this.n;
			checksum += k * 25 - this.n;
			checksum += k * 26 - this.n;
			checksum += k * 27 - this.n;
			checksum += k * 28 - this.n;
			checksum += k * 29 - this.n;
			checksum += k * 30 - this.n;
		}
		return this.n + k;
	}
}

function exactCalls() {
	const lines = [];
	lines.push(add3(1, 2, 3));
	lines.push(add3(1, 2));
	lines.push(add3(1, 2, 3, 4, 5));
	lines.push(withDefaults(1));
	lines.push(withDefaults(1, undefined, 7));
	lines.push(withDefaults(1, 2, 3, 4));
	lines.push(arity());
	lines.push(arity("x"));
	lines.push(arity("x", 2, 3));
	lines.push(sloppyThis());
	lines.push(readsArguments(5, 6, 7));
	lines.push(readsArguments());
	const point = new Point(3, 4);
	lines.push(`${point.x},${point.y},${point instanceof Point}`);
	const boxed = new Boxed(9);
	lines.push(`${JSON.stringify(boxed)},${boxed instanceof Boxed}`);
	lines.push(fib(15));
	lines.push(makeCounter(5)(3));
	return lines.join(" ");
}

function methodCalls(shapes) {
	let total = 0;
	const parts = [];
	for (const shape of shapes) {
		total += shape.area();
		total += shape.sum3(1, 2, 3);
		total += shape.sum3(1);
		total += shape.sum3(1, 2, 3, 4);
		parts.push(shape.describe("<"));
		parts.push(shape.describe("<", ">", "extra"));
		total += shape.scaled(2).area();
		total += [...shape.corners()].length;
	}
	return `${total} ${parts.join("")}`;
}

function patchedCalls(rounds) {
	const items = [new Patched(1), new Patched(2)];
	let total = 0;
	for (let round = 0; round < rounds; round++) {
		for (const item of items) total += item.value(round);
		if (round === 3) {
			Patched.prototype.value = function (k) {
				return this.n * 100 + k;
			};
		}
		if (round === 6) {
			items[0].value = function (k) {
				return -k;
			};
		}
	}
	return total;
}

function foreignReceivers() {
	const lookalike = { width: 2, height: 5 };
	const exotic = Object.assign(new Map(), { width: 3, height: 4 });
	return [
		Shape.prototype.area.call(lookalike),
		Shape.prototype.area.call(exotic),
		Shape.prototype.sum3.call(5, 1, 2, 3),
		Shape.prototype.describe.call(Object.freeze(new Shape(7, 8)), "~"),
	].join(" ");
}

function stackNames(shape) {
	try {
		shape.middle("boom");
	} catch (error) {
		const stack = String(error.stack);
		return `${error.message} ${["thrower", "middle", "stackNames"].map((name) => stack.includes(name)).join(",")}`;
	}
	return "no throw";
}

function garbage(rounds) {
	const shape = new Shape(2, 3);
	let total = 0;
	for (let round = 0; round < rounds; round++) {
		const label = shape.describe(`r${round}-`, String(round));
		const scaled = shape.scaled(round % 3);
		total += label.length + scaled.area() + add3(round, label.length, scaled.width);
	}
	return total;
}

const shapes = [new Shape(2, 3), new Shape(4, 5), new Square(3)];
const odd = new Shape(6, 7);
odd.extra = true;
shapes.push(odd);

for (let i = 0; i < 3; i++) {
	console.log(exactCalls());
	console.log(methodCalls(shapes));
}
console.log(patchedCalls(10));
console.log(foreignReceivers());
console.log(stackNames(new Shape(1, 1)));
console.log(garbage(2000));
new Shape(5, 1).later(2).then((value) => {
	checksum += value;
	console.log(`later ${value} ${checksum}`);
});
