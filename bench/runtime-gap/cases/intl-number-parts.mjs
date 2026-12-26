import { runRuntimeGapCase } from "../case-runner.mjs";

function run(scale) {
	const formatter = new Intl.NumberFormat("en-US", { maximumFractionDigits: 3 });
	const operations = 1000 * scale;
	let checksum = 0;
	let parts;
	for (let i = 0; i < operations; i++) {
		parts = formatter.formatToParts((i % 10000) + 0.125);
		for (const part of parts)
			checksum = (checksum + part.type.length + part.value.length) | 0;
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

runRuntimeGapCase("intl-number-parts", run);
