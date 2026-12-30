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
// Every call hands the loader on in its own way, to a file that no other call requires.
(function (require) {
	console.log(require("./handed-on/array.cjs"));
}).apply(null, [require]);
(function (require) {
	console.log(require("./handed-on/conditional.cjs"));
})(typeof require === "function" ? require : undefined);
(function (require) {
	console.log(require("./handed-on/wrapper.cjs"));
})((name) => require(name));
const alias = require;
(function (require) {
	console.log(require("./handed-on/alias.cjs"));
})(alias);
new (function (require) {
	console.log(require("./handed-on/constructor.cjs"));
})(require);
console.log("bundled", require("./bundle.cjs"));
console.log(
	"a tagged template keeps its strings",
	require("./tagged.cjs").keepsStrings(),
);
