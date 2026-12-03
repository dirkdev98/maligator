import { resolveObjectURL } from "node:buffer";
import { parentPort, workerData } from "node:worker_threads";

URL.revokeObjectURL(workerData);
parentPort.postMessage(resolveObjectURL(workerData) === undefined);
