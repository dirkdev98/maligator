import { runInContext, createContext } from "node:vm";

const context = createContext({});
const foreign = runInContext(
	`({
	Object, Array,
	keys: (value) => { const seen = []; for (const key of Object.keys(value)) seen.push(key); return seen.join(); },
	has: (value, key) => [key in value, Object.hasOwn(value, key), value[key]].join(),
	record: { alpha: 1, beta: 2 },
	prototype: Object.prototype,
})`,
	context,
);
const own = Object;
const listed = (namespace, value) => {
	globalThis.Object = namespace;
	try {
		const seen = [];
		for (const key of Object.keys(value)) seen.push(key);
		return seen.join();
	} finally {
		globalThis.Object = own;
	}
};
const has = (value, key) => [key in value, Object.hasOwn(value, key), value[key]].join();
const record = { alpha: 1, beta: 2 };
const show = (label) =>
	console.log(
		label,
		[record, foreign.record].map((value) => [
			listed(own, value),
			listed(foreign.Object, value),
			foreign.keys(value),
			has(value, "alpha"),
			has(value, "added"),
			foreign.has(value, "added"),
		]),
	);

show("intact");
show("again");

const iterate = foreign.Array.prototype[Symbol.iterator];
const caught = [];
foreign.Array.prototype[Symbol.iterator] = function () {
	caught.push(this);
	this.push("pushed");
	return iterate.call(this);
};
show("an iterator of the other realm");
foreign.Array.prototype[Symbol.iterator] = iterate;
console.log(caught.length, new Set(caught).size === caught.length);
show("restored");

foreign.prototype.added = "foreign";
show("a name on the other realm's prototype");
delete foreign.prototype.added;
show("deleted again");
Object.setPrototypeOf(record, foreign.prototype);
foreign.prototype.added = "both";
show("a shared prototype");
