import { parentPort } from "maligator:workers";

parentPort.addEventListener("message", (event) => {
	for (let reply = 0; reply < event.data; reply++) {
		parentPort.postMessage(Number(process.hrtime.bigint()) / 1e6);
	}
});
parentPort.start();
parentPort.postMessage("ready");
