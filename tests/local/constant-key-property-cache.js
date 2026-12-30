"use strict";

// Literal keys reach computed loads and stores through arrays and variables.
// Each round's key is fixed, so the site's cache must keep serving it after the
// first fill. Two rounds per key keep the 8,192 loads and 4,096 stores at or above
// the test's fallback bound when the cache never hits; more rounds only lengthen the
// GC stress run, which collects on every loop back edge.
const rows = Array.from({ length: 512 }, (_, index) => ({
	field0: index,
	field1: index + 1,
	field2: index + 2,
	field3: index + 3,
}));
const keys = ["field0", "field1", "field2", "field3"];
let checksum = 0;
for (let round = 0; round < 8; round++) {
	const key = keys[round & 3];
	for (const row of rows) checksum += row[key];
}
let freshChecksum = 0;
let freshExpected = 0;
for (let round = 0; round < 8; round++) {
	for (const row of rows) {
		const key = "field" + String(round & 3);
		freshChecksum += row[key];
		freshExpected += row.field0 + (round & 3);
	}
}
for (let round = 0; round < 8; round++) {
	const key = keys[round & 3];
	for (const row of rows) row[key] = round;
}

const results = [];
results.push(["constant key checksum", checksum === 2 * (4 * 130816 + 512 * 6)]);
results.push([
	"reconstructed names read the selected field",
	freshChecksum === freshExpected,
]);
results.push([
	"constant key stores",
	rows.every(
		(row) => row.field0 === 4 && row.field1 === 5 && row.field2 === 6 && row.field3 === 7,
	),
]);
const frozen = Object.freeze({ field0: "frozen" });
let frozenThrew = false;
try {
	frozen[keys[0]] = "changed";
} catch {
	frozenThrew = true;
}
results.push([
	"frozen store through constant",
	frozenThrew && frozen.field0 === "frozen",
]);
const added = {};
added[keys[2]] = "fresh";
results.push([
	"fresh property through constant",
	added.field2 === "fresh" && Object.keys(added).length === 1,
]);
const mixed = { length: 3, field0: "own" };
results.push(["mixed receivers", mixed[keys[0]] === "own" && rows[1][keys[3]] === 7]);
results.push(["array length through constant", [1, 2, 3][["length"][0]] === 3]);
const inherited = Object.create({ field1: "inherited" });
results.push(["inherited constant key", inherited[keys[1]] === "inherited"]);
inherited.field1 = "own";
results.push(["shadowing after inherited hit", inherited[keys[1]] === "own"]);

function readCreatedKey(record, suffix) {
	return record["field" + suffix];
}
const changed = { field0: 7 };
readCreatedKey(changed, "0");
readCreatedKey(changed, "0");
let getterCalls = 0;
Object.defineProperty(changed, "field0", {
	get() {
		getterCalls++;
		return 9;
	},
});
results.push([
	"a reconstructed name observes an accessor replacing a cached data field",
	readCreatedKey(changed, "0") === 9 &&
		readCreatedKey(changed, "0") === 9 &&
		getterCalls === 2,
]);
let proxyCalls = 0;
const proxied = new Proxy(
	{ field0: 3 },
	{
		get(target, key) {
			proxyCalls++;
			return target[key] + 1;
		},
	},
);
results.push([
	"a reconstructed name still invokes proxy traps",
	readCreatedKey(proxied, "0") === 4 && proxyCalls === 1,
]);

const longNames = { sharedPropertyPrefixFirst: 1, sharedPropertyPrefixOther: 2 };
const longSuffixes = ["First", "Other"];
let longChecksum = 0;
for (let i = 0; i < longSuffixes.length * 8; i++) {
	longChecksum += longNames["sharedPropertyPrefix" + longSuffixes[i & 1]];
}
results.push([
	"long names keep distinct suffixes",
	longChecksum === longSuffixes.length * 12,
]);

function readExtra(value) {
	return value.cacheFixtureName;
}
function writeExtra(value, next) {
	value.cacheFixtureName = next;
}
const arrayReceiver = [];
const callableReceiver = () => {};
for (let i = 0; i < 32; i++) {
	readExtra(arrayReceiver);
	readExtra(callableReceiver);
}
writeExtra(arrayReceiver, 11);
writeExtra(callableReceiver, 13);
results.push([
	"named stores invalidate array and callable misses",
	readExtra(arrayReceiver) === 11 &&
		readExtra(callableReceiver) === 13 &&
		arrayReceiver.length === 0,
]);
delete arrayReceiver.cacheFixtureName;
const prototype = {
	get cacheFixtureName() {
		return this === arrayReceiver ? 17 : 19;
	},
};
Object.setPrototypeOf(arrayReceiver, prototype);
results.push([
	"an array observes its replacement prototype",
	readExtra(arrayReceiver) === 17,
]);

function readPrototype(value) {
	return value.prototype;
}
const arrow = () => {};
function Constructor() {}
for (let i = 0; i < 32; i++) readPrototype(arrow);
results.push([
	"a missing arrow prototype does not hide a constructor's prototype",
	readPrototype(arrow) === undefined &&
		readPrototype(Constructor).constructor === Constructor,
]);

const later = {};
const pendingName = JSON.parse('"lateFixtureName"');
let before = true;
for (let i = 0; i < 32; i++) before &&= later[pendingName] === undefined;
const equalName = ["late", "FixtureName"].join("");
Object.defineProperty(later, equalName, {
	configurable: true,
	writable: true,
	value: 7,
});
for (let i = 0; i < 32; i++) later[pendingName] += 1;
results.push([
	"a previously unknown string resolves and writes after its name is defined",
	before && later[equalName] === 39 && Reflect.ownKeys(later)[0] === equalName,
]);

let passed = 0;
for (const [name, ok] of results) {
	if (ok) passed++;
	else console.log("FAIL: " + name);
}
console.log("RESULT " + passed + "/" + results.length);
