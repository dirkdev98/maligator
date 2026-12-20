import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, expect, test } from "vitest";
import { discoverTestFiles } from "../src/testing/discovery.ts";

const temporaryDirectories: Array<string> = [];

function temporaryDirectory(): string {
	const directory = mkdtempSync(path.join(os.tmpdir(), "maligator-testing-"));
	temporaryDirectories.push(directory);
	return directory;
}

function write(file: string, contents: string): void {
	mkdirSync(path.dirname(file), { recursive: true });
	writeFileSync(file, contents);
}

afterEach(() => {
	for (const directory of temporaryDirectories.splice(0)) {
		rmSync(directory, { recursive: true, force: true });
	}
});

test("discovers conventions stably and accepts explicit nonconventional files", () => {
	const root = temporaryDirectory();
	write(path.join(root, "z.spec.mts"), "");
	write(path.join(root, "src/a.test.ts"), "");
	write(path.join(root, "src/helper.ts"), "");
	write(path.join(root, "node_modules/ignored.test.js"), "");
	write(path.join(root, ".cache/ignored.test.js"), "");
	const realRoot = realpathSync(root);

	expect(discoverTestFiles([root])).toEqual([
		path.join(realRoot, "src/a.test.ts"),
		path.join(realRoot, "z.spec.mts"),
	]);
	expect(discoverTestFiles([path.join(root, "src/helper.ts")])).toEqual([
		path.join(realRoot, "src/helper.ts"),
	]);
});
