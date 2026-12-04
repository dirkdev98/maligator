function accumulator(initial) {
	let value = initial;
	function update(items) {
		let sum = 0;
		for (let i = 0; i < items.length; i++) {
			value += items[i];
			sum += value;
		}
		return sum;
	}
	return {
		update,
		get: () => value,
		set: (next) => {
			value = next;
		},
	};
}

const counter = accumulator(0);
for (const items of [[2, 3], [], [1, 2147483647, 0.5]]) {
	console.log("sum", counter.update(items), counter.get());
}
counter.set(0);
console.log("change type", counter.update([1, "x", 2]), counter.get());
counter.set(1);
const inputs = [2, 0, 4];
Object.defineProperty(inputs, 1, {
	get() {
		console.log("getter", counter.get());
		counter.set(20);
		return {
			valueOf() {
				console.log("valueOf", counter.get());
				counter.set(40);
				return 5;
			},
		};
	},
});
console.log("reentry", counter.update(inputs), counter.get());

counter.set(0);
const inherited = [2, , 4];
const prototype = Object.create(Array.prototype);
Object.defineProperty(prototype, 1, {
	get() {
		console.log("inherited", counter.get());
		counter.set(12);
		return 3;
	},
});
Object.setPrototypeOf(inherited, prototype);
console.log("prototype result", counter.update(inherited), counter.get());

const proxy = new Proxy([1, 2], {
	get(target, key) {
		console.log("proxy", key, counter.get());
		return Reflect.get(target, key);
	},
});
console.log("proxy result", counter.update(proxy), counter.get());

function visit(readers, steps) {
	let captured = 0;
	function loop(index) {
		let total = 0;
		for (let j = 0; j < steps.length; j++) {
			captured = j + steps[j];
			total += readers[index]();
		}
		return total;
	}
	readers.push(() => captured);
	return { loop, read: () => captured };
}
const shared = [];
const first = visit(shared, [1, 5]);
const second = visit(shared, [3, 7]);
console.log(
	"activation",
	first.loop(0),
	second.loop(0),
	second.loop(1),
	first.read(),
	second.read(),
);

function iterationBindings() {
	const read = [];
	for (let i = 0; i < 4; i++) {
		read.push(() => ++i);
	}
	return read.map((next) => next()).join();
}
console.log("loop bindings", iterationBindings());

const throwing = [2, 3, 0];
Object.defineProperty(throwing, 2, {
	get() {
		throw new RangeError("element");
	},
});
try {
	counter.update(throwing);
} catch (error) {
	console.log("caught", error.name, counter.get());
}

function scale(start) {
	let value = start;
	function multiply(items) {
		for (let i = 0; i < items.length; i++) value = value * items[i];
		return value;
	}
	return { multiply, read: () => value };
}
const product = scale(-0);
console.log("signed zero", Object.is(product.multiply([1, 2]), -0));
console.log("nonfinite", String(product.multiply([Infinity])), String(product.read()));

function watchedLoop(observe) {
	let value = 0;
	const read = () => value;
	for (let i = 0; i < 4; i++) {
		value += i;
		observe(read);
	}
	return value;
}
const observations = [];
console.log(
	"ordinary call",
	watchedLoop(Function.prototype.call.bind((read) => observations.push(read()), null)),
	observations.join(","),
);

function mapper() {
	let calls = 0,
		total = 0;
	const inspect = () => [calls, total].join("/");
	const receiver = { offset: 1 };
	const callback = function (item) {
		calls++;
		const value = Number(item ?? 0) + (this?.offset ?? 0);
		total += value;
		return value;
	};
	return { run: (items) => items.map(callback, receiver), receiver, inspect };
}

const map = mapper();
console.log("map", map.run([2, 3, 4]).join(), map.inspect());
const observe = {
	valueOf() {
		console.log("coerce", map.inspect());
		return 7;
	},
};
console.log("mixed", map.run([1, , observe, 2147483647]).join(), map.inspect());
Object.defineProperty(map.receiver, "offset", {
	get() {
		console.log("offset", map.inspect());
		throw new RangeError("offset");
	},
});
try {
	map.run([2]);
} catch (error) {
	console.log("map caught", error.name, map.inspect());
}

function* suspend(readers, observe) {
	let value = 0;
	for (let i = 0; i < 3; i++) {
		const read = () => [i, value].join("/");
		readers.push(read);
		value += i;
		observe(read);
		value += yield read();
	}
}
const readers = [];
const sequence = suspend(
	readers,
	Function.prototype.call.bind((read) => console.log("call", read()), null),
);
console.log("yield", sequence.next().value);
console.log("yield", sequence.next(2).value);
console.log("yield", sequence.next(4).value);
console.log("done", sequence.next(6).done, readers.map((read) => read()).join(","));
