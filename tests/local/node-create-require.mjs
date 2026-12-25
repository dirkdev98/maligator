import module, { createRequire } from "node:module";
import * as path from "node:path";

const require = createRequire(import.meta.url);
const show = (label, value) => console.log(label, JSON.stringify(value));

show("builtins", [
	typeof require("os").EOL,
	require("node:path") === path,
	require("fs") === require("node:fs"),
]);
const target = require("./create-require-target.cjs");
show("commonjs", [
	target.name,
	target.loads,
	require("./create-require-target.cjs") === target,
]);
show("json", require("./commonjs-data.json"));
const esm = require("./commonjs-esm.mjs");
show("esm", [esm.named, esm.default.value]);
show("no CommonJS main", [
	require.main === undefined,
	target.main === undefined,
	esm.dependencyMain === undefined,
]);

let assigned;
assigned = module.createRequire(import.meta.filename);
const loadLate = () =>
	module.createRequire(import.meta.url)("./create-require-target.cjs");
show("other loaders of this file", [
	createRequire(import.meta.url)("./create-require-target.cjs") === target,
	assigned("./create-require-target.cjs") === target,
	loadLate() === target,
]);

const load = (id) => require(id);
let loadAssigned;
loadAssigned = (id) => require(id);
show("forwarder", [
	load("./create-require-forwarded.cjs").name,
	loadAssigned("./create-require-assigned.cjs").name,
	load("os") === require("os"),
]);
var __require = /* @__PURE__ */ ((x) => (typeof require !== "undefined" ? require : x))(
	function (x) {
		if (typeof require !== "undefined") return require.apply(this, arguments);
		throw Error('Dynamic require of "' + x + '" is not supported');
	},
);
show("bundler forwarder", [
	__require("path") === path,
	__require("./create-require-bundled.cjs").name,
]);

// The program can't hold a stylesheet, which only the second parameter would load.
const readWith = (file, id) => require(id).basename(file);
show("later parameter", [
	readWith("./commonjs-require/shadowed.css", "path"),
	((label, id) => label + require(id).name)("later ", "./create-require-inline.cjs"),
]);

const specifier = "./create-require-target.cjs";
show("computed", require(specifier) === target);
show("resolve", [
	path.relative(import.meta.dirname, require.resolve("./create-require-target.cjs")),
	require.resolve("fs"),
]);
try {
	require("./create-require-missing.cjs");
} catch (error) {
	// A program without eval adds why it cannot look for the file.
	show("missing", [
		error.code,
		error.message.startsWith("Cannot find module './create-require-missing.cjs'"),
	]);
}
try {
	require(["./create-require", "nowhere.cjs"].join("-"));
} catch (error) {
	show("unknown", error.code);
}
show("loads", globalThis.createRequireTargetLoads);
