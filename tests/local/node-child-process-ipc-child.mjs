const mode = process.argv[2];
if (mode === "idle") {
	process.on("message", () => {});
	process.channel.unref();
} else if (mode === "parent-disconnect") {
	process.channel.unref();
	process.channel.ref();
	process.on("disconnect", () => {
		process.exitCode = process.channel === null && process.connected === false ? 0 : 1;
	});
	process.send("ready");
} else {
	process.send([
		mode,
		process.connected,
		process.channel.fd,
		process.env.NODE_CHANNEL_FD,
	]);
	let received = 0;
	process.on("message", (value) => {
		received++;
		if (typeof value === "string") {
			process.send([received, value.length, value.slice(-2)]);
		} else if (value.finish) {
			process.send([received, value.finish]);
			if (mode === "spawn") process.exit(0);
			else process.disconnect();
		} else {
			process.send([received, value]);
		}
	});
}
