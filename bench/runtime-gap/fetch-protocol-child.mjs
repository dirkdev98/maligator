import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

export async function withFetchChild(workload, run) {
	const child = spawn(
		process.env.MAL_RUNTIME_GAP_NODE ?? "node",
		[fileURLToPath(new URL("./fetch-protocol-origin.mjs", import.meta.url)), workload],
		{ stdio: ["pipe", "pipe", "inherit"] },
	);
	const closed = new Promise((resolve) => child.once("close", resolve));
	const listening = new Promise((resolve, reject) => {
		child.once("error", reject);
		let stdout = "";
		child.stdout.on("data", (chunk) => {
			stdout += chunk.toString();
			if (!stdout.includes("\n")) return;
			const port = Number(stdout.trim());
			if (Number.isInteger(port) && port > 0 && port <= 65535) resolve(port);
			else reject(new Error(`Invalid Fetch server port: ${stdout.trim()}`));
		});
	});
	let status;
	try {
		const port = await Promise.race([
			listening,
			closed.then((code) => {
				throw new Error(`Fetch server exited before listening (status ${code})`);
			}),
		]);
		await run(`http://127.0.0.1:${port}`);
	} finally {
		child.stdin.end();
		status = await closed;
	}
	if (status !== 0) throw new Error(`Fetch server exited with status ${status}`);
}
