const symbol = Symbol("symbol");
const results = {};

/** The same read in the program and in code compiled while it runs. */
const readers = (compiled, source) => [compiled, new Function(`return ${source}`)()];
const everywhere = (reads, objects, count = 1) =>
	reads.map((read) => {
		let seen;
		for (let round = 0; round < count; round++) seen = objects.map((it) => read(it));
		return seen.map(String);
	});

/** Objects of several layouts, each with `prototype`, and one that keeps an element as well. */
const layouts = (prototype) =>
	[{}, { a: 1 }, { b: 1 }, { c: 1, d: 2 }, { a: 1, 0: "element" }].map((own) =>
		Object.assign(Object.create(prototype), own),
	);

{
	const reads = readers((it) => it.late, "(it) => it.late");
	const root = {};
	const prototype = Object.create(root);
	const objects = layouts(prototype);
	const seen = [everywhere(reads, objects, 20)];
	for (const holder of [root, prototype]) {
		holder.late = `on ${holder === root ? "the root" : "the prototype"}`;
		seen.push(everywhere(reads, objects, 20));
		holder.late = "changed";
		seen.push(everywhere(reads, objects));
	}
	delete prototype.late;
	seen.push(everywhere(reads, objects));
	Object.defineProperty(prototype, "late", {
		configurable: true,
		get() {
			return `getter for ${Object.keys(this)}`;
		},
	});
	seen.push(everywhere(reads, objects, 20));
	delete prototype.late;
	delete root.late;
	seen.push(everywhere(reads, objects, 20));
	objects[1].late = "own";
	Object.setPrototypeOf(objects[2], { late: "of another prototype" });
	Object.setPrototypeOf(objects[3], null);
	seen.push(everywhere(reads, objects));
	results["a read sees what changes on the prototypes of every layout"] = seen;
}

{
	const reads = readers((it) => it.shared, "(it) => it.shared");
	const like = (prototype) => Object.assign(Object.create(prototype), { a: 1 });
	const objects = [{ shared: "one" }, { shared: "two" }, { shared: undefined }, {}, null];
	const alike = objects.map(like);
	const seen = [everywhere(reads, alike, 20)];
	objects[3].shared = "three";
	objects[1].shared = "four";
	seen.push(everywhere(reads, alike));
	results["objects of one layout answer for their own prototype"] = seen;
}

{
	const reads = readers((it) => it.field, "(it) => it.field");
	const fields = [
		{ field: 1 },
		{ a: 1, field: 2 },
		{ field: 3, b: 1 },
		{ c: 1, d: 1, field: 4 },
		{ e: 1, f: 1, g: 1, field: 5 },
		{ 0: "element", field: 6 },
		Object.freeze({ field: 7 }),
		Object.assign([], { field: 8 }),
		Object.assign(() => {}, { field: 9 }),
		{ field: undefined },
		{ other: 1 },
	];
	const seen = [everywhere(reads, fields, 20)];
	for (const [at, object] of fields.entries()) if (at < 6) object.field = -at;
	seen.push(everywhere(reads, fields));
	delete fields[0].field;
	delete fields[5].field;
	Object.defineProperty(fields[1], "field", { get: () => "getter" });
	fields[10].field = "added";
	seen.push(everywhere(reads, fields, 20));
	results["one site reads the fields of more layouts than it remembers"] = seen;
}

{
	const reads = [
		(it) => it[symbol],
		new Function("name", "return (it) => it[name]")(symbol),
	];
	const prototype = {};
	const objects = [
		...layouts(prototype),
		{ [symbol]: "own" },
		{ a: 1, [symbol]: "second" },
		[],
		new Map(),
		new Proxy({}, { get: (_, name) => `trap for ${String(name)}` }),
	];
	const seen = [everywhere(reads, objects, 20)];
	prototype[symbol] = "inherited";
	seen.push(everywhere(reads, objects, 20));
	delete prototype[symbol];
	seen.push(everywhere(reads, objects));
	results["a symbol names a property the way a string does"] = seen;
}

{
	/** The receiver is mostly text here, and what a site learned from an object doesn't fit that. */
	const inRow = (it) => {
		const first = it.length;
		const second = it.missing;
		const third = it.trim;
		return [first, second, third === undefined, it.missing, it.length];
	};
	const parse = (text) => {
		let rest = text.trim();
		const scheme = /^a:/.exec(rest);
		if (scheme) rest = rest.substr(scheme[0].length);
		if (rest.match(/^x/)) rest = rest.substr(1);
		return [rest, rest.missing, rest.slashes, rest.length];
	};
	const values = ["text", { length: 3 }, 1, [1, 2], true, { missing: "there" }, "", 2n];
	const seen = ["a:xb", "xc", "d"].map(parse);
	for (let round = 0; round < 20; round++) seen[3] = values.map(inRow);
	results["reads in a row of a value that is no object find its prototype"] = JSON.parse(
		JSON.stringify(seen, (_, value) => (value === undefined ? "undefined" : value)),
	);
}

console.log(JSON.stringify(results));
