// Prints one JSON line per case: its name and what it observed, in order.
var seen;
function observe(name, run) {
	seen = [];
	let result;
	try {
		result = run();
	} catch (error) {
		result = `${error.name}: ${error.message}`;
	}
	console.log(JSON.stringify([name, seen.join(","), result ?? null]));
}
function note(entry, value) {
	seen.push(entry);
	return value;
}

let lexical = 0;
const constant = 0;
var declared = 0;

// Every case writes one missing or existing global in strict code.
(function () {
	"use strict";
	const create = (name) => note("rhs", (globalThis[name] = "created"));
	const remove = (name) => note("rhs", delete globalThis[name]);

	observe("the right side creates the global", () => {
		created1 = create("created1");
	});
	observe("the right side creates the global through a getter", () => {
		created2 = {
			get x() {
				return create("created2");
			},
		}.x;
	});
	observe("the right side creates the global through a conversion", () => {
		const value = { toString: () => create("created3") };
		created3 = `${value}`;
	});
	observe("a default creates the global", () => {
		[created4 = create("created4")] = [];
	});
	observe("an iterator step creates the global", () => {
		[created5] = {
			*[Symbol.iterator]() {
				yield create("created5");
			},
		};
	});
	observe("a rest element creates the global", () => {
		[...created6] = {
			*[Symbol.iterator]() {
				yield create("created6");
			},
		};
	});
	observe("a resumed generator finds the global created", () => {
		const steps = (function* () {
			created7 = yield;
		})();
		steps.next();
		create("created7");
		steps.next();
	});
	observe("the right side deletes the global", () => {
		globalThis.deleted = 1;
		deleted = remove("deleted");
	});
	observe("the right side replaces the global", () => {
		globalThis.replaced = 1;
		replaced = (remove("replaced"), create("replaced"), "written");
		return replaced;
	});
	observe("a missing global reads itself", () => {
		selfRead = selfRead + create("selfRead");
	});
	observe("a loop head resolves its target after the step", () => {
		for (looped of {
			*[Symbol.iterator]() {
				yield create("looped");
			},
		});
		return looped;
	});
	observe("resolving a global runs no accessor", () => {
		Object.defineProperty(globalThis, "accessor", {
			configurable: true,
			get: () => note("get"),
			set: (value) => note("set" + value),
		});
		accessor = note("rhs", 1);
	});
	observe("an inherited global resolves", () => {
		Object.prototype.inherited = 0;
		inherited = note("rhs", 1);
		delete Object.prototype.inherited;
		return Object.hasOwn(globalThis, "inherited");
	});
	observe("a script's bindings resolve", () => {
		lexical = note("rhs1", 1);
		declared = note("rhs2", 2);
		return [lexical, declared];
	});
	observe("a script's constant resolves", () => {
		constant = note("rhs", 1);
	});
	observe("a script's uninitialized binding resolves", () => {
		later = note("rhs", 1);
	});
	observe("eval creates the global on the right side", () =>
		(0, eval)("'use strict'; created8 = (globalThis.created8 = note('rhs'))"),
	);
	observe("eval deletes the global on the right side", () => {
		globalThis.deleted2 = 1;
		(0, eval)("'use strict'; deleted2 = note('rhs', delete globalThis.deleted2)");
	});
	observe("eval resolves a script's uninitialized binding", () =>
		(0, eval)("'use strict'; later = note('rhs', 1)"),
	);
	observe("direct eval creates the global on the right side", () =>
		eval("created9 = create('created9')"),
	);
})();

observe("sloppy code creates the global", () => {
	sloppy = note("rhs", 1);
	return sloppy;
});

let later = 0;
