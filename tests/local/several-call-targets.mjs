// Calls that can reach one of several functions of the program, and calls that reach another
// function than the program stores under the name.
const lines = [];
const log = (...values) => lines.push(values.map(String).join(" "));
const attempt = (name, run) => {
	try {
		log(name, JSON.stringify(run()));
	} catch (error) {
		log(name, error.constructor.name, error.message);
	}
};

class Square {
	constructor(side) {
		this.side = side;
	}
	area(scale) {
		return this.side * this.side * scale;
	}
	label() {
		return `square ${this.side}`;
	}
	explain(depth) {
		if (depth === 0) throw new RangeError(`no depth in ${this.label()}`);
		const parts = [];
		for (let at = 0; at < depth; at++) parts.push(this.label(), at, depth);
		return parts.join("/");
	}
}
class Circle {
	constructor(radius) {
		this.radius = radius;
	}
	area(scale) {
		return 3 * this.radius * this.radius * scale + 0.5;
	}
	label() {
		return `circle ${this.radius}`;
	}
	explain(depth, ...others) {
		const found = {};
		for (const [at, other] of others.entries()) found[at] = other;
		return { depth, found, count: arguments.length, label: this.label() };
	}
}
const Blob = {
	area: (scale) => scale,
	label: () => "blob",
	explain: async () => "later",
};

function total(shapes, scale) {
	let sum = 0;
	for (const shape of shapes) sum += shape.area(scale);
	return sum;
}
const describeAll = (shapes, depth) =>
	shapes.map((shape) => shape.explain(depth, "x", 2));

const shapes = [new Square(2), new Circle(3), new Square(4)];
attempt("both classes", () => total(shapes, 2));
attempt("an object literal among them", () => total([...shapes, Blob], 2));
attempt("fewer arguments than parameters", () => shapes.map((shape) => shape.area()));
attempt("rest, arguments and a long body", () => describeAll(shapes, 2));
attempt("a target that throws", () => describeAll(shapes, 0));

// Another function than any the program names for it.
const native = { area: Math.max, label: String };
attempt("a built-in", () => total([native, ...shapes], 7));
attempt("a bound function", () => total([{ area: shapes[0].area.bind(shapes[2]) }], 1));
attempt("a getter that gives one of the targets", () => {
	let reads = 0;
	const lazy = {
		side: 5,
		get area() {
			reads++;
			return Square.prototype.area;
		},
	};
	return [total([lazy, lazy], 1), reads];
});
attempt("a proxy around a target", () => {
	const seen = [];
	const proxy = new Proxy(shapes[1], {
		get(target, key, receiver) {
			seen.push(String(key));
			return Reflect.get(target, key, receiver);
		},
	});
	return [total([proxy], 1), seen];
});
attempt("a target on a borrowed receiver", () =>
	total([{ radius: "4", area: Circle.prototype.area }], 1),
);
attempt("nothing under the name", () => total([{}], 1));
attempt("a value that can't be called", () => total([{ area: 3 }], 1));
attempt("a class, which needs a new", () => total([{ area: Square }], 1));
attempt("no receiver", () => total([null], 1));

class Cube extends Square {
	area(scale) {
		return super.area(scale) * 6;
	}
}
class Dot extends Circle {}
attempt("an override and an inherited method", () => total([new Cube(2), new Dot(1)], 1));
attempt("a method that is replaced between two calls", () => {
	const first = total(shapes, 1);
	const { area } = Square.prototype;
	Square.prototype.area = function (scale) {
		return -area.call(this, scale);
	};
	const second = total(shapes, 1);
	Square.prototype.area = Circle.prototype.area;
	const third = total(shapes, 1);
	Square.prototype.area = area;
	return [first, second, third, total(shapes, 1)];
});

// Functions with one body and different captures.
const adders = [1, 2.5, "3"].map((by) => ({ add: (value) => value + by }));
const takers = [{ add: (value) => value - 1 }];
attempt("closures of one function", () => {
	const all = [];
	for (const each of [...adders, ...takers]) all.push(each.add(10));
	return all;
});

// The value of a binding instead of a method.
let choice = (value) => `first ${value}`;
const choose = (at) => {
	if (at === 1) choice = (value) => `second ${value}`;
	if (at === 2) choice = Number;
	if (at === 3) choice = undefined;
};
for (let at = 0; at < 4; at++) {
	choose(at);
	attempt(`a binding stored ${at + 1} times`, () => choice(at));
}
const pick = (flag) => (flag ? (a, b) => a * b : (a, b) => a + b);
attempt("the result of either", () => [
	pick(true)(3, 4),
	pick(false)(3, 4),
	pick(0)("3", 4),
]);

// A function by its own name, whatever else holds it.
let walk = function step(depth, seen = []) {
	seen.push(depth);
	if (depth === 2) walk = () => "replaced";
	return depth === 0 ? seen : step(depth - 1, seen);
};
attempt("a named function expression", () => [walk(3), walk(3)]);
const fixed = function own(assign) {
	if (assign) own = null;
	return typeof own;
};
attempt("an assignment to its own name", () => [fixed(false), fixed(true)]);
const inner = function outer(count) {
	const again = () => outer(count - 1);
	return count === 0 ? "done" : again();
};
attempt("its own name in a closure", () => inner(3));

// Members that a getter gives, and what calls give.
const library = { read: (value) => `read ${value}` };
const passedOn = {};
let gets = 0;
Object.defineProperty(passedOn, "read", {
	enumerable: true,
	get: function () {
		if (++gets === 3) throw new TypeError("no third time");
		return library.read;
	},
});
const readAll = () => passedOn.read("a") + passedOn.read("b");
attempt("a getter for the member of another object", () => [readAll(), gets]);
attempt("a getter that throws", readAll);
library.read = (value) => `changed ${value}`;
attempt("another function behind the getter", () => [readAll(), gets]);
const matcher = (pattern) => {
	const matches = (text) => text === pattern;
	return pattern === "none" ? undefined : matches;
};
const counter = (from) => ({ next: () => from++, reset: (to) => (from = to) });
const matchesA = matcher("a");
const [one, two] = [counter(1), counter(10)];
attempt("a closure that a call gives", () => [matchesA("a"), matchesA("b")]);
attempt("nothing where another call gives a closure", () => matcher("none")("a"));
attempt("methods of what a call gives", () => [
	one.next(),
	two.next(),
	one.reset(5),
	one.next(),
	two.next(),
]);

// Everything before the call runs once and in order, whichever function it reaches.
attempt("order of evaluation", () => {
	const order = [];
	const at = (value, name) => (order.push(name), value);
	const reached = [];
	for (const shape of [shapes[0], shapes[1], native, adders[0]]) {
		const receiver = {
			get area() {
				order.push("read");
				return shape.area;
			},
			side: 1,
			radius: 1,
		};
		try {
			reached.push(at(receiver, "receiver").area(at(2, "first"), at(3, "second")));
		} catch (error) {
			reached.push(error.message);
		}
	}
	return [reached, order];
});

attempt("a handler around the call", () => {
	const found = [];
	for (const shape of [...shapes, {}, { explain: 1 }]) {
		let state = "before";
		try {
			state = "calling";
			state = shape.explain(0, state).label;
		} catch (error) {
			state = `${state}: ${error.message}`;
		} finally {
			found.push(state);
		}
	}
	return found;
});

// Results that are Numbers on some ways only.
const meters = [
	{ read: () => 1, step: () => 0.25 },
	{ read: () => 2 ** 40, step: () => 1 },
	{ read: () => "7", step: () => 1n },
	{ read: () => ({ valueOf: () => 9 }), step: () => undefined },
];
attempt("numbers and others", () => {
	let sum = 0;
	for (const meter of meters) sum = sum + meter.read() * 2;
	return sum;
});
for (const [at, meter] of meters.entries())
	attempt(`the step of meter ${at}`, () => -meter.step());

const where = (error) =>
	error.stack
		.split("\n")
		.slice(1, 3)
		.map((line) => /\d+:\d+(?=\)?$)/.exec(line)[0]);
class Thrower {
	explain() {
		return where(new Error("here"));
	}
}
attempt("a stack trace", () => describeAll([new Thrower()], 1));

console.log(lines.join("\n"));
console.log(await Promise.all(describeAll([Blob, shapes[0]], 1)).then(String));
