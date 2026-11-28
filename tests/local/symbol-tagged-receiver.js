"use strict";

// A receiver tagged with a public symbol, as a router tags each request with its
// matched route, keeps the string properties added after the tag in its shape and
// its sites cached. Reflection still lists strings in insertion order before every
// symbol, and mutations after the tag stay visible through warm sites.
const results = [];
const tag = Symbol("matched");

const requestPrototype = {
	get path() {
		return this.url.split("?")[0];
	},
	header(name) {
		return this.headers[name];
	},
};

function request(index) {
	const req = {
		method: "GET",
		url: "/r/" + (index & 7) + "?q=1",
		headers: { host: "h" },
	};
	Object.setPrototypeOf(req, requestPrototype);
	return req;
}

const REQUESTS = 20000;
let checksum = 0;
for (let index = 0; index < REQUESTS; index++) {
	const req = request(index);
	const saved = req[tag];
	req[tag] = index;
	req.baseUrl = "";
	req.params = { id: index };
	req.query = { q: "1" };
	checksum +=
		req.path.length +
		req.header("host").length +
		req.params.id +
		(req[tag] === index ? 1 : 0);
	req[tag] = saved;
}
results.push([
	"tagged request loop",
	checksum === REQUESTS * 6 + (REQUESTS * (REQUESTS - 1)) / 2,
]);

function same(actual, expected) {
	return (
		actual.length === expected.length &&
		actual.every((value, index) => value === expected[index])
	);
}

const second = Symbol("second");
const tagged = { a: 1 };
tagged[tag] = 2;
tagged.b = 3;
tagged[second] = 4;
tagged.c = 5;
results.push([
	"own keys put strings before symbols",
	same(Reflect.ownKeys(tagged), ["a", "b", "c", tag, second]),
]);
results.push(["Object.keys skips symbols", same(Object.keys(tagged), ["a", "b", "c"])]);
results.push([
	"symbols keep their order",
	same(Object.getOwnPropertySymbols(tagged), [tag, second]),
]);
results.push(["JSON skips symbols", JSON.stringify(tagged) === '{"a":1,"b":3,"c":5}']);
const forIn = [];
for (const key in tagged) forIn.push(key);
results.push(["for-in lists strings in order", same(forIn, ["a", "b", "c"])]);
const assigned = Object.assign({}, tagged);
results.push([
	"Object.assign copies strings and symbols",
	same(Reflect.ownKeys(assigned), ["a", "b", "c", tag, second]) &&
		assigned[tag] === 2 &&
		assigned[second] === 4 &&
		assigned.c === 5,
]);
const spread = { ...tagged };
results.push([
	"spread copies strings and symbols",
	same(Reflect.ownKeys(spread), ["a", "b", "c", tag, second]) && spread[second] === 4,
]);
results.push([
	"own and inherited membership",
	"b" in tagged && tag in tagged && Object.hasOwn(tagged, "c") && !("z" in tagged),
]);

tagged[0] = 6;
results.push([
	"index keys come first",
	same(Reflect.ownKeys(tagged), ["0", "a", "b", "c", tag, second]),
]);

const deleted = { a: 1 };
deleted[tag] = 0;
deleted.b = 2;
deleted.c = 3;
delete deleted.b;
deleted.b = 4;
results.push([
	"a re-added string goes last",
	same(Object.keys(deleted), ["a", "c", "b"]) && deleted.b === 4,
]);
delete deleted[tag];
results.push([
	"deleting the tag keeps the strings",
	same(Reflect.ownKeys(deleted), ["a", "c", "b"]),
]);

const accessor = { a: 1 };
accessor[tag] = 0;
accessor.b = 2;
Object.defineProperty(accessor, "g", {
	get() {
		return 7;
	},
	enumerable: true,
	configurable: true,
});
accessor.d = 4;
Object.defineProperty(accessor, "hidden", {
	value: 8,
	writable: true,
	configurable: true,
});
accessor.e = 5;
results.push([
	"accessors and hidden strings keep insertion order",
	same(Object.keys(accessor), ["a", "b", "g", "d", "e"]) &&
		same(Object.getOwnPropertyNames(accessor), ["a", "b", "g", "d", "hidden", "e"]) &&
		accessor.g === 7 &&
		accessor.hidden === 8,
]);

const frozen = { a: 1 };
frozen[tag] = 2;
frozen.b = 3;
Object.freeze(frozen);
let frozenThrew = 0;
try {
	frozen.b = 4;
} catch (error) {
	frozenThrew += error instanceof TypeError ? 1 : 0;
}
try {
	frozen[tag] = 5;
} catch (error) {
	frozenThrew += error instanceof TypeError ? 1 : 0;
}
try {
	frozen.c = 6;
} catch (error) {
	frozenThrew += error instanceof TypeError ? 1 : 0;
}
results.push([
	"freezing a tagged object",
	frozenThrew === 3 && Object.isFrozen(frozen) && frozen.b === 3 && frozen[tag] === 2,
]);

function headerOf(req) {
	return req.header("host");
}
function pathOf(req) {
	return req.path;
}
const shadowed = request(1);
shadowed[tag] = 1;
shadowed.later = true;
let warm = 0;
for (let round = 0; round < 64; round++)
	warm += headerOf(shadowed).length + pathOf(shadowed).length;
shadowed.header = () => "own";
Object.defineProperty(shadowed, "path", { value: "/own", configurable: true });
results.push([
	"own properties shadow warm inherited sites",
	warm === 64 * 5 && headerOf(shadowed) === "own" && pathOf(shadowed) === "/own",
]);

const inheritedSymbol = Symbol("inherited");
const symbolBase = {
	[inheritedSymbol]() {
		return 1;
	},
};
function callInherited(value) {
	return value[inheritedSymbol]();
}
const symbolChild = Object.create(symbolBase);
symbolChild[tag] = true;
symbolChild.name = "child";
let symbolWarm = 0;
for (let round = 0; round < 64; round++) symbolWarm += callInherited(symbolChild);
symbolChild[inheritedSymbol] = () => 2;
results.push([
	"an own symbol shadows a warm inherited symbol site",
	symbolWarm === 64 && callInherited(symbolChild) === 2,
]);

function has(value, key) {
	return key in value;
}
const membership = { a: 1 };
membership[tag] = 0;
let absent = 0;
for (let round = 0; round < 64; round++) absent += has(membership, "late") ? 0 : 1;
membership.late = 1;
results.push([
	"a warm in-check sees a later string",
	absent === 64 && has(membership, "late"),
]);

let passed = 0;
for (const [name, ok] of results) {
	if (ok) passed++;
	else console.log("FAIL: " + name);
}
console.log("RESULT " + passed + "/" + results.length);
