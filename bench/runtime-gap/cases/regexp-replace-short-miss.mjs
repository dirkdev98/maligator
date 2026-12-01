import { runRuntimeGapCase } from "../case-runner.mjs";

const inputs = ["field=one", "field=two", "field=six", "field=%2f"];

function run(scale) {
	const operations = 80_000 * scale;
	let checksum = 0;
	for (let i = 0; i < operations; i++) {
		const value = inputs[i & 3].replace(/%2F/gi, "/");
		checksum += value.charCodeAt(value.length - 1);
	}
	return { operations, checksum };
}

runRuntimeGapCase("regexp-replace-short-miss", run, ({ checksum, operations }) => {
	if (checksum !== ((101 + 111 + 120 + 47) * operations) / 4)
		throw new Error("replacement checksum mismatch");
});
