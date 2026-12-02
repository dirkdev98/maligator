let passed = 0;
let total = 0;

function check(condition) {
	total++;
	if (condition) passed++;
}

const barePath = require("path");
const canonicalPath = require("node:path");
check(barePath === canonicalPath);
check(typeof barePath.join === "function");
function requirePathFromNestedFunction() {
	return require("node:path");
}
check(requirePathFromNestedFunction() === canonicalPath);
exports.capturedMarker = {};
exports.reducedMarker = Object.keys({})
	.filter(() => true)
	.reduce((value) => value, {});
function readExportsFromNestedFunction() {
	return exports.capturedMarker;
}
check(readExportsFromNestedFunction() === exports.capturedMarker);
check(typeof exports.reducedMarker === "object" && exports.reducedMarker !== null);

const identityA = require("./commonjs-identity.cjs");
const identityB = require("./commonjs-identity.cjs");
check(identityA === identityB);
check(identityA.loads === 1);

globalThis.commonJsKeyOrder = "main";
const computedKey = require("./commonjs-computed-key.cjs");
check(globalThis.commonJsKeyOrder === "main key");
check(computedKey.computed === 1);

const getterExport = require("./commonjs-getter-export.cjs");
check(typeof getterExport.read === "function");
check(getterExport.read === getterExport.read);

const cycleA = require("./commonjs-cycle-a.cjs");
const cycleB = require("./commonjs-cycle-b.cjs");
check(cycleA.bSawA === true);
check(cycleA.b === cycleB);
check(cycleB.a === cycleA);

globalThis.commonJsFailureAttempts = 0;
let firstFailure;
try {
	require("./commonjs-failure.cjs");
} catch (error) {
	firstFailure = error;
}
const retried = require("./commonjs-failure.cjs");
check(firstFailure instanceof Error);
check(retried.attempt === 2);

const data = require("./commonjs-data.json");
check(data.answer === 42 && data.nested.ok === true);
check(data.__proto__.own === true);
check(Object.getPrototypeOf(data) === Object.prototype);

function probeOptionalDependency() {
	try {
		require("definitely-missing-maligator-probe");
	} catch (error) {
		return error;
	}
	return undefined;
}
const missingDependency = probeOptionalDependency();
check(missingDependency instanceof Error);
check(missingDependency.code === "MODULE_NOT_FOUND");
check(
	missingDependency.message.startsWith(
		"Cannot find module 'definitely-missing-maligator-probe'",
	),
);

const filenames = require("./commonjs-filenames.cjs");
check(__filename === __dirname + "/commonjs.cjs");
check(barePath.isAbsolute(__filename));
check(filenames.filename === __dirname + "/commonjs-filenames.cjs");
check(filenames.dirname === __dirname);
check(this === exports);
console.log(
	"entry",
	require.main === module,
	module.id,
	module.filename === __filename,
	barePath.basename(require.main?.filename ?? ""),
);
console.log(
	"dependency",
	filenames.isMain,
	filenames.id === filenames.filename
		? barePath.basename(filenames.id)
		: "wrong module id",
	filenames.moduleFilename === filenames.filename,
	barePath.basename(filenames.main?.filename ?? ""),
);
check(filenames.main === module);

const esmA = require("./commonjs-esm.mjs");
const esmB = require("./commonjs-esm.mjs");
check(esmA === esmB);
check(esmA.named === 42);
check(esmA.default.value === "default");
check(globalThis.commonJsEsmLoads === 1);

console.log("RESULT " + passed + "/" + total);
