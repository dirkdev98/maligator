"use strict";

const assert = require("node:assert/strict");

function getterReplacesItself() {
	const make = (value) => ({
		get value() {
			Object.defineProperty(this, "value", { value, writable: true });
			return value + 1;
		},
	});
	const read = (object) => object.value;
	for (let i = 0; i < 32; i++) {
		const left = make(i);
		const right = make(-i);
		assert.equal(read(left), i + 1);
		assert.equal(read(right), 1 - i);
		assert.equal(read(left), i);
		assert.equal(read(right), -i);
	}
}

function iteratorReadsValueAfterDone() {
	let calls = 0;
	const iterator = {
		[Symbol.iterator]() {
			return this;
		},
		next() {
			const object = {
				get done() {
					this.value = 42;
					return calls++ > 0;
				},
				value: 1,
			};
			return object;
		},
	};
	assert.deepEqual([...iterator], [42]);
}

function spreadUsesOwnKeysOrder() {
	const order = [];
	const symbol = Symbol("label");
	const object = {
		[symbol]: 0,
		get current() {
			order.push("string");
			return 1;
		},
	};
	Object.defineProperty(object, symbol, {
		get() {
			order.push("symbol");
			return 2;
		},
	});
	const copy = { ...object };
	assert.deepEqual(order, ["string", "symbol"]);
	assert.deepEqual(Reflect.ownKeys(copy), ["current", symbol]);
}

function accessorEndpointsSurviveDictionaryGrowth() {
	const object = {};
	const make = (value) => ({
		get() {
			return value;
		},
		set(next) {
			value = next;
		},
		enumerable: true,
		configurable: true,
	});
	const read = (target) => target.count;
	const write = (target, value) => (target.count = value);
	Object.defineProperty(object, "count", make(0));
	for (let i = 0; i < 80; i++) {
		if (i === 40) Object.defineProperty(object, "count", make(i));
		object["property_" + i] = String(i);
		assert.equal(read(object), i);
		write(object, i + 1);
	}
	Object.freeze(object);
	write(object, 91);
	assert.equal(read(object), 91);
	assert.equal(Object.getOwnPropertyDescriptor(object, "count").configurable, false);
}

function throwingGetterCrossesWarmSite() {
	let throws = false;
	const object = {
		get value() {
			if (throws) throw 42;
			return 1;
		},
	};
	const read = (target) => target.value;
	for (let i = 0; i < 16; i++) assert.equal(read(object), 1);
	throws = true;
	try {
		read(object);
	} catch (error) {
		assert.equal(error, 42);
		return;
	}
	throw new Error("expected the getter to throw");
}

function staticSetterUsesReceiver() {
	function make() {
		return class {
			static set count(value) {
				this.saved = value;
			}
		};
	}
	const left = make();
	const right = make();
	const write = (target, value) => (target.count = value);
	for (let i = 0; i < 16; i++) {
		write(left, i);
		write(right, i + 1);
	}
	assert.equal(left.saved, 15);
	assert.equal(right.saved, 16);
}

const cases = {
	staticSetterUsesReceiver,
	getterReplacesItself,
	iteratorReadsValueAfterDone,
	spreadUsesOwnKeysOrder,
	accessorEndpointsSurviveDictionaryGrowth,
	throwingGetterCrossesWarmSite,
};
const selected = process.env.SHAPED_ACCESSOR_CASE;
cases[selected]();
console.log(selected);
