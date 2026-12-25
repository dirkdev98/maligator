// Prints the attributes of every property of every built-in that the global object
// reaches, one line per property, and the integrity of every such object.
const queue = [
	["globalThis", globalThis],
	// Hosts put different objects on the global object's prototype chain. Visiting these
	// two first gives them, and what only they lead to, the same name everywhere.
	["Object.prototype", Object.prototype],
	["Function.prototype", Function.prototype],
];
const seen = new Set(queue.map(([, object]) => object));

function nameOf(key) {
	return typeof key === "symbol" ? "[" + String(key) + "]" : key;
}

function visit(path, value) {
	if ((typeof value !== "object" && typeof value !== "function") || value === null)
		return;
	if (seen.has(value)) return;
	seen.add(value);
	queue.push([path, value]);
}

for (const [path, object] of queue) {
	const integrity = [];
	if (Object.isExtensible(object)) integrity.push("extensible");
	if (Object.isSealed(object)) integrity.push("sealed");
	if (Object.isFrozen(object)) integrity.push("frozen");
	console.log("object " + path + "\t" + integrity.join(" "));
	const keys = Reflect.ownKeys(object).sort((left, right) =>
		nameOf(left) < nameOf(right) ? -1 : 1,
	);
	for (const key of keys) {
		const found = Reflect.getOwnPropertyDescriptor(object, key);
		const at = path + "." + nameOf(key);
		const attributes = ["get", "set", "writable", "enumerable", "configurable"].filter(
			(name) => found[name],
		);
		console.log(at + "\t" + attributes.join(" "));
		visit(at, found.value);
		visit("get " + at, found.get);
		visit("set " + at, found.set);
	}
	visit("prototype of " + path, Object.getPrototypeOf(object));
}
