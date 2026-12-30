function iterable(results) {
	return {
		[Symbol.iterator]() {
			let index = 0;
			return { next: () => results[index++] ?? { done: true } };
		},
	};
}

const events = [];
const scenario = process.env.ITERATOR_RESULT_CASE;
if (scenario === "shapes") {
	const results = [
		{ value: 1, done: false },
		{ done: false, value: 2 },
		{ value: 3 },
		{ done: 0 },
		Object.assign(Object.create({ value: 4 }), { done: false }),
	];
	for (let round = 0; round < 50; round++)
		for (const value of iterable(results)) events.push(value);
} else if (scenario === "getters") {
	const prototype = {
		get value() {
			events.push("inherited");
			return 7;
		},
	};
	const changed = Object.assign(Object.create(prototype), { done: false });
	Object.defineProperty(changed, "value", { value: 3, configurable: true });
	Object.defineProperty(changed, "done", {
		get() {
			events.push("done");
			delete changed.value;
			const garbage = Array.from({ length: 100 }, (_, index) => ({ index }));
			events.push(garbage.length);
			return false;
		},
	});
	const finished = {
		done: true,
		get value() {
			throw new Error("unread");
		},
	};
	for (const value of iterable([changed, finished])) events.push(value);
} else if (scenario === "proxies") {
	const result = new Proxy(
		{ done: false, value: 9 },
		{
			get(target, key, receiver) {
				events.push(key);
				return Reflect.get(target, key, receiver);
			},
		},
	);
	for (const value of iterable([result])) events.push(value);
} else if (scenario === "protocols") {
	function* generate() {
		yield { kind: "generator" };
		return 17;
	}
	for (const override of [false, true]) {
		const sources = [
			generate(),
			Iterator.from([2, 3]).map((value) => ({ mapped: value * 2 })),
			"a1b2".matchAll(/\d/g),
		];
		for (const source of sources) {
			if (override) {
				const next = source.next;
				source.next = function () {
					events.push("override", this === source, arguments.length);
					return Reflect.apply(next, this, []);
				};
			}
			for (const value of source) events.push(value);
		}
	}
} else if (scenario === "calls") {
	function consume(iterator) {
		const values = [];
		for (const value of { [Symbol.iterator]: () => iterator }) values.push(value);
		events.push(values);
	}
	function make(seed) {
		let index = 0;
		const iterator = {
			next() {
				events.push("compiled", this === iterator, arguments.length);
				iterator.next = () => {
					throw new Error("next was read twice");
				};
				return index < 3 ? { value: seed + index++, done: false } : { done: true };
			},
		};
		return iterator;
	}
	consume(make(5));
	consume(make(10));
	const owner = { marker: "owner", index: 0 };
	function boundNext(prefix) {
		events.push("bound", this.marker, prefix, arguments.length);
		return this.index < 2 ? { value: this.index++, done: false } : { done: true };
	}
	consume({ next: boundNext.bind(owner, 9) });
	const proxied = { index: 0 };
	proxied.next = new Proxy(
		function () {
			events.push("target", this === proxied, arguments.length);
			const padding = Array.from({ length: 32 }, () => ({ owner: this }));
			return this.index < 2
				? { value: this.index++ + padding.length, done: false }
				: { done: true };
		},
		{
			apply(target, receiver, args) {
				events.push("proxy", receiver === proxied, args.length);
				return Reflect.apply(target, receiver, args);
			},
		},
	);
	consume(proxied);
	const native = [{ score: 3 }, undefined, 7].values();
	consume({ next: native.next.bind(native) });
	let entered = false;
	const outer = make(20);
	const original = outer.next;
	outer.next = function () {
		if (!entered) {
			entered = true;
			consume(make(30));
		}
		return Reflect.apply(original, this, []);
	};
	Object.defineProperty(outer.next, "call", {
		value() {
			throw new Error("call property was read");
		},
	});
	consume(outer);
	for (const next of [() => 1, class {}]) {
		try {
			consume({ next });
		} catch (error) {
			events.push(error.name);
		}
	}
	const marker = {};
	try {
		consume({
			next() {
				throw marker;
			},
		});
	} catch (error) {
		events.push(error === marker);
	}
} else if (scenario === "fresh-next-results") {
	function source(values, finalValue) {
		let position = 0;
		const iterator = {
			[Symbol.iterator]() {
				return this;
			},
			next() {
				events.push(["next", this === iterator, arguments.length]);
				const done = position === values.length;
				const value = done ? finalValue : values[position++];
				return { done, value };
			},
			get return() {
				events.push("return lookup");
				return function () {
					events.push(["return", this === iterator, arguments.length]);
					return {};
				};
			},
		};
		return iterator;
	}

	const forOf = source([{ name: "loop" }, "last", "unused"], null);
	for (const value of forOf) {
		events.push(value);
		if (value === "last") break;
		forOf.next = () => {
			throw new Error("cached next was replaced");
		};
	}
	const [, afterElision] = source(["skipped", "destructured", "unused"], null);
	events.push(afterElision);
	events.push([...source(["spread", undefined], null)]);
	events.push(Array.from(source(["array"], null), (item) => item.toUpperCase()));
	events.push([...new Map(source([["map", 17]], null))]);
	events.push(await Promise.all(source([Promise.resolve("promise")], null)));

	const asyncOrder = [];
	const atCompletion = {
		then(resolve) {
			asyncOrder.push("awaited completion value");
			resolve("ignored");
		},
	};
	const settled = (async () => {
		for await (const value of source(["async"], atCompletion)) asyncOrder.push(value);
		asyncOrder.push("done");
	})();
	queueMicrotask(() => asyncOrder.push("interleaved"));
	await settled;
	events.push(asyncOrder);

	const publicIterator = source(["visible"], "terminal");
	const visible = publicIterator.next();
	const terminal = publicIterator.next();
	Object.freeze(visible);
	events.push(
		visible !== terminal,
		Object.getPrototypeOf(visible) === Object.prototype,
		Reflect.ownKeys(visible),
		visible,
		terminal,
	);
} else if (scenario === "map-mutation") {
	function keys() {
		const map = new Map([
			[{ id: 0 }, 0],
			[{ id: 1 }, 1],
			[{ id: 2 }, 2],
		]);
		for (const key of map.keys()) {
			const id = key.id;
			map.delete(key);
			if (id === 0)
				for (let index = 3; index < 24; index++) map.set({ id: index }, index);
			const padding = Array.from({ length: 12 }, (_, index) => ({ index }));
			events.push(key.id, padding.length);
		}
		events.push(map.size);
	}
	function values() {
		const map = new Map([
			[0, { id: 0 }],
			[1, { id: 1 }],
		]);
		let first = true;
		for (const value of map.values()) {
			if (first) {
				first = false;
				map.clear();
				map.set(2, { id: 2 });
			}
			const padding = Array.from({ length: 12 }, (_, index) => ({ index }));
			events.push(value.id, padding.length);
		}
	}
	keys();
	values();
} else if (scenario === "map-entry-exhaustion") {
	const source = new Map([
		[0, { label: "first" }],
		[1, { label: "deleted" }],
		[2, { label: "old" }],
	]);
	const otherCursor = source.entries();
	events.push(otherCursor.next().value);
	for (const [key, value] of source) {
		events.push([key, value.label]);
		if (key === 0) {
			source.clear();
			source.set("grown", { label: "new" });
			for (let index = 3; index < 19; index++)
				source.set(index, { label: String(index) });
			for (let index = 3; index < 18; index++) source.delete(index);
			events.push(otherCursor.next().value);
		}
	}
	source.set("after", { label: "after exhaustion" });
	events.push([...otherCursor], [...source]);
} else if (scenario === "map-protocols") {
	const map = new Map([
		[0, "zero"],
		[1, "one"],
		[2, "two"],
	]);
	const keys = map.keys();
	for (const key of keys) {
		keys.next = () => {
			throw new Error("captured next was replaced");
		};
		events.push(key);
		if (key === 0)
			events.push(Reflect.apply(Object.getPrototypeOf(keys).next, keys, []).value);
	}
	const values = map.values();
	values.next = function () {
		return this === values ? { done: true } : { value: "wrong", done: false };
	};
	for (const value of values) events.push(value);
	const retained = map.values();
	retained.return = function () {
		events.push("close", this === retained);
		return {};
	};
	for (const value of retained) {
		events.push(value);
		break;
	}
	for (const value of retained) events.push(value);
	map.set(3, "three");
	events.push(retained.next().done);
	const pairs = new Map([
		[
			["a", "b"],
			["c", "d"],
		],
	]);
	for (const [first, second] of pairs.keys()) events.push(first, second);
	for (const [first, second] of pairs.values()) events.push(first, second);
	const OriginalMap = Map;
	globalThis.Map = function () {
		return {
			keys() {
				return ["foreign-key"].values();
			},
			values() {
				return ["foreign-value"].values();
			},
		};
	};
	try {
		const foreign = new Map();
		for (const key of foreign.keys()) events.push(key);
		for (const value of foreign.values()) events.push(value);
	} finally {
		globalThis.Map = OriginalMap;
	}
} else if (scenario === "completion") {
	function results(list) {
		let index = 0;
		const iterator = {
			next() {
				return index < list.length ? list[index++] : { value: "end", done: true };
			},
			return() {
				events.push("return", index);
				return {};
			},
		};
		return { [Symbol.iterator]: () => iterator };
	}
	const symbol = Symbol("done");
	for (const done of [
		0,
		-0,
		"",
		null,
		undefined,
		NaN,
		0n,
		1,
		"no",
		{},
		[],
		symbol,
		1n,
		-1,
	]) {
		const seen = [];
		const list = [
			{ value: 1, done: false },
			{ value: 2, done },
			{ value: 3, done: false },
		];
		for (const value of results(list)) seen.push(value);
		events.push(typeof done, seen);
	}
	const doneGetter = { value: 5, done: false };
	Object.defineProperty(doneGetter, "done", {
		get() {
			events.push("done getter");
			return false;
		},
	});
	const valueGetter = { value: 6, done: false };
	Object.defineProperty(valueGetter, "value", {
		get() {
			events.push("value getter");
			return 7;
		},
	});
	const list = [
		{ value: 4, done: false },
		doneGetter,
		valueGetter,
		{ value: 8, done: false },
	];
	for (const value of results(list)) events.push(value);
	for (const primitive of [undefined, null, 1, "done", true, symbol]) {
		try {
			for (const value of results([{ value: 9, done: false }, primitive]))
				events.push(value);
		} catch (error) {
			events.push(error.constructor.name);
		}
	}
	for (const value of results([
		{ value: 1, done: false },
		{ value: 2, done: false },
	])) {
		events.push(value);
		break;
	}
	try {
		for (const value of results([{ value: 1, done: false }]))
			throw new Error(`body ${value}`);
	} catch (error) {
		events.push(error.message);
	}
	function first(iterable) {
		for (const value of iterable) return value;
	}
	events.push(first(results([{ value: 10, done: false }])));
	outer: for (const round of [1, 2]) {
		for (const value of results([
			{ value: round, done: false },
			{ value: 0, done: false },
		])) {
			events.push(value);
			continue outer;
		}
	}
	const [head] = results([
		{ value: "a", done: false },
		{ value: "b", done: false },
	]);
	events.push(head, [...results([{ value: "c", done: false }])]);
	const badReturn = {
		[Symbol.iterator]() {
			return { next: () => ({ value: 1, done: false }), return: () => 1 };
		},
	};
	try {
		for (const value of badReturn) break;
	} catch (error) {
		events.push(error.constructor.name);
	}
	try {
		for (const value of badReturn) throw new Error(`kept ${value}`);
	} catch (error) {
		events.push(error.message);
	}
} else if (scenario === "builtin-results") {
	function* generate(seed) {
		try {
			const sent = yield seed;
			yield sent;
		} finally {
			yield "cleanup";
		}
	}
	const describe = (result) =>
		[
			Object.getPrototypeOf(result) === Object.prototype,
			Object.isExtensible(result),
			JSON.stringify(Object.getOwnPropertyDescriptors(result)),
		].join(" ");
	const iterator = generate(1);
	const results = [
		iterator.next(),
		iterator.next("sent"),
		iterator.return("early"),
		iterator.next(),
		iterator.return("late"),
	];
	for (const result of results) events.push(describe(result));
	events.push(new Set(results).size);
	results[0].value = "changed";
	results[0].extra = true;
	delete results[1].done;
	const fresh = generate(2);
	events.push(describe(fresh.next()), describe(fresh.next()), describe(results[0]));
	events.push(describe(generate(3).return("unstarted")));
	try {
		generate(4).throw(new Error("unstarted"));
	} catch (error) {
		events.push(error.message);
	}
	const sources = [
		[1].values(),
		new Map([[1, 2]]).entries(),
		"ab".matchAll(/a/g),
		Iterator.from([1]).map((value) => value * 2),
	];
	for (const source of sources)
		events.push(describe(source.next()), describe(source.next()));
	const kept = [];
	for (let round = 0; round < 2_000; round++) {
		const live = generate(round);
		kept.push(live.next(), live.next(-round));
	}
	events.push(kept.reduce((sum, result) => sum + result.value + Number(result.done), 0));
} else if (scenario === "abrupt") {
	for (const key of ["done", "value"]) {
		const marker = { key };
		const result = { done: false };
		Object.defineProperty(result, key, {
			get() {
				throw marker;
			},
		});
		try {
			for (const value of iterable([result])) events.push(value);
		} catch (error) {
			events.push(error === marker, key);
		}
	}
} else throw new Error(`unknown scenario ${scenario}`);
console.log(JSON.stringify(events));
