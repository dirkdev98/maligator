import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { prepareRunner } from "../../bench/poc/runner/prepare.ts";
import { canLink, preparedPack } from "../poc/support.ts";
import { repositoryRoot } from "./program.ts";

/**
 * Register allocation checked against a spill-only frame: each fixture compiles to a
 * native executable with allocated registers, one that keeps every value in its frame
 * slot, and a portable image whose runner evaluates the same verified plan without
 * any machine code. All three and Node must print the same output and exit alike.
 */

const cli = path.join(repositoryRoot, "src/driver/cli.ts");
const INPUTS = [["7"], ["0"], ["-3"], ["2.5"], ["2147483647"], ["abc"], []];
// The programs finish in milliseconds; a miscompiled loop fails instead of hanging.
const RUN_TIMEOUT_MS = 10_000;

const scratch: Array<string> = [];
afterAll(() => {
	for (const directory of scratch) rmSync(directory, { recursive: true, force: true });
});

function workspace(source: string) {
	const root = mkdtempSync(path.join(tmpdir(), "mal-allocation-"));
	scratch.push(root);
	mkdirSync(path.join(root, "source"));
	const entry = path.join(root, "source", "main.js");
	writeFileSync(path.join(root, "source", "package.json"), '{ "type": "module" }\n');
	writeFileSync(entry, source);
	return { root, entry, store: path.join(root, "store") };
}

type Workspace = ReturnType<typeof workspace>;

function build(space: Workspace, output: string, args: ReadonlyArray<string>): string {
	const built = spawnSync(
		process.execPath,
		[cli, "build", space.entry, "-o", output, "--store", space.store, ...args],
		{ encoding: "utf8" },
	);
	expect(built.status, built.stderr).toBe(0);
	return output;
}

function run(command: string, args: ReadonlyArray<string>) {
	const result = spawnSync(command, args, { encoding: "utf8", timeout: RUN_TIMEOUT_MS });
	return { stdout: result.stdout, status: result.status, signal: result.signal };
}

describe.skipIf(!canLink)("allocated registers against spill-only frames", () => {
	let pack = "";
	let runner = "";
	beforeAll(() => {
		pack = preparedPack();
		runner = prepareRunner(pack).runner;
	}, 30 * 60_000);

	/** Builds the three products from one store, so the modes must not share families. */
	function buildAll(source: string) {
		const space = workspace(source);
		return {
			space,
			allocated: build(space, path.join(space.root, "allocated"), ["--pack", pack]),
			spillOnly: build(space, path.join(space.root, "spill-only"), [
				"--pack",
				pack,
				"--allocation",
				"spill-only",
			]),
			image: build(space, path.join(space.root, "app.image"), ["--product", "portable"]),
		};
	}

	function agreeWithNode(source: string) {
		const { space, allocated, spillOnly, image } = buildAll(source);
		for (const args of INPUTS) {
			const node = run(process.execPath, [space.entry, ...args]);
			expect(
				{
					allocated: run(allocated, args),
					spillOnly: run(spillOnly, args),
					reference: run(runner, [image, ...args]),
				},
				args.join(" "),
			).toEqual({ allocated: node, spillOnly: node, reference: node });
		}
	}

	test("a spill-only build emits other code than the allocated build sharing its store", () => {
		const { allocated, spillOnly } = buildAll(LOOPS);
		expect(readFileSync(spillOnly).equals(readFileSync(allocated))).toBe(false);
	});

	test("arguments moved into calls and rotated through loop phis agree", () => {
		agreeWithNode(ARGUMENT_MOVES);
	});

	test("int32 and double operators, overflow, -0 and Math calls agree", () => {
		agreeWithNode(NUMBERS);
	});

	test("calls, recursion, returns and values live across calls agree", () => {
		agreeWithNode(CALLS);
	});

	test("values reaching catch and finally handlers through exception edges agree", () => {
		agreeWithNode(EXCEPTIONS);
	});

	test("nested loops with break, continue and more live values than registers agree", () => {
		agreeWithNode(LOOPS);
	});

	test("bitwise, shift and exponent operators on int32s, doubles, conversions and BigInts agree", () => {
		agreeWithNode(OPERATORS);
	});

	test("free globals read, assign, update and throw ReferenceError as in Node", () => {
		agreeWithNode(GLOBALS);
	});
});

const ARGUMENT_MOVES = `const n = Number(process.argv[2])
function weigh(a, b, c, d, e, f, g, h, i, j) {
  return a * 1 + b * 2 + c * 3 + d * 4 + e * 5 + f * 6 + g * 7 + h * 8 + i * 9 + j * 10
}
function shuffle(a, b, c, d, e, f, g, h, i, j) {
  return weigh(j, a, i, b, h, c, g, d, f, e) - weigh(b, c, d, e, f, g, h, i, j, a)
}
let a = n
let b = n + 1
let c = 0.5
let d = -n
for (let k = 0; k < 7; k++) {
  const t = a
  a = b
  b = c
  c = d
  d = t
}
console.log(shuffle(n, 1, 2, 3, 4, 5, 6, 7, 8, 9), shuffle(9, 8, 7, 6, 5, 4, 3, 2, 1, n))
console.log(a, b, c, d, weigh(n), weigh())
`;

const NUMBERS = `const n = Number(process.argv[2])
function mix(x, y) {
  const sum = x + y
  const difference = x - y
  const product = x * y
  const quotient = x / y
  const rest = x % y
  console.log(sum, difference, product, quotient, rest, -x, -y)
  console.log(x < y, x <= y, x > y, x >= y, x === y, x !== y, x == y, x != y)
}
mix(n, 3)
mix(n * 1000003, 2147483647)
mix(n + 0.25, -0.5)
mix(-0, n)
mix(n, 0)
let big = 2147483600 + n
let fraction = n / 7
let count = 0
for (let k = 0; k < 100; k++) {
  big = big + k
  fraction = fraction * 1.01 + (k % 4)
  count = count - k * 3
}
console.log(big, fraction, count, -count % 7, Math.sqrt(big), Math.floor(fraction), Math.round(-2.5 * n))
console.log(Math.max(big, fraction, n), Math.min(-0, 0), Math.abs(count), Math.trunc(-fraction), Math.ceil(n / 3))
`;

const CALLS = `const n = Number(process.argv[2])
function fib(k) { return k < 2 ? k : fib(k - 1) + fib(k - 2) }
function pick(x) {
  if (x > 5) return x / 2
  if (x < 0) return -x
  return x === 0 ? 0.5 : x
}
function keep(x) {
  const a = x + 1
  const b = x * 2
  const c = x / 3
  const d = fib(10) + a
  const e = fib(5) * b
  const f = pick(c) - pick(-a)
  return a + b + c + d + e + f + pick(x)
}
function count(x, depth) { return depth > 0 ? count(x + depth, depth - 1) + 1 : x }
console.log(fib(15), keep(n), keep(n + 0.5), pick(n), pick(-n), count(n, 40))
`;

const EXCEPTIONS = `const n = Number(process.argv[2])
function risky(i) { if (i % 3 === 0) throw i; return i * 2 }
let sum = 0
let scaled = 0.5
let caught = 0
for (let i = 0; i < 12; i = i + 1) {
  try {
    sum = sum + risky(i + n)
    scaled = scaled * 1.5
  } catch (e) {
    sum = sum - e
    caught = caught + 1
  } finally {
    scaled = scaled + 1
  }
}
function nested(x) {
  const a = x
  const b = x * 2
  const c = x / 4
  try {
    try { if (x > 0) throw a + b } catch (e) { throw e + c }
    return a - b
  } catch (e) {
    return e * 2 + a
  } finally {
    console.log(a, b, c)
  }
}
let big = 2147483646 + n
let steps = 0
const empty = {}
for (let i = 0; i < 4; i = i + 1) {
  try { big = big + 1; steps = steps + 1; empty.missing.value } catch (e) { console.log(big, steps) }
}
console.log(sum, scaled, caught, nested(n), nested(-n), big, steps)
`;

const LOOPS = `const n = Number(process.argv[2])
function touch(x) { return x + 1 }
let total = 0
let product = 1
let alternating = 0.5
for (let i = 0; i < 30; i++) {
  if (i % 5 === 4) continue
  if (i > n + 20) break
  for (let j = 0; j < i % 4; j++) {
    total = total + i * j
    product = product * 1.0001 + j
  }
  alternating = -alternating + i / 3
}
let k = n
let steps = 0
do { k = k - 3; steps++ } while (k > 0 && steps < 1000)
let w = 0
while (w < n * 2 && w < 50) w = w + 1.5
let v0 = n
let v1 = n + 1
let v2 = n * 2
let v3 = n / 3
let v4 = 0.25
let v5 = -n
let v6 = n * n
let v7 = 1
let v8 = 2.5
let v9 = n - 7
let v10 = 3
let v11 = n % 4
let v12 = 1.75
let v13 = 4
for (let i = 0; i < 9; i++) {
  v0 = touch(v1 + i)
  v1 = v2 - v3
  v2 = v4 * 2 + v5
  v3 = v6 / 4 + v7
  v4 = v8 - v9
  v5 = touch(v10 + v11)
  v6 = v12 * v13 - i
  v7 = v0 + v13
  v8 = v1 * 0.5
  v9 = v2 + v4
  v10 = v3 - v5
  v11 = v6 % 5
  v12 = v7 / 3
  v13 = v8 + v9
}
console.log(total, product, alternating, k, steps, w)
console.log(v0, v1, v2, v3, v4, v5, v6, v7, v8, v9, v10, v11, v12, v13)
`;

// The exponent RangeError and the assignment to `undefined` print only the error's
// name: the runtime words those two messages differently from V8.
const OPERATORS = `const text = process.argv[2]
const n = Number(text)
function bits(x, y) {
  console.log(x | y, x & y, x ^ y, ~x, x << y, x >> y, x >>> y, x ** y)
}
bits(n, 3)
bits(n, 33)
bits(n, -1)
bits(-n, 31)
bits(n * 2147483648, 32)
bits(n + 4294967296, 0)
bits(-0, n)
bits(n / 0, 1)
bits(text, n)
bits(true, n)
bits(undefined, false)
let hash = 0
for (let i = 0; i < 50; i++) hash = (hash * 31 + i + n) | 0
let rotate = -1640531527
for (let i = 0; i < 20; i++) rotate = (rotate << 5) | (rotate >>> 27)
let unsigned = 0
for (let i = 0; i < 40; i++) unsigned = (unsigned + 123456789 * i) >>> 0
let flags = n | 0
flags |= 12
flags &= ~4
flags ^= 3
flags <<= 2
flags >>= 1
flags >>>= 0
let power = 2
power **= n
console.log(hash, rotate, unsigned, flags, power, 2 ** 31 | 0, 2 ** 32 >>> 0, -1 >>> 0, (-1 >>> 0) | 0, 2 ** -1, (-2) ** 0.5, 0 ** -1, (-8) ** (1 / 3))
const first = { valueOf() { console.log(1); return n } }
const second = { valueOf() { console.log(2); return 3 }, toString() { return text } }
console.log(first | second, first << second, first ** second)
const named = { toString() { console.log(3); return text } }
console.log(named >>> 1, ~named)
const big = BigInt(5)
function attempt(compute) {
  try { console.log(compute()) } catch (e) { console.log(e.name, e.message) }
}
attempt(() => big | BigInt(3))
attempt(() => big << BigInt(2))
attempt(() => big >> BigInt(1))
attempt(() => big ** BigInt(3))
attempt(() => ~big)
attempt(() => big ^ n)
attempt(() => big >>> BigInt(1))
attempt(() => n ** big)
try { big ** BigInt(-1) } catch (e) { console.log(e.name) }
console.log(typeof n, typeof text, typeof first, typeof (() => n), typeof big, typeof undefined)
`;

const GLOBALS = `const n = Number(process.argv[2])
globalThis.counter = n
counter = counter + 1
counter++
++counter
counter |= 0
counter **= 2
counter -= 1
console.log(counter, globalThis.counter, typeof counter, typeof missing)
function bump(step) { counter += step; return typeof missing === typeof undefined ? counter : -1 }
console.log(bump(2), bump(-1), globalThis.counter)
const calls = { count: 0 }
const probe = () => { calls.count = calls.count + 1; return calls.count }
try { undeclared = probe() } catch (e) { console.log(e.name, e.message, calls.count) }
try { console.log(undeclared) } catch (e) { console.log(e.name, e.message) }
try { undeclaredCount++ } catch (e) { console.log(e.name, e.message) }
try { undeclared += probe() } catch (e) { console.log(e.name, e.message, calls.count) }
try { undefined = n } catch (e) { console.log(e.name) }
console.log(typeof undeclared, typeof globalThis.undeclared, Infinity - n, NaN === NaN, undefined)
globalThis.undeclared = 3
undeclared = undeclared * n
console.log(undeclared, globalThis.Math === Math, Math.max(n, 2), typeof Math.max)
`;
