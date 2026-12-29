import { describe, test } from "vitest";
import { buildsNative } from "../poc/support.ts";
import {
	agreeWithNodeInBothRootModes,
	setupAllocationTests,
} from "./allocation-testing.ts";

setupAllocationTests();

/**
 * Programs whose cases each run three times and show every result. A loop takes its fast
 * version only once the caches that its guard reads are filled, which the first run does.
 */
const program = (cases: Readonly<Record<string, string>>) => `
const n = +process.argv[2]
const seen = []
const text = (value) => typeof value === "number" && Object.is(value, -0) ? "-0" : String(value)
const show = (name, run) => {
  for (let round = 0; round < 3; round++) {
    let result
    try { result = run(round) } catch (error) { result = ["thrown", error instanceof Error ? [error.name, error.message] : error] }
    console.log(name, round, result, seen.splice(0))
  }
}
${Object.entries(cases)
	.map(([name, source]) => `show(${JSON.stringify(name)}, (round) => {\n${source}\n})`)
	.join("\n")}
`;

const stress = { MAL_GC_STRESS: "1", MAL_GC_VERIFY: "1", MAL_GC_AT_EXIT: "1" };
const agrees = (cases: Readonly<Record<string, string>>) => () =>
	agreeWithNodeInBothRootModes(
		program(cases),
		[["6"], ["0"], ["1"], ["37"]],
		[["6"], ["0"]],
		stress,
	);

describe.skipIf(!buildsNative)(
	"a loop over typed arrays next to its fast version",
	() => {
		test(
			"elements are read and stored as every kind of array holds them",
			agrees({
				"integers wrap and clamp": `
const a = new Uint32Array(n), b = new Int32Array(n), c = new Uint8ClampedArray(n)
const d = new Uint16Array(n), e = new Int8Array(n), f = new Int16Array(n), g = new Uint8Array(n)
for (let i = 0; i < n; i++) {
  a[i] = 4294967290 + i; b[i] = 4294967290 + i; c[i] = i * 100 - 50.5
  d[i] = 65534 + i; e[i] = 126 + i; f[i] = 32766 + i; g[i] = 254.9 + i
}
let sum = 0, all = ""
for (let i = 0; i < n; i++) {
  sum += a[i] + b[i]
  all += a[i] + " " + b[i] + " " + c[i] + " " + d[i] + " " + e[i] + " " + f[i] + " " + g[i] + ","
}
return [sum, all]`,
				"floats keep -0, NaN and what no float32 holds": `
const a = new Float64Array(n), b = new Float32Array(n), c = new Int32Array(n)
for (let i = 0; i < n; i++) {
  a[i] = i % 3 === 0 ? -0 * (i + 1) : i % 3 === 1 ? 0 / 0 : 9007199254740991 + i * 2
  b[i] = a[i] + 0.1
  c[i] = a[i]
}
let all = ""
for (let i = 0; i < n; i++) all += text(a[i]) + " " + text(b[i]) + " " + text(c[i]) + ","
return all`,
				"an element is updated in place": `
const a = new Uint8Array(n), b = new Float64Array(n)
for (let i = 0; i < a.length; i++) { a[i] += 200; a[i] += 100; b[i]++; b[i] *= 1.5; a[i]--; b[i] -= a[i] }
let all = ""
for (let i = 0; i < b.length; i++) all += a[i] + " " + b[i] + ","
return all`,
				"sums outgrow an int32 and then an integer": `
const a = new Int32Array(n), b = new Float64Array(n)
for (let i = 0; i < n; i++) { a[i] = 2147483647 - i; b[i] = 9007199254740991 }
let sum = 0, product = 1
for (let i = 0; i < n; i++) { sum += a[i]; product = product * 3 + b[i] }
return [sum, product]`,
				"a string grows by each element": `
const a = new Uint8Array(n)
let all = ""
for (let i = 0; i < n; i++) { a[i] = i * 50; all += a[i]; all += "-" }
return all`,
				"a view of part of a buffer shares its bytes": `
const buffer = new ArrayBuffer(n * 8 + 16)
const a = new Float64Array(buffer, 8, n), b = new Uint8Array(buffer)
for (let i = 0; i < a.length; i++) a[i] = i + 0.5
let sum = 0
for (let i = 0; i < b.length; i++) sum = (sum * 31 + b[i]) % 1000003
for (let i = 0; i < a.length; i++) { b[8 + i * 8] = i; sum += a[i] }
return sum`,
			}),
			360_000,
		);

		test(
			"a key that names no element reads undefined and stores nothing",
			agrees({
				"past the end": `
const a = new Int16Array(n)
for (let i = 0; i < n + round; i++) a[i] = i * 7
let all = ""
for (let i = 0; i < n + round; i++) all += a[i] + ","
return all`,
				"a fraction": `
const a = new Float32Array(n)
for (let i = 0; i < n; i += 0.5) a[i] = i + 0.25
let all = ""
for (let i = 0; i < n; i += 0.5) all += a[i] + ","
return [all, Object.keys(a).length]`,
				"below zero": `
const a = new Uint8Array(n)
let all = ""
for (let i = -2; i < n; i++) { a[i] = i + 10; all += a[i] + "," }
return [all, Object.keys(a).length]`,
				"-0 is the first element": `
const a = new Float64Array(n)
let all = ""
for (let k = -0; k < a.length; k += 4) { a[k] = 5; all += a[k] }
return all`,
				"a limit that is more than one of two arrays holds": `
const a = new Int32Array(n), b = new Int32Array(n + 2)
const limit = n + round
for (let i = 0; i < limit; i++) { a[i] = i; b[i] = a[i] * 2 }
let sum = 0
for (let i = 0; i < limit; i++) sum += a[i] === undefined ? 1000 : a[i] + b[i]
return sum`,
				"a limit that is no Number": `
const count = (limit) => {
  const a = new Int32Array(n)
  let sum = 0
  for (let i = 0; i < limit; i++) { a[i] = i + 1; sum += a[i] === undefined ? 1000 : a[i] }
  return sum
}
return [count(2.5), count(NaN), count(-1), count(Infinity === n ? 0 : n + 1), count("3"),
  count({ valueOf() { seen.push("asked"); return 2 } })]`,
				"an array without elements": `
const a = new Float64Array(0)
let sum = 0
for (let i = 0; i < a.length; i++) sum += a[i]
for (let i = 0; i < n; i++) { a[i] = 1; sum += a[i] === undefined ? 1 : 0 }
return sum`,
			}),
			360_000,
		);

		test(
			"what happened to an array before a loop is what the loop sees",
			agrees({
				"its buffer went elsewhere": `
const a = new Uint8Array(n)
for (let i = 0; i < a.length; i++) a[i] = i + 1
if (round === 1) a.buffer.transfer()
if (round === 2) structuredClone(a.buffer, { transfer: [a.buffer] })
let sum = 0
for (let i = 0; i < n; i++) { a[i] = 9; sum += a[i] === undefined ? 100 : a[i] }
let rest = 0
for (let i = 0; i < a.length; i++) rest += a[i]
return [sum, rest, a.length]`,
				"it has a length of its own": `
const sums = []
for (let how = 0; how < 5; how++) {
  const a = new Uint8Array(n)
  for (let i = 0; i < a.length; i++) a[i] = i + 1
  if (how === 1) Object.defineProperty(a, "length", { value: 2 })
  if (how === 2) Object.defineProperty(a, "length", { get() { seen.push("own"); return 3 } })
  if (how === 3) Object.setPrototypeOf(a, { get length() { seen.push("inherited"); return 4 } })
  if (how === 4) Object.setPrototypeOf(a, null)
  let sum = 0
  for (let i = 0; i < a.length; i++) sum += a[i] === undefined ? 100 : a[i]
  sums.push(sum)
}
return sums`,
				"it has other properties": `
const a = new Float64Array(n)
a.extra = 1
a["1.5"] = 2
for (let i = 0; i < a.length; i++) a[i] = i
let sum = 0
for (let i = 0; i < a.length; i++) sum += a[i]
return [sum, Object.keys(a).join()]`,
				"its buffer can grow": `
const buffer = new ArrayBuffer(n, { maxByteLength: n * 2 + 8 })
const a = new Uint8Array(buffer)
for (let i = 0; i < a.length; i++) a[i] = i + 1
if (round > 0) buffer.resize(n + round * 2)
let sum = 0
for (let i = 0; i < a.length; i++) { a[i] += 1; sum += a[i] }
return [sum, a.length]`,
				"its buffer is shared": `
const a = new Int32Array(new SharedArrayBuffer(n * 4))
for (let i = 0; i < a.length; i++) a[i] = i * i
let sum = 0
for (let i = 0; i < a.length; i++) sum += a[i]
return sum`,
				"its class has a length of its own": `
class Short extends Uint16Array { get length() { seen.push("length"); return 2 } }
const a = round === 0 ? new Uint16Array(n) : new Short(n)
for (let i = 0; i < a.length; i++) a[i] = i + 70000.5
let all = ""
for (let i = 0; i < n + 1; i++) all += a[i] + ","
return [all, a.length]`,
			}),
			360_000,
		);

		test(
			"code that runs in a loop decides what the rest of it sees",
			agrees({
				"a value that is stored gives its buffer away": `
const a = new Uint8Array(n)
const thief = { valueOf() { seen.push("taken"); a.buffer.transfer(); return 7 } }
let all = ""
for (let i = 0; i < n; i++) { a[i] = i === 2 ? thief : i + 1; all += a[i] + "," }
return [all, a.length]`,
				"a key gives the array a length of its own": `
const a = new Float64Array(n)
const key = { toString() { seen.push("named"); Object.defineProperty(a, "length", { value: 3, configurable: true }); return "1" } }
let all = ""
for (let i = 0; i < a.length; i++) { a[i] = i; all += a[i === 1 ? key : i] + "," }
return all`,
				"a getter on the way shrinks the buffer": `
const buffer = new ArrayBuffer(n + 8, { maxByteLength: n + 16 })
const a = new Uint8Array(buffer)
const other = { get step() { if (buffer.byteLength > 2) buffer.resize(2); return 1 } }
let all = ""
for (let i = 0; i < n; i += i === 3 ? other.step : 1) { a[i] = i + 1; all += a[i] + "," }
return [all, a.length]`,
				"a loop leaves in the middle and comes back": `
const a = new Int32Array(n)
for (let i = 0; i < a.length; i++) a[i] = i * 3
let found = -1, odd = 0
for (let i = 0; i < a.length; i++) { if (a[i] === round * 9) { found = i; break } }
for (let i = 0; i < a.length; i++) { if (a[i] % 2 === 0) continue; odd += a[i] }
return [found, odd]`,
				"an inner loop runs again for every row": `
const a = new Float64Array(n * n)
let sum = 0
for (let y = 0; y < n; y++) {
  for (let x = 0; x < n; x++) a[y * n + x] = x - y
  for (let x = 0; x < n; x++) sum += a[y * n + x] * a[x * n + y]
}
return sum`,
				"a loop counts down": `
const a = new Int32Array(n)
for (let i = n - 1; i >= 0; i--) a[i] = i * i
let sum = 0
for (let i = a.length; i-- > 0;) sum = sum * 3 + a[i]
return sum`,
			}),
			360_000,
		);

		test(
			"a value from before a loop is converted where the loop uses it",
			agrees({
				"a factor and a limit of every type": `
const scaled = (limit, factor) => {
  const a = new Float64Array(n)
  let sum = 0
  for (let i = 0; i < limit; i++) { a[i] = i * factor; sum += a[i] === undefined ? 0.5 : a[i] * factor }
  return text(sum)
}
const asks = (name, value) => ({ valueOf() { seen.push(name); return value } })
const tries = [[n, 2], [n + 2, -0], ["3", "4"], [undefined, 1], [null, null], [true, false], [2.5, NaN],
  [asks("limit", 3), 2], [3, asks("factor", 2)], [asks("limit", 2), asks("factor", 0.5)], [n, 2]]
return tries.map(([limit, factor]) => scaled(limit, factor))`,
				"a BigInt throws where it meets a Number": `
const scaled = (factor) => {
  const a = new Float64Array(n)
  let at = 0
  try { for (; at < a.length; at++) a[at] = at * factor } catch (error) { return [error.name, at, a.join()] }
  return [at, a.join()]
}
return [scaled(3), scaled(3n), scaled(Symbol.iterator), scaled(3)]`,
				"a sum starts with what it was given": `
const total = (start) => {
  const a = new Uint8Array(n)
  for (let i = 0; i < a.length; i++) a[i] = i + 1
  let sum = start
  for (let i = 0; i < a.length; i++) sum += a[i]
  return text(sum)
}
return [total(0), total(-0), total("up to "), total(undefined), total(round === 5 ? 0 : 0.5),
  total({ valueOf() { seen.push("start"); return 100 } }), total([]), total(1)]`,
				"a store past the end still converts what it stores": `
const store = (given) => {
  const a = new Float64Array(n)
  let last = given
  for (let i = 0; i < a.length; i++) { if (i === 3) last = i; a[i + n] = last; a[i] = i }
  return a.join()
}
return [store(1), store({ valueOf() { seen.push("converted"); return 7 } }), store("8"), store(2)]`,
				"a key from before the loop names the element": `
const column = (key) => {
  const a = new Int16Array(n + 1)
  for (let i = 0; i < a.length; i++) { a[key] = i; a[i] += a[key] }
  return a.join()
}
return [column(0), column(n), column(n + 5), column(-1), column(0.5), column("1"), column("extra"),
  column({ toString() { seen.push("key"); return "0" } }), column(undefined), column(1)]`,
			}),
			360_000,
		);

		test(
			"an exception leaves a loop where it is thrown",
			agrees({
				"a handler around the loop takes it": `
const a = new Float64Array(n)
let at = 0
try {
  for (; at < a.length; at++) { a[at] = at; if (a[at] === 3) throw new RangeError("at " + at) }
} catch (error) {
  return [error.message, at, a.join()]
}
return [at, a.join()]`,
				"a handler in the loop goes on with the next element": `
const a = new Float64Array(n)
let caught = 0
for (let i = 0; i < a.length; i++) {
  try { a[i] = i; if (i % 2 === 1) throw i } catch (error) { caught += error }
}
return [caught, a.join()]`,
				"a finally block runs on every way out": `
const a = new Uint8Array(n)
let closed = 0
for (let i = 0; i < a.length; i++) {
  try { a[i] = i; if (i === 2) continue; if (i === 4) break } finally { closed += a[i] + 1 }
}
return closed`,
			}),
			360_000,
		);
	},
);

describe.skipIf(!buildsNative)(
	"a loop that computes with values of unknown types",
	() => {
		test(
			"elements, properties and results that turn out to be no Numbers",
			agrees({
				"each type in the middle of a sum": `
const asks = (name, value) => ({ valueOf() { seen.push(name); return value } })
const total = (values) => {
  let sum = 0, most = 0
  try { for (let i = 0; i < values.length; i++) { most = i; sum += values[i] } } catch (error) { return [error.name, most, sum] }
  return [typeof sum, text(sum), most]
}
const wrong = [undefined, null, true, "7", "x", 4n, [], [8], asks("a", 3), asks("b", "4"), asks("c", 5n), -0, NaN, 2.5, 4294967296, 1e300]
seen.push(total([1, Symbol.iterator, 3])[0])
return wrong.map((value) => total([1, 2, value, 3, n]))`,
				"arithmetic on what isn't one": `
const steps = (rows, start) => {
  let last = start
  try { for (const row of rows) last = (row.from - row.to) * row.by % 1000 - last / 2 } catch (error) { return [error.name, error.message, text(last)] }
  return text(last)
}
const row = (from, to, by) => ({ from, to, by })
const by = { valueOf() { seen.push("by"); return 3 } }
return [
  steps([row(9, 4, 2), row("12", "3", "2"), row(1, 2, 3)], 0), steps([row(new Date(5000), new Date(2000), n)], 1),
  steps([row(1, 2, 3), row(1n, 2n, 3n)], 0), steps([row(1, 2, by), row(undefined, 1, 1), row(4, 5, by)], 7),
  steps([row(-0, 0, 1)], -0), steps([row(1, 2, 0.5), row(3, 1.5, 2)], "8"), steps([row(1, 2)], 0), steps([], "none")]`,
				"BigInts all the way": `
const power = (base, exponent, modulus, one) => {
  let result = one
  for (let left = exponent; left > 0; left >>= 1) {
    if (left & 1) result = result * base % modulus
    base = base * base % modulus
  }
  return String(result)
}
return [power(3, 40 + n, 1009, 1), power(3n, 40 + n, 1000000007n, 1n), power(2.5, 9, 1009, 1), power(3, 5, 1009, 1)]`,
				"the conversions of a wrong guess run in order": `
const asks = (name, value) => ({ [Symbol.toPrimitive](hint) { seen.push(name + " " + hint); return value } })
const rows = [{ a: 1, b: 2, c: 3 }, { a: asks("a", 4), b: asks("b", "5"), c: asks("c", 6) }, { a: 7, b: asks("b", 8), c: 9 }]
let sum = 0
for (const { a, b, c } of rows) sum = sum + a * b - c
return sum`,
			}),
			360_000,
		);

		test(
			"sums that outgrow an int32, are fractions or end in -0",
			agrees({
				"an int32 overflows": `
const rows = Array.from({ length: n }, (_, i) => ({ size: 2147483647 - i, at: i }))
let sum = 0, product = 1
for (const { size, at } of rows) { sum += size; product = product * size + at }
return [sum, product]`,
				"fractions between integers": `
const values = Array.from({ length: n }, (_, i) => i % 3 === 1 ? i + 0.5 : i)
let sum = 0, index = 0
for (let i = 0; i < values.length; i++) { sum += values[i] * 2; index = (index + values[i]) % 7 }
return [sum, index, values[index]]`,
				"-0 and what divides by it": `
const values = [-0, 0, -0, n]
const results = []
let product = -0
for (let i = 0; i < values.length; i++) { product = product * values[i] - 0; results.push(text(product), 1 / product) }
return results`,
			}),
			360_000,
		);

		test(
			"a guess before a loop, inside one and around calls",
			agrees({
				"a loop without a turn converts nothing": `
const scaled = (rows, factor) => {
  let sum = 0
  try { for (let i = 0; i < rows.length; i++) sum += factor * 3 } catch (error) { return error.name }
  return text(sum)
}
const factor = { valueOf() { seen.push("factor"); return 2 } }
return [scaled([], factor), scaled([], 1n), scaled([1, 2], factor), scaled([1], "4"), scaled([1, 2, 3], 2)]`,
				"the inner loop goes on without its guess and the outer one with it": `
const table = Array.from({ length: n }, (_, y) => Array.from({ length: 4 }, (_, x) => y === 2 && x === 1 ? "3" : y * x))
let all = 0
const sums = []
for (const row of table) {
  let sum = 0
  for (let x = 0; x < row.length; x++) sum += row[x]
  sums.push(sum)
  all += sum * 2
}
return [all, sums]`,
				"a call changes what the next turn reads": `
const state = { size: 1 }
const grow = (i) => { state.size = i === 3 ? "s" + i : i === 5 ? 0.5 : i; return i }
let sum = 0
for (let i = 0; i < n + 6; i++) sum = sum + state.size + grow(i)
return sum`,
				"a handler takes over where a guess was wrong": `
const values = [1, 2n, 3, Symbol("four"), "5", 6]
let sum = 0, failed = 0
for (let i = 0; i < values.length; i++) {
  try { sum += values[i] } catch (error) { failed += i; seen.push(error.name) } finally { failed *= 2 }
}
return [sum, failed]`,
				"what the loop leaves is used after it": `
const search = (values, limit) => {
  let sum = 0, last
  for (let i = 0; i < values.length; i++) { last = values[i]; sum += last; if (sum > limit) break }
  return [typeof sum, sum + 1, typeof last, last === sum]
}
return [search([1, 2, 3], 2), search(["1", 2, 3], 2), search([5], 2), search([0.5, 4], 9), search([], 0)]`,
			}),
			360_000,
		);
	},
);
