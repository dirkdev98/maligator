// Prints one JSON line per case: its name and what it observed, in order.
var seen;
function observe(name, run) {
	seen = [];
	let result;
	try {
		result = run();
	} catch (error) {
		result = error.name;
	}
	console.log(JSON.stringify([name, seen.join(","), result ?? null]));
}
function note(entry, value) {
	seen.push(entry);
	return value;
}
function key(name) {
	return { toString: () => note("convert", name) };
}
function accessor(read) {
	return {
		get x() {
			note("get");
			return read();
		},
		set x(value) {
			note("set" + value);
		},
	};
}

observe("let loop captures", () => {
	const values = [];
	for (let i = 0; i !== 3; ++i) values.push(() => i);
	return values.map((read) => read()).join(",");
});
observe("var loop captures", () => {
	const values = [];
	for (var i = 0; i !== 3; ++i) values.push(() => i);
	return values.map((read) => read()).join(",");
});

function assignOr(target) {
	target[note("key", "x")] ||= note("rhs", 7);
}
observe("falsy getter", () => assignOr(accessor(() => 0)));
observe("truthy getter", () => assignOr(accessor(() => 1)));
observe("throwing getter", () =>
	assignOr(
		accessor(() => {
			throw new RangeError();
		}),
	),
);

observe("&&= converts its key once", () => ({ x: 1 }[key("x")] &&= 7));
observe("||= converts its key once", () => ({ x: 0 }[key("x")] ||= 7));
observe("??= converts its key once", () => ({ x: null }[key("x")] ??= 7));
observe("short circuit converts its key once", () => ({ x: 1 }[key("x")] ||= 7));
observe("super ||= converts its key once", () => {
	const object = {
		__proto__: { x: 0 },
		write() {
			return (super[key("x")] ||= 7);
		},
	};
	return [object.write(), Object.hasOwn(object, "x")];
});
observe("plain assignment converts its key after the right side", () => {
	({})[key("x")] = note("rhs", 7);
});
observe("nullish object fails before its key converts", () => {
	null[key("x")] ||= note("rhs", 7);
});
observe("null super base fails before its key converts", () => {
	const object = {
		__proto__: null,
		write() {
			super[key("x")] += note("rhs", 7);
		},
	};
	object.write();
});

observe("typeof of an absent name", () => typeof absent);
observe("typeof of an uninitialized binding", () => {
	typeof later;
	let later;
});
observe("typeof of a captured uninitialized binding", () => {
	const read = () => typeof later;
	read();
	let later;
});

const outer = "outer";
observe("parameter initializer reads the parameter", () =>
	((outer = note("default", "own"), read = () => outer) => read())(),
);
observe("parameter initializer reads its own parameter", () =>
	((outer = outer) => outer)(),
);
observe("parameter initializer reads past the body", () =>
	((read = () => outer) => {
		var outer = "body";
		return read() + " " + outer;
	})(),
);

observe("destructuring default runs between steps", () => {
	const steps = {
		*[Symbol.iterator]() {
			yield note("step1");
			yield note("step2");
		},
	};
	const [a = note("default1", 1), b = note("default2", 2)] = steps;
	return [a, b];
});
/** An endless iterator that calls `during` in each step and when it is closed. */
const stepping = (during, value) => ({
	[Symbol.iterator]: () => ({
		next: () => (during("next"), { value, done: false }),
		return: () => (during("return"), {}),
	}),
});
const peek = (read) => {
	try {
		return read();
	} catch (error) {
		return error.name;
	}
};
observe("a destructuring default is read before the next step changes it", () => {
	let fallback = 0;
	const [a = fallback, b = fallback] = stepping(() => fallback++);
	return [a, b, fallback];
});
observe("a destructuring default is read before the iterator closes", () => {
	let fallback = "before";
	const change = (step) => step === "return" && (fallback = "after");
	const read = () => {
		const [a = fallback] = stepping(change);
		return a;
	};
	return [read(), read()];
});
/** Runs `run` while every regular expression converts through `convert`. */
const convertingExpressions = (convert, run) => {
	const { toString } = RegExp.prototype;
	RegExp.prototype.toString = convert;
	try {
		return run();
	} finally {
		RegExp.prototype.toString = toString;
	}
};
observe("a destructuring default converts a RegExp literal before the next step", () =>
	convertingExpressions(
		() => note("convert", "7"),
		() => {
			const [a = +/x/, b = +1] = stepping(note);
			return [a, b];
		},
	),
);
observe("a destructuring default whose conversion throws stops the steps", () =>
	convertingExpressions(
		() => {
			throw new RangeError(note("convert", "convert"));
		},
		() => {
			const [a = +/x/, b] = stepping(note);
			return [a, b];
		},
	),
);
/** `[a = +/x/, b]` from a generator, while `Symbol.toPrimitive` converts every regular expression. */
const convertedFromGenerator = (convert) => {
	const steps = function* () {
		try {
			note("first");
			yield;
			note("second");
			yield 2;
		} finally {
			note("finally");
		}
	};
	RegExp.prototype[Symbol.toPrimitive] = convert;
	try {
		const [a = +/x/, b] = steps();
		return [a, b];
	} finally {
		delete RegExp.prototype[Symbol.toPrimitive];
	}
};
observe(
	"a destructuring default converts through Symbol.toPrimitive between two yields",
	() => convertedFromGenerator((hint) => note(hint, 7)),
);
observe(
	"a throwing Symbol.toPrimitive in a destructuring default ends the generator",
	() =>
		convertedFromGenerator((hint) => {
			throw new RangeError(note(hint, "convert"));
		}),
);
observe("a destructuring default that throws stops the steps", () => {
	const [a = later, b] = stepping(note);
	let later;
	return [a, b];
});
observe("an earlier closure sees each destructured name once it is bound", () => {
	const read = () => peek(() => a) + " " + peek(() => b);
	const [a, b] = stepping((step) => note(step + " " + read()), 1);
});
observe("a hoisted function sees each destructured name once it is bound", () => {
	const [a, b] = stepping((step) => note(step + " " + read()), 1);
	function read() {
		return peek(() => a) + " " + peek(() => b);
	}
});
observe("an initializer's own generator reads the names bound so far", () => {
	const fromParameter = (
		[a, b] = (function* () {
			yield 1;
			yield a + 1;
		})(),
	) => [a, b];
	const [c, d] = (function* () {
		yield 3;
		yield c + 1;
	})();
	const {
		inner: [e, f] = (function* () {
			yield 5;
			yield e + 1;
		})(),
	} = {};
	return [...fromParameter(), c, d, e, f];
});
observe("a later closure in a loop keeps the names of its own iteration", () => {
	const reads = [];
	for (let round = 0; round < 2; round++) {
		const [a] = stepping(() => note(reads.map((read) => read()).join(" ")), round);
		reads.push(() => a);
	}
	return reads.map((read) => read());
});
var [moduleFirst, moduleSecond] = stepping(
	(step) => moduleSteps(step + " " + moduleFirst + " " + moduleSecond),
	1,
);
function moduleSteps(step) {
	(moduleSteps.seen ??= []).push(step);
}
observe("a function sees each name of a top level pattern once it is bound", () =>
	moduleSteps.seen.join(),
);
observe("destructuring default is skipped for a value", () => {
	const { a = note("default", 1) } = { a: null };
	return a;
});

observe("assigning an uninitialized const", () => {
	constant = note("rhs", 1);
	const constant = 0;
});
observe("destructuring into an uninitialized const", () => {
	[constant] = [1];
	const constant = 0;
});
observe("destructuring into a captured uninitialized const", () => {
	(() => ([constant] = [1]))();
	const constant = 0;
});
observe("looping over an uninitialized const", () => {
	for (constant of [1]) note("body");
	const constant = 0;
});
observe("destructuring into an initialized const", () => {
	const constant = 0;
	[constant] = [1];
});
observe("for (var) assigns the catch parameter", () => {
	try {
		throw "thrown";
	} catch (error) {
		for (var error in { looped: 1 });
		note(error);
	}
	return error;
});

observe("identifier targets name functions", () => {
	let a, b, c, d;
	a = () => {};
	b ??= class {};
	[c = function () {}] = [];
	({ d = () => {} } = {});
	return [a.name, b.name, c.name, d.name];
});
// The formatter would drop the parentheses these cases are about.
// oxfmt-ignore
observe("parenthesized targets name nothing", () => {
	let a, b, c, d;
	(a) = () => {};
	(b /* ) */) ??= class {};
	[(c) = function () {}] = [];
	({ d: (d) = () => {} } = {});
	return [a.name, b.name, c.name, d.name];
});
// oxfmt-ignore
observe("a parenthesized target keeps the property name of its value", () => {
	let a;
	({ x: (a) } = { x: () => {} });
	return a.name;
});
// oxfmt-ignore
observe("a parenthesized function takes its name", () => {
	let a /* ) */;
	a /* ) */ = (() => {});
	return a.name;
});

observe("class fields name functions", () => {
	class Fields {
		#hidden = () => {};
		static #shared = class {};
		plain = () => {};
		["comp" + "uted"] = () => {};
		static [Symbol("symbol")] = () => {};
		names() {
			const [symbol] = Object.getOwnPropertySymbols(Fields);
			return [this.#hidden, Fields.#shared, this.plain, this.computed, Fields[symbol]];
		}
	}
	return new Fields().names().map((value) => value.name);
});
observe("a class under a computed key has its name while its static elements run", () => {
	const name = "computed";
	class Holder {
		static [name] = class {
			static seen = this.name;
		};
		static own = class {
			static name = "own";
		};
	}
	const object = {
		[name]: class {
			static name = this.name + " own";
		},
	};
	return [Holder[name].seen, Holder.own.name, object[name].name];
});

observe("delete super with an uninitialized this", () => {
	class Base {
		constructor() {
			note("super");
		}
	}
	class Derived extends Base {
		constructor() {
			try {
				delete super[note("key", key("x"))];
			} catch (error) {
				note(error.name);
			}
			super();
			delete super[note("key", key("x"))];
		}
	}
	new Derived();
});

observe("eval rejects an invalid declaration in dead code before it runs", () =>
	eval("note('ran'); if (false) { let a; let a; }"),
);
observe("eval runs a valid declaration in dead code", () =>
	eval("note('ran'); if (false) { let a; { let a; } }"),
);
observe("Function rejects an invalid declaration before it runs", () =>
	Function("note('ran'); return; let a; var a;")(),
);
