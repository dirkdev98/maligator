import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { expect, it } from "vitest";

const repositoryRoot = path.resolve(import.meta.dirname, "../..");

it("links and runs a closed production program that only hashes", () => {
	const cwd = mkdtempSync(path.join(tmpdir(), "mal-production-digests-"));
	const entry = path.join(cwd, "digest.mjs");
	const options = { cwd, encoding: "utf8" as const, timeout: 300_000 };
	try {
		writeFileSync(
			entry,
			`import { createHash } from "node:crypto";
console.log(createHash("md5").update("a").digest("hex"));
console.log(createHash("sha256").update("maligator").digest("base64"));
`,
		);
		const built = spawnSync(
			process.execPath,
			[path.join(repositoryRoot, "src/index.ts"), "build", entry, "--production"],
			options,
		);
		expect(built.status, built.stderr || built.error?.message).toBe(0);
		const native = spawnSync(built.stdout.trim().split("\n").at(-1)!, [], options);
		expect(native.status, native.stderr || native.error?.message).toBe(0);
		expect(native.stdout).toBe(execFileSync(process.execPath, [entry], options));
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
}, 300_000);
