// Prototypes whose methods and counters get another value while sites read other names through them.
function same(name, actual, expected) {
	if (!Object.is(actual, expected)) throw new Error(`FAIL ${name}: ${String(actual)}`);
}

const method = () => 0;
const prototype = Object.create(
	{ distant: 5 },
	{
		extent: { get: () => 7, configurable: true },
	},
);
prototype.probe = 3;
prototype.swapped = method;
const elsewhere = { swapped: method };
const receiver = Object.create(prototype);
const readProbe = (value) => value.probe;
const readDistant = (value) => value.distant;
const readAbsent = (value) => value.absent;
const readGetter = (value) => value.extent;

// With "control" the stores go to an object that no site reads through.
const target = process.argv[2] === "control" ? elsewhere : prototype;
for (let round = 0; round < 50; round++) {
	target.swapped = round % 2 === 0 ? readProbe : method;
	same("probe", readProbe(receiver), 3);
	same("distant", readDistant(receiver), 5);
	same("absent", readAbsent(receiver), undefined);
	same("getter", readGetter(receiver), 7);
}

const readSwapped = (value) => value.swapped;
const store = (object, name, value) => (object[name] = value);
const ways = [
	(object, value) => (object.swapped = value),
	(object, value) => store(object, "swapped", value),
	// The same text as another string.
	(object, value) => store(object, ["swap", "ped"].join(""), value),
	(object, value) => Reflect.set(object, "swapped", value),
	(object, value) => Object.assign(object, { swapped: value }),
	(object, value) => Object.defineProperty(object, "swapped", { value }),
];
for (let round = 0; round < 12; round++)
	for (const way of ways) {
		const value = { round };
		way(prototype, value);
		same("swapped", readSwapped(receiver), value);
		same("probe after it", readProbe(receiver), 3);
	}

const label = Symbol("label");
const other = Symbol("other");
prototype[label] = 0;
prototype[other] = 9;
const readLabel = (value) => value[label];
const readOther = (value) => value[other];
for (let round = 1; round < 20; round++) {
	prototype[label] = round;
	same("symbol", readLabel(receiver), round);
	same("other symbol", readOther(receiver), 9);
}

class Base {
	static count = 0;
	static names = "base";
	constructor() {
		Base.count++;
	}
}
class Derived extends Base {}
const readCount = (constructor) => constructor.count;
for (let round = 1; round < 40; round++) {
	new Derived();
	same("counter", readCount(Derived), round);
	same("static", Derived.names, "base");
}

// A site that turns to the name of a value that was replaced before.
const readStatic = (constructor, name) => constructor[name];
for (let round = 0; round < 10; round++) {
	for (const name of ["names", "count"]) {
		for (const value of [round, -1]) {
			Base.count = value;
			same(
				"static by name",
				readStatic(Derived, name),
				name === "count" ? value : "base",
			);
		}
	}
}

function Plain() {}
Object.setPrototypeOf(class extends Plain {}, Plain);
const first = Plain.prototype;
const second = {};
const isPlain = (value) => value instanceof Plain;
for (let round = 0; round < 20; round++) {
	Plain.prototype = round % 2 === 0 ? second : first;
	same("instance", isPlain(new Plain()), true);
	same("older instance", isPlain(Object.create(first)), round % 2 === 1);
}

// A constructor that its own instances inherit from.
function Inherited() {
	this.place = 1;
}
Inherited.prototype = Object.create(Inherited);
for (let round = 0; round < 50; round++) new Inherited();
let placed = 0;
Object.defineProperty(Inherited, "place", { set: (value) => (placed += value) });
for (let round = 1; round < 3; round++) {
	same("field that got a setter", Object.hasOwn(new Inherited(), "place"), false);
	same("setter", placed, round);
}

// What changes more than the value reaches every name.
prototype.probe = 4;
same("value", readProbe(receiver), 4);
receiver.probe = 1;
same("own", readProbe(receiver), 1);
delete receiver.probe;
Object.defineProperty(prototype, "probe", { get: () => 6, configurable: true });
same("accessor", readProbe(receiver), 6);
delete prototype.probe;
same("gone", readProbe(receiver), undefined);
prototype.absent = 8;
same("added", readAbsent(receiver), 8);
prototype.distant = 2;
same("nearer", readDistant(receiver), 2);
console.log("inherited-overwrite-validity PASS");
