"use strict";
const print = (name, value) => console.log(name, JSON.stringify(value));

function pairs(left, right) {
	const keys = Object.keys(left);
	const found = [];
	for (let index = keys.length; index-- !== 0;) {
		const key = keys[index];
		const own = Object.prototype.hasOwnProperty.call(right, key);
		found.push([key, left[key], right[key], own, key in right]);
	}
	return found;
}

function copyByIndex(source, target) {
	const keys = Object.keys(source);
	for (let index = 0; index < keys.length; index++)
		target[keys[index]] = source[keys[index]];
	return target;
}

function copyByIterator(source, target) {
	for (const key of Object.keys(source)) target[key] = source[key];
	return target;
}

function enumerated(object, visit = () => {}) {
	const found = [];
	for (const key in object) {
		visit(key);
		found.push([key, object[key]]);
	}
	return found;
}

function thrown(run) {
	try {
		return run();
	} catch (error) {
		return error.name;
	}
}

function dictionary() {
	const object = Object.create(null);
	for (let index = 0; index < 100; index++) object[`k${index}`] = index;
	delete object.k3;
	object.k3 = 300;
	return object;
}

const symbol = Symbol("symbol");
const source = { a: 1, b: 2, c: 3 };

print("same order", pairs(source, { a: 4, b: 5, c: 6 }));
print("other order", pairs(source, { c: 6, a: 4, b: 5 }));
print("missing and inherited", pairs(source, Object.create({ b: 7 })));
const hidden = { a: 1, [symbol]: 2, b: 3 };
Object.defineProperty(hidden, "hidden", { value: 4 });
hidden.c = 5;
print("names between hidden ones", pairs(hidden, hidden));
print("dictionary", pairs(dictionary(), dictionary()).slice(0, 4));
print("array", pairs(["x", "y"], ["z"]));

print(
	"object that changes while it is enumerated",
	(() => {
		const events = [];
		const object = Object.assign(Object.create({ z: 10 }), source);
		const found = enumerated(object, (key) => {
			if (key !== "a") return;
			delete object.a;
			delete object.b;
			Object.defineProperty(object, "c", {
				enumerable: true,
				get: () => events.push("getter"),
			});
			object.added = 50;
		});
		return { found, events };
	})(),
);

for (const [name, copy] of [
	["index", copyByIndex],
	["iterator", copyByIterator],
]) {
	print(`${name}: into the same shape`, copy(source, { a: 0, b: 0, c: 0 }));
	print(`${name}: into another order`, copy(source, { c: 0, b: 0 }));
	const frozen = Object.freeze({ a: 0, b: 0, c: 0 });
	print(`${name}: into a frozen object`, [thrown(() => copy(source, frozen)), frozen]);
	const events = [];
	const setters = {
		set a(value) {
			events.push(value);
		},
		b: 0,
		c: 0,
	};
	print(`${name}: into a setter`, [copy(source, setters), events]);
	const proxy = new Proxy(
		{ a: 0, b: 0, c: 0 },
		{
			set(target, key, value, receiver) {
				events.push([key, value]);
				return Reflect.set(target, key, value, receiver);
			},
		},
	);
	print(`${name}: into a proxy`, [copy(source, proxy), events]);
}

const shaped = (a, b, c) => ({ a, [symbol]: b, c });
const target = shaped(1, 2, 3);
const assigned = Object.assign(target, shaped(4, 5, 6), shaped(7, 8, 9));
print("assign", [assigned === target, assigned, assigned[symbol]]);
const fixed = Object.freeze(shaped(1, 2, 3));
print("assign to a frozen object", [
	thrown(() => Object.assign(fixed, shaped(4, 5, 6))),
	fixed,
]);
const partly = [shaped(1, 2, 3), shaped(4, 5, 6)];
for (const object of partly) Object.defineProperty(object, "c", { writable: false });
print("assign that fails halfway", [
	thrown(() => Object.assign(partly[0], partly[1])),
	partly[0],
	partly[0][symbol],
]);
