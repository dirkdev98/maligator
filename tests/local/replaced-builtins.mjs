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

// Functions of `Math` and `Number` that compiled code computes or calls by their symbol, each
// from one place in the source: as they are, replaced in several ways, and put back.
const computed = {
	clz32: (x) => Math.clz32(x),
	fround: (x) => Math.fround(x),
	f16round: (x) => Math.f16round(x),
	pow: (x) => Math.pow(x, 2),
	hypot: (x) => Math.hypot(x),
	atan2: (x) => Math.atan2(x, Infinity),
	cbrt: (x) => Math.cbrt(x),
	exp: (x) => Math.exp(x),
	expm1: (x) => Math.expm1(x),
	log: (x) => Math.log(x + 1),
	log1p: (x) => Math.log1p(x),
	log10: (x) => Math.log10(x + 1),
	log2: (x) => Math.log2(x + 1),
	sin: (x) => Math.sin(x),
	cos: (x) => Math.cos(x),
	tan: (x) => Math.tan(x),
	asin: (x) => Math.asin(x),
	acos: (x) => Math.acos(x + 1),
	atan: (x) => Math.atan(x),
	sinh: (x) => Math.sinh(x),
	cosh: (x) => Math.cosh(x),
	tanh: (x) => Math.tanh(x),
	asinh: (x) => Math.asinh(x),
	acosh: (x) => Math.acosh(x + 1),
	atanh: (x) => Math.atanh(x),
	isSafeInteger: (x) => Number.isSafeInteger(x),
};
const attempt = (run) => {
	try {
		return String(run());
	} catch (error) {
		return error.name;
	}
};
for (const [name, compute] of Object.entries(computed)) {
	const owner = name === "isSafeInteger" ? Number : Math;
	const original = Object.getOwnPropertyDescriptor(owner, name);
	const seen = [compute(0)];
	owner[name] = (...given) => `${name} of ${given.join()}`;
	seen.push(compute(0));
	let reads = 0;
	Object.defineProperty(owner, name, { get: () => () => ++reads, configurable: true });
	seen.push(compute(0), compute(0));
	delete owner[name];
	seen.push(attempt(() => compute(0)));
	Object.defineProperty(owner, name, original);
	seen.push(compute(0));
	console.log(name, ...seen);
}

const sines = (from, to, replaceAt) => {
	let sum = 0;
	for (let at = from; at < to; at++) {
		if (at === replaceAt) Math.sin = (x) => x * 1000;
		sum += Math.sin(at * 0);
		sum += Math.sin({ valueOf: () => at }) > 1 ? 1 : 0;
	}
	return sum;
};
const { sin, pow } = Math;
console.log(sines(0, 6, -1), sines(0, 6, 3));
Math.sin = sin;
const replacing = { valueOf: () => ((Math.sin = () => "late"), 0) };
console.log(Math.sin(replacing), Math.sin(0));
Math.sin = sin;
Math.pow = () => "pow";
console.log(3 ** 2, computed.pow(3));
Math.pow = pow;
const own = globalThis.Math;
globalThis.Math = { sin: () => "own", pow: () => "own" };
console.log(
	computed.sin(0),
	computed.pow(3),
	attempt(() => computed.exp(0)),
	3 ** 2,
);
globalThis.Math = own;
console.log(computed.sin(0), computed.pow(3), computed.exp(0));
