// Accesses by a key that only the compiler's passes find to be a constant string. Every line
// must match Node.

const read = (object, key) => object[key];
const write = (object, key, value) => {
	object[key] = value;
	return object;
};
const attempt = (run) => {
	try {
		const value = run();
		return typeof value === "function" ? "function " + value.name : JSON.stringify(value);
	} catch (error) {
		// The other messages name the object, for which there are more ways than one.
		return (
			error.name + (/^Cannot (read|set) properties/.exec(error.message)?.input ?? "")
		);
	}
};

const objects = {
	record: () => ({ name: "n", 3: "three", "": "empty", "-0": "zero", NaN: "nan" }),
	array: () => Object.assign([1, 2, 3, 4], { name: "listed", 4294967295: "past" }),
	doubles: () => new Float64Array([1, 2, 3, 4]),
	text: () => "text",
	func: () => function named() {},
	created: () => Object.create({ name: "inherited", 3: "from its parent" }),
	frozen: () => Object.freeze({ name: "kept" }),
	nothing: () => null,
	missing: () => undefined,
};

for (const [name, create] of Object.entries(objects)) {
	console.log(
		name,
		attempt(() => read(create(), "name")),
		attempt(() => read(create(), "3")),
		attempt(() => read(create(), "")),
		attempt(() => read(create(), "-0")),
		attempt(() => read(create(), "NaN")),
		attempt(() => read(create(), "4294967295")),
		attempt(() => read(create(), "length")),
		attempt(() => read(create(), "constructor")),
	);
	console.log(
		name,
		attempt(() => write(create(), "name", "written").name),
		attempt(() => write(create(), "3", 9)[3]),
		attempt(() => write(create(), "", 9)[""]),
		attempt(() => write(create(), "-0", 9)["-0"]),
		attempt(() => write(create(), "NaN", 9)["NaN"]),
		attempt(() => Object.keys(write(create(), "4294967295", 9)).join()),
		attempt(() => write(create(), "length", 1).length),
		attempt(() => write(create(), "__proto__", { name: "parent" }).name),
	);
}

/** One place that sees objects of more shapes than a site remembers. */
let total = 0;
for (let at = 0; at < 400; at++) {
	const object = { ["f" + (at % 9)]: at, value: at };
	total += read(write(object, "value", at + 1), "value");
}
console.log(total);

// The keys of a TypeScript enum's table, as its emitted code writes them.
var Kind;
(function (Kind) {
	Kind[(Kind["First"] = 0)] = "First";
	Kind[(Kind["Second"] = 1)] = "Second";
	Kind["Third"] = "third";
})(Kind || (Kind = {}));
console.log(JSON.stringify(Kind), Object.keys(Kind).join());
