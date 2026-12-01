import { runRuntimeGapCase } from "../case-runner.mjs";

const records = [{ left: 1 }, { right: 2 }];
const snapshots = new Array(8);

function run(scale) {
	const operations = 80_000 * scale;
	let checksum = 0;
	for (let i = 0; i < operations; i++) {
		const keys = Object.keys(records[i & 1]);
		snapshots[i & 7] = keys;
		checksum += keys[0].length;
	}
	return { operations, checksum };
}

runRuntimeGapCase("object-keys-single-field", run, ({ checksum, operations }) => {
	if (checksum !== (9 * operations) / 2 || snapshots[0] === snapshots[2])
		throw new Error("key snapshot mismatch");
});
