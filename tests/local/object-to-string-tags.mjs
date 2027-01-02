const toString = Object.prototype.toString;
const getterCalls = [];

function receivers() {
	class Tagged {
		get [Symbol.toStringTag]() {
			getterCalls.push("Tagged");
			return "Tagged";
		}
	}
	class Plain {}
	class TaggedMap extends Map {
		get [Symbol.toStringTag]() {
			getterCalls.push("TaggedMap");
			return "TaggedMap";
		}
	}
	class PlainDate extends Date {}
	const onPrototype = (value, prototype) => Object.setPrototypeOf(value, prototype);
	const withTag = (value, tag) =>
		Object.defineProperty(value, Symbol.toStringTag, { value: tag });
	const dateWithGetter = Object.defineProperty(new Date(0), Symbol.toStringTag, {
		get() {
			getterCalls.push("date");
			return "OwnDate";
		},
	});
	const mapWithFields = Object.assign(new Map(), { a: 1, b: 2 });
	const arrayWithTag = [1, 2];
	Object.defineProperty(arrayWithTag, Symbol.toStringTag, { value: "OwnArray" });
	const reparentedArray = Object.setPrototypeOf([1], Object.prototype);
	const objectOnArrayPrototype = Object.setPrototypeOf({ a: 1 }, Array.prototype);
	const taggedBoolean = Object.defineProperty(Object(false), Symbol.toStringTag, {
		get() {
			getterCalls.push("boxed boolean");
			return "OwnBoolean";
		},
	});
	const dictionary = { a: 1, b: 2 };
	delete dictionary.a;
	const wide = {};
	for (let i = 0; i < 40; i++) wide["k" + i] = i;
	const wideTagged = { ...wide, [Symbol.toStringTag]: "Wide" };
	const args = (function () {
		return arguments;
	})(1, 2);
	return [
		["empty object", {}],
		["object", { a: 1, b: 2 }],
		["dictionary", dictionary],
		["wide", wide],
		["wide tagged", wideTagged],
		["array", []],
		["filled array", [1, 2, 3]],
		["string", "text"],
		["empty string", ""],
		["int", 7],
		["double", 1.5],
		["negative zero", -0],
		["nan", NaN],
		["boolean", false],
		["undefined", undefined],
		["null", null],
		["own tag", { [Symbol.toStringTag]: "Own" }],
		["own non-string tag", { [Symbol.toStringTag]: 5 }],
		[
			"own accessor tag",
			{
				get [Symbol.toStringTag]() {
					getterCalls.push("own");
					return "Getter";
				},
			},
		],
		["array own tag", arrayWithTag],
		["null prototype", Object.create(null)],
		["inherited tag", Object.create({ [Symbol.toStringTag]: "Proto" })],
		["class getter tag", new Tagged()],
		["class instance", new Plain()],
		["reparented array", reparentedArray],
		["object on Array.prototype", objectOnArrayPrototype],
		["arguments", args],
		["error", new TypeError("x")],
		["function", () => 1],
		["date", new Date(0)],
		["regexp", /x/],
		["map", new Map()],
		["map with fields", mapWithFields],
		["set", new Set()],
		["weak map", new WeakMap()],
		["array buffer", new ArrayBuffer(4)],
		["typed array", new Uint8Array(2)],
		["set iterator", new Set().values()],
		["date subclass", new PlainDate(0)],
		["map subclass with a getter", new TaggedMap()],
		["date own tag", withTag(new Date(0), "OwnDate")],
		["date own non-string tag", withTag(new Date(0), 5)],
		["date own getter tag", dateWithGetter],
		["date without prototype", onPrototype(new Date(0), null)],
		["regexp without prototype", onPrototype(/x/, null)],
		["map without prototype", onPrototype(new Map(), null)],
		["map on Object.prototype", onPrototype(new Map(), Object.prototype)],
		["regexp on Map.prototype", onPrototype(/x/, Map.prototype)],
		["date on a tagged prototype", onPrototype(new Date(0), withTag({}, "Given"))],
		["set on a proxy", onPrototype(new Set(), new Proxy({}, {}))],
		["promise", Promise.resolve()],
		["math", Math],
		["json", JSON],
		["Object.prototype", Object.prototype],
		["Array.prototype", Array.prototype],
		["String wrapper", new String("s")],
		["Number wrapper", new Number(1)],
		["Boolean wrapper", new Boolean(true)],
		["Boolean wrapper own getter", taggedBoolean],
		[
			"Boolean wrapper on Number.prototype",
			Object.setPrototypeOf(Object(false), Number.prototype),
		],
		[
			"BigInt wrapper on Object.prototype",
			Object.setPrototypeOf(Object(1n), Object.prototype),
		],
		["Symbol wrapper", Object(Symbol("s"))],
		["symbol", Symbol("s")],
		["bigint", 1n],
		["array proxy", new Proxy([], {})],
		["object proxy", new Proxy({}, {})],
	];
}

function describe(value) {
	try {
		return toString.call(value);
	} catch (error) {
		return error.constructor.name;
	}
}

function report(label) {
	for (const [name, value] of receivers()) console.log(label, name, describe(value));
	const { proxy, revoke } = Proxy.revocable([], {});
	revoke();
	console.log(label, "revoked proxy", describe(proxy));
	console.log(label, "getter calls", getterCalls.splice(0).join(","));
}

// Repeated calls over a few receivers keep the compiled call site hot.
function hot(values, rounds) {
	let length = 0;
	const seen = new Set();
	for (let i = 0; i < rounds; i++) {
		const tag = toString.call(values[i % values.length]);
		length += tag.length;
		seen.add(tag);
	}
	return `${length} getters ${getterCalls.splice(0).length} ${[...seen].join(" ")}`;
}

const hotValues = [
	{},
	[],
	"s",
	1,
	true,
	{ a: 1 },
	{ [Symbol.toStringTag]: "Hot" },
	new Date(0),
	/x/,
	new Map(),
];
report("initial");
console.log("hot", hot(hotValues, 7000));

if (process.env.MAL_TEST_CASE === "mutate") {
	Object.defineProperty(Object.prototype, Symbol.toStringTag, {
		value: "PatchedObject",
		writable: true,
		configurable: true,
	});
	Object.defineProperty(String.prototype, Symbol.toStringTag, {
		get() {
			getterCalls.push("String.prototype");
			return "PatchedString";
		},
		configurable: true,
	});
	Object.defineProperty(Date.prototype, Symbol.toStringTag, {
		value: "PatchedDate",
		configurable: true,
	});
	const mapTag = Object.getOwnPropertyDescriptor(Map.prototype, Symbol.toStringTag);
	Object.defineProperty(Map.prototype, Symbol.toStringTag, {
		get() {
			getterCalls.push("Map.prototype");
			return "PatchedMap";
		},
		configurable: true,
	});
	report("patched");
	console.log("hot patched", hot(hotValues, 7000));
	delete Object.prototype[Symbol.toStringTag];
	delete String.prototype[Symbol.toStringTag];
	delete Date.prototype[Symbol.toStringTag];
	Object.defineProperty(Map.prototype, Symbol.toStringTag, mapTag);
	report("restored");
	console.log("hot restored", hot(hotValues, 7000));
}
