import { parentPort, workerData } from "node:worker_threads";

if (workerData.role === "backlog") {
	for (let index = 0; index < workerData.count; index++)
		workerData.port.postMessage(index);
	parentPort.postMessage("posted");
} else if (workerData.role === "burst") {
	for (let index = 0; index < workerData.count; index++) parentPort.postMessage(index);
	parentPort.postMessage("done");
} else {
	parentPort.once("message", (port) => {
		port.on("message", (value) => {
			parentPort.postMessage(`echo ${value}`);
			if (value === "last") port.close();
		});
	});
}
