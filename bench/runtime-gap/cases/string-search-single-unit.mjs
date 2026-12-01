import { runRuntimeGapCase } from "../case-runner.mjs";

const fields = ["first", "second", "flat=part", "part="];

function run(scale) {
	const operations = 120_000 * scale;
	let checksum = 0;
	for (let i = 0; i < operations; i++) {
		checksum += fields[i & 3].indexOf("=", i & 1);
	}
	return { operations, checksum };
}

runRuntimeGapCase("string-search-single-unit", run, ({ checksum, operations }) => {
	if (checksum !== (6 * operations) / 4) throw new Error("search checksum mismatch");
});
