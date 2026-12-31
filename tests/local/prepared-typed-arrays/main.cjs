"use strict";

const mode = process.env.MAL_TEST_CASE;
const savedSplit = String.prototype.split;
const savedMap = Array.prototype.map;
const savedUnit = String.prototype.charCodeAt;
const savedView = Uint16Array;
const define = Object.defineProperty;
const effects = [];

switch (mode) {
	case "separator":
		define(String.prototype, Symbol.split, {
			configurable: true,
			value(text) {
				effects.push("separator", text.length);
				return ["x", "y", "z"];
			},
		});
		break;
	case "map-lookup":
		define(Array.prototype, "map", {
			configurable: true,
			get() {
				effects.push("map getter");
				throw Error("map has changed");
			},
		});
		break;
	case "species":
		define(Array, Symbol.species, {
			configurable: true,
			get() {
				effects.push("array species");
				return Array;
			},
		});
		break;
	case "character-method":
		String.prototype.charCodeAt = function () {
			effects.push("unit");
			return 287;
		};
		break;
	case "constructor-order":
		String.prototype.split = function (...args) {
			effects.push("split");
			return savedSplit.apply(this, args);
		};
		define(globalThis, "Uint16Array", {
			configurable: true,
			get() {
				effects.push("constructor");
				return savedView;
			},
		});
		break;
	case "from":
		Uint8ClampedArray.from = function () {
			effects.push("from");
			return new Uint8ClampedArray([10, 20, 30]);
		};
		break;
}

let codeUnits;
let points;
try {
	codeUnits = require("./units.cjs");
	points = require("./points.cjs");
} catch (error) {
	effects.push(error.message);
}
switch (mode) {
	case "separator":
		delete String.prototype[Symbol.split];
		break;
	case "map-lookup":
		define(Array.prototype, "map", {
			value: savedMap,
			writable: true,
			configurable: true,
		});
		break;
	case "character-method":
		String.prototype.charCodeAt = savedUnit;
		break;
	case "constructor-order":
		String.prototype.split = savedSplit;
		define(globalThis, "Uint16Array", {
			value: savedView,
			writable: true,
			configurable: true,
		});
		break;
	case "from":
		delete Uint8ClampedArray.from;
		break;
}
console.log(JSON.stringify({ effects, codeUnits, points }));

if (mode === "bytes-and-prototype") {
	const exported = require("./units.cjs");
	const buffer = exported.buffer;
	exported[0] = 540;
	points[0] = 240;
	console.log(
		JSON.stringify([
			exported === codeUnits,
			buffer === codeUnits.buffer,
			Object.getPrototypeOf(exported) === Uint16Array.prototype,
			Object.getPrototypeOf(buffer) === ArrayBuffer.prototype,
			new Uint16Array(buffer)[0],
			codeUnits[1],
			points[0],
		]),
	);
}
