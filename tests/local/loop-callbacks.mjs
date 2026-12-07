import replaceThroughArguments from "./loop-callbacks-sloppy.cjs";

function evaluate(callback, values) {
	const results = [];
	for (let i = 0; i < values.length; i++) {
		try {
			results.push(callback(values[i], i));
		} catch (error) {
			results.push([i, error.name ?? error]);
		}
	}
	return results;
}

function bits(x) {
	if ((x & 255) === 13) throw 13;
	return (x ^ 37) & 255;
}

function observe(first) {
	return [this === undefined, new.target === undefined, arguments.length, first];
}

let coercions = 0;
const values = [
	5.75,
	"260",
	true,
	null,
	undefined,
	{
		valueOf() {
			return ++coercions;
		},
	},
	13,
	Symbol(),
	4n,
];
const callbacks = [bits, observe];
const holder = {
	get callback() {
		return callbacks.shift();
	},
};
console.log(JSON.stringify(evaluate(holder.callback, values)), coercions);
const observeCall = holder.callback;
console.log(
	JSON.stringify(
		evaluate(
			new Proxy(observeCall, {
				apply(fn, receiver, args) {
					return Reflect.apply(fn, receiver, args.slice(0, args[1]));
				},
			}),
			[1, 2, 3],
		),
	),
);

function replace(callback, replacement) {
	const seen = [];
	for (let index = 0; index < 3; index++) {
		seen.push(callback(index));
		if (index === 0) callback = replacement;
	}
	return seen;
}

console.log(JSON.stringify(replace(observeCall, bits)));
console.log(JSON.stringify(replaceThroughArguments(observeCall, bits)));
console.log(JSON.stringify(evaluate(null, [1, 2])));

let lookups = 0;
const receiver = {
	offset: 31,
	get callback() {
		lookups++;
		return lookups === 2 ? subtract : add;
	},
};
function add(value) {
	return this.offset + value;
}
function subtract(value) {
	return this.offset - value;
}
function callGetter(object) {
	const results = [];
	for (let i = 0; i < 3; i++) results.push(object.callback(i));
	return results;
}
console.log(JSON.stringify(callGetter(receiver)), lookups);

function descend(callback) {
	for (let i = 0; i < 2; i++) callback();
}

const recurse = new Proxy(() => descend(recurse), {});
try {
	descend(recurse);
} catch (error) {
	console.log(error.name);
}
