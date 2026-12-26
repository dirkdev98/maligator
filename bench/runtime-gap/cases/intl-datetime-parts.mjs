import { runRuntimeGapCase } from "../case-runner.mjs";

function run(scale) {
	const formatter = new Intl.DateTimeFormat("en-US", { dateStyle: "medium" });
	const operations = 500 * scale;
	let checksum = 0;
	let parts;
	for (let i = 0; i < operations; i++) {
		const epoch = 1700000000000 + (i % 27) * 86400000;
		parts = formatter.formatToParts(epoch);
		for (const part of parts) {
			checksum =
				(checksum +
					part.type.length +
					part.value.length +
					part.value.charCodeAt(i % part.value.length)) |
				0;
		}
	}
	return {
		operations,
		get checksum() {
			let ordered = checksum;
			for (const part of parts) {
				const text = part.type + "\0" + part.value + "\0";
				for (let i = 0; i < text.length; i++)
					ordered = Math.imul(ordered, 31) + text.charCodeAt(i);
			}
			return ordered >>> 0;
		},
	};
}

runRuntimeGapCase("intl-datetime-parts", run);
