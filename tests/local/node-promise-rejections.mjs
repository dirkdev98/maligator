const mode = process.argv[2];
if (mode === "error" || mode === "primitive") {
	Promise.reject(mode === "error" ? new Error("fatal reason") : "fatal reason");
	setTimeout(() => console.log("timer ran"), 10);
} else if (mode === "uncaught") {
	process.on("uncaughtException", (error, origin) => {
		console.log(origin, error.name, error.code, error.message);
	});
	for (const reason of [
		42,
		null,
		Symbol("sample"),
		[],
		{},
		Object.create(null),
		{
			toString() {
				throw new Error("unexpected conversion");
			},
		},
	])
		Promise.reject(reason);
} else {
	const early = Promise.reject("early");
	queueMicrotask(() => early.catch(() => {}));
	const original = Promise.reject("late");
	const forwarded = original.then();
	process.on("unhandledRejection", (reason, promise) => {
		console.log("unhandled", reason, promise === forwarded);
		if (mode === "listener") promise.catch(() => console.log("listener catch"));
	});
	if (mode === "warning") {
		process.on("warning", (warning) => console.log(warning.name, warning.message));
	} else {
		process.on("rejectionHandled", (promise) =>
			console.log("handled", promise === forwarded),
		);
	}
	setTimeout(() => {
		forwarded.catch(() => console.log("timer catch"));
		forwarded.catch(() => {});
		process.nextTick(() => console.log("tick"));
		queueMicrotask(() => console.log("microtask"));
	}, 1);
}
