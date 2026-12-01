import { runRuntimeGapCase } from "../case-runner.mjs";

const has = Object.prototype.hasOwnProperty;
const records = [{ left: 1 }, { __proto__: null, right: 2 }];
const names = ["left=value", "right=value"].map((pair) =>
	pair.slice(0, pair.indexOf("=")),
);

function run(scale) {
	const rounds = 80_000 * scale;
	let checksum = 0;
	for (let i = 0; i < rounds; i++) {
		const record = records[i & 1];
		const name = names[(i >> 1) & 1];
		if (has.call(record, name)) checksum += 1;
		if (Object.hasOwn(record, name)) checksum += 2;
	}
	return { operations: rounds * 2, checksum };
}

runRuntimeGapCase("object-has-own-string", run, ({ checksum, operations }) => {
	if (checksum !== (operations * 3) / 4)
		throw new Error("own-property checksum mismatch");
});
