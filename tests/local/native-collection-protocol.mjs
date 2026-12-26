// Prints what loops, patterns and array methods do once a program changes the prototypes
// that they go through, at sites that saw the original ones.
const log = (name, ...values) => console.log(name, JSON.stringify(values));

function first(iterable) {
	for (const item of iterable) return item;
	return "none";
}
function joined(iterable) {
	let text = "";
	for (const item of iterable) text += `${item};`;
	return text;
}
function pairs(iterable) {
	let text = "";
	for (const [key, value] of iterable) text += `${key}=${value};`;
	return text;
}
function firstPair(iterable) {
	for (const [key, value] of iterable) return `${key}=${value}`;
	return "none";
}
function keys(iterable) {
	let text = "";
	for (const [key] of iterable) text += `${key};`;
	return text;
}
const swap = ([x, y]) => `${y},${x}`;
const spread = (iterable) => String([...iterable]);
const store = (list, value) => {
	list[0] = value;
	return list;
};
const append = (list, value) => list.push(value);
const remove = (list) => list.pop();
// Without an iterable, whose protocol the constructors follow too.
const map = () => new Map().set("a", 1).set("b", 2);
const set = () => new Set().add(1).add(2);
const all = () => [
	first([5, 6, 7]),
	first(set()),
	first("xy"),
	joined([1, 2]),
	joined(set()),
	pairs(map()),
	pairs([[3, 4]]),
	firstPair(map()),
	keys(map()),
	swap([1, 2]),
	swap(set()),
	spread([1, 2]),
	spread(set()),
	spread(map()),
];
const warm = () => {
	for (let round = 0; round < 50; round++) {
		all();
		remove(store([append([], 1)], 2));
	}
};
/** Runs the sites while `target[key]` is what `descriptor` says, and again after that. */
const changed = (name, target, key, descriptor) => {
	const original = Object.getOwnPropertyDescriptor(target, key);
	warm();
	Object.defineProperty(target, key, { configurable: true, ...descriptor });
	const during = all();
	if (original === undefined) delete target[key];
	else Object.defineProperty(target, key, original);
	log(name, during, all());
};
const prototypeOf = (iterable) => Object.getPrototypeOf(iterable[Symbol.iterator]());
const arrays = prototypeOf([]);
const maps = prototypeOf(map());
const iterators = Object.getPrototypeOf(arrays);

let returned = "";
changed("inherited return", iterators, "return", {
	value() {
		returned += `${this[Symbol.toStringTag]} ${this.next().value};`;
		return {};
	},
});
log("returned", returned);

let steps = 0;
for (const [name, prototype] of [
	["array", arrays],
	["map", maps],
]) {
	const { next } = prototype;
	changed(`${name} next`, prototype, "next", {
		value() {
			steps++;
			return next.call(this);
		},
	});
	log("steps", steps);
}
changed("array iterator", Array.prototype, Symbol.iterator, {
	value: function* () {
		yield "changed";
		yield "twice";
	},
});
changed("map iterator", Map.prototype, Symbol.iterator, {
	value: function* () {
		yield ["changed", 0];
	},
});

warm();
const { push, pop } = Array.prototype;
Array.prototype.push = (value) => `pushed ${value}`;
Array.prototype.pop = () => "popped";
const replaced = [append([], 1), remove([1])];
Object.assign(Array.prototype, { push, pop });
log("methods", replaced, append([], 1), remove([1]));

// The accessor counts in strings, since arrays of its own would run it again.
let stores = "";
changed("inherited element", Array.prototype, 0, {
	get: () => "inherited",
	set: (value) => (stores += `${value};`),
});
warm();
Object.defineProperty(Array.prototype, 0, {
	get: () => "inherited",
	set: (value) => (stores += `${value};`),
	configurable: true,
});
stores = "";
const written = store([], 5);
const pushed = [];
const pushedLength = append(pushed, 6);
const stored = store([1], 7);
const removed = remove([,]);
const holes = [joined([, 2]), swap([, 3]), spread([, 4]), Object.keys([...[, 4]]).length];
delete Array.prototype[0];
log("inherited accessor", stores, stored, removed, holes);
log("lengths", written.length, 0 in written, pushedLength, pushed.length, 0 in pushed);
