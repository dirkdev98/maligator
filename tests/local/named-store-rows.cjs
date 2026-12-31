"use strict";
const out = [];
const log = (name, value) => out.push(name + ": " + String(value));
const attempt = (f) => {
	try {
		return f();
	} catch (e) {
		return e.constructor.name + " " + e.message;
	}
};
/** What `f` throws, where the text that describes the object is not the point. */
const kind = (f) => attempt(f).split(" ")[0];
const show = (o) => Reflect.ownKeys(o).map(String).join() + " " + JSON.stringify(o);
/** Shapes that a site meets in turn, so that it can't keep them all. */
const seeds = [
	() => ({}),
	() => ({ a: 1 }),
	() => ({ a: 1, b: 2 }),
	() => ({ b: 2, a: 1 }),
	() => ({ c: [3] }),
	() => ({ d: 4, e: 5 }),
	() => ({ e: 5, d: 4, a: 1 }),
];

// A field that every one of the shapes lacks, and one that some of them have at their own place.
const addEnd = (o, v) => {
	o.end = v;
	return o.end;
};
const setA = (o, v) => {
	o.a = v;
	o.after = o.a;
	return o;
};
let added = [];
for (let i = 0; i < 70; i++) {
	const o = seeds[i % seeds.length]();
	const read = addEnd(o, { i });
	if (read !== o.end) log("read back", i);
	setA(o, [i]);
	if (i >= 63) added.push(show(o));
}
log("added", added.join(" | "));

// The same site then has to call a setter, or refuse, once a prototype says so.
const base = {};
const derive = (extra) => Object.assign(Object.create(base), extra);
const kinds = [{}, { x: 1 }, { y: 2 }, { x: 1, y: 2 }, { y: 2, x: 1 }];
const setLate = (o, v) => {
	o.late = v;
	return o;
};
for (let i = 0; i < 40; i++) setLate(derive(kinds[i % kinds.length]), i);
log("own before", show(setLate(derive({ x: 1 }), "own")));
let called = [];
Object.defineProperty(base, "late", {
	configurable: true,
	set(v) {
		called.push(v);
	},
});
for (let i = 0; i < 10; i++) {
	const o = setLate(derive(kinds[i % kinds.length]), i);
	if (Object.hasOwn(o, "late")) log("own beside a setter", i);
}
log("setter", called.join());
Object.defineProperty(base, "late", { configurable: true, value: 1, writable: false });
log(
	"inherited and read-only",
	attempt(() => setLate(derive({ x: 1 }), 2)),
);
delete base.late;
log("own after", show(setLate(derive({ y: 2 }), "again")));

// Objects that take no field, of shapes that the site added to before.
for (const [name, close] of [
	["not extensible", Object.preventExtensions],
	["sealed", Object.seal],
	["frozen", Object.freeze],
])
	for (const seed of seeds.slice(0, 4))
		log(
			name,
			attempt(() => addEnd(close(seed()), 1)) +
				" " +
				attempt(() => show(setA(close(seed()), 1))),
		);

// The name at the same place, but read-only or behind an accessor.
const locked = (attributes) =>
	Object.defineProperty({}, "a", { configurable: true, ...attributes });
log(
	"read-only",
	attempt(() => show(setA(locked({ value: 1, enumerable: true }), 2))),
);
let seen;
log(
	"accessor",
	show(
		setA(
			locked({
				get: () => "got",
				set: (v) => {
					seen = v;
				},
				enumerable: true,
			}),
			3,
		),
	) +
		" " +
		seen,
);

// More fields than an object has room for, all from sites that met other shapes first.
const fill = (o, v) => {
	o.p0 = v;
	o.p1 = v + 1;
	o.p2 = o.p1;
	o.p3 = v + 3;
	o.p4 = [v];
	o.p5 = v + 5;
	o.p6 = o.p4;
	o.p7 = v + 7;
	o.p8 = "" + v;
	o.p9 = v + 9;
	return o;
};
for (let i = 0; i < 30; i++) fill(seeds[i % seeds.length](), i);
for (const seed of seeds) log("filled", show(fill(seed(), 7)));

// Receivers that are no ordinary object, at a site that knows how to add the field to those.
const setTag = (o, v) => {
	o.tag = v;
	return o.tag;
};
for (let i = 0; i < 20; i++) setTag(seeds[i % seeds.length](), i);
class Tagged {
	tag = 0;
}
for (const [name, make] of Object.entries({
	array: () => [1, 2],
	function: () => () => 1,
	method: () => ({ m() {} }).m,
	class: () => class {},
	regexp: () => /x/g,
	map: () => new Map(),
	error: () => new Error("e"),
	date: () => new Date(0),
	bytes: () => new Uint8Array(2),
	instance: () => new Tagged(),
	bare: () => Object.create(null),
	arguments: () =>
		(function () {
			return arguments;
		})(1, 2),
	proxy: () => new Proxy({}, {}),
	number: () => 1,
	string: () => "s",
	symbol: () => Symbol("s"),
	undefined: () => undefined,
	null: () => null,
}))
	log(
		name,
		attempt(() => setTag(make(), name)) + " " + attempt(() => setTag(make(), name)),
	);

// An object that turns into a prototype between two stores, where a call site knows its method.
const proto = {
	run() {
		return "first";
	},
};
const child = Object.create(proto);
const run = (o) => o.run();
const setRun = (o, v) => {
	o.run = v;
};
for (let i = 0; i < 20; i++) {
	run(child);
	setRun({ run: 1 }, 2);
	setRun({ a: 1, run: 1 }, 2);
	setRun({ a: 1 }, 2);
}
setRun(proto, () => "second");
log("prototype", run(child));
const middle = Object.create(proto);
const leaf = Object.create(middle);
for (let i = 0; i < 20; i++) {
	run(leaf);
	setRun(Object.create(proto), 1);
}
setRun(middle, () => "between");
log("shadowed", run(leaf));

// Objects whose fields lie outside their cell, at sites that also use the object afterwards.
class Extended extends Map {}
const holders = {
	map: () => new Map(),
	set: () => new Set(),
	array: () => [1, 2, 3],
	function: () => function () {},
	arrow: () => () => 1,
	class: () => class {},
	bound: () => Math.max.bind(),
	date: () => new Date(0),
	regexp: () => /x/g,
	buffer: () => new ArrayBuffer(8),
	bytes: () => new Uint8Array(2),
	promise: () => Promise.resolve(),
	error: () => new Error("e"),
	weak: () => new WeakMap(),
	boxed: () => new String("ab"),
	extended: () => new Extended(),
	outgrown: () => {
		const o = {};
		for (let i = 0; i < 40; i++) o["f" + i] = i;
		return o;
	},
	dictionary: () => {
		const o = { gone: 1, slot: 0 };
		for (let i = 0; i < 200; i++) o["k" + i] = i;
		delete o.gone;
		return o;
	},
};
const overwrite = (o, v) => {
	o.slot = v;
	o.other = o;
	return o.slot;
};
/** `overwrite` meets every kind of object, and each of these only one. */
const sites = {
	map: (o, v) => ((o.slot = v), (o.other = o), o.slot),
	array: (o, v) => ((o.slot = v), (o.other = o), o.slot),
	function: (o, v) => ((o.slot = v), (o.other = o), o.slot),
	regexp: (o, v) => ((o.slot = v), (o.other = o), o.slot),
	bytes: (o, v) => ((o.slot = v), (o.other = o), o.slot),
	boxed: (o, v) => ((o.slot = v), (o.other = o), o.slot),
	outgrown: (o, v) => ((o.slot = v), (o.other = o), o.slot),
	dictionary: (o, v) => ((o.slot = v), (o.other = o), o.slot),
};
const holder = (make, extra) => Object.assign(make(), extra, { slot: 0, other: 0 });
for (const [name, make] of Object.entries(holders)) {
	const site = sites[name] ?? overwrite;
	const made = [{}, { a: 1 }, { b: 1 }, { a: 1, b: 1 }, { c: 1 }, { d: 1 }, { e: 1 }].map(
		(extra) => holder(make, extra),
	);
	let right = 0;
	for (const shapes of [1, 4, 7])
		for (let i = 0; i < 80; i++) {
			const o = made[i % shapes];
			const value = i & 1 ? [i] : i;
			if (site(o, value) === value && overwrite(o, value) === value && o.other === o)
				right++;
		}
	Object.defineProperty(made[0], "slot", { writable: false });
	log(
		"in " + name,
		right +
			" " +
			kind(() => site(made[0], 1)) +
			" " +
			// Node refuses to freeze a typed array with elements, so nothing is stored there either.
			kind(() => site(Object.freeze(made[1]), 1)),
	);
}

// The closures of one definition share the fields they were made with until one is written.
const closure = () => function named() {};
const setPrototype = (f, v) => {
	f.prototype = v;
	return f.prototype === v;
};
const untouched = closure();
let own = 0;
for (let i = 0; i < 60; i++) {
	const f = closure();
	own += setPrototype(i % 3 ? f : new Map(), { i });
	own += attempt(() => (f.name = i)).startsWith("TypeError");
	Object.defineProperty(f, "name", { writable: true });
	own += (f.name = i) === i;
}
log("closures", [
	own,
	untouched.name,
	untouched.prototype.constructor === untouched,
	closure().name,
]);

// Old objects, which the collector has to hear of when they get a young value.
const kept = [];
for (let i = 0; i < 200; i++) kept.push(seeds[i % seeds.length]());
let garbage = 0;
for (let i = 0; i < 20000; i++) garbage += [i, { i }].length;
for (let i = 0; i < kept.length; i++) {
	setA(kept[i], [i]);
	addEnd(kept[i], { i });
}
for (let i = 0; i < 20000; i++) garbage += [i, { i }].length;
log(
	"old",
	garbage + " " + kept.every((o, i) => o.a[0] === i && o.after === o.a && o.end.i === i),
);
const keptHolders = [];
for (let i = 0; i < 40; i++)
	for (const make of Object.values(holders))
		keptHolders.push(holder(make, i & 1 ? { a: 1 } : {}));
for (let i = 0; i < 20000; i++) garbage += [i, { i }].length;
keptHolders.forEach((o, i) => overwrite(o, [i]));
for (let i = 0; i < 20000; i++) garbage += [i, { i }].length;
log(
	"old holders",
	garbage + " " + keptHolders.every((o, i) => o.slot[0] === i && o.other === o),
);

console.log(out.join("\n"));
