"use strict";
// WeakMap and WeakSet method calls at sites whose receiver brand the compiler cannot
// prove, compared line by line against Node. WEAK_CAPTURE_PATCH=1 also replaces and
// deletes the prototype methods after warm-up, which only mutable primordials allow.
// Under MAL_HOST_GC (or `node --expose-gc`) the churn phase collects between batches,
// so keys die while their tables still hold them.
const hostGc = globalThis.gc ?? globalThis.__mal_collect_garbage;
if (process.env.MAL_HOST_GC === "1" && typeof hostGc !== "function") {
	throw new Error("Forced collection requires a host GC hook");
}
const collect = hostGc ?? (() => {});

function describe(value) {
	if (typeof value === "symbol") return value.toString();
	if (typeof value === "object" && value !== null)
		return value.constructor?.name ?? "object";
	return String(value);
}
function show(label, run) {
	let text;
	try {
		text = describe(run());
	} catch (error) {
		text = `throws ${error.constructor.name}`;
	}
	console.log(`${label}: ${text}`);
}

function has(store, key) {
	return store.has(key);
}
function get(store, key) {
	return store.get(key);
}
function set(store, key, value) {
	return store.set(key, value);
}
function add(store, key) {
	return store.add(key);
}
function remove(store, key) {
	return store.delete(key);
}

// Warm the sites on ordinary weak collections before any other receiver reaches them.
const warmTags = new WeakSet();
const warmValues = new WeakMap();
const warmKeys = Array.from({ length: 8 }, (_, id) => ({ id }));
function warm(rounds) {
	let total = 0;
	for (let i = 0; i < rounds; i++) {
		const key = warmKeys[i & 7];
		add(warmTags, key);
		set(warmValues, key, i);
		if (has(warmTags, key)) total += get(warmValues, key);
		if ((i & 15) === 0) {
			remove(warmTags, key);
			remove(warmValues, key);
		}
	}
	return total;
}
console.log(`warm: ${warm(2000)}`);

const keys = [
	["object", {}],
	["function", function named() {}],
	["symbol", Symbol("local")],
	["well-known symbol", Symbol.iterator],
	["registered symbol", Symbol.for("registered")],
	["number", 1],
	["string", "key"],
	["undefined", undefined],
	["null", null],
];
for (const [name, key] of keys) {
	const tags = new WeakSet();
	const values = new WeakMap();
	show(`${name} has before add`, () => has(tags, key));
	show(`${name} add`, () => add(tags, key) === tags);
	show(`${name} has after add`, () => has(tags, key));
	show(`${name} delete`, () => remove(tags, key));
	show(`${name} delete again`, () => remove(tags, key));
	show(`${name} get before set`, () => get(values, key));
	show(`${name} set`, () => set(values, key, name) === values);
	show(`${name} get after set`, () => get(values, key));
	show(`${name} map has`, () => has(values, key));
	show(`${name} map delete`, () => remove(values, key));
	show(`${name} get after delete`, () => get(values, key));
}

// Other receivers at the warmed sites: other brands, look-alikes, own methods,
// subclasses, proxies and the builtins called on the wrong brand.
class Lookalike {
	has(key) {
		return `lookalike has ${describe(key)}`;
	}
	get(key) {
		return `lookalike get ${describe(key)}`;
	}
}
class TagSet extends WeakSet {
	has(key) {
		return super.has(key) || key === TagSet.always;
	}
	add(key) {
		return super.add(key);
	}
}
TagSet.always = {};
class Memo extends WeakMap {
	get(key) {
		return super.get(key) ?? "memo miss";
	}
	set(key, value) {
		return super.set(key, `memo:${value}`);
	}
}
const key = {};
const plainMap = new Map([[key, "map value"]]);
const plainSet = new Set([key]);
const ownHas = new WeakSet([key]);
ownHas.has = () => "own has";
const ownGet = new WeakMap([[key, 1]]);
ownGet.get = () => "own get";
const tagSet = new TagSet([key]);
const memo = new Memo([[key, 1]]);
const proxiedSet = new Proxy(new WeakSet([key]), {});
const proxiedMap = new Proxy(new WeakMap([[key, 1]]), {});
const reparented = new WeakSet([key]);
Object.setPrototypeOf(reparented, Lookalike.prototype);
for (let round = 0; round < 3; round++) {
	show(`Map at a weak has site ${round}`, () => has(plainMap, key));
	show(`Map at a weak get site ${round}`, () => get(plainMap, key));
	show(`Set at a weak has site ${round}`, () => has(plainSet, key));
	show(`WeakMap at an add site ${round}`, () => add(new WeakMap(), key));
	show(`WeakSet at a get site ${round}`, () => get(new WeakSet(), key));
	show(`look-alike has ${round}`, () => has(new Lookalike(), key));
	show(`look-alike get ${round}`, () => get(new Lookalike(), key));
	show(`own has ${round}`, () => has(ownHas, key));
	show(`own get ${round}`, () => get(ownGet, key));
	show(`subclass has ${round}`, () => has(tagSet, key));
	show(`subclass has fallback ${round}`, () => has(tagSet, TagSet.always));
	show(`subclass has miss ${round}`, () => has(tagSet, {}));
	show(`subclass add ${round}`, () => add(tagSet, {}) === tagSet);
	show(`subclass get ${round}`, () => get(memo, key));
	show(`subclass get miss ${round}`, () => get(memo, {}));
	show(`subclass set ${round}`, () => get(memo, set(memo, key, round) && key));
	show(`proxied WeakSet has ${round}`, () => has(proxiedSet, key));
	show(`proxied WeakMap get ${round}`, () => get(proxiedMap, key));
	show(`reparented WeakSet has ${round}`, () => has(reparented, key));
	show(`WeakSet has on a WeakMap ${round}`, () =>
		WeakSet.prototype.has.call(new WeakMap([[key, 1]]), key),
	);
	show(`WeakMap get on a WeakSet ${round}`, () =>
		WeakMap.prototype.get.call(new WeakSet([key]), key),
	);
	show(`WeakSet add on a Set ${round}`, () => WeakSet.prototype.add.call(new Set(), key));
	show(`WeakMap delete on an object ${round}`, () =>
		WeakMap.prototype.delete.call({}, key),
	);
}

// The fuzz shape: a captured collection and a captured key read by a small closure in
// a hot loop inside `try`, with the key switched to an equal-looking object halfway.
function capturedRounds(rounds, makeTags, makeValues) {
	const original = { n: 1 };
	const other = { n: 1 };
	let current = original;
	const tags = makeTags(original);
	const values = makeValues(original);
	function read() {
		return tags.has(current) ? values.get(current) : -1;
	}
	let hits = 0;
	let last;
	for (let i = 0; i < rounds; i++) {
		try {
			last = read();
		} catch (error) {
			return `throws ${error.constructor.name}`;
		}
		if (last !== -1) hits++;
		if (i === rounds >> 1) current = other;
	}
	return `${hits} hits, last ${describe(last)}`;
}
show("captured weak receivers", () =>
	capturedRounds(
		4000,
		(k) => new WeakSet([k]),
		(k) => new WeakMap([[k, 3]]),
	),
);
show("captured strong receivers", () =>
	capturedRounds(
		4000,
		(k) => new Set([k]),
		(k) => new Map([[k, 5]]),
	),
);
show("captured subclass receivers", () =>
	capturedRounds(
		4000,
		(k) => new TagSet([k]),
		(k) => new Memo([[k, 7]]),
	),
);

// Keys that die while their tables hold them: each batch inserts fresh keys, keeps
// every fourth alive, and collects before the survivors are read back. The kept keys'
// values are reachable only through their entries.
const churnTags = new WeakSet();
const churnValues = new WeakMap();
const survivors = [];
let churnTotal = 0;
for (let batch = 0; batch < 6; batch++) {
	for (let i = 0; i < 64; i++) {
		const fresh = { batch, i };
		add(churnTags, fresh);
		set(churnValues, fresh, { payload: [batch, i] });
		if (has(churnTags, fresh)) churnTotal++;
		if ((i & 3) === 0) survivors.push(fresh);
		else if ((i & 7) === 1) remove(churnTags, fresh);
	}
	collect();
	for (const survivor of survivors) {
		if (has(churnTags, survivor)) churnTotal++;
		const entry = get(churnValues, survivor);
		churnTotal += entry.payload[0] + entry.payload[1];
	}
}
console.log(`churn: ${churnTotal}`);
show("churn survivor delete", () => remove(churnValues, survivors[0]));
show("churn survivor get after delete", () => get(churnValues, survivors[0]));

if (process.env.WEAK_CAPTURE_PATCH === "1") {
	const originalHas = WeakSet.prototype.has;
	const originalGet = WeakMap.prototype.get;
	WeakSet.prototype.has = function (key) {
		return `patched has ${originalHas.call(this, key)}`;
	};
	WeakMap.prototype.get = function () {
		return "patched get";
	};
	show("replaced WeakSet has", () => has(warmTags, warmKeys[1]));
	show("replaced WeakMap get", () => get(warmValues, warmKeys[1]));
	show("replaced has on a captured receiver", () =>
		capturedRounds(
			10,
			(k) => new WeakSet([k]),
			(k) => new WeakMap([[k, 3]]),
		),
	);
	show("replaced has via super", () => has(tagSet, key));
	delete WeakSet.prototype.has;
	show("deleted WeakSet has", () => has(warmTags, warmKeys[1]));
	show("deleted has via super", () => has(tagSet, key));
	WeakSet.prototype.has = originalHas;
	WeakMap.prototype.get = originalGet;
	show("restored WeakSet has", () => has(warmTags, warmKeys[1]));
	show("restored WeakMap get", () => get(warmValues, warmKeys[1]));
	show("restored has via super", () => has(tagSet, key));
}
