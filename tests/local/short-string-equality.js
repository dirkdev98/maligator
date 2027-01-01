const results = [];
function same(left, right) {
	return left === right;
}
function fresh(text) {
	return text.split("").join("");
}

const alphabet = "abcdefghijklmnopqrstuvwxyz";
let equalCount = 0;
let differenceCount = 0;
for (let length = 1; length <= 17; length++) {
	const base = fresh(alphabet.slice(0, length));
	if (same(base, fresh(alphabet.slice(0, length)))) equalCount++;
	for (let position = 0; position < length; position++) {
		const changed = base.slice(0, position) + "#" + base.slice(position + 1);
		if (!same(base, changed) && !same(changed, base)) differenceCount++;
	}
}
results.push(`equal=${equalCount}`, `differences=${differenceCount}`);

const latin1 = fresh("café");
const widened = fresh("café€").slice(0, 4);
results.push(`latin1VsUtf16=${same(latin1, widened)},${same(widened, latin1)}`);
results.push(
	`highLatin1=${same(fresh("ÿþ"), fresh("ÿþ"))},${same(fresh("ÿþ"), fresh("ÿý"))}`,
);

const attribute = fresh("abcdefghij");
"x".link(attribute);
results.push(
	`widenedInPlace=${same(attribute, fresh("abcdefghij"))},${same(attribute, fresh("abcdefghiJ"))}`,
);
results.push(`empty=${same(fresh(""), "")}`);
results.push(`mixedKinds=${same("1", 1)},${same(fresh("ab"), { toString: () => "ab" })}`);

// A unit in the string's own cell, in one that it shares and in the table of short strings.
const units = [
	"a",
	"b",
	"ab",
	"",
	"é",
	"\u6f22",
	"xay".slice(1, 2),
	"xay"[1],
	"a\u6f22"[0],
	"\u6f22é"[1],
	"aaaa".repeat(20).substring(3, 4),
	["", "a"].join(""),
	JSON.parse('"a"'),
	1,
	undefined,
	97n,
	new String("a"),
];
function branches(value) {
	let taken = "";
	if (value === "a") taken += "a";
	if (value !== "a") taken += "!";
	if (value === "é") taken += "e";
	if (value === "\u6f22") taken += "w";
	return taken;
}
function depthOf(list) {
	let depth = 0;
	for (let index = 0; index < list.length; index++) {
		if (list[index] === "(") depth++;
		else if (list[index] === ")") depth--;
		else if (list[index] !== "é") depth += 10;
	}
	return depth;
}
results.push(`units=${units.map(branches).join()}`);
results.push(
	`elements=${depthOf("(a(b)é")},${depthOf(["(", "(", "é", 5, fresh("()")[1]])},${depthOf("(\u6f22")},${depthOf(units)}`,
);

console.log(results.join("\n"));
