import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { expect, test } from "vitest";
import { ensureLegacyTree } from "../bench/poc/controls/legacy-tree.ts";

test("legacy exports reject changed compiler source on reuse", () => {
	const directory = mkdtempSync(path.join(tmpdir(), "mal-legacy-export-"));
	try {
		const repository = path.join(directory, "repository");
		const tree = path.join(directory, "export");
		const dependencies = path.join(repository, "node_modules");
		mkdirSync(repository);
		mkdirSync(dependencies);
		const git = (args: Array<string>) => execFileSync("git", args, { cwd: repository });
		git(["init", "-q"]);
		mkdirSync(path.join(repository, "src", "compiler"), { recursive: true });
		writeFileSync(
			path.join(repository, "src", "compiler", "index.ts"),
			"export const version = 1;\n",
		);
		symlinkSync("index.ts", path.join(repository, "src", "compiler", "link.ts"));
		git(["add", "src"]);
		const revision = git(["write-tree"]).toString().trim();
		expect(ensureLegacyTree(tree, revision, repository)).toBe(tree);
		expect(ensureLegacyTree(tree, revision, repository)).toBe(tree);
		writeFileSync(
			path.join(tree, "src", "compiler", "index.ts"),
			"export const version = 2;\n",
		);
		expect(() => ensureLegacyTree(tree, revision, repository)).toThrow(
			/differing.*src\/compiler\/index.ts/,
		);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

test("legacy exports reject a substituted dependency root on reuse", () => {
	const directory = mkdtempSync(path.join(tmpdir(), "mal-legacy-dependencies-"));
	try {
		const tree = path.join(directory, "export");
		const git = (args: Array<string>) => execFileSync("git", args, { cwd: directory });
		git(["init", "-q"]);
		mkdirSync(path.join(directory, "node_modules"));
		mkdirSync(path.join(directory, "src", "compiler"), { recursive: true });
		writeFileSync(
			path.join(directory, "src", "compiler", "parser.ts"),
			'import "meriyah";',
		);
		git(["add", "src"]);
		const revision = git(["write-tree"]).toString().trim();
		ensureLegacyTree(tree, revision, directory);

		const link = path.join(tree, "node_modules");
		rmSync(link);
		const other = path.join(directory, "other-dependencies");
		mkdirSync(other);
		symlinkSync(other, link, "dir");
		expect(() => ensureLegacyTree(tree, revision, directory)).toThrow(
			/checkout dependency root/,
		);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});
