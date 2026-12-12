import { EventEmitter, once } from "node:events";
import {
	Duplex,
	PassThrough,
	Readable,
	Stream,
	Transform,
	Writable,
	setDefaultHighWaterMark,
} from "node:stream";
import { inherits } from "node:util";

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

class Derived extends PassThrough {
	field = "derived field";
}

function descriptors(object) {
	return Reflect.ownKeys(object).map((key) => {
		const { value, writable, enumerable, configurable } = Object.getOwnPropertyDescriptor(
			object,
			key,
		);
		let observed = value;
		if (typeof value === "function") observed = [value.name, value.length];
		else if (value !== null && typeof value === "object")
			observed = Array.isArray(value) ? [] : {};
		return [String(key), writable, enumerable, configurable, observed];
	});
}

for (const Ctor of [
	EventEmitter,
	Stream,
	Readable,
	Writable,
	Duplex,
	Transform,
	PassThrough,
	Derived,
]) {
	const stream = new Ctor();
	console.log(Ctor.name, Object.keys(stream).join(" "), stream._eventsCount);
	console.log(JSON.stringify(descriptors(stream)));
	if (stream._readableState)
		console.log(JSON.stringify(descriptors(stream._readableState)));
	if (stream._writableState)
		console.log(JSON.stringify(descriptors(stream._writableState)));
	console.log("initial listeners", Object.keys(stream._events).join(","));
	stream.on("close", () => {});
	console.log("registered", Object.hasOwn(stream, "_eventsCount"), stream._eventsCount);
}

function eventsOf(stream) {
	return stream._events;
}
let previousEvents;
for (let i = 0; i < 6; i++) {
	const stream = new Readable();
	const copy = { ...stream };
	const events = eventsOf(stream);
	const descriptor = Object.getOwnPropertyDescriptor(stream, "_events");
	Object.freeze(stream);
	console.log(
		"event table identity",
		events !== previousEvents,
		events === copy._events,
		events === descriptor.value,
		events === eventsOf(stream),
	);
	previousEvents = events;
}

const frozen = Object.freeze(new Readable());
const { _readableState, ...rest } = frozen;
console.log(
	"frozen event table",
	rest._events === frozen._events,
	_readableState === frozen._readableState,
);

function LegacyWritable(options) {
	Writable.call(this, options);
}
inherits(LegacyWritable, Writable);
EventEmitter.captureRejections = true;
const legacy = new LegacyWritable({
	objectMode: true,
	highWaterMark: 4,
	write(_chunk, _encoding, done) {
		done();
	},
});
EventEmitter.captureRejections = false;
const capture = Object.getOwnPropertySymbols(legacy).find(
	(key) => key.description === "kCapture",
);
const legacyState = legacy._writableState;
legacy.cork();
legacy.write({});
console.log(
	"legacy writer",
	legacy instanceof LegacyWritable,
	legacy instanceof Writable,
	legacy.writableObjectMode,
	legacy.writableHighWaterMark,
	legacy[capture],
	legacyState.length,
);
legacy.uncork();
console.log(
	"legacy state after write",
	legacy._writableState === legacyState,
	legacyState.length,
);

const ordered = [];
class ConstructedDuplex extends Duplex {
	label = "ready";
}
const constructing = new ConstructedDuplex({
	construct(done) {
		ordered.push(`construct ${this.label}`);
		setImmediate(() => {
			ordered.push("construct callback");
			done();
		});
	},
	read() {
		ordered.push("read");
		this.push(null);
	},
	write(chunk, encoding, done) {
		ordered.push(`write ${chunk} (${this._writableState.writelen})`);
		done();
	},
	destroy(error, done) {
		ordered.push("destroy");
		done(error);
	},
});
const constructingClosed = once(constructing, "close");
console.log(
	"before construct",
	constructing instanceof ConstructedDuplex,
	constructing instanceof Writable,
	constructing._writableState.constructed,
	Reflect.ownKeys(constructing._events).map(String).join(","),
);
constructing.resume();
constructing.end("chunk");
await constructingClosed;
console.log(
	"construct order",
	ordered.join(","),
	constructing._writableState.constructed,
);

const destroyed = new Readable({
	construct(done) {
		setImmediate(() => {
			ordered.push("destroyed construct callback");
			done();
		});
	},
	destroy(error, done) {
		ordered.push("deferred destroy");
		done(error);
	},
});
const destroyedClosed = once(destroyed, "close");
destroyed.destroy();
console.log(
	"destroy before construct",
	destroyed.destroyed,
	destroyed._readableState.constructed,
);
await destroyedClosed;
console.log(
	"after deferred destroy",
	ordered.slice(-2).join(","),
	destroyed._readableState.constructed,
);

const failed = new Readable({
	construct(done) {
		done(new Error("construct"));
	},
	destroy(error, done) {
		console.log("destroy errors", error.errors.map((cause) => cause.message).join(","));
		done();
	},
});
const failedClosed = once(failed, "close");
failed.destroy(new Error("destroy"));
await failedClosed;

const batched = new Writable({
	write(chunk, encoding, done) {
		console.log("single write", chunk.toString(), done === this._writableState.onwrite);
		done();
	},
	writev(chunks, done) {
		console.log(
			"batched write",
			chunks.map(({ chunk }) => chunk.toString()).join(","),
			this._writableState.writelen,
			done === this._writableState.onwrite,
		);
		done();
	},
});
const batchedClosed = once(batched, "close");
batched.write("first");
batched.cork();
batched.write("one");
batched.end("two");
await batchedClosed;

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
