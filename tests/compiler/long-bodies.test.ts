import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { prepareRunner, runnerForImage } from "../../bench/poc/runner/prepare.ts";
import { buildsNative, preparedPack } from "../poc/support.ts";
import { repositoryRoot } from "./program.ts";

const cli = path.join(repositoryRoot, "src/driver/cli.ts");

/**
 * Every call in a protected or coroutine body ends a block, so these bodies are
 * chains of thousands of blocks. The compiler once resolved values along such a
 * chain by recursing per block and overflowed its own stack from about a thousand
 * statements on the coordinator thread, whose stack is the smallest.
 */
const STATEMENTS = 4096;
const logs = Array.from(
	{ length: STATEMENTS },
	(_, index) => `console.log(${index})`,
).join("\n");
// A value read after the chain resolves through one join per statement.
const branches = Array.from(
	{ length: STATEMENTS },
	(_, index) => `if (x > ${index % 13}) x = x - 1; else x = x + 2;`,
).join("\n");

const PROGRAMS = {
	"top-level await": `await Promise.resolve(0)\n${logs}\n`,
	"an async function awaiting inside try/finally": `async function main() {
  try {
    await Promise.resolve(0)
${logs}
  } finally {
    console.log("finally")
  }
}
await main()
`,
	"a loop whose body awaits": `async function main() {
  for (let i = 0; i < 2; i++) {
    await Promise.resolve(i)
${logs}
  }
}
main()
`,
	"a generator yielding inside try/finally": `function* steps() {
  try {
    yield 0
${logs}
  } finally {
    console.log("finally")
  }
}
for (const step of steps()) console.log("step", step)
`,
	"an async function reading values defined before a chain of joins": `async function main(n) {
  const base = n * 2
  let x = n
  try {
    await Promise.resolve(0)
${branches}
  } finally {
    console.log(base, x)
  }
  await null
  console.log(base + x)
}
main(Number(process.argv[2] ?? 5))
`,
};

const scratch: Array<string> = [];
afterAll(() => {
	for (const directory of scratch) rmSync(directory, { recursive: true, force: true });
});

function workspace(source: string) {
	const root = mkdtempSync(path.join(tmpdir(), "mal-long-bodies-"));
	scratch.push(root);
	const directory = path.join(root, "source");
	mkdirSync(directory);
	writeFileSync(path.join(directory, "package.json"), '{ "type": "module" }\n');
	const entry = path.join(directory, "main.js");
	writeFileSync(entry, source);
	return { root, entry };
}

/** Builds on the coordinator thread alone, as `--workers 0` does. */
function build(
	space: ReturnType<typeof workspace>,
	output: string,
	args: ReadonlyArray<string>,
) {
	return spawnSync(
		process.execPath,
		[
			cli,
			"build",
			space.entry,
			"-o",
			output,
			"--store",
			path.join(space.root, "store"),
			"--workers",
			"0",
			...args,
		],
		{ encoding: "utf8" },
	);
}

function run(command: string, args: ReadonlyArray<string>) {
	const result = spawnSync(command, args, { encoding: "utf8", timeout: 30_000 });
	return { stdout: result.stdout, status: result.status };
}

describe.skipIf(!buildsNative)("bodies of thousands of statements", () => {
	let pack = "";
	let runners: ReturnType<typeof prepareRunner>;
	beforeAll(() => {
		pack = preparedPack();
		runners = prepareRunner(pack);
	}, 30 * 60_000);

	test.each(Object.entries(PROGRAMS))(
		"%s builds and prints what Node prints, natively and as a portable image",
		(_, source) => {
			const space = workspace(source);
			const node = run(process.execPath, [space.entry]);
			expect(node.status).toBe(0);

			const executable = path.join(space.root, "app");
			const native = build(space, executable, ["--pack", pack]);
			expect(native.status, native.stderr).toBe(0);
			expect(run(executable, [])).toEqual(node);

			const image = path.join(space.root, "app.image");
			const portable = build(space, image, ["--product", "portable"]);
			expect(portable.status, portable.stderr).toBe(0);
			expect(run(runnerForImage(runners, readFileSync(image)), [image])).toEqual(node);
		},
		120_000,
	);
});
