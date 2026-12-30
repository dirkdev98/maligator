// One site reads the `x` of every pair of these, so it knows the first when it meets the second.
import { PassThrough } from "node:stream";
import * as namespace from "./site-receivers.mjs";

export const x = "namespace";

const grown = (first) => {
	const object = { [first]: "grown" };
	for (let index = 0; index < 20; index++) object[`extra${index}`] = index;
	object.x = "grown";
	return object;
};
const table = () => {
	const object = { x: "table" };
	for (let index = 0; index < 100; index++) object[`entry${index}`] = index;
	delete object.entry50;
	return object;
};
const own = (object, value) => Object.assign(object, { x: value });
class Holder {
	static x = "static";
	x = "instance";
	y = 1;
}

const receivers = {
	first: () => ({ x: "first" }),
	firstOfTwo: () => ({ x: "first of two", y: 1 }),
	second: () => ({ y: 1, x: "second" }),
	third: () => ({ y: 1, z: 2, x: "third" }),
	other: () => ({ y: "other" }),
	otherOfTwo: () => ({ y: 1, z: "other of two" }),
	empty: () => ({}),
	getter: () => ({
		get x() {
			return this.y;
		},
		y: "getter",
	}),
	setter: () => ({ set x(_) {}, y: 1 }),
	inherited: () => ({ __proto__: { x: "inherited" }, y: 1 }),
	hides: () => ({ __proto__: { x: "hidden" }, x: "hides" }),
	bare: () => ({ __proto__: null, x: "bare" }),
	frozen: () => Object.freeze({ x: "frozen" }),
	hiddenName: () => Object.defineProperty({}, "x", { value: "hidden name" }),
	redefined: () => Object.defineProperty({ x: 1 }, "x", { get: () => "redefined" }),
	removed: () => {
		const object = { x: "removed", y: 1 };
		delete object.x;
		return object;
	},
	again: () => {
		const object = { x: 1, y: 1 };
		delete object.x;
		object.x = "again";
		return object;
	},
	grown: () => grown("x"),
	grownLate: () => grown("y"),
	table,
	instance: () => new Holder(),
	class: () => Holder,
	function: () => own(() => {}, "function"),
	namedFunction: () => own(function named() {}, "named function"),
	bound: () => own((() => {}).bind(null), "bound"),
	native: () => own(Array.prototype.at.bind([]), "native"),
	builtin: () => Math.max,
	array: () => own([1, 2], "array"),
	plainArray: () => [1, 2],
	map: () => own(new Map(), "map"),
	set: () => own(new Set(), "set"),
	weakMap: () => own(new WeakMap(), "weak map"),
	buffer: () => own(new ArrayBuffer(8), "buffer"),
	bytes: () => own(new Uint8Array(2), "bytes"),
	view: () => own(new DataView(new ArrayBuffer(8)), "view"),
	promise: () => own(Promise.resolve(), "promise"),
	date: () => own(new Date(0), "date"),
	regexp: () => own(/x/g, "regexp"),
	error: () => own(new Error("x"), "error"),
	wrapped: () => own(new String("ab"), "wrapped"),
	generator: () => own((function* () {})(), "generator"),
	iterator: () => own([][Symbol.iterator](), "iterator"),
	arguments: () =>
		own(
			(function () {
				return arguments;
			})(1, 2),
			"arguments",
		),
	proxy: () => new Proxy({ x: 1 }, { get: (_, name) => `proxy ${String(name)}` }),
	transparent: () => new Proxy({ x: "transparent" }, {}),
	namespace: () => namespace,
	string: () => "text",
	number: () => 1.5,
	symbol: () => Symbol.iterator,
	true: () => true,
	null: () => null,
	undefined: () => undefined,
};

let found;
// The first two keep a value across the read in a register that a call may lose, a word and
// a double. The last has only registers that a call keeps.
function besideWord(object, held) {
	found = object.x;
	return held;
}
function besideNumber(object, held) {
	const half = held / 2;
	found = object.x;
	return half * 2;
}
function besideCalls(object, held) {
	const before = String(held);
	found = object.x;
	return Number(before);
}

function attempt(read, object) {
	try {
		const held = read(object, 1.5);
		return held === 1.5 ? String(found) : `lost ${held}`;
	} catch (error) {
		return error.constructor.name;
	}
}

const chained = { __proto__: { x: "chained" } };
for (const read of [besideWord, besideNumber, besideCalls]) {
	for (const [name, make] of Object.entries(receivers)) {
		const answer = attempt(read, make());
		console.log(read.name, name, answer);
		for (const [other, makeOther] of Object.entries(receivers)) {
			const expected = attempt(read, makeOther());
			// After a name on the prototype chain, a site starts anew.
			attempt(read, chained);
			const pair = [make(), makeOther(), make(), makeOther(), make()];
			const answers = pair.map((object) => attempt(read, object));
			if (answers.some((got, index) => got !== (index % 2 === 0 ? answer : expected)))
				console.log("wrong", read.name, name, other, answers.join(" | "));
		}
	}
}

// A site that has met shapes without the name forgets them when it takes to one that has it.
for (const read of [besideWord, besideNumber, besideCalls]) {
	const without = ["a", "b", "c", "d"].map((name) => ({ [name]: `not x but ${name}` }));
	const answers = [];
	for (const object of [chained, ...without, ...without, { x: "own" }, ...without])
		answers.push(attempt(read, object));
	console.log(read.name, answers.join(" "));
}

// Reading more shapes than a site remembers, whose fields change between the reads.
const many = Array.from({ length: 12 }, (_, index) => {
	const object = {};
	for (let before = 0; before < index; before++) object[`before${before}`] = before;
	object.x = index;
	return object;
});
for (const read of [besideWord, besideNumber, besideCalls]) {
	let total = 0;
	for (let round = 0; round < 50; round++)
		for (const object of many) {
			total += Number(attempt(read, object));
			object.x += round;
		}
	console.log(read.name, total);
}

// Streams and their states have fields that the runtime makes when they are first read, under
// names that a plain object has as well.
const describe = (value) => (value === "plain" ? value : typeof value);
const readers = [
	(object, held) => [object._events, held],
	(object, held) => [object.buffer, held],
	(object, held) => {
		const half = held / 2;
		const events = object._events;
		return [events, half * 2];
	},
	(object, held) => {
		const half = held / 2;
		const buffer = object.buffer;
		return [buffer, half * 2];
	},
];
for (const [at, read] of readers.entries()) {
	const answers = [];
	for (let round = 0; round < 4; round++) {
		const stream = new PassThrough();
		const state = round % 2 === 0 ? stream._readableState : stream._writableState;
		for (const object of [
			{ _events: "plain", buffer: "plain" },
			stream,
			state,
			{ buffer: "b", _events: "e" },
		]) {
			const [value, held] = read(object, 1.5);
			answers.push(describe(value), held);
		}
		const [events] = readers[at - (at % 2)](stream, 1.5);
		events.added = () => answers.push("called");
		answers.push(stream.listenerCount("added"), stream.emit("added"));
	}
	console.log(at, answers.join(" "));
}
