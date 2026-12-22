import { parentPort, workerData } from "maligator:workers";
import { reasons } from "./reasons.mjs";

const reason = reasons[workerData]();
process.on("unhandledRejection", (seen) => {
	parentPort.postMessage(`handled ${seen === reason}`);
	setTimeout(() => parentPort.close(), 5);
});
Promise.reject(reason);
