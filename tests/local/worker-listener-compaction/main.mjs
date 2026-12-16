import { MessageChannel } from "node:worker_threads";

const { port1, port2 } = new MessageChannel();
const calls = [];
const record = (label) => (value) => calls.push(`${label}:${value}`);

switch (process.argv[2]) {
	case "order": {
		port1.on("message", record("first"));
		port1.once("message", record("once"));
		port1.once("other", record("other"));
		port1.once("message", record("second-once"));
		port1.on("message", record("last"));
		port1.emit("message", "first");
		port1.emit("message", "second");
		port1.emit("other", "third");
		break;
	}
	case "recursive": {
		port1.once("message", (value) => {
			record("once")(value);
			port1.emit("message", "inner");
		});
		port1.on("message", record("persistent"));
		port1.emit("message", "outer");
		break;
	}
	case "edits": {
		const removed = record("removed");
		port1.on("message", removed);
		port1.once("message", (value) => {
			record("edit")(value);
			port1.off("message", removed);
			port1.on("message", record("added"));
		});
		port1.emit("message", "first");
		port1.emit("message", "second");
		break;
	}
}
console.log(calls.join(","));
port1.close();
port2.close();
