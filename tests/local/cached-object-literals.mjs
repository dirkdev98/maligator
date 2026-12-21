function record(orchard, label) {
	const __proto__ = "own data";
	return { orchard, label, __proto__ };
}

function read(record) {
	return record.orchard;
}

let inheritedReads = 0;
let inheritedWrites = 0;
Object.defineProperty(Object.prototype, "orchard", {
	get() {
		inheritedReads++;
		return "inherited";
	},
	set() {
		inheritedWrites++;
	},
});
Object.freeze(Object.prototype);
const first = record({ strong: "first" }, 1);
const second = record({ strong: "second" }, 2);
const desc = Object.getOwnPropertyDescriptor(first, "orchard");
console.log(
	"fresh",
	Object.getPrototypeOf(first) === Object.prototype,
	first !== second,
	read(first).strong,
	read(second).strong,
	first.__proto__,
	Object.keys(first).join(","),
	desc.writable,
	desc.enumerable,
	desc.configurable,
	inheritedReads,
	inheritedWrites,
);

Object.defineProperty(first, "orchard", { get: () => "own getter" });
console.log("redefined", read(first), read(second).strong);
delete first.orchard;
first.extra = 3;
console.log("deleted", read(first), Object.keys(first).join(","), inheritedReads);
const third = record({ strong: "third" }, 4);
console.log("reused", read(third).strong, third.label, Object.keys(third).join(","));

function prototypeLiteral(proto, __proto__) {
	return { __proto__: proto, __proto__, other: 1 };
}
const proto = Object.freeze({ inherited: 7 });
for (const parent of [proto, null, 3]) {
	const literal = prototypeLiteral(parent, 5);
	console.log(
		"prototype",
		Object.getPrototypeOf(literal) === (parent === 3 ? Object.prototype : parent),
		Object.keys(literal).join(","),
		literal.__proto__,
		literal.inherited,
	);
}

const trace = [];
function note(label, result) {
	trace.push(label);
	return result;
}
function duplicate(seed) {
	return {
		a: note("first", seed),
		b: note("middle", seed + 1),
		a: note("last", seed + 2),
	};
}
console.log(
	"duplicate",
	JSON.stringify(duplicate(7)),
	JSON.stringify(duplicate(8)),
	trace.join(","),
);

function accessor(seed) {
	return {
		get a() {
			return this.seed;
		},
		set a(value) {
			this.seed = value;
		},
		seed,
	};
}
const accessed = accessor(1);
accessed.a = 10;
console.log("accessors", accessed.a, accessor(2).a, Object.keys(accessed).join(","));

const spread = {
	z: 0,
	10: 10,
	[note("computed", "1")]: 1,
	...{
		get copied() {
			return note("spread", 3);
		},
	},
	"01": 1,
	z: note("overwrite", 2),
};
console.log(
	"order",
	Object.keys(spread).join(","),
	JSON.stringify(spread),
	trace.slice(-3).join(","),
);
