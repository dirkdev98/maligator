"use strict";
// Objects that get to a table for how they were made, read by names of the source.
let passed = 0;
function check(name, condition) {
	if (!condition) throw new Error("FAIL " + name);
	passed++;
}
const readFirst = [
	(object) => object.a,
	(object) => object.b,
	(object) => object.c,
	(object) => object.n8,
	(object) => object.n9,
	(object) => object.missing,
	(object) => object.n50,
	(object) => object.n90,
	(object) => object.n120,
];
/** What its first reads give, and then the sum of `a` over a loop. */
function read(object) {
	let first = "";
	for (let round = 0; round < 3; round++)
		first = readFirst.map((site) => String(site(object))).join();
	let sum = 0;
	for (let index = 0; index < 1000; index++) sum += object.a;
	return first + "=" + sum;
}
const keys = (object) => Reflect.ownKeys(object).map(String).join();
function numbered(object, count) {
	for (let index = 0; index < count; index++) object["n" + index] = index;
	return object;
}

var Level;
(function (Level) {
	Level[(Level["a"] = 7)] = "a";
	Level[(Level["b"] = 3)] = "b";
	Level[(Level["c"] = 5)] = "c";
})(Level || (Level = {}));
const enumeration = [Level][0];
const absent = ",undefined".repeat(6);
check("an enum", read(enumeration) === "7,3,5" + absent + "=7000");
check("its numeric keys come first", keys(enumeration) === "3,5,7,a,b,c");
check("both ways", enumeration[enumeration.a] === "a" && enumeration["3"] === "b");
enumeration.later = 9;
enumeration[1] = "later";
check("names and numbers that follow", keys(enumeration) === "1,3,5,7,a,b,c,later");
check(
	"what lists it",
	JSON.stringify(enumeration) ===
		'{"1":"later","3":"b","5":"c","7":"a","a":7,"b":3,"c":5,"later":9}' &&
		Object.values({ ...enumeration }).join() === "later,b,c,a,7,3,5,9",
);
Object.freeze(enumeration);
let refused = 0;
for (const write of [
	() => (enumeration.a = 0),
	() => (enumeration[1] = 0),
	() => (enumeration.other = 0),
	() => delete enumeration.b,
])
	try {
		write();
	} catch {
		refused++;
	}
check(
	"a frozen one",
	refused === 4 && Object.isFrozen(enumeration) && enumeration.a === 7,
);

const wide = numbered({ a: 1, b: 2, c: 3 }, 130);
check("more names than most", read(wide) === "1,2,3,8,9,undefined,50,90,120=1000");
check(
	"a name after that",
	(numbered(wide, 200), wide.n199) === 199 && read(wide).endsWith("=1000"),
);
delete wide.n8;
wide.n8 = "again";
check(
	"a deletion",
	keys(wide).endsWith("n198,n199,n8") && readFirst[3](wide) === "again",
);
check(
	"past what a shape holds",
	read(numbered(wide, 400)) === "1,2,3,8,9,undefined,50,90,120=1000",
);

const module = {};
Object.defineProperty(module, "__esModule", { value: true });
numbered(Object.assign(module, { a: 4, b: 5, c: 6 }), 60);
check(
	"a hidden name first",
	read(module) === "4,5,6,8,9,undefined,50,undefined,undefined=4000",
);
check(
	"attributes stay",
	!Object.keys(module).includes("__esModule") &&
		!Object.getOwnPropertyDescriptor(module, "__esModule").writable,
);

function Statics() {}
numbered(Object.assign(Statics, { a: 2, b: 0, c: 1 }), 100);
check("a function", read(Statics) === "2,0,1,8,9,undefined,50,90,undefined=2000");
check(
	"which still makes instances",
	new Statics() instanceof Statics && Statics.name === "Statics",
);

const base = numbered({ a: 1, b: 2, c: 3, 4: "four" }, 100);
const heir = Object.create(base);
check(
	"a prototype through its heir",
	read(heir) === "1,2,3,8,9,undefined,50,90,undefined=1000",
);
check("the prototype itself", read(base) === "1,2,3,8,9,undefined,50,90,undefined=1000");
check("the heir after that", read(heir).endsWith("=1000") && heir[4] === "four");
base.missing = "here";
check("a name that it gets", readFirst[5](heir) === "here");

const changing = numbered({ a: 1, b: 2, c: 3 }, 100);
let answers = "";
for (let round = 0; round < 40; round++) {
	Object.defineProperty(changing, "n8", {
		value: round,
		enumerable: round % 2 === 0,
		writable: round % 3 === 0,
	});
	answers = readFirst.map((site) => String(site(changing))).join();
}
check(
	"an attribute that keeps changing",
	answers === "1,2,3,39,9,undefined,50,90,undefined" &&
		!Object.keys(changing).includes("n8"),
);

const hybrid = numbered({ a: 1, b: 2 }, 70);
Object.defineProperty(hybrid, "c", {
	get: () => hybrid.a + 10,
	configurable: true,
	enumerable: true,
});
check("an accessor", read(hybrid) === "1,2,11,8,9,undefined,50,undefined,undefined=1000");

const at = (object, key) => object[key];
const without = { x: 1 };
const withNumber = { x: 1 };
withNumber[5] = "five";
let found = "";
for (let index = 0; index < 8; index++)
	found = at(without, "5") + "," + at(withNumber, "5");
check(
	"a numeric key as text",
	found === "undefined,five" && Object.hasOwn(withNumber, "5"),
);

const walked = numbered({ a: 1, b: 2, c: 3, 0: "zero" }, 80);
let count = 0;
for (const key in walked) {
	for (const site of readFirst) site(walked);
	if (key === "b") delete walked.n79;
	count++;
}
check("a loop over its keys that reads it", count === 83);
console.log("table-names-to-shape PASS " + passed);
