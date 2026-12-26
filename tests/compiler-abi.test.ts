import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";
import { compilerAbiAssertions } from "../src/runtime-pack/compiler-abi.ts";
import { sha256 } from "../src/store/store.ts";

const root = new URL("../", import.meta.url);

test("generates the same compiler ABI header in Node and in a Vitest worker", () => {
	const nodeDigest = execFileSync(
		process.execPath,
		[
			"--input-type=module",
			"-e",
			`import { readFileSync } from "node:fs";
import { compilerAbiAssertions } from "./src/runtime-pack/compiler-abi.ts";
import { sha256 } from "./src/store/store.ts";
process.stdout.write(sha256(compilerAbiAssertions(readFileSync("runtime/pack/mal_poc.h", "utf8"))));`,
		],
		{ cwd: fileURLToPath(root), encoding: "utf8" },
	);
	const header = readFileSync(new URL("runtime/pack/mal_poc.h", root), "utf8");
	expect(sha256(compilerAbiAssertions(header))).toBe(nodeDigest);
});
