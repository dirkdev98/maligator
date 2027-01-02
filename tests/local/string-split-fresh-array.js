let passed = 0;
let total = 0;

function check(name, condition) {
	total++;
	if (condition) {
		passed++;
	} else {
		console.log("FAIL: " + name);
	}
}

function throwsTypeError(callback) {
	try {
		callback();
	} catch (error) {
		return error instanceof TypeError;
	}
	return false;
}

let inheritedSetterCalls = 0;
let setterResult;
Object.defineProperty(Array.prototype, "0", {
	configurable: true,
	set() {
		inheritedSetterCalls++;
	},
});
setterResult = "left,right".split(",");
delete Array.prototype[0];
check(
	"split creates index zero without invoking an inherited setter",
	inheritedSetterCalls === 0 &&
		setterResult.length === 2 &&
		setterResult[0] === "left" &&
		setterResult[1] === "right" &&
		Object.hasOwn(setterResult, 0),
);

let nonWritableResult;
Object.defineProperty(Array.prototype, "1", {
	configurable: true,
	writable: false,
	value: "inherited",
});
nonWritableResult = "a,b,c".split(",");
delete Array.prototype[1];
check(
	"split creates own elements over inherited non-writable data",
	nonWritableResult.length === 3 &&
		nonWritableResult[1] === "b" &&
		Object.hasOwn(nonWritableResult, 1),
);

const descriptorResult = "alpha,beta".split(",");
const descriptor = Object.getOwnPropertyDescriptor(descriptorResult, "0");
const independentResult = "alpha,beta".split(",");
check(
	"split returns a distinct intrinsic ordinary Array",
	Array.isArray(descriptorResult) &&
		Object.getPrototypeOf(descriptorResult) === Array.prototype &&
		descriptorResult !== independentResult,
);
check(
	"split elements have CreateDataProperty attributes",
	descriptor !== undefined &&
		descriptor.value === "alpha" &&
		descriptor.writable === true &&
		descriptor.enumerable === true &&
		descriptor.configurable === true &&
		descriptorResult.length === 2,
);

check(
	"undefined separator keeps the receiver",
	"abc".split(undefined).join("|") === "abc",
);
check("omitted separator keeps the receiver", "abc".split().join("|") === "abc");
check("undefined separator respects zero limit", "abc".split(undefined, 0).length === 0);
check(
	"undefined separator respects one limit",
	"abc".split(undefined, 1).join("|") === "abc",
);
check("zero limit is empty", "a,b".split(",", 0).length === 0);
check("one limit stops after one segment", "a,b,c".split(",", 1).join("|") === "a");
check("finite limit stops exactly", "a,b,c".split(",", 2).join("|") === "a|b");
check(
	"limit equal to result count keeps the tail",
	"a,b,".split(",", 3).join("|") === "a|b|",
);
check(
	"limit above result count keeps the tail",
	"a,b,".split(",", 4).join("|") === "a|b|",
);
check(
	"wrapped negative limit is effectively unbounded",
	"a,b".split(",", -1).length === 2,
);
check("infinite limit converts to zero", "a,b".split(",", Infinity).length === 0);
check("2^32 limit converts to zero", "a,b".split(",", 4294967296).length === 0);
check(
	"2^32 plus one limit converts to one",
	"a,b".split(",", 4294967297).join("|") === "a",
);
check("empty separator splits code units", "abc".split("").join("|") === "a|b|c");
check("empty separator respects zero limit", "abc".split("", 0).length === 0);
check("empty separator respects one limit", "abc".split("", 1).join("|") === "a");
check("empty separator respects interior limit", "abc".split("", 2).join("|") === "a|b");
check("empty separator accepts exact limit", "abc".split("", 3).join("|") === "a|b|c");
check("empty separator caps at source length", "abc".split("", 4).join("|") === "a|b|c");
check("empty source with empty separator is empty", "".split("").length === 0);
const emptySource = "".split(",");
check(
	"empty source with non-empty separator has one segment",
	emptySource.length === 1 && emptySource[0] === "",
);
check(
	"one-unit separator preserves exact adjacent limit boundaries",
	",a,,".split(",", 3).join("|") === "|a|" &&
		",a,,".split(",", 4).join("|") === "|a||" &&
		",a,,".split(",", 5).join("|") === "|a||",
);
check(
	"short Latin-1 splits preserve all separators through the inline string boundary",
	"é".repeat(16).split("é").length === 17 &&
		"é"
			.repeat(16)
			.split("é", 16)
			.every((part) => part === "") &&
		"é".repeat(17).split("é").length === 18,
);
check(
	"an absent wide separator preserves an entire short Latin-1 subject",
	"café".split("Ω", 1).join("|") === "café",
);
check(
	"multi-unit adjacent and trailing separators are preserved",
	"a--b----".split("--").join("|") === "a|b||",
);
check(
	"separator longer than the source leaves one segment",
	"a".split("long separator").join("|") === "a",
);
check(
	"multi-unit separator respects every trailing boundary",
	"a--b----".split("--", 1).join("|") === "a" &&
		"a--b----".split("--", 2).join("|") === "a|b" &&
		"a--b----".split("--", 3).join("|") === "a|b|" &&
		"a--b----".split("--", 4).join("|") === "a|b||" &&
		"a--b----".split("--", 5).join("|") === "a|b||",
);
check(
	"leading adjacent and trailing separators are preserved",
	",a,,b,".split(",").join("|") === "|a||b|",
);

const surrogateParts = "\ud83d\ude00".split("");
check(
	"empty separator splits a surrogate pair into UTF-16 code units",
	surrogateParts.length === 2 &&
		surrogateParts[0].charCodeAt(0) === 0xd83d &&
		surrogateParts[1].charCodeAt(0) === 0xde00,
);
check(
	"multi-unit separator can contain a surrogate pair",
	"a\ud83d\ude00b\ud83d\ude00".split("\ud83d\ude00").join("|") === "a|b|",
);
check(
	"multi-unit search compares exact UTF-16 units after a start offset",
	"\ud83dA\ude00\ud83dA".indexOf("\ud83dA", 1) === 3 &&
		"abaacaba".includes("ab", 1) &&
		"abaacaba".indexOf("ab", 1) === 5 &&
		"axcabc".indexOf("abc") === 3,
);
check(
	"one-unit searches preserve word-block boundaries and UTF-16 units",
	"0123456789".indexOf("3") === 3 &&
		"0123456789".indexOf("4") === 4 &&
		"0123456789".indexOf("9") === 9 &&
		"0123456789".indexOf("x") === -1 &&
		"ab\u03a9cd\u03a9".includes("\u03a9", 3) &&
		"\ud83dA\ude00\ud83d".indexOf("\ud83d", 1) === 3 &&
		"01230123".lastIndexOf("0", 6) === 4 &&
		"01230123".lastIndexOf("3", 6) === 3 &&
		"01230123".lastIndexOf("x", 6) === -1 &&
		"ab\u03a9cd\u03a9".lastIndexOf("\u03a9") === 5,
);
check(
	"multi-unit search and split preserve embedded NUL",
	"xxa\0bxx".indexOf("a\0b") === 2 && "a\0ba\0b".split("a\0b").join("|") === "||",
);
check(
	"overlapping candidates remain eligible while split matches stay non-overlapping",
	"aaa".indexOf("aa", 1) === 1 && "aaaaa".split("aa").join("|") === "||a",
);
check(
	"empty search needles still match at clamped start offsets",
	"abc".indexOf("", 2) === 2 && "abc".indexOf("", 99) === 3 && "abc".includes("", 99),
);
check(
	"one-unit surrogate separator matches exact UTF-16 code units",
	"\ud83dx\ud83d".split("\ud83d").join("|") === "|x|",
);
check(
	"empty separator limit can cut between a surrogate pair",
	"\ud83d\ude00x".split("", 1)[0].charCodeAt(0) === 0xd83d &&
		"\ud83d\ude00x".split("", 2)[1].charCodeAt(0) === 0xde00,
);

const exactOneUnitPlan = ("x,".repeat(64) + "tail").split(",");
const overflowOneUnitPlan = ("x,".repeat(65) + "tail").split(",");
check(
	"one-unit split preserves the exact planner boundary and overflow",
	exactOneUnitPlan.length === 65 &&
		exactOneUnitPlan[63] === "x" &&
		exactOneUnitPlan[64] === "tail" &&
		overflowOneUnitPlan.length === 66 &&
		overflowOneUnitPlan[64] === "x" &&
		overflowOneUnitPlan[65] === "tail",
);

const exactMultiUnitPlan = ("x--".repeat(64) + "tail").split("--");
const overflowMultiUnitPlan = ("x--".repeat(65) + "tail").split("--");
check(
	"multi-unit split preserves the exact planner boundary and overflow",
	exactMultiUnitPlan.length === 65 &&
		exactMultiUnitPlan[63] === "x" &&
		exactMultiUnitPlan[64] === "tail" &&
		overflowMultiUnitPlan.length === 66 &&
		overflowMultiUnitPlan[64] === "x" &&
		overflowMultiUnitPlan[65] === "tail",
);

const largeResult = ("item,".repeat(8192) + "last").split(",");
check(
	"large split results retain every dense element and length",
	largeResult.length === 8193 &&
		largeResult[0] === "item" &&
		largeResult[4096] === "item" &&
		largeResult[8192] === "last" &&
		Object.keys(largeResult).length === 8193,
);

const largeCodeUnitResult = "\ud83d\ude00".repeat(2048).split("");
check(
	"large empty-separator result retains every UTF-16 code unit",
	largeCodeUnitResult.length === 4096 &&
		largeCodeUnitResult[0].charCodeAt(0) === 0xd83d &&
		largeCodeUnitResult[2047].charCodeAt(0) === 0xde00 &&
		largeCodeUnitResult[4095].charCodeAt(0) === 0xde00,
);

let order = "";
const orderedReceiver = {
	toString() {
		order += "receiver,";
		return "a,b,c";
	},
};
const orderedSeparator = {
	get [Symbol.split]() {
		order += "split-get,";
		return undefined;
	},
	toString() {
		order += "separator,";
		return ",";
	},
};
const orderedLimit = {
	valueOf() {
		order += "limit,";
		return 2;
	},
};
const orderedResult = String.prototype.split.call(
	orderedReceiver,
	orderedSeparator,
	orderedLimit,
);
check(
	"split protocol and coercions use exact fallback order",
	order === "split-get,receiver,limit,separator," && orderedResult.join("|") === "a|b",
);

let nullSeparatorLookup = 0;
const nullSeparator = {};
Object.defineProperty(nullSeparator, Symbol.split, {
	get() {
		nullSeparatorLookup++;
		return undefined;
	},
});
check(
	"RequireObjectCoercible precedes separator protocol lookup",
	throwsTypeError(() => String.prototype.split.call(null, nullSeparator)) &&
		nullSeparatorLookup === 0,
);

let zeroOrder = "";
const zeroLimit = {
	valueOf() {
		zeroOrder += "limit,";
		return 0;
	},
};
const zeroSeparator = {
	toString() {
		zeroOrder += "separator,";
		return ",";
	},
};
const zeroResult = "a,b".split(zeroSeparator, zeroLimit);
check(
	"separator coercion occurs after limit coercion even for zero limit",
	zeroOrder === "limit,separator," && zeroResult.length === 0,
);

let primitiveSplitLookup = 0;
Object.defineProperty(String.prototype, Symbol.split, {
	configurable: true,
	get() {
		primitiveSplitLookup++;
		throw new Error("primitive Symbol.split getter called");
	},
});
const primitiveResult = "a,b".split(",");
delete String.prototype[Symbol.split];
check(
	"primitive separators skip Symbol.split lookup",
	primitiveSplitLookup === 0 && primitiveResult.join("|") === "a|b",
);

const customResult = {};
let customThis;
let customSubject;
let customLimit;
const customSeparator = {
	[Symbol.split](subject, limit) {
		customThis = this;
		customSubject = subject;
		customLimit = limit;
		return customResult;
	},
};
const customSubjectObject = {
	toString() {
		throw new Error("custom split coerced subject");
	},
};
check(
	"custom Symbol.split remains generic and receives original values",
	String.prototype.split.call(customSubjectObject, customSeparator, 7) === customResult &&
		customThis === customSeparator &&
		customSubject === customSubjectObject &&
		customLimit === 7,
);

const proxyResult = {};
let proxyGets = 0;
const proxySeparator = new Proxy(
	{
		[Symbol.split]() {
			return proxyResult;
		},
	},
	{
		get(target, key) {
			if (key === Symbol.split) proxyGets++;
			return Reflect.get(target, key);
		},
	},
);
check(
	"proxy separator protocol lookup remains generic",
	"subject".split(proxySeparator) === proxyResult && proxyGets === 1,
);
check(
	"RegExp split remains on the RegExp protocol path",
	"a1b22c".split(/[0-9]+/).join("|") === "a|b|c",
);

const manyFields = Array.from({ length: 200 }, (_, i) => `field-${i}`).join(",");
const manyPairs = Array.from({ length: 150 }, (_, i) => `v${i}`).join("::");
const ropeFields = Array.from({ length: 90 }, (_, i) => "r" + i).reduce(
	(a, b) => a + "," + b,
);
const wideFields = Array.from({ length: 100 }, (_, i) => `\u0101${i}`).join(",");
let projectedLength = 0;
for (let i = 0; i < 3; i++) {
	projectedLength +=
		manyFields.split(",")[120 + i].length + manyPairs.split("::")[140].length;
}
check(
	"splits past the planned matches keep fields, limits, and projections",
	JSON.stringify([
		manyFields.split(",").length,
		manyFields.split(",")[150],
		manyFields.split(",", 100).length,
		manyFields.split(",", 100)[99],
		manyPairs.split("::").length,
		manyPairs.split("::")[149],
		manyPairs.split("::", 70)[69],
		ropeFields.split(",").length,
		ropeFields.split(",")[89],
		wideFields.split(",").length,
		wideFields.split(",")[99],
		(manyFields + ",").split(",").length,
		manyFields.split(",field-1").length,
		projectedLength,
	]) ===
		'[200,"field-150",100,"field-99",150,"v149","v69",90,"r89",100,"\u010199",201,112,39]',
);

let churnChecksum = 0;
for (let i = 0; i < 400; i++) {
	const parts = ("a,b,c,d,e,f,g,h," + i).split(",");
	churnChecksum += parts.length + parts[8].length;
}
check("repeated split results survive collector activity", churnChecksum === 4690);

console.log("string-split-fresh-array PASS " + passed + "/" + total);
