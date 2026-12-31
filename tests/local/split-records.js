"use strict";
// Objects that a call passes or returns, and that both sides may do without. Each function
// also keeps, compares, changes or hands on its object on some path, where the program must
// find the one object it made, with the names in their order. Counts come from argv, so that
// nothing folds the loops, and `mix` keeps the functions too long to copy.
const rounds = 9 + process.argv.length;
let hash = 1;
function mix(value) {
	hash = (hash * 31 + value) | 0;
	hash = (hash * 17 + (hash >>> 3)) | 0;
	return hash & 7;
}
const kept = [];

// An argument that the function keeps, returns, writes to or only reads.
class Store {
	last = null;
	add(item, options) {
		mix(item);
		if (options.keep) kept.push(options);
		if (options.back) return options;
		if (options.write) {
			options.count = item;
			return options.count + options.size;
		}
		if (item === 4 && options !== this.last) this.last = options;
		return options.size + (options.more ?? 0.5) + item;
	}
}
const store = new Store();
const alone = (i) => store.add(i, { size: i, keep: i % 5 === 0, write: i % 3 === 0 });
function shared(i) {
	const options = { write: false, size: i, back: i % 2 === 0, keep: i % 4 === 1 };
	const result = store.add(i, options);
	options.after = i;
	return [result === options, options, result];
}
function changed(i) {
	const options = { size: i, write: true, keep: false };
	return [store.add(i, options), Object.keys(options).join()];
}

// A result that is null, one of two kinds of record, or an object that was there before.
class Scanner {
	at = 0;
	blanks = [];
	constructor(text) {
		this.text = text;
	}
	next(limit) {
		mix(limit);
		const start = this.at;
		if (start >= this.text.length) return null;
		if (this.text[start] === " ") {
			this.at++;
			return { blank: true, start };
		}
		if (start > limit) {
			this.at = this.text.length;
			return this.blanks;
		}
		while (this.at < this.text.length && this.text[this.at] !== " ") this.at++;
		return { kind: "word", start, end: this.at };
	}
	width(limit) {
		const token = this.next(limit);
		if (token === null) return "end";
		if (token.kind === "word") return token.end - token.start;
		if (token !== this.blanks) this.blanks.push(token);
		return token.blank ? Object.keys(token).join() : token.length;
	}
	parts(limit) {
		const { kind, start, end = "open" } = this.next(limit) ?? {};
		return `${kind} ${start} ${end}`;
	}
	caught(limit) {
		try {
			const { start, end } = this.next(limit);
			return start - end;
		} catch (error) {
			return error.constructor.name;
		}
	}
}

// Options and a result at once, over a recursion, with names that a call leaves out.
function write(node, level, indent, seen, options) {
	mix(level);
	if (node === null) return { text: options.nil ?? "~", empty: true };
	if (typeof node !== "object") return { text: String(node), empty: node === "" };
	let text = "";
	for (const key of Object.keys(node)) {
		const { text: name } = write(key, level + 1, indent, seen, { isKey: true });
		const value = write(node[key], level + 1, indent, seen, { nil: options.isKey });
		if (value.empty) seen.push(value);
		text += `${name}:${value.text}${indent}`;
	}
	return { text: options.nil === undefined ? text : `<${text}>`, empty: text === "" };
}

// Several functions behind one call, one that wants the object, and a getter that throws.
const shapes = [
	{ area: ({ w, h }) => mix(w) * 0 + w * h },
	{ area: ({ w, h, r = 2 }) => mix(h) * 0 + w * r + h },
	{ area: (size) => `${mix(1) * 0}${Object.keys(size)}${size.w}` },
	{ area: () => mix(2) * 0 },
];
function areas(count) {
	const found = [];
	for (let i = 0; i < count; i++) found.push(shapes[i % 4].area({ w: i, h: count - i }));
	return found.join();
}
function thrown(i) {
	try {
		return store.add(i, {
			get size() {
				throw new RangeError(`size ${i}`);
			},
		});
	} catch (error) {
		return `${error.name} ${error.message}`;
	}
}

// Names that every object has, and one that has a setter there.
function named(options) {
	mix(3);
	return [
		typeof options.toString,
		options.missing,
		options.__proto__ === Object.prototype,
	];
}

// Names that the compiler could use for what it knows of the object at a join, and two literals
// whose names are the same text once they are put together.
function joined(i, other) {
	const value = i % 2 === 0 ? { size: i } : other;
	mix(value.size);
	return [value.size, value.there, value.object, value["there'"]];
}
function keeper(options) {
	mix(4);
	mix(5);
	if (options.keep) kept.push(options);
	return options.keep;
}
const alike = (i) => [
	keeper({ keep: i % 3 === 0, "a\nb": i, c: 2 }),
	keeper({ keep: i % 2 === 0, a: i, "b\nc": 2 }),
];

// A test of what may be a literal, ahead of a call in the same expression that throws.
function guarded(i, other) {
	const value = i % 2 === 0 ? { size: i } : other;
	try {
		return `${typeof value}${value === null}${refuse(i)}${value.size}`;
	} catch (error) {
		return `${error.message} ${value?.size}`;
	}
}
function refuse(i) {
	if (i % 3 !== 0) throw new Error(`refused ${i}`);
	return i;
}

for (let i = 0; i < rounds; i++) {
	console.log(alone(i), shared(i), changed(i), thrown(i));
	console.log(guarded(i, { size: -i }), guarded(i, null));
	console.log(joined(i, { size: 2, there: "own" }), joined(i, { size: 3 }), alike(i));
}
console.log(kept, store.last);
for (const limit of [4, 9, 99]) {
	const scanner = new Scanner("alpha beta  gamma delta");
	const found = [];
	for (let i = 0; i < rounds; i++)
		found.push(
			i % 3 === 0
				? scanner.width(limit)
				: i % 3 === 1
					? scanner.parts(limit)
					: scanner.caught(limit),
		);
	console.log(found, scanner.blanks);
}
const seen = [];
const tree = { a: { b: null, c: "" }, "": [1, { d: null }], e: {} };
console.log(write(tree, 0, ";", seen, {}), seen);
console.log(areas(rounds));
console.log(named({ missing: 1 }), named({ toString: null }), named({ other: 2 }));
console.log(hash);

// More calls for the fields of a result than a function has room for. The first field is a Number.
class Ratio {
	of(i) {
		mix(i);
		mix(i + 1);
		return { ratio: 5 + NaN };
	}
}
class Count {
	of(i) {
		mix(i);
		mix(i + 2);
		return { count: i };
	}
}
const measures = [new Ratio(), new Count()];
function measured(i) {
	const found = [];
	const first = measures[i % 2].of(i);
	if (first) found.push(first.count);
	const second = measures[(i + 1) % 2].of(i);
	if (second) found.push(second.count);
	const third = measures[i % 2].of(i);
	if (third) found.push(third.count);
	const fourth = measures[(i + 1) % 2].of(i);
	if (fourth) found.push(fourth.count);
	const fifth = measures[i % 2].of(i);
	if (fifth) found.push(fifth.count);
	const sixth = measures[(i + 1) % 2].of(i);
	return [...found, sixth ? "object" : "none", typeof sixth];
}
for (let i = 0; i < 4; i++) console.log(measured(i));

// Functions that a coroutine makes and calls on both sides of a suspension.
function finder(known, load) {
	return async (at) => {
		const find = (size) => {
			mix(size);
			if (size > 6) return;
			return { size, known: known?.some((each) => each.size === size) };
		};
		const first = find(at);
		if (first?.known) return first;
		try {
			const loaded = find(await load(at));
			if (loaded?.known) return `loaded ${loaded.size}`;
		} catch (error) {
			const instead = find(at - 1);
			return instead?.known ? instead : `${error.message} ${instead?.size}`;
		}
		return find(at + 1)?.size;
	};
}
function* sized(limit) {
	const measure = (size) => {
		mix(size);
		return size > limit ? null : { size, half: size / 2 };
	};
	let last = measure(0);
	for (let at = 1; last !== null; at++) {
		try {
			last = measure((yield last.half) ?? at);
		} catch (error) {
			yield measure(1)?.size;
			last = measure(limit + error);
		} finally {
			mix(measure(at)?.size ?? 0);
		}
	}
}
async function* loads(load) {
	const wrap = (size) => (size % 2 === 0 ? { size, even: true } : { size: size * 3 });
	for (let at = 0; at < 4; at++) {
		const { size, even = false } = wrap(await load(at));
		if (even) yield size;
		else yield wrap(at);
	}
}
const load = async (at) => {
	await null;
	return at % 3 === 2 ? refuse(at) : at + 1;
};
void (async () => {
	for (let i = 0; i < rounds; i++) {
		console.log(await finder([{ size: 3 }, { size: 4 }], load)(i));
		console.log(await finder(undefined, load)(i));
		const sizes = sized(i);
		const steps = [sizes.next(), sizes.next(1), sizes.next()];
		if (i > 3) steps.push(sizes.throw(-1), sizes.next(), sizes.next());
		console.log(steps.map(({ value, done }) => `${value} ${done}`).join());
	}
	for await (const each of loads(async (at) => at + 2)) console.log(each);
	console.log(hash);
})();
