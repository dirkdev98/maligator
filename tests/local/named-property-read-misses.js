import { tracingChannel } from "node:diagnostics_channel";
const collect = globalThis.__mal_collect_garbage ?? globalThis.gc;
const results = {};

function readStart(channel) {
	return channel.start;
}

const trace = tracingChannel("named-read-misses");
const initialStart = readStart(trace);
for (let index = 0; index < 8; index++) readStart(trace);
const secondTrace = tracingChannel("another-name");
const warmedNames = [readStart(trace).name, readStart(secondTrace).name];
const traceHolder = Object.hasOwn(trace, "start") ? trace : Object.getPrototypeOf(trace);
const original = Object.getOwnPropertyDescriptor(traceHolder, "start");
let getterCalls = 0;
Object.defineProperty(traceHolder, "start", {
	configurable: true,
	get() {
		collect();
		getterCalls++;
		return this === trace ? "replacement" : "another receiver";
	},
});
const replaced = readStart(trace);
Object.defineProperty(trace, "start", { configurable: true, value: "own shadow" });
const shadowed = readStart(trace);
delete trace.start;
delete traceHolder.start;
const deleted = String(readStart(trace));
Object.defineProperty(traceHolder, "start", original);
results["a warmed inherited accessor follows descriptor changes and own shadows"] = [
	warmedNames,
	initialStart === readStart(trace),
	replaced,
	shadowed,
	deleted,
	getterCalls,
];

function readDictionary(receiver) {
	return receiver.target;
}

function first() {}
first.target = 3;
Object.defineProperty(first, "0", { value: 0 });
function second() {}
second.padding = true;
second.target = 5;
Object.defineProperty(second, "0", { value: 0 });
const dictionary = [];
for (let index = 0; index < 8; index++) dictionary.push(readDictionary(first));
dictionary.push(readDictionary(second));
delete first.target;
first.other = 7;
dictionary.push(String(readDictionary(first)));
first.target = 11;
dictionary.push(readDictionary(first));
Object.defineProperty(first, "target", {
	configurable: true,
	get() {
		collect();
		if (this !== first) throw new Error("incorrect receiver");
		return this.other;
	},
});
dictionary.push(readDictionary(first));
Object.defineProperty(first, "target", {
	get() {
		throw new Error("replacement getter");
	},
});
try {
	readDictionary(first);
} catch (error) {
	dictionary.push(error.message);
}
results["dictionary functions revalidate deleted and replaced entries"] = dictionary;

function readOptional(receiver) {
	return receiver.optional;
}

const absent = {};
const parent = { optional: 13 };
const inherited = Object.create(parent);
const optional = [];
for (let index = 0; index < 8; index++) {
	optional.push(String(readOptional(absent)), readOptional(inherited));
}
absent.optional = 17;
optional.push(readOptional(absent));
Object.setPrototypeOf(inherited, { optional: 19 });
optional.push(readOptional(inherited));
const proxy = new Proxy(inherited, {
	get(target, key, self) {
		collect();
		return self === proxy ? Reflect.get(target, key, self) + 1 : -1;
	},
});
optional.push(readOptional(proxy));
results["one site follows missing properties, prototype replacement and Proxy traps"] =
	optional;

function readAcrossChains(receiver) {
	return receiver.unlistedAcrossChains;
}

const firstChain = Object.create({ label: "first" });
const otherHolder = { label: "other" };
const thirdHolder = { label: "third" };
const otherChain = Object.create(otherHolder);
const thirdChain = Object.create(thirdHolder);
const firstReceiver = Object.create(firstChain);
const frozenReceiver = Object.freeze(Object.create(otherChain));
const thirdReceiver = Object.create(thirdChain);
const receivers = [firstReceiver, frozenReceiver, thirdReceiver];
const sharedAbsence = [];
const readAllChains = () =>
	receivers.map((receiver) => String(readAcrossChains(receiver)));
for (let round = 0; round < 8; round++) readAllChains();
sharedAbsence.push(readAllChains());
Object.defineProperty(otherHolder, "unlistedAcrossChains", {
	configurable: true,
	get() {
		thirdHolder.unlistedAcrossChains = "added by getter";
		collect();
		return this === frozenReceiver
			? "getter received frozen child"
			: "incorrect receiver";
	},
});
sharedAbsence.push(readAllChains());
delete otherHolder.unlistedAcrossChains;
delete thirdHolder.unlistedAcrossChains;
for (let round = 0; round < 8; round++) readAllChains();
sharedAbsence.push(readAllChains());
otherHolder.unlistedAcrossChains = "added again";
sharedAbsence.push(readAllChains());
let proxyReads = 0;
Object.setPrototypeOf(
	otherChain,
	new Proxy(otherHolder, {
		get(target, key, receiver) {
			proxyReads++;
			return Reflect.get(target, key, receiver);
		},
	}),
);
sharedAbsence.push(readAllChains(), proxyReads);
results["a shared missing answer observes changes in the chain that supplied it"] =
	sharedAbsence;

function args() {
	return arguments;
}

function readLength(receiver) {
	return receiver.length;
}

const rest = args(1, 2, 3);
const view = new Uint8Array(4);
const lengths = [];
for (let index = 0; index < 8; index++) lengths.push(readLength(rest));
rest.length = 5;
lengths.push(readLength(rest));
delete rest.length;
lengths.push(String(readLength(rest)));
for (let index = 0; index < 8; index++) lengths.push(readLength(view));
view.buffer.transfer();
lengths.push(readLength(view));
Object.defineProperty(view, "length", { value: 23 });
lengths.push(readLength(view));
results["arguments and typed-array lengths observe updates and detachment"] = lengths;

/** What `read` answers for each receiver, round after round, so that later rounds use what earlier ones left. */
function rounds(read, receivers, count = 4) {
	const seen = [];
	for (let round = 0; round < count; round++) {
		seen.length = 0;
		for (const receiver of receivers) {
			try {
				seen.push(String(read(receiver)));
			} catch (error) {
				seen.push(`${error.name}: ${error instanceof RangeError ? "" : error.message}`);
			}
		}
	}
	return seen;
}
function redefined(object, name, descriptor, body) {
	const before = Object.getOwnPropertyDescriptor(object, name);
	Object.defineProperty(object, name, { configurable: true, ...descriptor });
	try {
		return body();
	} finally {
		if (before === undefined) delete object[name];
		else Object.defineProperty(object, name, before);
	}
}

const table = Object.fromEntries(Array.from({ length: 80 }, (_, at) => [`key${at}`, at]));
// An engine words its own errors.
const worded = (answers) =>
	answers.map((answer) => answer.replace(/^TypeError: (?!thrown).*/, "TypeError"));

/** What a site that knows only `usual` answers when `other` comes along. */
const meet = (read, usual, other) => rounds(read, [usual, usual, other, usual, other], 1);
const ways = [
	(object, name) => Object.setPrototypeOf(object, { [name]: "other prototype" }),
	(object, name) => Object.setPrototypeOf(object, Object.create({ [name]: "deeper" })),
	(object, name) => Object.defineProperty(object, name, { get: () => "accessor" }),
	(object, name) => Object.defineProperty(object, name, { value: "unlisted" }),
	(object, name) => Object.assign(object, { [name]: "field" }),
	(object, name) => {
		delete object.a;
		return Object.assign(object, { [name]: "after a delete" });
	},
	(object, name) => Object.assign(object, table, { [name]: "in a table" }),
	(object) => Object.setPrototypeOf(object, null),
];
const hiddenReads = [
	(receiver) => receiver.hidden,
	(receiver) => receiver.hidden,
	(receiver) => receiver.hidden,
	(receiver) => receiver.hidden,
	(receiver) => receiver.hidden,
	(receiver) => receiver.hidden,
	(receiver) => receiver.hidden,
	(receiver) => receiver.hidden,
];
results["a site that knows a name to be missing sees what has it"] = ways.map((way, at) =>
	meet(hiddenReads[at], { a: 1 }, way({ a: 1 }, "hidden")),
);
const methodReads = [
	(receiver) => receiver.findLast,
	(receiver) => receiver.findLast,
	(receiver) => receiver.findLast,
	(receiver) => receiver.findLast,
	(receiver) => receiver.findLast,
	(receiver) => receiver.findLast,
	(receiver) => receiver.findLast,
	(receiver) => receiver.findLast,
];
results["a site that knows an array method sees what replaces it"] = ways.map((way, at) =>
	meet(
		(receiver) => {
			const method = methodReads[at](receiver);
			return method === Array.prototype.findLast ? "the method" : method;
		},
		[1],
		way(Object.assign([1], { a: 1 }), "findLast"),
	),
);

class Sized extends Map {
	get size() {
		return "own size";
	}
}
class Long extends Uint8Array {
	get length() {
		return "own length";
	}
	get byteLength() {
		return "own byte length";
	}
	get buffer() {
		return "own buffer";
	}
}
const readSize = (receiver) => receiver.size;
const readViewLength = (receiver) => {
	let length;
	for (let index = 0; index < 2; index++) length = receiver.length;
	return length;
};
const readByteLength = (receiver) => receiver.byteLength;
const readBuffer = (receiver) => {
	const buffer = receiver.buffer;
	return buffer instanceof ArrayBuffer ? `buffer ${buffer.byteLength}` : buffer;
};
const collections = [
	new Map([[1, 1]]),
	new Set([1, 2]),
	new Sized(),
	Object.defineProperty(new Map(), "size", { value: "own field" }),
	Object.assign(new Set([1, 2, 3]), { other: 1 }),
	Object.setPrototypeOf(new Map(), { size: "other prototype" }),
	new Map(),
	{ size: "object" },
	{},
];
const sizes = [rounds(readSize, collections)];
class Buffered {
	get buffer() {
		return "accessor of a class";
	}
}
// A site that knows another accessor of that name may not ask it for a typed array.
results["a typed array has the accessors of its own chain"] = [
	meet((receiver) => receiver.buffer, new Buffered(), new Uint8Array(2)),
	meet((receiver) => receiver.buffer, new Long(2), new Uint8Array(2)),
	meet((receiver) => receiver.buffer, new Uint8Array(2), new Long(2)),
	meet((receiver) => receiver.buffer, new Uint8Array(2), new Buffered()),
	meet(
		(receiver) => receiver.buffer,
		new Uint8Array(2),
		new DataView(new ArrayBuffer(3)),
	),
	meet(
		(receiver) => receiver.buffer,
		new Uint8Array(2),
		Object.create(Uint8Array.prototype),
	),
].map(worded);

results["only an ArrayBuffer answers with the length its prototype gives"] = [
	meet(
		(receiver) => receiver.byteLength,
		new ArrayBuffer(6),
		Object.setPrototypeOf(new SharedArrayBuffer(6), ArrayBuffer.prototype),
	),
	meet(
		(receiver) => receiver.byteLength,
		new ArrayBuffer(6),
		Object.setPrototypeOf(new ArrayBuffer(6), { byteLength: "other" }),
	),
	meet(
		(receiver) => receiver.byteLength,
		new ArrayBuffer(6),
		Object.defineProperty(new ArrayBuffer(6), "byteLength", { value: "own" }),
	),
].map(worded);

const resizable = new ArrayBuffer(8, { maxByteLength: 16 });
const tracking = new Uint16Array(resizable);
const fixed = new Uint8Array(resizable, 4, 4);
const detached = new Uint32Array(4);
const views = [
	new Uint8Array(3),
	new Int32Array(5),
	new Float64Array(0),
	new BigInt64Array(2),
	Buffer.alloc(3),
	new Long(7),
	tracking,
	fixed,
	detached,
	Object.assign(new Uint8Array(2), { other: 1 }),
	Object.defineProperties(new Int8Array(2), {
		length: { value: "own" },
		byteLength: { value: "own" },
		buffer: { value: "own" },
	}),
	Object.setPrototypeOf(new Uint8Array(2), Int32Array.prototype),
	Object.setPrototypeOf(new Uint8Array(2), {
		length: "other",
		byteLength: "other",
		buffer: "other",
	}),
	{ length: "object", byteLength: "object", buffer: "object" },
	new ArrayBuffer(6),
	new SharedArrayBuffer(6),
	new DataView(new ArrayBuffer(9), 1),
	[1, 2, 3],
	"text",
];
const extents = () =>
	[readViewLength, readByteLength, readBuffer].map((read) => rounds(read, views, 3));
const viewResults = [extents()];
resizable.resize(6);
detached.buffer.transfer();
viewResults.push(extents());
resizable.resize(16);
viewResults.push(extents());
// From here on built-ins change, after which their fast paths stay off.
const readKind = (receiver) => receiver.kind;
const padded = (count, value) => {
	const object = {};
	for (let index = 0; index < count; index++) object[`padding${count}_${index}`] = index;
	if (value !== undefined) object.kind = value;
	return object;
};
class Kinded {
	get kind() {
		collect();
		return `getter of ${this.name}`;
	}
}
class Named extends Kinded {
	name = "named";
}
class Shadowing extends Kinded {
	name = "shadowing";
	constructor() {
		super();
		Object.defineProperty(this, "kind", { value: "own", configurable: true });
	}
}
const inheriting = Object.create({ kind: "inherited" });
const tableWith = { ...table, kind: "in a table" };
const tagged = padded(2, "tagged");
tagged[Symbol.toStringTag] = "tag";
const bare = Object.create(null);
const bareWith = Object.assign(Object.create(null), { kind: "bare" });
const mixed = [
	...Array.from({ length: 9 }, (_, count) => padded(count, `field ${count}`)),
	...Array.from({ length: 5 }, (_, count) => padded(count)),
	new Named(),
	new Shadowing(),
	inheriting,
	table,
	tableWith,
	tagged,
	bare,
	bareWith,
	Object.freeze(padded(3, "frozen")),
	"text",
	1,
	true,
	[1],
	new Map(),
	new Uint8Array(2),
	[1].values(),
	() => 1,
	Object.assign(() => 1, { kind: "function" }),
	Object.assign([1], { kind: "array" }),
	Object.assign([1], { other: 1, kind: "second array" }),
	Object.assign(new Map(), { kind: "map" }),
	Object.assign(new Date(0), { kind: "date" }),
];
const kinds = [rounds(readKind, mixed)];
kinds.push(
	redefined(Object.prototype, "kind", { value: "late" }, () =>
		rounds(readKind, mixed, 1),
	),
);
kinds.push(rounds(readKind, mixed));
kinds.push(
	redefined(Array.prototype, "kind", { value: "late array" }, () =>
		rounds(readKind, mixed, 1),
	),
);
kinds.push(
	redefined(Kinded.prototype, "kind", { value: "a value now" }, () =>
		rounds(readKind, mixed),
	),
);
kinds.push(rounds(readKind, mixed));
const reparented = padded(4);
const reparentedKinds = [...rounds(readKind, [reparented, padded(4)])];
Object.setPrototypeOf(reparented, { kind: "of the new prototype" });
reparentedKinds.push(...rounds(readKind, [reparented, padded(4)]));
kinds.push(reparentedKinds);
results["one site tells every layout, table, primitive and prototype chain apart"] =
	kinds;

// Few enough layouts for the row of the site itself.
const absentRow = (receiver) => receiver.nowhere;
const lacking = [{ a: 1 }, { b: 1 }, { c: 1 }, { d: 1 }];
const nullLacking = Object.assign(Object.create(null), { a: 1 });
const nowhere = [rounds(absentRow, [...lacking, nullLacking])];
nowhere.push(
	redefined(Object.prototype, "nowhere", { value: "late" }, () =>
		rounds(absentRow, [...lacking, nullLacking], 1),
	),
);
nowhere.push(rounds(absentRow, lacking));
lacking[2].nowhere = "own";
Object.defineProperty(lacking[3], "nowhere", {
	get: () => "own getter",
	configurable: true,
});
nowhere.push(
	rounds(absentRow, [...lacking, Object.setPrototypeOf({ a: 1 }, { nowhere: "other" })]),
);
results["a name that was nowhere is found where it appears"] = nowhere;

// Strings, numbers and arrays have no layout that says what they lack.
const builtIns = ["text", "", 1, 2.5, -0, NaN, true, Symbol.iterator, 10n, [1], [], /a/];
const readElsewhere = (receiver) => receiver.elsewhere;
const nowhereBuiltIn = () => rounds(readElsewhere, builtIns, 3);
const appearing = [nowhereBuiltIn()];
for (const holder of [String, Number, Array, Object])
	appearing.push(
		redefined(
			holder.prototype,
			"elsewhere",
			{ value: `on ${holder.name}` },
			nowhereBuiltIn,
		),
		nowhereBuiltIn(),
	);
appearing.push(
	redefined(
		Number.prototype,
		"elsewhere",
		{
			get() {
				collect();
				return `getter for ${this}`;
			},
		},
		nowhereBuiltIn,
	),
);
const named = Object.assign([1], { elsewhere: "own" });
const reparentedArray = Object.setPrototypeOf([1], { elsewhere: "other prototype" });
const bareArray = Object.setPrototypeOf([1], null);
appearing.push(rounds(readElsewhere, [[2], named, reparentedArray, bareArray, [3]], 3));
delete named.elsewhere;
appearing.push(rounds(readElsewhere, [[2], named, [3]], 3));
results["a name that a built-in chain lacks is found where it appears"] = appearing;

const mapChoice = { selection: "map" };
const setChoice = { selection: "set" };
const dateChoice = { selection: "date" };
const mapReceiver = Object.setPrototypeOf(new Map(), mapChoice);
const setReceiver = Object.setPrototypeOf(new Set(), setChoice);
const dateReceiver = Object.setPrototypeOf(new Date(0), dateChoice);
const readSelection = (receiver) => receiver.selection;
const selections = [mapReceiver, setReceiver, dateReceiver];
const readSelections = () => rounds(readSelection, selections);
const inheritedSelections = [readSelections()];
mapChoice.selection = "replacement";
inheritedSelections.push(readSelections());
Object.defineProperty(setReceiver, "selection", { value: "own shadow" });
inheritedSelections.push(readSelections());
inheritedSelections.push(
	redefined(
		dateChoice,
		"selection",
		{
			get() {
				collect();
				return this === dateReceiver ? "inherited getter" : "incorrect receiver";
			},
		},
		readSelections,
	),
);
delete mapChoice.selection;
inheritedSelections.push(readSelections());
results[
	"inherited data on internal-state receivers follows shadowing and prototype changes"
] = inheritedSelections;

const lengthOf = (receiver) => receiver.length;
results["an array has its length whatever its prototype lacks"] = [new Map(), 1, /a/].map(
	(receiver) => {
		const lacking = rounds(lengthOf, [receiver], 3);
		const long = Object.setPrototypeOf([], Object.getPrototypeOf(Object(receiver)));
		long.length = 2 ** 32 - 1;
		return [lacking, rounds(lengthOf, [long], 3)];
	},
);

const readNamed = [
	(receiver) => receiver.toString,
	(receiver) => receiver.toString,
	(receiver) => receiver.toString,
	(receiver) => receiver.toString,
];
const holders = [String, Number, Boolean, Symbol, BigInt, Array, RegExp, Object];
const ownerOf = (method) =>
	holders.find((holder) => holder.prototype.toString === method)?.name ?? String(method);
const firstKinds = ["text", 1, true, [1]];
const owners = readNamed.map((read, at) => {
	const own = (receivers) => receivers.map((receiver) => ownerOf(read(receiver)));
	const usual = Array.from({ length: 4 }, () => firstKinds[at]);
	return [
		own([...usual, ...builtIns, ...usual]),
		redefined(String.prototype, "toString", { value: "for text" }, () =>
			own([...usual, ...builtIns]),
		),
		own([...usual, ...builtIns]),
	];
});
results["a site that knows the method of one kind of primitive asks for the others"] =
	owners;

const readEnd = (receiver) => receiver.end;
const ended = [1, 2, 3, 4].map((end) => Object.assign([end], { end }));
const ends = [rounds(readEnd, ended)];
delete ended[0].end;
Object.defineProperty(ended[1], "end", {
	configurable: true,
	get() {
		collect();
		return `getter ${this[0]}`;
	},
});
Object.freeze(ended[2]);
ended[3].end = "stored";
ends.push(rounds(readEnd, ended));
results["a named property of an array can go, change and become an accessor"] = ends;

sizes.push(
	redefined(Map.prototype, "size", { get: () => "replaced" }, () =>
		rounds(readSize, collections),
	),
);
sizes.push(rounds(readSize, collections));
results["only an intact Map or Set answers with its size"] = sizes;

const readAt = (receiver) => receiver.at;
const methodOwners = [
	[1],
	Object.assign([2], { links: 1 }),
	Object.assign([3], { at: "own" }),
];
const taggedArray = Object.defineProperty([4], "at", { get: () => "own getter" });
const otherArray = Object.setPrototypeOf(Object.assign([5], { links: 1 }), {
	at: "other",
});
methodOwners.push(
	taggedArray,
	otherArray,
	[6],
	Object.assign([7], { links: 1, more: 1 }),
);
const describeAt = (receiver) => {
	const at = readAt(receiver);
	return at === Array.prototype.at ? "Array.prototype.at" : String(at);
};
const methods = [rounds(describeAt, methodOwners)];
methods.push(
	redefined(Array.prototype, "at", { value: "replaced", writable: true }, () => [
		readAt(methodOwners[0]),
		readAt(methodOwners[1]),
		readAt(methodOwners[2]),
	]),
);
methods.push(rounds(describeAt, methodOwners));
results[
	"an array's method is found past its named properties, but not past one of that name"
] = methods;

const typedPrototype = Object.getPrototypeOf(Uint8Array.prototype);
for (const holder of [Int32Array.prototype, typedPrototype]) {
	for (const name of ["length", "byteLength", "buffer"]) {
		viewResults.push(redefined(holder, name, { get: () => `replaced ${name}` }, extents));
	}
}
viewResults.push(extents());
results["views answer for their own kind, buffer and properties"] = viewResults;

// The names are numbers to a typed array, which looks for them nowhere else.
const readInfinity = (receiver) => receiver.Infinity;
results["a numeric name of a typed array never reaches a prototype"] = redefined(
	typedPrototype,
	"Infinity",
	{ get: () => "getter" },
	() =>
		rounds(readInfinity, [
			new Uint8Array(1),
			new Int8Array(1),
			Object.create(typedPrototype),
		]),
);

const log = [];
const handler = {
	get(target, key, self) {
		collect();
		log.push(self === target);
		return `${String(key)} of ${Object.keys(target).length}`;
	},
};
class Handler {
	get() {
		return "inherited trap";
	}
}
const revocable = Proxy.revocable({ kind: 1 }, {});
const revoked = Proxy.revocable({ kind: 1 }, handler);
revoked.revoke();
const constant = Object.freeze({ kind: "constant" });
const setterOnly = Object.defineProperty({}, "kind", { set() {} });
const proxies = [
	new Proxy({}, handler),
	new Proxy({ kind: "configurable" }, handler),
	new Proxy(constant, handler),
	new Proxy(constant, { get: () => "constant" }),
	new Proxy(setterOnly, handler),
	new Proxy(setterOnly, { get: () => undefined }),
	new Proxy(
		Object.defineProperty({}, "kind", { value: "sealed", writable: true }),
		handler,
	),
	new Proxy(Object.freeze(Object.assign([], { kind: "frozen array" })), handler),
	new Proxy(tableWith, handler),
	new Proxy(Object.freeze({ ...tableWith }), handler),
	new Proxy({ kind: "no trap" }, {}),
	new Proxy(new Named(), {}),
	new Proxy({ kind: "null trap" }, { get: null }),
	new Proxy({}, { get: 1 }),
	new Proxy({}, new Handler()),
	new Proxy(
		{},
		{
			get get() {
				return () => "trap from a getter";
			},
		},
	),
	new Proxy({}, new Proxy({}, { get: (_, key) => () => `trap ${key}` })),
	new Proxy(new Proxy({ kind: "nested" }, {}), {}),
	new Proxy(
		{},
		{
			get() {
				throw new TypeError("thrown by the trap");
			},
		},
	),
	revocable.proxy,
	revoked.proxy,
	Object.create(new Proxy({}, handler)),
	Object.setPrototypeOf([1], new Proxy({}, handler)),
	{ kind: "object" },
];
const readProxyKind = (receiver) => receiver.kind;
const describeProxies = () => worded(rounds(readProxyKind, proxies));
const proxied = [describeProxies()];
handler.get = () => "replaced trap";
revocable.revoke();
proxied.push(
	describeProxies(),
	log.every((same) => !same),
);
results["a Proxy asks its handler and keeps its target's invariants"] = proxied;

// Written as a string, an index is still one.
const readFirst = (receiver) => receiver["0"];
const firsts = [
	["own"],
	[],
	Object.assign([], { layout: 1 }),
	Object.assign(["own"], { layout: 1 }),
	{ 0: "object" },
	{},
	"string",
	new Uint8Array([7]),
	new Uint8Array(0),
	new Proxy(["target"], {}),
	new Proxy([], {}),
	new Proxy(Object.freeze(["frozen"]), { get: (_, key) => typeof key }),
	new Proxy(["target"], { get: (_, key) => typeof key }),
];
results["an index written as a name reads an element"] = [
	worded(rounds(readFirst, firsts)),
	redefined(Array.prototype, "0", { value: "inherited", writable: true }, () =>
		worded(rounds(readFirst, firsts)),
	),
	worded(rounds(readFirst, firsts)),
];

const readMoving = (receiver) => receiver.moving;
const movers = Array.from({ length: 6 }, (_, at) => {
	const mover = Object.create({
		get moving() {
			this[`added${at % 3}`] = at;
			if (at % 2 === 1) Object.defineProperty(this, "moving", { value: `own ${at}` });
			collect();
			return `getter ${at}`;
		},
	});
	return mover;
});
results["a receiver may change its layout inside the getter that fills the site"] = [
	rounds(readMoving, movers, 1),
	rounds(readMoving, movers, 1),
	rounds(readMoving, movers),
];

// More fields than an object has room for in itself.
const manyFields = Object.fromEntries(
	Array.from({ length: 20 }, (_, at) => [`field${at}`, at]),
);
const readKey = (receiver, key) => `${receiver[key]}`;
const inherits = {};
results[
	"a computed read of an object with many fields finds a name that it lacked before"
] = Array.from({ length: 4 }, (_, round) => {
	const receiver = Object.assign(Object.create(inherits), manyFields);
	const seen = [readKey(receiver, "sought"), readKey(receiver, "field19")];
	receiver.sought = round;
	seen.push(readKey(receiver, "sought"));
	delete receiver.sought;
	seen.push(readKey(receiver, "sought"));
	Object.defineProperty(receiver, "sought", { get: () => "getter" });
	seen.push(readKey(receiver, "sought"));
	const other = Object.assign(Object.create(inherits), manyFields);
	seen.push(readKey(other, "sought"));
	inherits.sought = "inherited";
	seen.push(readKey(other, "sought"));
	delete inherits.sought;
	seen.push(readKey(other, "sought"));
	Object.setPrototypeOf(other, { sought: "another prototype" });
	seen.push(readKey(other, "sought"));
	other[round] = "index";
	return [...seen, readKey(other, `${round}`), readKey(other, `${round + 1}`)].join();
});
const digits = [..."0159", "00", "-0", "1.5", "42", "4294967295"];
const numbered = [
	() => ({}),
	() => ({ 5: "five", 9: undefined, "00": "text" }),
	() => Object.assign({ 5: "five" }, manyFields),
	() => Object.create({ 5: "inherited" }),
	() => Object.create(["element"]),
	() => Object.defineProperty({}, "5", { get: () => "getter" }),
	() => Object.create(new Proxy({}, { get: (_, key) => `trap ${String(key)}` })),
];
results["the text of a number reads what an object has under the number"] = numbered.map(
	(make) =>
		rounds((receiver) => digits.map((key) => readKey(receiver, key)).join(), [make()], 3),
);
results["a computed read finds an environment variable that was missing before"] =
	Array.from({ length: 3 }, (_, round) => {
		const seen = [readKey(process.env, "MAL_SOUGHT")];
		process.env.MAL_SOUGHT = round;
		seen.push(readKey(process.env, "MAL_SOUGHT"));
		delete process.env.MAL_SOUGHT;
		return [...seen, readKey(process.env, "MAL_SOUGHT")].join();
	});

console.log(JSON.stringify(results));
