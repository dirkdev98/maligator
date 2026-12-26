"use strict";

let passed = 0;
let total = 0;
function check(name, condition) {
	total++;
	if (condition) {
		passed++;
	} else {
		console.log("FAIL: " + name);
	}
}

const hostGc = globalThis.__mal_collect_garbage;
function collect() {
	const garbage = [];
	for (let i = 0; i < 64; i++) garbage.push({ value: "garbage-" + i });
	if (typeof hostGc === "function") hostGc();
}

function cursorValues(iterable, visit) {
	const results = [];
	for (const value of iterable) {
		results.push(value);
		if (visit) visit(value);
	}
	return results;
}

function cursorPairs(iterable) {
	const results = [];
	for (const [key, value] of iterable) results.push([key, value]);
	return results;
}

class CollectionField {
	constructor(items) {
		this.items = items;
	}
	values() {
		const results = [];
		for (const value of this.items) results.push(value);
		return results;
	}
	pairs(visit) {
		const results = [];
		for (const [key, value] of this.items) {
			results.push([key, value]);
			if (visit) visit(key);
		}
		return results;
	}
}

function exitCollectionLoop(iterable, exit) {
	for (const value of iterable) {
		if (exit === "return") return value;
		if (exit === "throw") throw "loop body";
		break;
	}
	return "break";
}

const keyObject = {};
const valueObject = {};
const orderedMap = new Map([
	[-0, "zero"],
	["last", "deleted"],
	[keyObject, valueObject],
]);
const keysToDrain = orderedMap.keys();
orderedMap.delete("last");
orderedMap.set("last", "reinserted");
const drainedKeys = Array.from(keysToDrain);
const valuesToDrain = orderedMap.values();
const drainedValues = Array.from(valuesToDrain);
orderedMap.set("later", "later");
check(
	"Array.from exhausts Map keys and values in insertion order",
	drainedKeys.length === 3 &&
		Object.is(drainedKeys[0], 0) &&
		drainedKeys[1] === keyObject &&
		drainedKeys[2] === "last" &&
		drainedValues.length === 3 &&
		drainedValues[0] === "zero" &&
		drainedValues[1] === valueObject &&
		drainedValues[2] === "reinserted" &&
		keysToDrain.next().done &&
		valuesToDrain.next().done,
);
const partiallyRead = orderedMap.keys();
partiallyRead.next();
check(
	"Array.from starts at the current Map cursor",
	Array.from(partiallyRead)[0] === keyObject,
);
const customKeys = orderedMap.keys();
let customSteps = 0;
Object.defineProperty(customKeys, "next", {
	value: () => (++customSteps === 1 ? { done: false, value: 42 } : { done: true }),
});
check(
	"Array.from honors a Map iterator's own next",
	Array.from(customKeys).join() === "42" && customSteps === 2,
);

const cursorMap = new Map([
	[1, 10],
	[2, 20],
	[3, 30],
]);
const cursorSet = new Set([1, 2, 3]);
// Run the live cursor cases before the fixture changes watched primordials.
const cursorResults = [
	cursorValues(cursorMap),
	cursorValues(cursorMap.keys()),
	cursorValues(cursorMap.values()),
	cursorPairs(cursorMap.entries()),
	new CollectionField(cursorSet).values(),
	cursorValues(cursorSet.keys()),
	cursorValues(cursorSet.values()),
	new CollectionField(cursorSet.entries()).pairs(),
	new CollectionField(cursorMap).pairs((key) => {
		if (key === 1) {
			cursorMap.delete(2);
			cursorMap.set(4, 40);
		}
		if (key === 4) {
			cursorMap.set(5, 50);
			cursorMap.clear();
			cursorMap.set(6, 60);
		}
	}),
	cursorValues(cursorSet, (value) => {
		if (value === 1) {
			cursorSet.delete(2);
			cursorSet.add(4);
		}
		if (value === 4) {
			cursorSet.add(5);
			cursorSet.clear();
			cursorSet.add(6);
		}
	}),
	cursorValues([7, 8]),
	cursorValues("a\u{1f642}"),
	cursorValues({
		*[Symbol.iterator]() {
			yield "plain";
		},
	}),
];

class CustomIteratorMap extends Map {
	*[Symbol.iterator]() {
		yield "subclass";
	}
}
cursorResults.push(cursorValues(new CustomIteratorMap()));
check(
	"cursors visit ordered entries and observe mutation",
	JSON.stringify(cursorResults) ===
		JSON.stringify([
			[
				[1, 10],
				[2, 20],
				[3, 30],
			],
			[1, 2, 3],
			[10, 20, 30],
			[
				[1, 10],
				[2, 20],
				[3, 30],
			],
			[1, 2, 3],
			[1, 2, 3],
			[1, 2, 3],
			[
				[1, 1],
				[2, 2],
				[3, 3],
			],
			[
				[1, 10],
				[3, 30],
				[4, 40],
				[6, 60],
			],
			[1, 3, 4, 6],
			[7, 8],
			["a", "🙂"],
			["plain"],
			["subclass"],
		]),
);

function makeNewTarget(marker, onGet) {
	return new Proxy(function () {}, {
		get(target, key, receiver) {
			if (key === "prototype") {
				onGet();
				const prototype = { marker };
				collect();
				return prototype;
			}
			return Reflect.get(target, key, receiver);
		},
	});
}

const ignoredObject = { ignored: true };
let objectPrototypeGets = 0;
const derivedObject = Reflect.construct(
	Object,
	[ignoredObject],
	makeNewTarget(101, () => objectPrototypeGets++),
);
check(
	"Object derived construction",
	derivedObject !== ignoredObject &&
		!Object.hasOwn(derivedObject, "ignored") &&
		Object.getPrototypeOf(derivedObject).marker === 101 &&
		objectPrototypeGets === 1,
);

let mapPrototypeGets = 0;
const derivedMap = Reflect.construct(
	Map,
	[],
	makeNewTarget(202, () => mapPrototypeGets++),
);
Map.prototype.set.call(derivedMap, "answer", 42);
check(
	"Map custom newTarget prototype once",
	Map.prototype.get.call(derivedMap, "answer") === 42 &&
		Object.getPrototypeOf(derivedMap).marker === 202 &&
		mapPrototypeGets === 1,
);

let setPrototypeGets = 0;
const derivedSet = Reflect.construct(
	Set,
	[],
	makeNewTarget(303, () => setPrototypeGets++),
);
Set.prototype.add.call(derivedSet, "value");
check(
	"Set custom newTarget prototype once",
	Set.prototype.has.call(derivedSet, "value") &&
		Object.getPrototypeOf(derivedSet).marker === 303 &&
		setPrototypeGets === 1,
);

const capturedSetAdderPrototype = Object.create(Set.prototype);
function CapturedSetAdderTarget() {}
CapturedSetAdderTarget.prototype = capturedSetAdderPrototype;
let replacementSetAdderCalls = 0;
const capturedSetAdderIterable = {
	get [Symbol.iterator]() {
		Object.defineProperty(capturedSetAdderPrototype, "add", {
			value() {
				replacementSetAdderCalls++;
			},
		});
		let emitted = false;
		return function () {
			return {
				next() {
					if (emitted) return { done: true };
					emitted = true;
					return { done: false, value: "captured-set-value" };
				},
			};
		};
	},
};
const capturedSetAdder = Reflect.construct(
	Set,
	[capturedSetAdderIterable],
	CapturedSetAdderTarget,
);
check(
	"Set constructor retains the adder captured before iterator effects",
	replacementSetAdderCalls === 0 &&
		Set.prototype.has.call(capturedSetAdder, "captured-set-value"),
);

const denseSetObject = { marker: 304 };
const denseSetSource = [1, 2, 2, "value", denseSetObject];
const denseSet = new Set(denseSetSource);
denseSet.add("set-only");
denseSetSource.push("array-only");
check(
	"Set constructor consumes dense arrays with identity and independent mutation",
	denseSet.size === 5 &&
		denseSet.has(denseSetObject) &&
		denseSet.has("set-only") &&
		!denseSet.has("array-only") &&
		[...denseSet].join(",") === "1,2,value,[object Object],set-only",
);

const sparseSetSource = [1, , 3];
const sparseSetPrototype = Object.create(Array.prototype);
sparseSetPrototype[1] = "inherited-set-hole";
Object.setPrototypeOf(sparseSetSource, sparseSetPrototype);
const sparseSet = new Set(sparseSetSource);
check(
	"Set constructor falls back for inherited dense-array holes",
	[...sparseSet].join(",") === "1,inherited-set-hole,3",
);

const customSetArrayIterator = [1, 2, 3];
customSetArrayIterator[Symbol.iterator] = function* () {
	yield 7;
	yield 8;
};
check(
	"Set constructor preserves overridden array iteration",
	[...new Set(customSetArrayIterator)].join(",") === "7,8",
);

const copiedSetObject = { marker: 305 };
const copiedSetSource = new Set(["first", copiedSetObject, NaN, -0]);
copiedSetSource.delete("first");
copiedSetSource.add("first");
const copiedSet = new Set(copiedSetSource);
copiedSet.add("copy-only");
copiedSet.delete(NaN);
check(
	"Set constructor copies exact Set values independently in order",
	copiedSet.size === 4 &&
		copiedSet.has(copiedSetObject) &&
		copiedSet.has(0) &&
		copiedSet.has("first") &&
		copiedSetSource.size === 4 &&
		copiedSetSource.has(NaN) &&
		!copiedSetSource.has("copy-only") &&
		[...copiedSet].join(",") === "[object Object],0,first,copy-only",
);

const advancedSetValuesSource = new Set(["skipped", "kept"]);
const advancedSetValues = advancedSetValuesSource.values();
advancedSetValues.next();
const copiedSetRemainder = new Set(advancedSetValues);
check(
	"Set constructor consumes and exhausts an advanced exact values cursor",
	copiedSetRemainder.size === 1 &&
		copiedSetRemainder.has("kept") &&
		advancedSetValues.next().done === true,
);

const exhaustedSetValuesSource = new Set(["done"]);
const exhaustedSetValues = exhaustedSetValuesSource.values();
exhaustedSetValues.next();
exhaustedSetValues.next();
const copiedExhaustedSetValues = new Set(exhaustedSetValues);
exhaustedSetValuesSource.add("late");
check(
	"Set constructor preserves sticky exhaustion for exact values cursors",
	copiedExhaustedSetValues.size === 0 && exhaustedSetValues.next().done === true,
);

const weakSetValue = { marker: "weak-set-value" };
const capturedWeakSetAdderPrototype = Object.create(WeakSet.prototype);
function CapturedWeakSetAdderTarget() {}
CapturedWeakSetAdderTarget.prototype = capturedWeakSetAdderPrototype;
let replacementWeakSetAdderCalls = 0;
const capturedWeakSetAdderIterable = {
	get [Symbol.iterator]() {
		Object.defineProperty(capturedWeakSetAdderPrototype, "add", {
			value() {
				replacementWeakSetAdderCalls++;
			},
		});
		let emitted = false;
		return function () {
			return {
				next() {
					if (emitted) return { done: true };
					emitted = true;
					return { done: false, value: weakSetValue };
				},
			};
		};
	},
};
const capturedWeakSetAdder = Reflect.construct(
	WeakSet,
	[capturedWeakSetAdderIterable],
	CapturedWeakSetAdderTarget,
);
check(
	"WeakSet constructor retains the adder captured before iterator effects",
	replacementWeakSetAdderCalls === 0 &&
		WeakSet.prototype.has.call(capturedWeakSetAdder, weakSetValue),
);

let weakSetIteratorClosed = false;
let weakSetPrimitiveThrew = false;
try {
	new WeakSet({
		[Symbol.iterator]() {
			return {
				next() {
					return { done: false, value: 1 };
				},
				return() {
					weakSetIteratorClosed = true;
					return {};
				},
			};
		},
	});
} catch (error) {
	weakSetPrimitiveThrew = error instanceof TypeError;
}
check(
	"WeakSet direct constructor rejects primitives and closes the iterator",
	weakSetPrimitiveThrew && weakSetIteratorClosed,
);

const selfSet = new Set([1, 2, 3]);
const selfUnion = selfSet.union(selfSet);
const selfIntersection = selfSet.intersection(selfSet);
selfUnion.add(4);
selfIntersection.delete(1);
check(
	"Set native self algebra returns independent results",
	[...selfUnion].join(",") === "1,2,3,4" &&
		[...selfIntersection].join(",") === "2,3" &&
		[...selfSet].join(",") === "1,2,3" &&
		selfSet.difference(selfSet).size === 0 &&
		selfSet.symmetricDifference(selfSet).size === 0,
);
check(
	"Set native self predicates short circuit correctly",
	selfSet.isSubsetOf(selfSet) &&
		selfSet.isSupersetOf(selfSet) &&
		!selfSet.isDisjointFrom(selfSet) &&
		new Set().isDisjointFrom(new Set()),
);

const emptySet = new Set();
check(
	"Set native empty algebra identities",
	[...emptySet.union(selfSet)].join(",") === "1,2,3" &&
		[...selfSet.union(emptySet)].join(",") === "1,2,3" &&
		emptySet.intersection(selfSet).size === 0 &&
		selfSet.intersection(emptySet).size === 0 &&
		emptySet.difference(selfSet).size === 0 &&
		[...selfSet.difference(emptySet)].join(",") === "1,2,3" &&
		[...emptySet.symmetricDifference(selfSet)].join(",") === "1,2,3" &&
		[...selfSet.symmetricDifference(emptySet)].join(",") === "1,2,3" &&
		emptySet.isSubsetOf(selfSet) &&
		selfSet.isSupersetOf(emptySet) &&
		emptySet.isDisjointFrom(selfSet),
);

let emptyReceiverHasCalls = 0;
const emptyReceiverOther = {
	size: 5,
	has() {
		emptyReceiverHasCalls++;
		return true;
	},
	keys() {
		throw new Error("empty receiver must not acquire an iterator");
	},
};
check(
	"Set empty receiver skips unobservable set-like calls",
	emptySet.intersection(emptyReceiverOther).size === 0 &&
		emptySet.difference(emptyReceiverOther).size === 0 &&
		emptySet.isSubsetOf(emptyReceiverOther) &&
		emptySet.isDisjointFrom(emptyReceiverOther) &&
		emptyReceiverHasCalls === 0,
);

let intrinsicMapPrototypeGets = 0;
const intrinsicMapTarget = new Proxy(function () {}, {
	get(target, key, receiver) {
		if (key === "prototype") {
			intrinsicMapPrototypeGets++;
			return Map.prototype;
		}
		return Reflect.get(target, key, receiver);
	},
});
Reflect.construct(Map, [], intrinsicMapTarget);
check("Map intrinsic newTarget prototype once", intrinsicMapPrototypeGets === 1);

let intrinsicSetPrototypeGets = 0;
const intrinsicSetTarget = new Proxy(function () {}, {
	get(target, key, receiver) {
		if (key === "prototype") {
			intrinsicSetPrototypeGets++;
			return Set.prototype;
		}
		return Reflect.get(target, key, receiver);
	},
});
Reflect.construct(Set, [], intrinsicSetTarget);
check("Set intrinsic newTarget prototype once", intrinsicSetPrototypeGets === 1);

const proxyAdderValue = { marker: 404 };
const proxyAdderPrototype = Object.create(Set.prototype);
Object.defineProperty(proxyAdderPrototype, "add", {
	value: new Proxy(function () {}, {
		apply(target, receiver, args) {
			collect();
			return Set.prototype.add.call(receiver, args[0]);
		},
	}),
});
function ProxyAdderSet() {}
ProxyAdderSet.prototype = proxyAdderPrototype;
const proxyAdderSet = Reflect.construct(Set, [[proxyAdderValue]], ProxyAdderSet);
check(
	"Set constructor roots item before callable Proxy dispatch",
	Set.prototype.has.call(proxyAdderSet, proxyAdderValue),
);

check(
	"Object primitive prototypes and tags",
	Object.getPrototypeOf(Symbol("s")) === Symbol.prototype &&
		Object.getPrototypeOf(1n) === BigInt.prototype &&
		Object.prototype.toString.call(Symbol("s")) === "[object Symbol]" &&
		Object.prototype.toString.call(Object(Symbol("s"))) === "[object Symbol]" &&
		Object.prototype.toString.call(1n) === "[object BigInt]" &&
		Object.prototype.toString.call(Object(1n)) === "[object BigInt]",
);

function LazyConstructor() {}
const lazyDescriptors = Object.getOwnPropertyDescriptors(LazyConstructor);
check(
	"Object descriptors include lazy function prototype",
	Object.hasOwn(lazyDescriptors, "prototype") &&
		lazyDescriptors.prototype.writable === true &&
		lazyDescriptors.prototype.enumerable === false &&
		lazyDescriptors.prototype.configurable === false,
);

const descriptorSymbol = Symbol("descriptor");
const descriptorLog = [];
const descriptorTarget = { alpha: 1, [descriptorSymbol]: 2 };
const descriptorProxy = new Proxy(descriptorTarget, {
	ownKeys(target) {
		descriptorLog.push("keys");
		collect();
		return Reflect.ownKeys(target);
	},
	getOwnPropertyDescriptor(target, key) {
		descriptorLog.push(typeof key === "symbol" ? "symbol" : key);
		collect();
		return Reflect.getOwnPropertyDescriptor(target, key);
	},
});
const reflectedDescriptors = Object.getOwnPropertyDescriptors(descriptorProxy);
check(
	"Object descriptor proxy order and roots",
	descriptorLog.join(",") === "keys,alpha,symbol" &&
		reflectedDescriptors.alpha.value === 1 &&
		reflectedDescriptors[descriptorSymbol].value === 2,
);
check(
	"Object symbol keys share exotic ownKeys path",
	Object.getOwnPropertySymbols(descriptorProxy)[0] === descriptorSymbol,
);

const plainSymbolFirst = Symbol("plain-first");
const plainSymbolSecond = Symbol("plain-second");
let plainSymbolGetterCalls = 0;
const plainSymbolSource = { stringKey: 1, 4: 2 };
plainSymbolSource[plainSymbolFirst] = 3;
Object.defineProperty(plainSymbolSource, plainSymbolSecond, {
	enumerable: false,
	get() {
		plainSymbolGetterCalls++;
		return 4;
	},
});
const plainSymbols = Object.getOwnPropertySymbols(plainSymbolSource);
check(
	"Object plain symbol collection preserves order without reading values",
	plainSymbols.length === 2 &&
		plainSymbols[0] === plainSymbolFirst &&
		plainSymbols[1] === plainSymbolSecond &&
		plainSymbolGetterCalls === 0,
);

let plainKeyGetterCalls = 0;
const plainKeySymbol = Symbol("plain-key");
const plainKeySource = { beta: 1, 7: 2, alpha: 3, 2: 4 };
Object.defineProperty(plainKeySource, "observed", {
	enumerable: true,
	get() {
		plainKeyGetterCalls++;
		return 5;
	},
});
Object.defineProperty(plainKeySource, "hidden", {
	value: 6,
	enumerable: false,
});
plainKeySource[plainKeySymbol] = 7;
check(
	"Object plain key collection preserves order and descriptors",
	Object.keys(plainKeySource).join(",") === "2,7,beta,alpha,observed" &&
		Object.getOwnPropertyNames(plainKeySource).join(",") ===
			"2,7,beta,alpha,observed,hidden" &&
		plainKeyGetterCalls === 0,
);

const frozenKeys = ["first", , "third"];
frozenKeys.tail = true;
check(
	"Object.keys lists frozen array indices before named properties and skips holes",
	Object.keys(Object.freeze(frozenKeys)).join(",") === "0,2,tail",
);

const plainDataSymbol = Symbol("plain-data");
const plainDataSource = { beta: 2, 7: 7, alpha: 1, 2: 2 };
Object.defineProperty(plainDataSource, "hidden", {
	value: 9,
	enumerable: false,
});
plainDataSource[plainDataSymbol] = 11;
check(
	"Object plain data collection preserves order and filtering",
	Object.values(plainDataSource).join(",") === "2,7,2,1" &&
		Object.entries(plainDataSource)
			.map((entry) => entry.join(":"))
			.join(",") === "2:2,7:7,beta:2,alpha:1",
);

const emptyEntries = Object.entries({});
const independentEntries = Object.entries({});
emptyEntries.push(["a", 1], ["b", 2]);
emptyEntries.push(["c", 3]);
check(
	"Object.entries returns an independently growable empty Array",
	Array.isArray(emptyEntries) &&
		emptyEntries.length === 3 &&
		emptyEntries[0][1] === 1 &&
		emptyEntries[1][1] === 2 &&
		emptyEntries[2][1] === 3 &&
		independentEntries.length === 0,
);

const frozenPlain = Object.freeze({ alpha: 1, beta: 2 });
const sealedPlain = Object.seal({ alpha: 1 });
check(
	"Object plain integrity predicates inspect descriptors directly",
	Object.isFrozen(frozenPlain) &&
		Object.isSealed(frozenPlain) &&
		Object.isSealed(sealedPlain) &&
		!Object.isFrozen(sealedPlain),
);

const integritySymbol = Symbol("integrity");
let integrityAccessorValue = 3;
const detailedFrozen = { data: 1, [integritySymbol]: 2 };
Object.defineProperty(detailedFrozen, "accessor", {
	get() {
		return integrityAccessorValue;
	},
	set(value) {
		integrityAccessorValue = value;
	},
	enumerable: true,
	configurable: true,
});
Object.freeze(detailedFrozen);
const frozenDataDescriptor = Object.getOwnPropertyDescriptor(detailedFrozen, "data");
const frozenAccessorDescriptor = Object.getOwnPropertyDescriptor(
	detailedFrozen,
	"accessor",
);
const frozenSymbolDescriptor = Object.getOwnPropertyDescriptor(
	detailedFrozen,
	integritySymbol,
);
detailedFrozen.accessor = 9;
const detailedSealed = Object.seal({ writable: 4 });
detailedSealed.writable = 5;
const sealedDescriptor = Object.getOwnPropertyDescriptor(detailedSealed, "writable");
check(
	"Object plain integrity updates data accessor and symbol descriptors",
	!frozenDataDescriptor.writable &&
		!frozenDataDescriptor.configurable &&
		frozenAccessorDescriptor.get instanceof Function &&
		frozenAccessorDescriptor.set instanceof Function &&
		!frozenAccessorDescriptor.configurable &&
		!frozenSymbolDescriptor.writable &&
		!frozenSymbolDescriptor.configurable &&
		integrityAccessorValue === 9 &&
		sealedDescriptor.writable &&
		!sealedDescriptor.configurable &&
		detailedSealed.writable === 5,
);

const dictionary = {};
for (let i = 0; i < 96; i++) dictionary["field" + i] = i;
delete dictionary.field3;
Object.defineProperty(dictionary, integritySymbol, {
	get() {
		throw new Error("integrity read a getter");
	},
	configurable: true,
});
Object.preventExtensions(dictionary);
check(
	"non-extensible dictionary still has configurable properties",
	!Object.isSealed(dictionary),
);
Object.seal(dictionary);
check(
	"sealed dictionary retains writable fields",
	Object.isSealed(dictionary) && !Object.isFrozen(dictionary),
);
Object.freeze(dictionary);
check(
	"frozen dictionary ignores its deleted row and accessor value",
	Object.isFrozen(dictionary),
);

let predicateDescriptorCalls = 0;
const predicateProxy = new Proxy(
	{ visible: 1 },
	{
		getOwnPropertyDescriptor(target, key) {
			predicateDescriptorCalls++;
			return Reflect.getOwnPropertyDescriptor(target, key);
		},
	},
);
check(
	"Object own predicates inspect internal descriptors",
	Object.hasOwn(predicateProxy, "visible") &&
		Object.prototype.hasOwnProperty.call(predicateProxy, "visible") &&
		Object.prototype.propertyIsEnumerable.call(predicateProxy, "visible") &&
		predicateDescriptorCalls === 3,
);

const localeReceiver = { marker: 505 };
const localeGetLog = [];
const localeProxy = new Proxy(localeReceiver, {
	get(target, key, receiver) {
		localeGetLog.push(key);
		if (key === "toString") {
			collect();
			return function () {
				return this === localeProxy ? "proxy-locale" : "wrong receiver";
			};
		}
		return Reflect.get(target, key, receiver);
	},
});
check(
	"Object.prototype.toLocaleString uses observable Get",
	Object.prototype.toLocaleString.call(localeProxy) === "proxy-locale" &&
		localeGetLog.join(",") === "toString",
);

const protoPayload = { payload: true };
const fromEntriesProto = Object.fromEntries([["__proto__", protoPayload]]);
check(
	"Object.fromEntries creates own __proto__ data",
	Object.getPrototypeOf(fromEntriesProto) === Object.prototype &&
		Object.hasOwn(fromEntriesProto, "__proto__") &&
		fromEntriesProto.__proto__ === protoPayload,
);
const fromEntriesGetLog = [];
const observableEntry = {};
Object.defineProperty(observableEntry, "0", {
	get() {
		fromEntriesGetLog.push(0);
		return "observed";
	},
});
Object.defineProperty(observableEntry, "1", {
	get() {
		fromEntriesGetLog.push(1);
		return 17;
	},
});
const fromObservableEntry = Object.fromEntries([observableEntry]);
check(
	"Object.fromEntries preserves observable entry Gets",
	fromObservableEntry.observed === 17 && fromEntriesGetLog.join(",") === "0,1",
);
const liveFromEntriesSource = [
	[
		{
			toString() {
				liveFromEntriesSource[1] = ["mutated", 33];
				liveFromEntriesSource.push(["added", 44]);
				return "first";
			},
		},
		11,
	],
	["stale", 22],
];
const liveFromEntries = Object.fromEntries(liveFromEntriesSource);
check(
	"Object.fromEntries observes dense source mutation between steps",
	liveFromEntries.first === 11 &&
		liveFromEntries.mutated === 33 &&
		liveFromEntries.added === 44 &&
		!Object.hasOwn(liveFromEntries, "stale") &&
		Object.keys(liveFromEntries).join(",") === "first,mutated,added",
);

const rootedEntriesSource = {};
Object.defineProperty(rootedEntriesSource, "0", {
	enumerable: true,
	get() {
		const value = { marker: 404 };
		collect();
		return value;
	},
});
rootedEntriesSource.after = 2;
const rootedEntries = Object.entries(rootedEntriesSource);
check(
	"Object.entries roots key value and entry",
	rootedEntries[0][0] === "0" &&
		rootedEntries[0][1].marker === 404 &&
		rootedEntries[1].join(":") === "after:2",
);
let lateValueReads = 0;
const lateAccessorValues = { first: 1, second: 2 };
Object.defineProperty(lateAccessorValues, "third", {
	enumerable: true,
	get() {
		lateValueReads++;
		return 3;
	},
});
check(
	"Object.values restarts cleanly for a late accessor",
	Object.values(lateAccessorValues).join(",") === "1,2,3" && lateValueReads === 1,
);

const freshAssignSource = {};
Object.defineProperty(freshAssignSource, "fresh", {
	enumerable: true,
	get() {
		return { marker: 505 };
	},
});
const assignHandler = {};
Object.defineProperty(assignHandler, "set", {
	get() {
		collect();
		return Reflect.set;
	},
});
const freshAssignTarget = new Proxy({}, assignHandler);
Object.assign(freshAssignTarget, freshAssignSource);
check(
	"Object.assign roots getter value across target trap lookup",
	freshAssignTarget.fresh.marker === 505,
);

const groupSymbol = Symbol("group");
const objectGroups = Object.groupBy([1, 2, 3, 4], (value) => {
	collect();
	return value % 2 === 0 ? groupSymbol : "__proto__";
});
check(
	"Object.groupBy null prototype and property keys",
	Object.getPrototypeOf(objectGroups) === null &&
		objectGroups.__proto__.join(",") === "1,3" &&
		objectGroups[groupSymbol].join(",") === "2,4",
);

let extraArgumentEffects = 0;
function exactObjectIs(left, right) {
	return Object.is(left, right);
}
check(
	"Object.is SameValue direct semantics",
	exactObjectIs(NaN, NaN) &&
		!exactObjectIs(0, -0) &&
		exactObjectIs(undefined, undefined) &&
		Object.is(1, 1, extraArgumentEffects++),
);
check("Object.is extra arguments evaluated", extraArgumentEffects === 1);

const originalObjectIs = Object.is;
let mutablePrimordials = false;
try {
	Object.is = function () {
		return "overridden";
	};
	mutablePrimordials = Object.is !== originalObjectIs;
} catch {}
check(
	"Object.is mutable fallback",
	mutablePrimordials ? Object.is(1, 2) === "overridden" : exactObjectIs(1, 1),
);
if (mutablePrimordials) Object.is = originalObjectIs;

if (mutablePrimordials) {
	const symbolToStringTag = Object.getOwnPropertyDescriptor(
		Symbol.prototype,
		Symbol.toStringTag,
	);
	const bigintToStringTag = Object.getOwnPropertyDescriptor(
		BigInt.prototype,
		Symbol.toStringTag,
	);
	Object.defineProperty(Symbol.prototype, Symbol.toStringTag, {
		value: 17,
		configurable: true,
	});
	Object.defineProperty(BigInt.prototype, Symbol.toStringTag, {
		value: {},
		configurable: true,
	});
	check(
		"Object ignores non-string Symbol and BigInt tags",
		Object.prototype.toString.call(Symbol("s")) === "[object Object]" &&
			Object.prototype.toString.call(Object(Symbol("s"))) === "[object Object]" &&
			Object.prototype.toString.call(1n) === "[object Object]" &&
			Object.prototype.toString.call(Object(1n)) === "[object Object]",
	);
	Object.defineProperty(Symbol.prototype, Symbol.toStringTag, symbolToStringTag);
	Object.defineProperty(BigInt.prototype, Symbol.toStringTag, bigintToStringTag);
}

const constructedFromFreshEntry = new Map({
	[Symbol.iterator]() {
		let emitted = false;
		return {
			next() {
				if (emitted) return { done: true };
				emitted = true;
				return {
					done: false,
					value: {
						get 0() {
							return { marker: 505 };
						},
						get 1() {
							collect();
							return "entry-value";
						},
					},
				};
			},
		};
	},
});
const freshEntryKey = constructedFromFreshEntry.keys().next().value;
check(
	"Map constructor roots first entry component",
	freshEntryKey.marker === 505 &&
		constructedFromFreshEntry.get(freshEntryKey) === "entry-value",
);

const copiedMapKey = { marker: 506 };
const copiedMapSource = new Map([
	["first", { marker: 507 }],
	[copiedMapKey, "object-key"],
	[NaN, "nan-key"],
	[-0, "zero-key"],
]);
copiedMapSource.delete("first");
copiedMapSource.set("first", { marker: 508 });
const copiedMap = new Map(copiedMapSource);
copiedMap.set("copy-only", 509);
copiedMap.delete(NaN);
check(
	"Map constructor copies exact Map entries independently in order",
	copiedMap.size === 4 &&
		copiedMap.get(copiedMapKey) === "object-key" &&
		copiedMap.get(0) === "zero-key" &&
		copiedMap.get("first").marker === 508 &&
		copiedMapSource.size === 4 &&
		copiedMapSource.get(NaN) === "nan-key" &&
		!copiedMapSource.has("copy-only") &&
		[...copiedMap.keys()].join(",") === "[object Object],0,first,copy-only",
);

const advancedMapEntriesSource = new Map([
	["skipped", 1],
	["kept", 2],
]);
const advancedMapEntries = advancedMapEntriesSource.entries();
advancedMapEntries.next();
const copiedMapRemainder = new Map(advancedMapEntries);
check(
	"Map constructor consumes and exhausts an advanced exact entries cursor",
	copiedMapRemainder.size === 1 &&
		copiedMapRemainder.get("kept") === 2 &&
		advancedMapEntries.next().done === true,
);

const copiedNegativeZeroValue = new Map(new Map([[-0, -0]])).get(0);
check(
	"Map constructor preserves mapped negative zero while canonicalizing its key",
	1 / copiedNegativeZeroValue === -Infinity,
);

const exhaustedMapEntriesSource = new Map([["done", 1]]);
const exhaustedMapEntries = exhaustedMapEntriesSource.entries();
exhaustedMapEntries.next();
exhaustedMapEntries.next();
const copiedExhaustedMapEntries = new Map(exhaustedMapEntries);
exhaustedMapEntriesSource.set("late", 2);
check(
	"Map constructor preserves sticky exhaustion for exact entries cursors",
	copiedExhaustedMapEntries.size === 0 && exhaustedMapEntries.next().done === true,
);

const denseMapObjectKey = { marker: 510 };
const denseMapEntrySource = [
	["first", 1],
	[denseMapObjectKey, 2],
	["first", 3],
	[-0, 4],
];
const denseEntryMap = new Map(denseMapEntrySource);
denseEntryMap.set("map-only", 5);
denseMapEntrySource.push(["array-only", 6]);
check(
	"Map constructor consumes dense entry arrays in order",
	denseEntryMap.size === 4 &&
		denseEntryMap.get("first") === 3 &&
		denseEntryMap.get(denseMapObjectKey) === 2 &&
		denseEntryMap.get(0) === 4 &&
		!denseEntryMap.has("array-only") &&
		[...denseEntryMap.keys()].join(",") === "first,[object Object],0,map-only",
);

const sparseMapEntrySource = [["first", 1], , ["last", 3]];
const sparseMapEntryPrototype = Object.create(Array.prototype);
sparseMapEntryPrototype[1] = ["inherited-map-hole", 2];
Object.setPrototypeOf(sparseMapEntrySource, sparseMapEntryPrototype);
const sparseEntryMap = new Map(sparseMapEntrySource);
check(
	"Map constructor falls back for inherited entry-array holes",
	[...sparseEntryMap].map((entry) => entry.join(":")).join(",") ===
		"first:1,inherited-map-hole:2,last:3",
);

const customMapArrayIterator = [["ignored", 1]];
customMapArrayIterator[Symbol.iterator] = function* () {
	yield ["custom", 7];
	yield ["custom", 8];
};
const customIteratorMap = new Map(customMapArrayIterator);
check(
	"Map constructor preserves overridden entry-array iteration",
	customIteratorMap.size === 1 && customIteratorMap.get("custom") === 8,
);

const growingMapEntries = [];
const growingMapFirstEntry = {
	get 0() {
		growingMapEntries.push(["appended", 10]);
		return "first";
	},
	get 1() {
		return 9;
	},
};
growingMapEntries.push(growingMapFirstEntry);
const growingEntryMap = new Map(growingMapEntries);
check(
	"Map constructor observes entry-array growth during pair Gets",
	growingEntryMap.size === 2 &&
		growingEntryMap.get("first") === 9 &&
		growingEntryMap.get("appended") === 10,
);

const weakConstructorKey = {};
const constructedWeakMap = new WeakMap([[weakConstructorKey, 23]]);
check(
	"WeakMap constructor populates dense entry arrays",
	constructedWeakMap.get(weakConstructorKey) === 23,
);
let weakIteratorClosed = 0;
const invalidWeakEntries = {
	[Symbol.iterator]() {
		let emitted = false;
		return {
			next() {
				if (emitted) return { done: true };
				emitted = true;
				return { done: false, value: [1, "invalid"] };
			},
			return() {
				weakIteratorClosed++;
				return { done: true };
			},
		};
	},
};
let invalidWeakKeyThrew = false;
try {
	new WeakMap(invalidWeakEntries);
} catch (error) {
	invalidWeakKeyThrew = error instanceof TypeError;
}
check(
	"WeakMap constructor closes after invalid direct keys",
	invalidWeakKeyThrew && weakIteratorClosed === 1,
);
const customWeakKey = {};
let customWeakAdderCalls = 0;
function CustomWeakTarget() {}
CustomWeakTarget.prototype = Object.create(WeakMap.prototype);
Object.defineProperty(CustomWeakTarget.prototype, "set", {
	value(key, value) {
		customWeakAdderCalls += key === customWeakKey && value === 31 ? 1 : 100;
	},
});
const customWeakMap = Reflect.construct(
	WeakMap,
	[[[customWeakKey, 31]]],
	CustomWeakTarget,
);
check(
	"WeakMap constructor calls a captured custom adder",
	customWeakAdderCalls === 1 && !WeakMap.prototype.has.call(customWeakMap, customWeakKey),
);

const capturedMapAdderPrototype = Object.create(Map.prototype);
function CapturedMapAdderTarget() {}
CapturedMapAdderTarget.prototype = capturedMapAdderPrototype;
let replacementMapAdderCalls = 0;
const capturedMapAdderEntry = {};
Object.defineProperty(capturedMapAdderEntry, "0", {
	get() {
		Object.defineProperty(capturedMapAdderPrototype, "set", {
			value() {
				replacementMapAdderCalls++;
			},
		});
		return "captured-key";
	},
});
Object.defineProperty(capturedMapAdderEntry, "1", {
	get() {
		return "captured-value";
	},
});
const capturedMapAdder = Reflect.construct(
	Map,
	[[capturedMapAdderEntry]],
	CapturedMapAdderTarget,
);
check(
	"Map constructor retains the adder captured before entry Gets",
	replacementMapAdderCalls === 0 &&
		Map.prototype.get.call(capturedMapAdder, "captured-key") === "captured-value",
);

const mapGroupIndices = [];
const mapGroups = Map.groupBy([1, 2, 3, 4], (value, index) => {
	mapGroupIndices.push(index);
	collect();
	return value < 3 ? -0 : NaN;
});
check(
	"Map.groupBy canonical keys and rooted groups",
	mapGroupIndices.join(",") === "0,1,2,3" &&
		mapGroups.size === 2 &&
		mapGroups.get(0).join(",") === "1,2" &&
		mapGroups.get(NaN).join(",") === "3,4" &&
		1 / mapGroups.keys().next().value === Infinity,
);

const upsert = new Map([["present", 1]]);
let computedCalls = 0;
check(
	"Map getOrInsert present and absent",
	upsert.getOrInsert("present", 9) === 1 &&
		upsert.getOrInsert("missing", 2) === 2 &&
		upsert.get("missing") === 2,
);
const canonicalUpsert = new Map();
const canonicalUpsertValue = { marker: 707 };
check(
	"Map getOrInsert single upsert preserves canonical keys and existing values",
	canonicalUpsert.getOrInsert(-0, canonicalUpsertValue) === canonicalUpsertValue &&
		canonicalUpsert.getOrInsert(0, { marker: 808 }) === canonicalUpsertValue &&
		canonicalUpsert.size === 1 &&
		1 / canonicalUpsert.keys().next().value === Infinity,
);
const computedValue = upsert.getOrInsertComputed(-0, (key) => {
	computedCalls++;
	check("Map computed callback canonical key", 1 / key === Infinity);
	upsert.set(0, "callback-write");
	const value = { marker: 606 };
	collect();
	return value;
});
check(
	"Map computed upsert callback mutation",
	computedCalls === 1 &&
		computedValue.marker === 606 &&
		upsert.get(0) === computedValue &&
		upsert.getOrInsertComputed(0, () => {
			computedCalls++;
		}) === computedValue &&
		computedCalls === 1,
);

const nativeLeft = new Set([1, 2, 3]);
const nativeRight = new Set([3, 4]);
check(
	"Set native composition",
	[...nativeLeft.union(nativeRight)].join(",") === "1,2,3,4" &&
		[...nativeLeft.intersection(nativeRight)].join(",") === "3" &&
		[...nativeLeft.difference(nativeRight)].join(",") === "1,2" &&
		[...nativeLeft.symmetricDifference(nativeRight)].join(",") === "1,2,4",
);
check(
	"Set native predicates",
	new Set([1, 2]).isSubsetOf(nativeLeft) &&
		nativeLeft.isSupersetOf(new Set([1, 2])) &&
		nativeLeft.isDisjointFrom(new Set([8, 9])) &&
		!nativeLeft.isDisjointFrom(nativeRight),
);

const setRecordLog = [];
const orderedSetLike = {
	get size() {
		setRecordLog.push("size");
		return 1;
	},
	get has() {
		setRecordLog.push("has");
		return function (value) {
			return value === 2;
		};
	},
	get keys() {
		setRecordLog.push("keys");
		return function () {
			setRecordLog.push("keys-call");
			return [2].values();
		};
	},
};
check(
	"Set record access order",
	[...new Set([1]).union(orderedSetLike)].join(",") === "1,2" &&
		setRecordLog.join(",") === "size,has,keys,keys-call",
);

const inheritedSetRecordLog = [];
class ObservableSetArgument extends Set {}
Object.defineProperties(ObservableSetArgument.prototype, {
	size: {
		get() {
			inheritedSetRecordLog.push("size");
			return 1;
		},
	},
	has: {
		get() {
			inheritedSetRecordLog.push("has");
			return Set.prototype.has;
		},
	},
	keys: {
		get() {
			inheritedSetRecordLog.push("keys");
			return Set.prototype.values;
		},
	},
});
check(
	"Set subclass record access remains observable",
	[...new Set([1]).union(new ObservableSetArgument([2]))].join(",") === "1,2" &&
		inheritedSetRecordLog.join(",") === "size,has,keys",
);

function receiverMutationDuringNextLookup(method) {
	const receiver = new Set([1, 2, 3]);
	const other = {
		size: 0,
		has() {
			return false;
		},
		keys() {
			return {
				get next() {
					receiver.clear();
					receiver.add(4);
					collect();
					return function () {
						return { done: true };
					};
				},
			};
		},
	};
	return [...receiver[method](other)].join(",");
}
check(
	"Set composition copies after iterator next lookup",
	receiverMutationDuringNextLookup("union") === "4" &&
		receiverMutationDuringNextLookup("symmetricDifference") === "4",
);

const intersectionReceiver = new Set([1, 2]);
const intersectionCalls = [];
let intersectionMutated = false;
const intersectionResult = intersectionReceiver.intersection({
	size: 10,
	has(value) {
		intersectionCalls.push(value);
		if (value === 1 && !intersectionMutated) {
			intersectionMutated = true;
			intersectionReceiver.delete(1);
			intersectionReceiver.add(1);
		}
		collect();
		return true;
	},
	keys() {
		throw new Error("unreachable keys");
	},
});
check(
	"Set intersection dynamic receiver and dedupe",
	intersectionCalls.join(",") === "1,2,1" && [...intersectionResult].join(",") === "1,2",
);

const differenceReceiver = new Set([1, 2]);
const differenceCalls = [];
const differenceResult = differenceReceiver.difference({
	size: 10,
	has(value) {
		differenceCalls.push(value);
		if (value === 1) differenceReceiver.add(3);
		collect();
		return false;
	},
	keys() {
		throw new Error("unreachable keys");
	},
});
check(
	"Set difference uses private fixed worklist",
	differenceCalls.join(",") === "1,2" &&
		[...differenceResult].join(",") === "1,2" &&
		differenceReceiver.has(3),
);

const subsetReceiver = new Set([1]);
const subsetCalls = [];
check(
	"Set subset follows receiver growth",
	subsetReceiver.isSubsetOf({
		size: 10,
		has(value) {
			subsetCalls.push(value);
			if (value === 1) subsetReceiver.add(2);
			return true;
		},
		keys() {},
	}) && subsetCalls.join(",") === "1,2",
);

const disjointReceiver = new Set([1]);
const disjointCalls = [];
check(
	"Set disjoint follows receiver growth",
	disjointReceiver.isDisjointFrom({
		size: 10,
		has(value) {
			disjointCalls.push(value);
			if (value === 1) disjointReceiver.add(2);
			return false;
		},
		keys() {},
	}) && disjointCalls.join(",") === "1,2",
);

const duplicateOther = {
	size: 0,
	has() {
		return false;
	},
	keys() {
		return [1, 1, 3, 3].values();
	},
};
check(
	"Set symmetric difference canonical dedupe",
	[...new Set([1, 2]).symmetricDifference(duplicateOther)].join(",") === "2,3",
);

const negativeZeroOther = {
	size: 0,
	has() {
		return false;
	},
	keys() {
		return [-0].values();
	},
};
const zeroUnion = new Set().union(negativeZeroOther);
check(
	"Set composition canonicalizes negative zero",
	zeroUnion.size === 1 && 1 / zeroUnion.values().next().value === Infinity,
);

const closeMarker = { close: true };
let closeResult;
try {
	new Set([1]).isSupersetOf({
		size: 0,
		has() {
			return false;
		},
		keys() {
			return {
				next() {
					return { done: false, value: 9 };
				},
				return() {
					throw closeMarker;
				},
			};
		},
	});
} catch (error) {
	closeResult = error;
}
check("Set predicate normal iterator close propagates", closeResult === closeMarker);

class SetSubclass extends Set {}
const subclassResult = new SetSubclass([1]).union(new Set([2]));
check(
	"Set composition result ignores species",
	Object.getPrototypeOf(subclassResult) === Set.prototype &&
		[...subclassResult].join(",") === "1,2",
);

if (mutablePrimordials) {
	const mutableCursorResults = [];
	const mapIterator = Map.prototype[Symbol.iterator];
	const iteratorPrototype = Object.getPrototypeOf(cursorMap.entries());
	const next = iteratorPrototype.next;
	try {
		Map.prototype[Symbol.iterator] = function* () {
			yield "replacement";
		};
		mutableCursorResults.push(cursorValues(cursorMap));
	} finally {
		Map.prototype[Symbol.iterator] = mapIterator;
	}
	try {
		let steps = 0;
		const replacement = () => ({ value: "replacement next", done: steps++ > 0 });
		mutableCursorResults.push(
			cursorValues(cursorMap, () => {
				iteratorPrototype.next = replacement;
			}),
		);
		mutableCursorResults.push(cursorValues(cursorMap));
	} finally {
		iteratorPrototype.next = next;
	}
	const closeMap = new Map([
		[1, 10],
		[2, 20],
	]);
	const closed = [];
	try {
		iteratorPrototype.return = function () {
			closed.push(this.next().value);
			return { done: true };
		};
		mutableCursorResults.push(
			exitCollectionLoop(closeMap, "break"),
			exitCollectionLoop(closeMap, "return"),
		);
		try {
			exitCollectionLoop(closeMap, "throw");
		} catch (error) {
			mutableCursorResults.push(error);
		}
		mutableCursorResults.push(closed);
	} finally {
		delete iteratorPrototype.return;
	}
	console.log("MUTABLE CURSORS " + JSON.stringify(mutableCursorResults));
}

console.log("CURSORS " + JSON.stringify(cursorResults));
console.log("MODE " + (mutablePrimordials ? "mutable" : "locked"));
console.log("RESULT " + passed + "/" + total);
