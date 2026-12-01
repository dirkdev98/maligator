const events = require("node:events");
const { EventEmitter, captureRejectionSymbol } = events;
const key = Symbol.for("nodejs.rejection");

console.log(
	"symbol",
	captureRejectionSymbol === key,
	EventEmitter.captureRejectionSymbol === key,
);
for (const value of ["true", 0]) {
	try {
		new EventEmitter({ captureRejections: value });
		console.log("option", typeof value, "accepted");
	} catch (error) {
		console.log("option", typeof value, error.code);
	}
}
try {
	EventEmitter.captureRejections = 1;
} catch (error) {
	console.log("global", error.code);
}

const disabled = new EventEmitter();
EventEmitter.captureRejections = true;
const inherited = new EventEmitter({ captureRejections: false });
EventEmitter.captureRejections = false;
disabled.on("work", () => ({
	get then() {
		throw new Error("disabled capture read then");
	},
}));
disabled.emit("work");
inherited.on("error", (reason) => {
	console.log("fallback", reason);
	return {
		then() {
			throw new Error("recaptured forwarded error");
		},
	};
});
inherited.once("work", () => Promise.reject("promise"));
inherited.emit("work");

const emitter = new EventEmitter({ captureRejections: true });
const type = Symbol("work");
const argument = {};
emitter[key] = function (reason, event, ...args) {
	console.log(
		"hook",
		this === emitter,
		reason,
		event === type,
		args.length,
		args[0] === argument,
	);
};
const thenable = function () {};
Object.defineProperty(thenable, "then", {
	get() {
		console.log("get then");
		return function (fulfilled, reject) {
			console.log("call then", this === thenable, fulfilled);
			reject("first");
			reject("second");
		};
	},
});
emitter.on(type, () => thenable);
emitter.on(type, () => ({
	get then() {
		throw new Error("getter");
	},
}));
const shadowed = function () {};
Object.defineProperty(shadowed, "call", {
	get() {
		throw new Error("then.call");
	},
});
emitter.on(type, () => ({ then: shadowed }));
emitter.on("error", (error) => console.log("synchronous error", error.message));
emitter.emit(type, argument, 2);
console.log("returned");
process.nextTick(() => console.log("sibling tick"));
Promise.resolve().then(() => console.log("sibling promise"));

const unhandled = new EventEmitter({ captureRejections: true });
const reason = { message: "rejected" };
process.once("uncaughtException", (error) =>
	console.log("unhandled rejection", error.code, error.message, error.context === reason),
);
unhandled.on("work", () => Promise.reject(reason));
unhandled.emit("work");
