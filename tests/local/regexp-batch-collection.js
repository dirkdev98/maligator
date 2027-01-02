const observations = [];
const collect = globalThis.__mal_collect_garbage ?? globalThis.gc ?? (() => {});

function replace(source, pattern, replacement) {
	pattern.lastIndex = 17;
	const output = source.replace(pattern, replacement);
	observations.push([output, pattern.lastIndex, RegExp.lastMatch, RegExp.$1, RegExp.$2]);
	collect();
	return output;
}

const many = Array.from({ length: 80 }, (_, index) => `oak=${index}`).join(";");
for (const source of [many, `Σ;${many};😀`, "", "without numbers", "0;1;22;333"]) {
	replace(source, /([a-z]+)=(\d+)/g, "$2:$1");
	replace(source, /\d+/g, "#");
	replace(source, /\d*/g, "|");
	replace(source, /(?<tree>[a-z]+)=(?<amount>\d+)/g, "$<amount>:$<tree>");
	replace(source, /(?:oak|elm)=(\d+)/g, "[$1]");
	replace(source, /[^\w]+/g, " ");
	replace(source, /[a-cx-z]+/g, "+");
}
replace("aa😀a\ud800a", /a{0}/g, "|");
replace("aa😀a\ud800a", /a{0}/gu, "|");
// A surrogate that a matcher of units can't judge comes behind many matches.
const late = `${"ab".repeat(50)}😀ab\ud800ab`;
for (const pattern of [/a/gu, /(a)(b)/gu, /(?:)/gu, /a/gv, /[^b]/gu, /ab/guy]) {
	observations.push(
		late.match(pattern),
		late.replace(pattern, (match, ...rest) => `<${match}${rest.at(-2)}>`),
	);
	replace(late, pattern, "[$&]");
}
replace("aaa;aa", /a+/gy, "#");
replace("aaa;aa", /a+/y, "#");
replace("aaa;aa", /a+/g, "#");
replace("a;a;ab;a", /a(?=$|;)/g, "x");
replace("ab b ab", /(a)?(b)/g, "$2:$1");
const named = /(?:(?<leaf>a)|(?<leaf>b))(?<tail>.)?/g;
for (const source of ["aba", "a😀b"]) {
	observations.push(
		source.replaceAll(named, "$&:$1:$<leaf>:$<tail>:$<missing>:$$<leaf>"),
	);
}
observations.push("a".replace(/(a)/, "$<absent$1>"));
const changedGroups = /(?<old>a)/;
changedGroups.lastIndex = {
	valueOf() {
		changedGroups.compile("(?<fresh>b)");
		return 0;
	},
};
observations.push("b".replace(changedGroups, "$<old>/$<fresh>"));
replace("aabczabz", /(([a-c]{1,3})z)/g, "$2/$1");
replace("xabccc", /((ab)(c+))$/g, "$3/$2/$1");
replace("bab", /((a{0})b)/g, "$2/$1");
replace("plain text", /%ab/gi, "$&");
replace("a%b%c!", /[%!]/g, "\\$&");
replace("café!", /[é!]/g, "<$&");
replace("a;b", /(?=a|;|$)/g, "+$&");
replace("a%b%c!", /[%!]/g, "$&");
replace("a%b%c!", /[%!]/g, "$$&");
replace("%a".repeat(90), /%/g, "\\$&");
replace("Σ%😀", /%/gu, "\\$&");
replace("a%Ab", /%ab/gi, "!");
replace("ABC", /abc/gi, "!");
replace("b", /a?b/g, "!");
const customExec = /%ab/g;
let execCalls = 0;
Object.defineProperty(customExec, "exec", {
	value() {
		execCalls++;
		return execCalls === 1 ? { 0: "x", index: 0, length: 1 } : null;
	},
});
observations.push("xyz".replace(customExec, "!$&"), execCalls);
let groupReads = 0;
const customGroups = {
	get leaf() {
		return ++groupReads;
	},
};
const customNamed = /(?<leaf>a)/;
Object.defineProperty(customNamed, "exec", {
	value: () => ({ 0: "a", index: 0, length: 1, groups: customGroups }),
});
observations.push("a".replace(customNamed, "$<leaf>:$<leaf>"), groupReads);
class CustomReplace extends RegExp {
	[Symbol.replace](source) {
		return source.length;
	}
}
observations.push("plain text".replace(new CustomReplace("%ab", "g"), "!"));
const readOnly = /%ab/g;
Object.defineProperty(readOnly, "lastIndex", { writable: false });
try {
	observations.push("plain text".replace(readOnly, "!"));
} catch (error) {
	observations.push(error.name);
}
const wideCaptures = new RegExp("(a)".repeat(24), "g");
replace("a".repeat(48), wideCaptures, "$24/$1");

const callbacks = [];
const pattern = /([a-z]+)=(\d+)/g;
const changed = "oak=7;elm=12".replace(pattern, (match, tree, amount, offset) => {
	callbacks.push([match, tree, amount, offset, pattern.lastIndex, RegExp.lastMatch]);
	collect();
	pattern.lastIndex = 9;
	return `${tree}:${Number(amount) + 1}`;
});
observations.push(changed, callbacks, pattern.lastIndex);

const repeated = /(?<digit>\d)\k<digit>(?!\d)/g;
const tokens = "11;22;11";
const seen = tokens.match(repeated);
seen[0] = "mutated";
observations.push(tokens.match(repeated), repeated.lastIndex);
const sourceWithSameUnits = ["11", "22", "11"].join(";");
replace(sourceWithSameUnits, repeated, "<$<digit>>");
replace(sourceWithSameUnits, repeated, "[$1]");
replace("one;two", repeated, "[");
replace("one;two", repeated, "]");
repeated.compile("(?<pair>22)(?!\\d)", "g");
replace(tokens, repeated, "<$<pair>>");
replace(tokens, repeated, "<$<digit>>");

const emptyAtComma = /(?=([;,]))/g;
replace("a;a,b", emptyAtComma, "($1)");
replace("a;a,b", emptyAtComma, "<$1>");

const parts = [
	"0",
	"7",
	"000000001",
	"999999999",
	"1000000000",
	"-0",
	"+7",
	"0xff",
	"1e2",
	"１２",
	"1x",
	"",
];
function numberFromCapture(source) {
	const match = /\|([^|]*)\|/.exec(source);
	if (match === null) throw new Error("missing capture");
	const value = Number(match[1]);
	return [value, Object.is(value, -0), Number.isNaN(value)];
}
for (const part of parts) {
	observations.push(numberFromCapture(`x|${part}|y`));
	observations.push(numberFromCapture(`Σ|${part}|😀`));
}
const recompiled = new RegExp("plain");
for (const source of ["plain", "a/b", "[/]", "line\n", "plain"]) {
	recompiled.compile(source);
	observations.push([recompiled.source, recompiled.source, String(recompiled)]);
}
console.log(JSON.stringify(observations));
