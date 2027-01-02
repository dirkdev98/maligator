const results = [];

function check(name, condition) {
	results.push([name, condition]);
}

function caught(fn) {
	try {
		fn();
	} catch (error) {
		return error;
	}
	return undefined;
}

const objects = [];
for (let i = 0; i < 100; i++) objects.push(new RegExp(["(a)", "(b)?"].join(""), "g"));

check("fresh objects keep distinct identity", objects[0] !== objects[1]);

const first = objects[0];
const second = objects[1];
first.lastIndex = 1;
second.lastIndex = 0;
const firstMatch = first.exec("zab");
const secondMatch = second.exec("a");
check(
	"shared patterns keep independent lastIndex",
	first.lastIndex === 3 && second.lastIndex === 1,
);
check(
	"shared patterns keep independent captures",
	firstMatch[0] === "ab" &&
		firstMatch[2] === "b" &&
		secondMatch[0] === "a" &&
		secondMatch[2] === undefined,
);

/(a)(b)(c)?/.exec("prefix-ab-suffix");
check(
	"legacy RegExp statics preserve the last successful match",
	RegExp.input === "prefix-ab-suffix" &&
		RegExp.lastMatch === "ab" &&
		RegExp.lastParen === "" &&
		RegExp.leftContext === "prefix-" &&
		RegExp.rightContext === "-suffix" &&
		RegExp.$1 === "a" &&
		RegExp.$2 === "b" &&
		RegExp.$3 === "",
);
RegExp.$_ = { toString: () => "assigned input" };
check("legacy RegExp input setter coerces its value", RegExp.input === "assigned input");
check(
	"assigning legacy RegExp input keeps the match-derived statics",
	RegExp.lastMatch === "ab" &&
		RegExp.leftContext === "prefix-" &&
		RegExp.rightContext === "-suffix" &&
		RegExp.$2 === "b",
);

/x(ā)|(y)/.test("Ā-yĂ");
check(
	"legacy RegExp statics follow test() on wide subjects",
	RegExp.input === "Ā-yĂ" &&
		RegExp.lastMatch === "y" &&
		RegExp.$1 === "" &&
		RegExp.$2 === "y" &&
		RegExp.$3 === "" &&
		RegExp.lastParen === "y" &&
		RegExp.leftContext === "Ā-" &&
		RegExp.rightContext === "Ă",
);
/(a)(b)(c)(d)(e)(f)(g)(h)(i)(j)/.exec("abcdefghij");
check(
	"legacy lastParen reads the pattern's last group past $9",
	RegExp.lastParen === "j" && RegExp["$+"] === "j" && RegExp.$9 === "i",
);
/x/.exec("x");
check("legacy lastParen is empty without groups", RegExp.lastParen === "");
/x(ā)|(y)/.test("Ā-yĂ");
/z/.test("no match");
check("a failed match leaves the legacy RegExp statics", RegExp.lastMatch === "y");

check(
	"different flags do not alias",
	!new RegExp("a").test("A") && new RegExp("a", "i").test("A"),
);

for (let round = 0; round < 3; round++) {
	const globalPattern = new RegExp(["(a)", "b"].join("/"), "g");
	const foldedPattern = new RegExp(["(a)", "b"].join("/"), ["i", "g"].join(""));
	const stickyPattern = new RegExp(["(a)", "b"].join("/"), "gy");
	check(
		"computed patterns keep distinct flags",
		!globalPattern.test("xA/B") &&
			foldedPattern.test("xA/B") &&
			!stickyPattern.test("xa/b"),
	);
	check(
		"computed patterns expose escaped source and canonical flags",
		foldedPattern.source === "(a)\\/b" &&
			globalPattern.flags === "g" &&
			foldedPattern.flags === "gi" &&
			stickyPattern.flags === "gy",
	);
	check(
		"cached computed matches update legacy statics",
		RegExp.input === "xA/B" && RegExp.lastMatch === "A/B" && RegExp.$1 === "A",
	);
}

let invalidCount = 0;
for (let i = 0; i < 2; i++) {
	try {
		new RegExp("(");
	} catch (error) {
		if (error instanceof SyntaxError) invalidCount++;
	}
}
check("invalid patterns still throw", invalidCount === 2);

let invalidComputedCount = 0;
for (let i = 0; i < 2; i++) {
	try {
		new RegExp(["bad", "("].join(""), "g");
	} catch (error) {
		if (error instanceof SyntaxError) invalidComputedCount++;
	}
}
check("invalid computed patterns throw on each construction", invalidComputedCount === 2);

// Each pattern comes from strings made here, so no two objects share a matcher by identity.
const unmatched = Array.from(
	{ length: 80 },
	(_, index) => new RegExp(["(?<item>", index, ")x"].join(""), index % 2 ? "g" : "gi"),
);
check(
	"patterns first matched long after they were made keep their own program and flags",
	unmatched.every((pattern, index) => {
		const other = index % 2 ? null : `${index}X`;
		return (
			pattern.exec(`-${index}x`).groups.item === String(index) &&
			pattern.lastIndex === String(index).length + 2 &&
			((pattern.lastIndex = 0), pattern.exec(`${index}X`)?.[0] ?? null) === other
		);
	}),
);

const reinitialized = new RegExp(["fir", "st"].join(""), "g");
const invalidSource = ["seco", "nd("].join("");
const refused = caught(() => reinitialized.compile(invalidSource));
check(
	"a refused compile keeps the pattern of a RegExp that never matched",
	refused instanceof SyntaxError &&
		refused.message.includes(invalidSource) &&
		reinitialized.test("the first") &&
		reinitialized.lastIndex === 9,
);
reinitialized.compile(["seco", "nd"].join(""), "i");
check(
	"compile replaces the matcher of the earlier pattern",
	reinitialized.test("SECOND") &&
		!reinitialized.test("first") &&
		reinitialized.flags === "i",
);

const fastRecord = /^level=([A-Z]+);user=([a-z]+)-([0-9]+);action=([a-z]+);/.exec(
	"level=INFO;user=alpha-17;action=read;tail",
);
check(
	"literal and range captures preserve exact ranges",
	fastRecord[0] === "level=INFO;user=alpha-17;action=read;" &&
		fastRecord[1] === "INFO" &&
		fastRecord[2] === "alpha" &&
		fastRecord[3] === "17" &&
		fastRecord[4] === "read",
);

const fastGlobal = /value=([0-9]+)/g;
const fastGlobalFirst = fastGlobal.exec("value=12;value=345");
const fastGlobalSecond = fastGlobal.exec("value=12;value=345");
const fastGlobalDone = fastGlobal.exec("value=12;value=345");
check(
	"literal and range plans preserve global lastIndex",
	fastGlobalFirst.index === 0 &&
		fastGlobalFirst[1] === "12" &&
		fastGlobalSecond.index === 9 &&
		fastGlobalSecond[1] === "345" &&
		fastGlobalDone === null &&
		fastGlobal.lastIndex === 0,
);

const fastSticky = /[a-z]+/y;
fastSticky.lastIndex = 1;
const fastStickyMatch = fastSticky.exec("0alpha");
fastSticky.lastIndex = 0;
const fastStickyMiss = fastSticky.exec("0alpha");
check(
	"range plans preserve sticky anchoring",
	fastStickyMatch[0] === "alpha" &&
		fastStickyMatch.index === 1 &&
		fastStickyMiss === null &&
		fastSticky.lastIndex === 0,
);

const fastIndices = /value=([0-9]+)/d.exec("prefix value=42 suffix");
check(
	"literal and range plans preserve match indices",
	fastIndices.indices[0][0] === 7 &&
		fastIndices.indices[0][1] === 15 &&
		fastIndices.indices[1][0] === 13 &&
		fastIndices.indices[1][1] === 15,
);

check(
	"backtracking-sensitive plans retain general semantics",
	/([a-z]+)a/.exec("za")[1] === "z",
);
check("negated classes retain general semantics", /[^-z]+/.exec("ABC")[0] === "ABC");

check(
	"canonical flags preserve specification order",
	new RegExp("a", "ymig").flags === "gimy",
);
check(
	"RegExp source reuses plain content and still escapes special content",
	new RegExp(["plain", "source", "123"].join("-")).source === "plain-source-123" &&
		new RegExp("a/b\nc\u2028d").source === "a\\/b\\nc\\u2028d",
);

const classSources = [
	["[^/]*", "", "[^/]*"],
	["[/]/", "", "[/]\\/"],
	["[[]/", "", "[[]\\/"],
	["[\\]/]/", "", "[\\]/]\\/"],
	["[[a-z]--[aeiou]]/", "v", "[[a-z]--[aeiou]]\\/"],
];
for (const [pattern, flags, expected] of classSources) {
	check(
		"RegExp source preserves character-class spelling: " + pattern,
		new RegExp(pattern, flags).source === expected,
	);
}

const canonicalMatchAll = /a/g;
canonicalMatchAll.lastIndex = 1;
const canonicalMatches = [..."baab".matchAll(canonicalMatchAll)];
check(
	"canonical matchAll copies but does not update the original lastIndex",
	canonicalMatches.length === 2 &&
		canonicalMatches[0].index === 1 &&
		canonicalMatches[1].index === 2 &&
		canonicalMatchAll.lastIndex === 1,
);

const interleavedSource = /(?<letter>[a-z])(\d)?/dgiu;
interleavedSource.exec("K1");
interleavedSource.lastIndex = 1;
const leftIterator = "x\u212a2b".matchAll(interleavedSource);
const rightIterator = "ya3C".matchAll(interleavedSource);
const leftFirst = leftIterator.next().value;
interleavedSource.exec("zQ7");
const rightFirst = rightIterator.next().value;
const leftSecond = leftIterator.next().value;
const rightSecond = rightIterator.next().value;
check(
	"matchAll clones keep independent captures and progress after the source executes",
	leftFirst[0] === "\u212a2" &&
		leftFirst.groups.letter === "\u212a" &&
		leftFirst.indices.groups.letter[0] === 1 &&
		leftFirst.indices.groups.letter[1] === 2 &&
		rightFirst[0] === "a3" &&
		leftSecond[0] === "b" &&
		leftSecond[2] === undefined &&
		rightSecond[0] === "C" &&
		leftSecond.index === 3 &&
		rightSecond.index === 3 &&
		leftIterator.next().done &&
		rightIterator.next().done &&
		interleavedSource.lastIndex === 3,
);

const customFlags = /a/g;
let customFlagsCalls = 0;
Object.defineProperty(customFlags, "flags", {
	configurable: true,
	get() {
		customFlagsCalls++;
		return "g";
	},
});
const customFlagsMatches = [..."aba".matchAll(customFlags)];
check(
	"matchAll observes an own flags getter",
	customFlagsCalls === 2 && customFlagsMatches.length === 2,
);

const flagsMarker = {};
const throwingFlags = /a/g;
let throwingFlagsSubjectCalls = 0;
Object.defineProperty(throwingFlags, "flags", {
	configurable: true,
	get() {
		throw flagsMarker;
	},
});
const throwingFlagsError = caught(() =>
	String.prototype.matchAll.call(
		{
			toString() {
				throwingFlagsSubjectCalls++;
				return "a";
			},
		},
		throwingFlags,
	),
);
check(
	"a throwing flags getter runs before subject coercion",
	throwingFlagsError === flagsMarker && throwingFlagsSubjectCalls === 0,
);

const customExec = /a/;
let customExecCalls = 0;
customExec.exec = function () {
	customExecCalls++;
	return { 0: "custom", index: 0, length: 1 };
};
check(
	"RegExp test observes an own exec method",
	customExec.test("miss") && customExecCalls === 1,
);

const ownMatchAll = /a/g;
const ownMatchAllResult = {};
let ownMatchAllCalls = 0;
ownMatchAll[Symbol.matchAll] = function (value) {
	ownMatchAllCalls++;
	return value === "subject" ? ownMatchAllResult : undefined;
};
check(
	"matchAll observes a symbol property in RegExp overflow storage",
	"subject".matchAll(ownMatchAll) === ownMatchAllResult && ownMatchAllCalls === 1,
);

const proxyTarget = /a/g;
let proxyMatchReads = 0;
let proxyFlagsReads = 0;
let proxyMatchAllCalls = 0;
const proxyRegExp = new Proxy(proxyTarget, {
	get(target, key, receiver) {
		if (key === Symbol.match) {
			proxyMatchReads++;
			return true;
		}
		if (key === "flags") {
			proxyFlagsReads++;
			return "g";
		}
		if (key === Symbol.matchAll) {
			return function (value) {
				proxyMatchAllCalls++;
				return RegExp.prototype[Symbol.matchAll].call(target, value);
			};
		}
		return Reflect.get(target, key, receiver);
	},
});
const proxyMatches = [..."aba".matchAll(proxyRegExp)];
check(
	"matchAll preserves proxy protocol traps",
	proxyMatchReads === 1 &&
		proxyFlagsReads === 1 &&
		proxyMatchAllCalls === 1 &&
		proxyMatches.length === 2,
);

const speciesRegExp = /a/g;
let speciesCalls = 0;
let speciesPattern;
let speciesFlags;
function MatchAllSpecies(pattern, flags) {
	speciesCalls++;
	speciesPattern = pattern;
	speciesFlags = flags;
	return new RegExp(pattern, flags);
}
speciesRegExp.constructor = { [Symbol.species]: MatchAllSpecies };
const speciesMatches = [..."aba".matchAll(speciesRegExp)];
check(
	"matchAll observes an own species constructor",
	speciesCalls === 1 &&
		speciesPattern === speciesRegExp &&
		speciesFlags === "g" &&
		speciesMatches.length === 2,
);

const convertedLastIndex = /a/g;
let lastIndexConversions = 0;
const convertedLastIndexValue = {
	valueOf() {
		lastIndexConversions++;
		return 1;
	},
};
convertedLastIndex.lastIndex = convertedLastIndexValue;
const convertedLastIndexMatches = [..."ba".matchAll(convertedLastIndex)];
check(
	"canonical matchAll preserves lastIndex conversion",
	lastIndexConversions === 1 &&
		convertedLastIndexMatches.length === 1 &&
		convertedLastIndexMatches[0].index === 1 &&
		convertedLastIndex.lastIndex === convertedLastIndexValue,
);

const lastIndexMarker = {};
const throwingLastIndex = /a/g;
throwingLastIndex.lastIndex = {
	valueOf() {
		throw lastIndexMarker;
	},
};
check(
	"canonical matchAll preserves throwing lastIndex conversion",
	caught(() => [..."a".matchAll(throwingLastIndex)]) === lastIndexMarker,
);

let subclassSpeciesCalls = 0;
class MatchAllRegExpSubclass extends RegExp {
	static get [Symbol.species]() {
		subclassSpeciesCalls++;
		return RegExp;
	}
}
const subclassRegExp = new MatchAllRegExpSubclass("a", "g");
const subclassMatches = [..."aba".matchAll(subclassRegExp)];
check(
	"matchAll preserves RegExp subclass species",
	subclassSpeciesCalls === 1 && subclassMatches.length === 2,
);

const customPrototype = Object.create(RegExp.prototype);
let prototypeFlagsCalls = 0;
Object.defineProperty(customPrototype, "flags", {
	configurable: true,
	get() {
		prototypeFlagsCalls++;
		return "g";
	},
});
const customPrototypeRegExp = /a/g;
Object.setPrototypeOf(customPrototypeRegExp, customPrototype);
const customPrototypeMatches = [..."aba".matchAll(customPrototypeRegExp)];
check(
	"matchAll observes a changed instance prototype",
	prototypeFlagsCalls === 2 && customPrototypeMatches.length === 2,
);

let accessorLastIndexCalls = 0;
const accessorLastIndexReceiver = {
	[Symbol.match]: true,
	constructor: RegExp,
	flags: "g",
	source: "a",
	get lastIndex() {
		accessorLastIndexCalls++;
		return 1;
	},
};
const accessorLastIndexMatches = [
	...RegExp.prototype[Symbol.matchAll].call(accessorLastIndexReceiver, "ba"),
];
check(
	"generic matchAll observes a lastIndex accessor",
	accessorLastIndexCalls === 1 &&
		accessorLastIndexMatches.length === 1 &&
		accessorLastIndexMatches[0].index === 1,
);

const accessorMarker = {};
const throwingAccessorReceiver = {
	[Symbol.match]: true,
	constructor: RegExp,
	flags: "g",
	source: "a",
	get lastIndex() {
		throw accessorMarker;
	},
};
check(
	"generic matchAll preserves a throwing lastIndex accessor",
	caught(() => RegExp.prototype[Symbol.matchAll].call(throwingAccessorReceiver, "a")) ===
		accessorMarker,
);

const nonExtensibleRegExp = /a/g;
Object.preventExtensions(nonExtensibleRegExp);
check(
	"matchAll preserves non-extensible RegExp behavior",
	[..."aba".matchAll(nonExtensibleRegExp)].length === 2,
);
const nonExtensibleExec = /a/g;
Object.preventExtensions(nonExtensibleExec);
check(
	"exact lastIndex writes remain valid on non-extensible RegExps",
	nonExtensibleExec.test("a") && nonExtensibleExec.lastIndex === 1,
);

const mutatingLastIndex = /a/g;
let mutatingLastIndexCoercions = 0;
const mutatingLastIndexValue = {
	valueOf() {
		mutatingLastIndexCoercions++;
		Object.defineProperty(mutatingLastIndex, "lastIndex", { writable: false });
		return 0;
	},
};
mutatingLastIndex.lastIndex = mutatingLastIndexValue;
const mutatingLastIndexError = caught(() => mutatingLastIndex.test("a"));
check(
	"lastIndex direct reads revalidate layout before the matching write",
	mutatingLastIndexCoercions === 1 &&
		mutatingLastIndexError instanceof TypeError &&
		mutatingLastIndex.lastIndex === mutatingLastIndexValue,
);

if (typeof ShadowRealm === "function") {
	const realmMatchAll = new ShadowRealm().evaluate(`() => {
		const regexp = /a/g;
		regexp.lastIndex = 1;
		const matches = [..."ba".matchAll(regexp)];
		return matches.length === 1 && matches[0].index === 1 && regexp.lastIndex === 1;
	}`);
	check("canonical matchAll uses its active realm", realmMatchAll() === true);
}

const locked = /a/g;
locked.lastIndex = 2;
const writableDescriptor = Object.getOwnPropertyDescriptor(locked, "lastIndex");
Object.defineProperty(locked, "lastIndex", { writable: false });
const lockedSet = Reflect.set(locked, "lastIndex", 7);
const lockedDescriptor = Object.getOwnPropertyDescriptor(locked, "lastIndex");
check(
	"lastIndex updates preserve descriptor state",
	writableDescriptor.value === 2 &&
		writableDescriptor.writable === true &&
		writableDescriptor.enumerable === false &&
		writableDescriptor.configurable === false &&
		lockedSet === false &&
		lockedDescriptor.value === 2 &&
		lockedDescriptor.writable === false &&
		lockedDescriptor.enumerable === false &&
		lockedDescriptor.configurable === false,
);

const shaped = /a/g;
shaped.extra = 1;
let incompatibleLastIndex = false;
try {
	Object.defineProperty(shaped, "lastIndex", {
		value: 1,
		writable: true,
		enumerable: true,
		configurable: true,
	});
} catch (error) {
	incompatibleLastIndex = error instanceof TypeError;
}
check(
	"lastIndex keeps non-default own-property semantics",
	Reflect.ownKeys(shaped)[0] === "lastIndex" &&
		Object.keys(shaped).join(",") === "extra" &&
		Reflect.deleteProperty(shaped, "lastIndex") === false &&
		incompatibleLastIndex &&
		shaped.lastIndex === 0,
);

const evictionSurvivor = /keep(\d)/g;
const evictionKeys = {};
for (let i = 0; i < 300; i++) evictionKeys[`evict${i}x`] = i;
const evictors = Object.keys(evictionKeys).map((key) => new RegExp(key));
const evictorsMatch = evictors.every((pattern, i) => pattern.test(`evict${i}x`));
check(
	"a literal keeps matching while hundreds of other patterns are templated",
	evictorsMatch &&
		evictionSurvivor.exec("a keep7")[1] === "7" &&
		/keep(\d)/g.test("keep1"),
);

const survivorPattern = ["keep", "(\\d)"].join("-");
new RegExp(survivorPattern, "g");
const computedSurvivor = new RegExp(survivorPattern, "g");
let computedMatches = true;
for (let i = 0; i < 80; i++) {
	const pattern = new RegExp(["item", i, "x"].join("-"));
	computedMatches &&= pattern.test(`item-${i}-x`);
}
check(
	"computed patterns keep matching across many distinct constructions",
	computedMatches &&
		computedSurvivor.exec("keep-7")?.[1] === "7" &&
		new RegExp(["keep", "(\\d)"].join("-"), "g").test("keep-8"),
);

const builtPattern = (...parts) => parts.join("");
const longAlternatives = Array.from({ length: 200 }, (_, index) => `word${index}`);
check(
	"a long computed pattern matches the same at every construction",
	[0, 1, 2, 3].every((round) => {
		const pattern = new RegExp(builtPattern("^(?:", longAlternatives.join("|"), ")$"));
		return pattern.test(`word${round}`) && !pattern.test(`word${round}x`);
	}),
);
check(
	"computed patterns with the same text keep the flags of each construction",
	[0, 1, 2].every(() => {
		const orders = ["gi", "ig", "g", "i", "", "giy"].map(
			(flags) => new RegExp(builtPattern("fla", "gged"), builtPattern(flags, "")),
		);
		return (
			orders.map((pattern) => pattern.flags).join() === "gi,gi,g,i,,giy" &&
			orders.map((pattern) => pattern.test("FLAGGED")).join() ===
				"true,true,false,true,false,true" &&
			orders.map((pattern) => pattern.lastIndex).join() === "7,7,0,0,0,7"
		);
	}),
);
check(
	"computed patterns that differ in one code unit stay apart",
	[0, 1, 2].every(() =>
		["\u00e9", "\u01e9", "e"].every((unit, index, units) =>
			units.every(
				(other) =>
					new RegExp(builtPattern("caf", unit)).test(`caf${other}`) === (other === unit),
			),
		),
	),
);
const longText = Array.from({ length: 90 }, (_, index) => index.toString(36)).join("");
check(
	"long computed patterns that differ in one code unit stay apart",
	[0, 1, 2].every(() =>
		[3, 30, 110, 140].every((at) => {
			const text = longText.slice(0, at) + "Z" + longText.slice(at + 1);
			return [builtPattern("^", text, "$"), "^" + text + "$"].every((source) => {
				const pattern = new RegExp(source);
				return pattern.test(text) && !pattern.test(longText) && pattern.source === source;
			});
		}),
	),
);
check(
	"invalid flags are reported before an invalid computed pattern",
	[0, 1, 2].every(
		() =>
			caught(
				() => new RegExp(builtPattern("bad", "["), builtPattern("g", "g")),
			) instanceof SyntaxError &&
			caught(
				() => new RegExp(builtPattern("bad", "["), builtPattern("g", "g")),
			).message.includes("flags"),
	),
);

const recompiled = /old/;
recompiled.compile("new(\\d)", "g");
check(
	"compile replaces a literal's matcher without touching the literal's other objects",
	recompiled.exec("new5")[1] === "5" && recompiled.lastIndex === 4 && /old/.test("old"),
);

const splitReceiver = /(-)?\s*,\s*/g;
splitReceiver.lastIndex = 3;
const splitCases = [
	"a , b,-c ,d".split(splitReceiver),
	"a,b,c,d".split(/,/, 2),
	"abc".split(/(?:)/),
	"abc".split(/x*/),
	"".split(/x/),
	"".split(/x*/),
	",a,,b,".split(/,/),
	"\u0100x,y".split(/,/),
	("ab" + ",cd").split(/,/y),
	"a1b22c".split(/(\d)(\d)?/),
];
check(
	"split follows the sticky splitter algorithm without touching the receiver",
	JSON.stringify(splitCases) ===
		'[["a",null,"b",null,"-c",null,"d"],["a","b"],["a","b","c"],["a","b","c"],[""],[],["","a","","b",""],["\u0100x","y"],["ab","cd"],["a","1",null,"b","2","2","c"]]' &&
		splitReceiver.lastIndex === 3 &&
		RegExp.lastMatch === "22" &&
		RegExp.$1 === "2",
);

const splitFields = ["one", "two", "three", "four", "five", "six", "seven", "eight"];
const splitText = splitFields.join(",") + ",end";
const expectedCaptures = splitFields
	.flatMap((field) => [field, ",", undefined])
	.concat("end");
check(
	"capture limits preserve every preceding field and unmatched capture",
	[...expectedCaptures.keys(), undefined].every((limit) => {
		const pieces = splitText.split(/(,)(x)?/, limit);
		const expected = expectedCaptures.slice(0, limit);
		return (
			pieces.length === expected.length &&
			expected.every(
				(value, index) => Object.hasOwn(pieces, index) && pieces[index] === value,
			)
		);
	}),
);

const globalDigits = /\d*/g;
globalDigits.lastIndex = 4;
const globalMatched = "a12b3".match(globalDigits);
const afterGlobalMatch = [globalDigits.lastIndex, RegExp.lastMatch];
const searchGlobal = /\d/g;
searchGlobal.lastIndex = 5;
const searchSticky = /\d/y;
searchSticky.lastIndex = -0;
const searched = [
	"ab1".search(searchGlobal),
	searchGlobal.lastIndex,
	"1ab".search(searchSticky),
	"ab1".search(searchSticky),
	Object.is(searchSticky.lastIndex, -0),
];
const firstOnly = "x7y8".match(/(\d)/);
check(
	"match and search keep lastIndex, empty matches, and legacy statics",
	JSON.stringify([
		globalMatched,
		afterGlobalMatch,
		searched,
		[firstOnly[0], firstOnly[1], firstOnly.index, firstOnly.input],
		"none".match(/\d/g),
	]) === '[["","12","","3",""],[0,""],[2,5,0,-1,true],["7","7",1,"x7y8"],null]',
);

const replacerSeen = [];
const replacerRegExp = /(\d)(x)?/g;
const replacedByFunction = "a1b2x3".replace(
	replacerRegExp,
	(match, digit, x, offset, whole) => {
		replacerSeen.push([match, digit, x === undefined ? "u" : x, offset, whole.length]);
		replacerRegExp.lastIndex = 0;
		/z(z)/.test("zz");
		return `<${digit}>`;
	},
);
const replacedOnce = "k9k9".replace(/k(\d)/, (match, digit) => digit + digit);
check(
	"replace calls back with every collected match before reading new state",
	JSON.stringify([
		replacedByFunction,
		replacerSeen,
		replacedOnce,
		RegExp.lastMatch,
		RegExp.$1,
		replacerRegExp.lastIndex,
	]) ===
		'["a<1>b<2><3>",[["1","1","u",1,6],["2x","2","x",3,6],["3","3","u",5,6]],"99k9","k9","9",0]',
);

const templateGlobal = /(\d)/g;
templateGlobal.lastIndex = 2;
const wideGroups = new RegExp("(x)?".repeat(32) + "(y)", "g");
const collected = [
	"a1b2".replace(templateGlobal, "[$1]"),
	templateGlobal.lastIndex,
	RegExp.lastMatch,
	RegExp.leftContext,
	"aab".replace(/a/gy, "-"),
	"aba".replace(/a/gy, "-"),
	"\u{1F600}x".replace(/(?:)/gu, "-"),
	"ayby".replace(wideGroups, "[$33]"),
	RegExp.lastMatch,
	RegExp.$9,
	["utf-8", "ISO-8859-1:1987", "cp:12"].map((name) =>
		name.toLowerCase().replace(/:\d{4}$|[^0-9a-z]/g, ""),
	),
	"x-1".match(/:\d{4}$|[^0-9a-z]/g),
	RegExp.lastMatch,
];
check(
	"global replace and match leave the final exec's lastIndex and legacy statics",
	JSON.stringify(collected) ===
		'["a[1]b[2]",0,"2","a1b","--b","-ba","-\u{1F600}-x-","a[y]b[y]","y","",["utf8","iso88591","cp12"],["-"],"-"]',
);

const coercedTest = /b/;
let lastIndexReads = 0;
coercedTest.lastIndex = {
	valueOf() {
		lastIndexReads++;
		return 5;
	},
};
const wideTest = new RegExp("(x)?".repeat(32) + "(y)");
const testResults = [
	coercedTest.test("abc"),
	lastIndexReads,
	typeof coercedTest.lastIndex,
	/c(d)?/.test("acd"),
	RegExp.$1,
	/q/.test("acd"),
	RegExp.lastMatch,
	wideTest.test("zy"),
	RegExp.lastMatch,
	RegExp.leftContext,
];
check(
	"test() reads lastIndex and records the legacy statics without g or y",
	JSON.stringify(testResults) === '[true,1,"object",true,"d",false,"cd",true,"y","z"]',
);

const literalReplacements = [
	"x".repeat(300).replace(/x/g, ""),
	"ab".repeat(200).replace(/a/g, "c") === "cb".repeat(200),
	"aéb".replace(/é/g, "Ā"),
	"q%5Bz%5d".replace(/%5B/gi, "[").replace(/%5D/gi, "]"),
	RegExp.lastMatch,
	RegExp.rightContext,
];
check(
	"literal replacements of every result length keep the subject between matches",
	JSON.stringify(literalReplacements) === '["",true,"aĀb","q[z]","%5d",""]',
);

const originalPrototypeFlags = Object.getOwnPropertyDescriptor(RegExp.prototype, "flags");
let replacedPrototypeFlagsCalls = 0;
Object.defineProperty(RegExp.prototype, "flags", {
	configurable: true,
	get() {
		replacedPrototypeFlagsCalls++;
		return "g";
	},
});
const replacedPrototypeFlagsMatches = [..."aba".matchAll(/a/g)];
check(
	"matchAll observes a replaced prototype flags getter",
	replacedPrototypeFlagsCalls === 2 && replacedPrototypeFlagsMatches.length === 2,
);
Object.defineProperty(RegExp.prototype, "flags", originalPrototypeFlags);

const originalPrototypeExec = RegExp.prototype.exec;
let replacedPrototypeExecCalls = 0;
RegExp.prototype.exec = function (value) {
	replacedPrototypeExecCalls++;
	return originalPrototypeExec.call(this, value);
};
const replacedPrototypeExecMatches = [..."aba".matchAll(/a/g)];
check(
	"matchAll observes a replaced prototype exec method",
	replacedPrototypeExecCalls === 3 && replacedPrototypeExecMatches.length === 2,
);
RegExp.prototype.exec = originalPrototypeExec;

// A global exec loop resumes one match iterator; any other start restarts the search.
function execAll(pattern, subject) {
	const found = [];
	pattern.lastIndex = 0;
	let match;
	while ((match = pattern.exec(subject)) !== null) {
		found.push(`${match.index}:${match[0]}`);
		if (match[0] === "") pattern.lastIndex++;
	}
	return found.join(",");
}
const continuationSubject = "id-12:x=ab;id-7:y=c;;id-301:z=def;";
const tokenPattern = /([a-z]+)-(\d+):([a-z]+)=([^;]+);?/g;
check(
	"exec loop continues from each match end",
	execAll(tokenPattern, continuationSubject) ===
		"0:id-12:x=ab;,11:id-7:y=c;,21:id-301:z=def;",
);
tokenPattern.lastIndex = 0;
tokenPattern.exec(continuationSubject);
tokenPattern.lastIndex = 0;
check(
	"exec restarts after lastIndex rewinds",
	tokenPattern.exec(continuationSubject)[2] === "12",
);
tokenPattern.lastIndex = 13;
check(
	"exec restarts after lastIndex jumps",
	tokenPattern.exec(continuationSubject)[2] === "301",
);
check(
	"exec does not step past an empty match itself",
	execAll(/b*/g, "abba") === "0:,1:bb,3:,4:",
);
const alternating = /\d+/g;
const interleaved = [];
for (let round = 0; round < 3; round++) {
	const saved = alternating.lastIndex;
	interleaved.push(alternating.exec("a1b22c333")?.[0]);
	const leftIndex = alternating.lastIndex;
	alternating.lastIndex = saved;
	interleaved.push(alternating.exec("x9y88")?.[0]);
	alternating.lastIndex = leftIndex;
}
check("exec alternates between two subjects", interleaved.join(",") === "1,9,22,88,333,");
check(
	"resumed exec keeps lookbehind context",
	execAll(/(?<=-)\d+/g, continuationSubject) === "3:12,14:7,24:301",
);
// A slice of two-byte text stays UTF-16 even when its own units are ASCII.
const wideSubject = ("\u0100" + continuationSubject).slice(1);
check(
	"exec loop continues over two-byte ASCII text",
	execAll(tokenPattern, wideSubject) === execAll(tokenPattern, continuationSubject) &&
		execAll(tokenPattern, wideSubject) === "0:id-12:x=ab;,11:id-7:y=c;,21:id-301:z=def;",
);
const sticky = /\d+;?/y;
const stickyFound = [];
let stickyMatch;
while ((stickyMatch = sticky.exec("12;345;x6")) !== null)
	stickyFound.push(stickyMatch[0]);
check(
	"sticky exec stops at the first gap",
	stickyFound.join(",") === "12;,345;" && sticky.lastIndex === 0,
);

function literal() {
	return /lit(e)ral/gi;
}
const literals = [literal(), literal()];
literals[0].lastIndex = 4;
const literalMatch = literals[0].exec("xLITERAL LITERAL");
check(
	"each literal evaluation creates its own object",
	literals[0] !== literals[1] &&
		literals[1].lastIndex === 0 &&
		literalMatch.index === 9 &&
		literalMatch[1] === "E" &&
		literals[0].source === "lit(e)ral" &&
		literals[0].flags === "gi" &&
		Object.getPrototypeOf(literals[1]) === RegExp.prototype,
);

for (const [left, right] of [
	["\u0277", "\ua7dd"],
	["\u{1df40}", "\u{1df41}"],
	["\u00df", "\u{1df95}"],
]) {
	for (const flags of ["iu", "iv"]) {
		for (const pattern of [left, `[${left}]`]) {
			check(
				`Unicode 18 ${flags} folding for ${left}`,
				new RegExp(`^(?:${pattern})+$`, flags).test(left + right),
			);
		}
	}
}
check("Unicode 18 legacy BMP folding", new RegExp("\ua7dd", "i").test("\u0277"));
check(
	"legacy folding keeps supplementary code units distinct",
	!new RegExp("\u{1df40}", "i").test("\u{1df41}"),
);
check(
	"Unicode 18 script and casing properties agree",
	new RegExp("^[\\p{Script=Latin}&&\\p{Cased}]+$", "v").test(
		"\u0277\ua7dd\u{1df40}\u{1df41}\u{1df95}",
	),
);

let passed = 0;
for (const [name, condition] of results) {
	if (condition) passed++;
	else console.log("FAIL: " + name);
}
console.log("RESULT " + passed + "/" + results.length);
