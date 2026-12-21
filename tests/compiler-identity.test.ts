import { execFileSync } from "node:child_process";
import { appendFileSync, cpSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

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
		symlinkSync(
			path.join(repositoryRoot, "node_modules"),
			path.join(checkout, "node_modules"),
		);
	});
	afterAll(() => rmSync(checkout, { recursive: true, force: true }));

	it.each([
		["a module the compiler imports from outside its directories", "src/build-flags.ts"],
		["a module that only such a module imports", "contracts/platform/effects.ts"],
	])("changes when %s changes", (_module, file) => {
		const before = identity();
		appendFileSync(path.join(checkout, file), "\n// edited\n");
		expect(identity()).not.toBe(before);
	});

	it("stays the same when a source the compiler does not load changes", () => {
		const before = identity();
		appendFileSync(path.join(checkout, "src/test-harness.ts"), "\n// edited\n");
		expect(identity()).toBe(before);
	});
});
