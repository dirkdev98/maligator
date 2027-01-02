"use strict";

function expectValue(actual, expected, message) {
	if (!Object.is(actual, expected)) {
		throw new Error(`${message}: ${String(actual)} !== ${String(expected)}`);
	}
}

function store(object, key, value) {
	object[key] = value;
}

const keys = ["alpha", "beta", "gamma", "delta"];
const record = { alpha: 0, beta: 0, gamma: 0, delta: 0 };
for (let i = 0; i < 400; i++) store(record, keys[i & 3], i);
expectValue(
	record.alpha + record.beta + record.gamma + record.delta,
	396 + 397 + 398 + 399,
	"cycling keys",
);

const frozen = Object.freeze({ alpha: 1, beta: 2, gamma: 3, delta: 4 });
let rejected = 0;
for (let i = 0; i < 8; i++) {
	try {
		store(frozen, keys[i & 3], 0);
	} catch (error) {
		if (error instanceof TypeError) rejected++;
	}
}
expectValue(rejected, 8, "a frozen object rejects every key");
expectValue(frozen.alpha + frozen.delta, 5, "and keeps its values");

const readOnly = { alpha: 1, beta: 2, gamma: 3, delta: 4 };
Object.defineProperty(readOnly, "gamma", { writable: false });
let readOnlyRejected = 0;
for (let i = 0; i < 8; i++) {
	try {
		store(readOnly, keys[i & 3], 10);
	} catch (error) {
		if (error instanceof TypeError) readOnlyRejected++;
	}
}
expectValue(readOnlyRejected, 2, "a non-writable key rejects its stores");
expectValue(readOnly.gamma, 3, "and keeps its value");

let setterCalls = 0;
const withAccessor = {
	alpha: 0,
	beta: 0,
	get gamma() {
		return 0;
	},
	set gamma(value) {
		setterCalls += value;
	},
	delta: 0,
};
for (let i = 0; i < 8; i++) store(withAccessor, keys[i & 3], 1);
expectValue(setterCalls, 2, "an accessor runs its setter");

const sealed = Object.preventExtensions({ alpha: 0, beta: 0, gamma: 0, delta: 0 });
for (let i = 0; i < 8; i++) store(sealed, keys[i & 3], i);
expectValue(sealed.delta, 7, "a non-extensible object still overwrites");

class Base {}
Base.prototype.alpha = 0;
Base.prototype.beta = 0;
const instance = new Base();
function readAlpha(object) {
	return object.alpha;
}
for (let i = 0; i < 8; i++) {
	readAlpha(instance);
	store(Base.prototype, keys[i & 1], i);
	if (i % 2 === 0)
		expectValue(readAlpha(instance), i, "a prototype store reaches inheritors");
}

globalThis.counterA = 0;
globalThis.counterB = 0;
const globalKeys = ["counterA", "counterB"];
for (let i = 0; i < 8; i++) store(globalThis, globalKeys[i & 1], i);
expectValue(globalThis.counterA + globalThis.counterB, 6 + 7, "global properties");

let mathRejected = false;
try {
	store(Math, ["P", "I"].join(""), 3);
} catch (error) {
	mathRejected = error instanceof TypeError;
}
expectValue(mathRejected, true, "Math.PI stays read-only");
expectValue(Math.PI > 3.14, true, "and keeps its value");

// Every call cuts its words from the text again, so no key is a string that a store saw before.
function storeWords(object, base) {
	const outcomes = [];
	"alpha beta 7 07 delta fresh".split(" ").forEach((word, index) => {
		try {
			object[word] = base + index;
			outcomes.push("stored");
		} catch (error) {
			outcomes.push(error.constructor.name);
		}
	});
	return outcomes.join();
}
function entriesOf(object) {
	return JSON.stringify(
		Object.getOwnPropertyNames(object).map((name) => [name, object[name]]),
	);
}
const allStored = "stored,stored,stored,stored,stored,stored";
for (let round = 0; round < 3; round++) {
	const words = {};
	expectValue(storeWords(words, 0), allStored, "words add their fields");
	expectValue(
		entriesOf(words),
		'[["7",2],["alpha",0],["beta",1],["07",3],["delta",4],["fresh",5]]',
		"in the order of the text",
	);
	expectValue(storeWords(words, 10), allStored, "words overwrite their fields");
	expectValue(
		words.alpha + words[7] + words["07"] + words.fresh,
		50,
		"with the new values",
	);
	Object.defineProperty(words, "beta", { writable: false });
	const seen = [];
	Object.defineProperty(words, "delta", { set: (value) => seen.push(value) });
	expectValue(
		storeWords(words, 20),
		"stored,TypeError,stored,stored,stored,stored",
		"words see a field that became read-only",
	);
	expectValue(seen.join(), "24", "and one that became a setter");
	Object.freeze(words);
	expectValue(
		storeWords(words, 30),
		"TypeError,TypeError,TypeError,TypeError,stored,TypeError",
		"words see a frozen object",
	);
	expectValue(words.alpha, 20, "which keeps its values");
}
const closed = Object.preventExtensions({ alpha: 0 });
expectValue(
	storeWords(closed, 0),
	"stored,TypeError,TypeError,TypeError,TypeError,TypeError",
	"words add nothing to a non-extensible object",
);
const inherited = [];
const parent = {
	set alpha(value) {
		inherited.push(value);
	},
};
Object.defineProperty(parent, "beta", { value: 0 });
for (let round = 0; round < 3; round++) {
	const child = Object.create(parent);
	expectValue(
		storeWords(child, round),
		"stored,TypeError,stored,stored,stored,stored",
		"words see what the prototype refuses",
	);
	expectValue(Object.hasOwn(child, "alpha"), false, "an inherited setter adds no field");
}
expectValue(inherited.join(), "0,1,2", "but gets every value");
const grandparent = { marker: "inherited" };
for (let round = 0; round < 3; round++) {
	const linked = {};
	linked["__proto__ rest".split(" ")[0]] = grandparent;
	expectValue(linked.marker, "inherited", "a word can name the prototype");
	expectValue(Object.keys(linked).length, 0, "without adding a field");
}

// The same additions over and over, until something on the prototype chain minds one of them.
function fill(object) {
	for (let i = 0; i < 4; i++) object[keys[i]] = i;
	return object;
}
const origin = {};
const middle = Object.create(origin);
for (let i = 0; i < 6; i++)
	expectValue(entriesOf(fill(Object.create(middle))), entriesOf(fill({})), "additions");
const taken = [];
Object.defineProperty(origin, "beta", {
	configurable: true,
	set: (value) => taken.push(value),
});
expectValue(
	Object.keys(fill(Object.create(middle))).join(),
	"alpha,gamma,delta",
	"a setter that arrives later",
);
expectValue(taken.join(), "1", "gets the value");
Object.defineProperty(origin, "beta", { configurable: true, value: 0, writable: false });
let refused = false;
try {
	fill(Object.create(middle));
} catch (error) {
	refused = error instanceof TypeError;
}
expectValue(refused, true, "a read-only field that arrives later refuses its name");
delete origin.beta;
Object.setPrototypeOf(middle, { set gamma(value) {} });
expectValue(
	Object.keys(fill(Object.create(middle))).join(),
	"alpha,beta,delta",
	"another prototype behind the first",
);

// An object that several collections left alone keeps what it gets later.
const settled = { alpha: null };
const garbage = [];
for (let i = 0; i < 20_000; i++) {
	garbage[i & 1023] = { i };
	if (i % 1000 === 0) store(settled, keys[(i / 1000) & 3], { i });
}
expectValue(
	keys.map((key) => settled[key].i).join(),
	"16000,17000,18000,19000",
	"young values in an old object",
);

// Symbols name fields as well, also the ones that only a prototype refuses.
const marks = [Symbol("first"), Symbol("second")];
const guarded = Object.defineProperty({}, marks[1], { value: 0, configurable: true });
for (let i = 0; i < 12; i++) {
	const marked = i < 8 ? {} : Object.create(guarded);
	store(marked, marks[0], i);
	store(marked, marks[0], i + 1);
	expectValue(marked[marks[0]], i + 1, "a symbol's field");
	expectValue(marks[0] in marked && !(marks[1] in {}), true, "and its presence");
	let refusal = false;
	try {
		store(marked, marks[1], i);
	} catch (error) {
		refusal = error instanceof TypeError;
	}
	expectValue(refusal, i >= 8, "a read-only symbol of the prototype");
}

// Names that the program makes, of what an object has, inherits and lacks.
function readWords(object) {
	return "alpha beta gamma 7 none"
		.split(" ")
		.map((word) => String(object[word]))
		.join();
}
const source = { beta: "inherited", 7: "index" };
const reader = Object.create(source);
reader.alpha = "own";
for (let i = 0; i < 4; i++)
	expectValue(readWords(reader), "own,inherited,undefined,index,undefined", "words read");
source.gamma = "late";
source.beta = "changed";
expectValue(readWords(reader), "own,changed,late,index,undefined", "after a change");
Object.defineProperty(source, "beta", {
	get() {
		return this.alpha;
	},
});
expectValue(
	readWords(reader),
	"own,own,late,index,undefined",
	"after it became a getter",
);
Object.setPrototypeOf(reader, { none: "another" });
expectValue(
	readWords(reader),
	"own,undefined,undefined,undefined,another",
	"another prototype",
);

// Numbers name properties of plain objects as well, which live in a table.
function readAt(object, index) {
	return object[index];
}
const numbered = { base: "kept" };
const base = { shared: 1 };
const heir = Object.create(base);
for (let i = 0; i < 40; i++) {
	expectValue(readAt(numbered, i), undefined, "a number that isn't there");
	store(numbered, i, { i });
	store(numbered, i, { i: i + 1 });
	expectValue(readAt(numbered, i).i, i + 1, "a number's value");
	store(heir, i, i);
	expectValue(readAt(heir, i), i, "a number on an heir");
}
expectValue(Object.keys(numbered).slice(-2).join(), "39,base", "numbers come first");
const reorderedNumbers = {};
for (let index = 0; index < 64; index++) store(reorderedNumbers, index, index);
for (let index = 0; index < 48; index++) delete reorderedNumbers[index];
store(reorderedNumbers, 16, "reinserted");
expectValue(
	readAt(reorderedNumbers, 0),
	undefined,
	"adding a number leaves deleted ones absent",
);
store(reorderedNumbers, 3, "new");
expectValue(readAt(reorderedNumbers, 3), "new", "a reinserted number gets its own value");
expectValue(readAt(reorderedNumbers, 51), 51, "and leaves surviving numbers alone");
base[100] = "inherited";
expectValue(readAt(heir, 100), "inherited", "a number of the prototype");
expectValue(readAt(heir, 101), undefined, "and one that it lacks");
const numbersSet = [];
Object.defineProperty(base, 50, {
	get: () => "got",
	set: (value) => numbersSet.push(value),
});
Object.defineProperty(base, 51, { value: "fixed" });
function refuses(object, index) {
	try {
		store(object, index, "new");
	} catch (error) {
		return error instanceof TypeError;
	}
	return false;
}
store(heir, 50, "set");
expectValue(numbersSet.join(), "set", "a setter under a number");
expectValue(readAt(heir, 50), "got", "a getter under a number");
expectValue(refuses(heir, 51), true, "a fixed number of the prototype");
expectValue(Object.hasOwn(heir, 50) || Object.hasOwn(heir, 51), false, "and no own one");
const closedNumbers = Object.preventExtensions({ 1: "one" });
store(closedNumbers, 1, "changed");
expectValue(closedNumbers[1], "changed", "a number in a closed object");
expectValue(refuses(closedNumbers, 2), true, "no new number in a closed object");
expectValue(refuses(Object.freeze({ 1: 1 }), 1), true, "no change of a frozen one");
const trapped = [];
const watched = Object.create(
	new Proxy(
		{},
		{
			get: (_, name) => "trap " + name,
			set(_, name, value) {
				trapped.push(name, value);
				return true;
			},
		},
	),
);
store(watched, 3, "seen");
expectValue(trapped.join(), "3,seen", "a trap in the prototype sees a number");
expectValue(readAt(watched, 4), "trap 4", "and answers for one");
const settledNumbers = { 0: null };
for (let i = 0; i < 20000; i++) {
	garbage[i & 1023] = { i };
	if (i % 1000 === 0) store(settledNumbers, (i / 1000) & 3, { i });
}
expectValue(
	Object.values(settledNumbers)
		.map((value) => value.i)
		.join(),
	"16000,17000,18000,19000",
	"young values under numbers in an old object",
);

// The length of an array takes elements off it, unless one refuses.
function cut(array, length) {
	array.length = length;
	return array;
}
for (let i = 0; i < 8; i++) {
	expectValue(
		cut([1, 2, 3], i % 4).join(),
		[1, 2, 3].slice(0, i % 4).join(),
		"a cut array",
	);
	expectValue(cut([1], 3).length, 3, "a longer array");
	expectValue(cut({ length: 9 }, i).length, i, "a length of an object");
}
let refusedLengths = 0;
for (const [array, length] of [
	[Object.freeze([1, 2]), 0],
	[Object.defineProperty([1, 2], 1, { configurable: false }), 0],
	[[1], -1],
]) {
	try {
		cut(array, length);
	} catch {
		refusedLengths++;
	}
}
expectValue(refusedLengths, 3, "lengths that an array refuses");

// The same read finds a position in a text, whichever way the text is stored.
const long = "0123456789abcdefghijklmnopqrstuvwxyz";
const texts = [
	"short",
	long,
	long.slice(7, 30),
	long + digits(40),
	"caf\u00e9 \u20ac5",
	("\u20ac" + long).slice(3),
	new String("boxed"),
];
function digits(count) {
	let text = "";
	for (let i = 0; i < count; i++) text += i;
	return text;
}
for (let turn = 0; turn < 3; turn++)
	for (const text of texts) {
		for (let i = 0; i < text.length; i++)
			expectValue(readAt(text, i), text.charAt(i), "a position in a text");
		for (const outside of [-1, text.length, 0.5])
			expectValue(readAt(text, outside), undefined, "no position in a text");
		expectValue(readAt(text, "1"), text.charAt(1), "a position as a name");
	}

// Names that the program makes again each time, and that share their ends with other ones.
const names = new Set([""]);
for (const unit of ["a", "\0", "\u00e9"])
	for (let length = 1; length <= 18; length++) {
		const text = unit.repeat(length);
		for (const name of [text, text + "$", "$" + text, text + "$" + text]) names.add(name);
	}
const remade = (name) => name.slice(0, 2) + name.slice(2);
const byName = {};
for (let turn = 1; turn < 4; turn++) {
	let at = 0;
	for (const name of names) {
		at++;
		const before = turn === 1 ? undefined : at * (turn - 1);
		expectValue(byName[remade(name)], before, "a name made again");
		store(byName, remade(name), at * turn);
		expectValue(byName[remade(name)], at * turn, "a name made again after a store");
	}
}
expectValue(Object.keys(byName).join(), [...names].join(), "the names made");

console.log("native-computed-stores PASS");
