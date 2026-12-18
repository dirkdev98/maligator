import { Worker } from "node:worker_threads";
import { collectWithLiveWatch } from "./exercise.mjs";

const directory = process.env.MAL_GC_WATCH_DIRECTORY;
if (process.env.MAL_GC_WATCH_ISOLATE === "worker") {
	const worker = new Worker(new URL("./worker.mjs", import.meta.url), {
		workerData: directory,
	});
	worker.on("message", (value) => console.log(value));
	worker.on("error", (error) => {
		throw error;
	});
	worker.on("exit", (code) => {
		process.exitCode = code;
	});
} else {
	console.log(await collectWithLiveWatch(directory));
}
