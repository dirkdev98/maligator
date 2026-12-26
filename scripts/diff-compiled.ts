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
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { resolveBuildConfig } from "../src/build-config.ts";
import { buildBackendPairFromOneProgramImage } from "../src/test-harness.ts";

const fixture = process.argv[2];
if (fixture === undefined) {
	console.error("usage: node scripts/diff-compiled.ts <fixture.js> [--stress]");
	process.exit(2);
}
const stress = process.argv.includes("--stress");

function run(binary: string) {
	const result = spawnSync(binary, {
		encoding: "utf-8",
		env: stress
			? { ...process.env, MAL_GC_STRESS: "1", MAL_GC_VERIFY: "1" }
			: process.env,
		timeout: 30_000,
		killSignal: "SIGKILL",
	});
	if (result.stderr) process.stderr.write(result.stderr);
	return result;
}

function completion(result: ReturnType<typeof run>): string {
	return result.error?.message ?? result.signal ?? `exit ${result.status}`;
}

const outDir = mkdtempSync(path.join(tmpdir(), "mal-diff-compiled-"));
try {
	const binaries = buildBackendPairFromOneProgramImage({
		fixture: path.resolve(fixture),
		name: "diff-compiled",
		config: resolveBuildConfig({}),
		outDir,
	});
	const compiled = run(binaries.compiled);
	const interp = run(binaries.interpreted);

	if (
		compiled.error === undefined &&
		interp.error === undefined &&
		compiled.status !== null &&
		compiled.status === interp.status &&
		compiled.stdout === interp.stdout
	) {
		console.log(
			`MATCH (${compiled.stdout.split("\n").length - 1} lines, exit ${compiled.status})`,
		);
	} else {
		console.log("DIVERGENCE");
		console.log(
			`  compiled: ${completion(compiled)}, interpreter: ${completion(interp)}`,
		);
		const cl = (compiled.stdout ?? "").split("\n");
		const il = (interp.stdout ?? "").split("\n");
		const max = Math.max(cl.length, il.length);
		for (let i = 0; i < max; i++) {
			if (cl[i] !== il[i]) {
				console.log(`  line ${i + 1}:`);
				console.log(`    compiled:    ${JSON.stringify(cl[i])}`);
				console.log(`    interpreter: ${JSON.stringify(il[i])}`);
			}
		}
		process.exitCode = 1;
	}
} finally {
	rmSync(outDir, { recursive: true, force: true });
}
