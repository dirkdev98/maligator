// Class-member sites guard on shared per-class layouts. Every way an instance or its
// prototype chain can stop matching the admitted layout must reach the ordinary path.
class Shape {
	#id;
	kind = "shape";
	constructor(id, size) {
		this.#id = id;
		this.size = size;
	}
	id() {
		return this.#id;
	}
	area() {
		return this.size * this.size;
	}
	grow(by) {
		this.size += by;
		return this;
	}
	describe() {
		return `${this.kind}#${this.#id}:${this.area()}`;
	}
}

class Circle extends Shape {
	#radius;
	constructor(id, radius) {
		super(id, radius * 2);
		this.#radius = radius;
		this.kind = "circle";
	}
	area() {
		return Math.round(Math.PI * this.#radius * this.#radius);
	}
	radius() {
		return this.#radius;
	}
}

function measure(shapes) {
	let total = 0;
	for (const shape of shapes) total += shape.area() + shape.id() + shape.size;
	return total;
}

function describeAll(shapes) {
	return shapes.map((shape) => shape.describe()).join(",");
}

const results = [];
const shapes = [];
for (let index = 0; index < 64; index++)
	shapes.push(
		index % 3 === 0 ? new Circle(index, index % 5) : new Shape(index, index % 7),
	);
for (let round = 0; round < 50; round++) measure(shapes);
results.push(["warm", measure(shapes), describeAll(shapes.slice(0, 4))]);

// An own method shadows the prototype's.
const shadowed = new Shape(1000, 3);
shadowed.area = () => -1;
results.push(["own-method", measure([shadowed, ...shapes.slice(0, 3)])]);

// A dictionary-mode instance keeps its leading slots but may own any name.
const wide = new Shape(1001, 4);
for (let index = 0; index < 200; index++) wide[`extra${index}`] = index;
wide.describe = () => "wide";
results.push(["overflow", measure([wide]), describeAll([wide])]);

// Another prototype under an identical instance shape.
const foreign = new Shape(1002, 5);
Object.setPrototypeOf(foreign, {
	area() {
		return 7;
	},
	id() {
		return 8;
	},
	describe() {
		return "foreign";
	},
});
results.push(["set-prototype", measure([foreign]), describeAll([foreign])]);

// Frozen and non-writable fields change the shape that stores guard on.
const frozen = Object.freeze(new Shape(1003, 6));
try {
	frozen.grow(1);
	results.push(["frozen", "no throw"]);
} catch (error) {
	results.push(["frozen", error.constructor.name, frozen.size]);
}
const pinned = new Shape(1004, 2);
Object.defineProperty(pinned, "size", { writable: false });
try {
	pinned.grow(1);
	results.push(["read-only", "no throw"]);
} catch (error) {
	results.push(["read-only", error.constructor.name, pinned.size]);
}

// Replacing a prototype method after admission.
const original = Shape.prototype.area;
Shape.prototype.area = function () {
	return 1;
};
results.push(["prototype-method", measure(shapes)]);
Shape.prototype.area = original;
results.push(["restored", measure(shapes)]);

class Reading {
	value = 3;
	observe(change) {
		const before = this.value;
		change(this);
		return [before, this.value, () => this.value];
	}
}
const reading = new Reading();
function observe(change) {
	return reading.observe(change);
}
function setReading(target, value) {
	Object.defineProperty(target, "value", { configurable: true, get: () => value });
}
for (let index = 0; index < 20; index++) observe(() => {});
const [before, after, later] = observe((target) => setReading(target, 7));
setReading(reading, 11);
results.push(["mutation during method", before, after, later()]);

const changedArgument = new Reading();
function argumentObserver() {
	setReading(changedArgument, 19);
	return () => {};
}
const [argumentBefore] = changedArgument.observe(argumentObserver());
results.push(["mutation during argument", argumentBefore]);

// A method inserted between an instance and the class prototype.
Object.defineProperty(Circle.prototype, "id", {
	value() {
		return -2;
	},
	configurable: true,
	writable: true,
});
results.push(["intermediate", measure(shapes)]);
delete Circle.prototype.id;
results.push(["intermediate-removed", measure(shapes)]);

// Re-evaluated classes carry fresh private names and prototypes.
function makeCounter(offset) {
	return class Counter {
		#count = 0;
		offset() {
			return offset;
		}
		step() {
			this.#count++;
			return this.#count;
		}
	};
}
const First = makeCounter(10);
const Second = makeCounter(20);
const first = new First();
const second = new Second();
const Third = makeCounter(30);
Third.prototype.step = () => -1;
function readCounterPair(counter) {
	return [counter.offset(), counter.step()];
}
results.push([
	"partial class match",
	[first, second, new Third(), second, first].map(readCounterPair),
]);
let counted = 0;
for (let index = 0; index < 20; index++) counted += first.step() + second.step();
try {
	First.prototype.step.call(second);
	results.push(["brand", "no throw"]);
} catch (error) {
	results.push(["brand", error.constructor.name, counted]);
}

// Same keys from an object literal with an unrelated prototype.
const literal = { kind: "literal", size: 9 };
results.push(["literal", literal.kind, literal.size, "area" in literal]);

// Exotic objects share shapes with instances, the empty root included, and may own
// properties outside them; a guard admits only ordinary objects.
class Point {
	x = 0;
	y = 0;
	length() {
		return "point";
	}
	sum() {
		return this.x + this.y;
	}
}
class Marker {
	length() {
		return "marker";
	}
}
function lengthKind(value) {
	return typeof value.length;
}
function pointSum(value) {
	return value.sum() + value.x;
}
const points = [];
for (let index = 0; index < 32; index++) {
	const point = new Point();
	point.x = index;
	points.push(point);
}
const markers = [new Marker(), new Marker()];
let warmed = 0;
for (let round = 0; round < 50; round++)
	for (const value of [...points, ...markers]) {
		warmed += lengthKind(value).length;
		if (value instanceof Point) warmed += pointSum(value);
	}
function argumentsOf() {
	return arguments;
}
const exotics = {
	array: () => [],
	callable: () => function () {},
	string: () => new String("abc"),
	arguments: () => argumentsOf(1, 2),
	typed: () => new Uint8Array(2),
	date: () => new Date(0),
	map: () => new Map(),
	proxy: () =>
		new Proxy(new Point(), {
			get(target, key, receiver) {
				return key === "x" ? 100 : Reflect.get(target, key, receiver);
			},
		}),
};
const exoticResults = [warmed];
for (const [name, make] of Object.entries(exotics)) {
	const fielded = make();
	if (name !== "proxy") {
		fielded.x = 3;
		fielded.y = 4;
		Object.setPrototypeOf(fielded, Point.prototype);
	}
	const bare = make();
	Object.setPrototypeOf(bare, Marker.prototype);
	exoticResults.push([name, lengthKind(fielded), pointSum(fielded), lengthKind(bare)]);
}
results.push(["exotic", exoticResults]);

// A String wrapper or arguments object on a zero-field class's prototype carries the
// instances' empty shape and prototype, but its own `length` shadows the method.
function callLength(value) {
	try {
		return value.length();
	} catch (error) {
		return error instanceof TypeError ? "not callable" : "other";
	}
}
const lengthResults = [];
for (let round = 0; round < 50; round++)
	lengthResults.push(callLength(markers[round % 2]));
for (const make of [() => new String("abc"), () => argumentsOf(), () => argumentsOf(1)]) {
	const shadowed = make();
	Object.setPrototypeOf(shadowed, Marker.prototype);
	lengthResults.push(callLength(shadowed));
}
results.push(["shadowed length", lengthResults.slice(-4)]);

// A private name stamped onto an instance through a constructor return moves its
// fields to external storage under the same shape.
class Returning {
	constructor(target) {
		return target;
	}
}
class Stamp extends Returning {
	#stamp = true;
	static has(value) {
		return #stamp in value;
	}
}
const stamped = new Point();
stamped.x = 5;
new Stamp(stamped);
stamped.y = 6;
results.push([
	"stamped",
	Stamp.has(stamped),
	pointSum(stamped),
	lengthKind(stamped),
	stamped.length(),
]);

// Method names a class shares with Arrays and collections: receivers Core brands get no
// guard, and the rest, class instances among them, still resolve through it.
class Bag {
	#items = [];
	push(value) {
		this.#items.push(value);
		return this.#items.length;
	}
	has(value) {
		return this.#items.includes(value);
	}
	get(index) {
		return this.#items[index];
	}
}
function shared(bag, values) {
	const seen = new Set();
	const list = [];
	const index = new Map();
	for (const value of values) {
		if (seen.has(value) || bag.has(value)) continue;
		seen.add(value);
		list.push(value);
		index.set(value, list.length);
		bag.push(value * 10);
	}
	return [index.get(values[0]), list.length, bag.get(0), bag.has(30)];
}
const bag = new Bag();
bag.push(3);
const sharedResults = [];
for (let round = 0; round < 40; round++)
	sharedResults.push(shared(bag, [1, 2, 1, 3, round]));
Bag.prototype.has = function (value) {
	return value === 2;
};
const plainBag = {
	items: [7],
	push(value) {
		return this.items.push(value);
	},
	has(value) {
		return this.items.includes(value);
	},
	get(index) {
		return this.items[index];
	},
};
sharedResults.push(shared(bag, [1, 2, 3]), shared(plainBag, [7, 8]));
results.push(["shared names", sharedResults.slice(-6)]);

console.log(JSON.stringify(results));
