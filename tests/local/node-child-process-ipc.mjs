import { fork, spawn } from "node:child_process";

const mode = process.env.MAL_IPC_MODE;
const entry = process.env.MAL_IPC_ENTRY;
const executable = process.env.MAL_IPC_EXEC;
const options = executable ? { execPath: executable } : {};
const child =
	mode === "spawn"
		? spawn(executable || entry, executable ? [entry, mode] : [mode], {
				stdio: ["ignore", "ignore", "inherit", "ignore", "ipc"],
				serialization: "json",
			})
		: fork(entry, [mode], options);

// Node can unref the pipe when the large send completes. Keep reading until EOF
// even if the child process handle closes first.
if (mode === "spawn") child.channel.ref();
console.log("open", child.connected, child.stdio.length);
child.on("message", (message, handle) => {
	console.log("message", JSON.stringify(message), typeof handle);
	if (mode === "parent-disconnect") {
		child.disconnect();
		console.log("requested", child.connected, child.channel === null);
	}
});
child.on("spawn", () => {
	console.log("spawn");
	if (mode === "idle" || mode === "parent-disconnect") return;
	child.send({ text: "first\nline" }, null, {}, (error) => console.log("sent", error));
	process.nextTick(() => console.log("tick"));
	queueMicrotask(() => console.log("microtask"));
	child.send("abc".repeat(90000) + "🌱");
	child.send({ finish: true });
});
child.on("disconnect", () => {
	console.log("disconnect", child.connected, child.channel === null);
	console.log(
		"closed send",
		child.send(null, (error) => console.log(error.code)),
	);
});
child.on("exit", (code, signal) => console.log("exit", code, signal));
child.on("close", (code, signal) => console.log("close", code, signal));
