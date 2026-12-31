const scenario = process.env.COLLECTION_CASE;
const events = [];
const OriginalMap = Map;
const OriginalSet = Set;
const mapSet = Map.prototype.set;
const setAdd = Set.prototype.add;
const arrayIterator = Array.prototype[Symbol.iterator];

if (scenario === "constructor") {
	globalThis.Map = class {
		constructor(entries) {
			events.push(entries);
		}
	};
} else if (scenario === "invalid") {
	globalThis.Set = undefined;
} else if (scenario === "adders") {
	Map.prototype.set = function (key, value) {
		events.push(["map", key, value]);
		return mapSet.call(this, key, value * 2);
	};
	Set.prototype.add = function (key) {
		events.push(["set", key]);
		return setAdd.call(this, typeof key === "number" ? key + 1 : key);
	};
} else if (scenario === "iterator") {
	Array.prototype[Symbol.iterator] = function () {
		events.push(this.length);
		return arrayIterator.call(this.slice(1));
	};
}

let map;
let set;
let error;
try {
	({ map, set } = require("./values.cjs"));
} catch (caught) {
	error = String(caught);
}

globalThis.Map = OriginalMap;
globalThis.Set = OriginalSet;
Map.prototype.set = mapSet;
Set.prototype.add = setAdd;
Array.prototype[Symbol.iterator] = arrayIterator;

console.log(
	JSON.stringify({
		events,
		map: map instanceof Map ? [...map] : null,
		set: set === undefined ? null : [...set],
		zero: set !== undefined && [...set].some((value) => Object.is(value, 0)),
		error,
	}),
);
