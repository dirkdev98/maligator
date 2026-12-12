import Events, { EventEmitter } from "node:events";
import { IncomingMessage } from "node:http";
import { Duplex, Readable, Writable } from "node:stream";

let passed = 0;
let total = 0;

function check(condition, name) {
	total++;
	if (condition) {
		passed++;
	} else {
		console.log("FAIL: " + name);
	}
}

check(Events === EventEmitter, "default/named identity");
check(Events.EventEmitter === EventEmitter, "constructor named property identity");
check(EventEmitter.prototype.on === EventEmitter.prototype.addListener, "on alias");
check(EventEmitter.prototype.off === EventEmitter.prototype.removeListener, "off alias");

const emitter = new EventEmitter();
check(emitter instanceof EventEmitter, "constructed instance");
check(emitter.getMaxListeners() === 10, "default max listeners");
check(emitter.setMaxListeners(4) === emitter, "setMaxListeners chaining");
check(emitter.getMaxListeners() === 4, "custom max listeners");
let invalidMax = false;
try {
	emitter.setMaxListeners(-1);
} catch (error) {
	invalidMax = error instanceof RangeError;
}
check(invalidMax, "invalid max listeners");

const limited = new EventEmitter();
const limitedEvent = Symbol("work");
const warnings = [];
const emitWarning = process.emitWarning;
process.emitWarning = (warning) => warnings.push(warning);
try {
	limited.setMaxListeners(1);
	for (let i = 0; i < 4; i++) limited.on(limitedEvent, lone);
	limited.off(limitedEvent, lone);
	limited.on(limitedEvent, lone);
	check(
		warnings.length === 1 &&
			warnings[0] instanceof Error &&
			warnings[0].name === "MaxListenersExceededWarning" &&
			warnings[0].emitter === limited &&
			warnings[0].type === limitedEvent &&
			warnings[0].count === 2 &&
			warnings[0].message.includes(
				"2 Symbol(work) listeners added to [EventEmitter]. MaxListeners is 1.",
			),
		"the first excess listener warns once for its event list",
	);
	limited.removeAllListeners(limitedEvent);
	limited.on(limitedEvent, lone);
	limited.prependListener(limitedEvent, lone);
	check(warnings.length === 2, "a new listener list can warn again");
} finally {
	process.emitWarning = emitWarning;
}

const additions = [];
emitter.on("newListener", (name, listener) => {
	if (name === "work") additions.push([listener, emitter.listenerCount(name)]);
});
const order = [];
function tail(value) {
	check(this === emitter && value === 7, "listener this/argument");
	order.push("tail");
}
function first() {
	order.push("first");
}
function one() {
	order.push("once");
}
emitter.on("work", tail);
emitter.prependListener("work", first);
emitter.prependOnceListener("work", one);
check(
	additions.length === 3 && additions[0][0] === tail,
	"newListener listener identity",
);
check(
	additions[0][1] === 0 && additions[1][1] === 1 && additions[2][1] === 2,
	"newListener before insertion",
);
check(emitter.emit("work", 7) === true, "emit returns true");
check(order.join(",") === "once,first,tail", "prepend and once order");
order.length = 0;
emitter.emit("work", 7);
check(order.join(",") === "first,tail", "once removed before second emit");
check(
	emitter.listeners("work")[0] === first && emitter.listeners("work")[1] === tail,
	"listeners snapshot",
);
check(emitter.rawListeners("work")[0] === first, "rawListeners ordinary listener");
check(emitter.listenerCount("work") === 2, "listenerCount");
check(emitter.listenerCount("work", tail) === 1, "listenerCount listener filter");
check(EventEmitter.listenerCount(emitter, "work") === 2, "static listenerCount");

const representation = new EventEmitter();
function representationFirst() {}
function representationSecond() {}
representation.on("shape", representationFirst);
check(
	representation._events.shape === representationFirst,
	"singleton listener callable representation",
);
representation.prependListener("shape", representationSecond);
check(
	Array.isArray(representation._events.shape) &&
		representation._events.shape[0] === representationSecond &&
		representation._events.shape[1] === representationFirst,
	"second listener promotes to ordered array",
);
representation.removeListener("shape", representationSecond);
check(
	representation._events.shape === representationFirst,
	"removal demotes array to callable",
);
representation.removeListener("shape", representationFirst);
check(
	representation._events.shape === undefined && representation._eventsCount === 0,
	"last removal deletes singleton event",
);

const onceEmitter = new EventEmitter();
let onceCalls = 0;
function original() {
	onceCalls++;
}
onceEmitter.once("tick", original);
const raw = onceEmitter.rawListeners("tick")[0];
check(raw !== original, "rawListeners returns the wrapper");
check(
	raw.name === "wrapper" &&
		Reflect.ownKeys(raw).join() === "length,name,prototype,listener",
	"once wrapper name and own-key order",
);
const listenerDescriptor = Object.getOwnPropertyDescriptor(raw, "listener");
check(
	listenerDescriptor.value === original &&
		listenerDescriptor.writable &&
		listenerDescriptor.enumerable &&
		listenerDescriptor.configurable,
	"once wrapper listener descriptor",
);
const prototypeDescriptor = Object.getOwnPropertyDescriptor(raw, "prototype");
check(
	prototypeDescriptor.value === raw.prototype &&
		prototypeDescriptor.writable &&
		!prototypeDescriptor.enumerable &&
		!prototypeDescriptor.configurable &&
		raw.prototype.constructor === raw,
	"once wrapper prototype descriptor",
);
check(onceEmitter._events.tick === raw, "once wrapper singleton representation");
check(onceEmitter.listeners("tick")[0] === original, "listeners unwrap once");
raw();
raw();
check(
	onceCalls === 1 && onceEmitter.listenerCount("tick") === 0,
	"once wrapper manual call guard",
);
onceEmitter.once("removed", original);
onceEmitter.removeListener("removed", original);
onceEmitter.emit("removed");
check(onceCalls === 1, "remove once by original listener");

function newOnceWrapper(listener) {
	const target = new EventEmitter();
	target.once("construct", listener);
	return target.rawListeners("construct")[0];
}
const constructible = newOnceWrapper(() => 42);
const instance = Reflect.construct(constructible, []);
check(instance instanceof constructible, "constructing a raw wrapper uses its prototype");
const inheritedPrototype = newOnceWrapper(original);
const inheritor = Object.create(inheritedPrototype);
check(
	inheritor.prototype === inheritedPrototype.prototype,
	"raw wrapper prototype is inherited",
);
const reshaped = newOnceWrapper(original);
Object.defineProperty(reshaped, "name", { value: "renamed", enumerable: true });
check(
	reshaped.prototype.constructor === reshaped,
	"prototype survives wrapper descriptor changes",
);
const replaceable = newOnceWrapper(original);
const replacement = {};
check(
	Reflect.defineProperty(replaceable, "prototype", { value: replacement }) &&
		!Reflect.deleteProperty(replaceable, "prototype") &&
		Object.getPrototypeOf(Reflect.construct(replaceable, [])) === replacement,
	"a raw wrapper's prototype can be replaced and cannot be deleted",
);
const frozen = Object.freeze(newOnceWrapper(original));
check(
	Object.isFrozen(frozen) && frozen.prototype.constructor === frozen,
	"freezing a raw wrapper preserves its prototype",
);

const removals = [];
const removing = new EventEmitter();
removing.on("removeListener", (name, listener) => {
	if (name === "gone") removals.push([listener, removing.listenerCount(name)]);
});
function gone() {}
removing.on("gone", gone);
check(removing.off("gone", gone) === removing, "off chaining");
check(
	removals.length === 1 && removals[0][0] === gone && removals[0][1] === 0,
	"removeListener after removal",
);

const snapshot = new EventEmitter();
const snapshotOrder = [];
function second() {
	snapshotOrder.push("second");
}
snapshot.on("change", () => {
	snapshotOrder.push("first");
	snapshot.removeListener("change", second);
});
snapshot.on("change", second);
snapshot.emit("change");
snapshot.emit("change");
check(snapshotOrder.join(",") === "first,second,first", "emit mutation snapshot");

const forwarding = new EventEmitter();
const forwarded = [];
forwarding.on("forward", function (...args) {
	forwarded.push([this === forwarding, args]);
});
forwarding.emit("forward");
forwarding.emit("forward", 1);
forwarding.emit("forward", 1, 2);
forwarding.emit("forward", 1, 2, 3);
forwarding.emit("forward", 1, 2, 3, 4, 5);
check(
	JSON.stringify(forwarded) ===
		"[[true,[]],[true,[1]],[true,[1,2]],[true,[1,2,3]],[true,[1,2,3,4,5]]]",
	"emit forwards the receiver and every argument",
);

const coerced = new EventEmitter();
let coercions = 0;
let coercionDelivery = "";
coerced.on("dispatch", () => {
	coercionDelivery = "original";
});
const objectKey = {
	[Symbol.toPrimitive]() {
		coercions++;
		coerced.removeAllListeners();
		coerced.on("dispatch", () => {
			coercionDelivery = "replacement";
		});
		return "dispatch";
	},
};
check(
	coerced.emit(objectKey) && coercions === 1 && coercionDelivery === "original",
	"emit coerces the key once and uses the table from before coercion",
);

const freshStream = new Readable({ read() {} });
let freshDelivery = false;
const registeringKey = {
	[Symbol.toPrimitive]() {
		freshStream.on("dispatch", () => {
			freshDelivery = true;
		});
		return "dispatch";
	},
};
check(
	freshStream.emit(registeringKey) && freshDelivery,
	"emit sees a first listener added during key coercion on a fresh stream",
);

const names = new EventEmitter();
const symbolEvent = Symbol("symbol-event");
names.on("alpha", () => {});
names.on(symbolEvent, () => {});
const eventNames = names.eventNames();
check(
	eventNames.length === 2 && eventNames[0] === "alpha" && eventNames[1] === symbolEvent,
	"eventNames strings and symbols",
);
names.removeAllListeners("alpha");
check(
	names.listenerCount("alpha") === 0 && names.listenerCount(symbolEvent) === 1,
	"removeAllListeners event",
);
names.removeAllListeners();
check(names.eventNames().length === 0, "removeAllListeners all");

check(new EventEmitter().emit("absent") === false, "emit returns false");
const errorEmitter = new EventEmitter();
const sentinel = { sentinel: true };
const originalError = new TypeError("boom");
function unhandled(...args) {
	try {
		errorEmitter.emit("error", ...args);
	} catch (error) {
		return error;
	}
}
check(unhandled(originalError) === originalError, "unhandled Error preserves identity");
function checkWrapped(args, inspected) {
	const error = unhandled(...args);
	check(
		error instanceof Error &&
			error.code === "ERR_UNHANDLED_ERROR" &&
			error.message === `Unhandled error. (${inspected})` &&
			Object.hasOwn(error, "context") &&
			error.context === args[0],
		"unhandled " + inspected,
	);
}
checkWrapped([], "undefined");
checkWrapped([undefined], "undefined");
checkWrapped(["boom"], "'boom'");
checkWrapped([sentinel], "{ sentinel: true }");
checkWrapped([Symbol("reason")], "Symbol(reason)");
checkWrapped(
	[
		{
			[Symbol.for("nodejs.util.inspect.custom")]() {
				throw new Error("inspect");
			},
			toString() {
				return "fallback";
			},
		},
	],
	"fallback",
);
let handledError;
errorEmitter.once("error", (error) => {
	handledError = error;
});
check(
	errorEmitter.emit("error", sentinel) && handledError === sentinel,
	"handled error event",
);

let listenerThrow;
errorEmitter.on("throws", () => {
	throw sentinel;
});
try {
	errorEmitter.emit("throws");
} catch (error) {
	listenerThrow = error;
}
check(listenerThrow === sentinel, "listener exception propagates");

function LegacyEmitter() {
	EventEmitter.call(this);
}
LegacyEmitter.prototype = Object.create(EventEmitter.prototype);
LegacyEmitter.prototype.constructor = LegacyEmitter;
const legacy = new LegacyEmitter();
let legacyCalled = false;
legacy.on("legacy", () => {
	legacyCalled = true;
});
legacy.emit("legacy");
check(legacyCalled && legacy instanceof EventEmitter, "EventEmitter.call inheritance");

const mixin = Object.create(EventEmitter.prototype);
mixin.name = "mixin";
EventEmitter.call(mixin);
const mixinListener = () => {};
mixin.on("first", mixinListener);
mixin.once("second", mixinListener);
const mixinCounts = [mixin._eventsCount];
mixin.removeListener("first", mixinListener);
mixinCounts.push(mixin._eventsCount);
mixin.emit("second");
mixinCounts.push(mixin._eventsCount);
check(mixinCounts.join() === "2,1,0", "mixin emitter event counts");

class DerivedEmitter extends EventEmitter {}
const derived = new DerivedEmitter();
check(
	derived instanceof DerivedEmitter && derived instanceof EventEmitter,
	"class inheritance",
);

function tableKeys(emitter) {
	return Reflect.ownKeys(emitter._events).map(String).join(",");
}
function lone() {}
const plain = new EventEmitter();
plain.on("left", lone);
const plainTable = plain._events;
plain.on("right", lone);
plain.removeListener("left", lone);
check(
	plain._events === plainTable && tableKeys(plain) === "right",
	"plain emitter deletes a key while others remain",
);
plain.removeListener("right", lone);
check(
	plain._events !== plainTable &&
		tableKeys(plain) === "" &&
		Object.getPrototypeOf(plain._events) === null,
	"plain emitter gets a fresh table when its last listener goes",
);

check(
	tableKeys(new Readable()) === "close,error,data,end,readable",
	"Readable names its events",
);
check(
	tableKeys(new Writable()) === "close,error,prefinish,finish,drain",
	"Writable names its events",
);
check(
	tableKeys(new Duplex()) === "close,error,prefinish,finish,drain,data,end,readable",
	"Duplex names its events",
);
const shaped = new IncomingMessage(null);
const shapedTable = shaped._events;
check(
	tableKeys(shaped) === "close,error,data,end,readable",
	"IncomingMessage names its events",
);
shaped.on("aborted", lone);
shaped.on("close", lone);
shaped.removeListener("aborted", lone);
shaped.removeListener("close", lone);
check(
	shaped._events === shapedTable &&
		tableKeys(shaped) === "close,error,data,end,readable,aborted" &&
		shaped._events.aborted === undefined &&
		shaped.listenerCount("close") === 0 &&
		shaped.eventNames().length === 0,
	"a stream keeps removed event keys as undefined",
);
shaped.on("close", lone);
shaped.on("aborted", lone);
shaped.removeAllListeners("aborted");
check(
	tableKeys(shaped) === "close,error,data,end,readable" &&
		shaped.eventNames().join() === "close",
	"removeAllListeners(type) deletes a stream's key",
);

const observedStream = new Readable({ read() {} });
function cycleClose() {
	observedStream.on("close", lone);
	observedStream.off("close", lone);
}
cycleClose();
const observedCounts = [];
for (const meta of ["newListener", "removeListener"]) {
	observedStream.on(meta, (name) => {
		if (name === "close") observedCounts.push([meta, observedStream.listenerCount(name)]);
	});
}
cycleClose();
check(
	JSON.stringify(observedCounts) === '[["newListener",0],["removeListener",0]]',
	"a stream observes listener changes after an earlier unobserved registration",
);

let bareCallError = false;
try {
	EventEmitter();
} catch (error) {
	bareCallError = error instanceof TypeError;
}
check(bareCallError, "bare call incompatible receiver");

let invalidListener = false;
try {
	emitter.on("bad", 1);
} catch (error) {
	invalidListener = error instanceof TypeError;
}
check(invalidListener, "listener validation");

console.log("RESULT " + passed + "/" + total);
