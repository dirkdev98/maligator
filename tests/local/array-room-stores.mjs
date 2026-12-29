// Every case goes through the same compiled write, first to a hole or past the last element of
// an Array and then the way that the receiver allows.
function storeAt(array, key, value) {
	array[key] = value;
}

function attempt(array, key, value) {
	try {
		storeAt(array, key, value);
		return "stored";
	} catch (error) {
		return error.constructor.name;
	}
}

function report(name, ...values) {
	console.log(name, JSON.stringify(values));
}

function collect() {
	globalThis.gc?.();
}

function filled(length, from, to, step) {
	const array = new Array(length);
	for (let index = from; index !== to; index += step) storeAt(array, index, { index });
	return array;
}

const forward = filled(200, 0, 200, 1);
const backward = filled(20, 19, -1, -1);
const partly = filled(12, 3, 9, 1);
collect();
report(
	"declared length",
	forward.every((value, index) => value.index === index),
	backward.map((value) => value.index),
	partly.length,
	Object.keys(partly),
);

const old = new Array(64);
collect();
collect();
for (let index = 0; index < old.length; index++) storeAt(old, index, [`young ${index}`]);
collect();
report("old array", old.flat().join().length, old[63]);

const grown = [];
for (let index = 0; index < 100; index++)
	storeAt(grown, grown.length, index % 3 ? index : `${index}`);
report("at the length", grown.length, grown.slice(-4));

const holes = [0, , 2, , ,];
storeAt(holes, 1, "one");
storeAt(holes, 4, "four");
report("holes", holes, 3 in holes, holes.length);

const closed = Object.preventExtensions([0, , 2]);
const closedRoom = Object.preventExtensions(new Array(4));
report("closed", attempt(closed, 1, 1), attempt(closed, 2, 3), 1 in closed);
report("closed with room", attempt(closedRoom, 0, 1), 0 in closedRoom, closedRoom.length);

const fixedLength = new Array(3);
Object.defineProperty(fixedLength, "length", { writable: false });
report(
	"fixed length",
	[0, 1, 2, 3].map((key) => attempt(fixedLength, key, key)),
	fixedLength,
);

const parent = [0, , 2];
const child = Object.create(parent);
const read = (object, key) => object[key];
const before = [read(child, 1), read(child, 3)];
storeAt(parent, 1, "filled");
storeAt(parent, 3, "added");
report("prototype", before, read(child, 1), read(child, 3));

const intercepted = [];
const intercepting = Object.create(Array.prototype, {
	1: { set: (value) => intercepted.push(value) },
	3: { value: "inherited", writable: false },
});
const heir = Object.setPrototypeOf([0, , 2], intercepting);
const heirWithRoom = Object.setPrototypeOf(new Array(4), intercepting);
storeAt(heir, 1, "hole");
storeAt(heirWithRoom, 0, "own");
storeAt(heirWithRoom, 1, "room");
report("inherited element", intercepted, attempt(heir, 3, 3), Object.keys(heir));
report("inherited element with room", Object.keys(heirWithRoom));

const named = Object.assign(new Array(3), { name: "named" });
storeAt(named, 0, "first");
storeAt(named, 3, "fourth");
report("named", Object.entries(named), named.length);

const freezing = [];
report(
	"frozen by the value",
	(() => {
		try {
			freezing[0] = (Object.freeze(freezing), 1);
			return "stored";
		} catch (error) {
			return error.constructor.name;
		}
	})(),
	freezing.length,
);
