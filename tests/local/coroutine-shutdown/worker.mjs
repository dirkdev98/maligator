import { parentPort, workerData } from "node:worker_threads";
import { suspend } from "./suspend.mjs";

const { resume, words } = workerData;
const pending = suspend(resume ? 0 : new Promise(() => {}), ...words, () =>
	process.exit(7),
);
globalThis.pending = pending;
parentPort.postMessage("started");
