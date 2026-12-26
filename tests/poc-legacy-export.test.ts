import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { expect, test } from "vitest";
import { compareLegacyExport } from "../bench/poc/controls/legacy-tree.ts";

test("legacy exports accept a dependency link and reject changed compiler source", () => {
	const directory = mkdtempSync(path.join(tmpdir(), "mal-legacy-export-"));
	try {
		const repository = path.join(directory, "repository");
		const tree = path.join(directory, "export");
		const dependencies = path.join(directory, "dependencies");
		mkdirSync(repository);
		mkdirSync(tree);
		mkdirSync(dependencies);
		const git = (args: Array<string>) => execFileSync("git", args, { cwd: repository });
		git(["init", "-q"]);
		mkdirSync(path.join(repository, "src"));
		writeFileSync(
			path.join(repository, "src", "index.ts"),
			"export const version = 1;\n",
		);
		symlinkSync("index.ts", path.join(repository, "src", "link.ts"));
		git(["add", "src"]);
		const revision = git(["write-tree"]).toString().trim();
		execFileSync("tar", ["-xf", "-", "-C", tree], {
			input: git(["archive", revision]),
		});
		symlinkSync(dependencies, path.join(tree, "node_modules"), "dir");
		expect(compareLegacyExport(tree, revision, repository).matches).toBe(true);

		writeFileSync(path.join(tree, "src", "index.ts"), "export const version = 2;\n");
		expect(compareLegacyExport(tree, revision, repository)).toMatchObject({
			matches: false,
			differing: ["src/index.ts"],
		});
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});
