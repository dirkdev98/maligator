"use strict";
const assert = require("node:assert/strict");

// What the key holds isn't known where the method reads it.
function accessors(key) {
	return {
		read() {
			return this[key];
		},
		readTwice() {
			return [this[key], this[key]];
		},
	};
}

const state = Symbol("state");
const other = Symbol("other");
const { read } = accessors(state);

class Base {
	constructor(value) {
		this[state] = value;
	}
}
class Wide extends Base {
	constructor(value) {
		super(value);
		this.extra = 1;
		this[other] = "other";
	}
}

const receivers = [
	[new Base("own"), "own"],
	[new Wide("wide"), "wide"],
	[Object.create(new Base("inherited")), "inherited"],
	[{}, undefined],
	[Object.freeze({ [state]: "frozen" }), "frozen"],
	[Object.assign([1, 2], { [state]: "on an array" }), "on an array"],
	[new Uint8Array(2), undefined],
	[
		{
			get [state]() {
				return this.count++;
			},
			count: 7,
		},
		7,
	],
	[new Proxy({}, { get: (_, key) => key }), state],
	["text", undefined],
];
for (let round = 0; round < 3; round++) {
	for (const [receiver, expected] of receivers) {
		if (receiver.count !== undefined) receiver.count = 7;
		assert.equal(read.call(receiver), expected);
	}
}
assert.throws(() => read.call(undefined), TypeError);

const object = new Base("before");
assert.equal(read.call(object), "before");
delete object[state];
assert.equal(read.call(object), undefined);
Base.prototype[state] = "from the prototype";
assert.equal(read.call(object), "from the prototype");

let converted = 0;
const keys = [
	[other, new Wide(0), "other"],
	["extra", new Wide(0), 1],
	[1, ["a", "b"], "b"],
	["1", ["a", "b"], "b"],
	[1, "text", "e"],
	[1.5, { 1.5: "a half" }, "a half"],
	[-0, ["zero"], "zero"],
	["length", [1, 2, 3], 3],
	[1, new Uint8Array([4, 5]), 5],
	[null, { null: "null" }, "null"],
	[{ toString: () => (converted++, "extra") }, new Wide(0), 1],
	[state, new Base("again"), "again"],
];
for (let round = 0; round < 2; round++) {
	for (const [key, receiver, expected] of keys) {
		assert.equal(accessors(key).read.call(receiver), expected);
		assert.deepEqual(accessors(key).readTwice.call(receiver), [expected, expected]);
	}
}
assert.equal(converted, 6);
console.log("captured keys on this passed");
