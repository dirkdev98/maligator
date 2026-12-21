import { parentPort } from "node:worker_threads";
import type { HelperInbound, ParentPort } from "./helper-host.ts";

const port = parentPort!;

export const helperPort: ParentPort = {
	listen(receive) {
		port.on("message", (message: HelperInbound) => receive(message));
	},
	post: (message) => port.postMessage(message),
};
