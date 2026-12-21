"use strict";

const results = {
	"returns a match, a miss and a boolean": [
		/(a)/.exec("ba"),
		/z/.exec("ba"),
		/a/.test("ba"),
		/z/.test("ba"),
	],
};

function execIndices(rx) {
	const first = rx.exec("aa");
	const afterMatch = rx.lastIndex;
	const second = rx.exec("a");
	return [first?.index, afterMatch, second?.index, rx.lastIndex];
}

function testIndices(rx) {
	const first = rx.test("aa");
	const afterMatch = rx.lastIndex;
	const second = rx.test("a");
	return [first, afterMatch, second, rx.lastIndex];
}

const globalExec = /a/g;
const stickyExec = /a/y;
globalExec.lastIndex = 1;
stickyExec.lastIndex = 1;
results["exec updates and resets global and sticky lastIndex"] = [
	execIndices(globalExec),
	execIndices(stickyExec),
];
const globalTest = /a/g;
const stickyTest = /a/y;
globalTest.lastIndex = 1;
stickyTest.lastIndex = 1;
results["test updates and resets global and sticky lastIndex"] = [
	testIndices(globalTest),
	testIndices(stickyTest),
];

function collect() {
	if (typeof globalThis.gc === "function") globalThis.gc();
}

const coercions = [];
const converting = /a/g;
converting.lastIndex = {
	valueOf() {
		collect();
		coercions.push("lastIndex");
		return 1;
	},
};
const converted = converting.exec({
	toString() {
		collect();
		coercions.push("subject");
		return "ba";
	},
});
results["coerces subject before lastIndex and preserves the values across GC"] = [
	coercions,
	converted?.index,
	converted?.input,
	converting.lastIndex,
];

const objectIndex = /a/y;
objectIndex.lastIndex = {
	valueOf() {
		collect();
		return 1;
	},
};
const objectIndexResult = objectIndex.exec("ba");
results["converts an object lastIndex for a string subject"] = [
	objectIndexResult?.index,
	objectIndex.lastIndex,
];

class CustomRegExp extends RegExp {
	exec(subject) {
		collect();
		return subject === "accept" ? { receiver: this.source } : null;
	}
}
const derived = new CustomRegExp("a");
results["calls a subclass override and uses it inside inherited test"] = [
	derived.exec("accept")?.receiver,
	derived.test("accept"),
	derived.test("reject"),
];

const savedExec = /a/;
const savedTest = /a/;
function replaceExec() {
	savedExec.exec = () => ["replacement"];
	collect();
	return "a";
}
function replaceTest() {
	savedTest.test = () => "replacement";
	collect();
	return "a";
}
results["uses the callee read before evaluating the argument"] = [
	savedExec.exec(replaceExec())?.[0],
	savedExec.exec("a")?.[0],
	savedTest.test(replaceTest()),
	savedTest.test("a"),
];

RegExp.prototype.exec = function (subject) {
	collect();
	return subject === this.source ? { receiver: this.source } : null;
};
const replaced = /a/;
results["calls a replacement prototype exec and honors it inside test"] = [
	replaced.exec("a")?.receiver,
	replaced.test("a"),
	replaced.test("ba"),
];

console.log(JSON.stringify(results));
