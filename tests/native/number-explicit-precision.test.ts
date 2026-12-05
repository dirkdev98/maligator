import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildNativeBinary, runToStdout } from "../../src/test-harness.ts";

type Method = "toExponential" | "toPrecision" | "toFixed";

const range = (from: number, to: number) =>
	Array.from({ length: to - from + 1 }, (_, index) => from + index);

// Each list spans the 128-bit digit path's limit of 38 significant digits and
// the exact path beyond it. toFixed starts above the C runtime's own fast path.
const digitsByMethod: Record<Method, Array<number | undefined>> = {
	toExponential: [undefined, ...range(0, 20), 25, 30, 36, 37, 38, 50, 100],
	toPrecision: [...range(1, 21), 26, 31, 37, 38, 39, 50, 100],
	toFixed: [2, 21, 25, 30, 40, 100],
};

// The fixture prints one FNV-1a hash per value and method, keyed by the
// value's bits, so the comparison stays below the harness's stdout buffer.
const fixtureSource = `const digitsByMethod = ${JSON.stringify(digitsByMethod)};
const view = new DataView(new ArrayBuffer(8));
function neighbor(value, delta) {
  view.setFloat64(0, value);
  let high = view.getUint32(0), low = view.getUint32(4) + delta;
  if (low < 0) { low += 2 ** 32; high--; } else if (low >= 2 ** 32) { low -= 2 ** 32; high++; }
  view.setUint32(0, high);
  view.setUint32(4, low);
  return view.getFloat64(0);
}
function bitsOf(value) {
  view.setFloat64(0, value);
  return view.getUint32(0).toString(16).padStart(8, "0") + view.getUint32(4).toString(16).padStart(8, "0");
}
let seed = 0x2545f491;
function next() { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed; }
const values = [0, -0, 1.005, 9.995, 9.9951, -999.5, 99.5, 0.5, 1.25, 2.5, 12, 123.456,
  2 ** 53, 2 ** 53 + 2, 1e20, 1e21, 1e-7, 1e-6, 5e-324, 2.2250738585072014e-308,
  2.225073858507201e-308, Number.MAX_VALUE, -Number.MAX_VALUE, neighbor(Number.MAX_VALUE, -1),
  1e-300, 1e300, 4.35, 8.345, 0.1, 0.3];
for (let i = 0; i < 700; i++) {
  view.setUint32(0, next() & 0x7fffffff);
  view.setUint32(4, next());
  const value = view.getFloat64(0);
  if (Number.isFinite(value)) values.push(i % 2 ? -value : value);
}
for (let i = 0; i < 700; i++) {
  const value = Math.floor((next() / 2 ** 32) * 10 ** (1 + (next() % 15))) / 10 ** (next() % 23);
  values.push(i % 2 ? -value : value);
}
// An odd multiple of 2^-j ends in the decimal digit 5: dropping that digit is an
// exact tie. The integer (2a + 1) * 5^r * 2^(r - 1) ends in 5 followed by zeroes.
for (let i = 0; i < 300; i++) {
  const odd = (next() & 0xffffff) | 1;
  const tie = odd * 2 ** -(1 + (next() % 70));
  values.push(neighbor(tie, -1), tie, neighbor(tie, 1));
}
for (let i = 0; i < 120; i++) {
  const odd = (next() & 0xffff) | 1;
  const r = 1 + (next() % 12);
  const tie = odd * 5 ** r * 2 ** (r - 1);
  values.push(neighbor(tie, -1), -tie, neighbor(tie, 1));
}
function hash(text) {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193);
  return (h >>> 0).toString(16);
}
const lines = [];
for (const value of values) {
  for (const method of ["toExponential", "toPrecision", "toFixed"]) {
    const texts = [];
    for (const digits of digitsByMethod[method]) texts.push(value[method](digits ?? undefined));
    lines.push(method + " " + bitsOf(value) + " " + hash(texts.join(" ")));
  }
}
console.log(lines.join("\\n"));
`;

const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-number-explicit-precision-"));
let expected: Array<string> = [];
let actual: Array<string> = [];

beforeAll(() => {
	const fixture = path.join(outDir, "number-explicit-precision.mjs");
	writeFileSync(fixture, fixtureSource);
	expected = execFileSync(process.execPath, [fixture], { encoding: "utf8" })
		.trim()
		.split("\n");
	const binary = buildNativeBinary({
		fixture,
		name: "number-explicit-precision",
		compiled: true,
		outDir,
	});
	actual = runToStdout(binary).trim().split("\n");
}, 600_000);

afterAll(() => rmSync(outDir, { recursive: true, force: true }));

function valueOfBits(bits: string): number {
	const view = new DataView(new ArrayBuffer(8));
	view.setBigUint64(0, BigInt(`0x${bits}`));
	return view.getFloat64(0);
}

/** Lines for one method where the native binary disagrees with Node, spelled out with Node's strings. */
function mismatches(method: Method): Array<string> {
	expect(actual).toHaveLength(expected.length);
	const differing: Array<string> = [];
	expected.forEach((line, index) => {
		if (!line.startsWith(`${method} `) || actual[index] === line) return;
		const value = valueOfBits(line.split(" ")[1]!);
		const strings = digitsByMethod[method].map((digits) => value[method](digits));
		differing.push(`${value}.${method}: Node ${JSON.stringify(strings)}`);
	});
	return differing.slice(0, 5);
}

describe("explicit-precision Number formatting", () => {
	it("rounds toExponential digits half up on the exact binary value like Node", () => {
		expect(mismatches("toExponential")).toEqual([]);
	});

	it("rounds toPrecision digits half up on the exact binary value like Node", () => {
		expect(mismatches("toPrecision")).toEqual([]);
	});

	it("rounds toFixed beyond twenty fraction digits and above 2^53 like Node", () => {
		expect(mismatches("toFixed")).toEqual([]);
	});
});
