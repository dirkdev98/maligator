import {
	inspectable,
	plain,
	registered,
	withGetter,
} from "./repeated-key-reads-keys.mjs";

/** One site for every read, whatever the key and the object are. */
function read(object, key) {
	return object[key];
}

const seen = [];
const note = (...values) => seen.push(values.map(String).join(" "));

class Base {
	get [withGetter]() {
		return `getter of ${this.name}`;
	}
}
Base.prototype[inspectable] = "inherited";

function make(index) {
	const object = new Base();
	object.name = `n${index}`;
	if (index % 2 === 0) object.extra = index;
	object[plain] = index;
	if (index % 3 === 0) object[inspectable] = `own ${index}`;
	return object;
}
const objects = Array.from({ length: 6 }, (_, index) => make(index));

function sameSymbol(objects, key) {
	let text = "";
	for (let round = 0; round < 40; round++)
		for (const object of objects) text += `${object[key]};`;
	return text.length + text.slice(-60);
}
note(sameSymbol(objects, plain));

function eachKind(objects, keys) {
	const counts = new Map();
	for (let round = 0; round < 30; round++)
		for (const key of keys)
			for (const object of objects) {
				const value = object[key];
				counts.set(value, (counts.get(value) ?? 0) + 1);
			}
	return [...counts].map(([value, count]) => `${String(value)}=${count}`).join();
}
note(eachKind(objects, [plain]));
note(eachKind(objects, [withGetter]));
note(eachKind(objects, [registered]));
note(
	eachKind(objects, [
		plain,
		"name",
		inspectable,
		"extra",
		"none",
		registered,
		withGetter,
	]),
);
note(
	eachKind([[1, 2], "text", { 0: "zero" }, 5, new Uint8Array(2)], [0, "length", plain]),
);

function changing(object, key) {
	const values = [];
	for (let round = 0; round < 24; round++) {
		values.push(object[key]);
		if (round === 4) delete object[key];
		if (round === 7) Base.prototype[key] = "from the prototype";
		if (round === 10) object[key] = "own again";
		if (round === 13)
			Object.defineProperty(object, key, { get: () => "got", configurable: true });
		if (round === 16)
			Object.defineProperty(object, key, { value: "data", writable: true });
		if (round === 18) Object.setPrototypeOf(object, null);
		if (round === 20) Object.freeze(object);
	}
	delete Base.prototype[key];
	return values.join();
}
note(changing(make(1), plain));
note(changing(make(2), "name"));
note(changing(make(3), registered));

function missing(key) {
	const prototype = {};
	const object = Object.assign(Object.create(prototype), { a: 1 });
	const values = [];
	for (let round = 0; round < 9; round++) {
		values.push(object[key]);
		if (round === 3) prototype[key] = "inherited";
		if (round === 6) delete prototype[key];
	}
	return values.join();
}
note(missing(registered));
note(missing("absent name"));
note(missing(Symbol("fresh")));

function dictionary() {
	const table = {};
	for (let index = 0; index < 300; index++) table[`key${index}`] = index;
	let sum = 0;
	for (let round = 0; round < 3; round++)
		for (let index = 0; index < 310; index++) sum += table[`key${index}`] ?? 1000;
	table[plain] = "of the table";
	return `${sum} ${read(table, plain)} ${read(table, registered)}`;
}
note(dictionary());

function thrown(object, key) {
	try {
		return object[key];
	} catch (error) {
		return error.constructor.name;
	}
}
for (const object of [undefined, null, {}, objects[0]]) note(thrown(object, plain));
const proxy = new Proxy({}, { get: (_, key) => `trapped ${String(key)}` });
for (let round = 0; round < 3; round++) note(read(proxy, plain), read(objects[1], plain));
for (const key of ["name", plain, "name", plain, registered, plain])
	note(read(objects[2], key));

const closures = [plain, inspectable, "name"].map((key) => (object) => object[key]);
for (let round = 0; round < 4; round++)
	note(...closures.map((get) => String(get(objects[3]))));

console.log(seen.join("\n"));
