const collect = globalThis.__mal_collect_garbage ?? globalThis.gc ?? (() => {});
const kind = process.env.SET_COPY_CASE ?? "members";

function check(condition, message) {
	if (!condition) throw new Error(message);
}

if (kind === "members") {
	const first = {};
	const last = Symbol("last");
	const source = new Set([first, "removed", -0, NaN, 5n, last]);
	const cursor = source.values();
	check(cursor.next().value === first, "source cursor starts at the first key");
	source.delete("removed");
	const copy = new Set(source);
	collect();
	const members = Array.from(copy);
	check(
		members.length === 5 &&
			members[0] === first &&
			Object.is(members[1], 0) &&
			Number.isNaN(members[2]) &&
			members[3] === 5n &&
			members[4] === last,
		"copy preserves live keys and their order through collection",
	);
	source.clear();
	check(copy.has(first) && copy.has(last), "source changes cannot change the copy");
	copy.add("copy only");
	source.add("source only");
	check(cursor.next().value === "source only", "copy leaves the source cursor live");
	check(!source.has("copy only") && !copy.has("source only"), "copy owns its storage");
} else if (kind === "iterator") {
	let gets = 0;
	let calls = 0;
	const source = new Set([1, 2]);
	Object.defineProperty(source, Symbol.iterator, {
		get() {
			gets++;
			collect();
			return function () {
				calls++;
				return [3, 4].values();
			};
		},
	});
	const copy = new Set(source);
	check(gets === 1 && calls === 1, "constructor uses the source's iterator once");
	check(Array.from(copy).join(",") === "3,4", "custom iteration determines membership");
} else if (kind === "next") {
	const source = new Set([1, 2]);
	const prototype = Object.getPrototypeOf(source.values());
	const previous = Object.getOwnPropertyDescriptor(prototype, "next");
	let calls = 0;
	let copy;
	Object.defineProperty(prototype, "next", {
		value() {
			collect();
			return calls++ === 0 ? { value: 5, done: false } : { done: true };
		},
	});
	try {
		copy = new Set(source);
	} finally {
		Object.defineProperty(prototype, "next", previous);
	}
	check(calls === 2, "constructor uses the replaced next method through exhaustion");
	check(Array.from(copy).join(",") === "5", "replaced next determines membership");
} else if (kind === "adder") {
	const source = new Set([1, 2]);
	const add = Set.prototype.add;
	let gets = 0;
	function Derived() {}
	Derived.prototype = Object.create(Set.prototype, {
		add: {
			get() {
				gets++;
				Reflect.apply(add, this, [0]);
				source.delete(1);
				source.add(3);
				collect();
				return add;
			},
		},
	});
	const copy = Reflect.construct(Set, [source], Derived);
	check(
		gets === 1 && copy instanceof Derived,
		"constructor captures the inherited adder",
	);
	check(
		Array.from(copy).join(",") === "0,2,3",
		"copy follows the adder getter's effects",
	);
}

console.log("result: PASS");
