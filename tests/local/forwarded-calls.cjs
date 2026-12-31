// Calls through `call`, `apply`, `Reflect.apply` and other names of built-ins, and everything that can tell that apart from a direct call.
const imported = require("./forwarded-calls-exports.cjs");

const trace = [];
const traced = (name, value) => {
	trace.push(name);
	return value;
};
const say = (name, ...values) => {
	console.log(name, ...values, trace.splice(0).join(","));
};
const failure = (run) => {
	try {
		return run();
	} catch (error) {
		return error.name;
	}
};

function show(a, b) {
	return [this?.tag, a, b, arguments.length].join(":");
}
const viaCall = (fn, receiver) => fn.call(receiver, traced("argument", 2), 5);
const viaApply = (fn, list) => fn.apply({ tag: "apply" }, list);
const viaReflect = (fn, list) => Reflect.apply(fn, { tag: "reflect" }, list);
const arrayLike = {
	get length() {
		return traced("length", 2);
	},
	get 0() {
		return traced("first", 8);
	},
	get 1() {
		return traced("second", 9);
	},
	[Symbol.iterator]() {
		throw new Error("a list for `apply` isn't iterated");
	},
};

{
	say("call", viaCall(show, { tag: "call" }), show.call(), show.call(undefined, 1));
	say("apply", viaApply(show, [3, 5]), viaApply(show, null), viaApply(show, undefined));
	say("array-like", viaApply(show, arrayLike), viaReflect(show, arrayLike));
	say(
		"no list",
		failure(() => viaReflect(show, null)),
		failure(() => viaApply(show, 1)),
	);
	const forwardArguments = function () {
		return show.apply({ tag: "arguments" }, arguments);
	};
	const forwardRest = (...rest) => show.apply({ tag: "rest" }, rest);
	say("vectors", forwardArguments(6, 7), forwardArguments(), forwardRest(8, 9, 10));
	const spread = (fn, values) => fn.call({ tag: "spread" }, ...values);
	say(
		"spread",
		spread(
			show,
			(function* () {
				yield traced("iterated", 10);
				yield 11;
			})(),
		),
	);
}

{
	const own = Object.assign(() => "called", {});
	Object.defineProperty(own, "call", {
		configurable: true,
		get: () => traced("get", (receiver, a, b) => `own ${receiver.tag} ${a} ${b}`),
	});
	say("own call", viaCall(own, { tag: "r" }));
	delete own.call;
	say("no longer", viaCall(own, { tag: "r" }));
	say(
		"not a function",
		failure(() => ({ call: Function.prototype.call }).call(1)),
		failure(() => viaCall({ call: Function.prototype.call }, 1)),
	);
	const proxy = new Proxy(show, {
		get: (target, key) => traced(String(key), target[key]),
		apply: (target, receiver, list) =>
			traced("trap", Reflect.apply(target, receiver, list)),
	});
	say("proxy", viaCall(proxy, { tag: "p" }), viaReflect(proxy, [1, 2]));
	const revoked = Proxy.revocable(show, {});
	revoked.revoke();
	say(
		"revoked",
		failure(() => viaReflect(revoked.proxy, [])),
	);
	const throws = () => {
		throw new RangeError("from the callee");
	};
	say(
		"throws",
		failure(() => viaCall(throws)),
		failure(() => viaApply(throws, [])),
	);
}

{
	const { isArray } = Array;
	const { hasOwnProperty } = Object.prototype;
	const reflectApply = Reflect.apply;
	const classify = (value) => isArray(value);
	const list = [];
	say(
		"aliases",
		classify([]),
		classify({}),
		imported.isArray([]),
		imported.isArray("[]"),
	);
	say(
		"lists",
		imported.push.call(list, 7),
		imported.push.apply(list, [8, 9]),
		list.join(),
	);
	say(
		"own",
		hasOwnProperty.call({ value: 1 }, "value"),
		hasOwnProperty.call({}, "value"),
		hasOwnProperty.call("ab", 1),
	);
	const key = { toString: () => traced("key", "value") };
	say(
		"key first",
		failure(() => hasOwnProperty.call(undefined, key)),
	);
	say("captured", reflectApply(show, { tag: "captured" }, arrayLike));
	say("imported", imported.apply(show, { tag: "imported" }, [5, 6]));
	imported.apply = function (fn, receiver, given) {
		return `${this === imported} ${receiver.tag} ${given.length}`;
	};
	say("replaced", imported.apply(show, { tag: "imported" }, [5, 6]));
	const early = () => later([]);
	say("before it is set", failure(early));
	var later = Array.isArray;
	say("after", early());
}

{
	const seen = [];
	const strict = function (match) {
		"use strict";
		seen.push([this === undefined, ...arguments]);
		return `<${match}>`;
	};
	say("matches", "banana".replace(/a/g, strict), "banana".replace(/(a)(n)?/g, strict));
	say("arguments", JSON.stringify(seen));
	const pattern = /a/g;
	const nested = (match, at) => {
		pattern.lastIndex = at + 10;
		return match.replace(/a/g, strict);
	};
	say("nested", "aaa".replace(pattern, nested), pattern.lastIndex);
	say(
		"bound",
		"banana".replace(
			/a/g,
			function (match) {
				return this.tag + match;
			}.bind({ tag: ":" }),
		),
	);
	const proxy = new Proxy(strict, { apply: () => traced("trap", "P") });
	say("trapped", "banana".replace(/a/g, proxy));
	say(
		"sloppy",
		"ba".replace(/a/g, function () {
			return this === globalThis ? "G" : "F";
		}),
	);
	const throwing = (match, at) => {
		if (at > 1) throw new Error("stop");
		return match;
	};
	say(
		"stopped",
		failure(() => "banana".replace(/a/g, throwing)),
	);
	say(
		"values",
		"a-b-c".replace(/-/g, () => undefined),
		"a-b".replace(/-/g, () => 1.5),
	);
}

{
	const { push, pop } = Array.prototype;
	const { slice } = String.prototype;
	const has = Object.prototype.hasOwnProperty;
	const list = [1];
	say(
		"constants",
		has.call("abc", "length"),
		has.apply("ab", ["2"]),
		slice.call("abc", 1),
	);
	say(
		"of null",
		failure(() => has.call(null, "x")),
		failure(() => push.call("abc", 1)),
	);
	say("one", push.call(list, 2), pop.call(list), list.length);
	const long = Array.from({ length: 12 }, (_, i) => i);
	const sum = (...values) => values.reduce((total, value) => total + value, 0);
	say(
		"lists of a caller",
		Reflect.apply(sum, null, long),
		Reflect.apply(sum, null, list),
	);
	say(
		"a hole",
		Reflect.apply((a, b) => String(b), null, [1, , 3]),
	);
}
