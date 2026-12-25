import {
	isMainThread,
	MessageChannel,
	parentPort,
	Worker,
	workerData,
} from "node:worker_threads";

const post = (...values) => parentPort.postMessage(values.join(" "));
const rejectAndWait = (reason, after) => {
	Promise.reject(reason);
	setTimeout(() => post(after), 5);
};
const throwAndWait = (message, after) => {
	setTimeout(() => {
		throw new Error(message);
	}, 1);
	setTimeout(() => post(after), 20);
};
const onException = () =>
	process.on("uncaughtException", (error, origin) =>
		post("exception", error.message, origin),
	);

/** Each runs in its own worker, which reports what its listeners saw. */
const cases = {
	"a rejection reaches the worker's own listener before its late handler"() {
		process.on("unhandledRejection", (reason, promise) => {
			post("unhandled", reason);
			promise.catch(() => {});
		});
		process.on("rejectionHandled", () => post("handled"));
		rejectAndWait("reason", "continued");
	},
	"a rejection without a rejection listener becomes an exception"() {
		onException();
		rejectAndWait(new Error("rejected"), "continued");
	},
	"a rejection no listener takes fails the worker"() {
		rejectAndWait(new TypeError("rejected"), "unreachable");
	},
	"a rejection without an error fails the worker with one that quotes the reason"() {
		rejectAndWait(undefined, "unreachable");
	},
	"an error that fails the worker keeps a property with an index for a name"() {
		throw Object.assign(new Error("indexed"), { 12: "twelve", named: "kept" });
	},
	"a timer's throw reaches the worker's own listener"() {
		onException();
		throwAndWait("timer", "continued");
	},
	"a tick's throw reaches the worker's own listener"() {
		onException();
		process.nextTick(() => {
			throw new Error("tick");
		});
		setTimeout(() => post("continued"), 5);
	},
	"a throw while the worker's module evaluates reaches its listener"() {
		process.on("uncaughtException", (error) => post("exception", error.message));
		setTimeout(() => post("continued"), 5);
		throw new Error("entry");
	},
	"a monitor sees the throw that then fails the worker"() {
		process.on("uncaughtExceptionMonitor", (error, origin) =>
			post("monitor", error.message, origin),
		);
		throwAndWait("monitored", "unreachable");
	},
	"a listener's own throw fails the worker"() {
		process.on("uncaughtException", () => {
			throw new Error("from the listener");
		});
		throwAndWait("timer", "unreachable");
	},
	"a listener can exit the worker"() {
		process.on("uncaughtException", () => process.exit(7));
		throwAndWait("timer", "unreachable");
	},
	"a throw of one port listener leaves the others their turn"() {
		onException();
		const { port1, port2 } = new MessageChannel();
		const fail = (name) => {
			post(name);
			throw new Error(name);
		};
		port1.on("message", () => fail("on"));
		port1.addEventListener("message", () => fail("listener"));
		port1.onmessage = () => {
			port1.close();
			fail("onmessage");
		};
		port2.postMessage("");
	},
	"an exit in an abort listener ends the dispatch"() {
		const controller = new AbortController();
		controller.signal.addEventListener("abort", () => process.exit(5));
		controller.signal.addEventListener("abort", () => post("unreachable"));
		controller.abort();
		post("unreachable");
	},
};

const run = (name) =>
	new Promise((resolve) => {
		// The error and the messages arrive over separate channels.
		const events = [];
		let failure = [];
		new Worker(new URL("./node-worker-uncaught.mjs", import.meta.url), {
			workerData: name,
		})
			.on("message", (event) => events.push(event))
			.on("error", (error) => {
				const own = Object.values(error).sort();
				failure = [["error", error.name, error.message, ...own].join(" ")];
			})
			.on("exit", (code) => resolve([...events, ...failure, `exit ${code}`]));
	});

if (isMainThread) {
	const names = Object.keys(cases);
	Promise.all(names.map(run)).then((results) =>
		console.log(
			JSON.stringify(Object.fromEntries(names.map((name, i) => [name, results[i]]))),
		),
	);
} else cases[workerData]();
