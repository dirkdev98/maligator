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
