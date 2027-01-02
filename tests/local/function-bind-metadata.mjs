const lines = [];
const log = (...parts) => lines.push(parts.join(" "));

function describe(label, bound) {
	const length = Object.getOwnPropertyDescriptor(bound, "length");
	const name = Object.getOwnPropertyDescriptor(bound, "name");
	log(
		label,
		JSON.stringify(bound.name),
		String(bound.length),
		Reflect.ownKeys(bound).map(String).join(","),
		[length, name]
			.map((d) => `${d.writable}/${d.enumerable}/${d.configurable}`)
			.join(";"),
	);
}

function pair(a, b) {
	return [this?.tag, a, b].join(":");
}
for (const args of [[], [1], [1, 2], [1, 2, 3]])
	describe(`pair/${args.length}`, pair.bind(null, ...args));
log("call", pair.bind({ tag: "t" }, "x")("y"));

const make = () =>
	function made(v, w, x) {
		return v + 1;
	};
const first = make().bind(null);
const second = make().bind(null, 7);
describe("made/first", first);
describe("made/second", second);
log("made/call", first(2), second());

function bindWithTransientPrototype() {
	const target = make();
	Object.setPrototypeOf(target, { marker: "original prototype" });
	const bound = Reflect.apply(Function.prototype.bind, target, [null, 8]);
	Object.setPrototypeOf(target, null);
	return bound;
}
const customBound = bindWithTransientPrototype();
const collect = globalThis.__mal_collect_garbage ?? globalThis.gc ?? (() => {});
collect();
log("bound prototype", Object.getPrototypeOf(customBound).marker, customBound(2, 3));

describe("anonymous", [function () {}][0].bind());
describe("arrow", ((a) => a).bind());
const key = "computed" + Math.floor(Math.random() * 1);
const symbol = Symbol("desc");
const computed = { [key]: function (a) {}, [symbol]: function () {} };
describe("computed", computed[key].bind(null));
describe("computed/again", computed[key].bind(null));
describe("symbol", computed[symbol].bind(null));
describe("method", { method(a, b) {} }.method.bind(null));
describe(
	"class",
	class Point {
		constructor(x, y) {}
	}.bind(null),
);
describe("native", Math.max.bind(null, 1));
describe("bound/bound", pair.bind(null, 1).bind(null, 2));

function renamed(a) {}
Object.defineProperty(renamed, "name", { value: "other" });
describe("renamed", renamed.bind(null));
function unnamed(a, b) {}
delete unnamed.name;
describe("deleted-name", unnamed.bind(null));
function nonstring(a) {}
Object.defineProperty(nonstring, "name", { value: 42 });
describe("nonstring-name", nonstring.bind(null));
function frozen(a, b, c) {}
Object.freeze(frozen);
describe("frozen", frozen.bind(null, 1));
function extra(a, b) {}
extra.custom = 1;
describe("extra-property", extra.bind(null));

for (const length of [Infinity, -Infinity, NaN, -0, 2.5, -3, 2 ** 40, "4"]) {
	function sized() {}
	Object.defineProperty(sized, "length", { value: length });
	describe(`length/${String(length)}`, sized.bind(null, 1));
}
function noLength() {}
delete noLength.length;
describe("deleted-length", noLength.bind(null));

const order = [];
function observed(a) {}
Object.defineProperty(observed, "length", {
	get() {
		order.push("length");
		return 3;
	},
});
Object.defineProperty(observed, "name", {
	get() {
		order.push("name");
		return "seen";
	},
});
describe("getters", observed.bind(null));
log("getter-order", order.join(","));

function throwing() {}
Object.defineProperty(throwing, "name", {
	get() {
		throw new Error("name getter");
	},
});
try {
	throwing.bind(null);
} catch (error) {
	log("throwing-name", error.message);
}

const traps = [];
const proxy = new Proxy(function target(a, b) {}, {
	getOwnPropertyDescriptor(t, k) {
		traps.push(`gopd:${String(k)}`);
		return Reflect.getOwnPropertyDescriptor(t, k);
	},
	get(t, k) {
		traps.push(`get:${String(k)}`);
		return Reflect.get(t, k);
	},
	getPrototypeOf(t) {
		traps.push("getPrototypeOf");
		return Reflect.getPrototypeOf(t);
	},
});
describe("proxy", proxy.bind(null));
log("proxy-traps", traps.join(","));

function weighted(a, b, c, d) {
	return a + b + c + d;
}
const kept = [];
const binds = 20000;
let total = 0;
for (let i = 0; i < binds; i++) {
	const bound = weighted.bind(null, i, 1);
	total += bound(2, 3);
	if (i % 997 === 0) kept.push(bound);
}
log(
	"loop",
	binds,
	total,
	kept.length,
	kept.every((b) => b.name === "bound weighted" && b.length === 2),
);
log("loop-calls", kept.map((b) => b(0, 0)).join(","));

console.log(lines.join("\n"));
