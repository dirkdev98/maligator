import { Worker } from "node:worker_threads";
import { createWorkerUrl } from "maligator:workers";
import { suspend } from "./suspend.mjs";

const [mode, ...words] = process.argv.slice(2);
if (mode === "main") {
	globalThis.pending = suspend(new Promise(() => {}), ...words, console.log);
	console.log("started");
} else {
	const worker = new Worker(createWorkerUrl("./worker.mjs", import.meta.url), {
		workerData: { resume: mode === "resuming", words },
	});
	worker.on("message", (value) => console.log(value));
	worker.on("exit", (code) => console.log("exit", code));
}
