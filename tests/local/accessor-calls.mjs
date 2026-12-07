// Static loads and stores of a name that a class defines as an accessor call that
// accessor directly once their probe proves the receiver resolves to it; every other
// receiver must keep ordinary [[Get]] and [[Set]] semantics.
const lines = [];
const show = (label, value) => lines.push(`${label}: ${value}`);

class Temperature {
	#celsius = 0;
	get celsius() {
		return this.#celsius;
	}
	set celsius(value) {
		this.#celsius = value;
	}
	get fahrenheit() {
		return this.#celsius * 1.8 + 32;
	}
}

class Gauge extends Temperature {
	reads = 0;
}

function readCelsius(value) {
	return value.celsius;
}
function writeCelsius(value, next) {
	value.celsius = next;
}
function readFahrenheit(value) {
	return value.fahrenheit;
}

const temperature = new Temperature();
let total = 0;
for (let round = 0; round < 2000; round++) {
	temperature.celsius = round & 15;
	total += temperature.celsius + temperature.fahrenheit;
}
show("loop", total);

const gauge = new Gauge();
writeCelsius(gauge, 21);
show("subclass", `${readCelsius(gauge)} ${readFahrenheit(gauge)}`);

const shadowed = new Temperature();
Object.defineProperty(shadowed, "celsius", { value: 99, writable: true });
show("own data shadows", readCelsius(shadowed));
writeCelsius(shadowed, 7);
show("own data write", `${shadowed.celsius} ${readFahrenheit(shadowed)}`);

// Parsed receivers keep data properties of these names out of the compiler's view.
const plain = JSON.parse('{"celsius": 5}');
show("plain object", readCelsius(plain));
writeCelsius(plain, 6);
show("plain write", plain.celsius);
show("primitive", readCelsius(42));
show("missing", readCelsius({}));
show("array", readCelsius(Object.assign([], JSON.parse('{"celsius": 3}'))));
const proxy = new Proxy(new Temperature(), {
	get(target, key) {
		return key === "celsius" ? "trapped" : Reflect.get(target, key);
	},
});
show("proxy", readCelsius(proxy));
for (const unbranded of [
	Object.create(temperature),
	Object.create(Temperature.prototype),
]) {
	try {
		readCelsius(unbranded);
	} catch (error) {
		show("unbranded getter throws", error instanceof TypeError);
	}
}

const original = Object.getOwnPropertyDescriptor(Temperature.prototype, "celsius");
Object.defineProperty(Temperature.prototype, "celsius", {
	get() {
		return "redefined";
	},
	set(value) {
		lines.push(`redefined setter ${value}`);
	},
	configurable: true,
});
show("redefined getter", readCelsius(temperature));
writeCelsius(temperature, 1);
Object.defineProperty(Temperature.prototype, "celsius", original);
show("restored getter", readCelsius(temperature));

class ReadOnly {
	get kelvin() {
		return "read only";
	}
}
const readOnly = new ReadOnly();
show("getter only", readOnly.kelvin);
try {
	readOnly.kelvin = 3;
} catch (error) {
	show("missing setter throws", error instanceof TypeError);
}

class Throwing {
	get boom() {
		throw new RangeError("boom");
	}
}
function readBoom(value) {
	return value.boom;
}
for (const value of [new Throwing(), new Throwing()]) {
	try {
		readBoom(value);
	} catch (error) {
		show("getter throws", error instanceof RangeError);
	}
}

const mixed = [
	new Temperature(),
	JSON.parse('{"fahrenheit": "data"}'),
	new Gauge(),
	7,
	new Temperature(),
];
show("mixed receivers", mixed.map((value) => String(readFahrenheit(value))).join(","));
const seen = [];
for (let round = 0; round < 50; round++) {
	for (const value of mixed) {
		if (typeof value === "object") value.celsius = round;
		seen.push(String(value.fahrenheit));
	}
}
show("mixed in a loop", seen.slice(-mixed.length).join(","));
show("mixed written", mixed.map((value) => String(value.celsius)).join(","));

function makeMeter(offset) {
	let reads = 0;
	return class Meter {
		get sample() {
			if (++reads === 3) throw new RangeError();
			return offset + reads;
		}
		sampleMeter() {
			return this.sample;
		}
	};
}
const First = makeMeter(10);
const Second = makeMeter(20);
const meter = new Second();
const sample = () => First.prototype.sampleMeter.call(meter);
show("borrowed method", sample());
Object.defineProperty(meter, "sample", { value: 3, configurable: true });
show("shadowed getter", sample());
delete meter.sample;
show("restored meter", sample());
try {
	sample();
} catch (error) {
	show("third read throws", error.name);
}
Object.defineProperty(
	Second.prototype,
	"sample",
	Object.getOwnPropertyDescriptor(First.prototype, "sample"),
);
show("getter from another evaluation", sample());

function borrowed(ctor) {
	return ctor.prototype.read.call(meter);
}
function Reader() {}
Reader.prototype.read = function () {
	return this === meter ? "original" : "wrong receiver";
};
show("original prototype method", borrowed(Reader));
Reader.prototype.read = function () {
	return "replacement";
};
show("replaced prototype method", borrowed(Reader));
const method = Reader.prototype.read;
Object.setPrototypeOf(method, {
	call(receiver) {
		return this === method && receiver === meter ? "inherited call" : "wrong receiver";
	},
});
show("reparented method call", borrowed(Reader));
method.call = () => "own call";
show("shadowed method call", borrowed(Reader));
const replaced = Reader.prototype;
Reader.prototype = Object.create({
	read() {
		return "inherited";
	},
});
show("replaced prototype", borrowed(Reader));
Object.defineProperty(replaced, "read", {
	get() {
		return () => (this === replaced ? "getter" : "wrong receiver");
	},
});
Reader.prototype = replaced;
show("restored prototype with getter", borrowed(Reader));

// A getter read in a helper that inlining carries into a loop, around an instanceof
// whose right side owns a @@hasInstance that changes between iterations.
function hasInstanceReads() {
	let calls = 0;
	class Match {
		static [Symbol.hasInstance](value) {
			calls++;
			return value?.match === true;
		}
	}
	let item = { match: true };
	class Matcher {
		get matches() {
			return item instanceof Match;
		}
	}
	const matcher = new Matcher();
	function readMatch() {
		return matcher.matches;
	}
	function readRounds(changes) {
		const runs = [];
		for (let round = 0; round < 1200; round++) {
			changes.get(round)?.();
			let result;
			try {
				result = String(readMatch());
			} catch (error) {
				result = error.name;
			}
			const last = runs.at(-1);
			if (last?.result === result) last.count++;
			else runs.push({ result, count: 1 });
		}
		return runs.map(({ result, count }) => `${result}x${count}`).join(",");
	}
	const define = (descriptor) =>
		Object.defineProperty(Match, Symbol.hasInstance, {
			configurable: true,
			...descriptor,
		});
	const changes = new Map([
		[100, () => (item = Object.create({ match: true }))],
		[200, () => define({ value: (value) => value === item })],
		[300, () => (item = { match: true })],
		[400, () => delete Match[Symbol.hasInstance]],
		[500, () => (item = new Match())],
		[
			600,
			() =>
				define({
					value() {
						throw new RangeError("no match");
					},
				}),
		],
		[700, () => define({ value: 1 })],
		[750, () => define({ get: () => () => (calls++, true) })],
		[
			800,
			() =>
				Object.defineProperty(matcher, "matches", { value: "own", configurable: true }),
		],
		[900, () => delete matcher.matches],
		[
			1000,
			() =>
				Object.defineProperty(Matcher.prototype, "matches", {
					get: () => "redefined",
					configurable: true,
				}),
		],
	]);
	show("instanceof getter rounds", readRounds(changes));
	show("instanceof hook calls", calls);
}
hasInstanceReads();

function instanceActivations(depth, borrowed) {
	let calls = 0;
	class Parent {
		static [Symbol.hasInstance](value) {
			return this === Match && value;
		}
	}
	class Match extends Parent {
		static [Symbol.hasInstance](value) {
			calls++;
			return value.match;
		}
	}
	const sample = { match: "yes" };
	const bound = Match.bind(null);
	const own = Match[Symbol.hasInstance];
	if (depth) instanceActivations(0, own);
	let results = "";
	for (let i = 0; i < 7; i++) {
		if (i === 1) sample.match = 0;
		if (i === 2) Match[Symbol.hasInstance] = borrowed ?? own;
		if (i === 3) delete Match[Symbol.hasInstance];
		if (i === 4) Object.defineProperty(bound, Symbol.hasInstance, { value: undefined });
		if (i === 5) Object.defineProperty(Match, Symbol.hasInstance, { value: undefined });
		const item = i === 6 ? new Match() : sample;
		results += Number(item instanceof Match) + "/" + Number(item instanceof bound) + " ";
	}
	show("method activation " + depth, results + calls);
}
instanceActivations(1);

// A name a few classes define as getters probes for any of them; the call inlines each
// behind its callee check, and every other receiver keeps the site's own access.
class Square {
	constructor(side) {
		this.side = side;
	}
	get area() {
		return this.side * this.side;
	}
}
class Circle {
	constructor(radius) {
		this.radius = radius;
	}
	get area() {
		return 3 * this.radius * this.radius;
	}
}
function sumAreas(shapes, rounds) {
	let total = 0;
	for (let round = 0; round < rounds; round++)
		total += shapes[round % shapes.length].area;
	return total;
}
const shapes = [new Square(2), new Circle(1), new Square(3)];
show("shared getter name", sumAreas(shapes, 3000));
Object.defineProperty(Circle.prototype, "area", {
	get() {
		return -this.radius;
	},
	configurable: true,
});
show("shared getter redefined", sumAreas(shapes, 400));
const ownArea = new Circle(5);
Object.defineProperty(ownArea, "area", { value: 1000 });
show("shared getter own data", sumAreas([ownArea, ...shapes], 400));
const movedSquare = Object.setPrototypeOf(new Square(6), Circle.prototype);
movedSquare.radius = 2;
show("shared getter moved", sumAreas([movedSquare, shapes[0]], 4));
const trappedSquare = new Proxy(new Square(7), {
	get: (target, key) => (key === "area" ? "trapped" : Reflect.get(target, key)),
});
show("shared getter proxy", sumAreas([trappedSquare], 3));

console.log(lines.join("\n"));
