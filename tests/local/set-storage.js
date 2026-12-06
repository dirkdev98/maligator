let checks = 0;
function check(condition, message) {
	if (!condition) throw new Error(message);
	checks++;
}
const gc = globalThis.__mal_collect_garbage;
function collect() {
	if (typeof gc === "function") gc();
}

const integers = new Set();
for (let i = 0; i < 96; i++) integers.add(i);
check(integers.has(31.0) && !integers.has("31") && !integers.has(31n), "numeric queries");
integers.add(31.0);
integers.add(-0);
check(
	integers.size === 96 && Object.is(integers.values().next().value, 0),
	"canonical integers",
);
const cursor = integers.values();
check(cursor.next().value === 0, "cursor starts before widening");
integers.delete(1);
integers.add(0.25);
integers.add(NaN);
integers.add(Number.NaN);
integers.add(Infinity);
integers.add(-Infinity);
integers.add(2 ** 40);
check(integers.size === 100 && integers.has(NaN) && integers.has(31), "number widening");
const object = { marker: 42 };
const symbol = Symbol("member");
integers.add(object).add(symbol).add(31n).add(true).add(null).add(undefined);
collect();
check(
	cursor.next().value === 2 && integers.has(object) && integers.has(31n),
	"generic widening under pin",
);
const rest = Array.from(cursor);
check(
	rest[rest.length - 1] === undefined && rest.includes(symbol),
	"cursor survives widening",
);
check(cursor.next().done, "cursor permanently exhausted");
integers.add("after-exhaustion");
check(cursor.next().done, "exhausted cursor ignores additions");

const small = new Set([0, 1, 2, 3]);
const first = small.values();
const second = small.entries();
check(first.next().value === 0 && second.next().value[0] === 0, "nested small cursors");
small.delete(1);
small.delete(2);
small.add(4);
small.add(5);
check(
	Array.from(first).join(",") === "3,4,5",
	"tombstones force spill without renumbering",
);
small.clear();
small.add("new");
check(
	second.next().value.join(",") === "new,new" && second.next().done,
	"clear append with older cursor",
);
const empty = new Set();
const emptyCursor = empty.values();
empty.add("later");
check(emptyCursor.next().value === "later", "empty iterator observes first insertion");

const visits = [];
const each = new Set([1, 2, 3, 4]);
each.forEach((value, key, receiver) => {
	check(value === key && receiver === each, "forEach arguments");
	visits.push(value);
	if (value === 1) {
		each.delete(2);
		each.add(5.5);
		each.add("tail");
		collect();
	}
});
check(visits.join(",") === "1,3,4,5.5,tail", "forEach mutations and widening");
const proxySet = new Set([{ marker: 123 }]);
let observed = 0;
proxySet.forEach(
	new Proxy(function () {}, {
		get apply() {
			proxySet.clear();
			collect();
			return function (target, receiver, args) {
				check(args[0] === args[1] && args[2] === proxySet, "Proxy callback roots");
				observed = args[0].marker;
			};
		},
	}),
);
check(observed === 123, "Proxy apply getter cannot collect current member");

const strings = new Set();
for (let i = 0; i < 48; i++) strings.add("member-" + i + "x".repeat(80));
for (let i = 0; i < 48; i++)
	check(
		strings.has(["member-", i, "x".repeat(80)].join("")),
		"equal string representations",
	);
strings.add("member-0" + "x".repeat(80));
check(strings.size === 48, "string content duplicate");
const smallStrings = new Set(["birch", "maple", "caf\u00e9"]);
check(
	smallStrings.has(["ma", "ple"].join("")) &&
		smallStrings.has("caf" + String.fromCharCode(233)) &&
		!smallStrings.has("pine") &&
		!smallStrings.has("beech") &&
		!smallStrings.has(7),
	"small string probes preserve content equality and key types",
);
const stringCursor = smallStrings.values();
check(stringCursor.next().value === "birch", "small string cursor starts");
smallStrings.delete("maple");
check(
	!smallStrings.has(["ma", "ple"].join("")) && smallStrings.has("caf\u00e9"),
	"small string probes skip pinned tombstones",
);
smallStrings.add(7);
check(
	smallStrings.has(7) && smallStrings.has("birch") && !smallStrings.has("maple"),
	"small string probes survive generic widening",
);
const identities = new Set([object, symbol]);
identities.add(object).add(symbol);
check(
	identities.size === 2 && !identities.has({ marker: 42 }),
	"identity specialization",
);
check(new Set([1n, BigInt("1"), 1]).size === 2, "BigInt equality distinct from Number");

const left = new Set([1, 2, 3]);
const right = new Set([3, 4]);
check([...left.union(right)].join(",") === "1,2,3,4", "union");
check([...left.intersection(right)].join(",") === "3", "intersection");
check([...left.difference(right)].join(",") === "1,2", "difference");
check([...left.symmetricDifference(right)].join(",") === "1,2,4", "symmetric difference");
check(
	left.isSupersetOf(new Set([1])) &&
		!left.isSubsetOf(right) &&
		left.isDisjointFrom(new Set([9])),
	"set relations",
);
const other = {
	size: 2,
	has(value) {
		left.add("during-has");
		collect();
		return value === 1;
	},
	*keys() {
		yield 1;
		yield object;
	},
};
check([...left.union(other)].includes(object), "set-like union uses dynamic keys");
check(
	left.isSupersetOf(other) === false && left.has("during-has") === false,
	"superset uses keys",
);
const callbackSource = new Set([1, 2]);
const callbackOther = {
	size: 10,
	has(value) {
		callbackSource.add("widened");
		collect();
		return value === 1;
	},
	keys() {
		return [1].values();
	},
};
check(
	[...callbackSource.intersection(callbackOther)].join(",") === "1" &&
		callbackSource.has("widened"),
	"algebra has callback widens pinned receiver",
);

const cloneSource = new Set();
const firstCloneMember = {};
Object.defineProperty(firstCloneMember, "marker", {
	enumerable: true,
	get() {
		cloneSource.clear();
		cloneSource.add("replacement");
		collect();
		return 7;
	},
});
cloneSource.add(firstCloneMember).add({ marker: 8 }).add(cloneSource);
const clone = globalThis.structuredClone(cloneSource);
const clonedMembers = [...clone];
check(
	clone.size === 3 &&
		clonedMembers[0].marker === 7 &&
		clonedMembers[1].marker === 8 &&
		clonedMembers[2] === clone,
	"Set clone snapshot and cycle",
);
const cloneMap = new Map();
const mapFirst = {};
Object.defineProperty(mapFirst, "value", {
	enumerable: true,
	get() {
		cloneMap.clear();
		collect();
		return 9;
	},
});
cloneMap.set("first", mapFirst).set("second", { value: 10 });
const mapCopy = globalThis.structuredClone(cloneMap);
check(
	mapCopy.size === 2 && mapCopy.get("second").value === 10,
	"Map clone snapshot at shared seam",
);

const weak = new WeakSet();
weak.add(object).add(symbol);
collect();
check(
	weak.has(object) && weak.has(symbol) && !weak.has(1) && !weak.delete("missing"),
	"weak membership and mismatch queries",
);
check(weak.delete(symbol) && !weak.has(symbol), "weak deletion");
let threw = false;
try {
	weak.add(Symbol.for("registered"));
} catch (error) {
	threw = error instanceof TypeError;
}
check(threw, "WeakSet rejects registered symbols");
for (let i = 0; i < 64; i++) {
	const source = new Set([
		"first" + i,
		{ value: i },
		"third" + i,
		"fourth" + i,
		"fifth" + i,
	]);
	const abandoned = source.values();
	abandoned.next();
	if (i % 2 === 0) source.clear();
	collect();
}
const regrown = new Set();
const unstarted = regrown.values();
const entriesUnstarted = regrown.entries();
regrown.add("dropped");
regrown.delete("dropped");
collect();
check(regrown.size === 0, "emptied Set has no members");
regrown.add("kept").add("next");
regrown.delete("kept");
regrown.add("last");
collect();
check(
	Array.from(unstarted).join(",") === "next,last" &&
		entriesUnstarted.next().value.join(",") === "next,next",
	"unstarted cursors follow storage created after them",
);
check(unstarted.next().done, "cursor over regrown Set stays exhausted");
const exhaustedEmpty = new Set().values();
check(exhaustedEmpty.next().done, "empty cursor finishes");
const visitedEmpty = [];
new Set().forEach((member) => visitedEmpty.push(member));
check(visitedEmpty.length === 0, "forEach over an empty Set calls nothing");
const started = new Set(["a", "b"]);
const startedCursor = started.values();
check(startedCursor.next().value === "a", "started cursor reads its first member");
started.delete("a");
started.delete("b");
collect();
started.add("c");
check(
	startedCursor.next().value === "c" && startedCursor.next().done,
	"started cursor keeps its position across emptying",
);
started.clear();
started.add("d");
check(Array.from(started).join(",") === "d" && started.has("d"), "cleared Set refills");
for (let i = 0; i < 64; i++) {
	const guard = new Set();
	guard.add({ depth: i });
	for (const member of guard) guard.delete(member);
	if (i % 4 === 1) guard.extra = { depth: i };
	if (i % 4 === 2)
		for (const member of guard) throw new Error("emptied guard yielded " + member);
	collect();
	check(
		guard.size === 0 && (i % 4 !== 1 || guard.extra.depth === i),
		"emptied guard Set",
	);
}
// Hashed members of the Set's own domain insert where their single probe ends: across
// deletions and growth the Set keeps insertion order, and re-adding during iteration
// moves the member to the tail, where the cursor still visits it.
function probedSetOrder(label, member) {
	const probed = new Set();
	const expected = [];
	for (let i = 0; i < 300; i++) {
		const value = member(i);
		probed.add(value);
		probed.add(value);
		expected.push(value);
		if (i % 4 === 3) {
			const victim = expected.splice((i * 13) % expected.length, 1)[0];
			check(probed.delete(victim) && !probed.has(victim), label + " probed delete " + i);
		}
	}
	const seen = [];
	for (const value of probed) {
		if (seen.length === 0) {
			probed.delete(value);
			probed.add(value);
			expected.push(expected.shift());
		}
		seen.push(value);
	}
	check(
		seen.length === expected.length + 1 &&
			seen[0] === seen[seen.length - 1] &&
			seen.slice(1).every((value, index) => value === expected[index]) &&
			Array.from(probed).every((value, index) => value === expected[index]) &&
			probed.size === expected.length &&
			expected.every((value) => probed.has(value)),
		label + " probed insertion order",
	);
	return probed;
}
const probedObjects = [];
const probedIntegers = probedSetOrder("int32", (i) => i * 7 - 300);
probedSetOrder("identity", (i) => (probedObjects[i] ??= { i }));
probedSetOrder("string", (i) => "probe-" + i);
probedIntegers.delete(0);
probedIntegers.add(-0);
check(
	probedIntegers.has(0) && Object.is(Array.from(probedIntegers).at(-1), 0),
	"probed insert canonicalizes -0",
);
console.log("set-storage PASS " + checks + "/" + checks);
