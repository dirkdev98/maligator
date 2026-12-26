import { runRuntimeGapCase } from "../case-runner.mjs";

const render = Reflect.get(Function.prototype, process.argv[4] ?? "toString");
if (typeof render !== "function") throw new Error("unknown rendering target");

function run(scale) {
	const operations = 100_000 * scale;
	let checksum = 0;
	let source;
	for (let index = 0; index < operations; index++) {
		source = render.call(Math.max);
		checksum = (checksum + source.length + source.charCodeAt(9)) | 0;
	}
	return {
		operations,
		get checksum() {
			const score = source.length + source.charCodeAt(9);
			if (
				checksum >>> 0 !== Math.imul(operations, score) >>> 0 ||
				!/\bmax\b/.test(source) ||
				!/\[\s*native\s+code\s*\]/.test(source)
			) {
				throw new Error("function source did not consistently describe native Math.max");
			}
			return operations;
		},
	};
}

runRuntimeGapCase("call-function-source-reuse", run);
