import { createHash } from "node:crypto";
import { runRuntimeGapCase } from "../case-runner.mjs";

const bodies = ['{"message":"hello","id":1}', '{"message":"hello","id":2}'];

function run(scale) {
	const operations = 8192 * scale;
	let checksum = 0;
	for (let i = 0; i < operations; i++) {
		const digest = createHash("sha1")
			.update(bodies[i & 1], "utf8")
			.digest("base64");
		checksum += digest.charCodeAt((i >>> 1) % 28);
	}
	return { checksum, operations };
}

runRuntimeGapCase("node-crypto-etag", run);
