import { parentPort } from "maligator:workers";
import type { MessagePort } from "maligator:workers";
import type { HelperInbound, HelperOutbound, ParentPort } from "./helper-host.ts";

const port = parentPort as MessagePort<HelperOutbound, HelperInbound> | null;
if (port === null) throw new Error("the compiler's helper entry runs only as a worker");

export const helperPort: ParentPort = {
	listen(receive, failed) {
		// Assigning the handler starts delivery, so messages the coordinator posted
		// during startup arrive in order from here on.
		port.onmessage = (event) => receive(event.data);
		port.onmessageerror = failed;
	},
	post: (message, transfer) => {
		if (port.postMessage(message, transfer) === undefined)
			throw new Error("the parent port did not admit the message");
	},
};
