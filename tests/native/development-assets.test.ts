import { spawnSync } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	renameSync,
	rmSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { assetPatternCases } from "../fixtures/asset-pattern-cases.ts";
import type { AssetPatternCase } from "../fixtures/asset-pattern-cases.ts";

const root = mkdtempSync(path.join(os.tmpdir(), "mal-development-assets-"));
const rawPatternPaths: Array<Buffer> = [];
afterAll(() => {
	for (const file of rawPatternPaths) unlinkSync(file);
	rmSync(root, { recursive: true, force: true });
});
const repositoryRoot = path.resolve(import.meta.dirname, "../..");
const tree = path.join(root, "tree");
const entry = path.join(root, "entry.mjs");

describe("maligator:assets outside a build", () => {
	let initial: Array<string>;
	const patternCases: Array<AssetPatternCase> = [];

	function patternListings(): string {
		const listings: Array<string> = [];
		for (const [index, testCase] of assetPatternCases.entries()) {
			const { pattern, name } = testCase;
			const relative = `patterns/${index}`;
			const directory = path.join(root, relative);
			mkdirSync(directory, { recursive: true });
			if (typeof name === "string") {
				writeFileSync(path.join(directory, name), "");
			} else {
				const file = Buffer.concat([Buffer.from(`${directory}/`), Buffer.from(name)]);
				try {
					writeFileSync(file, "");
				} catch (error) {
					if ((error as NodeJS.ErrnoException).code === "EILSEQ") continue;
					throw error;
				}
				rawPatternPaths.push(file);
			}
			patternCases.push(testCase);
			listings.push(
				`embedDirectory("./${relative}", { include: [${JSON.stringify(pattern)}] }).files().length === 1`,
			);
		}
		return listings.join(",\n");
	}

	beforeAll(() => {
		mkdirSync(path.join(tree, "empty"), { recursive: true });
		writeFileSync(path.join(tree, "keep.txt"), "keep");
		writeFileSync(path.join(tree, "empty/ignored.bin"), "renamed");
		writeFileSync(
			entry,
			`import { embedDirectory, embedFile } from "maligator:assets";
const content = embedDirectory("./tree", { include: ["**/*.txt"] });
const keep = embedFile("./tree/keep.txt");
const listing = content.files().map((file) => file.path + ":" + file.text()).join("|");
let missing = "present";
try { embedFile("./tree/missing.txt").text(); } catch (error) { missing = error.message; }
console.log([listing, keep.size, keep.materialize(), content.materialize(), missing].join("\\n"));
console.log(JSON.stringify([${patternListings()}]));
`,
		);
		writeFileSync(
			path.join(root, "maligator.build.ts"),
			"export default { engine: { realms: false, intl: { enabled: false } } };\n",
		);
		initial = observe();
	});

	function observe(): Array<string> {
		const result = spawnSync(
			process.execPath,
			[path.join(repositoryRoot, "src/index.ts"), "run", "entry.mjs"],
			{ cwd: root, encoding: "utf8" },
		);
		expect(result.status, result.stderr).toBe(0);
		return result.stdout.trim().split("\n");
	}

	it("reads the declared files in place, with no snapshot", () => {
		const [listing, size, file, directory, missing] = initial;
		expect(listing).toBe("keep.txt:keep");
		expect(size).toBe("4");
		expect(file).toBe(path.join(tree, "keep.txt"));
		expect(directory).toBe(tree);
		expect(missing).toMatch(/cannot read '.*missing\.txt'/);
	});

	it("sees edits and membership changes on the next run", () => {
		writeFileSync(path.join(tree, "keep.txt"), "edited");
		writeFileSync(path.join(tree, "empty/added.txt"), "added");
		expect(observe().slice(0, 2)).toEqual(["empty/added.txt:added|keep.txt:edited", "6"]);
		renameSync(
			path.join(tree, "empty/ignored.bin"),
			path.join(tree, "empty/renamed.txt"),
		);
		rmSync(path.join(tree, "empty/added.txt"));
		mkdirSync(path.join(tree, "new"));
		writeFileSync(path.join(tree, "new/child.txt"), "child");
		expect(observe()[0]).toBe(
			"empty/renamed.txt:renamed|keep.txt:edited|new/child.txt:child",
		);
	});

	it("matches Unicode code points within a live directory member name", () => {
		const matches = JSON.parse(initial[5]!) as Array<boolean>;
		for (const [index, { pattern, name, matches: expected }] of patternCases.entries()) {
			expect(matches[index], `${pattern} against ${JSON.stringify(name)}`).toBe(expected);
		}
	});
});
