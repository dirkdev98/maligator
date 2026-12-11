import { runAsyncRuntimeGapCase } from "./async-case-runner.mjs";

export async function runFetchKeepaliveSmall(id, origin, chainCount) {
	async function chain(first, operations) {
		let checksum = 0;
		for (let index = first; index < operations; index += chainCount) {
			const response = await fetch(`${origin}/${index}`);
			checksum += Number(await response.text());
		}
		return checksum;
	}

	await runAsyncRuntimeGapCase(id, async (scale) => {
		const operations = 256 * scale;
		const chains = [];
		for (let first = 0; first < chainCount; first++)
			chains.push(chain(first, operations));
		let checksum = 0;
		for (const value of await Promise.all(chains)) checksum += value;
		if (checksum !== (operations * (operations - 1)) / 2)
			throw new Error("Lost responses");
		return { operations, checksum };
	});
}

export async function runFetchStreamDownload(id, origin) {
	await runAsyncRuntimeGapCase(id, async (scale) => {
		const chunks = 64 * scale;
		const response = await fetch(`${origin}/${chunks}`);
		const reader = response.body.getReader();
		let checksum = 0;
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			checksum += value.byteLength;
		}
		if (checksum !== chunks * 64 * 1024) throw new Error("Incomplete body");
		return { operations: checksum / 1024, checksum };
	});
}
