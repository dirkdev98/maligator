import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";

// What tests/native/intl-date-matrix.test.ts compares with. Another release of Node.js can
// bring another CLDR release, whose patterns the generated date patterns then have to follow.
const answers = JSON.parse(
	execFileSync(process.execPath, ["tests/local/intl-date-matrix.js"], {
		encoding: "utf8",
		maxBuffer: 16 * 1024 * 1024,
	}),
) as unknown;
const output = "tests/local/intl-date-matrix.node.json";
const { node, icu } = process.versions;
writeFileSync(output, `${JSON.stringify({ node, icu, answers }, null, "\t")}\n`);
console.log(JSON.stringify({ output, node, icu }));
