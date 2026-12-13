// Node's uncaught-exception and unhandled-rejection pipeline, ending in a fatal throw.
process.on("exit", (code) => console.log("exit", code));
process.on("uncaughtExceptionMonitor", (error, origin) =>
	console.log("monitor", error.message, origin),
);
process.on("uncaughtException", (error, origin) =>
	console.log("caught", error.message, origin),
);
setTimeout(() => {
	throw new Error("from a timer");
}, 1);
setTimeout(() => {
	process.on("unhandledRejection", (reason, promise) =>
		console.log("unhandled", reason.message, promise instanceof Promise),
	);
	Promise.reject(new Error("rejected"));
}, 5);
setTimeout(() => {
	process.removeAllListeners("unhandledRejection");
	Promise.reject(new Error("rejected without a listener"));
}, 10);
// Each later phase starts from the previous one instead of a fixed delay: a stalled
// event loop runs every due timer in one pass, which would clear the capture callback
// before the captured throw.
setTimeout(() => {
	process.removeAllListeners("uncaughtException");
	process.setUncaughtExceptionCaptureCallback((error) => {
		console.log("captured", error.message);
		setTimeout(fatal, 1);
	});
	setTimeout(() => {
		throw new Error("captured throw");
	}, 1);
}, 15);
function fatal() {
	process.setUncaughtExceptionCaptureCallback(null);
	setTimeout(() => console.log("never runs"), 100);
	console.log("fatal next");
	throw new Error("fatal");
}
