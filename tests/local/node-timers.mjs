import { lookup } from "node:dns";
import { getEventListeners } from "node:events";
import timers from "node:timers";
import { scheduler, setImmediate, setInterval, setTimeout } from "node:timers/promises";

const lines = [];
const show = (label, value) => lines.push(`${label} ${JSON.stringify(value)}`);
const errorShape = (error) => [error.name, error.code, error.message];

show("timers identity", [
	timers.setTimeout === globalThis.setTimeout,
	timers.clearInterval === globalThis.clearInterval,
	timers.setImmediate === globalThis.setImmediate,
	typeof timers.promises.setTimeout,
]);
show("setTimeout value", await setTimeout(1, "late"));
show("setImmediate value", await setImmediate("soon"));
show("scheduler", [await scheduler.wait(1), await scheduler.yield()]);
show("bad delay", await setTimeout("5").catch(errorShape));
show("bad options", await setTimeout(1, null, 3).catch(errorShape));
show("bad signal", await setTimeout(1, null, { signal: {} }).catch(errorShape));
show("bad ref", await setImmediate(null, { ref: 1 }).catch(errorShape));
show(
	"aborted",
	await setTimeout(1, null, { signal: AbortSignal.abort("why") }).catch((error) => [
		...errorShape(error),
		error.cause,
	]),
);
const controller = new AbortController();
const pending = setTimeout(1000, null, { signal: controller.signal });
controller.abort(new Error("stop"));
show(
	"abort while waiting",
	await pending.catch((error) => [error.name, error.cause.message]),
);
const unrefed = setTimeout(5, "unref", { ref: false });
show(
	"unref still settles while the loop is busy",
	await Promise.race([unrefed, setTimeout(50, "ref")]),
);

const ticks = [];
let count = 0;
for await (const value of setInterval(1, "tick")) {
	ticks.push(value);
	if (++count === 3) break;
}
show("setInterval", ticks);
const intervalAbort = new AbortController();
const iterator = setInterval(1, "x", { signal: intervalAbort.signal });
show("first tick", await iterator.next());
intervalAbort.abort();
show("aborted interval", await iterator.next().catch((error) => error.name));
const badInterval = setInterval(1, "x", { ref: "no" });
show("bad interval options", await badInterval.next().catch(errorShape));
show("returned interval", await setInterval(1).return("done"));

const globalTimerNames = [
	"setTimeout",
	"clearTimeout",
	"setImmediate",
	"clearImmediate",
	"setInterval",
	"clearInterval",
];
const originalTimers = globalTimerNames.map((name) => globalThis[name]);
let watchdog;
try {
	for (const name of globalTimerNames) globalThis[name] = undefined;
	const interval = setInterval(1, "tick");
	const abort = new AbortController();
	const cancelled = setTimeout(60_000, "late", { signal: abort.signal });
	abort.abort();
	const result = await Promise.race([
		Promise.all([
			setTimeout(1, "timeout"),
			setImmediate("immediate"),
			scheduler.wait(1),
			scheduler.yield(),
			interval.next(),
			cancelled.catch((error) => error.code),
		]),
		new Promise((resolve) => {
			watchdog = originalTimers[0](resolve, 1000, "timer did not settle");
		}),
	]);
	await interval.return();
	show("promises with overwritten globals", result);

	const queued = setInterval(1, Promise.resolve("tick"));
	const results = await Promise.all([
		queued.next(),
		queued.next(),
		queued.return(Promise.resolve("done")),
		queued.next(),
	]);
	show("interval requests settle in order", results);

	function wrapAbortListeners(signal) {
		const add = signal.addEventListener;
		const remove = signal.removeEventListener;
		const wrappers = new Map();
		signal.addEventListener = function (type, listener, options) {
			const wrapper = listener.bind(this);
			wrappers.set(listener, wrapper);
			add.call(this, type, wrapper, { ...options });
		};
		signal.removeEventListener = function (type, listener) {
			remove.call(this, type, wrappers.get(listener) ?? listener);
			wrappers.delete(listener);
		};
	}

	for (const schedule of [
		(signal, delay) => setTimeout(delay, "timeout", { signal }),
		(signal) => setImmediate("immediate", { signal }),
	]) {
		const controller = new AbortController();
		const { signal } = controller;
		signal.addEventListener("abort", (event) => event.stopImmediatePropagation());
		wrapAbortListeners(signal);
		show("promise completion cleanup", [
			await schedule(signal, 1),
			getEventListeners(signal, "abort").length,
		]);
		const waiting = schedule(signal, 60_000);
		controller.abort();
		show("promise abort cleanup", [
			await waiting.catch((error) => error.code),
			getEventListeners(signal, "abort").length,
		]);
	}

	const intervalController = new AbortController();
	intervalController.signal.addEventListener("abort", (event) =>
		event.stopImmediatePropagation(),
	);
	wrapAbortListeners(intervalController.signal);
	const abortable = setInterval(60_000, "late", { signal: intervalController.signal });
	const abortOrder = [];
	const aborted = abortable.next().catch((error) => {
		abortOrder.push("abort");
		return error.code;
	});
	const afterAbort = abortable.next().then((result) => {
		abortOrder.push("done");
		return result;
	});
	intervalController.abort();
	const marker = Promise.resolve().then(() => abortOrder.push("marker"));
	await marker;
	show("abort settles the queued requests", await Promise.all([aborted, afterAbort]));
	show("abort resumes the iterator after dispatch", abortOrder);

	const registration = new AbortController();
	wrapAbortListeners(registration.signal);
	const add = registration.signal.addEventListener;
	registration.signal.addEventListener = function (...args) {
		add.apply(this, args);
		throw new Error("registration failed");
	};
	const broken = setInterval(60_000, "late", { signal: registration.signal });
	show("failed registration", [
		await broken.next().catch((error) => error.message),
		getEventListeners(registration.signal, "abort").length,
	]);
	show(
		"unreferenced immediate with other work",
		await Promise.race([
			setImmediate("immediate", { ref: false }),
			setTimeout(50, "timeout"),
		]),
	);
} finally {
	originalTimers[1](watchdog);
	for (const [index, name] of globalTimerNames.entries()) {
		globalThis[name] = originalTimers[index];
	}
}

const warnings = [];
process.on("warning", (warning) => {
	warnings.push([warning instanceof Error, warning.name, warning.message]);
});
for (const schedule of [timers.setTimeout, timers.setInterval]) {
	for (const delay of [
		undefined,
		0,
		-5,
		NaN,
		"invalid",
		"2",
		0.25,
		2147483647,
		2147483647.5,
		Infinity,
	]) {
		timers.clearTimeout(schedule(() => {}, delay));
	}
}
await setTimeout(2147483648);
show("delay warnings", warnings);

for (const delay of [0, -1, NaN, "invalid", "0", 0.5]) {
	const start = performance.now();
	for (let i = 0; i < 8; i++)
		await new Promise((resolve) => timers.setTimeout(resolve, delay));
	show(`minimum timeout ${delay}`, performance.now() - start >= 5);
	const intervalStart = performance.now();
	await new Promise((resolve) => {
		let ticks = 0;
		const interval = timers.setInterval(() => {
			if (++ticks === 8) {
				timers.clearInterval(interval);
				resolve();
			}
		}, delay);
	});
	show(`minimum interval ${delay}`, performance.now() - intervalStart >= 5);
}

function waitUntilTimerIsDue() {
	const until = performance.now() + 3;
	while (performance.now() < until) {}
}

function scheduleInsideCallback(resolve) {
	const events = [];
	timers.setTimeout(() => {
		events.push("timeout");
		if (events.length === 4) resolve(events);
	}, 0);
	timers.setImmediate(() => {
		events.push("immediate");
		if (events.length === 4) resolve(events);
	});
	Promise.resolve().then(() => events.push("promise"));
	process.nextTick(() => events.push("nextTick"));
	waitUntilTimerIsDue();
}
show(
	"inside I/O",
	await new Promise((resolve, reject) => {
		lookup("localhost", (error) => {
			if (error) reject(error);
			else scheduleInsideCallback(resolve);
		});
	}),
);
show(
	"inside a timer",
	await new Promise((resolve) => timers.setTimeout(scheduleInsideCallback, 1, resolve)),
);
show(
	"nested immediates yield to due timers after queued siblings",
	await new Promise((resolve) => {
		const events = [];
		function mark(label) {
			events.push(label);
			if (events.length === 3) resolve(events);
		}
		timers.setImmediate(() => {
			timers.setTimeout(() => mark("timeout"), 0);
			timers.setImmediate(() => mark("nested"));
			waitUntilTimerIsDue();
		});
		timers.setImmediate(() => mark("sibling"));
	}),
);
globalThis.setInterval = undefined;
globalThis.setImmediate = undefined;
setInterval(60_000);
show("unused interval return", await setInterval(60_000).return("unused"));
function repeatUnreferencedImmediate() {
	setImmediate(undefined, { ref: false }).then(repeatUnreferencedImmediate);
}
repeatUnreferencedImmediate();
console.log(lines.join("\n"));
