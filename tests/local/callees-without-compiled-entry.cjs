"use strict";

// Every function goes through the same calls, so none of them knows what it calls.
class Plain {}
class Derived extends Plain {
	constructor() {
		super();
		this.derived = true;
	}
}
const functions = {
	plain: Plain,
	derived: Derived,
	made: new Function(
		"a",
		"b",
		"c",
		"d",
		"return [this === undefined, a, b, c, d, arguments.length]",
	),
	strict: new Function(
		"a",
		"b",
		"c",
		"d",
		"'use strict'; return [this, a, b, c, d, arguments.length]",
	),
	evaluated: (0, eval)("'use strict'; (function (...rest) { return [this, ...rest]; })"),
	compiled: function (a, b, c, d) {
		return [this, a, b, c, d, arguments.length];
	},
	proxied: new Proxy(function (a, b) {
		return [this, a, b, arguments.length];
	}, {}),
	max: Math.max,
	concat: String.prototype.concat,
};
for (const name of Object.keys(functions)) {
	functions[`bound ${name}`] = functions[name].bind("receiver");
	functions[`bound ${name} with values`] = functions[name].bind("receiver", "x", "y");
	functions[`twice bound ${name}`] = functions[name]
		.bind("receiver", "x")
		.bind(null, "y");
	functions[`call of ${name}`] = Function.prototype.call.bind(functions[name]);
	functions[`call of ${name} on a value`] = Function.prototype.call.bind(
		functions[name],
		"value",
	);
}
functions["call of nothing"] = Function.prototype.call;
functions["call of a value"] = Function.prototype.call.bind("value");

function shown(call) {
	try {
		const value = call();
		return Array.isArray(value)
			? value
					.map((item) =>
						typeof item === "object" && item !== null ? "object" : String(item),
					)
					.join()
			: String(value);
	} catch (error) {
		return error.constructor.name;
	}
}

function calls(callee, holder) {
	return [
		() => callee(),
		() => callee(1),
		() => callee(1, 2),
		() => callee(1, 2, 3),
		() => callee(1, 2, 3, 4),
		() => callee(1, 2, 3, 4, 5),
		() => callee(...[1, 2, 3]),
		() => holder.method(),
		() => holder.method(1, 2, 3),
		() => holder.method(1, 2, 3, 4),
		() => callee.call("self", 1, 2, 3),
		() => callee.apply("self", [1, 2, 3, 4]),
		() => [7].map(callee)[0],
	];
}

for (let round = 0; round < 3; round++) {
	for (const name of Object.keys(functions)) {
		const callee = functions[name];
		const results = calls(callee, { method: callee }).map(shown);
		if (round === 2) console.log(name, results.join(" | "));
	}
}
