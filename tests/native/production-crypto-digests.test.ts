import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { expect, it } from "vitest";

const repositoryRoot = path.resolve(import.meta.dirname, "../..");

it.each([
	[
		"MD5 and SHA-2",
		`console.log(createHash("md5").update("a").digest("hex"));
console.log(hash("sha256", "maligator"));
console.log(createHmac("SHA256", "key").update("maligator").digest("base64"));`,
	],
	[
		"SHA-3 and BLAKE2",
		`console.log(createHash("sha3-256").update("a").digest("hex"));
console.log(createHmac("blake2b512", "key").update("maligator").digest("base64"));`,
	],
])(
	"links and runs a closed production program that only hashes with %s",
	(_name, body) => {
		const cwd = mkdtempSync(path.join(tmpdir(), "mal-production-digests-"));
		const entry = path.join(cwd, "digest.mjs");
		const options = { cwd, encoding: "utf8" as const, timeout: 300_000 };
		try {
			writeFileSync(
				entry,
				`import { createHash, createHmac, hash } from "node:crypto";\n${body}\n`,
			);
			const built = spawnSync(
				process.execPath,
				[path.join(repositoryRoot, "src/index.ts"), "build", entry, "--production"],
				options,
			);
			expect(built.status, built.stderr || built.error?.message).toBe(0);
			const executable = built.stdout.trim().split("\n").at(-1)!;
			if (process.platform === "darwin")
				expect(execFileSync("/usr/bin/otool", ["-L", executable], options)).not.toContain(
					"libc++",
				);
			const native = spawnSync(executable, [], options);
			expect(native.status, native.stderr || native.error?.message).toBe(0);
			expect(native.stdout).toBe(execFileSync(process.execPath, [entry], options));
		} finally {
			rmSync(cwd, { recursive: true, force: true });
		}
	},
	300_000,
);
