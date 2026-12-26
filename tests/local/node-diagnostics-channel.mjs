import { AsyncLocalStorage } from "node:async_hooks";
import dc, {
	Channel,
	channel,
	hasSubscribers,
	subscribe,
	tracingChannel,
	unsubscribe,
} from "node:diagnostics_channel";

const lines = [];
const show = (label, value) => lines.push(`${label} ${JSON.stringify(value)}`);
const ch = channel("x");
show("inactive", [
	ch.constructor.name,
	ch.hasSubscribers,
	ch.name,
	ch instanceof Channel,
	channel("x") === ch,
]);
const received = [];
const onMessage = (message, name) => received.push([message, name]);
ch.subscribe(onMessage);
show("active", [
	ch.constructor.name,
	ch.hasSubscribers,
	hasSubscribers("x"),
	ch instanceof Channel,
]);
ch.publish({ a: 1 });
show("received", received);
show("unsubscribe", [
	ch.unsubscribe(onMessage),
	ch.unsubscribe(onMessage),
	ch.hasSubscribers,
	ch.constructor.name,
]);
const symbolName = Symbol("s");
subscribe(symbolName, onMessage);
channel(symbolName).publish(2);
show("symbol channel", [
	received.length,
	unsubscribe(symbolName, onMessage),
	unsubscribe("never", onMessage),
]);
process.on("uncaughtException", (error) => show("uncaught", error.message));
subscribe("y", () => {
	throw new Error("subscriber failed");
});
subscribe("y", (message) => show("second subscriber", message));
channel("y").publish(1);
show("after publish", true);
try {
	channel(1);
} catch (error) {
	show("bad name", [error.code, error.message]);
}
const store = new AsyncLocalStorage();
const stored = channel("stored");
stored.bindStore(store, (data) => ({ wrapped: data }));
stored.subscribe((message) => show("store subscriber sees", [message, store.getStore()]));
show(
	"runStores",
	stored.runStores("payload", (a, b) => [a, b, store.getStore()], null, 1, 2),
);
show("unbindStore", [stored.unbindStore(store), stored.unbindStore(store)]);
const traceName = "op\0tail";
const tc = tracingChannel(traceName);
show("tracing", [Object.keys(tc), tc.start.name, tc.error.name, tc.hasSubscribers]);
const channelNames = ["start", "end", "asyncStart", "asyncEnd", "error"];
const supplied = Object.fromEntries(
	channelNames.map((name) => [name, channel("given:" + name)]),
);
const grouped = tracingChannel(supplied);
const prototype = Object.getPrototypeOf(tc);
function readStart(group) {
	return group.start;
}
for (const group of [tc, grouped]) {
	const fromMap = group === grouped;
	show("fields", [
		Reflect.ownKeys(group),
		channelNames.map((name) => {
			const desc =
				Object.getOwnPropertyDescriptor(group, name) ??
				Object.getOwnPropertyDescriptor(prototype, name);
			const expected = fromMap ? supplied[name] : channel(`tracing:${traceName}:${name}`);
			return [
				group[name] === expected,
				desc.enumerable,
				desc.configurable,
				desc.writable,
				typeof desc.get,
				Reflect.set(group, name, null),
			];
		}),
	]);
}
const startDescriptor = Object.getOwnPropertyDescriptor(prototype, "start");
show("receiver slots", [
	readStart(grouped) === supplied.start,
	readStart(tc) === channel(`tracing:${traceName}:start`),
]);
Object.defineProperty(prototype, "start", { configurable: true, get: () => 1 });
show("replaced getter", readStart(grouped));
const onStart = (value) => show("map subscriber", value);
const handlers = { start: onStart };
grouped.subscribe(handlers);
supplied.start.publish("mapped");
show("map subscription", [
	grouped.hasSubscribers,
	tc.hasSubscribers,
	grouped.unsubscribe(handlers),
	grouped.hasSubscribers,
	grouped.unsubscribe(handlers),
]);
delete prototype.start;
show("deleted getter", readStart(tc) === undefined);
Object.defineProperty(prototype, "start", startDescriptor);
Object.defineProperty(grouped, "start", { configurable: true, value: 2 });
show("shadowed getter", readStart(grouped));
delete grouped.start;
show("restored getter", readStart(grouped) === supplied.start);
try {
	startDescriptor.get.call(Object.create(prototype));
} catch (error) {
	show("unbranded getter", error instanceof TypeError);
}
const events = [];
tc.subscribe({
	start: (context) => events.push(["start", context.value]),
	end: (context) => events.push(["end", context.result ?? null]),
	asyncStart: () => events.push(["asyncStart"]),
	asyncEnd: () => events.push(["asyncEnd"]),
	error: (context) => events.push(["error", context.error.message]),
});
show(
	"traceSync",
	tc.traceSync((a) => a * 2, { value: 1 }, null, 21),
);
try {
	tc.traceSync(
		() => {
			throw new Error("boom");
		},
		{ value: 2 },
	);
} catch (error) {
	events.push(["caught", error.message]);
}
show("tracePromise", await tc.tracePromise(async () => 7, { value: 3 }));
show(
	"tracePromise rejection",
	await tc
		.tracePromise(
			async () => {
				throw new Error("async boom");
			},
			{ value: 4 },
		)
		.catch((error) => error.message),
);
show("events", events);
const argumentList = Array.from({ length: 17 }, (_, index) => index + 1);
const argumentReceiver = { name: "trace receiver" };
const argumentStore = new AsyncLocalStorage();
function observeArguments(...values) {
	return [this === argumentReceiver, argumentStore.getStore(), values];
}
const argumentTrace = tracingChannel("forward arguments");
show(
	"inactive trace arguments",
	argumentTrace.traceSync(observeArguments, {}, argumentReceiver, ...argumentList),
);
const argumentContext = { scope: "arguments" };
argumentTrace.start.bindStore(argumentStore);
argumentTrace.start.subscribe(() => {});
show(
	"runStores arguments",
	argumentTrace.start.runStores(
		argumentContext,
		observeArguments,
		argumentReceiver,
		...argumentList,
	),
);
show(
	"active trace arguments",
	argumentTrace.traceSync(
		observeArguments,
		argumentContext,
		argumentReceiver,
		...argumentList,
	),
);
show(
	"tracePromise arguments",
	await argumentTrace.tracePromise(
		function (...values) {
			return Promise.resolve(observeArguments.apply(this, values));
		},
		argumentContext,
		argumentReceiver,
		...argumentList,
	),
);
show(
	"tracePromise rejected arguments",
	await argumentTrace
		.tracePromise(
			function (...values) {
				return Promise.reject(observeArguments.apply(this, values));
			},
			argumentContext,
			argumentReceiver,
			...argumentList,
		)
		.catch((reason) => reason),
);
show("default", [dc.channel === channel, typeof dc.tracingChannel]);
setTimeout(() => console.log(lines.join("\n")), 5);
