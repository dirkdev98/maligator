import {
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { RealPaths } from "../../src/driver/resolve.ts";

/**
 * A tree with every kind of link a resolution meets: relative and absolute, to files
 * and directories, chained, climbing out with `..`, dangling and cyclic.
 */
function linkTree(root: string): void {
	mkdirSync(path.join(root, "pkg/v1"), { recursive: true });
	mkdirSync(path.join(root, "outside"));
	writeFileSync(path.join(root, "pkg/v1/mod.js"), "");
	writeFileSync(path.join(root, "pkg/plain.js"), "");
	writeFileSync(path.join(root, "outside/far.js"), "");
	symlinkSync("v1", path.join(root, "pkg/current"));
	symlinkSync("current/mod.js", path.join(root, "pkg/chained.js"));
	symlinkSync("chained.js", path.join(root, "pkg/twice.js"));
	symlinkSync(path.join(root, "outside/far.js"), path.join(root, "pkg/absolute.js"));
	symlinkSync("../outside", path.join(root, "pkg/up"));
	symlinkSync("missing.js", path.join(root, "pkg/dangling.js"));
	symlinkSync("loop-b.js", path.join(root, "pkg/loop-a.js"));
	symlinkSync("loop-a.js", path.join(root, "pkg/loop-b.js"));
}

describe("real paths", () => {
	let root = "";
	beforeAll(() => {
		// Real, so the links recorded are the tree's own and not those of the temporary directory.
		root = realpathSync(mkdtempSync(path.join(tmpdir(), "mal-real-paths-")));
		linkTree(root);
	});
	afterAll(() => rmSync(root, { recursive: true, force: true }));

	test("every path resolves to what fs.realpathSync finds, or to nothing where it throws", () => {
		const paths = new RealPaths();
		for (const file of [
			"pkg/plain.js",
			"pkg/current/mod.js",
			"pkg/chained.js",
			"pkg/twice.js",
			"pkg/absolute.js",
			"pkg/up/far.js",
			"pkg/dangling.js",
			"pkg/loop-a.js",
			"pkg/missing/mod.js",
			"pkg/plain.js/mod.js",
		]) {
			const named = path.join(root, file);
			let expected: string | null;
			try {
				expected = realpathSync(named);
			} catch {
				expected = null;
			}
			expect(paths.resolve(named).real, file).toBe(expected);
		}
	});

	test("a resolution records each link it followed, in order, with the target it held", () => {
		const named = path.join(root, "pkg/twice.js");
		expect(new RealPaths().resolve(named).links).toEqual([
			{ path: named, target: "chained.js" },
			{ path: path.join(root, "pkg/chained.js"), target: "current/mod.js" },
			{ path: path.join(root, "pkg/current"), target: "v1" },
		]);
	});
});
