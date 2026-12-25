import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";

// What tests/native/intl-*-matrix.test.ts compares with. Another release of Node.js can
// bring another CLDR release, which the generated tables then have to follow.
const names = process.argv.slice(2);
if (names.length === 0)
	throw new Error("Usage: node scripts/record-intl-matrix.ts <date | names>...");
const { node, icu } = process.versions;
for (const name of names) {
	const answers = JSON.parse(
		execFileSync(process.execPath, [`tests/local/intl-${name}-matrix.js`], {
			encoding: "utf8",
			maxBuffer: 16 * 1024 * 1024,
		}),
	) as unknown;
	const output = `tests/local/intl-${name}-matrix.node.json`;
	writeFileSync(output, `${JSON.stringify({ node, icu, answers }, null, "\t")}\n`);
	console.log(JSON.stringify({ output, node, icu }));
}
