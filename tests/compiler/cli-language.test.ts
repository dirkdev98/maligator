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

function errorOutput(command: string, args: ReadonlyArray<string>): string {
	return spawnSync(command, args, { encoding: "utf8" }).stderr;
}

function buildMatchingNode(
	files: Record<string, string>,
	pack: string,
	inputs: ReadonlyArray<ReadonlyArray<string>> = INPUTS,
) {
	const space = workspace(files);
	const built = build(space, pack);
	expect(built.status, built.stderr).toBe(0);
	for (const args of inputs) {
		expect(run(space.output, args), args.join(" ")).toEqual(
			run(process.execPath, [space.entry, ...args]),
		);
	}
	return space;
}

const program = (text: string) => ({ "main.js": text });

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
		buildMatchingNode(PROGRAM, pack);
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

	test("object literals, property writes and compound updates print what Node prints", () => {
		buildMatchingNode(
			program(`const n = Number(process.argv[2])
const point = { x: n, y: n * 2, 1.5: 3 }
point.z = point.x + point.y
point.x += 4
point.y++
const before = point.z--
const key = n > 0 ? 1.5 : 0
point[key] = point[key] * 2
console.log(point.x, point.y, point.z, before, point.w, point[1.5], point[0], point[n], point)
`),
			pack,
		);
	});

	test("a computed assignment evaluates the right-hand side before converting its key", () => {
		buildMatchingNode(
			program(`const n = Number(process.argv[2])
const target = {}
const key = { toString() { console.log(1); return n } }
const value = () => { console.log(0); return 9 }
target[key] = value()
console.log(target[n])
`),
			pack,
		);
	});

	test("getters, setters and methods receive the object they were reached through", () => {
		buildMatchingNode(
			program(`const n = Number(process.argv[2])
const base = {
  get double() { return this.value * 2 },
  set double(v) { this.value = v / 2 },
  describe() { return this.value + this.double },
}
const item = { __proto__: base, value: n }
item.double = n + 10
console.log(item.value, item.double, item.describe(), base.double, base.value)
`),
			pack,
		);
	});

	test("builtin prototype members are reachable and call back into compiled functions", () => {
		buildMatchingNode(
			program(`const n = Number(process.argv[2])
const item = { value: n }
const values = [n, n + 1, n + 2]
console.log(item.constructor.keys(item), item.hasOwnProperty(n), values.indexOf(n), (n + 0.25).toFixed(1))
console.log(values.reduce((total, entry) => total + entry, 0), values.map((entry) => entry * 2))
`),
			pack,
		);
	});

	test("array elements, holes and length writes behave as in Node", () => {
		buildMatchingNode(
			program(`const n = Number(process.argv[2])
const values = [n, n + 1, n + 2, n + 3]
values[1] += 10
values[0]++
values.length = 3
values[5] = n
values.push(values.length)
console.log(values, values.length, values[-1], values[10], values[n])
`),
			pack,
		);
	});

	test("Math calls cross the runtime boundary with Node's results", () => {
		buildMatchingNode(
			program(`const n = Number(process.argv[2])
console.log(Math.max(), Math.min(n, 3), Math.floor(Math.sqrt(Math.abs(n) * 10)), Math.round(n * Math.PI), Math.sign(-n))
`),
			pack,
		);
	});

	test("a getter that throws stops the program with a TypeError after the output before it", () => {
		const space = buildMatchingNode(
			program(`const n = Number(process.argv[2])
const guarded = { get value() { return this.missing.value } }
console.log(n)
console.log(guarded.value)
console.log(n + 1)
`),
			pack,
			[["7"]],
		);
		expect(errorOutput(space.output, ["7"])).toContain("TypeError");
	});

	test("assigning to a getter-only property throws a TypeError in module code", () => {
		const space = buildMatchingNode(
			program(`const n = Number(process.argv[2])
const fixed = { get value() { return n } }
console.log(fixed.value)
fixed.value = n + 1
console.log(fixed.value)
`),
			pack,
			[["7"]],
		);
		expect(errorOutput(space.output, ["7"])).toContain("TypeError");
	});

	test("property forms outside the subset fail the build with a diagnostic at each", () => {
		const space = workspace(
			program(`const n = Number(process.argv[2])
const spread = { ...n }
const computed = { [n]: 1 }
const indexed = { 0: n }
const optional = spread?.x
const accessor = { get __proto__() { return 1 } }
console.log(spread, computed, indexed, optional, accessor)
`),
		);
		const built = build(space, pack);
		expect(built.status).toBe(1);
		for (const diagnostic of [
			"main.js:2:18: unsupported SpreadElement in an object literal",
			"main.js:3:21: unsupported computed property name",
			"main.js:4:19: unsupported array-index key `0` in an object literal",
			"main.js:5:18: unsupported expression ChainExpression",
			"main.js:6:24: unsupported `__proto__` method or accessor",
		])
			expect(built.stderr).toContain(diagnostic);
		expect(existsSync(space.output)).toBe(false);
	});
});
