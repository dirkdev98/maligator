import { parentPort } from "node:worker_threads";

const before = [typeof Math.main, typeof Reflect.main, typeof Error.main].join();
Math.worker = 1;
parentPort.postMessage([before, typeof Math.worker].join());
