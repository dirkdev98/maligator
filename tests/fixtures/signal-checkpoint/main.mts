import { appendFileSync } from "node:fs";

const mal = (globalThis as unknown as { mal: { _deliverPendingSignals(): void } }).mal;
const [mode, marker] = process.argv.slice(2);

if (mode === "re-raise") {
	// Mirrors the CLI's scratch cleanup: the last listener removes itself and raises
	// the signal again, so the default action ends the process. The marker file is
	// written synchronously, so buffered stdout cannot hide how far the work got.
	process.once("SIGTERM", () => {
		process.kill(process.pid, "SIGTERM");
	});
	process.kill(process.pid, "SIGTERM");
	appendFileSync(marker!, "started\n");
	mal._deliverPendingSignals();
	appendFileSync(marker!, "finished\n");
} else {
	const events: Array<string> = [];
	process.once("SIGINT", () => events.push("listener"));
	process.kill(process.pid, "SIGINT");
	events.push("before checkpoint");
	mal._deliverPendingSignals();
	events.push("after checkpoint");
	setTimeout(() => process.stdout.write(`${events.join(", ")}\n`), 0);
}
