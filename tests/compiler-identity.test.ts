import { execFileSync } from "node:child_process";
import {
	appendFileSync,
	cpSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	rmSync,
	symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { hashCompilerSources } from "../src/driver/identity.ts";

const repositoryRoot = path.resolve(import.meta.dirname, "..");

describe("compiler identity", () => {
	let checkout: string;

	/** A fresh process, since the identity is computed once per process. */
	const identity = () =>
		execFileSync(
			process.execPath,
			[
				"--input-type=module",
				"-e",
				`const { compilerIdentity } = await import(${JSON.stringify(
					pathToFileURL(path.join(checkout, "src/driver/identity.ts")).href,
				)}); console.log(compilerIdentity());`,
			],
			{ encoding: "utf8" },
		).trim();

	beforeAll(() => {
		checkout = mkdtempSync(path.join(tmpdir(), "mal-compiler-identity-"));
		for (const directory of ["src", "contracts"])
			cpSync(path.join(repositoryRoot, directory), path.join(checkout, directory), {
				recursive: true,
			});
		cpSync(
			path.join(repositoryRoot, "package.json"),
			path.join(checkout, "package.json"),
		);
		mkdirSync(path.join(checkout, "node_modules"));
		for (const entry of readdirSync(path.join(repositoryRoot, "node_modules"))) {
			const from = path.join(repositoryRoot, "node_modules", entry);
			const to = path.join(checkout, "node_modules", entry);
			symlinkSync(from, to);
		}
	});
	afterAll(() => rmSync(checkout, { recursive: true, force: true }));

	it.each([
		["a module the compiler imports from outside its directories", "src/build-flags.ts"],
		["a module the compiler imports only transitively", "src/atomic-file.ts"],
	])("changes when %s changes", (_module, file) => {
		const before = identity();
		appendFileSync(path.join(checkout, file), "\n// edited\n");
		expect(identity()).not.toBe(before);
	});

	it("hashes another checkout's parser sources the same way as that checkout", () => {
		const before = identity();
		appendFileSync(
			path.join(checkout, "src/compiler/frontend/scanner.ts"),
			"\n// edited\n",
		);
		const hashed = hashCompilerSources(checkout);
		expect(hashed).not.toBe(before);
		expect(hashed).toBe(identity());
	});

	it.each([
		["a source the compiler does not load", "src/test-harness.ts"],
		["the pinned linker, which only a link depends on,", "src/linker-release.ts"],
	])("stays the same when %s changes", (_module, file) => {
		const before = identity();
		appendFileSync(path.join(checkout, file), "\n// edited\n");
		expect(identity()).toBe(before);
	});
});
