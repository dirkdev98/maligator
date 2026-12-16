import { MessageChannel } from "node:worker_threads";

const { port1, port2 } = new MessageChannel();
const scenario = process.argv[2];

function finish() {
	port1.close();
	port2.close();
}

if (scenario === "throw") {
	process.once("uncaughtException", (error) => {
		console.log(error.message);
		finish();
	});
	port1.addEventListener(
		"message",
		() => {
			throw new Error("message callback");
		},
		{ once: true },
	);
} else {
	const count = Number(scenario);
	for (let i = 0; i < count; i++) {
		const marker = { label: i };
		function callback(event) {
			console.log(marker.label, this === port1, event.data.value);
			port1.removeEventListener("message", callback);
			if (i === count - 1) finish();
		}
		port1.addEventListener("message", callback, { once: i === 0 });
	}
}
port1.start();
port2.postMessage({ value: "payload" });
