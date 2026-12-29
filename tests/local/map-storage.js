"use strict";

const collect = globalThis.__mal_collect_garbage;
if (typeof collect !== "function") throw new Error("map-storage requires MAL_HOST_GC=1");
let checks = 0;
function check(condition, name) {
	if (!condition) throw new Error(name);
	checks++;
}

const domains = [
	[0, -1, 2147483647, -2147483648, 17],
	[0.5, NaN, Infinity, -Infinity, 2147483648],
	["alpha", "beta", "gamma", "delta", "epsilon"],
	[{}, {}, Symbol("a"), Symbol("b"), {}],
	[undefined, null, false, true, 1n, "generic", {}],
];
for (const keys of domains) {
	const map = new Map();
	for (let i = 0; i < keys.length; i++) map.set(keys[i], { index: i });
	collect();
	check(map.size === keys.length, "domain size");
	for (let i = 0; i < keys.length; i++)
		check(map.has(keys[i]) && map.get(keys[i]).index === i, "domain values survive");
	check(
		!map.has(Symbol("missing")) && !map.delete(Symbol("missing")),
		"mismatched queries",
	);
	const order = Array.from(map.keys());
	for (let i = 0; i < keys.length; i++)
		check(Object.is(order[i], keys[i]), "domain order");
}
const numeric = new Map([
	[-0, "zero"],
	[NaN, "nan"],
	[1, "number"],
	[1n, "bigint"],
]);
check(
	numeric.get(0) === "zero" && 1 / numeric.keys().next().value === Infinity,
	"canonical zero",
);
check(
	numeric.get(Number("invalid")) === "nan" &&
		numeric.get(1n) === "bigint" &&
		numeric.get(1) === "number",
	"NaN and BigInt equality",
);
const strings = new Map([["long-equal-key", 1]]);
strings.set("!long-equal-key".slice(1), 2);
check(
	strings.size === 1 && strings.get(["long", "equal", "key"].join("-")) === 2,
	"equal string update",
);

const transitions = new Map([
	[0, "zero"],
	[1, "one"],
]);
const first = transitions.entries();
const second = transitions.values();
check(
	first.next().value.join(":") === "0:zero" && second.next().value === "zero",
	"tiny cursors",
);
transitions.delete(1);
for (let i = 2; i < 80; i++) transitions.set(i, "value" + i);
transitions.set(2, "updated");
transitions.set(0.5, "fraction");
const identity = {};
transitions.set(identity, "identity");
check(
	first.next().value.join(":") === "2:updated" && second.next().value === "updated",
	"spill and update preserve cursors",
);
transitions.clear();
transitions.set("after-clear", { alive: true });
collect();
check(
	first.next().value[0] === "after-clear" && second.next().value.alive,
	"clear append survives widening",
);
check(first.next().done && second.next().done, "cursors exhaust");
transitions.set("later", 2);
check(first.next().done && second.next().done, "exhaustion remains final");

const visited = [];
const each = new Map([
	[0, 10],
	[1, 11],
	[2, 12],
]);
each.forEach((value, key, receiver) => {
	check(receiver === each && value === key + 10, "forEach arguments");
	visited.push(key);
	if (key === 0) {
		each.delete(1);
		each.set(3, 13);
		each.set(0.5, 10.5);
		collect();
	}
});
check(visited.join(",") === "0,2,3,0.5", "forEach mutation and widening");
const proxyMap = new Map([[{ identity: 123 }, { payload: 456 }]]);
let proxyValue = 0;
proxyMap.forEach(
	new Proxy(function () {}, {
		get apply() {
			proxyMap.clear();
			collect();
			return (target, receiver, args) => {
				check(args[2] === proxyMap, "Proxy callback receiver roots");
				proxyValue = args[0].payload + args[1].identity;
			};
		},
	}),
);
check(proxyValue === 579, "Proxy apply getter preserves current pair");

const insertion = new Map();
const computed = insertion.getOrInsertComputed("key", (key) => {
	insertion.set(key, "during-callback");
	collect();
	return "result";
});
check(
	computed === "result" && insertion.get("key") === "result",
	"computed insertion revalidates after callback",
);
check(
	insertion.getOrInsert("key", "unused") === "result" &&
		insertion.getOrInsert("next", 2) === 2,
	"getOrInsert updates",
);
const grouped = Map.groupBy([1, 2, 3, 4, 5], (value) => value & 1);
check(
	grouped.get(1).join(",") === "1,3,5" && grouped.get(0).join(",") === "2,4",
	"groupBy stored arrays",
);
const copied = new Map(grouped.entries());
check(
	copied.size === 2 && copied.get(1) === grouped.get(1),
	"constructor consumes Map entries",
);

const copyKeys = Array.from({ length: 19 }, (_, index) => ({ index }));
const copySource = new Map(copyKeys.map((key) => [key, { payload: key.index }]));
class CollectingMap extends Map {
	get set() {
		collect();
		copySource.set(copyKeys[0], { payload: -1 });
		return Map.prototype.set;
	}
}
const copyFromMap = new CollectingMap(copySource);
copySource.clear();
collect();
check(
	[...copyFromMap].every(
		([key, value], index) =>
			key === copyKeys[index] && value.payload === (index === 0 ? -1 : index),
	) && copyFromMap.size === copyKeys.length,
	"Map copy keeps its own ordered entries after a collecting adder lookup",
);

class SeededMap extends Map {
	get set() {
		Map.prototype.set.call(this, "seed", 7);
		return Map.prototype.set;
	}
}
const seededMap = new SeededMap(
	new Map([
		["source", 8],
		["seed", 9],
	]),
);
check(
	JSON.stringify([...seededMap]) === '[["seed",9],["source",8]]',
	"Map copy preserves entries inserted by the adder getter",
);

const gappedSource = new Map(Array.from({ length: 8 }, (_, key) => [key, key * 3]));
const pinnedKeys = gappedSource.keys();
pinnedKeys.next();
gappedSource.delete(1);
gappedSource.delete(3);
const copiedGaps = new Map(gappedSource);
check(
	[...copiedGaps.keys()].join(",") === "0,2,4,5,6,7" && pinnedKeys.next().value === 2,
	"Map copy skips pinned deletions without moving the source cursor",
);

const cloneSource = new Map();
const cloneKey = {};
Object.defineProperty(cloneKey, "marker", {
	enumerable: true,
	get() {
		cloneSource.clear();
		collect();
		return 7;
	},
});
cloneSource.set(cloneKey, { value: 8 }).set("cycle", cloneSource);
const clone = structuredClone(cloneSource);
const cloneEntries = [...clone];
check(
	clone.size === 2 &&
		cloneEntries[0][0].marker === 7 &&
		cloneEntries[0][1].value === 8 &&
		clone.get("cycle") === clone,
	"clone snapshots rooted pairs and cycles",
);

const cloneStrings = [
	"",
	"marker",
	"\u0100\ud800\udc00\udfff",
	["longer", "\u1234", "payload"].join("-"),
];
for (const prefix of [[], [undefined], [true, 2]]) {
	const values = prefix.concat(cloneStrings);
	const clonedValues = structuredClone(values);
	collect();
	check(
		clonedValues.length === values.length &&
			clonedValues.every((value, index) => Object.is(value, values[index])),
		"clone preserves string code units after mixed records",
	);
}

const weakKeys = Array.from({ length: 80 }, () => ({}));
const weak = new WeakMap();
for (let i = 0; i < weakKeys.length; i++) weak.set(weakKeys[i], { index: i });
collect();
for (let i = 0; i < weakKeys.length; i++)
	check(weak.get(weakKeys[i]).index === i, "weak values survive marked keys");
check(
	!weak.has(1) && !weak.delete("invalid") && weak.get(null) === undefined,
	"weak mismatched queries",
);
const weakSymbol = Symbol("weak-key");
weak.set(weakSymbol, { value: 99 });
collect();
check(
	weak.get(weakSymbol).value === 99 && weak.delete(weakSymbol) && !weak.has(weakSymbol),
	"weak symbol lifecycle",
);
let rejected = false;
try {
	weak.set(Symbol.for("registered"), 1);
} catch (error) {
	rejected = error instanceof TypeError;
}
check(rejected, "registered weak symbol rejected");
for (let trial = 0; trial < 64; trial++) {
	const abandoned = new Map(
		Array.from({ length: 20 }, (_, index) => ["key" + index, { index }]),
	);
	const cursor = abandoned.entries();
	cursor.next();
	for (let index = 1; index < 18; index++) abandoned.delete("key" + index);
	if (trial % 2 === 0) abandoned.clear();
	collect();
}
const regrown = new Map();
const unstartedKeys = regrown.keys();
const unstartedEntries = regrown.entries();
regrown.set("dropped", 1);
regrown.delete("dropped");
collect();
check(regrown.size === 0 && !regrown.has("dropped"), "emptied Map has no entries");
regrown.set("kept", 1).set("next", 2);
regrown.delete("kept");
regrown.set("last", { value: 3 });
collect();
check(
	Array.from(unstartedKeys).join(",") === "next,last" &&
		unstartedEntries.next().value.join(",") === "next,2",
	"unstarted cursors follow storage created after them",
);
check(unstartedKeys.next().done, "cursor over regrown Map stays exhausted");
let emptyVisits = 0;
new Map().forEach(() => emptyVisits++);
check(emptyVisits === 0 && new Map().values().next().done, "empty Map consumers");
const startedMap = new Map([
	["a", 1],
	["b", 2],
]);
const startedValues = startedMap.values();
check(startedValues.next().value === 1, "started cursor reads its first entry");
startedMap.clear();
collect();
startedMap.set("c", { value: 3 });
check(
	startedValues.next().value.value === 3 && startedValues.next().done,
	"started cursor keeps its position across clear",
);
for (let trial = 0; trial < 64; trial++) {
	const scratch = new Map([[{ trial }, trial]]);
	for (const key of scratch.keys()) scratch.delete(key);
	if (trial % 4 === 1) scratch.extra = { trial };
	if (trial % 4 === 2) scratch.set("again", { trial }).clear();
	collect();
	check(
		scratch.size === 0 && (trial % 4 !== 1 || scratch.extra.trial === trial),
		"emptied scratch Map",
	);
}
// Hashed keys of the Map's own domain insert where their single probe ends: across
// deletions, updates and growth the Map keeps insertion order and each inserted value is
// readable at once, and re-setting during iteration moves the entry to the tail.
function probedMapOrder(label, key) {
	const probed = new Map();
	const expected = [];
	for (let i = 0; i < 300; i++) {
		const k = key(i);
		probed.set(k, i);
		check(probed.get(k) === i, label + " probed get after insert " + i);
		expected.push([k, i]);
		if (i % 4 === 3) {
			const [victim] = expected.splice((i * 13) % expected.length, 1)[0];
			check(probed.delete(victim) && !probed.has(victim), label + " probed delete " + i);
		}
		if (i % 5 === 4) {
			const entry = expected[(i * 7) % expected.length];
			entry[1] = -i;
			probed.set(entry[0], -i);
		}
	}
	const seen = [];
	for (const [k, value] of probed) {
		if (seen.length === 0) {
			probed.delete(k);
			probed.set(k, value);
			expected.push(expected.shift());
		}
		seen.push(k);
	}
	check(
		seen.length === expected.length + 1 &&
			seen[0] === seen[seen.length - 1] &&
			seen.slice(1).every((k, index) => k === expected[index][0]) &&
			Array.from(probed).every(
				([k, value], index) => k === expected[index][0] && value === expected[index][1],
			) &&
			probed.size === expected.length &&
			expected.every(([k, value]) => probed.get(k) === value),
		label + " probed insertion order",
	);
	return probed;
}
const probedObjects = [];
const probedIntegers = probedMapOrder("int32", (i) => i * 7 - 300);
probedMapOrder("identity", (i) => (probedObjects[i] ??= { i }));
probedMapOrder("string", (i) => "probe-" + i);
probedIntegers.delete(0);
probedIntegers.set(-0, "zero");
check(
	probedIntegers.get(0) === "zero" &&
		Object.is(Array.from(probedIntegers.keys()).at(-1), 0),
	"probed insert canonicalizes -0",
);
console.log("map-storage PASS " + checks + "/" + checks);
