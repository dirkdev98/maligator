import { once } from "node:events";
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, relative, resolve, win32 } from "node:path";
import { isMainThread, parentPort, Worker } from "node:worker_threads";

function current() {
	const cwd = process.cwd();
	return [
		basename(cwd),
		cwd === resolve("."),
		join(cwd, "leaf") === resolve("leaf"),
		relative(cwd, "leaf"),
		win32.basename(win32.resolve(".")),
	];
}

async function workerDirectories(next) {
	const worker = new Worker(new URL("./node-path-cwd.mjs", import.meta.url));
	try {
		const [before] = await once(worker, "message");
		process.chdir(next);
		const changed = once(worker, "message");
		worker.postMessage("cwd");
		const [after] = await changed;
		return [before, after];
	} finally {
		await worker.terminate();
	}
}

if (isMainThread) {
	const initial = process.cwd();
	const root = realpathSync(mkdtempSync(join(tmpdir(), "mal-node-cwd-")));
	const first = join(root, "first");
	const second = join(root, "second");
	mkdirSync(first);
	try {
		process.chdir(first);
		if (process.env.NODE_PATH_CWD_CASE === "worker") {
			mkdirSync(second);
			console.log(JSON.stringify(await workerDirectories(second)));
		} else {
			const before = current();
			renameSync(first, second);
			let failure;
			try {
				process.chdir(join(root, "missing"));
			} catch (error) {
				failure = error.code;
			}
			const cached = current();
			process.chdir(second);
			console.log(JSON.stringify([before, failure, cached, current()]));
		}
	} finally {
		process.chdir(initial);
		rmSync(root, { recursive: true, force: true });
	}
} else {
	parentPort.on("message", () => parentPort.postMessage(current()));
	parentPort.postMessage(current());
}
