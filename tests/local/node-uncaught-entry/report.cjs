process.on("uncaughtException", (error, origin) =>
	console.log("caught", error?.message ?? error, origin),
);
process.on("exit", (code) => console.log("exit", code));
process.nextTick(() => console.log("tick"));
Promise.resolve().then(() => console.log("job"));
