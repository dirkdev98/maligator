import { Worker, createWorkerUrl } from "maligator:workers";

const entry = createWorkerUrl("./worker.mjs", import.meta.url);
const workerCount = Number(process.argv[2]);
const burst = 8;
const rounds = 20;
const jobMs = 1;
const workers = [];
const replies = [];
let completedTurns = 0;
let remaining = 0;
let finishRound;
const clock = () => Number(process.hrtime.bigint()) / 1e6;

function runInlineJob() {
	const until = performance.now() + jobMs;
	while (performance.now() < until) {}
	completedTurns++;
	if (remaining > 0) setImmediate(runInlineJob);
	else finishRound();
}

let ready = 0;
let allReady;
const readiness = new Promise((resolve) => {
	allReady = resolve;
});
for (let index = 0; index < workerCount; index++) {
	const worker = new Worker(entry);
	const port = worker.port;
	port.addEventListener("message", (event) => {
		const value = event.data;
		if (value === "ready") {
			if (++ready === workerCount) allReady();
			return;
		}
		replies.push(clock() - value);
		remaining--;
	});
	port.start?.();
	workers.push({ worker, port });
}

await readiness;
for (let round = 0; round < rounds; round++) {
	remaining = workerCount * burst;
	await new Promise((resolve) => {
		finishRound = resolve;
		setImmediate(() => {
			for (const { port } of workers) port.postMessage(burst);
			runInlineJob();
		});
	});
}
for (const { worker } of workers) await worker.terminate();
if (replies.length !== rounds * workerCount * burst || replies.some((ms) => ms < 0)) {
	throw new Error("Missing replies or incompatible monotonic clocks");
}
console.log(
	JSON.stringify({ workerCount, burst, rounds, jobMs, completedTurns, replies }),
);
