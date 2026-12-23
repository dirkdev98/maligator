// Callbacks that the compiler gives an entry for Numbers, over elements that enter it, leave it halfway or never do. It
// finds a callback only at a call that names the method, so each method is spelled out.
"use strict";

const collect = globalThis.gc ?? (() => {});
const isOrdinary = process.env.MAL_ORDINARY_CALLS === "1";

/** The callback itself, or a Proxy of it that takes the ordinary call, with the same answers. */
const pass = (callback) => (isOrdinary ? new Proxy(callback, {}) : callback);

/**
 * The array itself, or the array with a method of its own that passes on a Proxy of the
 * callback. The call that names the method so still passes a function the compiler finds.
 */
function prepare(values, method) {
	if (!isOrdinary) return values;
	const builtin = Array.prototype[method];
	return Object.defineProperty(values, method, {
		value: (callback, ...seed) => builtin.call(values, pass(callback), ...seed),
	});
}

/** The calls of one method, each on a prepared array. */
const prepared = (calls, method) =>
	Object.fromEntries(
		Object.entries(calls).map(([name, call]) => [
			name,
			(values, seed) => call(prepare(values, method), seed),
		]),
	);

function show(value) {
	if (Object.is(value, -0)) return "-0";
	if (Array.isArray(value)) return `[${Array.from(value, pass(show))}]`;
	return typeof value === "string" ? `"${value}"` : String(value);
}

function report(name, run) {
	let result;
	try {
		result = show(run());
	} catch (error) {
		// The message of an engine's own error is its own business.
		result = `throws ${error instanceof RangeError ? error.message : error.name}`;
	}
	console.log(`${name} = ${result}`);
}

let elements = [];
let calls = 0;
let scale = 3;

function add_plain(sum, value) {
	return sum + value;
}
function add_weighed(sum, value, index) {
	return sum * 2 + value * index;
}
function add_captured(sum, value) {
	calls++;
	return sum + value * +scale;
}
function add_checked(sum, value) {
	if (value > 2) throw new RangeError(`stopped at ${sum}`);
	return sum + value;
}
function add_removing(sum, value) {
	delete elements[1];
	delete elements[2];
	return sum * 2 + value;
}
function add_shrinking(sum, value) {
	elements.length = 2;
	return sum * 2 + value;
}
function add_replacing(sum, value) {
	elements.fill("text", 1, 3);
	return sum + value;
}
function add_collecting(sum, value) {
	collect();
	return sum + value;
}
function add_nested(sum, value) {
	return sum + +prepare([value, value * 2], "reduce").reduce(add_plain, 1);
}
function add_received(sum, value) {
	return sum + value * +this.scale;
}
// Most of its calls pass one Number, so its entry for them is none that a builtin can use.
function add_partly(sum, value) {
	return sum * 2 + value;
}
const partly = [
	(text) => add_partly(1, text),
	(text) => add_partly(2, text),
	(text) => add_partly(3, text),
	(text) => add_partly(4, text),
	(text) => add_partly(5, text),
];
report("one Number", () => partly.map(pass((call) => call("x"))));

const folds = {
	reduce: {
		plain: (values, seed) => values.reduce(add_plain, seed),
		seedless: (values) => values.reduce(add_plain),
		weighed: (values) => values.reduce(add_weighed, 0),
		captured: (values) => values.reduce(add_captured, 0),
		checked: (values) => values.reduce(add_checked, 0),
		removing: (values) => values.reduce(add_removing, 0),
		shrinking: (values) => values.reduce(add_shrinking, 0),
		replacing: (values) => values.reduce(add_replacing, 0),
		collecting: (values) => values.reduce(add_collecting, 0),
		nested: (values) => values.reduce(add_nested, 0),
		received: (values) => values.reduce(add_received, 0),
		partly: (values) => values.reduce(add_partly, 0),
	},
	reduceRight: {
		plain: (values, seed) => values.reduceRight(add_plain, seed),
		seedless: (values) => values.reduceRight(add_plain),
		weighed: (values) => values.reduceRight(add_weighed, 0),
		captured: (values) => values.reduceRight(add_captured, 0),
		checked: (values) => values.reduceRight(add_checked, 0),
		removing: (values) => values.reduceRight(add_removing, 0),
		shrinking: (values) => values.reduceRight(add_shrinking, 0),
		replacing: (values) => values.reduceRight(add_replacing, 0),
		collecting: (values) => values.reduceRight(add_collecting, 0),
		nested: (values) => values.reduceRight(add_nested, 0),
		received: (values) => values.reduceRight(add_received, 0),
		partly: (values) => values.reduceRight(add_partly, 0),
	},
};

const inherited = [1, , 3];
Object.setPrototypeOf(inherited, Object.create(Array.prototype, { 1: { value: 20 } }));

for (const [method, known] of Object.entries(folds)) {
	const fold = prepared(known, method);
	for (const [name, values, seed] of [
		["integers and fractions", [1, 0.5, -3, 1e300, 2 ** 31], 0],
		["negative zero", [-0, -0], -0],
		["NaN", [1, NaN, 2], 0],
		["infinities", [Infinity, 1, -Infinity], 0],
		["a string first", ["1", 2, 3], 0],
		["a string halfway", [1, 2, "3", 4, 5], 0],
		["a string last", [1, 2, "3"], 0],
		["a hole halfway", [1, 2, , 4, 5], 0],
		["an inherited element", inherited, 0],
		["an object halfway", [1, 2, { valueOf: () => 3 }, 4], 0],
		["undefined halfway", [1, undefined, 2], 0],
		["a string seed", [1, 2, 3], ""],
		["an undefined seed", [1, 2, 3], undefined],
		["BigInts", [1n, 2n], 0n],
		["a BigInt halfway", [1, 2n, 3], 0],
		["nothing", [], 7],
	])
		report(`${method} ${name}`, () => fold.plain(values, seed));
	report(`${method} without a seed`, () => fold.seedless([1, 0.5, -3]));
	report(`${method} one element`, () => fold.seedless([, 4]));
	report(`${method} nothing without a seed`, () => fold.seedless([]));
	report(`${method} the index`, () => fold.weighed([4, 5, 6.5, , 7]));
	report(`${method} a captured variable`, () => fold.captured([1, 2, 3]));
	scale = "4";
	report(`${method} the variable changed`, () => fold.captured([1, 2, 3]));
	scale = 3;
	report(`${method} calls so far`, () => calls);
	report(`${method} a throw`, () => fold.checked([1, 2, 3, 4]));
	for (const change of ["removing", "shrinking", "replacing"])
		report(`${method} ${change}`, () => fold[change]((elements = [1, 2, 3, 4])));
	report(`${method} collections`, () => fold.collecting([1, 2, "3", 4]));
	report(`${method} nested`, () => fold.nested([1, 2, 3]));
	report(`${method} no receiver`, () => fold.received([1, 2, 3]));
	report(`${method} a bound receiver`, () =>
		[1, 2, 3][method](pass(add_received.bind({ scale: 2 })), 0),
	);
	report(`${method} partly`, () => fold.partly([1, 2, "3"]));
}

function order_plain(left, right) {
	return left - right;
}
function order_kinds(left, right) {
	return left < right ? -1 : left > right ? 1 : 0;
}
function order_captured(left, right) {
	return (left - right) * +scale;
}
function order_checked(left, right) {
	if (left === right) throw new RangeError("equal");
	return left - right;
}
function order_changing(left, right) {
	elements.length = 1;
	return left - right;
}
function order_collecting(left, right) {
	collect();
	return left - right;
}
function order_nested(left, right) {
	const [least] = prepare([left, right], "toSorted").toSorted(order_plain);
	return +least - right || left - right;
}

const sorts = {
	sort: {
		plain: (values) => values.sort(order_plain),
		kinds: (values) => values.sort(order_kinds),
		captured: (values) => values.sort(order_captured),
		checked: (values) => values.sort(order_checked),
		changing: (values) => values.sort(order_changing),
		collecting: (values) => values.sort(order_collecting),
		nested: (values) => values.sort(order_nested),
		weighed: (values) => values.sort(add_weighed),
	},
	toSorted: {
		plain: (values) => values.toSorted(order_plain),
		kinds: (values) => values.toSorted(order_kinds),
		captured: (values) => values.toSorted(order_captured),
		checked: (values) => values.toSorted(order_checked),
		changing: (values) => values.toSorted(order_changing),
		collecting: (values) => values.toSorted(order_collecting),
		nested: (values) => values.toSorted(order_nested),
		weighed: (values) => values.toSorted(add_weighed),
	},
};

for (const [method, known] of Object.entries(sorts)) {
	const sort = prepared(known, method);
	for (const [name, values] of [
		["integers and fractions", [3, 0.5, -1, 1e9, 2 ** 40]],
		["zeros", [0, -0, 1, -0, 0]],
		["NaN", [NaN, NaN]],
		["a string left", ["10", 9]],
		["a string right", [10, "9"]],
		["mixed kinds", [10, "9", 1, "2", 30]],
		["holes and undefined", [3, , undefined, 1, , 2]],
		["an object", [3, { valueOf: () => 1 }, 2]],
		["BigInts", [2n, 1n]],
	]) {
		report(`${method} ${name}`, () => sort.plain(values.slice()));
		report(`${method} ${name} by kind`, () => sort.kinds(values.slice()));
	}
	for (const order of ["3", -1]) {
		scale = order;
		report(`${method} times ${order}`, () => sort.captured([3, 1, 2]));
	}
	scale = 3;
	report(`${method} a throw`, () => sort.checked([3, 1, 1, 2]));
	report(`${method} a change`, () => sort.changing((elements = [3, 1, 2])));
	report(`${method} collections`, () => sort.collecting([3, "1", 2]));
	report(`${method} nested`, () => sort.nested([3, 1, 2]));
	report(`${method} three parameters`, () => sort.weighed([3, 1, 2]));
	report(`${method} a bound comparator`, () =>
		[1, 3, 2][method](pass(order_plain.bind(undefined))),
	);
}
