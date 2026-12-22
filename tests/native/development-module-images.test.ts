import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const repositoryRoot = path.resolve(import.meta.dirname, "../..");
const directory = realpathSync(mkdtempSync(path.join(tmpdir(), "mal-module-images-")));

afterAll(() => {
	rmSync(directory, { recursive: true, force: true });
});

function write(name: string, source: string): void {
	const file = path.join(directory, name);
	mkdirSync(path.dirname(file), { recursive: true });
	writeFileSync(file, source);
}

function node(): string {
	return nodeReferenceOutput(["entry.mjs"], { cwd: directory });
}

function run(command: "run" | "build"): string {
	const result = spawnSync(
		process.execPath,
		[path.join(repositoryRoot, "src/index.ts"), command, "entry.mjs", "--persist"],
		{ cwd: directory, encoding: "utf-8", timeout: 300_000 },
	);
	expect(result.error, result.stderr).toBeUndefined();
	expect(result.status, `${result.signal ?? ""}\n${result.stderr}`.trim()).toBe(0);
	if (command === "run") return result.stdout;
	const binary = spawnSync(result.stdout.trim(), {
		cwd: directory,
		encoding: "utf-8",
		timeout: 60_000,
	});
	expect(binary.error, binary.stderr).toBeUndefined();
	expect(binary.status, binary.stderr).toBe(0);
	return binary.stdout;
}

/**
 * `cycle-a` and `cycle-b` import each other and only they reach `between`, which
 * evaluates between them; `suspends` awaits at top level, so `after` must start before
 * it resumes.
 */
const files = {
	"package.json": `{"type":"module"}\n`,
	"node_modules/counter/package.json": `{"type":"module","exports":"./index.js"}\n`,
	"node_modules/counter/index.js":
		"export let count = 0;\nexport function increment() { return ++count; }\n",
	"leaf.mjs": `import { increment } from "counter";\nconsole.log("leaf", increment());\nexport const leaf = "leaf revision 0";\n`,
	"cycle-a.mjs": `import { b } from "./cycle-b.mjs";\nimport "./between.mjs";\nconsole.log("cycle-a", typeof b);\nexport const a = () => "a";\n`,
	"cycle-b.mjs": `import { a } from "./cycle-a.mjs";\nconsole.log("cycle-b");\nexport const b = () => a();\n`,
	"between.mjs": `console.log("between");\n`,
	"suspends.mjs": `import { leaf } from "./leaf.mjs";\nawait new Promise((resolve) => setTimeout(resolve, 5));\nconsole.log("suspends", leaf);\n`,
	"after.mjs": `import { count, increment } from "counter";\nconsole.log("after", count, increment());\n`,
	"entry.mjs": `import { leaf } from "./leaf.mjs";\nimport { a } from "./cycle-a.mjs";\nimport "./suspends.mjs";\nimport "./after.mjs";\nconsole.log("entry", leaf, a());\n`,
};

function writeProject(): void {
	for (const [name, source] of Object.entries(files)) write(name, source);
}

describe.each(["run", "build"] as const)(
	"a module graph with maligator %s",
	(command) => {
		it("evaluates a cycle and its top-level-await siblings in Node's order", () => {
			writeProject();

			expect(run(command)).toBe(node());
		}, 300_000);

		it("keeps Node's order when an edited leaf joins the records of the other modules", () => {
			writeProject();
			run(command);
			write("leaf.mjs", files["leaf.mjs"].replace("leaf revision 0", "leaf revision 1"));

			const output = run(command);

			expect(output).toContain("leaf revision 1");
			expect(output).toBe(node());
		}, 300_000);
	},
);
