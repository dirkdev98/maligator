import {
	Duplex,
	PassThrough,
	Readable,
	Stream,
	Transform,
	Writable,
	setDefaultHighWaterMark,
} from "node:stream";

function readable(options) {
	const stream = new Readable(options);
	return [
		stream.readableHighWaterMark,
		stream.readableObjectMode,
		Object.hasOwn(stream, "_read"),
	];
}

// Options that share one shape but resolve differently through their prototypes.
const base = {};
const withBase = (highWaterMark) => Object.assign(Object.create(base), { highWaterMark });
console.log("own", JSON.stringify([readable(withBase(3)), readable(withBase(4))]));
base.objectMode = true;
base.read = function read() {};
console.log("inherited", JSON.stringify(readable(withBase(5))));
delete base.objectMode;
delete base.read;
console.log("removed", JSON.stringify(readable(withBase(6))));
Object.defineProperty(base, "highWaterMark", { get: () => 7, configurable: true });
console.log("prototype getter", JSON.stringify(readable(Object.create(base))));

const swapped = { highWaterMark: 8 };
console.log("before swap", JSON.stringify(readable(swapped)));
Object.setPrototypeOf(swapped, { objectMode: true });
console.log("after swap", JSON.stringify(readable(swapped)));

const reads = [];
const getters = {};
for (const name of ["highWaterMark", "objectMode", "read", "destroy"]) {
	Object.defineProperty(getters, name, {
		get() {
			reads.push(name);
			return name === "highWaterMark"
				? 9
				: name === "read"
					? function read() {}
					: undefined;
		},
	});
}
console.log(
	"getters",
	JSON.stringify(readable(getters)),
	JSON.stringify([...new Set(reads)].sort()),
);

// Hook sets that alternate on one stream kind.
const hookSets = [
	{ write() {} },
	{ write() {}, final() {}, destroy() {} },
	{ writev() {} },
	{},
];
const hooks = [];
for (let i = 0; i < 8; i++) {
	const stream = new Writable(hookSets[i % hookSets.length]);
	hooks.push(
		["_write", "_writev", "_final", "_destroy"]
			.filter((name) => Object.hasOwn(stream, name))
			.join("+"),
	);
}
console.log("hooks", JSON.stringify(hooks));
const transforms = [{ transform() {} }, { transform() {}, flush() {}, read() {} }].map(
	(options) => {
		const stream = new Transform(options);
		return ["_read", "_transform", "_flush"]
			.filter((name) => Object.hasOwn(stream, name))
			.join("+");
	},
);
console.log("transforms", JSON.stringify(transforms));

const prefinish = new Transform().listeners("prefinish")[0];
console.log(
	"shared prefinish",
	prefinish === new PassThrough().listeners("prefinish")[0],
	prefinish.name,
	prefinish.length,
);

for (const Ctor of [Readable, Writable, Duplex, PassThrough]) {
	const stream = new Ctor();
	console.log(Ctor.name, Object.keys(stream).join(" "), stream._eventsCount);
	console.log(
		Reflect.ownKeys(stream)
			.filter((key) => typeof key === "string")
			.join(" "),
	);
	stream.on("close", () => {});
	console.log("registered", Object.hasOwn(stream, "_eventsCount"), stream._eventsCount);
}

// A state setter on the prototype runs, as for crypto's LazyTransform.
class Lazy extends Duplex {}
const first = new Lazy();
console.log(
	"subclass",
	first instanceof Lazy,
	first instanceof Duplex,
	first.readableHighWaterMark,
);
new Lazy();
const assigned = [];
for (const name of ["_readableState", "_writableState"]) {
	Object.defineProperty(Lazy.prototype, name, {
		get() {
			return undefined;
		},
		set() {
			assigned.push(name);
		},
		configurable: true,
	});
}
new Lazy({ read() {} });
console.log("state setters", JSON.stringify(assigned));

const optionsDuringState = { marker: true };
function readAfterState() {}
class ReentrantReadable extends Readable {
	set _readableState(state) {
		new Readable({ one: true });
		new Readable({ two: true });
		new Readable({ three: true });
		const read = {
			get read() {
				return readAfterState;
			},
		};
		const descriptor = Object.getOwnPropertyDescriptor(read, "read");
		new Readable(Object.defineProperty({ marker: true }, "read", descriptor));
		Object.defineProperty(optionsDuringState, "read", descriptor);
		Object.defineProperty(this, "_readableState", { value: state });
	}
}
const reentrant = new ReentrantReadable(optionsDuringState);
console.log("read installed after state setter", reentrant._read === readAfterState);

setDefaultHighWaterMark(false, 1000);
setDefaultHighWaterMark(true, 3);
console.log(
	"defaults",
	new Readable().readableHighWaterMark,
	new Writable({ objectMode: true }).writableHighWaterMark,
	JSON.stringify(
		Object.getOwnPropertyNames(Stream).filter((name) => name.startsWith("_mal")),
	),
);
