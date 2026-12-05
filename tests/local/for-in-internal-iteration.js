// for-in iterates its keys internally: patched array iterator methods never run.
const out = [];
const keys = (o) => {
	const r = [];
	for (const k in o) r.push(k);
	return r.join(",");
};
const a = { x: 1, y: 2, z: 3 };
const b = { x: 4, y: 5, z: 6 };
out.push(keys(a), keys(b));
// Nested loops over one shape share its key list.
const pairs = [];
for (const k1 in a) for (const k2 in b) pairs.push(k1 + k2);
out.push(pairs.join(","));
// Deleting a later key skips it; added keys are not visited.
const d = { p: 1, q: 2, r: 3 };
const seen = [];
for (const k in d) {
	seen.push(k);
	if (k === "p") {
		delete d.r;
		d.s = 4;
	}
}
out.push(seen.join(","), keys(d));
// break leaves the shared list intact for the next loop.
let first = "";
for (const k in a) {
	first = k;
	break;
}
out.push(first, keys(a));
// Prototype keys and shadowing.
const proto = { inherited: 1, x: 9 };
const child = Object.create(proto);
child.own = 2;
child.x = 3;
out.push(keys(child));
out.push(keys([10, 20]), keys("ab"), keys(null), keys(undefined), keys(5));
// for-in iterates internally, whatever the array iterator protocol says.
const originalIterator = Array.prototype[Symbol.iterator];
const arrayIteratorPrototype = Object.getPrototypeOf([][Symbol.iterator]());
const originalNext = arrayIteratorPrototype.next;
let observed = 0;
Array.prototype[Symbol.iterator] = function* () {
	observed++;
	yield "hacked";
};
arrayIteratorPrototype.next = function () {
	observed++;
	return { done: true };
};
arrayIteratorPrototype.return = function () {
	observed++;
	return {};
};
out.push(keys(a), keys(child));
for (const k in a) {
	if (k === "x") break;
}
Array.prototype[Symbol.iterator] = originalIterator;
arrayIteratorPrototype.next = originalNext;
delete arrayIteratorPrototype.return;
out.push(`observed ${observed}`);
// Values through computed loads.
let sum = 0;
for (const k in b) sum += b[k];
out.push(sum);
console.log(out.join("\n"));

const prototype = { inherited: "initial" };
const subject = Object.assign(Object.create(prototype), { one: 1, two: 2 });
const visited = [];
const captures = [];
outer: for (let pass = 0; pass < 3; pass++) {
	try {
		for (const key in subject) {
			captures.push(() => key);
			visited.push(key);
			if (pass === 0 && key === "one") prototype.added = true;
			if (pass === 0 && key === "inherited") continue outer;
			if (pass === 1 && key === "added") throw key;
			if (pass === 2) break outer;
		}
	} catch (error) {
		visited.push("caught " + error);
	}
}
console.log(visited.join(","), captures.map((capture) => capture()).join(","));

function* enumerateKeys(object) {
	for (const key in object) yield key;
}
const suspended = { first: 1, removed: 2, last: 3 };
const enumeration = enumerateKeys(suspended);
console.log(enumeration.next().value);
delete suspended.removed;
console.log(enumeration.next().value, enumeration.next().done);

Object.prototype.inheritedKey = true;
try {
	const fromLiteral = [];
	for (const key in { own: 1 }) fromLiteral.push(key);
	console.log(fromLiteral.join(","));
} finally {
	delete Object.prototype.inheritedKey;
}
