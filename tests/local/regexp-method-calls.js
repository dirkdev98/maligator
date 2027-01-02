"use strict";

const results = {
	"returns a match, a miss and a boolean": [
		/(a)/.exec("ba"),
		/z/.exec("ba"),
		/a/.test("ba"),
		/z/.test("ba"),
	],
};

function execIndices(rx) {
	const first = rx.exec("aa");
	const afterMatch = rx.lastIndex;
	const second = rx.exec("a");
	return [first?.index, afterMatch, second?.index, rx.lastIndex];
}

function testIndices(rx) {
	const first = rx.test("aa");
	const afterMatch = rx.lastIndex;
	const second = rx.test("a");
	return [first, afterMatch, second, rx.lastIndex];
}

const globalExec = /a/g;
const stickyExec = /a/y;
globalExec.lastIndex = 1;
stickyExec.lastIndex = 1;
results["exec updates and resets global and sticky lastIndex"] = [
	execIndices(globalExec),
	execIndices(stickyExec),
];
const globalTest = /a/g;
const stickyTest = /a/y;
globalTest.lastIndex = 1;
stickyTest.lastIndex = 1;
results["test updates and resets global and sticky lastIndex"] = [
	testIndices(globalTest),
	testIndices(stickyTest),
];

function collect() {
	if (typeof globalThis.gc === "function") globalThis.gc();
}

const coercions = [];
const converting = /a/g;
converting.lastIndex = {
	valueOf() {
		collect();
		coercions.push("lastIndex");
		return 1;
	},
};
const converted = converting.exec({
	toString() {
		collect();
		coercions.push("subject");
		return "ba";
	},
});
results["coerces subject before lastIndex and preserves the values across GC"] = [
	coercions,
	converted?.index,
	converted?.input,
	converting.lastIndex,
];

const objectIndex = /a/y;
objectIndex.lastIndex = {
	valueOf() {
		collect();
		return 1;
	},
};
const objectIndexResult = objectIndex.exec("ba");
results["converts an object lastIndex for a string subject"] = [
	objectIndexResult?.index,
	objectIndex.lastIndex,
];

class CustomRegExp extends RegExp {
	exec(subject) {
		collect();
		return subject === "accept" ? { receiver: this.source } : null;
	}
}
const derived = new CustomRegExp("a");
results["calls a subclass override and uses it inside inherited test"] = [
	derived.exec("accept")?.receiver,
	derived.test("accept"),
	derived.test("reject"),
];

const savedExec = /a/;
const savedTest = /a/;
function replaceExec() {
	savedExec.exec = () => ["replacement"];
	collect();
	return "a";
}
function replaceTest() {
	savedTest.test = () => "replacement";
	collect();
	return "a";
}
results["uses the callee read before evaluating the argument"] = [
	savedExec.exec(replaceExec())?.[0],
	savedExec.exec("a")?.[0],
	savedTest.test(replaceTest()),
	savedTest.test("a"),
];

const reads = [];
const readsOf = (method, name) => ({
	get() {
		reads.push(name);
		collect();
		return method;
	},
});
function answer(subject) {
	return [typeof this, typeof subject, arguments.length];
}
class Matcher {
	static exec = answer;
	static test = answer;
	exec(subject) {
		return ["instance", subject];
	}
	test(subject) {
		return ["instance", subject];
	}
}
const receivers = {
	"a RegExp": () => /(a)b/,
	"methods of its own": () => Object.assign(/(a)b/, { exec: answer, test: answer }),
	"getters of its own": () =>
		Object.defineProperties(/(a)b/, {
			exec: readsOf(answer, "exec"),
			test: readsOf(answer, "test"),
		}),
	"getters that make the methods": () => {
		const making = (name) => ({
			get() {
				const made = [name];
				return (subject) => [...made, typeof subject];
			},
		});
		return Object.defineProperties(/(a)b/, {
			exec: making("exec"),
			test: making("test"),
		});
	},
	"a property beside the methods": () => Object.assign(/(a)b/, { own: 1 }),
	"a subclass": () => new (class extends RegExp {})("(a)b"),
	"a subclass with its own exec": () => new CustomRegExp("accept"),
	"another prototype": () => Object.setPrototypeOf(/(a)b/, Matcher.prototype),
	"no prototype": () => Object.setPrototypeOf(/(a)b/, null),
	"a proxy": () =>
		new Proxy(/(a)b/, {
			get(target, key) {
				reads.push(key);
				return answer;
			},
		}),
	"an instance": () => new Matcher(),
	"a class": () => Matcher,
	"a method that is none": () => ({ exec: 1, test: null }),
	"a string": () => "ab",
	null: () => null,
	undefined: () => undefined,
};
const callsByName = {
	exec: (receiver, subject) => receiver.exec(subject),
	test: (receiver, subject) => receiver.test(subject),
};
for (const [name, call] of Object.entries(callsByName)) {
	results[`${name} asks each receiver of one call for its method`] = Object.entries(
		receivers,
	).map(([kind, make]) => [
		kind,
		...["cab", "accept", 5, undefined, { toString: () => "ab" }].map((subject) => {
			const receiver = make();
			try {
				return [call(receiver, subject), reads.splice(0)];
			} catch (error) {
				return [error.constructor.name, error.message, reads.splice(0)];
			}
		}),
	]);
}

function traces(rx, action) {
	const result = action(rx);
	return [
		result,
		result?.index,
		result?.groups && { ...result.groups },
		rx.lastIndex,
		RegExp.$1,
		RegExp.$9,
		RegExp.lastParen,
		RegExp.lastMatch,
		RegExp.leftContext,
		RegExp.rightContext,
	];
}
const stringMethods = {
	match: (subject) => (rx) => subject.match(rx),
	replace: (subject) => (rx) => subject.replace(rx, "[$1|$&|$2]"),
	"replace without a pattern": (subject) => (rx) => subject.replace(rx, "-"),
	"replace by a function": (subject) => (rx) =>
		subject.replace(rx, (...values) => values.length),
	search: (subject) => (rx) => subject.search(rx),
	split: (subject) => (rx) => subject.split(rx),
	"split with a limit": (subject) => (rx) => subject.split(rx, 2),
	exec: (subject) => (rx) => rx.exec(subject),
	test: (subject) => (rx) => rx.test(subject),
};
const long = "0123456789".repeat(4);
const subjects = {
	empty: "",
	flat: "xaby aab",
	"a part of another string": `${long}xaby aab${long}`.slice(
		long.length,
		long.length + 8,
	),
	"two joined strings": `${long}xaby`.concat(` aab${long}`),
	"UTF-16": "xab\u{1f600}y aab\u20ac",
};
const wide = "(a)" + "(b)?".repeat(34) + "(y)";
for (const [method, call] of Object.entries(stringMethods)) {
	for (const [kind, subject] of Object.entries(subjects)) {
		results[`${method} on ${kind} subject`] = [
			["(a)(b)", ""],
			["(a)(b)", "g"],
			["(a)(b)", "y"],
			["(a)|(z)", "gy"],
			["(?<first>a)b", "d"],
			["(a*)(?!b)", "gu"],
			["q", "g"],
			["", "g"],
			[wide, ""],
			[wide, "g"],
		].map(([source, flags]) => {
			const rx = new RegExp(source, flags);
			rx.lastIndex = 1;
			return traces(rx, call(subject));
		});
	}
}
results["methods of a string keep or convert an unusual lastIndex"] = [
	-1,
	1.5,
	-0,
	1e10,
	"1",
	null,
	NaN,
].flatMap((lastIndex) =>
	["", "g", "y"].flatMap((flags) =>
		Object.values(stringMethods).map((call) => {
			const rx = new RegExp("(a)(b)", flags);
			rx.lastIndex = lastIndex;
			const [result, index] = traces(rx, call("xabab"));
			return [
				result,
				index,
				String(rx.lastIndex),
				Object.is(rx.lastIndex, -0),
				typeof rx.lastIndex,
			];
		}),
	),
);
const outcomes = (rx) =>
	Object.values(stringMethods).map((call) => {
		try {
			return [call("xabab")(rx), rx.lastIndex];
		} catch (error) {
			return error.constructor.name;
		}
	});
results["methods of a string respect a RegExp that was changed"] = [
	Object.freeze(/(a)(b)/),
	Object.freeze(/(a)(b)/g),
	Object.preventExtensions(/(a)(b)/y),
	Object.assign(/(a)(b)/g, { own: 1 }),
	Object.defineProperty(/(a)(b)/g, "lastIndex", { writable: false, value: 1 }),
	Object.setPrototypeOf(
		/(a)(b)/g,
		Object.create(RegExp.prototype, { flags: { value: "" } }),
	),
	Object.assign(/(a)(b)/, { exec: () => null }),
	new CustomRegExp("(a)(b)", "g"),
].map(outcomes);
results["sticky replace uses the first match when captures exceed the inline capacity"] =
	(() => {
		const pattern = new RegExp("(a)".repeat(34), "y");
		const subject = "x" + "a".repeat(34) + "b";
		pattern.lastIndex = 1;
		const value = subject.replace(pattern, "[$1:$34]");
		return [value, pattern.lastIndex, RegExp.lastParen];
	})();

results["replace saves its captures before calling a reentrant replacer"] = (() => {
	const pattern = /(a)(b)/g;
	const observed = [];
	const result = "abab".replace(pattern, (_, first, second, index) => {
		observed.push([index, pattern.lastIndex, RegExp.$2]);
		pattern.exec("xab");
		collect();
		return second + first;
	});
	return [result, observed, pattern.lastIndex, RegExp.input];
})();

results["a function to replace with can collect the text that it is given"] = (() => {
	const given = [];
	const replaced = Array.from({ length: 3 }, (_, index) =>
		`birch ${index} `.repeat(2).replace(/(b)(x)?[a-z]+/g, (...values) => {
			collect();
			given.push(values);
			return {
				toString() {
					collect();
					return `${values[1]}${index}`;
				},
			};
		}),
	);
	return [replaced, given];
})();

results["replaced text can outgrow its first room and turn into UTF-16"] = [
	["elm", "oak".repeat(60), "\u0101"],
	["\u0101", "elm", "oak".repeat(200)],
	["", "elm".repeat(42), "", "ab"],
].map((pieces) => {
	let calls = 0;
	return "a-b-c-d".replace(/[a-d]/g, () => pieces[calls++ % pieces.length]);
});

results["an exception of a function to replace with ends the call"] = [/b/, /b/g].map(
	(pattern) => {
		let calls = 0;
		const failure = new Error("no replacement");
		let result = "previous value";
		try {
			result = "abcb".replace(pattern, () => {
				calls++;
				throw failure;
			});
		} catch (error) {
			return [error === failure, calls, result, pattern.lastIndex];
		}
	},
);

results["match calls an own symbol method with the original receiver and subject"] =
	(() => {
		const pattern = /a/;
		Object.defineProperty(pattern, Symbol.match, {
			get() {
				return function (subject) {
					return [this === pattern, subject];
				};
			},
		});
		return "ba".match(pattern);
	})();

const collectMatch = globalThis.__mal_collect_garbage ?? collect;

results["global match results retain their order and are writable after growing"] =
	(() => {
		const source = Array.from({ length: 48 }, (_, index) => `leaf${index}`).join(" ");
		const matches = source.match(/(leaf)(\d+)/g);
		collectMatch();
		const before = [matches.length, matches.join(",")];
		matches[0] = "cedar";
		matches.push("ash");
		collectMatch();
		return [before, matches.length, matches[0], matches.at(-1)];
	})();

results["global match skips inherited setters for new entries"] = (() => {
	let setterCalls = 0;
	const setter = {
		set() {
			setterCalls++;
		},
		configurable: true,
	};
	const original = Object.getPrototypeOf(Array.prototype);
	const inherited = Object.create(original, { 1: setter });
	const pattern = /a/g;
	let calls = 0;
	pattern.exec = () => {
		const index = calls++;
		if (index === 0) return { 0: "birch" };
		if (index === 1) {
			Object.setPrototypeOf(Array.prototype, inherited);
			collectMatch();
			return { 0: "cedar" };
		}
		return null;
	};
	let canonical, custom;
	Object.defineProperty(Array.prototype, "0", setter);
	try {
		canonical = "birch cedar".match(/[a-z]+/g);
		custom = "subject".match(pattern);
	} finally {
		delete Array.prototype[0];
		Object.setPrototypeOf(Array.prototype, original);
	}
	return [
		setterCalls,
		canonical,
		custom,
		Object.getPrototypeOf(custom) === Array.prototype,
	];
})();

results["a throwing global match propagates the exception after its first result"] =
	(() => {
		const pattern = /a/g;
		const failure = new Error("match value could not be read");
		let calls = 0;
		pattern.exec = () => {
			if (calls++ === 0) return { 0: "birch" };
			return {
				get 0() {
					collectMatch();
					throw failure;
				},
			};
		};
		let result = "previous value";
		let caught;
		try {
			result = "subject".match(pattern);
		} catch (error) {
			caught = error;
		}
		return [caught === failure, result, calls];
	})();

results["search preserves lastIndex when exec throws"] = (() => {
	const pattern = /a/g;
	pattern.lastIndex = 2;
	const failure = new Error("exec failed");
	pattern.exec = () => {
		throw failure;
	};
	try {
		"ba".search(pattern);
	} catch (error) {
		return [error === failure, pattern.lastIndex];
	}
})();

results["split constructs the species with sticky flags"] = (() => {
	const calls = [];
	class Splitter extends RegExp {
		static get [Symbol.species]() {
			calls.push("get species");
			return class extends RegExp {
				constructor(pattern, flags) {
					super(pattern, flags);
					calls.push([pattern.source, flags]);
				}
			};
		}
	}
	return ["aba".split(new Splitter("b", "g")), calls];
})();

results["replaceAll needs a global RegExp"] = [/b/, /b/y].map((rx) => {
	try {
		return "abc".replaceAll(rx, "-");
	} catch (error) {
		return error.constructor.name;
	}
});

RegExp.prototype.exec = function (subject) {
	collect();
	return subject === this.source ? { receiver: this.source } : null;
};
const replaced = /a/;
results["calls a replacement prototype exec and honors it inside test"] = [
	replaced.exec("a")?.receiver,
	replaced.test("a"),
	replaced.test("ba"),
];

console.log(JSON.stringify(results));
