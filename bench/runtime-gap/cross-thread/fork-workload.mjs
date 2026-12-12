import { fork } from "node:child_process";
import { once } from "node:events";
import { runAsyncRuntimeGapCase } from "../async-case-runner.mjs";

const WINDOW = 64;
const TEXT = "telemetry: ready\nworker 🌱";

function sendMessages(target, count) {
	return new Promise((resolve, reject) => {
		let sent = 0;
		let checksum = 0;
		function sendBatch() {
			const end = Math.min(count, sent + WINDOW);
			for (; sent < end; sent++) {
				target.send({ index: sent, payload: TEXT, status: "ready" });
			}
		}
		function receive({ received, sum }) {
			if (received !== sent) {
				target.off("message", receive);
				reject(new Error(`Expected IPC acknowledgement of ${sent} messages`));
				return;
			}
			checksum += sum;
			if (received === count) {
				target.off("message", receive);
				resolve(checksum);
			} else sendBatch();
		}
		target.on("message", receive);
		sendBatch();
	});
}

function receiveMessages(target, count, finish) {
	return new Promise((resolve, reject) => {
		let received = 0;
		let sum = 0;
		let checksum = 0;
		function receive({ index, payload, status }) {
			if (payload !== TEXT || status !== "ready" || index !== received++) {
				target.off("message", receive);
				reject(new Error(`IPC payload mismatch at ${received}`));
				return;
			}
			sum += index;
			if (received === count) {
				target.off("message", receive);
				finish();
			}
			if (received % WINDOW === 0 || received === count) {
				target.send({ received, sum });
				checksum += sum;
				sum = 0;
			}
			if (received === count) resolve(checksum);
		}
		target.on("message", receive);
	});
}

function childProcess(fromChild) {
	if (typeof process.send !== "function")
		throw new Error("Child process IPC is unavailable");
	async function command(count) {
		process.off("message", command);
		const finish = () => process.on("message", command);
		if (fromChild) {
			await sendMessages(process, count);
			finish();
			process.send("complete");
		} else await receiveMessages(process, count, finish);
	}
	process.on("message", command);
	process.send("ready");
}

export async function benchmarkFork(id, direction) {
	const fromChild = direction === "from-child";
	if (process.env.MAL_RUNTIME_GAP_IPC_CHILD === "1") {
		childProcess(fromChild);
		return;
	}
	// A compiled process runs its own entrypoint, and script hosts consume this path.
	const child = fork(process.argv[1], [], {
		execPath: process.execPath,
		execArgv: [],
		env: { ...process.env, MAL_RUNTIME_GAP_IPC_CHILD: "1" },
		stdio: ["ignore", "ignore", "inherit", "ipc"],
		serialization: "json",
	});
	let closing = false;
	let exited;
	const failed = new Promise((_, reject) => child.on("error", reject));
	const closed = new Promise((resolve) => {
		const finish = (code, signal) => {
			exited = { code, signal };
			resolve();
		};
		child.once("exit", finish);
		child.once("close", finish);
	});
	const earlyExit = closed.then(() => {
		if (!closing)
			throw new Error(
				`IPC child exited during benchmark (${exited.code}, ${exited.signal})`,
			);
	});
	try {
		await Promise.race([failed, earlyExit, run()]);
	} finally {
		closing = true;
		if (child.connected) child.disconnect();
		await closed;
	}
	if (exited.code !== 0 || exited.signal !== null)
		throw new Error("IPC child failed to shut down");
	async function run() {
		if ((await once(child, "message"))[0] !== "ready")
			throw new Error("IPC child did not initialize");
		await runAsyncRuntimeGapCase(id, async (scale) => {
			const count = 2048 * scale;
			let complete;
			const receiving = fromChild
				? receiveMessages(child, count, () => {
						complete = once(child, "message");
					})
				: undefined;
			child.send(count);
			const checksum = await (receiving ?? sendMessages(child, count));
			if (fromChild && (await complete)[0] !== "complete")
				throw new Error("Missing IPC child completion");
			if (checksum !== (count * (count - 1)) / 2)
				throw new Error("IPC checksum mismatch");
			return { operations: count, checksum };
		});
	}
}
