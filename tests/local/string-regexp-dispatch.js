const results = [];

function check(name, condition) {
	results.push([name, condition]);
}

function throwsTypeError(fn) {
	try {
		fn();
	} catch (error) {
		return error instanceof TypeError;
	}
	return false;
}

check(
	"RegExp replacement deletes matches for an empty template",
	"a1b23c".replace(/\d+/g, "") === "abc",
);
check(
	"RegExp replacement can insert text into an empty subject",
	"".replace(/(?:)/g, "x") === "x",
);

function fixedLiteralSearch(value) {
	return value.search(/needle=/);
}
check(
	"closed fixed RegExp literal search preserves substring positions",
	fixedLiteralSearch("needle=value") === 0 &&
		fixedLiteralSearch("xxneedle=value") === 2 &&
		fixedLiteralSearch("no match") === -1 &&
		fixedLiteralSearch("😀needle=value") === 2,
);
let fixedObjectCalls = 0;
const fixedObjectReceiver = {
	search(regexp) {
		fixedObjectCalls++;
		return regexp instanceof RegExp ? 47 : -1;
	},
};
check(
	"closed fixed RegExp literal search preserves object receiver dispatch",
	fixedLiteralSearch(fixedObjectReceiver) === 47 && fixedObjectCalls === 1,
);
check(
	"closed fixed RegExp literal search preserves null receiver throws",
	throwsTypeError(() => fixedLiteralSearch(null)),
);

const primitiveCases = [
	[BigInt.prototype, 1n, "a1b1c", "1", 1, 3],
	[Boolean.prototype, true, "atruebtruec", "true", 1, 6],
	[Number.prototype, 1, "a1b1c", "1", 1, 3],
	[String.prototype, ",", "a,b,c", ",", 1, 3],
];

for (const [prototype, value, source, text, firstIndex, secondIndex] of primitiveCases) {
	Object.defineProperty(prototype, Symbol.match, {
		configurable: true,
		get() {
			throw new Error("primitive Symbol.match getter called");
		},
	});
	const match = source.match(value);
	check(
		"match skips primitive symbol lookup",
		match[0] === text && match.index === firstIndex && match.input === source,
	);
	delete prototype[Symbol.match];

	Object.defineProperty(prototype, Symbol.matchAll, {
		configurable: true,
		get() {
			throw new Error("primitive Symbol.matchAll getter called");
		},
	});
	const matches = [...source.matchAll(value)];
	check(
		"matchAll skips primitive symbol lookup",
		matches.length === 2 &&
			matches[0][0] === text &&
			matches[0].index === firstIndex &&
			matches[1][0] === text &&
			matches[1].index === secondIndex,
	);
	delete prototype[Symbol.matchAll];

	Object.defineProperty(prototype, Symbol.search, {
		configurable: true,
		get() {
			throw new Error("primitive Symbol.search getter called");
		},
	});
	check("search skips primitive symbol lookup", source.search(value) === firstIndex);
	delete prototype[Symbol.search];
}

for (const [name, method, symbol] of [
	["match", String.prototype.match, Symbol.match],
	["matchAll", String.prototype.matchAll, Symbol.matchAll],
	["search", String.prototype.search, Symbol.search],
]) {
	const expected = {};
	let receivedThis;
	let receivedValue;
	const argument = {};
	argument[symbol] = function (value) {
		receivedThis = this;
		receivedValue = value;
		return expected;
	};
	check(
		name + " dispatches object symbol method",
		method.call("subject", argument) === expected &&
			receivedThis === argument &&
			receivedValue === "subject",
	);
}

for (const [name, method, symbol, args] of [
	["match", String.prototype.match, Symbol.match, []],
	["matchAll", String.prototype.matchAll, Symbol.matchAll, []],
	["search", String.prototype.search, Symbol.search, []],
	["replace", String.prototype.replace, Symbol.replace, ["x"]],
	["replaceAll", String.prototype.replaceAll, Symbol.replace, ["x"]],
	["split", String.prototype.split, Symbol.split, []],
]) {
	const argument = { [symbol]: 1 };
	check(
		name + " rejects a non-callable object symbol method",
		throwsTypeError(() => method.call("a1b1c", argument, ...args)),
	);
}

for (const [name, method, symbol, expected] of [
	["match", String.prototype.match, Symbol.match, "1"],
	["matchAll", String.prototype.matchAll, Symbol.matchAll, "1"],
	["search", String.prototype.search, Symbol.search, 1],
]) {
	for (const missing of [null, undefined]) {
		const argument = { [symbol]: missing, toString: () => "1" };
		const result = method.call("a1b1c", argument);
		const actual =
			name === "matchAll" ? [...result][0][0] : name === "match" ? result[0] : result;
		check(name + " falls back for a nullish object symbol method", actual === expected);
	}
}

const ownMatch = /a/;
let ownMatchCalls = 0;
ownMatch[Symbol.match] = function (value) {
	ownMatchCalls++;
	return value + ":own";
};
check(
	"match observes an own RegExp protocol method",
	"subject".match(ownMatch) === "subject:own" && ownMatchCalls === 1,
);

const originalSearch = RegExp.prototype[Symbol.search];
const getterSearch = /b/;
let searchGetterCalls = 0;
Object.defineProperty(getterSearch, Symbol.search, {
	configurable: true,
	get() {
		searchGetterCalls++;
		return originalSearch;
	},
});
check(
	"search observes an own RegExp protocol getter",
	"abc".search(getterSearch) === 1 && searchGetterCalls === 1,
);

const canonicalSearch = /b/g;
canonicalSearch.lastIndex = 2;
check(
	"canonical search returns only the index and restores lastIndex",
	"abc".search(canonicalSearch) === 1 && canonicalSearch.lastIndex === 2,
);
const stickySearch = /b/y;
stickySearch.lastIndex = 1;
check(
	"canonical sticky search starts at zero and restores lastIndex",
	"abc".search(stickySearch) === -1 && stickySearch.lastIndex === 1,
);

const customExecSearch = /b/;
let customExecCalls = 0;
customExecSearch.exec = function (value) {
	customExecCalls++;
	return { 0: "custom", index: 7, input: value, length: 1 };
};
check(
	"search preserves a canonical RegExp with an own exec override",
	"abc".search(customExecSearch) === 7 && customExecCalls === 1,
);

function genericSearch(previous, after, expectRestore) {
	let reads = 0;
	const events = [];
	const writes = [];
	const receiver = {
		get lastIndex() {
			events.push("get");
			return reads++ === 0 ? previous : after();
		},
		set lastIndex(value) {
			events.push("set");
			writes.push(value);
		},
		exec() {
			events.push("exec");
			return { index: 4 };
		},
	};
	const startsAtZero = Object.is(previous, 0);
	const expectedEvents = ["get"];
	if (!startsAtZero) expectedEvents.push("set");
	expectedEvents.push("exec", "get");
	if (expectRestore) expectedEvents.push("set");
	return (
		originalSearch.call(receiver, "abcdef") === 4 &&
		events.join(",") === expectedEvents.join(",") &&
		(startsAtZero || Object.is(writes[0], 0)) &&
		(!expectRestore || Object.is(writes.at(-1), previous))
	);
}

const searchCodes = [97, 98, 99, 100, 101, 102, 103, 104, 105];
const freshSearchIndex = () => String.fromCharCode(...searchCodes);
const freshBigIndex = () => BigInt("123456789012345678901234567890");
const previousObjectIndex = {};
check(
	"search skips restoring equal strings",
	genericSearch(freshSearchIndex(), freshSearchIndex, false),
);
check(
	"search skips restoring equal BigInts",
	genericSearch(freshBigIndex(), freshBigIndex, false),
);
check(
	"search skips restoring NaN",
	genericSearch(NaN, () => NaN, false),
);
check(
	"search leaves positive zero alone",
	genericSearch(0, () => 0, false),
);
check(
	"search restores negative zero after positive zero",
	genericSearch(-0, () => 0, true),
);
check(
	"search restores a changed string",
	genericSearch(freshSearchIndex(), () => "changed", true),
);
check(
	"search restores a distinct object",
	genericSearch(previousObjectIndex, () => ({}), true),
);

let searchIndex = freshSearchIndex();
const allocatingSearch = {
	get lastIndex() {
		return searchIndex;
	},
	set lastIndex(value) {
		searchIndex = value;
	},
	exec(subject) {
		check("generic search resets lastIndex before exec", searchIndex === 0);
		searchIndex = String.fromCharCode(120, 121);
		return { index: subject.indexOf("needle") };
	},
};
check(
	"generic search preserves the match and restores lastIndex across callbacks",
	originalSearch.call(allocatingSearch, {
		toString: () => ["find", "needle"].join(" "),
	}) === 5 && searchIndex === freshSearchIndex(),
);

function projectedExec(regexp, value) {
	const match = regexp.exec(value);
	if (match === null) return "none";
	return match[1] + ":" + match[2] + ":" + match[3] + ":" + match[4];
}

check(
	"closed exec consumers preserve selected captures",
	projectedExec(/^(a)(b)(c)(d)$/, "abcd") === "a:b:c:d" &&
		projectedExec(/^(a)(b)(c)(d)$/, "abce") === "none",
);

function projectedScalars(regexp, value, mutate) {
	const match = regexp.exec(value);
	if (match === null) return "none";
	if (mutate) String.prototype.charCodeAt = () => 777;
	return match[1].length + ":" + match[2].charCodeAt(0);
}
const originalCharCodeAt = String.prototype.charCodeAt;
check(
	"closed exec scalar consumers preserve length and charCodeAt",
	projectedScalars(/^(ab)(c)$/, "abc", false) === "2:99",
);
check(
	"closed exec scalar consumers resurrect after method mutation",
	projectedScalars(/^(ab)(c)$/, "abc", true) === "2:777",
);
String.prototype.charCodeAt = originalCharCodeAt;
check(
	"closed exec scalar consumers preserve empty capture charCodeAt",
	(() => {
		const match = /^()(c)$/.exec("c");
		const value = match[1].charCodeAt(0);
		return value !== value;
	})(),
);

function projectedUnmatchedScalar(regexp, value) {
	const match = regexp.exec(value);
	if (match === null) return false;
	return match[1].length;
}
check(
	"closed exec scalar consumers preserve unmatched property throws",
	throwsTypeError(() => projectedUnmatchedScalar(/^(a)?b$/, "b")),
);

function projectedNumber(regexp, value) {
	const match = regexp.exec(value);
	if (match === null) return "none";
	return Number(match[1]);
}
check(
	"closed exec number consumers parse capture spans",
	projectedNumber(/^(.*)$/, "  -12.5e1  ") === -125 &&
		projectedNumber(/^(.*)$/, "0x10") === 16 &&
		projectedNumber(/^(.*)$/, "Infinity") === Infinity &&
		Object.is(projectedNumber(/^(.*)$/, "-0"), -0) &&
		projectedNumber(/^(.*)$/, "") === 0 &&
		Number.isNaN(projectedNumber(/^(.*)$/, "nope")),
);
check(
	"closed exec number consumers preserve unmatched undefined",
	Number.isNaN(projectedNumber(/^(a)?b$/, "b")),
);

function projectedOptional(regexp, value) {
	const match = regexp.exec(value);
	if (match === null) return false;
	return match[1] === undefined;
}
check(
	"closed exec consumers preserve unmatched captures",
	projectedOptional(/^(a)?b$/, "b"),
);

function projectedUnconditional(regexp, value) {
	const match = regexp.exec(value);
	return match[1];
}
let projectedNoMatchThrew = false;
try {
	projectedUnconditional(/(z)/, "a");
} catch (error) {
	projectedNoMatchThrew = error instanceof TypeError;
}
check(
	"projected no-match preserves an unconditional property throw",
	projectedNoMatchThrew,
);

function projectedOutOfRange(regexp, value) {
	const match = regexp.exec(value);
	if (match === null) return "none";
	return match[37];
}
let inheritedCaptureGets = 0;
const inheritedCapture = {};
const reentrantLastIndex = /a/;
reentrantLastIndex.lastIndex = {
	valueOf() {
		Object.defineProperty(Array.prototype, "37", {
			configurable: true,
			get() {
				inheritedCaptureGets++;
				return inheritedCapture;
			},
		});
		return 0;
	},
};
check(
	"projected exec materializes out-of-range inherited indices",
	projectedOutOfRange(reentrantLastIndex, "a") === inheritedCapture &&
		inheritedCaptureGets === 1,
);
delete Array.prototype[37];

const manyCaptures = new RegExp(`^${"(a)".repeat(37)}$`);
check(
	"projected exec supports heap-backed capture buffers",
	projectedOutOfRange(manyCaptures, "a".repeat(37)) === "a",
);

function projectedFirst(regexp, value) {
	const match = regexp.exec(value);
	if (match === null) return "none";
	return match[1];
}
const projectedGlobal = /(a)/g;
projectedGlobal.lastIndex = 1;
check(
	"projected exec preserves global lastIndex updates",
	projectedFirst(projectedGlobal, "ba") === "a" && projectedGlobal.lastIndex === 2,
);
const projectedSticky = /(a)/y;
projectedSticky.lastIndex = 1;
check(
	"projected exec preserves sticky no-match resets",
	projectedFirst(projectedSticky, "bb") === "none" && projectedSticky.lastIndex === 0,
);

const projectedCustomExec = /(a)/;
let projectedCustomCalls = 0;
projectedCustomExec.exec = function () {
	projectedCustomCalls++;
	return { 1: "custom" };
};
check(
	"projected exec falls back for an own exec override",
	projectedFirst(projectedCustomExec, "a") === "custom" && projectedCustomCalls === 1,
);

let projectedInputCoercions = 0;
const projectedInputObject = {
	toString() {
		projectedInputCoercions++;
		return "a";
	},
};
check(
	"projected exec falls back for input coercion",
	projectedFirst(/(a)/, projectedInputObject) === "a" && projectedInputCoercions === 1,
);

const projectedLastIndexError = {};
const projectedThrowingLastIndex = /(a)/g;
projectedThrowingLastIndex.lastIndex = {
	valueOf() {
		throw projectedLastIndexError;
	},
};
let projectedCaughtLastIndexError = false;
try {
	projectedFirst(projectedThrowingLastIndex, "a");
} catch (error) {
	projectedCaughtLastIndexError = error === projectedLastIndexError;
}
check(
	"projected exec preserves lastIndex coercion exceptions",
	projectedCaughtLastIndexError,
);

const originalMatch = RegExp.prototype[Symbol.match];
let prototypeMatchCalls = 0;
RegExp.prototype[Symbol.match] = function (value) {
	prototypeMatchCalls++;
	return value + ":prototype";
};
check(
	"match observes a replaced RegExp prototype method",
	"subject".match(/subject/) === "subject:prototype" && prototypeMatchCalls === 1,
);
RegExp.prototype[Symbol.match] = originalMatch;

const capturedMatch = /subject/;
const mutatingSubject = {
	toString() {
		capturedMatch[Symbol.match] = () => "late replacement";
		return "subject";
	},
};
const capturedResult = String.prototype.match.call(mutatingSubject, capturedMatch);
check(
	"match captures the protocol method before subject coercion",
	capturedResult[0] === "subject" &&
		"subject".match(capturedMatch) === "late replacement",
);

function projectedMatchAllNumbers(value, regexp) {
	let total = 0;
	let count = 0;
	for (const match of value.matchAll(regexp)) {
		total += Number(match[1]);
		count++;
	}
	return total + ":" + count;
}
check(
	"closed matchAll capture spans parse through Number",
	projectedMatchAllNumbers("a12a3", /a(\d+)/g) === "15:2",
);
check(
	"closed matchAll capture spans preserve unmatched undefined",
	projectedMatchAllNumbers("aa", /a(\d)?/g) === "NaN:2",
);
check(
	"closed matchAll capture spans advance empty unicode matches",
	projectedMatchAllNumbers("😀", /()/gu) === "0:2",
);
const projectedMatchAllOriginal = /a(\d)/g;
projectedMatchAllOriginal.lastIndex = 2;
check(
	"closed matchAll projection leaves the original lastIndex unchanged",
	projectedMatchAllNumbers("a1a2", projectedMatchAllOriginal) === "2:1" &&
		projectedMatchAllOriginal.lastIndex === 2,
);

const manualIterator = "aba".matchAll(/a/g);
const manualFirst = manualIterator.next();
const manualSecond = manualIterator.next();
check(
	"manual RegExp iterator next returns distinct result objects",
	manualFirst !== manualSecond &&
		manualFirst.value.index === 0 &&
		manualSecond.value.index === 2,
);

const overriddenIterator = "aba".matchAll(/a/g);
const originalNext = overriddenIterator.next;
let overriddenNextCalls = 0;
overriddenIterator.next = function () {
	overriddenNextCalls++;
	return originalNext.call(this);
};
check(
	"RegExp iteration observes an overridden next method",
	[...overriddenIterator].length === 2 && overriddenNextCalls === 3,
);

const capturedNextIterator = "aba".matchAll(/a/g);
let capturedNextCount = 0;
for (const match of capturedNextIterator) {
	capturedNextCount += match.index;
	capturedNextIterator.next = () => ({ done: true });
}
check(
	"RegExp iteration keeps its initially captured next method",
	capturedNextCount === 2,
);

const savedPrototypeSearch = RegExp.prototype[Symbol.search];
const savedPrototypeExec = RegExp.prototype.exec;
RegExp.prototype.exec = function (value) {
	return { 0: "custom", index: value.length + 5, input: value, length: 1 };
};
check(
	"closed fixed RegExp literal search observes prototype exec mutation",
	fixedLiteralSearch("needle=value") === 17,
);
RegExp.prototype.exec = savedPrototypeExec;

RegExp.prototype[Symbol.search] = function () {
	return 41;
};
check(
	"closed fixed RegExp literal search observes protocol mutation",
	fixedLiteralSearch("needle=value") === 41,
);
RegExp.prototype[Symbol.search] = function () {
	throw new RangeError("custom search throw");
};
let fixedSearchCaught = false;
try {
	fixedLiteralSearch("needle=value");
} catch (error) {
	fixedSearchCaught =
		error instanceof RangeError && error.message === "custom search throw";
}
check(
	"closed fixed RegExp literal search preserves throwing protocol",
	fixedSearchCaught,
);
RegExp.prototype[Symbol.search] = savedPrototypeSearch;
check(
	"closed fixed RegExp literal search remains correct after protocol restore",
	fixedLiteralSearch("needle=value") === 0,
);

const savedStringSearch = String.prototype.search;
String.prototype.search = function () {
	return 43;
};
check(
	"closed fixed RegExp literal search observes method replacement",
	fixedLiteralSearch("needle=value") === 43,
);
String.prototype.search = savedStringSearch;

let lastIndexReads = 0;
const countedLastIndex = {
	valueOf() {
		lastIndexReads++;
		return 1;
	},
};
const countedSticky = /[a-c]/y;
countedSticky.lastIndex = countedLastIndex;
check(
	"replacement by a string converts a lastIndex object once",
	"abc".replace(countedSticky, "-") === "a-c" &&
		lastIndexReads === 1 &&
		countedSticky.lastIndex === 2,
);
const countedGlobal = /[a-c]/g;
countedGlobal.lastIndex = countedLastIndex;
check(
	"global match resets a lastIndex object without reading it",
	"abc".match(countedGlobal).join() === "a,b,c" &&
		lastIndexReads === 1 &&
		countedGlobal.lastIndex === 0,
);
const missedGlobals = [/q/g, /q|z/g, /q+/g].map((re) => {
	re.lastIndex = countedLastIndex;
	return re;
});
check(
	"a global search without a match resets lastIndex too",
	missedGlobals.every(
		(re) =>
			"abc".replace(re, "-") === "abc" &&
			re.lastIndex === 0 &&
			((re.lastIndex = 2), "abc".match(re) === null) &&
			re.lastIndex === 0,
	) && lastIndexReads === 1,
);
check(
	"replacement by a string expands its template",
	"a-b".replace(/(\w)-(\w)/, "$2$$$1$&$`$3") === "b$aa-b$3",
);
const frozenGlobal = Object.freeze(/a/g);
check(
	"global operations on a frozen RegExp throw",
	throwsTypeError(() => "abc".replace(frozenGlobal, "")) &&
		throwsTypeError(() => "abc".match(frozenGlobal)) &&
		throwsTypeError(() => "xyz".replace(frozenGlobal, "")),
);
const ownExec = /a/g;
let ownExecCalls = 0;
ownExec.exec = () => (ownExecCalls++ % 2 === 0 ? { 0: "b", index: 1, length: 1 } : null);
check(
	"global operations call an own exec",
	"abc".match(ownExec).join() === "b" &&
		"abc".replace(ownExec, "-") === "a-c" &&
		ownExecCalls === 4,
);
function moveLastIndex(target, value) {
	"use strict";
	target.lastIndex = value;
	return target.lastIndex;
}
const movedRules = [/a/y, /b/g, /c/];
const movedIndices = [];
for (let i = 0; i < 9; i++) movedIndices.push(moveLastIndex(movedRules[i % 3], i));
check(
	"one site sets lastIndex on several RegExps",
	movedIndices.join() === "0,1,2,3,4,5,6,7,8" &&
		movedRules.map((rule) => rule.lastIndex).join() === "6,7,8",
);
const lockedRule = /a/y;
Object.defineProperty(lockedRule, "lastIndex", { value: 3, writable: false });
const inheritingRule = Object.create(movedRules[0]);
const extendedRule = Object.assign(/a/y, { note: "extended" });
let trappedSets = 0;
const trappedRule = new Proxy(/a/y, {
	set(target, key, value) {
		trappedSets++;
		return Reflect.set(target, key, value);
	},
});
check(
	"a site warmed by RegExps leaves other receivers alone",
	throwsTypeError(() => moveLastIndex(lockedRule, 1)) &&
		lockedRule.lastIndex === 3 &&
		moveLastIndex(inheritingRule, 1) === 1 &&
		movedRules[0].lastIndex === 6 &&
		moveLastIndex(extendedRule, 2) === 2 &&
		extendedRule.note === "extended" &&
		moveLastIndex({ note: 0, lastIndex: 0 }, 4) === 4 &&
		moveLastIndex(trappedRule, 5) === 5 &&
		trappedSets === 1,
);
const kept = { toString: () => "1" };
moveLastIndex(movedRules[1], kept);
check("a RegExp keeps an object as its lastIndex", movedRules[1].lastIndex === kept);

const prototypeExec = RegExp.prototype.exec;
const remaining = "a1b2c3".matchAll(/[a-z](\d)/g);
const beforeReplacedExec = remaining.next().value;
let wholeMatchReads = 0;
RegExp.prototype.exec = function (subject) {
	const match = prototypeExec.call(this, subject);
	if (match !== null) {
		Object.defineProperty(match, 0, {
			get() {
				wholeMatchReads++;
				return "replaced";
			},
		});
	}
	return match;
};
const afterReplacedExec = remaining.next().value;
RegExp.prototype.exec = prototypeExec;
check(
	"a RegExp iterator calls an exec replaced between its steps",
	beforeReplacedExec[0] === "a1" &&
		wholeMatchReads === 1 &&
		afterReplacedExec[1] === "2" &&
		remaining.next().value[0] === "c3" &&
		remaining.next().done,
);

let passed = 0;
for (const [name, condition] of results) {
	if (condition) passed++;
	else console.log("FAIL: " + name);
}
console.log("RESULT " + passed + "/" + results.length);
