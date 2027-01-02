import { spawnSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import type { AllocationMode } from "../../src/compiler/regalloc.ts";
import type { MaligatorBuildConfig } from "../../src/public-api.d.ts";
import { buildsNarrow, buildsNative, preparedPack } from "../poc/support.ts";
import { repositoryRoot } from "./program.ts";

const cli = path.join(repositoryRoot, "src/driver/cli.ts");
/**
 * The allocations each program is built with. A second build takes time, so a host whose
 * allocation differential has the narrow modes as well does without.
 */
const ALLOCATIONS: ReadonlyArray<AllocationMode> = buildsNarrow
	? ["linear-scan"]
	: ["linear-scan", "spill-only"];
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

function workspace(files: Record<string, string>, entry = "main.js") {
	const root = mkdtempSync(path.join(tmpdir(), "mal-compiler-cli-"));
	scratch.push(root);
	const source = path.join(root, "source");
	mkdirSync(source);
	writeFileSync(path.join(source, "package.json"), '{ "type": "module" }\n');
	for (const [name, text] of Object.entries(files))
		writeFileSync(path.join(source, name), text);
	return { root, entry: path.join(source, entry), output: path.join(root, "app") };
}

function build(
	space: ReturnType<typeof workspace>,
	pack: string,
	allocation: AllocationMode = "linear-scan",
) {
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
			"--allocation",
			allocation,
		],
		{ encoding: "utf8" },
	);
}

// The programs finish in milliseconds; a miscompiled loop fails instead of hanging.
const RUN_TIMEOUT_MS = 10_000;

function capture(command: string, args: ReadonlyArray<string>) {
	return spawnSync(command, args, { encoding: "utf8", timeout: RUN_TIMEOUT_MS });
}

function run(command: string, args: ReadonlyArray<string>) {
	const { stdout, status, signal } = capture(command, args);
	return { stdout, status, signal };
}

function buildMatchingNode(
	files: Record<string, string>,
	pack: string,
	inputs: ReadonlyArray<ReadonlyArray<string>> = INPUTS,
	entry?: string,
	stderrContains?: string,
) {
	const space = workspace(files, entry);
	const expected = inputs.map((args) => run(process.execPath, [space.entry, ...args]));
	for (const allocation of ALLOCATIONS) {
		const built = build(space, pack, allocation);
		expect(built.status, built.stderr).toBe(0);
		for (const [index, args] of inputs.entries()) {
			const { stdout, status, signal, stderr } = capture(space.output, args);
			const label = `${allocation} ${args.join(" ")}`;
			expect({ stdout, status, signal }, label).toEqual(expected[index]);
			if (stderrContains !== undefined) expect(stderr, label).toContain(stderrContains);
		}
	}
}

const program = (text: string) => ({ "main.js": text });

const TYPESCRIPT_PROGRAM = {
	"main.ts": `import { scale, type Shape } from "./shapes.ts"
import type { Point } from "./shapes.ts"
import { half } from "./util.mts"
interface Labeled { label: number }
type Pair<T> = [T, T]
declare const ambient: number
const n: number = Number(process.argv[2])
function area<T extends Shape>(shape: T, factor: number = 1): number {
  return shape.width * shape.height * factor
}
const box = { width: n, height: 3 } satisfies Shape
const point = { x: n as number, y: 2 } as Point
const pair: Pair<number> = [n, n + 1]
const maybe: number | undefined = pair[0]
const labeled: Labeled = { label: n }
console.log(area(box, scale), point.x + point.y, pair[1], maybe! * 2, labeled.label, half(n))
`,
	"shapes.ts": `export interface Shape { width: number; height: number }
export type Point = { x: number; y: number }
export const scale: number = 2
`,
	"util.mts": "export function half(value: number): number { return value / 2 }\n",
};

/** A throw two calls below a getter that a closure reads. */
const THROWING_LIB = `function inner(x) {
	const missing = x > 1 ? undefined : { v: x };
	return missing.v;
}

export function outer(x) {
	return inner(x + 1) * 2;
}
`;

function throwingProgram(read: string) {
	return {
		"lib.js": THROWING_LIB,
		"main.js": `import { outer } from "./lib.js";
const holder = {
	get value() {
		return outer(Number(process.argv[2]));
	},
};
function makeReader(target) {
	return () => target.value;
}
const read = makeReader(holder);
${read}
`,
	};
}

/**
 * The frames of a stack trace that lie in the program's modules, as the function name
 * and the location from the program's directory.
 */
function programFrames(
	trace: string,
	space: ReturnType<typeof workspace>,
): Array<string> {
	const root = `${pathToFileURL(realpathSync(path.dirname(space.entry))).href}/`;
	const frames: Array<string> = [];
	for (const line of trace.split("\n")) {
		const match = /^\s+at (?:(.+) \()?(file:\/\/[^)]+)\)?$/.exec(line);
		if (!match?.[2]?.startsWith(root)) continue;
		// The runtime names an anonymous function `<anonymous>` where Node prints no name.
		const name = match[1] === "<anonymous>" ? undefined : match[1];
		frames.push(`${name ?? ""} ${match[2].slice(root.length)}`.trim());
	}
	return frames;
}

describe.skipIf(!buildsNative)("compiled language through the CLI", () => {
	let pack = "";
	beforeAll(() => {
		pack = preparedPack();
	}, 30 * 60_000);

	test("loops, conditionals, number operators and imported constants print what Node prints", () => {
		buildMatchingNode(PROGRAM, pack);
	});

	test("an imported noncallable constant throws only when called", () => {
		buildMatchingNode(
			{
				"main.js": `import { LIMIT } from "./config.js"
try {
  if (process.argv[2] === "7") LIMIT(console.log("argument"));
} catch (error) {
  console.log(error.name);
}
console.log("done");
`,
				"config.js": "export const LIMIT = 3",
			},
			pack,
			[["7"], ["0"]],
		);
	});

	function runWithEngine(
		space: ReturnType<typeof workspace>,
		engine: NonNullable<MaligatorBuildConfig["engine"]>,
	) {
		const config = path.join(space.root, "maligator.build.ts");
		writeFileSync(config, `export default ${JSON.stringify({ engine })};`);
		const built = spawnSync(
			process.execPath,
			[path.join(repositoryRoot, "src/index.ts"), "build", space.entry, "--verbose"],
			{
				cwd: space.root,
				env: {
					...process.env,
					MALIGATOR_RUNTIME_PACK: pack,
					MALIGATOR_CACHE_DIR: path.join(space.root, "cache"),
				},
				encoding: "utf8",
			},
		);
		expect(built.status, built.stderr).toBe(0);
		const result = spawnSync(built.stdout.trim(), [], { encoding: "utf8" });
		expect(result.status, result.stderr).toBe(0);
		return result.stdout;
	}

	test("disabling RegExp leaves string operations and reports disabled use at runtime", () => {
		const space = workspace(
			program(`
console.log(typeof RegExp, "ab".split("b").length);
for (const use of [() => /b/, () => "ab".match("b")]) {
  try { use(); } catch (error) { console.log(error.name, error.message.includes("engine.regexp is false")); }
}
`),
		);
		expect(runWithEngine(space, { regexp: false })).toBe(
			"undefined 2\nTypeError true\nTypeError true\n",
		);
	});

	test("Intl exposes reached services when enabled", () => {
		const space = workspace(
			program(`
console.log(typeof Intl, typeof Intl === "undefined" ? "-" : typeof Intl.Collator, typeof Intl === "undefined" ? "-" : typeof Intl.NumberFormat);
if (typeof Intl !== "undefined" && typeof Intl.NumberFormat === "function") console.log(new Intl.NumberFormat("en-US").format(12345));
`),
		);
		expect(runWithEngine(space, { intl: { enabled: false } })).toBe("undefined - -\n");
		expect(runWithEngine(space, { intl: { enabled: true } })).toBe(
			"object function function\n12,345\n",
		);
	});

	test("rebuilding a destination preserves distinct Temporal policies", () => {
		const space = workspace(
			program(`
console.log(typeof Temporal);
if (typeof Temporal !== "undefined") console.log(Temporal.PlainDate.from("2024-02-29").day);
`),
		);
		for (const temporal of [false, true, false, true]) {
			expect(runWithEngine(space, { temporal })).toBe(
				temporal ? "object\n29\n" : "undefined\n",
			);
		}
	});

	test("an imported function is a value that `new`, a callback and property reads see as Node does", () => {
		buildMatchingNode(
			{
				"main.js": `import { Point, describe } from "./shapes.js"
const n = Number(process.argv[2])
const point = new Point(n, 2)
console.log(point.x + point.y, point.constructor === Point, [1, n].map(describe).join(","), typeof Point, Point.name, Point.length)
`,
				"shapes.js": `export function Point(x, y) {
  this.x = x
  this.y = y
}
export function describe(value) {
  return "#" + value
}
`,
			},
			pack,
		);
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

	test("a character comparison of a proxy, getter, inherited index or lone surrogate behaves as in Node", () => {
		buildMatchingNode(
			program(`const n = Number(process.argv[2])
const matches = (a, i) => (a[i] === "*" ? "star" : "*" !== a[i] ? "other" : "changed")
const lone = (a, i) => a[i] === "\\ud83d"
const log = []
const proxy = new Proxy(["*"], { get(target, key) { log.push(key); return target[key] } })
const once = { reads: 0, get 1() { return this.reads++ === 0 ? "*" : "?" } }
console.log(matches("a*b", 1), matches("a*b", n), matches("a*b", 9), matches("a*b", 0.5))
console.log(matches(proxy, 0), log.join(), matches(once, 1), once.reads)
console.log(matches(Object.create({ 9: "*" }), 9), matches(["*"], "0"), matches([new String("*")], 0))
console.log(lone("\\ud83d\\ude00", 0), lone("x", 0))
try { matches(null, n) } catch (error) { console.log(error.constructor.name) }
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

	test("Math builtins give Node's results for NaN, -0, infinities and halves", () => {
		buildMatchingNode(
			program(`const n = Number(process.argv[2])
const values = [n, -n, n / 0, -n / 0, n - 0.5, n + 0.5, -n - 0.5, n * 0, -(n * 0), 2.5 + n * 0, -2.5 + n * 0, n * 1e300 * 1e10]
for (let i = 0; i < values.length; i = i + 1) {
  const v = values[i]
  console.log(Math.sqrt(v), Math.floor(v), Math.ceil(v), Math.trunc(v), Math.round(v), Math.abs(v))
  console.log(Math.max(v, -0), Math.min(v, 0), Math.max(v, n, 1), Math.min(v), Math.max(), Math.min())
}
`),
			pack,
		);
	});

	test("assigning a Math member throws the locked-primordial TypeError after Node's output before it", () => {
		const space = workspace({
			"main.js": `import { replaceSqrt } from "./replace.js"
const n = Number(process.argv[2])
const scaled = (x) => x * 100
let total = 0
for (let i = 0; i < 4; i = i + 1) total = total + Math.sqrt(i + n) + Math.round(n / 2)
console.log(total)
replaceSqrt(scaled)
console.log(Math.sqrt(n))
`,
			"replace.js": "export function replaceSqrt(f) { Math.sqrt = f }\n",
		});
		const built = build(space, pack);
		expect(built.status, built.stderr).toBe(0);
		const node = run(process.execPath, [space.entry, "7"]);
		const { stdout, status, signal, stderr } = capture(space.output, ["7"]);
		expect({ stdout, status, signal }).toEqual({
			stdout: `${node.stdout.split("\n")[0]}\n`,
			status: 1,
			signal: null,
		});
		expect(stderr).toContain("TypeError");
	});

	test("int32 arithmetic that leaves the int32 range, makes -0 or divides by zero prints what Node prints", () => {
		buildMatchingNode(
			program(`const n = Number(process.argv[2])
let edge = 0
for (let i = 2147483640; i < 2147483647; i = i + 1) edge = i
let j = 2147483645
for (let k = 0; k < 4; k = k + 1) j = j + 1
let product = 1
for (let k = 0; k < 25; k = k + 1) product = product * 3
let sign = 0
for (let k = 0; k < 3; k = k + 1) sign = sign * -1
let low = -2147483647
for (let k = 0; k < 2; k = k + 1) low = low - 1
let flipped = 0
for (let k = 0; k < 2; k = k + 1) flipped = -(flipped - 2147483647 - 1)
console.log(edge, j, product, sign, low, flipped)
for (let k = -9; k < 10; k = k + 3) {
  console.log(k % 4, k % 16, k % -16, k % 1, k % 0, (k * 100003) % 1009, k % n, -k, k * 0, k / 2)
}
`),
			pack,
		);
	});

	test("a remainder prints NaN where its divisor is proven zero and Node's result where it may not be", () => {
		buildMatchingNode(
			program(`for (let i = 1; i < 3; i++) if (i === 1) console.log(3 % (i - 1))
for (let i = 1; i < 3; i++) console.log(i % (i - 1))
for (let i = 1; i < 3; i++) console.log(i % 2)
`),
			pack,
			[[]],
		);
	});

	test("values read after a loop keep Node's results when the loop leaves int32 mid-body", () => {
		buildMatchingNode(
			program(`const n = Number(process.argv[2])
let total = 0
let grow = 2147483600
let scaled = 0
for (let i = 0; i < 40; i = i + 1) {
  const a = total + i
  const b = a * 3
  grow = grow + i
  scaled = scaled + b
  total = (b + grow) % 1000
}
let sum = 0
for (let i = 0; i < 30; i = i + 1) {
  const root = Math.sqrt(i)
  sum = sum + root + Math.floor(i / n)
}
console.log(total, grow, scaled, sum)
`),
			pack,
		);
	});

	test("arithmetic converts strings, booleans, null and valueOf objects as Node does", () => {
		buildMatchingNode(
			program(`const text = process.argv[2]
const n = Number(text)
const boxed = { valueOf() { console.log(0); return 7 } }
let total = 0
for (let k = 0; k < 2; k = k + 1) total = total + text * k - boxed
console.log(total, text - n, boxed * n, -text, +boxed, true + n, false * text, text % 5, text * 2)
`),
			pack,
		);
	});

	test("a constructor converts the results of bitwise operators on BigInts and Numbers as Node does", () => {
		buildMatchingNode(
			program(`class Pair {
	constructor(low, high) { this.low = ~low; this.high = high << high }
}
class Halves {
	constructor(low, high) { this.low = low | 0; this.high = high | 0 }
}
const pair = (a, b) => new Pair(a.low & b.low, a.high ^ b.high)
const halves = (a, b) => new Halves(a.low & b.low, a.high ^ b.high)
const n = Number(process.argv[2]) | 0
const parts = [{ low: n, high: 3 }, { low: 2 ** 31, high: n + 0.5 }, { low: 5n, high: BigInt(n) }, { low: 1, high: 1n }]
for (const make of [pair, halves])
	for (const a of parts)
		for (const b of parts) {
			try {
				const { low, high } = make(a, b)
				console.log(typeof low, String(low), typeof high, String(high))
			} catch (error) { console.log(error.constructor.name) }
		}
`),
			pack,
		);
	});

	test("a value of any kind chooses the way that it does in Node, also where its properties are read", () => {
		buildMatchingNode(
			program(`const text = process.argv[2]
const n = Number(text)
const values = [undefined, null, false, true, 0, -0, NaN, n, n / 3, "", text, 0n, 7n, Symbol.iterator, {}, [], () => 0, Object(false)]
const lengthOf = (value) => value && value.length
function nameOf(value) {
	if (value) return value.constructor.name
	return "none"
}
for (const value of values)
	console.log(typeof lengthOf(value), nameOf(value), !value, !!value, Boolean(value), value ? 1 : 2)
`),
			pack,
		);
	});

	test("a conversion whose result nothing reads still calls valueOf and throws what it throws", () => {
		buildMatchingNode(
			program(`const n = Number(process.argv[2]);
const counts = { conversions: 0 };
const logged = { valueOf() { counts.conversions = counts.conversions + 1; console.log(7); return n } };
+logged;
console.log(2);
const throwing = { valueOf() { throw n } };
try { +throwing; console.log(0) } catch (e) { console.log(e) }
function discard(x) { +x; return 0 }
for (let k = 0; k < 2; k = k + 1) +logged;
console.log(discard(logged), discard(n), counts.conversions);
`),
			pack,
		);
	});

	test("property reads and writes keep Node's results when shape, storage, prototype role or value kind changes", () => {
		buildMatchingNode(
			program(`const n = Number(process.argv[2])
const points = []
for (let i = 0; i < 6; i = i + 1) points.push({ x: i, y: i * 2, hits: 0 })
points.push({ y: 1, x: 2, hits: 0 })
const grown = { x: 1 }
grown.a = 1
grown.b = 2
grown.c = 3
grown.y = 4
grown.hits = 0
points.push(grown)
const base = { x: 10, y: 20, hits: 0 }
const child = { __proto__: base }
points.push(base)
let sum = 0
for (let i = 0; i < 40; i = i + 1) {
  const point = points[i % points.length]
  point.hits = point.hits + 1
  point.x = (point.x + point.y + n) % 1000
  sum = sum + point.x + child.x
}
const holder = { label: 0, inner: 0 }
for (let i = 0; i < 3; i = i + 1) holder.label = [holder.label, i]
holder.inner = { v: n }
holder.inner = holder.inner.v
console.log(sum, child.x, child.hits, points.map((point) => point.hits).join(), holder.label.join(), holder.inner)
`),
			pack,
		);
	});

	test("element reads and writes keep Node's results for holes, odd keys and heap values", () => {
		buildMatchingNode(
			program(`const text = process.argv[2]
const n = Number(text)
const values = [n, n + 1, n + 2, n + 3]
values[6] = n
let sum = 0
for (let i = 0; i < 8; i = i + 1) sum = sum + values[i]
values[1] = [n]
values[2] = { v: n }
values[0] = values[0] + 1
console.log(sum, values[5], values[-1], values[1.5], values[text], values[-0], values[2].v, values[n], values[1])
const buckets = [0, 0, 0, 0]
for (let i = -3; i < 9; i = i + 1) buckets[i % 4] = buckets[i % 4] + i
console.log(buckets.join(), buckets[-1], buckets[-3])
`),
			pack,
		);
	});

	test("a closure created in a `for (let ...)` test reads the iteration that created it", () => {
		buildMatchingNode(
			program(`const offset = 10
const tested = []
for (let i = 0; i < 3 && tested.push(() => i); i++) {}
const shifted = []
for (let i = 0; i < 2 && shifted.push(() => i + offset); i++) {}
const skipped = []
for (let i = 0; skipped.push({ get value() { return i } }) && i < 6; i++) { i++ }
console.log(tested[0](), tested[1](), tested[2](), shifted[0](), shifted[1](), skipped.map((entry) => entry.value).join())
`),
			pack,
			[[]],
		);
	});

	test("a closure created in a `for (let ...)` update reads the next iteration, which its test and body change", () => {
		buildMatchingNode(
			program(`const stepped = []
for (let i = 0; i++ < 3; stepped.push(() => i)) { i += 1 }
console.log(stepped.map((read) => read()).join())
`),
			pack,
			[[]],
		);
	});

	test("a closure created in a `for (let ...)` initializer keeps the value the initializer left", () => {
		buildMatchingNode(
			program(`let first
for (let i = 0, read = () => i; i < 3; i++) first = read
console.log(first())
`),
			pack,
			[[]],
		);
	});

	test("a closure created in a loop test reads later writes to the binding every iteration shares", () => {
		buildMatchingNode(
			program(`let x = 0
const whiles = []
while (x++ < 3 && whiles.push(() => x)) {}
let y = 0
const dos = []
do { y++ } while (y < 3 && dos.push(() => y))
console.log(whiles[0](), whiles.length, dos[0](), dos.length)
`),
			pack,
			[[]],
		);
	});

	test("an unbraced `var` as an if, else or loop body runs only the initializer its branch reaches", () => {
		buildMatchingNode(
			program(`const seen = []
const note = (value) => (seen.push(value), value)
function pick(flag) {
  if (flag) var copy = note("then")
  else var copy = note("else")
  return copy
}
function last(n) {
  for (let i = 0; i < n; i++) var value = note(i)
  while (n-- > 1) var drained = n
  return [value, drained].join("/")
}
if (process.argv.length > 99) var unused = note("never")
else var chosen = note("module")
console.log(pick(true), pick(false), last(0), last(2), unused, chosen, seen.join())
`),
			pack,
			[[]],
		);
	});

	test("loop-head closures copy the iteration binding and share the changing outer binding", () => {
		buildMatchingNode(
			program(`function collect() {
  let n = 2
  const reads = []
  for (let i = 0; i < n && reads.push(() => i + n); i++) {}
  n = 5
  return reads.map((read) => read()).join(",")
}
console.log(collect())
`),
			pack,
			[[]],
		);
	});

	test("an arrow bound by a declaration, an assignment or a default value takes the binding's name", () => {
		buildMatchingNode(
			program(`const f = () => 1
let assigned = 0
assigned = () => 2
function defaultName(callback = () => 3) { return callback.name }
const [destructured = () => 4, plain = 5] = []
console.log(f.name, f.name.length, assigned.name, defaultName(), defaultName(f), destructured.name, plain)
`),
			pack,
			[[]],
		);
	});

	test("object literal methods, accessors and arrow-valued properties take their key as name", () => {
		buildMatchingNode(
			program(`const counter = {
  get count() { return 1 },
  set count(value) {},
  reset() { return 0 },
  step: () => 1,
  π: () => 2,
  2.5: () => 3,
}
const Obj = counter.constructor
const accessors = Obj.getOwnPropertyDescriptor(counter, Obj.keys(counter)[0])
console.log(accessors.get.name, accessors.set.name, counter.reset.name, counter.step.name, counter.π.name, counter[2.5].name)
`),
			pack,
			[[]],
		);
	});

	test("an arrow passed as an argument or assigned to a property stays anonymous", () => {
		buildMatchingNode(
			program(`const nameLength = (callback) => callback.name.length
const holder = { slot: 0 }
holder.slot = () => 1
console.log(nameLength(() => 2), holder.slot.name.length)
`),
			pack,
			[[]],
		);
	});

	test("an arrow's length counts the parameters before the first default", () => {
		buildMatchingNode(
			program(`const two = (a, b) => a
const one = (a, b = 1, c) => a
console.log(two.length, one.length)
`),
			pack,
			[[]],
		);
	});

	test("a destructuring default that calls code runs between the iterator's steps", () => {
		buildMatchingNode(
			program(`function main() {
  const log = []
  const iterator = {
    count: 0,
    next() {
      this.count = this.count + 1
      log.push("next")
      return { value: undefined, done: this.count > 1 }
    },
  }
  const iterable = {}
  iterable[Symbol.iterator] = () => iterator
  const note = (text) => log.push(text)
  const [first = note("first"), second = note("second")] = iterable
  console.log(first, second, log.join(" "))
}
main()
`),
			pack,
			[[]],
		);
	});

	test("a getter that throws stops the program with a TypeError after the output before it", () => {
		buildMatchingNode(
			program(`const n = Number(process.argv[2])
const guarded = { get value() { return this.missing.value } }
console.log(n)
console.log(guarded.value)
console.log(n + 1)
`),
			pack,
			[["7"]],
			undefined,
			"TypeError",
		);
	});

	test("assigning to a getter-only property throws a TypeError in module code", () => {
		buildMatchingNode(
			program(`const n = Number(process.argv[2])
const fixed = { get value() { return n } }
console.log(fixed.value)
fixed.value = n + 1
console.log(fixed.value)
`),
			pack,
			[["7"]],
			undefined,
			"TypeError",
		);
	});

	test("nested try statements send each throw, also one from a catch clause, to the innermost handler around it", () => {
		buildMatchingNode(
			program(`const n = Number(process.argv[2])
function inner(x) {
  try {
    try { if (x > 0) throw x } catch { throw x + 100 }
    return 0
  } catch (e) {
    if (e > 105) throw e + 1000
    return e
  }
}
let result = -1
try { result = inner(n) } catch (e) { result = e }
console.log(result)
`),
			pack,
		);
	});

	test("a getter, a conversion and a call that throw inside try run their effects once before the catch clause", () => {
		buildMatchingNode(
			program(`const n = Number(process.argv[2])
const counts = { reads: 0, conversions: 0 }
const source = { get value() { counts.reads = counts.reads + 1; if (n > counts.reads) throw counts.reads; return n } }
const coerced = { valueOf() { counts.conversions = counts.conversions + 1; throw counts.conversions } }
let missing
let total = 0
try { total = source.value } catch (e) { console.log(e, counts.reads, total) }
try { total = total + coerced } catch (e) { console.log(e, counts.conversions, total) }
try { missing.value } catch (e) { console.log(e.constructor.name) }
try { missing() } catch (e) { console.log(e.constructor.name) }
console.log(counts.reads, counts.conversions, total)
`),
			pack,
		);
	});

	test("finally runs after a normal completion, return, break, continue and throw, then resumes it", () => {
		buildMatchingNode(
			program(`const n = Number(process.argv[2])
function walk(limit) {
  let log = 0
  for (let i = 0; i < 6; i = i + 1) {
    try {
      if (i === 1) continue
      if (i > limit) break
      if (i === 4) return log
      log = log * 10 + i
    } finally {
      log = log + 1
      console.log(i, log)
    }
  }
  return -log
}
function raise(x) { try { if (x > 2) throw x } finally { console.log(x) } return 0 }
console.log(walk(n))
try { console.log(raise(n)) } catch (e) { console.log(e) }
`),
			pack,
		);
	});

	test("a finally block that returns, throws or breaks replaces the completion it interrupted", () => {
		buildMatchingNode(
			program(`const n = Number(process.argv[2])
function overrideReturn(x) { try { return x } finally { if (x > 0) return x + 1 } }
function overrideThrow(x) { try { throw x } finally { if (x > 0) return x * 2 } }
function replaceReturn(x) { try { return x } finally { if (x > 5) throw x + 3 } }
function stopLoop(x) {
  let i = 0
  while (i < 10) { try { i = i + 1; if (i > 1) throw i } finally { if (i > x) break } }
  return i
}
console.log(overrideReturn(n))
try { console.log(overrideThrow(n)) } catch (e) { console.log(e) }
try { console.log(replaceReturn(n)) } catch (e) { console.log(e) }
try { console.log(stopLoop(n)) } catch (e) { console.log(e) }
`),
			pack,
		);
	});

	test("a short finalizer coerces its operand once on fallthrough and on rethrow", () => {
		buildMatchingNode(
			program(`const mode = process.argv[2];
const source = { get value() { if (mode === "normal") return 9; throw "body"; } };
let reads = 0;
const mask = { valueOf() { reads++; if (mode === "replace") throw "finalizer"; return 3; } };
function compute(source, mask) {
  let value = 5;
  try { value = source.value; } finally { value ^= mask; }
  return value;
}
try { console.log(compute(source, mask)); } catch (error) { console.log(error); }
console.log(reads);`),
			pack,
			[["normal"], ["rethrow"], ["replace"]],
		);
	});

	test("a handler sees each value as it was at the throw, also int32 and double loop values", () => {
		buildMatchingNode(
			program(`const n = Number(process.argv[2])
function risky(i) { if (i % 3 === 0) throw i; return i * 2 }
let sum = 0
for (let i = 0; i < 10; i = i + 1) { try { sum = sum + risky(i + n) } catch (e) { sum = sum - e } }
console.log(sum)
let big = 2147483646 + n
let steps = 0
const empty = {}
for (let i = 0; i < 4; i = i + 1) { try { big = big + 1; steps = steps + 1; empty.missing.value } catch (e) { console.log(big, steps) } }
let scaled = 0.5
let rounds = 0
while (rounds < 3) {
  try { scaled = scaled * 3; rounds = rounds + 1; if (rounds === 2) throw scaled + n } catch (e) { console.log(e, rounds) } finally { scaled = scaled + 1 }
}
console.log(scaled, rounds)
`),
			pack,
		);
	});

	test("an uncaught throw runs the finally blocks on its way out, then reports it and exits 1", () => {
		buildMatchingNode(
			program(`const n = Number(process.argv[2])
function leave(x) { try { console.log(x); throw x + 1 } finally { console.log(x + 2) } }
console.log(0)
leave(n)
console.log(9)
`),
			pack,
			[["7"]],
			undefined,
			"Uncaught 8",
		);
	});

	test("unbounded recursion throws a RangeError that a catch clause handles", () => {
		buildMatchingNode(
			program(`const n = Number(process.argv[2])
function deep(x) { return deep(x + 1) + 1 }
try { deep(n) } catch (e) { console.log(e.constructor.name, e.message) }
console.log(n)
`),
			pack,
			[["7"]],
		);
	});

	test("an array literal of 260,000 elements that reads an imported constant compiles and prints what Node prints", () => {
		// Past about 100,000 entries, spreading an operand column into one call's
		// arguments overflows the compiler's own stack; the constant makes the optimizer
		// copy the family too.
		const count = 260_000;
		const elements = Array.from({ length: count }, (_, index) =>
			index === 1 ? "K" : String(index % 1000),
		).join(",");
		buildMatchingNode(
			{
				"main.js": `import { K } from "./k.js"
const values = [${elements}]
console.log(values.length, values[1], values[${count - 1}])
`,
				"k.js": "export const K = 7\n",
			},
			pack,
			[[]],
		);
	});

	test("a frame larger than the runtime's stack margin overflows into a RangeError at the stack limit", () => {
		// Called once the recursion has reached the limit, the table's frame would
		// otherwise reach past the end of the stack before its entry check.
		const entries = Array.from({ length: 90_000 }, (_, index) => index).join(",");
		buildMatchingNode(
			program(`function table(k) { const values = [${entries}]; return values[k % 7] }
let firstError, depth
function descend(k) {
  try { return descend(k + 1) }
  catch (error) {
    if (firstError === undefined) { firstError = error; depth = k }
    return table(k)
  }
}
let result = -1
try { result = descend(0) } catch (e) { result = -2 }
if (!(firstError instanceof RangeError && depth >= 100)) throw new Error("expected a deep stack overflow")
console.log(result >= 0 && result < 7)
`),
			pack,
			[[]],
		);
	});

	test("a stack overflow's stack keeps as many frames as Node's, the Error.stackTraceLimit default", () => {
		// An error captures its frames as it is thrown, so keeping the whole stack would
		// make a program that overflows again from each handler quadratic in its depth.
		const space = workspace(
			program(`function deep(x) { return deep(x + 1) + 1 }
try { deep(0) } catch (e) { console.log(e.stack) }
`),
		);
		const built = build(space, pack);
		expect(built.status, built.stderr).toBe(0);
		const frames = programFrames(run(space.output, []).stdout, space);
		expect(frames).toHaveLength(
			programFrames(run(process.execPath, [space.entry]).stdout, space).length,
		);
	});

	test("collections inside a protected getter and its handlers keep the captured owner and the thrown value alive", () => {
		const space = workspace(
			program(`function pair(i) { return [i, i + 1] }
function churn(n) { const junk = []; for (let i = 0; i < n; i++) junk[i] = pair(i); return junk[n - 1][1] }
function owner(limit) {
  const kept = [limit, limit + 1]
  const read = () => kept
  const source = { get value() { churn(200); throw [read()[1], churn(100)] } }
  let result = 0
  try { result = source.value } catch (e) { churn(150); result = e[0] + e[1] } finally { churn(50); result = result + read()[1] }
  return result + kept[0]
}
let total = 0
for (let round = 0; round < 30; round++) total = total + owner(round)
console.log(total)
`),
		);
		const built = build(space, pack);
		expect(built.status, built.stderr).toBe(0);
		// MAL_GC_AT_EXIT also aborts when the run left the root stacks unbalanced.
		const stress = {
			MAL_GC_STRESS: "1",
			MAL_GC_VERIFY: "1",
			MAL_GC_AT_EXIT: "1",
			MAL_GC_STATS: "1",
		};
		const stressed = spawnSync(space.output, [], {
			encoding: "utf8",
			timeout: RUN_TIMEOUT_MS,
			env: { ...process.env, ...stress },
		});
		expect({
			stdout: stressed.stdout,
			status: stressed.status,
			signal: stressed.signal,
		}).toEqual(run(process.execPath, [space.entry]));
		const collections = Number(/collections=(\d+)/.exec(stressed.stderr)?.[1]);
		// One collection is the exit audit's own.
		expect(collections).toBeGreaterThan(1);
	});

	test("a caught error's stack names each frame's function, file, line and column as Node does", () => {
		const space = workspace(
			throwingProgram(`try {
	console.log(read());
} catch (error) {
	console.log(error.stack);
}`),
		);
		const built = build(space, pack);
		expect(built.status, built.stderr).toBe(0);
		const frames = programFrames(run(space.output, ["7"]).stdout, space);
		expect(frames).not.toHaveLength(0);
		expect(frames).toEqual(
			programFrames(run(process.execPath, [space.entry, "7"]).stdout, space),
		);
	});

	test("an uncaught error reports each frame's function, file, line and column as Node does and exits 1", () => {
		const space = workspace(throwingProgram("console.log(read());"));
		const built = build(space, pack);
		expect(built.status, built.stderr).toBe(0);
		const compiled = spawnSync(space.output, ["7"], {
			encoding: "utf8",
			timeout: RUN_TIMEOUT_MS,
		});
		const node = spawnSync(process.execPath, [space.entry, "7"], { encoding: "utf8" });
		expect(compiled.status).toBe(node.status);
		const frames = programFrames(compiled.stderr, space);
		expect(frames).not.toHaveLength(0);
		expect(frames).toEqual(programFrames(node.stderr, space));
	});

	test("termination inside try and finally in a collecting getter runs no handler, balances the roots and exits with its status", () => {
		const space = workspace(
			program(`function pair(i) { return [i, i + 1] }
function owner(seed) {
  const kept = [seed, pair(seed)]
  const advance = () => { kept[1] = pair(kept[1][1]); return kept[1][0] }
  const source = {
    get value() {
      try {
        try { while (advance() >= 0) {} } catch (e) { console.log(-1) }
      } finally {
        console.log(-2)
      }
      return kept[0]
    },
  }
  return source.value
}
console.log(0)
console.log(owner(Number(process.argv[2])))
console.log(-3)
`),
		);
		const built = build(space, pack);
		expect(built.status, built.stderr).toBe(0);
		const terminated = spawnSync(space.output, ["5"], {
			encoding: "utf8",
			timeout: RUN_TIMEOUT_MS,
			env: {
				...process.env,
				// The pack requests termination with a terminated worker's status 1.
				MAL_POC_WATCHDOG_MS: "300",
				// MAL_GC_AT_EXIT also aborts when the run left the root stacks unbalanced.
				MAL_GC_STRESS: "1",
				MAL_GC_VERIFY: "1",
				MAL_GC_AT_EXIT: "1",
				MAL_GC_STATS: "1",
			},
		});
		const report = terminated.stderr.replace(/^\[gc-stats\].*\n?/m, "");
		expect({
			stdout: terminated.stdout,
			report,
			status: terminated.status,
			signal: terminated.signal,
		}).toEqual({ stdout: "0\n", report: "", status: 1, signal: null });
		const collections = Number(/collections=(\d+)/.exec(terminated.stderr)?.[1]);
		// One collection is the exit audit's own.
		expect(collections).toBeGreaterThan(1);
	});

	test("an erasable TypeScript program importing .ts and .mts modules prints what Node prints", () => {
		buildMatchingNode(TYPESCRIPT_PROGRAM, pack, INPUTS, "main.ts");
	});

	test("a caught error's stack in TypeScript modules names Node's functions, lines and columns", () => {
		const space = workspace(
			{
				"lib.ts": `interface Holder { v: number }
type Maybe<T> = T | undefined

function inner(x: number): number {
	const missing: Maybe<Holder> = x > 1 ? undefined : { v: x };
	return missing!.v;
}

export function outer(x: number): number {
	return inner(x + 1) * 2;
}
`,
				"main.ts": `import { outer } from "./lib.ts";
const input: string = process.argv[2] as string;
try {
	console.log(outer(Number(input) satisfies number));
} catch (error) {
	console.log((error as Error).stack);
}
`,
			},
			"main.ts",
		);
		const built = build(space, pack);
		expect(built.status, built.stderr).toBe(0);
		const frames = programFrames(run(space.output, ["7"]).stdout, space);
		expect(frames).not.toHaveLength(0);
		expect(frames).toEqual(
			programFrames(run(process.execPath, [space.entry, "7"]).stdout, space),
		);
	});

	test("TypeScript that type stripping cannot erase fails the build at each construct", () => {
		const space = workspace(
			{
				"main.ts": `import { Color } from "./color.ts"
import { Account } from "./account.ts"
import { Units } from "./units.ts"
import { tagged } from "./tagged.ts"
console.log(Color, Account, Units, tagged)
`,
				"color.ts": "export const unused = 1\nexport enum Color { Red, Green }\n",
				"account.ts":
					"export class Account {\n  constructor(public balance: number) {}\n}\n",
				"units.ts": "export namespace Units {\n  export const size = 1\n}\n",
				"tagged.ts":
					"function mark(value: unknown) { return value }\n@mark\nclass Tagged {}\nexport const tagged = Tagged\n",
			},
			"main.ts",
		);
		const built = build(space, pack);
		expect(built.status).toBe(1);
		for (const diagnostic of [
			/color\.ts:2:8: unsupported TypeScript syntax: .*\benum\b/,
			/account\.ts:2:22: unsupported TypeScript syntax: .*\bparameter property\b/,
			/units\.ts:1:1: unsupported TypeScript syntax: .*\bnamespace\b/,
			/tagged\.ts:2:1: unsupported TypeScript syntax:/,
		])
			expect(built.stderr).toMatch(diagnostic);
		expect(existsSync(space.output)).toBe(false);
	});

	test("reading an uninitialized export through a namespace names the export as Node does", () => {
		buildMatchingNode(
			{
				"main.js": `import "./value.js";
`,
				"value.js": `import "./reader.js";
export const value = 1;
`,
				"reader.js": `import * as module from "./value.js";
const key = "val" + "ue";
for (const read of [
  () => module.value,
  () => module[key],
  () => Object.keys(module),
]) {
  try {
    read();
  } catch (error) {
    console.log(error.name, error.message);
  }
}
`,
			},
			pack,
			[[]],
		);
	});

	test("importing an unknown built-in while the program runs rejects as in Node", () => {
		buildMatchingNode(
			program(`for (const load of [() => import("node:example"), () => import("node:" + "example")])
  await load().catch((error) => console.log(error.name, error.code, error.message));
`),
			pack,
			[[]],
		);
	});

	test("requiring invalid JSON throws a SyntaxError that names the file and position", () => {
		const space = workspace(
			{
				"main.cjs": `try {
  require("./settings.json");
} catch (error) {
  console.log(error.name, error.message);
}
`,
				"settings.json": '{\n  "label": ,\n}\n',
			},
			"main.cjs",
		);
		const built = build(space, pack);
		expect(built.status, built.stderr).toBe(0);
		const file = path.join(realpathSync(path.dirname(space.entry)), "settings.json");
		const { stdout, status, signal } = run(space.output, []);
		expect({ status, signal }).toEqual({ status: 0, signal: null });
		expect(stdout).toMatch(/^SyntaxError .*line 2, column 12\n$/);
		expect(stdout).toContain(`${file}: `);
	});

	test("an untyped file with module syntax reports the error of its ES module parse", () => {
		const space = workspace(program("export {};\nwith ({}) {}\n"));
		writeFileSync(path.join(path.dirname(space.entry), "package.json"), "{}\n");
		const built = build(space, pack);
		expect(built.status).toBe(1);
		expect(built.stderr).toMatch(/main\.js:2:\d+: syntax error: Strict mode/);
	});

	test("a redeclared binding or export fails the build with Node's early error", () => {
		const space = workspace({
			"main.js": `import { edge } from "./edge.js"
import "./lets.js"
import "./exports.js"
import "./caught.js"
console.log(edge())
`,
			"source.js": "export function edge() { return 0 }\n",
			"edge.js":
				'import { edge } from "./source.js"\nexport function edge() { return 1 }\n',
			"lets.js": "let x = 1\nconst y = 2\nlet x = 3\nconsole.log(x, y)\n",
			"exports.js": "const a = 1\nconst b = 2\nexport { a, b as a }\n",
			"caught.js": "try { console.log(1) } catch (e) { let e = 2; console.log(e) }\n",
		});
		const built = build(space, pack);
		expect(built.status).toBe(1);
		expect(built.stderr).toMatch(
			/edge\.js:2:\d+: syntax error: Identifier 'edge' has already been declared/,
		);
		expect(built.stderr).toContain(
			"lets.js:3:5: syntax error: Identifier 'x' has already been declared",
		);
		expect(built.stderr).toMatch(
			/exports\.js:3:\d+: syntax error: Duplicate export of 'a'/,
		);
		expect(built.stderr).toContain(
			"caught.js:1:40: syntax error: Identifier 'e' has already been declared",
		);
		expect(existsSync(space.output)).toBe(false);
	});

	test("a module constant read only after a return builds and prints what Node prints", () => {
		buildMatchingNode(
			{
				"main.js": `import { C } from "./a.js"
import { g } from "./b.js"
console.log(g(Number(process.argv[2])), C)
`,
				"a.js": "export const C = 0\n",
				"b.js": "const C = 0\nexport function g(x) { return x; C }\n",
			},
			pack,
		);
	});

	test("a module's var reads as undefined until its declaration runs, also for code that is called earlier", () => {
		buildMatchingNode(
			program(`const seen = []
const kind = () => (KIND === undefined ? "none" : KIND === "text" ? "text" : "other")
const holder = { kind, marker: () => MARKER === undefined }
seen.push(kind(), holder.marker(), typeof late)
class Early { static first = kind(); read() { return MARKER } }
seen.push(Early.first, new Early().read())
try { seen.push(LEXICAL) } catch (error) { seen.push(error.name) }
var KIND = "text"
var MARKER = Symbol(process.argv[2])
let LEXICAL = {}
var late = () => MARKER.description
seen.push(kind(), holder.marker(), new Early().read() === MARKER, LEXICAL === LEXICAL, late())
var [FIRST = again(), SECOND = again()] = []
function again() { return FIRST === undefined ? "before" : "after " + FIRST }
console.log(...seen, FIRST, SECOND)
`),
			pack,
		);
	});

	test("a value that names a var of a later statement holds undefined", () => {
		buildMatchingNode(
			{
				"main.js": `import { first, second } from "./values.js"
var routes = { home: Home, list: [Item], own: routes }
var Home = "home", Item = 3
var copy = plain
var plain = 5
class Holder { static value = Later; static values = [Later] }
var Later = process.argv[2]
let lexical
try { lexical = { Hidden } } catch (error) { lexical = error.name }
const Hidden = "hidden"
console.log(routes, copy, Holder.value, Holder.values, lexical, Home, Item, plain, Later, Hidden)
console.log(first.next === undefined, typeof first.next, first.next?.tag, second.tag)
`,
				"values.js": `export var first = { next: second }
export var second = { tag: "second" }
`,
			},
			pack,
		);
	});

	test("a module in an import cycle sees undefined for the var of one that hasn't run", () => {
		buildMatchingNode(
			{
				"main.js": `import { early, laterKind } from "./first.js"
import { kindOf, KIND, bump, count } from "./second.js"
bump()
console.log(early, laterKind(), kindOf("text"), kindOf(process.argv[2]), KIND, count)
`,
				"first.js": `import { kindOf, isMarker, marked } from "./second.js"
export const early = [kindOf("text"), kindOf(undefined), isMarker(undefined), marked()].join()
export function laterKind() { return [kindOf("text"), kindOf(undefined), isMarker(undefined), marked()].join() }
`,
				"second.js": `import { early } from "./first.js"
export var KIND = "text"
var MARKER = { early }
export var count = 1
export function bump() { count++ }
export function kindOf(value) { return value === KIND ? "same" : "different" }
export function isMarker(value) { return value === MARKER }
export function marked() { return typeof MARKER }
`,
			},
			pack,
		);
	});

	test("a module that waits for one it imports dynamically has its variables by the time that one runs", () => {
		buildMatchingNode(
			{
				"main.js": `const wait = import("./other.js")
await Promise.resolve()
var KIND = "text"
let MARKER = [process.argv[2]]
export function read() { return [KIND, MARKER[0], typeof MARKER] }
wait.then(({ seen }) => console.log(seen(), read()))
`,
				"other.js": `import { read } from "./main.js"
const first = read()
export function seen() { return first }
`,
			},
			pack,
		);
	});

	test("closures find the constant that a variable around them held when they could first run", () => {
		buildMatchingNode(
			program(`function make(input) {
  const seen = []
  seen.push(early())
  function early() { return typeof kind }
  var kind = "one"
  const lexical = () => limit
  try { seen.push(lexical()) } catch (error) { seen.push(error.name) }
  const limit = 7
  const steps = []
  for (let i = 0; i < 3; i++) { const doubled = i * 2; steps.push(() => i + doubled + limit) }
  let state = "start"
  const read = () => state
  seen.push(read())
  state = "end"
  var fixed = null, negative = -0, choice = input > 0 ? "more" : "less"
  function deep() { return () => () => [fixed, Object.is(negative, -0), choice, kind, limit] }
  seen.push(early(), lexical(), read(), ...steps.map((step) => step()), ...deep()()())
  return seen
}
console.log(...make(Number(process.argv[2])))
`),
			pack,
		);
	});

	test("functions read the constants that a module declares next to its other values", () => {
		buildMatchingNode(
			{
				"main.js": `import { exported, joined } from "./values.js"
console.log(...exported(), ...joined())
`,
				"values.js": `export var LIMIT = 3, bounds = { LIMIT }
export function exported() { return [LIMIT, bounds.LIMIT] }
var ONE = 1, NAME = "name", table = { a: NAME }, get = () => rest, { first, rest = ONE } = table, LAST = "last"
export function joined() { return [ONE + NAME, table.a, get(), first, rest, LAST] }
`,
			},
			pack,
			[[]],
		);
	});

	test("a function that only runs inside others may call one that none of them needs", () => {
		buildMatchingNode(
			program(`function shelves(log) {
  const note = (shelf, crate) => { log.push(crate in shelf ? crate : "new") }
  const copy = (source, target) => {
    const isNew = !target
    for (const crate in source) {
      if (isNew) log.push(crate)
      else note(target, crate)
    }
  }
  const clone = (source) => copy(source)
  return (source) => { clone(source) }
}
const log = []
shelves(log)({ lid: 1, label: 2 })
console.log(log.join())
`),
			pack,
			[[]],
		);
	});

	test("an enum of TypeScript is the object that its function fills, and undefined until then", () => {
		buildMatchingNode(
			{
				"main.js": `import { Kind, Merged, Computed, Odd, describe } from "./kinds.js"
import * as kinds from "./kinds.js"
import { seen as before } from "./late.js"
const n = Number(process.argv[2])
function early() { try { return Late.A } catch (error) { return error.name + typeof Late } }
const seen = [...before, early()]
var Late = ((Late2) => { Late2[Late2["A"] = 0] = "A"; return Late2 })(Late || {})
seen.push(early(), Late[n], Late[0], Late.B, "A" in Late)
var Changed = (e => (e[e.X = 0] = "X", e[e.Y = 1] = "Y", e))(Changed || {})
const readChanged = () => [Changed.X, Changed.Y, Changed[0]]
seen.push(...readChanged())
if (n > 0) Changed.X = n
delete Changed[0]
seen.push(...readChanged())
for (const [name, value] of Object.entries({ Kind, Merged, Computed, Odd, Late, Changed })) {
  const first = Object.getOwnPropertyDescriptor(value, Object.keys(value)[0])
  console.log(name, JSON.stringify(value), Object.keys(value).join(), JSON.stringify(first))
  for (const key in value) seen.push(key)
}
console.log(Object.getPrototypeOf(Odd) === Object.prototype, Odd.toString, Object.isExtensible(Kind))
console.log([n, 0, 1, -1, "text", "One"].map(describe).join(), kinds.Kind.One, kinds["Kind"][1], kinds.Again === Kind)
console.log(seen.join())
`,
				"late.js": `export const seen = []
const early = () => { try { return Late.A } catch (error) { return error.name + typeof Late } }
seen.push(early())
var Late = ((Late2) => { Late2[Late2["A"] = 0] = "A"; return Late2 })(Late || {})
seen.push(early())
var Twice;
(function (Twice) { Twice[Twice["A"] = 3] = "A"; })(Twice || (Twice = {}));
(function (Twice) { Twice[Twice["B"] = 4] = "B"; })(Twice || (Twice = {}));
var Text;
(function (Text) { Text["A"] = "a"; Text["B"] = Text.A + "b"; })(Text || (Text = {}));
seen.push(Text.B)
var Had = { A: 5 };
var Had = ((Had2) => { Had2["B"] = 6; return Had2 })(Had || {});
const reads = () => [Twice.A, Twice.B, Had.A, Had.B]
seen.push(...reads())
`,
				"kinds.js": `export var Kind;
(function (Kind) {
    Kind[Kind["Zero"] = 0] = "Zero";
    Kind[Kind["One"] = 1] = "One";
    Kind[Kind["Negative"] = -1] = "Negative";
    Kind[Kind["LastOne"] = 1] = "LastOne";
    Kind[Kind["Half"] = .5] = "Half";
    Kind["Text"] = "text";
})(Kind || (Kind = {}));
export var Merged;
(function (Merged) { Merged[Merged["A"] = 3] = "A"; })(Merged || (Merged = {}));
(function (Merged) { Merged[Merged["B"] = Merged.A + 1] = "B"; })(Merged || (Merged = {}));
export var Computed;
(function (Computed) {
    Computed[Computed["A"] = Kind.One] = "A";
    Computed[Computed["B"] = "text".length] = "B";
    Computed["x" + Computed.B] = "C";
})(Computed || (Computed = {}));
export var Odd;
(function (Odd) {
    Odd["__proto__"] = "none";
    Odd["toString"] = "own";
    Odd[Odd["constructor"] = 2] = "constructor";
})(Odd || (Odd = {}));
export const Again = Kind;
export function describe(kind) {
  switch (kind) {
    case Again.Zero: return "zero"
    case Kind.One: return "one"
    case Kind.Negative: return "negative"
    case Kind.Text: return "text"
    default: return Kind[kind]
  }
}
`,
			},
			pack,
		);
	});

	test("an enum's function that returns nothing leaves its name undefined", () => {
		buildMatchingNode(
			{
				"main.js": `const read = (run) => { try { return run() } catch (error) { return error.name } }
var Named = (function (Named) { Named[Named["A"] = 1] = "A"; Named })(Named || {})
var Listed = ((Listed) => { Listed["A"] = 1, Listed })(Listed || {})
var Given = ((Given) => (Given["A"] = 1, Given))(Given || {})
console.log(read(() => Named.A), read(() => Listed.A), read(() => Given.A))
`,
			},
			pack,
		);
	});

	test("an enum that other code gets hold of has the members which that leaves it", () => {
		const changes = [
			"(kind, n) => { kind.A = n }",
			"(kind) => { delete kind.A }",
			"(kind) => { for (const key in kind) delete kind[key] }",
			"(kind, n) => { Object.defineProperty(kind, 'A', { get: () => n + 9 }) }",
			"(kind, n) => { Object.defineProperty(kind, 'A', { value: n + 5 }) }",
			"(kind) => { Object.assign(kind, { A: 'text' }) }",
			"(kind) => { Object.freeze(kind); try { kind.A = 8 } catch {} }",
			"(kind, n) => { kind.C = n; kind[7] = n }",
			"(kind) => { Object.setPrototypeOf(kind, { D: 4 }) }",
			"(kind) => { delete kind[1]; kind.A = 3; kind.A = 1 }",
		];
		const names = changes.map((_, index) => `K${index}`);
		buildMatchingNode(
			{
				"main.js": `import { change } from "./change.js"
const attempt = (read) => { try { return read() } catch (error) { return error.name } }
const reads = () => [${names.map((name) => `attempt(() => ${name}.A), attempt(() => Same${name}.B), attempt(() => ${name}.C + ${name}.D)`).join()}].join()
console.log(reads())
${names.map((name) => `var ${name} = (e => (e[e.A = 1] = "A", e[e.B = 2] = "B", e))(${name} || {}); var Same${name} = ${name};`).join("\n")}
console.log(reads())
change([${names.join()}], Number(process.argv[2]))
console.log(reads())
const tied = () => { try { return Tied.A } catch (error) { return error.message } }
console.log(tied())
const Tied = K9
var Moved = { A: 5, 5: "A" }
var Fresh = (e => (e[e.A = 6] = "A", e))(Fresh || {})
const moved = () => [Moved.A, Fresh.A].join()
console.log(moved(), attempt(tied))
Moved = Fresh
console.log(moved(), attempt(tied))
var Wide = (e => (e[e.A = 2147483647] = "A", e))(Wide || {})
const wide = () => [typeof Wide.A, Wide.A + 1, Wide.A === "text", Wide.A ? 1 : 0]
console.log(wide().join())
change([K0, K1, K2, K3, K4, Wide], 0)
console.log(wide().join())
`,
				"change.js": `const changes = [${changes.join()}]
export const change = (kinds, n) => kinds.forEach((kind, index) => changes[index](kind, n))
`,
			},
			pack,
		);
	});

	test("an enum in an import cycle is undefined for a module that runs before it", () => {
		buildMatchingNode(
			{
				"main.js": `import { read, first } from "./first.js"
import { Kind } from "./kind.js"
console.log(first, read(), Kind[process.argv[2]])
`,
				"first.js": `import { Kind } from "./kind.js"
export function read() { try { return Kind.A } catch (error) { return error.name } }
export const first = read()
`,
				"kind.js": `import { read } from "./first.js"
export var Kind;
(function (Kind) { Kind[Kind["A"] = 7] = "A"; })(Kind || (Kind = {}));
export const again = read()
`,
			},
			pack,
		);
	});

	test("a second name keeps what its declaration found, and functions and classes keep their own", () => {
		buildMatchingNode(
			{
				"main.js": `import "./own.js"
import { Same, plus, table as rows, Shape } from "./names.js"
const n = Number(process.argv[2])
console.log(new Shape(n) instanceof Same, Same.name, new Same(2).area(), plus(1, 2), rows.length)
`,
				"own.js": `const n = Number(process.argv[2])
const Base = { x: n }
const reads = () => { try { return After.x } catch (error) { return error.name } }
const seen = [reads()]
const After = Base
var count = n, before = count
count++
const step = (a) => a + 1
var next = step
let late = step
late = (a) => a - 1
{ const After = "inner"; seen.push(After) }
const shadow = (After) => After.x
const later = () => [before, count, next(n), late(n), next.name, After === Base]
seen.push(reads(), ...later(), shadow({ x: "own" }))
console.log(...seen)
`,
				"names.js": `class Square { constructor(side) { this.side = side } area() { return this.side ** 2 } }
const Shape = Square
export { Shape, Shape as Same }
function add(a, b) { return a + b }
export var plus = add
const rows = [1, 2]
export const table = rows
`,
			},
			pack,
		);
	});

	test("code that throws after an enum keeps its line", () => {
		buildMatchingNode(
			program(`var Kind;
(function (Kind) {
    Kind[Kind["A"] = 0] = "A";
})(Kind || (Kind = {}));
function fail() { throw new Error(Kind[0]) }
try { fail() } catch (error) { console.log(error.stack.split("\\n")[1].match(/fail.*main.js:(\\d+:\\d+)/)[1]) }
`),
			pack,
			[[]],
		);
	});

	test("array indices of a literal come first in order, whatever the literal says between them", () => {
		buildMatchingNode(
			program(`const n = Number(process.argv[2])
const make = (v) => ({ b: v, 2: "two", a: 1, 0: v, 1.5: "half", "2": "again", "01": 3, 4294967295: 4, 4294967294: 5, 7n: 6 })
const rows = [make(n), make(1), { 1: n, get 0() { return n }, a: 1, 0: 2 }, { 0: n, ...make(3), 1: 5 }, { 3: 1, __proto__: { z: n }, y: 2, 1: 0 }]
for (const row of rows) {
  const names = []
  for (const name in row) names.push(name)
  console.log(JSON.stringify(row), Object.keys(row).join(), names.join(), row[0], row["2"], row.b)
}
const local = { 1: n, x: 2, 0: 3 }
console.log(local[1] + local.x + local[0], local[n])
`),
			pack,
		);
	});

	test("a module variable that code gives another value reads as the last one", () => {
		buildMatchingNode(
			program(`var twice = "one"
const first = twice
var twice = "two"
var assigned = "start"
const assign = (value) => { assigned = value }
const isStart = () => assigned === "start"
const before = isStart()
assign(process.argv[2])
let total = 0
for (let step = "a"; step !== "aaaa"; step += "a") total += step.length
for (var round = 0; round < 3; round++) total += readRound()
function readRound() { return round }
console.log(first, twice, before, isStart(), assigned, total, readRound())
`),
			pack,
		);
	});

	test("a destructuring catch binding takes defaults, rests and closures as Node does, and a null or undefined throw leaves the try with a TypeError", () => {
		buildMatchingNode(
			program(`const tries = [
  () => { throw new RangeError("range") },
  () => { throw { code: 7, detail: [1, 2, 3] } },
  () => { throw ["a", "b"] },
  () => { throw null },
]
const closures = []
for (const run of tries) {
  try {
    try { run() } catch ({ message = "none", code = message.length, detail: [first, ...rest] = [] }) {
      closures.push(() => \`\${message}:\${code}:\${first}:\${rest.join("+")}\`)
      console.log(message, code, first, rest.length)
    }
  } catch (outer) {
    console.log(outer.constructor.name)
  }
}
try { throw ["x", "y", "z"] } catch ([head, , tail]) { console.log(head, tail) }
try { try { throw undefined } catch ({}) {} } catch (outer) { console.log(outer.message) }
debugger
console.log(closures.map((read) => read()).join(" | "))
`),
			pack,
			[[]],
		);
	});

	test("conditions evaluate the parts that Node evaluates, for every kind of value", () => {
		buildMatchingNode(
			program(`const log = []
const seen = (name, value) => (log.push(name), value)
const values = [true, false, 0, 1, NaN, "", "x", null, undefined, 0n, 1n, {}, [], () => 0, Symbol.iterator, -0, 1.5]
function decide(a, b, c) {
  let out = !seen("a", a) ? "1" : "0"
  if (seen("a", a) && seen("b", b)) out += "2"
  if (!(seen("a", a) && !seen("b", b)) || seen("c", c)) out += "3"
  if ((seen("a", a) || seen("b", b)) && (!seen("c", c) || !!seen("a", a))) out += "4"
  if ((seen("a", a) ?? seen("b", b)) && seen("c", c)) out += "5"
  return out
}
for (const a of values) for (const b of values) log.push(decide(a, b, 0), decide(a, b, "c"))
console.log(log.join(""))
function loops(list) {
  let index = 0, out = "", next
  while (index < list.length && !list[index]) index++
  do { if (index & 1) { index++; continue } out += index++ } while (index < 9 && !(index === 7 || out.length > 3))
  outer: for (let round = 0; !(round >= 5) && (round < 3 || out); round++) {
    for (;;) { if (round === 1 || !out) continue outer; break }
    out += round
  }
  if ((next = list[0]) && !(next = list[1]) || out === "") return out + next
  return out + "-" + next
}
console.log(loops([0, 0, 1]), loops([1]), loops([1, 2]), loops([]))
function guarded(value) {
  try { if (value && (value.x.y || !value.z())) return "taken"; return "left" }
  catch (error) { return error.constructor.name }
}
console.log(guarded(null), guarded({}), guarded({ x: { y: 1 } }), guarded({ x: 1, z: () => 0 }), guarded({ x: 1, z: () => 1 }))
function valueOfCondition(a, b) { const result = a && b; if (result) return result }
const original = { name: "original" }
console.log(valueOfCondition(true, original) === original, valueOfCondition(false, original), valueOfCondition(true, 0))
function* waits() { if ((yield 1) && !(yield 2)) return "a"; while (!(yield 3) || (yield 4)); return "b" }
for (const answers of [[0, 1, 0], [1, 0], [1, 1, 0, 1, 1, 1, 0]]) {
  const run = waits()
  let step = run.next(), out = ""
  for (const answer of answers) { out += step.value; step = run.next(answer) }
  console.log(out, step.value, step.done)
}
`),
			pack,
			[[]],
		);
	});

	test("accesses that follow one another on an object find it as the ones before left it", () => {
		buildMatchingNode(
			program(`const wide = (n, more) => { const o = {}; for (let i = 0; i < n; i++) o["w" + i] = i; return Object.assign(o, more); };
const text = ["a", "b"].join("");
const kinds = [
  () => ({ x: 1, y: 2, z: "ab" }), () => ({ z: "ab", y: 3, x: 4 }), () => ({ y: 5, x: 6, w: 0, z: text }), () => wide(40, { x: 7, y: 8, z: text }),
  () => Object.assign([1], { x: 9, y: 10, z: 1 }), () => Object.assign(() => 0, { x: 11, z: "ab" }), () => new Proxy({ x: 12, y: 13, z: text }, {}),
  () => Object.create({ x: 14, y: 15, z: "ab" }), () => { const o = { q: 1, x: 16, y: 17, z: "cd" }; delete o.q; return o; }, () => text, () => 5,
  () => ({ get x() { this.y = 18; delete this.z; return 1; }, z: 2 }), () => Object.freeze({ x: 0, y: 19, z: text }),
];
const all = [...kinds, ...kinds].map((make) => make());
// The counter passes the last int32 on the way, and what comes after the loop has no use for it.
function find(list) { for (let i = 2147483645; ; i++) { const item = list[i - 2147483645]; if (item.stop) return item.y; } }
for (let length = 2; length < 12; length++) {
  const list = Array.from({ length }, (_, at) => (at % 2 ? { y: at, a: 1 } : { b: 2, y: at, a: at }));
  list.push(length % 3 ? { y: \`end \${length}\`, stop: 1 } : wide(30, { stop: 1, y: \`far \${length}\` }));
  console.log(find(list));
}
// A name that only strings inherit follows one that only objects have.
const cut = (o) => [o.x, o.concat("c"), o.y, o.at(0), o.length].join();
for (const o of [text, { x: 1, y: 2, length: 3, concat: () => 4, at: () => 5 }, [6, 7], text, "z", { concat: () => 8, at: () => 9 }]) console.log(cut(o));
function tests(o, other, n) {
  let out = 0;
  if (o.x === other.x) out += 1; if (o.z === text) out += o.y ? 2 : 4; if (o.z !== "ab" && o.y) out += 8;
  if (o.x > n && o.y > n) out += 16; if (typeof o.z === "string" && o.z.length && o.x) out += 32; if (o.y == null || o.x == null) out += 64;
  return out;
}
let line = "";
for (const o of all) for (const other of all) line += tests(o, other, 9).toString(36);
console.log(line);
class Point { constructor(x, y) { this.x = x; this.y = y; this.sum = this.x + this.y; this.next = undefined; this.x = this.sum; this.y = [this.x]; } }
class Wide extends Point { constructor() { super(1, 2); for (let i = 0; i < 30; i++) this["w" + i] = i; this.x = { a: 1 }; this.y = { b: this.x }; this.late = this.y; this.x = this.w3; } }
const old = []; for (let i = 0; i < 300; i++) old.push(i % 3 ? new Point(i, 1) : new Wide());
for (let round = 0; round < 20; round++) for (const o of old) { o.x = { round }; o.y = { x: o.x }; o.next = o.y; o.x.last = o.next; }
console.log(old.reduce((sum, o) => sum + o.x.round + o.y.x.last.x.round + (o.w3 ?? 0) + o.sum, 0));
`),
			pack,
			[[]],
		);
	});

	test("a __proto__ accessor defines an own property instead of the prototype", () => {
		buildMatchingNode(
			{
				"main.js": `const accessor = { get __proto__() { return Number(process.argv[2]) } }
console.log(Object.keys(accessor), accessor.__proto__, Object.getPrototypeOf(accessor) === Object.prototype)
`,
			},
			pack,
		);
	});
});
