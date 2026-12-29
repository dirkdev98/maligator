let failed = false;
const gc = globalThis.__mal_collect_garbage;

function check(condition, message) {
	if (!condition) {
		failed = true;
		console.log("FAIL: " + message);
	}
}

function collect() {
	const garbage = [];
	for (let i = 0; i < 64; i++) garbage.push({ value: "garbage-" + i });
	if (typeof gc === "function") gc();
}

const wide = {};
const wideExpected = [];
for (let i = 0; i < 160; i++) {
	const value = "v".repeat((i % 23) + 1);
	wide["key" + i] = value;
	wideExpected.push('"key' + i + '":"' + value + '"');
}
check(
	JSON.stringify(wide) === "{" + wideExpected.join(",") + "}",
	"wide objects reuse member storage without retaining prior lengths",
);

const order = [];
const source = {};
Object.defineProperty(source, "first", {
	enumerable: true,
	get() {
		order.push("get:first");
		return {
			toJSON(key) {
				order.push("toJSON:" + key);
				collect();
				return { inner: 'line\n"\\', drop: undefined };
			},
		};
	},
});
Object.defineProperty(source, "omit", {
	enumerable: true,
	get() {
		order.push("get:omit");
		return 2;
	},
});
source.last = { leaf: 3 };

const pretty = JSON.stringify(
	source,
	function (key, value) {
		order.push("replace:" + key);
		return key === "omit" ? undefined : value;
	},
	2,
);
check(
	pretty ===
		[
			"{",
			'  "first": {',
			'    "inner": "line\\n\\"\\\\"',
			"  },",
			'  "last": {',
			'    "leaf": 3',
			"  }",
			"}",
		].join("\n"),
	"nested scratch output preserves indentation and escaping",
);
check(
	order.join(",") ===
		"replace:,get:first,toJSON:first,replace:first,replace:inner,replace:drop,get:omit,replace:omit,replace:last,replace:leaf",
	"getters, toJSON, and replacers retain their order",
);

check(
	JSON.stringify(
		{ a: { x: 1 }, b: undefined, c: 'quote"slash\\' },
		["c", "missing", "a", "c"],
		"\t",
	) === '{\n\t"c": "quote\\"slash\\\\",\n\t"a": {}\n}',
	"property-list omission and deduplication reset scratch members",
);

const proxyLog = [];
const proxyTarget = { a: 1, b: 2 };
const proxy = new Proxy(proxyTarget, {
	ownKeys(target) {
		proxyLog.push("ownKeys");
		return Reflect.ownKeys(target);
	},
	getOwnPropertyDescriptor(target, key) {
		proxyLog.push("desc:" + key);
		return Reflect.getOwnPropertyDescriptor(target, key);
	},
	get(target, key, receiver) {
		proxyLog.push("get:" + key);
		if (key === "a") delete target.b;
		return Reflect.get(target, key, receiver);
	},
});
check(
	JSON.stringify(proxy) === '{"a":1}' &&
		proxyLog.join(",") === "get:toJSON,ownKeys,desc:a,desc:b,get:a,get:b",
	"proxy descriptor and get mutation order remains stable",
);

const sameShapeMutation = { first: 1, later: 2 };
check(
	JSON.stringify(sameShapeMutation, function (key, value) {
		if (key === "first") this.later = 22;
		return value;
	}) === '{"first":1,"later":22}',
	"replacer reloads later values from the current slots",
);

const compact = {
	label: 'line\n"\\ café 😀 \ud800 \udfff \b\f\r\t\0\u001f/',
	price: 1.25,
	tags: ["local", undefined, Symbol("fictional")],
	details: { count: -2, active: true },
};
const compactExpected =
	'{"label":"line\\n\\"\\\\ café 😀 \\ud800 \\udfff \\b\\f\\r\\t\\u0000\\u001f/","price":1.25,"tags":["local",null,null],"details":{"count":-2,"active":true}}';
for (let repeat = 0; repeat < 4; repeat++) {
	check(
		JSON.stringify([compact, compact]) ===
			"[" + compactExpected + "," + compactExpected + "]",
		"compact record graphs preserve escapes, numbers and repeated siblings",
	);
}

let functionCalls = 0;
const callable = function () {};
callable.toJSON = () => {
	functionCalls++;
	collect();
	return "called";
};
const withCallable = { label: "日本", value: callable, last: 1 };
for (let repeat = 0; repeat < 4; repeat++) {
	check(
		JSON.stringify(withCallable) === '{"label":"日本","value":"called","last":1}',
		"compact staging preserves callable toJSON before omission",
	);
}
check(
	functionCalls === 4,
	"declined compact staging invokes toJSON once per serialization",
);

const descriptorMutation = { first: 1, later: 2 };
check(
	JSON.stringify(descriptorMutation, function (key, value) {
		if (key === "first") {
			Object.defineProperty(this, "later", {
				enumerable: false,
				configurable: true,
				get() {
					collect();
					return 23;
				},
			});
		}
		return value;
	}) === '{"first":1,"later":23}',
	"replacer shape changes retain snapshotted keys and invoke getters",
);

let inheritedLaterGets = 0;
const mutationPrototype = {};
Object.defineProperty(mutationPrototype, "later", {
	get() {
		inheritedLaterGets++;
		return 41;
	},
});
const toJSONMutation = {
	first: {
		toJSON() {
			delete toJSONMutation.later;
			toJSONMutation.added = 43;
			collect();
			return 39;
		},
	},
	later: 4,
};
Object.setPrototypeOf(toJSONMutation, mutationPrototype);
check(
	JSON.stringify(toJSONMutation) === '{"first":39,"later":41}' &&
		inheritedLaterGets === 1,
	"toJSON shape changes fall back to inherited reads without adding keys",
);

const lateLog = [];
const lateSource = {
	prefix: "retained".repeat(256),
	nested: {
		before: 1,
		omitted: undefined,
		callback: {
			toJSON(key) {
				lateLog.push("toJSON:" + key);
				const nested = lateSource.nested;
				delete lateSource.nested;
				nested.before = 99;
				nested.omitted = 99;
				nested.added = 99;
				Object.defineProperty(nested, "later", {
					enumerable: false,
					get() {
						lateLog.push("get:nested-later");
						collect();
						return "\u0100";
					},
				});
				delete lateSource.after;
				Object.setPrototypeOf(lateSource, {
					get after() {
						lateLog.push("get:inherited-after");
						collect();
						return 3;
					},
				});
				lateSource.added = 99;
				collect();
				return undefined;
			},
		},
		later: 2,
	},
	after: 2,
};
check(
	JSON.stringify(lateSource) ===
		'{"prefix":"' +
			"retained".repeat(256) +
			'","nested":{"before":1,"later":"\u0100"},"after":3}' &&
		lateLog.join(",") === "toJSON:callback,get:nested-later,get:inherited-after",
	"late fallback preserves prefix, omitted keys, detached holders, and ancestor key snapshots",
);

const detachedAncestor = {
	outer: {
		early: "prefix",
		inner: {
			before: 1,
			trigger: {
				toJSON() {
					delete detachedAncestor.outer;
					collect();
					return 2;
				},
			},
			after: 3,
		},
		after: 4,
	},
	after: 5,
};
check(
	JSON.stringify(detachedAncestor) ===
		'{"outer":{"early":"prefix","inner":{"before":1,"trigger":2,"after":3},"after":4},"after":5}',
	"late fallback roots a detached ancestor while its descendant invokes collecting callbacks",
);

const lateArrayLog = [];
const lateArray = [
	"prefix",
	{
		toJSON(key) {
			lateArrayLog.push("toJSON:" + key);
			lateArray.length = 2;
			Object.setPrototypeOf(lateArray, {
				get 2() {
					lateArrayLog.push("get:2");
					collect();
					return undefined;
				},
			});
			lateArray[4] = 99;
			return undefined;
		},
	},
	2,
	3,
];
check(
	JSON.stringify(lateArray) === '["prefix",null,null,null]' &&
		lateArrayLog.join(",") === "toJSON:1,get:2",
	"late array fallback keeps the original length and performs inherited reads",
);

const lateProxyLog = [];
const lateProxyTarget = { first: 1, later: 2 };
const lateProxy = new Proxy(lateProxyTarget, {
	get(target, key, receiver) {
		lateProxyLog.push("get:" + key);
		if (key === "first") delete target.later;
		return Reflect.get(target, key, receiver);
	},
	ownKeys(target) {
		lateProxyLog.push("ownKeys");
		return Reflect.ownKeys(target);
	},
	getOwnPropertyDescriptor(target, key) {
		lateProxyLog.push("desc:" + key);
		return Reflect.getOwnPropertyDescriptor(target, key);
	},
});
check(
	JSON.stringify({ prefix: [1, 2, 3], proxy: lateProxy, last: 4 }) ===
		'{"prefix":[1,2,3],"proxy":{"first":1},"last":4}' &&
		lateProxyLog.join(",") ===
			"get:toJSON,ownKeys,desc:first,desc:later,get:first,get:later",
	"late proxy fallback performs each trap once in descriptor-before-get order",
);

const lateCycle = {
	prefix: [1, 2, 3],
	callback: {
		toJSON() {
			return lateCycle;
		},
	},
};
let lateCycleError = false;
try {
	JSON.stringify(lateCycle);
} catch (error) {
	lateCycleError = error instanceof TypeError;
}
check(lateCycleError, "late toJSON retains ancestor cycle membership");

const bigintLog = [];
const bigintSource = { prefix: [1, 2], bigint: 2n, later: 3 };
BigInt.prototype.toJSON = function (key) {
	bigintLog.push(key);
	bigintSource.later = 4;
	collect();
	return String(this);
};
check(
	JSON.stringify(bigintSource) === '{"prefix":[1,2],"bigint":"2","later":4}' &&
		bigintLog.join(",") === "bigint",
	"late BigInt fallback invokes inherited toJSON with the original key",
);
delete BigInt.prototype.toJSON;

const uncachedRows = [];
for (let i = 0; i < 300; i++) uncachedRows.push({ ["unique" + i]: i });
uncachedRows.push({
	uncachedBefore: 1,
	uncachedCallback: {
		toJSON() {
			Object.defineProperty(uncachedRows[300], "uncachedLater", {
				enumerable: false,
				get() {
					collect();
					return 4;
				},
			});
			return undefined;
		},
	},
	uncachedLater: 2,
});
check(
	JSON.stringify(uncachedRows).endsWith(',{"uncachedBefore":1,"uncachedLater":4}]'),
	"late fallback retains uncached shape key snapshots after many unique shapes",
);

const marker = new Error("marker");
const lateThrowLog = [];
const lateThrowing = {
	prefix: "retained".repeat(256),
	callback: {
		get toJSON() {
			lateThrowLog.push("get:toJSON");
			return function (key) {
				lateThrowLog.push("call:" + key);
				collect();
				throw marker;
			};
		},
	},
	later: {
		toJSON() {
			lateThrowLog.push("later");
		},
	},
};
let lateCaught;
try {
	JSON.stringify(lateThrowing);
} catch (error) {
	lateCaught = error;
}
check(
	lateCaught === marker &&
		lateThrowLog.join(",") === "get:toJSON,call:callback" &&
		JSON.stringify({ after: "late throw" }) === '{"after":"late throw"}',
	"late throwing toJSON reads and calls once, stops later work, and releases traversal state",
);

const throwLog = [];
const throwing = {};
Object.defineProperty(throwing, "first", {
	enumerable: true,
	get() {
		throwLog.push("first");
		return "x".repeat(128);
	},
});
Object.defineProperty(throwing, "second", {
	enumerable: true,
	get() {
		throwLog.push("second");
		throw marker;
	},
});
Object.defineProperty(throwing, "third", {
	enumerable: true,
	get() {
		throwLog.push("third");
		return 3;
	},
});
let caught;
try {
	JSON.stringify(throwing);
} catch (error) {
	caught = error;
}
check(
	caught === marker && throwLog.join(",") === "first,second",
	"throws stop later getters",
);
check(
	JSON.stringify({ after: "throw" }) === '{"after":"throw"}',
	"throw cleanup is traversal-local",
);

const toJSONLog = [];
const toJSONThrowing = {
	first: {
		toJSON() {
			toJSONLog.push("toJSON");
			throw marker;
		},
	},
};
Object.defineProperty(toJSONThrowing, "later", {
	enumerable: true,
	get() {
		toJSONLog.push("later");
		return 2;
	},
});
let toJSONError;
try {
	JSON.stringify(toJSONThrowing);
} catch (error) {
	toJSONError = error;
}
check(toJSONError === marker, "toJSON preserves the thrown value");
check(toJSONLog.join(",") === "toJSON", "toJSON throws stop later getters");

const replacerLog = [];
const replacerThrowing = { first: "x".repeat(128), second: 2 };
Object.defineProperty(replacerThrowing, "later", {
	enumerable: true,
	get() {
		replacerLog.push("get:later");
		return 3;
	},
});
let replacerError;
try {
	JSON.stringify(replacerThrowing, function (key, value) {
		if (key !== "") replacerLog.push("replace:" + key);
		if (key === "second") throw marker;
		return value;
	});
} catch (error) {
	replacerError = error;
}
check(replacerError === marker, "replacer preserves the thrown value");
check(
	replacerLog.join(",") === "replace:first,replace:second",
	"replacer throws after scratch reuse and stops later getters",
);

const cycle = {};
cycle.self = cycle;
let cycleError = false;
let bigintError = false;
try {
	JSON.stringify(cycle);
} catch (error) {
	cycleError = error instanceof TypeError;
}
try {
	JSON.stringify({ before: 1, value: 2n, after: 3 });
} catch (error) {
	bigintError = error instanceof TypeError;
}
check(cycleError && bigintError, "cycles and BigInts still throw TypeError");
check(
	JSON.stringify("\ud800A\udc00") === '"\\ud800A\\udc00"',
	"lone surrogates remain escaped",
);
check(
	JSON.stringify([
		{
			toJSON(key) {
				return key;
			},
		},
		2,
	]) === '["0",2]',
	"array toJSON receives its materialized index key",
);
check(
	JSON.stringify({
		toJSON(key) {
			return key === "" ? "root" : "bad";
		},
	}) === '"root"',
	"direct root serialization preserves the empty toJSON key",
);

const repeated = { id: 1, label: "x" };
let warm = true;
for (let round = 0; round < 3; round++)
	warm &&= JSON.stringify(repeated) === '{"id":1,"label":"x"}';
check(warm, "a repeated record serializes the same way every call");
Object.prototype.toJSON = function () {
	return "inherited";
};
check(
	JSON.stringify(repeated) === '"inherited"',
	"a toJSON added to Object.prototype is seen",
);
delete Object.prototype.toJSON;
check(JSON.stringify(repeated) === '{"id":1,"label":"x"}', "and its removal is seen too");
const reparented = { id: 2 };
JSON.stringify(reparented);
Object.setPrototypeOf(reparented, {
	toJSON() {
		return "reparented";
	},
});
check(JSON.stringify(reparented) === '"reparented"', "a new prototype's toJSON is seen");
const sameShape = { id: 3, label: "y" };
sameShape.toJSON = () => "own";
check(JSON.stringify(sameShape) === '"own"', "an own toJSON on a grown shape is seen");
const sized = [];
for (let i = 0; i < 200; i++) sized.push({ index: i, text: "abcdefghij" });
check(
	JSON.parse(JSON.stringify(sized)).length === 200,
	"a large array outgrows its size hint",
);

// Repeated records of one cached shape are written whole when every member is a
// flat scalar; each kind of member outside that set keeps the general path.
const flatRows = [
	{ id: 1, name: "plain", ok: true, none: null },
	{ id: -2147483648, name: 'quote"d', ok: false, none: null },
	{ id: 2147483647, name: "line\nbreak", ok: true, none: null },
	{ id: 0, name: "café", ok: false, none: null },
	{ id: -0, name: "x", ok: true, none: null },
	{ id: 1.5, name: "", ok: true, none: null },
	{ id: 7, name: "tail", ok: true, none: undefined },
	{ id: 8, name: "nested", ok: true, none: { deep: [1, "x"] } },
	{ id: 9, name: "wide ☃", ok: false, none: null },
	{ id: 10, name: "after wide", ok: false, none: null },
];
const numericRows = [
	0.125,
	-0,
	NaN,
	Infinity,
	-Infinity,
	1e-7,
	0.123456789012345,
	0.1234567890123456,
].map((value) => ({ value, ready: true }));
check(
	JSON.stringify(numericRows) ===
		'[{"value":0.125,"ready":true},{"value":0,"ready":true},{"value":null,"ready":true},{"value":null,"ready":true},{"value":null,"ready":true},{"value":1e-7,"ready":true},{"value":0.123456789012345,"ready":true},{"value":0.1234567890123456,"ready":true}]',
	"repeated numeric records keep the shortest formats and special number spellings",
);
const wideRecord = {};
for (let i = 0; i < 17; i++) wideRecord["f" + i] = i;
const quotedKeys = [
	{ 'a"b': 1, "c\\d": "e" },
	{ 'a"b': 2, "c\\d": "f" },
];
const unicodeKeys = [{ к: 1 }, { к: 2 }];
check(
	JSON.stringify(flatRows) ===
		'[{"id":1,"name":"plain","ok":true,"none":null},{"id":-2147483648,"name":"quote\\"d","ok":false,"none":null},{"id":2147483647,"name":"line\\nbreak","ok":true,"none":null},{"id":0,"name":"café","ok":false,"none":null},{"id":0,"name":"x","ok":true,"none":null},{"id":1.5,"name":"","ok":true,"none":null},{"id":7,"name":"tail","ok":true},{"id":8,"name":"nested","ok":true,"none":{"deep":[1,"x"]}},{"id":9,"name":"wide ☃","ok":false,"none":null},{"id":10,"name":"after wide","ok":false,"none":null}]',
	"flat records match member-wise output",
);
check(
	JSON.stringify([wideRecord, wideRecord]) ===
		'[{"f0":0,"f1":1,"f2":2,"f3":3,"f4":4,"f5":5,"f6":6,"f7":7,"f8":8,"f9":9,"f10":10,"f11":11,"f12":12,"f13":13,"f14":14,"f15":15,"f16":16},{"f0":0,"f1":1,"f2":2,"f3":3,"f4":4,"f5":5,"f6":6,"f7":7,"f8":8,"f9":9,"f10":10,"f11":11,"f12":12,"f13":13,"f14":14,"f15":15,"f16":16}]',
	"records wider than the flat path still serialize",
);
check(
	JSON.stringify(quotedKeys) === '[{"a\\"b":1,"c\\\\d":"e"},{"a\\"b":2,"c\\\\d":"f"}]',
	"escaped keys repeat verbatim",
);
check(
	JSON.stringify(unicodeKeys) === '[{"к":1},{"к":2}]',
	"wide keys keep the general path",
);

for (const gap of [
	"x",
	"é",
	"ab",
	"abc",
	"abcd",
	"abcde",
	"abcdefg",
	"abcdefgh",
	"0123456789",
	"Ā",
	"\ud800",
]) {
	const line = (depth, text) => "\n" + gap.repeat(depth) + text;
	const row = (id) =>
		"{" + line(3, '"id": ' + id + ",") + line(3, '"ok": true') + line(2, "}");
	const expected =
		"{" +
		line(1, '"rows": [') +
		line(2, row(1) + ",") +
		line(2, row(2) + ",") +
		line(2, row(3)) +
		line(1, "]") +
		line(0, "}");
	check(
		JSON.stringify(
			{
				rows: [
					{ id: 1, ok: true },
					{ id: 2, ok: true },
					{ id: 3, ok: true },
				],
			},
			null,
			gap,
		) === expected,
		"indentation preserves narrow, wide and lone-surrogate gaps at every nesting level",
	);
}

for (const gap of [
	undefined,
	2,
	"\t",
	"é",
	"abc",
	"abcd",
	"abcde",
	"abcdefg",
	"abcdefgh",
	"1234567890",
	"Ā",
	"123456789😀",
	undefined,
]) {
	for (const value of [
		flatRows,
		{ rows: flatRows, empty: [{}, []] },
		quotedKeys,
		unicodeKeys,
	]) {
		check(
			JSON.stringify(value, null, gap) ===
				JSON.stringify(value, (key, item) => item, gap),
			"cached records preserve indentation across gaps and depths",
		);
	}
}

const largeFormatCases = [444, 445, 480].map((length) => {
	const key = "k".repeat(length);
	return [
		{ [key]: 1, flag: true },
		{ [key]: 2, flag: false },
		{ [key]: 3, flag: true },
	];
});
const manyFormatFields = Array.from({ length: 3 }, (_, row) =>
	Object.fromEntries(
		Array.from({ length: 16 }, (_, field) => ["f" + field, row + field]),
	),
);
let deepFormatRows = [
	{ id: 1, flag: true },
	{ id: 2, flag: false },
	{ id: 3, flag: true },
];
for (let i = 0; i < 30; i++) deepFormatRows = { nested: deepFormatRows };
for (const value of [...largeFormatCases, manyFormatFields, deepFormatRows]) {
	check(
		JSON.stringify(value, null, "0123456789") ===
			JSON.stringify(value, (key, item) => item, "0123456789"),
		"large repeated formatting preserves keys and deep indentation",
	);
}

let prettyCallbackCalls = 0;
const prettyLate = {
	before: 1,
	nested: {
		kept: 2,
		drop: {
			toJSON() {
				prettyCallbackCalls++;
				prettyLate.nested.last = 5;
				delete prettyLate.after;
				Object.setPrototypeOf(prettyLate, { after: 7 });
				collect();
				return undefined;
			},
		},
		last: 3,
	},
	after: 4,
};
check(
	JSON.stringify(prettyLate, null, 2) ===
		'{\n  "before": 1,\n  "nested": {\n    "kept": 2,\n    "last": 5\n  },\n  "after": 7\n}' &&
		prettyCallbackCalls === 1,
	"pretty late fallback omits transformed members and resumes ancestor indentation",
);

let prettyArrayCalls = 0;
let prettyInheritedGets = 0;
const prettyArray = [
	1,
	{
		toJSON() {
			prettyArrayCalls++;
			prettyArray.length = 2;
			const prototype = Object.create(Array.prototype);
			Object.defineProperty(prototype, "3", {
				get() {
					prettyInheritedGets++;
					collect();
					return 8;
				},
			});
			Object.setPrototypeOf(prettyArray, prototype);
			return undefined;
		},
	},
	3,
	4,
];
check(
	JSON.stringify(prettyArray, null, 2) === "[\n  1,\n  null,\n  null,\n  8\n]" &&
		prettyArrayCalls === 1 &&
		prettyInheritedGets === 1,
	"pretty array fallback retains its length and reads inherited elements after mutation",
);

const spaceMutation = { value: 1 };
const boxedSpace = new Number(0);
boxedSpace.valueOf = () => {
	spaceMutation.value = 2;
	return 2;
};
check(
	JSON.stringify(spaceMutation, null, boxedSpace) === '{\n  "value": 2\n}',
	"space coercion mutates the input before a plain layout is selected",
);

// Shape plans outlive a call; a stringify nested in toJSON keeps its own.
let acrossCalls = true;
for (let i = 0; i < 6; i++) {
	acrossCalls &&= JSON.stringify({ id: i, tag: "a" }) === '{"id":' + i + ',"tag":"a"}';
}
check(acrossCalls, "a shape reuses its plan across calls");
const reentrant = {
	outer: 1,
	inner: {
		toJSON() {
			return JSON.stringify([
				{ outer: 2, inner: 3 },
				{ outer: 4, inner: 5 },
				{ outer: 6, inner: 7 },
			]);
		},
	},
};
for (let i = 0; i < 3; i++) {
	check(
		JSON.stringify([reentrant, reentrant]) ===
			'[{"outer":1,"inner":"[{\\"outer\\":2,\\"inner\\":3},{\\"outer\\":4,\\"inner\\":5},{\\"outer\\":6,\\"inner\\":7}]"},{"outer":1,"inner":"[{\\"outer\\":2,\\"inner\\":3},{\\"outer\\":4,\\"inner\\":5},{\\"outer\\":6,\\"inner\\":7}]"}]',
		"a nested stringify keeps its own plans",
	);
}
const manyShapes = [];
for (let i = 0; i < 300; i++) manyShapes.push({ ["k" + i]: i, v: i });
let manyOk = true;
for (let round = 0; round < 3; round++) {
	for (let i = 0; i < 300; i++) {
		manyOk &&= JSON.stringify(manyShapes[i]) === '{"k' + i + '":' + i + ',"v":' + i + "}";
	}
}
check(manyOk, "more shapes than the plan cache holds start it over");

console.log(failed ? "json-stringify-scratch FAIL" : "json-stringify-scratch PASS");
