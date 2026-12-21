import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { sha256 } from "../../../src/store/store.ts";

export async function expressControl(argv: ReadonlyArray<string>) {
	const start = performance.now();
	const child = spawn("/usr/bin/nice", ["-n", "15", ...argv], {
		env: { ...process.env, PORT: "0" },
		stdio: ["ignore", "pipe", "pipe"],
	});
	const exited = once(child, "close");
	const timeout = AbortSignal.timeout(10_000);
	const lines = createInterface({ input: child.stdout });
	let stderr = "";
	child.stderr.on("data", (chunk: Buffer) => {
		stderr += chunk.toString();
	});
	try {
		const outcome = (await Promise.race([
			once(lines, "line", { signal: timeout }),
			exited,
		])) as Array<unknown>;
		const line = outcome[0];
		const port = /^PORT (\d+)$/.exec(String(line))?.[1];
		assert(port, `Express did not announce a listening port: ${stderr}`);
		const startedMs = performance.now() - start;
		const response = await fetch(`http://127.0.0.1:${port}/middleware`, {
			signal: timeout,
		});
		const body = await response.text();
		assert.equal(response.status, 200);
		return {
			startedMs,
			responseMs: performance.now() - start,
			responseSha256: sha256(body),
			status: response.status,
		};
	} finally {
		lines.close();
		child.kill();
		await exited;
	}
}
