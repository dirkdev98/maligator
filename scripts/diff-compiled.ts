/**
 * Differential correctness oracle for the compiler's native code.
 *
 * Builds a JS/TS fixture twice, as a native executable and as a portable image that the
 * runtime interprets, runs both and compares their stdout and exit code. Both share the
 * front end, so a difference points at native code generation or the interpreter. With
 * `--stress` both also collect at every safepoint, which surfaces a missed root.
 *
 * Usage: node scripts/diff-compiled.ts <fixture.js> [--stress]
 * Exit 0 iff the native and interpreted outputs match.
 */
import { execFileSync } from "node:child_process";
import * as path from "node:path";
import { resolveBuildConfig } from "../src/build-config.ts";
import { buildBackendPairFromOneProgramImage } from "../src/test-harness.ts";

const fixture = process.argv[2];
if (fixture === undefined) {
	console.error("usage: node scripts/diff-compiled.ts <fixture.js> [--stress]");
	process.exit(2);
}
const stress = process.argv.includes("--stress");
const repoRoot = path.resolve(import.meta.dirname, "..");

function run(binary: string): { out: string; code: number } {
	try {
		const out = execFileSync(binary, {
			encoding: "utf-8",
			env: stress
				? { ...process.env, MAL_GC_STRESS: "1", MAL_GC_VERIFY: "1" }
				: process.env,
			timeout: 30000,
		});
		return { out, code: 0 };
	} catch (error) {
		const e = error as { stdout?: string; status?: number };
		return { out: e.stdout ?? "", code: e.status ?? -1 };
	}
}

const binaries = buildBackendPairFromOneProgramImage({
	fixture: path.resolve(fixture),
	name: "diff-compiled",
	config: resolveBuildConfig({}),
	outDir: path.join(repoRoot, ".cache/diff-compiled"),
});
const compiled = run(binaries.compiled);
const interp = run(binaries.interpreted);

if (compiled.out === interp.out && compiled.code === interp.code) {
	console.log(
		`MATCH (${compiled.out.split("\n").length - 1} lines, exit ${compiled.code})`,
	);
	process.exit(0);
}

console.log("DIVERGENCE");
console.log(`  compiled exit=${compiled.code}, interpreter exit=${interp.code}`);
const cl = compiled.out.split("\n");
const il = interp.out.split("\n");
const max = Math.max(cl.length, il.length);
for (let i = 0; i < max; i++) {
	if (cl[i] !== il[i]) {
		console.log(`  line ${i + 1}:`);
		console.log(`    compiled:    ${JSON.stringify(cl[i])}`);
		console.log(`    interpreter: ${JSON.stringify(il[i])}`);
	}
}
process.exit(1);
