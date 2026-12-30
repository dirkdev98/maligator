import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { expect, test, vi } from "vitest";
import { prepareHttpBinaries } from "../scripts/bench-http-ordinary.ts";
import { writeExecutableFixture } from "./helpers/executable-fixture.ts";

test("HTTP preparation uses the requested native cache for both revisions", async () => {
	const directory = mkdtempSync(path.join(tmpdir(), "mal-http-build-cache-"));
	try {
		const bin = path.join(directory, "bin");
		mkdirSync(bin);
		for (const tool of ["oha", "cc"]) {
			writeExecutableFixture(path.join(bin, tool), "#!/bin/sh\necho fixture\n");
		}
		vi.stubEnv("PATH", `${bin}${path.delimiter}${process.env.PATH ?? ""}`);
		vi.stubEnv("CC", path.join(bin, "cc"));
		const base = path.join(directory, "base");
		const head = path.join(directory, "head");
		for (const root of [base, head]) {
			for (const subdir of ["src", "bench/http", "tests/fixtures/express-5"]) {
				mkdirSync(path.join(root, subdir), { recursive: true });
			}
			for (const fixture of ["server_mal.js", "express-server.cjs"]) {
				writeFileSync(path.join(root, "bench/http", fixture), "");
			}
			writeFileSync(
				path.join(root, "src/index.ts"),
				`
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
const args = process.argv;
const nameIndex = args.indexOf("--name");
if (nameIndex < 0 || !args[nameIndex + 1]) throw new Error("Missing build name");
const binary = join(".cache", "mal-build", "production", args[nameIndex + 1]);
mkdirSync(dirname(binary), { recursive: true });
writeFileSync(binary, process.env.MALIGATOR_CACHE_DIR ?? "missing");
`,
			);
		}
		const cache = path.join(directory, "native-cache");
		const built = await prepareHttpBinaries(base, head, directory, Infinity, cache);
		for (const { bare, express } of [built.binaries.base, built.binaries.head]) {
			expect(readFileSync(bare, "utf8")).toBe(cache);
			expect(readFileSync(express, "utf8")).toBe(cache);
		}
	} finally {
		vi.unstubAllEnvs();
		rmSync(directory, { recursive: true, force: true });
	}
});
