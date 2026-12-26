// Built-in functions that the program replaces after code has called them.
const isArray = (x) => (Array.isArray(x) ? "array" : "other");
const multiply = (a, b) => Math.imul(a, b);
const sign = (x) => Math.sign(x);
const unit = (text, at) => text.charCodeAt(at);
const cut = (text, from) => text.slice(from);
const call = (f, receiver, value) => f.call(receiver, value);
const apply = (f, receiver, ...rest) => f.apply(receiver, rest);
const count = (...given) => given.length;

function report() {
	const answers = [
		isArray([]),
		multiply(2, 3),
		sign(-2),
		unit("abc", 1),
		cut("abc", 1),
		call(count, null, 1),
		apply(count, null, 1, 2),
	];
	console.log(answers.join());
}

report();
const { charCodeAt, slice } = String.prototype;
const originals = { call: Function.prototype.call, apply: Function.prototype.apply };
Array.isArray = () => false;
Math.imul = () => "imul";
Math.sign = () => "sign";
String.prototype.charCodeAt = () => "charCodeAt";
String.prototype.slice = () => "slice";
Function.prototype.call = (...given) => `call ${given.length}`;
Function.prototype.apply = (receiver, list) => `apply ${list.length}`;
report();
delete String.prototype.charCodeAt;
delete Math.sign;
for (const missing of [() => unit("abc", 1), () => sign(1)])
	try {
		missing();
	} catch (error) {
		console.log(error.name);
	}
Object.assign(Function.prototype, originals);
Object.assign(String.prototype, { charCodeAt, slice });
Math.sign = Number;
report();

// The same for functions that the runtime enters another way, and for what iterates an array.
const collect = (map, key, value) => {
	const values = [];
	values.push(map.set(key, value) === map, map.get(key), map.has(key));
	values.push(String(value), Boolean(value), Number.isInteger(value));
	return values.join();
};
const copies = (array) => [
	Array.from(array).join(),
	new Int8Array(array).join(),
	Int8Array.from(array).join(),
	String(new Array(2).fill(1)),
];
console.log(collect(new Map(), "key", 1), ...copies([1, 2]));
const { get } = Map.prototype;
const { push } = Array.prototype;
const { String: text, Boolean: truth } = globalThis;
const { isInteger } = Number;
Map.prototype.get = () => "get";
Array.prototype.push = function (...values) {
	for (const value of values) this[this.length] = `pushed ${value}`;
};
globalThis.String = () => "String";
globalThis.Boolean = () => "Boolean";
Number.isInteger = () => "isInteger";
console.log(collect(new Map(), "key", 1));
Map.prototype.get = get;
Array.prototype.push = push;
Object.assign(globalThis, { String: text, Boolean: truth });
Number.isInteger = isInteger;
console.log(collect(new Map(), "key", 1));

const values = Array.prototype[Symbol.iterator];
Array.prototype[Symbol.iterator] = function* () {
	yield 7;
};
console.log(...copies([1, 2]));
Array.prototype[Symbol.iterator] = values;
const steps = Object.getPrototypeOf([][Symbol.iterator]());
const { next } = steps;
let extra = 0;
steps.next = function () {
	const step = next.call(this);
	return step.done || extra++ > 3
		? { done: true }
		: { done: false, value: step.value + 1 };
};
const stepped = copies([1, 2]);
steps.next = next;
console.log(stepped.join(" "));

const written = [];
Object.defineProperty(Array.prototype, 1, {
	get: () => "inherited",
	set: (value) => written.push(value),
	configurable: true,
});
const holes = new Array(3).fill("own");
const answers = [
	holes[1],
	[0, , 2].includes("inherited"),
	Array.from([0, , 2])[1],
	[0, , 2].at(1),
];
delete Array.prototype[1];
console.log(answers.join(), written.join(), 1 in holes);
