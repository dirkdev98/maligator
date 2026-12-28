import { parentPort } from "node:worker_threads";
import type { HelperInbound, ParentPort } from "./helper-host.ts";

const port = parentPort!;

export const helperPort: ParentPort = {
	listen(receive, failed) {
		port.on("message", (message: HelperInbound) => receive(message));
		port.on("messageerror", failed);
	},
	// Node's port takes a mutable list.
	post: (message, transfer) => port.postMessage(message, [...(transfer ?? [])]),
};
