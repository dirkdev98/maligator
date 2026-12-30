"use strict";

function expectKeys(object, expected, message) {
	const keys = [];
	for (const key in object) keys.push(key);
	const actual = keys.join(",");
	if (actual !== expected) throw new Error(`${message}: ${actual} !== ${expected}`);
}

const symbol = Symbol("hidden");
const plain = { b: 1, a: 2, 2: "two", 1: "one", [symbol]: 3 };
Object.defineProperty(plain, "quiet", { value: 4, enumerable: false });
expectKeys(plain, "1,2,b,a", "own keys in property order without symbols or hidden keys");

class Point {
	constructor(x, y) {
		this.x = x;
		this.y = y;
	}
	length() {
		return Math.hypot(this.x, this.y);
	}
}
expectKeys(new Point(1, 2), "x,y", "class methods are not enumerable");

const bare = Object.create(null);
bare.only = true;
expectKeys(bare, "only", "no prototype");

for (let round = 0; round < 3; round++)
	expectKeys({ c: 1, d: 2 }, "c,d", "warm silent chain");

Object.prototype.added = 1;
expectKeys({ c: 1 }, "c,added", "an enumerable key added to Object.prototype");
expectKeys({ added: 2 }, "added", "an own key shadows the prototype key");
delete Object.prototype.added;
expectKeys({ c: 1 }, "c", "the deleted prototype key disappears");

const parent = { inherited: 1 };
const child = Object.create(parent);
child.own = 2;
expectKeys(child, "own,inherited", "enumerable prototype keys follow own keys");
Object.defineProperty(parent, "inherited", { enumerable: false });
expectKeys(child, "own", "a prototype key made non-enumerable");
Object.defineProperty(parent, "shadowed", { value: 1, enumerable: false });
Object.setPrototypeOf(parent, { shadowed: 2, visible: 3 });
expectKeys(child, "own,visible", "a non-enumerable key shadows further up the chain");

const accessorParent = {};
Object.defineProperty(accessorParent, "computed", {
	get: () => 1,
	enumerable: true,
});
expectKeys(Object.create(accessorParent), "computed", "an enumerable prototype accessor");

const list = [10, 20, 30];
list.extra = true;
expectKeys(list, "0,1,2,extra", "array indices then named keys");
for (let round = 0; round < 3; round++)
	expectKeys([1, , 3], "0,2", "a warm silent array prototype");
const holey = [1, , 3];
holey["01"] = "named";
function readByStrings(array) {
	return ["0", "1", "2", "01", "3"].map((key) => String(array[key])).join(",");
}
for (let round = 0; round < 3; round++)
	if (readByStrings(holey) !== "1,undefined,3,named,undefined")
		throw new Error(`index strings read ${readByStrings(holey)}`);
Array.prototype[1] = "inherited";
expectKeys([1, , 3], "0,2,1", "an element added to Array.prototype fills the hole");
if (readByStrings(holey) !== "1,inherited,3,named,undefined")
	throw new Error(`an index string reaches the prototype: ${readByStrings(holey)}`);
delete Array.prototype[1];
expectKeys([1, , 3], "0,2", "the deleted prototype element disappears");

/** Lists the keys of several objects, so that the later ones find what the first left. */
function expectSettled(make, expected, message) {
	for (let round = 0; round < 3; round++) expectKeys(make(), expected, message);
}
function Statement(type) {
	this.type = type;
	this.start = 0;
}
Statement.prototype.type = "default";
Statement.prototype.walk = function () {};
expectSettled(() => new Statement("if"), "type,start,walk", "assigned methods follow");
Statement.prototype.clone = function () {};
expectSettled(() => new Statement("if"), "type,start,walk,clone", "a method added later");
Object.defineProperty(Statement.prototype, "walk", { enumerable: false });
expectSettled(() => new Statement("if"), "type,start,clone", "a method that is hidden");
function Expression(type) {
	this.type = type;
	this.start = 0;
}
Expression.prototype.evaluate = function () {};
expectSettled(
	() => new Expression("call"),
	"type,start,evaluate",
	"the same fields over another prototype",
);
Object.setPrototypeOf(Statement.prototype, Expression.prototype);
expectSettled(() => new Statement("if"), "type,start,clone,evaluate", "a longer chain");
expectSettled(
	() => Object.assign(new Statement("if"), { 0: "first" }),
	"0,type,start,clone,evaluate",
	"an index of the object itself",
);
expectSettled(
	() => Object.defineProperty(new Statement("if"), "clone", { value: 1 }),
	"type,start,evaluate",
	"a hidden own key shadows a method",
);
expectSettled(
	() => Object.setPrototypeOf(new Statement("if"), null),
	"type,start",
	"the same fields without a prototype",
);
for (let round = 0; round < 300; round++) {
	const child = Object.create({ [`inherited${round % 7}`]: round });
	child.own = round;
	expectKeys(child, `own,inherited${round % 7}`, "prototypes that come and go");
}

let total = 0;
const counted = { alpha: 1, beta: 2, gamma: 3 };
for (let i = 0; i < 1000; i++) for (const key in counted) total += counted[key];
if (total !== 6000) throw new Error(`repeated enumeration total ${total}`);

const record = { a: 1, b: 2, c: 3, d: 4 };
function readRecord(source) {
	const entries = [];
	for (const key in source) entries.push(key + "=" + source[key]);
	return entries.join(",");
}
const ordered = readRecord(record);
Object.defineProperty(record, "b", {
	get() {
		delete record.c;
		record.extra = 5;
		return 20;
	},
});
console.log(ordered, readRecord(record), readRecord(record));
const seen = [];
const proxy = new Proxy(record, {
	get(target, key, receiver) {
		seen.push(key);
		return Reflect.get(target, key, receiver);
	},
});
console.log(readRecord(proxy), seen.join(","));

/** The names a `for…in` lists for `own` once `inherited` is its prototype. */
function namesOver(own, inherited) {
	Object.setPrototypeOf(own, inherited);
	const names = [];
	for (const name in own) names.push(name);
	return names.join(",");
}
console.log(
	namesOver([1, 2], { length: 3, 0: 4, kept: 1 }),
	namesOver({}, Object.setPrototypeOf([1], { length: 3, kept: 1 })),
	namesOver(function () {}, { length: 1, name: 2, prototype: 3, kept: 1 }),
);

console.log("native-for-in-own-keys PASS");
