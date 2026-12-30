// Reads of a name at the same sites from ordinary objects and from objects of other types that
// share their prototype and shape, and from tables whose entries come and go. Every line must
// match Node.
import * as namespace from "./site-name-receivers-namespace.mjs";

// The double is held over the read, so that the code around it has something to lose.
const reads = {
	kind: (object, held) => [object.kind, held],
	length: (object, held) => [object.length, held],
	callee: (object, held) => [object.callee, held],
	size: (object, held) => [object.size, held],
	lastIndex: (object, held) => [object.lastIndex, held],
	message: (object, held) => [object.message, held],
	byteLength: (object, held) => [object.byteLength, held],
	missing: (object, held) => [object.missing, held],
};

function answer(read, object) {
	try {
		const [value, held] = read(object, 1.5);
		if (held !== 1.5) return "lost";
		return typeof value === "function" ? "function" : `${typeof value} ${String(value)}`;
	} catch (error) {
		return error.constructor.name;
	}
}

function withFields(object, count, prefix = "f") {
	for (let at = 0; at < count; at++) object[prefix + at] = at;
	return object;
}

/** An object that keeps its names in a table instead of a shape. */
function withTable(object) {
	withFields(object, 100, "t");
	delete object.t50;
	return object;
}

function* generate() {
	yield 1;
}

const others = {
	string: () => new String("ab"),
	number: () => new Number(5),
	symbol: () => Object(Symbol("s")),
	map: () => new Map([[1, 2]]),
	set: () => new Set([1]),
	date: () => new Date(0),
	regexp: () => /x/g,
	error: () => new Error("text"),
	arguments: () =>
		(function () {
			return arguments;
		})(1, 2, 3),
	bytes: () => new Uint8Array(3),
	buffer: () => new ArrayBuffer(8),
	promise: () => Promise.resolve(1),
	generator: () => generate(),
	iterator: () => [][Symbol.iterator](),
	proxy: () => new Proxy({}, { get: (_, key) => `trapped ${String(key)}` }),
	array: () => [1, 2],
	function: () => function (_a, _b) {},
	bound: () => function (_a) {}.bind(null),
	class: () =>
		class {
			static kind = "static";
		},
};

const prototypes = {
	holder: () => ({
		kind: "inherited",
		length: "inherited",
		callee: "inherited",
		size: "inherited",
		lastIndex: "inherited",
		message: "inherited",
		byteLength: "inherited",
	}),
	empty: () => ({}),
	none: () => null,
	deep: () =>
		Object.create({ kind: "deep", length: "deep", size: "deep", message: "deep" }),
	table: () => Object.assign(withTable({}), { kind: "table", length: "table" }),
};

for (const [name, create] of Object.entries(prototypes)) {
	const prototype = create();
	const ordinary = [
		Object.create(prototype),
		withFields(Object.create(prototype), 2),
		withFields(Object.create(prototype), 40),
	];
	for (const [key, read] of Object.entries(reads)) {
		const line = [];
		const shared = new Set();
		for (const [type, make] of Object.entries(others)) {
			const other = Object.setPrototypeOf(make(), prototype);
			const answers = [];
			for (let round = 0; round < 4; round++) {
				// The sites know the ordinary objects when they meet the other one.
				for (const object of ordinary) shared.add(answer(read, object));
				answers.push(answer(read, other));
				// With a field an object has other storage, and keeps that without it.
				if (round === 1) other.extra = 1;
				if (round === 2) delete other.extra;
			}
			line.push(`${type}: ${answers.join(", ")}`);
		}
		console.log(name, key, [...shared].join(", "), "but", line.join("; "));
	}
}

const heir = Object.create(namespace);
const beside = [namespace, heir, Object.create({ kind: "inherited" }), {}, { length: 3 }];
for (const change of [() => {}, namespace.change]) {
	change();
	for (const read of [reads.kind, reads.length])
		for (let round = 0; round < 3; round++)
			console.log("namespace", beside.map((object) => answer(read, object)).join("; "));
}

// The site remembers where in the table the name was.
const tables = Array.from({ length: 6 }, (_, at) =>
	Object.assign(withTable({}), at === 1 ? { other: at } : { kind: `table ${at}` }),
);
const steps = {
	nothing() {},
	"a name in the place of another"() {
		delete tables[0].kind;
		tables[0].other = "not the kind";
		tables[1].kind = "later";
	},
	"an entry that is gone"() {
		delete tables[2].kind;
	},
	"other kinds of entries"() {
		Object.defineProperty(tables[3], "kind", { get: () => "computed" });
		Object.defineProperty(tables[4], "kind", { value: "constant", writable: false });
	},
	"a table that shrinks and grows"() {
		for (let at = 0; at < 99; at++) delete tables[5]["t" + at];
		withFields(tables[5], 300, "u");
	},
	"entries that come back"() {
		tables[0].kind = "again";
		tables[2].kind = "again";
	},
};
for (const [name, step] of Object.entries(steps)) {
	step();
	for (let round = 0; round < 3; round++)
		console.log(name, tables.map((object) => answer(reads.kind, object)).join("; "));
}
