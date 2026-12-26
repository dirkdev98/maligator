import { runRuntimeGapCase } from "../case-runner.mjs";

const MODULUS = 1_000_000_007;

function normalized(value) {
	const result = value % MODULUS;
	return result < 0 ? result + MODULUS : result;
}

function jsonStringify(scale) {
	const rows = Array.from({ length: 64 }, (_, id) => ({
		id,
		value: id * 17,
		active: (id & 3) !== 0,
	}));
	let checksum = 0;
	let output;
	const operations = 8_000 * scale;
	for (let index = 0; index < operations; index++) {
		output = JSON.stringify(rows);
		checksum += output.length + (index & 1);
	}
	return { checksum: normalized(checksum), operations, output };
}

function verify({ output }) {
	const records = Array.from(
		{ length: 64 },
		(_, id) => `{"id":${id},"value":${id * 17},"active":${id % 4 !== 0}}`,
	);
	if (output !== `[${records.join(",")}]`) throw new Error("JSON records differ");
}

runRuntimeGapCase("json-stringify", jsonStringify, verify);
