function createLiteral(seed) {
	return {
		[Symbol.iterator]() {
			return this.seed;
		},
		seed,
		"[Symbol.iterator]": "string key",
		[Symbol["toStringTag"]]: () => seed,
		last: seed + 1,
	};
}

const literal = createLiteral(11);
const copied = { ...literal };
function keys(object) {
	return Reflect.ownKeys(object).map((key) =>
		typeof key === "symbol" ? String(key) : key,
	);
}
console.log("shape", JSON.stringify(keys(literal)), JSON.stringify(keys(copied)));
console.log(
	"methods",
	literal[Symbol.iterator](),
	literal[Symbol.iterator].name,
	copied[Symbol.toStringTag](),
	copied[Symbol.toStringTag].name,
	literal["[Symbol.iterator]"],
);
const method = Object.getOwnPropertyDescriptor(literal, Symbol.iterator);
console.log(
	"descriptor",
	method.configurable,
	method.enumerable,
	method.writable,
	Object.hasOwn(method.value, "prototype"),
);

function mutateSymbolField(seed) {
	const record = { [Symbol.toStringTag]: seed };
	record[Symbol.toStringTag] = seed + 1;
	const updated = Object.getOwnPropertyDescriptor(record, Symbol.toStringTag).value;
	delete record[Symbol.toStringTag];
	return [updated, Object.hasOwn(record, Symbol.toStringTag)];
}
console.log("mutation", JSON.stringify(mutateSymbolField(4)));

const trace = [];
function key(label, result) {
	trace.push(label);
	return {
		[Symbol.toPrimitive](hint) {
			trace.push(hint);
			return result;
		},
	};
}
function value(label, result) {
	trace.push(label);
	return result;
}
const ordered = {
	[key("key1", "same")]: value("value1", 1),
	...{
		get spread() {
			return value("spread", 2);
		},
	},
	[key("key2", "same")]: value("value2", 3),
	[key("index", 2)]: value("value3", 4),
};
console.log("order", trace.join(","), JSON.stringify(ordered));
try {
	({
		before: value("before", 5),
		[{
			[Symbol.toPrimitive]() {
				throw new Error("key failure");
			},
		}]: value("never", 6),
		after: value("also never", 7),
	});
} catch (error) {
	console.log("abrupt", error.message, trace.slice(-1).join(","));
}

const proto = {
	get answer() {
		return this.seed * 2;
	},
};
const home = {
	__proto__: proto,
	["__proto__"]: "own",
	seed: 9,
	[Symbol.iterator]() {
		return super.answer;
	},
	get [Symbol.toStringTag]() {
		return super.answer + 1;
	},
	set [Symbol.toStringTag](newSeed) {
		this.seed = newSeed;
	},
};
home[Symbol.toStringTag] = 15;
const tag = Object.getOwnPropertyDescriptor(home, Symbol.toStringTag);
console.log(
	"home",
	home[Symbol.iterator].call({ seed: 20 }),
	home[Symbol.iterator].name,
	home[Symbol.toStringTag],
	tag.get.name,
	tag.set.name,
	home.__proto__,
	Object.getPrototypeOf(home) === proto,
);

const duplicates = {
	[Symbol.iterator]() {
		return "first";
	},
	[Symbol.toStringTag]: 5,
	[Symbol.iterator]() {
		return "last";
	},
};
console.log(
	"duplicates",
	JSON.stringify(keys(duplicates)),
	duplicates[Symbol.iterator](),
);

function shadowed(Symbol) {
	return {
		seed: 3,
		[Symbol.iterator]() {
			return this.seed;
		},
	};
}
const shadow = shadowed({ iterator: "custom" });
console.log("shadow", shadow.custom(), shadow.custom.name);
if (process.env.MAL_TEST_MUTABLE_SYMBOL === "1") {
	const original = globalThis.Symbol;
	globalThis.Symbol = { iterator: "replacement", toStringTag: "tag" };
	const replaced = createLiteral(7);
	globalThis.Symbol = original;
	console.log(
		"mutable",
		replaced.replacement(),
		replaced.replacement.name,
		replaced.tag.name,
	);
}
