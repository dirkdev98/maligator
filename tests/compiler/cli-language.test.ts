import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { canLink, repositoryRoot } from "./program.ts";

const cli = path.join(repositoryRoot, "src/driver/cli.ts");
const INPUTS = [["7"], ["0"], ["-4"], ["12"], ["1.5"], ["abc"], []];

const PROGRAM = {
	"main.js": `import { LIMIT, scale } from "./config.js"
import { classify, collatz } from "./math.js"
const n = Number(process.argv[2])
let total = 0
for (let i = 0; i < LIMIT; i = i + 1) {
  if (i % 4 === 3) continue
  if (i > n) break
  total = total + i * scale
}
let k = n
do { k = k - 3 } while (k > 0)
console.log(total, k, -n, n % 5, -n % 5, classify(n), collatz(n))
`,
	"config.js": `const BASE = 2
export const scale = BASE * 3 - 1
export const LIMIT = scale > 4 ? 20 : 10
`,
	"math.js": `export function classify(x) {
  if (x < 0) return -1
  else if (x === 0) return 0
  return x >= 10 ? 2 : 1
}
export function collatz(x) {
  let steps = 0
  let v = x
  while (v > 1 && steps < 100) {
    if (v % 2 === 0) v = v / 2
    else v = 3 * v + 1
    steps = steps + 1
  }
  return steps
}
`,
};

const scratch: Array<string> = [];
afterAll(() => {
	for (const directory of scratch) rmSync(directory, { recursive: true, force: true });
});

function workspace(files: Record<string, string>) {
	const root = mkdtempSync(path.join(tmpdir(), "mal-compiler-cli-"));
	scratch.push(root);
	const source = path.join(root, "source");
	mkdirSync(source);
	writeFileSync(path.join(source, "package.json"), '{ "type": "module" }\n');
	for (const [name, text] of Object.entries(files))
		writeFileSync(path.join(source, name), text);
	return { root, entry: path.join(source, "main.js"), output: path.join(root, "app") };
}

function build(space: ReturnType<typeof workspace>, pack: string) {
	return spawnSync(
		process.execPath,
		[
			cli,
			"build",
			space.entry,
			"-o",
			space.output,
			"--pack",
			pack,
			"--store",
			path.join(space.root, "store"),
		],
		{ encoding: "utf8" },
	);
}

function run(command: string, args: ReadonlyArray<string>) {
	const result = spawnSync(command, args, { encoding: "utf8" });
	return { stdout: result.stdout, status: result.status };
}

describe.skipIf(!canLink)("compiled language through the CLI", () => {
	let pack = "";
	beforeAll(() => {
		pack =
			process.env.MALIGATOR_POC_PACK ??
			spawnSync(
				process.execPath,
				[path.join(repositoryRoot, "bench/poc/pack/prepare.ts")],
				{
					encoding: "utf8",
				},
			)
				.stdout.trim()
				.split("\n")
				.at(-1) ??
			"";
		if (!pack) throw new Error("runtime pack preparation printed no pack.json");
	}, 30 * 60_000);

	test("loops, conditionals, number operators and imported constants print what Node prints", () => {
		const space = workspace(PROGRAM);
		const built = build(space, pack);
		expect(built.status, built.stderr).toBe(0);
		for (const args of INPUTS) {
			expect(run(space.output, args), args.join(" ")).toEqual(
				run(process.execPath, [space.entry, ...args]),
			);
		}
	});

	test("calling an imported constant fails the build at the import and publishes nothing", () => {
		const space = workspace({
			"main.js": `import { LIMIT } from "./config.js"\nconsole.log(LIMIT())\n`,
			"config.js": "export const LIMIT = 3\n",
		});
		const built = build(space, pack);
		expect(built.status).toBe(1);
		expect(built.stderr).toContain(
			'main.js:1:1: unsupported call of constant `LIMIT` from "./config.js"',
		);
		expect(existsSync(space.output)).toBe(false);
	});
});
