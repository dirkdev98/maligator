import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { buildNativeBinary, runToStdout, STRESS_ENV } from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/placed-fields.mjs";
const outDir = mkdtempSync(join(tmpdir(), "mal-placed-fields-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));
let expected: string;
beforeAll(() => {
	expected = nodeReferenceOutput([fixture]);
});

it.each(["conservative", "precise"] as const)(
	"objects whose fields the compiler places behave like any other (%s roots)",
	(nativeStackRoots) => {
		const binary = buildNativeBinary({
			fixture,
			name: `placed-fields-${nativeStackRoots}`,
			compiled: true,
			nativeStackRoots,
			outDir,
		});
		expect(runToStdout(binary)).toBe(expected);
		expect(runToStdout(binary, { env: STRESS_ENV, timeoutMs: 120_000 })).toBe(expected);
	},
	600_000,
);

it("copies as many names as an object has room for onto an empty one with places for others", () => {
	const fixture = join(outDir, "many-names.mjs");
	const names = Array.from({ length: 252 }, (_, index) => `p${index}: value`);
	writeFileSync(
		fixture,
		`
const left = (value) => ({ x: value, y: 1, z: 2, u: 3, v: 4 });
const right = (value) => { const o = { v: 1, u: value }; o.z = 3; o.y = 4; o.x = 5; return o; };
const sum = (o) => o.x + o.y + o.z + o.u + o.v;
const copy = (from) => { const o = {}; Object.assign(o, from); o.y = 1; o.x = 2; o.z = 3; o.u = 4; o.v = 5; return o; };
const many = (value) => ({ ${names.join(", ")} });
for (let n = 0; n < 50; n++) console.log(sum(left(n)), sum(right(n)), sum(copy({ x: n })));
const made = copy(many(7));
console.log(sum(made), Object.keys(made).join(), Object.values(made).join());
`,
	);
	const binary = buildNativeBinary({
		fixture,
		name: "many-names",
		compiled: true,
		outDir,
	});
	expect(runToStdout(binary)).toBe(nodeReferenceOutput([fixture]));
}, 300_000);
