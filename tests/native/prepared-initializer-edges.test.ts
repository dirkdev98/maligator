import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import {
	buildBackendPairFromOneProgramImage,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

it("keeps dynamic writes on the existing-object edge of a prepared initializer", () => {
	const directory = mkdtempSync(join(tmpdir(), "mal-prepared-edge-"));
	try {
		const fixture = join(directory, "initializer.mjs");
		const rows = [
			2 ** 31,
			2 ** 32 - 2,
			2 ** 32 - 1,
			...Array.from({ length: 28 }, (_, index) => index),
		];
		const assignments = rows.map((key, index) => {
			const name = `Field${index}`;
			return `target[target.${name} = ${key}] = "${name}";`;
		});
		writeFileSync(
			fixture,
			`function initialize(existing, onReady) {
  const target = existing || {};
  ${assignments.join("\n  ")}
  target["02"] = "text";
  onReady(target);
  return target;
}
const a = initialize(undefined, object => {
  console.log(Object.keys(object).join(","));
  object.Field0 = "changed";
});
const b = initialize(undefined, object => console.log(object[2147483648], object[4294967294], object[4294967295]));
console.log(a === b, a.Field0, b.Field0);
const existing = new Proxy({}, {
  set(target, property, value) {
    if (property === "1") throw Error("blocked " + value);
    return Reflect.set(target, property, value);
  }
});
try { initialize(existing, () => console.log("unexpected")); }
catch (error) { console.log(error.message, Object.keys(existing).join(",")); }`,
		);
		const expected = nodeReferenceOutput([fixture]);
		const pair = buildBackendPairFromOneProgramImage({
			fixture,
			name: "prepared-initializer-edges",
			outDir: directory,
		});
		for (const executable of [pair.compiled, pair.interpreted])
			expect(runToStdout(executable, { env: STRESS_ENV })).toBe(expected);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
}, 600_000);
