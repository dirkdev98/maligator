import { parentPort, workerData } from "node:worker_threads";
import { collectWithLiveWatch } from "./exercise.mjs";

parentPort.postMessage(await collectWithLiveWatch(workerData));
