const original = require;
const replacement = (name) => "replacement:" + name;

function read() {
	return require("./target.cjs");
}

function readMissing() {
	return require("./missing.cjs");
}

function readWithParameter(require) {
	return require("./shadowed.css");
}

require = replacement;
console.log("reassigned in module scope", require("./target.cjs"));
console.log("shadowed by parameter", readWithParameter(replacement));
console.log("missing lookup with replacement", readMissing());
require = original;
console.log("restored original", read());
try {
	readMissing();
} catch (error) {
	console.log("missing lookup with original", error.code);
}
require = replacement;
console.log("reassigned after first use", read());
require = original;
(function (factory) {
	factory(require, exports);
})(function (require, exports) {
	exports.passed = require("./passed.cjs");
});
console.log("passed to a factory", exports.passed);
console.log("bundled", require("./bundle.cjs"));
