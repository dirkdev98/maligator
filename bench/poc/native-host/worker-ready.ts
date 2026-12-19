/**
 * Starts one PoC compiler helper the way the scheduler does, with the same entry,
 * worker data and bytecode-cache environment, and reports the time from spawning it
 * to its first message, the ready reply it posts once the compiler has loaded.
 *
 *   node bench/poc/native-host/worker-ready.ts <store directory>
 */
import { enableCompileCache, getCompileCacheDir } from "node:module";
import { Worker } from "node:worker_threads";

const storeRoot = process.argv[2];
if (storeRoot === undefined) throw new Error("usage: worker-ready.ts <store directory>");
enableCompileCache();
const cacheDirectory = getCompileCacheDir();
const spawnedAt = performance.now();
const worker = new Worker(new URL("../../../src/driver/worker.ts", import.meta.url), {
	workerData: { storeRoot },
	env: cacheDirectory
		? { ...process.env, NODE_COMPILE_CACHE: cacheDirectory }
		: process.env,
});
worker.once("message", (message: { readonly ready?: boolean }) => {
	const repliedAt = performance.now();
	if (message.ready !== true) throw new Error("the helper's first message was not ready");
	console.log(
		JSON.stringify({ spawnedAtMs: spawnedAt, spawnToReplyMs: repliedAt - spawnedAt }),
	);
	void worker.terminate();
});
