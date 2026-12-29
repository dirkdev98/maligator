// Loops that read, store to and call what one object from before the loop has, in every state
// that the fast version of such a loop has to notice.
class Gauge {
	constructor(gain, offset) {
		this.gain = gain;
		this.offset = offset;
		this.count = 0;
	}
	step(value) {
		return value * 2 + this.offset;
	}
}
class Tagged extends Gauge {
	tag = "t";
}
const LENGTH = 24;

function scaled(held, limit) {
	let sum = 0;
	for (let index = 0; index < limit; index++) sum += index * held.gain + held.offset;
	return sum;
}
function counted(held, limit) {
	let sum = 0;
	for (let index = 0; index < limit; index++) {
		held.count += index;
		sum += held.count;
	}
	return sum;
}
function called(held, limit) {
	let sum = 0;
	for (let index = 0; index < limit; index++) sum += held.step(index);
	return sum;
}
function sometimes(held, limit) {
	let sum = 0;
	for (let index = 0; index < limit; index++) if (index > 20) sum += held.gain;
	return sum;
}
function shared(held, limit) {
	return twice(held, held, limit);
}
function twice(left, right, limit) {
	let sum = 0;
	for (let index = 0; index < limit; index++) {
		left.count += index;
		sum += right.count + right.offset;
	}
	return sum;
}
function caught(held, limit) {
	let [sum, errors] = [0, 0];
	for (let index = 0; index < limit; index++) {
		try {
			sum += held.gain * index;
		} catch {
			errors++;
		}
	}
	return `${sum} ${errors}`;
}
const loops = [scaled, counted, called, sometimes, shared, caught];

// A read or a store that met objects of two shapes keeps its loop from the fast version, so
// one process shows that version only the first state after its warm-up. STATE names it.
const { STATE } = process.env;
const WARM = "same class";
function runs(name) {
	if (STATE !== "names") return [undefined, WARM, name].includes(STATE) || name === WARM;
	if (name !== WARM) console.log(`state ${name}`);
	return false;
}

const attempt = (run) => {
	try {
		return String(run());
	} catch (error) {
		return `${error.constructor.name} ${error.message.length > 0}`;
	}
};
const report = (name, make, limit = LENGTH) => {
	if (!runs(name)) return;
	console.log(name);
	for (const run of loops) {
		const held = make();
		console.log(
			"",
			run.name,
			attempt(() => run(held, limit)),
			attempt(() => `${held.count} ${Object.keys(held)}`),
		);
	}
};
const gauge = (gain = 3, offset = 5) => new Gauge(gain, offset);
const changed = (change) => () => {
	const held = gauge();
	return change(held) ?? held;
};

for (let round = 0; round < 3; round++) report(WARM, gauge);
report("no turns", gauge, 0);
report("null without turns", () => null, 0);
report("null", () => null);
report("null in few turns", () => null, 20);
report("undefined", () => undefined);
report("number", () => 9);
report("string", () => "held");
report("array", () => Object.assign([1, 2], gauge()));
report("subclass", () => new Tagged(3, 5));
report(
	"more properties",
	changed((held) => {
		held.extra = 1;
	}),
);
report(
	"many properties",
	changed((held) => {
		for (let at = 0; at < 60; at++) held[`p${at}`] = at;
	}),
);
report(
	"deleted field",
	changed((held) => {
		delete held.offset;
	}),
);
report("frozen", changed(Object.freeze));
report(
	"read-only field",
	changed((held) => {
		Object.defineProperty(held, "count", { writable: false });
	}),
);
report(
	"accessors",
	changed((held) => {
		let count = 0;
		Object.defineProperty(held, "count", {
			get: () => count,
			set: (to) => (count = to - 1),
		});
		Object.defineProperty(held, "gain", { get: () => ++count });
	}),
);
report(
	"own method",
	changed((held) => {
		held.step = (value) => value;
	}),
);
report(
	"another prototype",
	changed((held) => {
		Object.setPrototypeOf(held, { step: () => 1000 });
	}),
);
report(
	"no prototype",
	changed((held) => {
		Object.setPrototypeOf(held, null);
	}),
);
report(
	"proxy",
	changed((held) => new Proxy(held, {})),
);
report("strings", () => gauge("3", "5"));
report("fractions", () => gauge(0.5, -0));
report("large numbers", () => gauge(2 ** 30, 2 ** 31 - 1));
report("nothing in it", () => gauge(undefined, null));
report("big integers", () => gauge(3n, 5n));

// The object changes while the loop runs, by a conversion that the loop does.
const changing = (name, change) =>
	report(name, () => {
		const held = gauge();
		let turns = 0;
		const valueOf = () => {
			if (++turns === 4) change(held);
			return 2;
		};
		held.gain = { valueOf };
		held.offset = { valueOf };
		return held;
	});
changing("gets a property", (held) => (held.extra = 1));
changing("loses a field", (held) => delete held.offset);
changing("becomes frozen", Object.freeze);
changing("gets a number", (held) => (held.gain = 7));
changing("gets another method", (held) => (held.step = () => 1));
changing("gets another prototype", (held) =>
	Object.setPrototypeOf(held, { step: () => 2 }),
);

// Objects of a variable of the module, which the guard reads once.
const gauges = [gauge(1, 2), gauge(3, 4)];
const first = gauges[Number(process.argv[9] ?? 0)];
function ofVariable(limit) {
	let sum = 0;
	for (let index = 0; index < limit; index++) sum += first.step(index) + first.gain;
	return sum;
}
for (const limit of [LENGTH, 0, LENGTH]) console.log("variable", ofVariable(limit));
if (runs("changed object of a variable")) {
	first.extra = 1;
	console.log("changed object of a variable", ofVariable(LENGTH));
}
if (runs("changed method of a variable")) {
	Gauge.prototype.step = (value) => value;
	console.log("changed method of a variable", ofVariable(LENGTH));
}

// The object that a loop stores to is also where the objects that it calls have their method.
// Another object with the same fields teaches the store its shape.
class Counter {
	next() {
		return 1;
	}
}
const { next } = Counter.prototype;
const home = { next };
const counters = Array.from({ length: LENGTH }, () => Object.create(home));
function rehomed(object, method) {
	let sum = 0;
	for (let index = 0; index < counters.length; index++) {
		sum += counters[index].next();
		object.next = method;
	}
	return sum;
}
for (let round = 0; round < 3; round++) rehomed({ next }, next);
if (runs("stores another method where it is called"))
	console.log(
		"rehomed",
		rehomed(home, () => 5),
	);
