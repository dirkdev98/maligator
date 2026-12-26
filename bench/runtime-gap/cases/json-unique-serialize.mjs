import { runRuntimeGapCase } from "../case-runner.mjs";

const source = [];
for (let index = 0; index < 1024; index++) {
	const record = { value: index };
	record["unique-property-" + index] = index * 17;
	source.push(record);
}

function run(scale) {
	let checksum = 5381;
	let output;
	const operations = 32 * scale;
	for (let batch = 0; batch < operations; batch++) {
		output = JSON.stringify(source);
		checksum =
			(checksum +
				output.length +
				output.charCodeAt(0) +
				output.charCodeAt(output.length - 1)) |
			0;
	}
	return { checksum: checksum >>> 0, operations, output };
}

function verify({ output }) {
	const records = Array.from(
		{ length: source.length },
		(_, index) => `{"value":${index},"unique-property-${index}":${index * 17}}`,
	);
	if (output !== `[${records.join(",")}]`) throw new Error("JSON records differ");
}

runRuntimeGapCase("json-unique-serialize", run, verify);
