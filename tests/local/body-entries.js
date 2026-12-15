// Calls whose target is known (exact functions and class methods resolved through a
// class layout) enter the callee's body with the declared parameters passed directly, and
// the argument count when the body reads `arguments.length`. Constructions return the
// completion as is and their caller substitutes `this`. Every case here must behave as
// an ordinary call or construction does.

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
	counted(first, second) {
		if (first === COLD) {
			checksum += first * 1;
			checksum += first * 2;
			checksum += first * 3;
			checksum += first * 4;
			checksum += first * 5;
			checksum += first * 6;
			checksum += first * 7;
			checksum += first * 8;
			checksum += first * 9;
			checksum += first * 10;
			checksum += first * 11;
			checksum += first * 12;
			checksum += first * 13;
			checksum += first * 14;
			checksum += first * 15;
			checksum += first * 16;
			checksum += first * 17;
			checksum += first * 18;
			checksum += first * 19;
			checksum += first * 20;
			checksum += first * 21;
			checksum += first * 22;
			checksum += first * 23;
			checksum += first * 24;
			checksum += first * 25;
			checksum += first * 26;
			checksum += first * 27;
			checksum += first * 28;
			checksum += first * 29;
			checksum += first * 30;
		}
		return `${first}${second}${arguments.length}`;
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

function entryCases(extraArguments) {
	function setting(key, value) {
		if (key === COLD) {
			checksum += key * 1;
			checksum += key * 2;
			checksum += key * 3;
			checksum += key * 4;
			checksum += key * 5;
			checksum += key * 6;
			checksum += key * 7;
			checksum += key * 8;
			checksum += key * 9;
			checksum += key * 10;
			checksum += key * 11;
			checksum += key * 12;
			checksum += key * 13;
			checksum += key * 14;
			checksum += key * 15;
			checksum += key * 16;
			checksum += key * 17;
			checksum += key * 18;
			checksum += key * 19;
			checksum += key * 20;
			checksum += key * 21;
			checksum += key * 22;
			checksum += key * 23;
			checksum += key * 24;
			checksum += key * 25;
			checksum += key * 26;
			checksum += key * 27;
			checksum += key * 28;
			checksum += key * 29;
			checksum += key * 30;
		}
		if (arguments.length === 1) return `get ${key}`;
		return `set ${key}=${value} of ${arguments.length}`;
	}

	function counted3(a, b, c) {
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
		return `${arguments.length}:${a}${b}${c}`;
	}

	function counted7(a, b, c, d, e, f, g) {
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
		return `${arguments.length}:${a}|${b}|${c}|${d}|${e}|${f}|${g}`;
	}

	function restTail(head, ...tail) {
		if (head === COLD) {
			checksum += head * 1;
			checksum += head * 2;
			checksum += head * 3;
			checksum += head * 4;
			checksum += head * 5;
			checksum += head * 6;
			checksum += head * 7;
			checksum += head * 8;
			checksum += head * 9;
			checksum += head * 10;
			checksum += head * 11;
			checksum += head * 12;
			checksum += head * 13;
			checksum += head * 14;
			checksum += head * 15;
			checksum += head * 16;
			checksum += head * 17;
			checksum += head * 18;
			checksum += head * 19;
			checksum += head * 20;
			checksum += head * 21;
			checksum += head * 22;
			checksum += head * 23;
			checksum += head * 24;
			checksum += head * 25;
			checksum += head * 26;
			checksum += head * 27;
			checksum += head * 28;
			checksum += head * 29;
			checksum += head * 30;
		}
		return `${head}+${tail.length}[${tail.join("|")}]`;
	}

	function Primitive(value) {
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
		if (this === undefined) return `plain ${value}`;
		this.value = value;
		return value * 2;
	}

	function identity(value) {
		return value;
	}

	function Seen(value) {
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
		if (new.target === undefined) return `plain ${value}`;
		this.target = new.target === Seen ? "Seen" : new.target.name;
		return value > 5 ? { big: value } : value;
	}

	function Counted(first) {
		if (first === COLD) {
			checksum += first * 1;
			checksum += first * 2;
			checksum += first * 3;
			checksum += first * 4;
			checksum += first * 5;
			checksum += first * 6;
			checksum += first * 7;
			checksum += first * 8;
			checksum += first * 9;
			checksum += first * 10;
			checksum += first * 11;
			checksum += first * 12;
			checksum += first * 13;
			checksum += first * 14;
			checksum += first * 15;
			checksum += first * 16;
			checksum += first * 17;
			checksum += first * 18;
			checksum += first * 19;
			checksum += first * 20;
			checksum += first * 21;
			checksum += first * 22;
			checksum += first * 23;
			checksum += first * 24;
			checksum += first * 25;
			checksum += first * 26;
			checksum += first * 27;
			checksum += first * 28;
			checksum += first * 29;
			checksum += first * 30;
		}
		if (this === undefined) return `plain ${arguments.length}`;
		this.first = first;
		this.count = arguments.length;
		if (arguments.length > 2) return { many: arguments.length };
	}

	// Without parameters, these get no typed direct entries, so their exact calls make
	// body entries and constructions reach those through the ordinary entry's adapter.
	let zeroResult;
	function Zero() {
		if (zeroResult === COLD) {
			checksum += zeroResult * 1;
			checksum += zeroResult * 2;
			checksum += zeroResult * 3;
			checksum += zeroResult * 4;
			checksum += zeroResult * 5;
			checksum += zeroResult * 6;
			checksum += zeroResult * 7;
			checksum += zeroResult * 8;
			checksum += zeroResult * 9;
			checksum += zeroResult * 10;
			checksum += zeroResult * 11;
			checksum += zeroResult * 12;
			checksum += zeroResult * 13;
			checksum += zeroResult * 14;
			checksum += zeroResult * 15;
			checksum += zeroResult * 16;
			checksum += zeroResult * 17;
			checksum += zeroResult * 18;
			checksum += zeroResult * 19;
			checksum += zeroResult * 20;
			checksum += zeroResult * 21;
			checksum += zeroResult * 22;
			checksum += zeroResult * 23;
			checksum += zeroResult * 24;
			checksum += zeroResult * 25;
			checksum += zeroResult * 26;
			checksum += zeroResult * 27;
			checksum += zeroResult * 28;
			checksum += zeroResult * 29;
			checksum += zeroResult * 30;
		}
		if (this === undefined) return "plain zero";
		this.zero = true;
		return zeroResult;
	}

	function ZeroThrower() {
		if (zeroResult === COLD) {
			checksum += zeroResult * 1;
			checksum += zeroResult * 2;
			checksum += zeroResult * 3;
			checksum += zeroResult * 4;
			checksum += zeroResult * 5;
			checksum += zeroResult * 6;
			checksum += zeroResult * 7;
			checksum += zeroResult * 8;
			checksum += zeroResult * 9;
			checksum += zeroResult * 10;
			checksum += zeroResult * 11;
			checksum += zeroResult * 12;
			checksum += zeroResult * 13;
			checksum += zeroResult * 14;
			checksum += zeroResult * 15;
			checksum += zeroResult * 16;
			checksum += zeroResult * 17;
			checksum += zeroResult * 18;
			checksum += zeroResult * 19;
			checksum += zeroResult * 20;
			checksum += zeroResult * 21;
			checksum += zeroResult * 22;
			checksum += zeroResult * 23;
			checksum += zeroResult * 24;
			checksum += zeroResult * 25;
			checksum += zeroResult * 26;
			checksum += zeroResult * 27;
			checksum += zeroResult * 28;
			checksum += zeroResult * 29;
			checksum += zeroResult * 30;
		}
		throw new Error("zero");
	}

	class FromZero extends Zero {}

	function Thrower(message) {
		if (message === COLD) {
			checksum += message * 1;
			checksum += message * 2;
			checksum += message * 3;
			checksum += message * 4;
			checksum += message * 5;
			checksum += message * 6;
			checksum += message * 7;
			checksum += message * 8;
			checksum += message * 9;
			checksum += message * 10;
			checksum += message * 11;
			checksum += message * 12;
			checksum += message * 13;
			checksum += message * 14;
			checksum += message * 15;
			checksum += message * 16;
			checksum += message * 17;
			checksum += message * 18;
			checksum += message * 19;
			checksum += message * 20;
			checksum += message * 21;
			checksum += message * 22;
			checksum += message * 23;
			checksum += message * 24;
			checksum += message * 25;
			checksum += message * 26;
			checksum += message * 27;
			checksum += message * 28;
			checksum += message * 29;
			checksum += message * 30;
		}
		throw new Error(message);
	}

	class Based {
		constructor(value) {
			this.value = value;
			return value;
		}
	}

	class FromPrimitive extends Primitive {
		constructor(value) {
			super(value);
			this.kind = "from";
		}
	}

	class FromCounted extends Counted {}

	class FromSeen extends Seen {}

	class Replaced extends Primitive {
		constructor(value) {
			return { replaced: value };
		}
	}

	class Unbound extends Primitive {
		constructor(value) {
			if (value) return value;
		}
	}

	function shown(value) {
		return `${JSON.stringify(value)}:${Object.getPrototypeOf(value)?.constructor?.name}`;
	}

	function shownError(run) {
		try {
			return `ok ${shown(run())}`;
		} catch (error) {
			return error.constructor.name;
		}
	}

	const zeroes = [Zero(), Zero(1, 2)];
	for (const result of [undefined, 5, "text", { replaced: true }]) {
		zeroResult = result;
		zeroes.push(
			shown(new Zero()),
			shown(new Zero(1, 2, 3)),
			shown(Reflect.construct(Zero, [1])),
			shown(new FromZero(1, 2)),
		);
	}
	zeroResult = undefined;
	for (const make of [() => ZeroThrower(), () => new ZeroThrower()]) {
		try {
			make();
		} catch (error) {
			zeroes.push(`${error.message}:${String(error.stack).includes("ZeroThrower")}`);
		}
	}
	const other = function Other() {};
	other.prototype = { tag: "other" };
	const lines = [
		setting("a"),
		setting("a", "b"),
		setting("a", "b", "c"),
		setting(),
		counted3("a"),
		counted3("a", "b", "c", "d"),
		counted7.length,
		Reflect.apply(counted7, undefined, extraArguments),
		restTail("a"),
		restTail("a", "b", "c"),
		Primitive("a"),
		identity("b"),
		Seen("c"),
		Counted("d", "e"),
		shown(new Primitive(4)),
		shown(Reflect.construct(Primitive, [5])),
		Reflect.construct(Primitive, [6], other).tag,
		shown(new identity(7)),
		shown(new identity({ kept: 8 })),
		new identity(9) instanceof identity,
		shown(new Seen(3)),
		shown(new Seen(30)),
		shown(Reflect.construct(Seen, [4], FromSeen)),
		shown(new FromSeen(2)),
		shown(new FromSeen(20)),
		shown(new Counted(1)),
		shown(new Counted(1, 2, 3)),
		shown(new FromCounted(1, 2)),
		shown(new FromCounted(1, 2, 3)),
		shown(new Based(1)),
		shown(Reflect.construct(Based, [{ own: 2 }])),
		shown(new FromPrimitive(3)),
		shownError(() => new Replaced(5)),
		shownError(() => new Unbound()),
		shownError(() => new Unbound(6)),
		shownError(() => new Unbound({ bound: 7 })),
	];
	for (const callee of [setting, counted3, counted7, restTail]) {
		lines.push(callee("g"));
		lines.push(callee("g", 1, 2, 3, 4));
		lines.push(callee.call(null, "c", 1));
		lines.push(callee.apply(undefined, ["a", 2, 3]));
		lines.push(["m"].map(callee).join());
	}
	for (const make of [
		() => new Thrower("new"),
		() => Reflect.construct(Thrower, ["reflect"]),
		() => Thrower("call"),
	]) {
		try {
			make();
		} catch (error) {
			lines.push(`${error.message}:${String(error.stack).includes("Thrower")}`);
		}
	}
	return `${lines.join(" ")} ${zeroes.join(" ")}`;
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
		parts.push(shape.counted("x"));
		parts.push(shape.counted("x", "y", "z"));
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
for (let i = 0; i < 3; i++)
	console.log(entryCases(["a", "b", "c", "d", "e", "f", "g", "extra"]));
console.log(patchedCalls(10));
console.log(foreignReceivers());
console.log(stackNames(new Shape(1, 1)));
console.log(garbage(2000));
new Shape(5, 1).later(2).then((value) => {
	checksum += value;
	console.log(`later ${value} ${checksum}`);
});
