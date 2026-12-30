function immutableFactory(id, payload) {
	const padding = Array.from({ length: 12 }, (_, index) => ({ index }));
	return {
		read: () => id + payload.value,
		payload: () => payload,
		padding: padding.length,
	};
}

function mutableFactory(value) {
	return {
		read: () => ++value,
		set: (next) => {
			value = next;
		},
	};
}

function mixedFactory(id, mutable) {
	const fixed = () => id;
	let state = id;
	if (mutable) return { fixed, read: () => ++state };
	return { fixed, read: fixed };
}

function uninitializedFactory() {
	const read = () => later;
	let before;
	try {
		read();
	} catch (error) {
		before = error.name;
	}
	let later = { value: 17 };
	return { before, read };
}

/** Each evaluation makes other functions for the same code, with a `count` of their own. */
const counterClass = (start) => {
	let count = start;
	return class Counter {
		#start = start;
		countNow() {
			return count;
		}
		countUp() {
			count++;
		}
		startOf() {
			return this.#start;
		}
	};
};
function otherClass(value) {
	const before = value * 2;
	const after = value * 3;
	return class Other {
		sum() {
			return after - before;
		}
	};
}
function countAll(counters) {
	let sum = 0;
	for (let index = 0; index < counters.length; index++) sum += counters[index].countNow();
	return sum;
}
function startsOf(counters) {
	let sum = 0;
	for (let index = 0; index < counters.length; index++) sum += counters[index].startOf();
	return sum;
}
function countAround(counters) {
	const seen = [];
	for (const counter of counters) {
		seen.push(counter.countNow());
		counter.countUp();
		seen.push(counter.countNow());
	}
	return seen;
}

/** Awaits between calls, while others write what the methods read and replace one of them. */
async function countAwaiting(counter, other, replace) {
	const seen = [];
	for (let turn = 0; turn < 4; turn++) {
		seen.push(counter.countNow(), counter.startOf());
		await null;
		seen.push(counter.countNow(), counter.startOf());
		other.countUp();
		seen.push(counter.countNow(), other.countNow());
		if (turn === 1) replace();
		if (turn === 2) counter = other;
	}
	return seen;
}
/** Calls a closure of its own after an await that one way to the call didn't have. */
const connecting = (session) => async (steps) => {
	const seen = [];
	try {
		const { epoch } = session;
		const isActive = () => epoch === session.epoch;
		const finish = () => {
			if (!isActive()) return "left";
			session.busy = false;
			return "finished";
		};
		try {
			await steps[0];
		} catch (reason) {
			seen.push(reason, isActive());
		}
		session.epoch += steps.length - 1;
		seen.push(isActive(), finish());
	} catch (error) {
		seen.push(error.name);
	}
	return seen;
};
function initializedLate() {
	const twice = () => step() + step();
	const early = attempt(twice);
	let value = 5;
	const step = () => ++value;
	return [early, twice(), step() * 10, value];
}

/** Each evaluation makes other private names for the same code. */
const boxClass = (label) =>
	class Box {
		#held;
		#label = label;
		constructor(held) {
			this.#held = held;
		}
		get() {
			return this.#held;
		}
		set(held) {
			this.#held = held;
		}
		name() {
			return this.#label;
		}
		has(other) {
			return #held in other;
		}
	};

const attempt = (run) => {
	try {
		return run();
	} catch (error) {
		return `${error.name}: ${error.message}`;
	}
};

const scenario = process.env.COPIED_CAPTURE_CASE;
const results = [];
if (scenario === "retained") {
	const readers = [];
	for (let index = 0; index < 80; index++) {
		const payload = { value: index };
		const record = immutableFactory(index, payload);
		payload.value += 7;
		readers.push(record);
	}
	for (const record of readers)
		results.push(record.read(), record.payload().value, record.padding);
} else if (scenario === "mutable") {
	const record = mutableFactory(3);
	results.push(record.read());
	record.set(20);
	results.push(record.read(), record.read());
} else if (scenario === "mixed") {
	for (const flag of [false, true]) {
		const record = mixedFactory(11, flag);
		results.push(record.fixed(), record.read(), record.read(), record.fixed());
	}
} else if (scenario === "uninitialized") {
	const record = uninitializedFactory();
	results.push(record.before, record.read().value);
} else if (scenario === "replaced methods") {
	const [Low, High] = [counterClass(1), counterClass(1000)];
	const low = Array.from({ length: 12 }, () => new Low());
	const mixed = low.map((counter, index) => (index % 3 ? counter : new High()));
	const observe = () => {
		for (const counters of [low, mixed])
			results.push(
				countAll(counters),
				attempt(() => startsOf(counters)),
				countAround(counters),
			);
	};
	// Names that the program computes, so that the calls above still name one function.
	const [countNow, startOf] = JSON.parse('["countNow", "startOf"]');
	const own = { count: Low.prototype.countNow, start: Low.prototype.startOf };
	observe();
	Low.prototype[countNow] = High.prototype.countNow;
	observe();
	Low.prototype[startOf] = High.prototype.startOf;
	observe();
	Low.prototype[startOf] = own.start;
	Low.prototype[countNow] = otherClass(7).prototype.sum;
	observe();
	Low.prototype[countNow] = own.count.bind(null);
	observe();
	Low.prototype[countNow] = own.count;
	low[4][countNow] = High.prototype.countNow;
	observe();
	Object.setPrototypeOf(low[5], High.prototype);
	observe();
} else if (scenario === "private names") {
	const [Red, Blue] = [boxClass("red"), boxClass({ label: "blue" })];
	class Lid extends Red {
		get() {
			return [super.get()];
		}
	}
	const boxes = [new Red(1), new Blue("two"), new Lid({ three: 3 }), new Red(NaN)];
	for (let turn = 0; turn < 40; turn++) {
		const box = boxes[turn % boxes.length];
		results.push(box.get(), box.name(), box.has(boxes[(turn + 1) % boxes.length]));
		box.set({ turn });
	}
	Red.prototype.get = Blue.prototype.get;
	for (const box of boxes) results.push(attempt(() => box.get()));
	for (const other of [null, undefined, 1, {}, new Proxy(boxes[0], {})])
		results.push(attempt(() => Blue.prototype.get.call(other) ?? "nothing"));
} else if (scenario === "suspended") {
	const [Low, High] = [counterClass(1), counterClass(1000)];
	const seen = countAwaiting(new Low(), new High(), () => {
		Low.prototype[JSON.parse('"countNow"')] = High.prototype.countNow;
	});
	new Low().countUp();
	results.push(seen);
	for (const steps of [["ready"], [Promise.reject("refused"), "again"]])
		results.push(connecting({ epoch: 1 })(steps));
} else if (scenario === "initialized late") {
	results.push(initializedLate(), initializedLate());
} else throw new Error(`unknown scenario ${scenario}`);
Promise.all(results).then((settled) => console.log(JSON.stringify(settled)));
