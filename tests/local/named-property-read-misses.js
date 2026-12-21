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

console.log(JSON.stringify(results));
