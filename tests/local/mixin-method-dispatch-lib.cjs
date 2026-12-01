"use strict";

// A required dependency makes `require` able to call user code before the export, so
// the importer only guesses which function it receives.
const { count } = require("./mixin-method-dispatch-count.cjs");

function measure(text, scale) {
	if (text === "throw") throw new RangeError("rejected text");
	return `${count(text) * (scale ?? 1)}:${arguments.length}:${this === undefined}`;
}

module.exports = measure;
module.exports.measure = measure;
module.exports.shout = function shout(text) {
	return `${text.toUpperCase()}:${arguments.length}`;
};
