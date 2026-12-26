/**
 * Measures startup from spawning the Node compiler helper to receiving its ready
 * reply to the scheduler's initialization message.
 *
 *   node bench/poc/native-host/worker-ready.ts <store directory>
 */
import { enableDriverCompileCache } from "../../../src/driver/compile-cache.ts";
import { helperHost } from "../../../src/driver/helper-host-node.ts";
import type { HelperThread } from "../../../src/driver/helper-host.ts";

const storeRoot = process.argv[2];
if (storeRoot === undefined) throw new Error("usage: worker-ready.ts <store directory>");
enableDriverCompileCache();
const claims = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
let worker: HelperThread | undefined;
let timeout: NodeJS.Timeout | undefined;
try {
	const timing = await new Promise<{ spawnedAtMs: number; spawnToReplyMs: number }>(
		(resolve, reject) => {
			timeout = setTimeout(
				() => reject(new Error("helper did not become ready")),
				10_000,
			);
			const spawnedAt = performance.now();
			worker = helperHost.start(512, {
				message(message) {
					const repliedAt = performance.now();
					if (
						!("ready" in message) ||
						message.ready !== true ||
						message.participant !== 1 ||
						message.threadId !== worker?.id
					) {
						reject(new Error("the helper's first message was not its ready reply"));
						return;
					}
					resolve({ spawnedAtMs: spawnedAt, spawnToReplyMs: repliedAt - spawnedAt });
				},
				failed: (cause) => reject(new Error(`helper failed: ${cause}`)),
				exited: (code) => reject(new Error(`helper exited before ready: ${code}`)),
			});
			worker.post({ init: { participant: 1, threadId: worker.id, storeRoot, claims } });
		},
	);
	console.log(JSON.stringify(timing));
} finally {
	clearTimeout(timeout);
	await worker?.terminate();
}
