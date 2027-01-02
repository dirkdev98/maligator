"use strict";
// Array.from, spread and Iterator.from perform Get(items, @@iterator) on every call,
// also for builtin iterators whose method they inherit.
const pair = new Set([2, 1]);
const entries = new Map([
	["a", 1],
	["b", 2],
]);
let steady = "";
for (let i = 0; i < 100; i++) {
	steady =
		Array.from(Set.prototype.keys.call(pair)).join() +
		"|" +
		Array.from(entries.values()).join();
}
console.log("steady", steady);
console.log("spread", [...Set.prototype.values.call(pair)].join());
console.log("Iterator.from", Iterator.from(entries.keys()).toArray().join());

// A Set without a mapper is copied without its iterator, until something could tell.
const members = new Set(["a", , "b", 3]);
members.delete("a");
members.add("a");
class Collected {}
class Doubled extends Set {
	*[Symbol.iterator]() {
		for (const member of super.values()) yield member + member;
	}
}
const shadowed = new Set([1, 2]);
shadowed[Symbol.iterator] = () => ["own"].values();
console.log(
	"set",
	JSON.stringify([
		Array.from(members),
		Array.from(members, undefined),
		Array.from(members, (member, index) => [member, index]),
		Array.from(new Set()),
		Array.from(new Doubled([1, 2])),
		Array.from(shadowed),
		Array.from(Object.setPrototypeOf(new Set([1]), null)),
		Array.from.call(Collected, members),
	]),
	Array.from.call(Collected, members) instanceof Collected,
);

const ownGetter = pair.values();
let ownReads = 0;
Object.defineProperty(ownGetter, Symbol.iterator, {
	get() {
		ownReads++;
		return () => [7, 8][Symbol.iterator]();
	},
});
console.log("own getter", Array.from(ownGetter).join(), ownReads);

const ownData = pair.keys();
ownData[Symbol.iterator] = () => new Set(["own"]).values();
console.log("own data", Array.from(ownData).join());

const nonCallable = pair.keys();
Object.defineProperty(nonCallable, Symbol.iterator, { value: 1 });
try {
	Array.from(nonCallable);
} catch (error) {
	console.log("non-callable", error.constructor.name);
}

const absent = pair.keys();
Object.defineProperty(absent, Symbol.iterator, { value: undefined });
console.log("array-like", Array.from(absent).length);

for (const method of [undefined, null]) {
	const arrayLike = { [Symbol.iterator]: method, length: 2, 0: "x", 1: "y" };
	const built = Array.from.call(function (length) {
		this.requested = length;
	}, arrayLike);
	console.log("no method", method, Array.from(arrayLike).join(), JSON.stringify(built));
}

const setIteratorPrototype = Object.getPrototypeOf(pair.keys());
const iteratorPrototype = Object.getPrototypeOf(setIteratorPrototype);
const selfIterator = iteratorPrototype[Symbol.iterator];
let methodCalls = 0;
iteratorPrototype[Symbol.iterator] = function () {
	methodCalls++;
	return selfIterator.call(this);
};
console.log(
	"replaced",
	Array.from(pair.keys()).join(),
	[...entries.values()].join(),
	methodCalls,
);
Object.defineProperty(setIteratorPrototype, Symbol.iterator, {
	get() {
		methodCalls += 10;
		return () => ["shadow"][Symbol.iterator]();
	},
	configurable: true,
});
console.log("shadowed", Array.from(pair.keys()).join(), methodCalls);
delete setIteratorPrototype[Symbol.iterator];
iteratorPrototype[Symbol.iterator] = selfIterator;
console.log("restored", Array.from(pair.keys()).join(), methodCalls);

const setNext = setIteratorPrototype.next;
setIteratorPrototype.next = function () {
	methodCalls++;
	return setNext.call(this);
};
console.log("replaced next", Array.from(pair).join(), methodCalls);
setIteratorPrototype.next = setNext;
Set.prototype[Symbol.iterator] = () => ["replaced"].values();
console.log("replaced Set iterator", Array.from(pair).join(), methodCalls);
