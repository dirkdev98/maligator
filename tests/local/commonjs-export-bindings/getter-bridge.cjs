"use strict";

const define = Object.defineProperty;
const getOwnPropertyNames = Object.getOwnPropertyNames;

function expose(target, definitions) {
	for (const name in definitions)
		define(target, name, { get: definitions[name], enumerable: true });
}

function publish(source) {
	const target = {};
	for (const name of getOwnPropertyNames(source))
		define(target, name, {
			get: () => source[name],
			enumerable: true,
			configurable: process.env.BINDING_CASE === "getter-redefine",
		});
	return target;
}

function invoke(step) {
	return step + 3;
}

function replace() {
	module.exports = new Proxy(
		{},
		{
			get(_target, name) {
				if (name !== "invoke") throw new Error(String(name));
				return (step) => step * 2;
			},
		},
	);
}

function advance() {
	rate = { amount: rate.amount + 1 };
}

const backing = {};
expose(backing, {
	invoke: () => invoke,
	rate: () => rate,
	replace: () => replace,
	advance: () => advance,
});
module.exports = publish(backing);

if (process.env.BINDING_CASE === "getter-cycle") {
	try {
		console.log(require("./getter-reader.cjs").rate());
	} catch (error) {
		console.log(error.name);
	}
}

let rate = { amount: 5 };
0 && (module.exports = { advance, invoke, rate, replace });
