"use strict";

// Dynamic string keys on dictionary-mode objects may bypass per-site caches.
// Every observable [[Get]]/[[Set]] rule below must survive that shortcut.
const results = [];
function check(name, ok) {
	results.push([name, ok]);
}

const keys = Array.from({ length: 96 }, (_, index) => "dictionary-key-" + index);
function fill(target) {
	for (let index = 0; index < keys.length; index++) target[keys[index]] = index;
	return target;
}
function read(target, key) {
	return target[key];
}
function write(target, key, value) {
	target[key] = value;
}

const dictionary = fill(Object.create(null));
let sum = 0;
for (let round = 0; round < 64; round++) {
	for (let index = 0; index < keys.length; index++) {
		write(dictionary, keys[index], read(dictionary, keys[index]) + 1);
	}
}
for (const key of keys) sum += read(dictionary, key);
check("dictionary read/write totals", sum === 96 * 64 + (95 * 96) / 2);
const missing = ["ab", "sent"].join("");
check("missing dictionary key", read(dictionary, missing) === undefined);
Object.setPrototypeOf(dictionary, { absent: 32 });
check("dictionary miss follows a new prototype", read(dictionary, missing) === 32);
Object.setPrototypeOf(dictionary, null);

const accessorLog = [];
Object.defineProperty(dictionary, "computed", {
	get() {
		accessorLog.push(this === dictionary ? "get" : "wrong-get");
		return 7;
	},
	set(value) {
		accessorLog.push(this === dictionary ? "set:" + value : "wrong-set");
	},
	configurable: true,
});
check("accessor getter", read(dictionary, "computed") === 7);
write(dictionary, "computed", 9);
check("accessor setter receiver", accessorLog.join(",") === "get,set:9");

Object.defineProperty(dictionary, "fixed", {
	value: 1,
	writable: false,
	configurable: true,
});
let readonlyThrew = false;
try {
	write(dictionary, "fixed", 2);
} catch (error) {
	readonlyThrew = error instanceof TypeError;
}
check("non-writable rejects", readonlyThrew && read(dictionary, "fixed") === 1);

const frozen = Object.freeze(fill({}));
let frozenThrew = false;
try {
	write(frozen, keys[3], 100);
} catch (error) {
	frozenThrew = error instanceof TypeError;
}
check("frozen rejects", frozenThrew && read(frozen, keys[3]) === 3);

const prototype = fill(Object.create(null));
const child = Object.create(prototype);
check("inherited dictionary read", read(child, keys[5]) === 5);
write(prototype, keys[5], 500);
check(
	"prototype write visible to child",
	read(child, keys[5]) === 500 && child[keys[5]] === 500,
);
write(child, keys[6], 600);
check(
	"child write shadows prototype",
	read(child, keys[6]) === 600 && read(prototype, keys[6]) === 6,
);

const indexed = fill(Object.create(null));
write(indexed, "7", "index");
write(indexed, "4294967295", "string");
check("index string key", indexed[7] === "index" && read(indexed, "7") === "index");
check("non-index numeric string", read(indexed, "4294967295") === "string");
check("index enumeration first", Object.keys(indexed)[0] === "7");

for (let index = 0; index < 48; index++) globalThis["dictionaryGlobal" + index] = index;
for (let index = 0; index < 48; index++) {
	globalThis["dictionaryGlobal" + index] = globalThis["dictionaryGlobal" + index] * 2;
}
check("global dictionary writes", globalThis.dictionaryGlobal47 === 94);

let passed = 0;
// The rows of consecutive number keys are found by their position until another key comes.
for (const [name, first, step] of [
	["ascending", 7, 1],
	["descending", 30, -1],
	["ascending up to the largest index", 4294967294 - 20, 1],
]) {
	const numbered = {};
	const expected = new Map();
	const put = (key, value) => {
		numbered[key] = value;
		expected.set(String(key), value);
	};
	const remove = (key) => {
		delete numbered[key];
		expected.delete(String(key));
	};
	const same = (target) => {
		for (let row = -2; row < 32; row++) {
			const key = first + step * row;
			if (target[key] !== expected.get(String(key))) return false;
			if (key in target !== expected.has(String(key))) return false;
		}
		const order = [...expected.keys()].sort((left, right) => left - right);
		return Object.keys(target).join() === order.join();
	};
	for (let row = 0; row < 21; row++) put(first + step * row, "row" + row);
	check(`${name} number keys`, same(numbered) && numbered[String(first)] === "row0");
	for (const row of [0, 9, 20]) remove(first + step * row);
	check(`${name} number keys after deletes`, same(numbered) && same({ ...numbered }));
	put(first + step * 9, "again");
	check(`${name} number keys after one comes back`, same(numbered));
	for (let row = 0; row < 18; row++) remove(first + step * row);
	put(first + step * 25, "apart");
	put(first + step * 3, "last");
	check(`${name} number keys after most are gone`, same(numbered));
}

// A number that a program spells out names the same property as the number itself.
const spelled = (number) => ["", number].join("");
for (const [name, make] of [
	["plain", () => ({ named: "name" })],
	["class", () => new (class Row {})()],
	["bare", () => Object.create(null)],
	["named table", () => fill({})],
]) {
	const rows = make();
	for (let index = 0; index < 12; index++) write(rows, spelled(index * 3), index);
	let same = true;
	for (let index = 0; index < 36; index++) {
		const expected = index % 3 === 0 ? index / 3 : undefined;
		same &&= read(rows, spelled(index)) === expected && rows[index] === expected;
	}
	check(`${name} object by spelled numbers`, same);
	write(rows, spelled(6), "again");
	check(
		`${name} object keeps one property per number`,
		rows[6] === "again" &&
			Object.keys(rows).filter((key) => key === "6").length === 1 &&
			Object.keys(rows)[0] === "0",
	);
	for (const other of ["03", "-3", "3.0", "+3", "4294967295", " 3"])
		same &&= read(rows, spelled(other)) === undefined;
	write(rows, spelled("03"), "name");
	check(`${name} object tells other spellings apart`, same && rows[3] === 1);
}

const numberLog = [];
const numbers = Object.create({
	5: "inherited",
	get 6() {
		numberLog.push(this === numbers ? "get" : "wrong-get");
		return "read";
	},
	set 7(value) {
		numberLog.push((this === numbers ? "set:" : "wrong-set:") + value);
	},
});
write(numbers, spelled(7), "x");
check(
	"spelled numbers reach the prototype",
	read(numbers, spelled(5)) === "inherited" &&
		read(numbers, spelled(6)) === "read" &&
		numberLog.join() === "set:x,get" &&
		!Object.hasOwn(numbers, 7),
);
write(numbers, spelled(5), "own");
check("a spelled number shadows the prototype", read(numbers, spelled(5)) === "own");
const refuses = (target, key) => {
	try {
		write(target, spelled(key), "changed");
		return false;
	} catch (error) {
		return error instanceof TypeError && target[key] !== "changed";
	}
};
Object.defineProperty(numbers, 8, { value: 1, writable: false });
check(
	"spelled numbers keep what can't change",
	refuses(numbers, 8) &&
		refuses(numbers, 6) &&
		refuses(Object.freeze({ 1: 1 }), 1) &&
		refuses(Object.preventExtensions({}), 1),
);
const trapped = new Proxy(
	{ 2: "row" },
	{ get: (target, key) => typeof key + ":" + Reflect.get(target, key) },
);
check("a proxy gets the text", read(trapped, spelled(2)) === "string:row");

for (const [name, ok] of results) {
	if (ok) passed++;
	else console.log("FAIL: " + name);
}
console.log("RESULT " + passed + "/" + results.length);
