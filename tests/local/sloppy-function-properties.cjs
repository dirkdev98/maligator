// Prints one JSON line per case: its name and its result or the name of the error it throws.
function observe(name, run) {
	let result;
	try {
		result = run();
	} catch (error) {
		result = error.name;
	}
	console.log(JSON.stringify([name, result]));
}
function legacyKeys(object) {
	return Reflect.ownKeys(object).filter((key) => key === "caller" || key === "arguments");
}

function declared() {}
const strictScope = (function () {
	"use strict";
	return {
		nested: function () {},
		evaluated: eval("(function () {})"),
	};
})();
const functions = {
	"a declaration": declared,
	"an expression": function () {},
	"Function()": Function("return 1"),
	"new Function() in strict code": (function () {
		"use strict";
		return new Function("return 1");
	})(),
	"direct eval": eval("(function () {})"),
	"indirect eval": (0, eval)("(function () {})"),
	"a function with a directive": function () {
		"use strict";
	},
	"a function in strict code": strictScope.nested,
	"direct eval in strict code": strictScope.evaluated,
	"Function() with a directive": Function("'use strict'"),
	"an arrow": () => {},
	"a method": { method() {} }.method,
	"a generator": function* () {},
	"an async function": async function () {},
	"a class": class {},
	"a bound function": declared.bind(null),
	"a native function": Math.max,
};
for (const [name, fn] of Object.entries(functions)) {
	observe(name, () => fn.caller);
	observe(name, () => fn.arguments);
	observe(name, () => legacyKeys(fn));
}

observe("own keys", () => Reflect.ownKeys(function named() {}));
observe("descriptor", () => Object.getOwnPropertyDescriptor(function () {}, "caller"));
observe("strict write", () => {
	"use strict";
	declared.caller = 1;
});
observe("sloppy write", () => ((declared.caller = 1), declared.caller));
observe("for-in", () => {
	const keys = [];
	for (const key in declared) keys.push(key);
	return keys;
});
observe("instance", () => legacyKeys(new declared()));
observe("read while the function runs", () => {
	function callee() {
		return callee.caller;
	}
	return callee();
});
observe("prototype made read-only", () => {
	function untouched() {}
	Object.defineProperty(untouched, "prototype", { writable: false });
	const { value, writable } = Object.getOwnPropertyDescriptor(untouched, "prototype");
	return [
		value.constructor === untouched,
		new untouched() instanceof untouched,
		writable,
	];
});
