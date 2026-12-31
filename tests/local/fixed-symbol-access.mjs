import assert from "node:assert/strict";
import { field } from "./fixed-symbol-key.mjs";

function readOnReceiver() {
	return this[field];
}

function read(record) {
	return readOnReceiver.call(record);
}

function has(record) {
	return field in record;
}

function write(record, value) {
	record[field] = value;
}

const prototype = {};
const record = Object.create(prototype);
for (let repeat = 0; repeat < 3; repeat++) {
	assert.equal(read(record), undefined);
	assert.equal(has(record), false);
}

prototype[field] = "inherited";
assert.equal(read(record), "inherited");
assert.equal(has(record), true);
write(record, "own");
assert.equal(read(record), "own");
delete record[field];
assert.equal(read(record), "inherited");

const effects = [];
Object.defineProperty(prototype, field, {
	configurable: true,
	get() {
		effects.push("get");
		return "accessor";
	},
	set(value) {
		effects.push(value);
	},
});
assert.equal(has(record), true);
assert.deepEqual(effects, []);
assert.equal(read(record), "accessor");
write(record, "set");
assert.deepEqual(effects, ["get", "set"]);
delete prototype[field];
assert.equal(has(record), false);

const proxy = new Proxy(record, {
	get(target, key, receiver) {
		assert.equal(key, field);
		effects.push("proxy get");
		return Reflect.get(target, key, receiver);
	},
	has(target, key) {
		assert.equal(key, field);
		effects.push("proxy has");
		return Reflect.has(target, key);
	},
	set(target, key, value, receiver) {
		assert.equal(key, field);
		effects.push("proxy set");
		return Reflect.set(target, key, value, receiver);
	},
});
write(proxy, "through proxy");
assert.equal(has(proxy), true);
assert.equal(read(proxy), "through proxy");
assert.deepEqual(effects.slice(2), ["proxy set", "proxy has", "proxy get"]);

Object.freeze(record);
assert.throws(() => write(record, "rejected"), TypeError);
assert.equal(read(record), "through proxy");
assert.throws(() => has(42), TypeError);
assert.throws(() => read(null), TypeError);

/** Its closures share their code, and each has a symbol of its own. */
function store() {
	const own = Symbol("own");
	return {
		get: (holder) => holder[own],
		set(holder, value) {
			holder[own] = value;
		},
		has: (holder) => own in holder,
	};
}

const stores = [store(), store(), store()];
const holders = [{}, { a: 1 }, { b: 1, a: 1 }, [], () => {}];
for (let round = 0; round < 3; round++) {
	for (const [at, { get, set, has }] of stores.entries()) {
		for (const [place, holder] of holders.entries()) {
			const before = round === 0 ? undefined : `${round - 1} ${at} ${place}`;
			assert.equal(get(holder), before);
			assert.equal(has(holder), round !== 0);
			set(holder, `${round} ${at} ${place}`);
		}
		for (const [place, holder] of holders.entries())
			assert.equal(get(holder), `${round} ${at} ${place}`);
	}
}
console.log("fixed symbol property access passed");
