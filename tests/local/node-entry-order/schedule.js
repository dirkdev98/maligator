function schedule(phase) {
	console.log(phase);
	process.nextTick(() => console.log(phase, "tick"));
	queueMicrotask(() => console.log(phase, "microtask"));
	Promise.resolve().then(() => console.log(phase, "promise"));
	setImmediate(() => console.log(phase, "immediate"));
	setTimeout(() => console.log(phase, "timer"), 0);
}

schedule("entry");
