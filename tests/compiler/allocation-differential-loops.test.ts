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
 * The cases are called as elements of an Array, so that none becomes part of the code
 * under the handler that catches what it throws: `for-of` there gets no fast version.
 */
const program = (cases: Readonly<Record<string, string>>) => `
const n = +process.argv[2]
const seen = []
const text = (value) => typeof value === "number" && Object.is(value, -0) ? "-0" : String(value)
const cases = [${Object.entries(cases)
	.map(([name, source]) => `[${JSON.stringify(name)}, (round) => {\n${source}\n}]`)
	.join(",\n")}]
for (const [name, run] of cases) {
  for (let round = 0; round < 3; round++) {
    let result
    try { result = run(round) } catch (error) { result = ["thrown", error instanceof Error ? [error.name, error.message] : error] }
    console.log(name, round, result, seen.splice(0))
  }
}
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
			"a read that misses keeps the variables of the loop",
			agrees({
				"with no arithmetic that can overflow": `
const read = (size, key) => {
  let rounds = 0, last
  const a = new Uint8Array(size)
  for (let i = 0; i < a.length - 1; i++) { rounds++; last = a[key]; if (rounds > 20) break }
  return [rounds, last]
}
return [read(5, 1e300), read(5, 1e300), read(9, 1e300), read(9, 3)]`,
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

describe.skipIf(!buildsNative)("a loop over Arrays next to its fast version", () => {
	test(
		"elements are read and stored as an Array holds them",
		agrees({
			"every type of value is copied": `
const from = Array.from({ length: n }, (_, i) => [i, -0, 0 / 0, "s" + i, null, undefined, { i }, [i], 10n, i % 2 === 0, i + 0.5][i % 11])
const to = new Array(n).fill(0)
for (let i = 0; i < from.length; i++) to[i] = from[i]
return to.map((each) => typeof each === "object" ? JSON.stringify(each) : text(each)).join()`,
			"values are counted by what they are": `
const a = Array.from({ length: n }, (_, i) => [i, "1", null, undefined, 0, NaN, {}, ""][i % 8])
let same = 0, truthy = 0, nullish = 0, others = 0, numbers = 0
for (let i = 0; i < a.length; i++) {
  if (a[i] === 1) same++
  if (a[i]) truthy++
  if (a[i] == null) nullish++
  if (a[i] != undefined) others++
  if (typeof a[i] === "number") numbers++
}
return [same, truthy, nullish, others, numbers]`,
			"holes count as nothing": `
const a = Array.from({ length: n }, (_, i) => i)
for (let i = 0; i < n; i += 3) delete a[i]
let present = 0, gone = 0
for (let i = 0; i < a.length; i++) { if (a[i] != null) present++; if (a[i] == null) gone++ }
return [present, gone]`,
			"objects that are stored stay alive": `
const items = Array.from({ length: n }, (_, i) => ({ i })), kept = new Array(n).fill(0)
for (let i = 0; i < items.length; i++) kept[i] = items[i]
items.length = 0
const later = Array.from({ length: 64 }, (_, i) => ({ later: i }))
let last
for (let i = 0; i < kept.length; i++) if (kept[i] !== null) last = kept[i]
return [last === undefined ? "none" : last.i, later.length]`,
			"an Array is reversed into another": `
const a = Array.from({ length: n }, (_, i) => "v" + i), b = Array.from(a)
for (let i = 0; i < a.length; i++) b[i] = a[a.length - 1 - i]
return b.join()`,
			"an Array is shifted down onto itself": `
const a = Array.from({ length: n }, (_, i) => i * 1.5)
for (let i = 0; i < a.length; i++) a[i] = a[i + 1]
return [a.length, a.join()]`,
		}),
		360_000,
	);

	test(
		"a key that names no element reads what the Array or its prototype has for it",
		agrees({
			"past the end": `
const a = Array.from({ length: n }, (_, i) => i * 2)
let missing = 0, last
for (let i = 0; i < n + round; i++) { if (a[i] === undefined) missing++; else last = a[i] }
return [missing, last]`,
			"below zero and at a fraction": `
const a = Array.from({ length: n }, (_, i) => i + 1)
a[-1] = "minus"
a[0.5] = "half"
let found = 0
for (let i = -1; i < n; i += 0.5) {
  if (a[i] === "minus") found += 1
  if (a[i] === "half") found += 10
  if (a[i] === 1) found += 100
}
return found`,
			"a limit that is more than the Array holds, or no Number": `
const copy = (limit) => {
  const from = Array.from({ length: n }, (_, i) => i), to = Array.from(from, (each) => -each)
  for (let i = 0; i < limit; i++) to[i] = from[i]
  return to.length + ":" + to.join()
}
return [copy(n), copy(n + 2), copy(2.5), copy("3"), copy(-1), copy(NaN),
  copy({ valueOf() { seen.push("asked"); return 2 } }), copy(n)]`,
			"an Array without elements": `
const a = []
let found = 0
for (let i = 0; i < a.length; i++) found++
for (let i = 0; i < n; i++) if (a[i] !== undefined) found++
return found`,
			"a getter under a key that is no index empties the Array": `
const a = Array.from({ length: n }, (_, i) => i + 1)
Object.defineProperty(a, -1, { get() { seen.push("minus"); a.length = round; return 0 } })
let found = 0, missing = 0
for (let i = -1; i < n; i++) { if (a[i] === i + 1) found++; if (a[i] === undefined) missing++ }
return [found, missing, a.length]`,
			"a getter that a read past the end finds shrinks the Array": `
const a = Array.from({ length: n }, (_, i) => i)
Object.setPrototypeOf(a, { get [n]() { seen.push("past"); a.length = 2; return "end" } })
let ends = 0, missing = 0
for (let pass = 0; pass < 2; pass++)
  for (let i = 0; i <= n; i++) { if (a[i] === "end") ends++; if (a[i] === undefined) missing++ }
return [ends, missing, a.length]`,
		}),
		360_000,
	);

	test(
		"what happened to an Array before a loop is what the loop sees",
		agrees({
			"it has holes": `
const counts = []
for (let how = 0; how < 6; how++) {
  const a = Array.from({ length: n }, (_, i) => i + 1)
  if (how === 1) delete a[1]
  if (how === 2) a[n + 2] = "far"
  if (how === 3) a.length = n + 3
  if (how === 4) { delete a[0]; delete a[1]; Object.setPrototypeOf(a, { 0: "inherited", get 1() { seen.push("got"); return "got" } }) }
  if (how === 5) { delete a[1]; a[1] = "back" }
  let missing = 0, found = 0, last
  for (let i = 0; i < a.length; i++) { if (a[i] === undefined) missing++; if (a[i] === "inherited") found++; last = a[i] }
  counts.push(missing, found, last)
}
return counts`,
			"it was made with holes": `
const lists = [[1, , 3], [, ], new Array(n), [undefined, , undefined], Array(3).fill(), [1, 2, 3]]
const counts = []
for (let which = 0; which < lists.length; which++) {
  const a = lists[which], b = Array.from({ length: a.length }, () => "kept")
  let missing = 0
  for (let i = 0; i < a.length; i++) { if (a[i] === undefined) missing++; b[i] = a[i] }
  counts.push(missing, Object.keys(b).length, a.length)
}
return counts`,
			"it is frozen, or one element is": `
const a = Array.from({ length: n }, (_, i) => i)
if (round === 1) Object.freeze(a)
if (round === 2) Object.defineProperty(a, 1, { value: "fixed", writable: false })
let stored = 0
for (let i = 0; i < a.length; i++) { a[i] = -i; stored++ }
return [stored, a.join()]`,
			"it is sealed, or takes no new elements": `
const a = Array.from({ length: n }, (_, i) => i)
if (round === 1) Object.seal(a)
if (round === 2) Object.preventExtensions(a)
let stored = 0
for (let i = 0; i < a.length; i++) { a[i] = i % 2 === 0 ? "new" : -i; stored++ }
return [stored, a.join(), Object.isSealed(a)]`,
			"an element has a getter and a setter": `
const a = Array.from({ length: n }, (_, i) => i)
Object.defineProperty(a, 0, { get() { seen.push("got"); return "zero" }, set(to) { seen.push("set " + to) }, configurable: true })
let found = 0
for (let i = 0; i < a.length; i++) { if (a[i] === "zero") found++; a[i] = i + round }
return [found, a.join()]`,
			"it is no Array": `
const count = (a) => { let found = 0; for (let i = 0; i < a.length; i++) if (a[i] === 1) found++; return found }
class List extends Array {}
const watched = new Proxy([1, 1], { get(target, key) { if (key !== "length") seen.push(String(key)); return target[key] } })
return [count([1, 2, 1]), count(new Uint8Array([1, 1, 1, 1])), count("0101"), count({ length: 2, 0: 1, 1: 1 }),
  count(watched), count(List.of(1, 3, 1)), (function () { return count(arguments) })(1, 1, 2), count([1])]`,
			"it grew and shrank": `
const a = []
for (let i = 0; i < n; i++) a.push(i % 3)
for (let i = 0; i < round; i++) a.pop()
a.unshift(1)
a.shift()
a.splice(1, 1, 1, 1)
let ones = 0
for (let i = 0; i < a.length; i++) { if (a[i] === 1) ones++; a[i] = 1 }
return [ones, a.join()]`,
		}),
		360_000,
	);

	test(
		"a loop over an Array leaves and is entered again",
		agrees({
			"a loop leaves in the middle and comes back": `
const a = Array.from({ length: n }, (_, i) => i * 3)
let found = -1, numbers = 0
for (let i = 0; i < a.length; i++) { if (a[i] === round * 9) { found = i; break } }
for (let i = 0; i < a.length; i++) { if (a[i] === 3) continue; if (typeof a[i] === "number") numbers++ }
return [found, numbers]`,
			"an inner loop runs again for every row": `
const rows = Array.from({ length: n }, (_, y) => Array.from({ length: y % 5 }, (_, x) => x === y % 3))
if (round === 1 && n > 2) delete rows[2][0]
if (round === 2 && n > 3) rows[3] = "true"
let set = 0
for (let y = 0; y < rows.length; y++) {
  const row = rows[y]
  for (let x = 0; x < row.length; x++) if (row[x]) set++
}
return set`,
			"a loop counts down": `
const a = Array.from({ length: n }, (_, i) => i % 4)
let zeros = 0, mirrored = 0
for (let i = a.length; i-- > 0;) { if (a[i] === 0) zeros++; if (a[a.length - 1 - i] === a[i]) mirrored++ }
return [zeros, mirrored]`,
			"a loop under a handler leaves for it with what it had": `
const a = Array.from({ length: n + 2 }, (_, i) => i + 1)
a[n] = { valueOf() { throw new RangeError("stop") } }
let sum = 0, at = -1
try { for (let i = 0; i < a.length; i++) { at = i; sum += a[i] } } catch (error) { return [error.message, sum, at] }
return [sum, at]`,
		}),
		360_000,
	);

	test(
		"for-of gives what the iterator of an Array would",
		agrees({
			"elements of every type come in order": `
const a = Array.from({ length: n }, (_, i) => [i, -0, 0 / 0, "s" + i, null, undefined, { i }, [i], 10n, i % 2 === 0, i + 0.5][i % 11])
let numbers = 0, strings = 0, nullish = 0, same = 0, last = "none"
for (const each of a) {
  if (typeof each === "number") numbers++
  if (typeof each === "string") strings++
  if (each == null) nullish++
  if (each === 1) same++
  last = each
}
return [numbers, strings, nullish, same, typeof last === "object" ? JSON.stringify(last) : text(last)]`,
			"Numbers are added up": `
const a = Array.from({ length: n }, (_, i) => [i, -0, 2 ** 31 + i, 0.5, -(2 ** 53), 4294967295][i % 6])
let sum = 0, zero = -0
for (const each of a) sum += each
for (const each of a) zero += each * 0
return [sum, text(zero)]`,
			"objects that for-of gave stay alive": `
const items = Array.from({ length: n }, (_, i) => ({ i }))
let last
for (const each of items) last = each
items.length = 0
const later = Array.from({ length: 64 }, (_, i) => ({ later: i }))
return [last === undefined ? "none" : last.i, later.length]`,
			"the Array changes on the way": `
const run = (change) => {
  const a = Array.from({ length: n + 3 }, (_, i) => i + 1)
  let changes = 0
  a[1] = { valueOf() { if (changes++ === 0) change(a); return 100 } }
  let sum = 0, turns = 0
  for (const each of a) { sum += each; turns++ }
  return [sum, turns, a.length].join("/")
}
return [
  run((a) => a.push(7, 8)),
  run((a) => { a.length = 2 }),
  run((a) => { delete a[2] }),
  run((a) => { a[n + 9] = 9 }),
  run((a) => Object.defineProperty(a, 2, { get() { seen.push("get"); return 1000 } })),
  run((a) => a.reverse()),
  run((a) => { a.shift(); a.unshift(50, 60) }),
].join()`,
			"what an element throws ends it there": `
const a = Array.from({ length: n + 4 }, (_, i) => i)
a[1] = { valueOf() { seen.push("first"); return 10 } }
a[2] = { valueOf() { throw new RangeError("stop") } }
a[3] = { valueOf() { seen.push("never"); return 10 } }
let sum = 0
for (const each of a) sum += each
return sum`,
			"what it goes over is no plain Array": `
const count = (a) => { let found = 0, last = "none"; for (const each of a) { if (each === 2) found++; last = each } return found + ":" + text(last) }
const plain = () => Array.from({ length: n }, (_, i) => i)
class Own extends Array { *[Symbol.iterator]() { yield 2; yield 2 } }
const own = plain()
own[Symbol.iterator] = function* () { yield "own" }
const holes = [...plain(), 0, 1, 2]
delete holes[1]
const inherited = [0, , 5]
Object.setPrototypeOf(inherited, Object.assign(Object.create(Array.prototype), { 1: 2 }))
const named = plain()
named.name = 2
const moved = plain()
Object.setPrototypeOf(moved, { __proto__: Array.prototype })
const all = [
  plain(), new Uint8Array(n).fill(2), "2".repeat(n), new Set([1, 2, n]), new Map([[n, 2]]).values(), Own.from([1, 2, 3]),
  own, holes, inherited, named, moved, Object.freeze(plain()), (function* () { yield 2; yield n })(), plain(),
]
const found = []
for (let i = 0; i < all.length; i++) found.push(count(all[i]))
return found.join()`,
			"it is left early and entered again": `
const first = (a, wanted) => { for (const each of a) if (each === wanted) return each; return "none" }
const before = (a, stop) => { let turns = 0; for (const each of a) { if (each === stop) break; turns++ } return turns }
const pairs = (a) => { let same = 0; for (const one of a) for (const other of a) if (one === other) same++; return same }
const others = (a) => { let found = 0; for (const each of a) { if (each === 1) continue; found++ } return found }
const twice = (a) => { let found = 0; for (const each of a) if (each === 0) found++; for (const each of a) if (each === 0) found += 10; return found }
const a = Array.from({ length: n }, (_, i) => i % 3)
const now = [a, new Uint8Array(a), a.join("")][round]
return [first(a, 2), first(now, 7), before(a, 2), before(now, 2), pairs(a), pairs(now), others(a), others(now), twice(a), twice(now)]`,
		}),
		360_000,
	);

	test(
		"a missing element reads as the prototypes of its Array answer",
		agrees({
			"a loop that only reads takes the Array with its holes": `
const total = (a) => { let sum = 0; for (let i = 0; i < a.length; i++) sum += a[i] ?? 100; return sum }
const missing = (a) => { let count = 0; for (let i = 0; i < a.length; i++) if (a[i] === undefined) count++; return count }
const kinds = (a) => { let all = ""; for (const each of a) all += typeof each === "number" ? "n" : typeof each === "undefined" ? "u" : "o"; return all }
const copied = (a) => { const to = new Array(a.length).fill("kept"); for (let i = 0; i < a.length; i++) to[i] = a[i]; return Object.keys(to).length + ":" + to.join() }
const sparse = []
for (let i = 0; i < n; i += 2) sparse[i] = i
const removed = Array.from({ length: n + 3 }, (_, i) => i)
delete removed[1]; delete removed[n + 2]
const lists = [sparse, removed, [1, , 3], [, , ], [undefined, , null, , -0], new Array(n), Array.from({ length: n }, (_, i) => i)]
return lists.map((a) => [total(a), missing(a), kinds(a), copied(a)].join(" "))`,
			"a prototype with the index answers instead": `
const total = (a) => { let sum = 0; for (let i = 0; i < a.length; i++) sum += a[i] ?? 100; return sum }
const each = (a) => { let all = ""; for (const value of a) all += text(value) + ","; return all }
const read = (a, at) => a[at]
class Sub extends Array {}
Object.defineProperty(Sub.prototype, 1, { get() { seen.push("sub"); return 7 }, configurable: true })
const sub = new Sub(3); sub[0] = 1; sub[2] = 3
const inherits = [1, , 3]; Object.setPrototypeOf(inherits, { __proto__: Array.prototype, 1: 20 })
const fromArray = [1, , 3]; Object.setPrototypeOf(fromArray, [10, 20, 30])
const getter = [1, , 3]; Object.setPrototypeOf(getter, Object.create(Array.prototype, { 1: { get() { seen.push("got"); return 5 } } }))
const bare = [1, , 3]; Object.setPrototypeOf(bare, null)
const named = [1, , 3]; named.extra = 4
const closed = Object.freeze([1, , 3])
const lists = [sub, inherits, fromArray, getter, named, closed, [1, , 3]]
return [lists.map((a) => [total(a), each(a), read(a, 1), read(a, 3), 1 in a].join(" ")), total(bare), read(bare, 1)]`,
			"the Array gets its holes or its prototype between two loops": `
const total = (a) => { let sum = 0; for (let i = 0; i < a.length; i++) sum += a[i] ?? 100; return sum }
const last = (a) => { let found = "none"; for (const each of a) found = each; return found }
const a = Array.from({ length: n + 2 }, (_, i) => i)
const results = [total(a), last(a)]
delete a[1]
results.push(total(a), a[1])
a.length = n + 4
results.push(total(a), last(a), a[n + 3])
Object.setPrototypeOf(a, { __proto__: Array.prototype, 1: 50, get [n + 3]() { seen.push("end"); return 60 } })
results.push(total(a), last(a), a[1])
Object.setPrototypeOf(a, Array.prototype)
results.push(total(a), last(a), a[1])
a[1] = -1
results.push(total(a), a[1])
return results`,
			"a guess that elements are Numbers meets a hole": `
const total = (a) => { let sum = 0; for (let i = 0; i < a.length; i++) sum += a[i]; return sum }
const scaled = (a, by) => { let sum = 0; for (const each of a) if (each !== undefined) sum += each * by; return sum }
const a = Array.from({ length: n + 1 }, (_, i) => i + 0.5)
const results = [total(a), scaled(a, 2)]
delete a[n >> 1]
results.push(total(a), scaled(a, 2), scaled(a, round))
return results`,
			"a function that calls reads holes the same way": `
const note = (value) => { if (value === undefined) seen.push("none"); return value }
const all = (a) => { const found = []; for (let i = 0; i < a.length; i++) found.push(note(a[i])); return found.length }
const each = (a) => { let count = 0; for (const value of a) { note(value); count++ } return count }
const holey = [1, , 3, , ]
const inherits = [1, , 3]; Object.setPrototypeOf(inherits, { __proto__: Array.prototype, 1: "up" })
return [all(holey), each(holey), all(inherits), each(inherits), holey[1], holey[7], inherits[1], holey[round], [, "x"][round & 1]]`,
		}),
		360_000,
	);
});

/**
 * A case whose loops read fields of rows that `make` builds alike. The first call fills
 * the sites, so the later ones take the fast version.
 */
const rowsOf = (make: string, before = "") => `
${before}
const make = ${make}
const sum = (rows) => { let s = 0; for (const row of rows) s += row.left + row.right + row.kind; return s }
const picked = (rows, given) => { let s = 0; for (let i = 0; i < rows.length; i++) { const row = rows[i]; if (row.kind === given) s += row.left; else s -= row.right; if (i & 1) s += row.kind } return s }
const rows = Array.from({ length: n + 2 }, (_, i) => make(i))
return [sum(rows), sum(rows), picked(rows, 1), picked(rows, 1), sum(rows.slice(1)), picked(rows, round)]`;

/**
 * A case whose loops have taken their fast version for rows that are alike when `odd` is
 * put among them, at `at`. Whatever it is and does, the loops go on from it as they were.
 */
const oddRow = (odd: string, at = "(n + 3) >> 1") => `
const sum = (rows) => { let s = 0; for (const row of rows) s += row.left + row.right; return s }
const ones = (rows) => { let found = 0; for (let i = 0; i < rows.length; i++) { const row = rows[i]; if (row.kind === 1) found += 100; else if (row.kind === undefined) found++ } return found }
const attempt = (run) => { try { return run() } catch (error) { return [error.name, error.message] } }
const rows = Array.from({ length: n + 3 }, (_, i) => ({ left: i, right: i * 2, kind: 1 }))
const results = [sum(rows), sum(rows), ones(rows), ones(rows)]
rows[${at}] = ${odd}
results.push(attempt(() => sum(rows)), attempt(() => ones(rows)), attempt(() => sum(rows)), rows.length)
return results`;

describe.skipIf(!buildsNative)(
	"a loop that reads fields next to its fast version",
	() => {
		test(
			"a field is read where each kind of object keeps it",
			agrees({
				"an object literal": rowsOf("(i) => ({ left: i, right: i * 3, kind: i & 1 })"),
				"an instance of a class": rowsOf(
					"(i) => new Row(i)",
					"class Row { constructor(i) { this.left = i + 0.5; this.right = -i; this.kind = 1 } }",
				),
				"an object that outgrew its cell": rowsOf(
					'(i) => { const row = {}; for (let k = 0; k < 40; k++) row["p" + k] = k; row.left = i; row.right = 2; row.kind = i & 1; return row }',
				),
				"a function": rowsOf(
					"(i) => Object.assign(() => i, { left: i, right: 1, kind: 0 })",
				),
				"an Array": rowsOf("(i) => Object.assign([i], { left: i, right: 1, kind: 1 })"),
				"an object that can't change": rowsOf(
					"(i) => Object.freeze({ left: i, right: -0, kind: 1 })",
				),
				"an object without a prototype": rowsOf(
					"(i) => Object.assign(Object.create(null), { left: i, right: i, kind: 1 })",
				),
				"an object whose fields are no Numbers": rowsOf(
					'(i) => ({ left: "l" + i, right: i & 1 ? null : 10n, kind: i & 1 })',
				),
				"an object that has them through a getter or a prototype": rowsOf(
					'(i) => ({ __proto__: shared, get left() { seen.push("left " + i); return i }, kind: 1 })',
					"const shared = { right: 4 }",
				),
				"a value that is no object": rowsOf('(i) => [i, "text", true, 10n][i & 3]'),
			}),
			360_000,
		);

		test(
			"a row that is not like the others ends the fast version where it is",
			agrees({
				"its fields are in another order": oddRow("{ kind: 1, right: 5, left: 7 }"),
				"it lacks a field": oddRow("{ left: 7 }"),
				"it comes first": oddRow("{ kind: 1, right: 5, left: 7 }", "0"),
				"it comes last": oddRow("{ kind: 1, right: 5, left: 7 }", "n + 2"),
				"it outgrew its cell": oddRow(
					'(() => { const row = { left: 7, right: 5, kind: 1 }; for (let k = 0; k < 40; k++) row["p" + k] = k; return row })()',
				),
				"its field is a string": oddRow('{ left: "7", right: 5, kind: 1 }'),
				"its field converts by a call": oddRow(
					'{ left: { valueOf() { seen.push("valueOf"); return 7 } }, right: 5, kind: 1 }',
				),
				"its field is a getter": oddRow(
					'{ get left() { seen.push("left"); return 7 }, right: 5, kind: 1 }',
				),
				"its fields are on a prototype": oddRow(
					"Object.create({ left: 7, right: 5, kind: 1 })",
				),
				"it is a proxy": oddRow(
					"new Proxy({ left: 7, right: 5, kind: 1 }, { get(target, key) { seen.push(String(key)); return target[key] } })",
				),
				"it is null": oddRow("null"),
				"it is undefined": oddRow("undefined"),
				"it is a Number": oddRow("7"),
				"it is a string": oddRow('"text"'),
				"its getter takes the rows after it away": oddRow(
					'{ get left() { seen.push("cut"); rows.length = 2; return 7 }, right: 5, kind: 1 }',
					"1",
				),
				"its getter gives the rows another shape": oddRow(
					'{ get left() { seen.push("delete"); for (const row of rows) delete row.right; return 7 }, right: 5, kind: 1 }',
				),
				"its getter puts another row after it": oddRow(
					'{ get left() { seen.push("replace"); rows[rows.length - 1] = { right: 1000, left: 1, kind: 2 }; rows.push({ left: 1, right: 1 }); return 7 }, right: 5, kind: 1 }',
				),
			}),
			360_000,
		);

		test(
			"what a loop reads through is asked anew for every loop and every turn",
			agrees({
				"it changes between two loops": `
const scaled = (rows, given) => { let s = 0; for (let i = 0; i < rows.length; i++) s += rows[i].left * given.scale + given.offset; return s }
const attempt = (run) => { try { return run() } catch (error) { return [error.name, error.message] } }
const rows = Array.from({ length: n + 2 }, (_, i) => ({ left: i }))
const given = { scale: 2, offset: 1 }
const results = [scaled(rows, given), scaled(rows, given)]
given.scale = 0.5
results.push(scaled(rows, given))
given.extra = 1
results.push(scaled(rows, given))
delete given.offset
results.push(scaled(rows, given))
results.push(scaled(rows, { offset: 3, scale: 4 }), attempt(() => scaled(rows, null)), scaled(rows, "text"))
return results`,
				"a row is the object itself": `
const scaled = (rows, given) => { let s = 0; for (const row of rows) s += row.left * given.left + given.right; return s }
const rows = Array.from({ length: n + 2 }, (_, i) => ({ left: i, right: 1 }))
return [scaled(rows, rows[0]), scaled(rows, rows[1]), scaled(rows, rows[n + 1]), scaled(rows, { left: 2, right: 3 })]`,
				"its reads remember different shapes": `
const picked = (rows, given) => { let s = 0; for (let i = 0; i < rows.length; i++) { const row = rows[i]; if (row.kind === given) s += row.left; else s -= row.right } return s }
const rows = (make) => Array.from({ length: n + 2 }, (_, i) => make(i))
const lists = [rows((i) => ({ left: i, right: i * 2, kind: 1 })), rows((i) => ({ kind: 0, right: i * 2, left: i + 100 })), rows((i) => ({ kind: i & 1, right: i * 2, left: i + 100 }))]
return lists.map((list) => [picked(list, 1), picked(list, 1)].join(" "))`,
				"the Array of the rows has the field too": `
const scaled = (rows) => { let s = 0; for (let i = 0; i < rows.length; i++) s += rows[i].left * rows.scale; return s }
const rows = Object.assign(Array.from({ length: n + 2 }, (_, i) => ({ left: i })), { scale: 3 })
const results = [scaled(rows), scaled(rows)]
rows.scale = 0.5
results.push(scaled(rows))
delete rows.scale
results.push(scaled(rows), scaled(Array.from(rows)))
return results`,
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
				"a BigInt that one bitwise operator takes from another": `
const twice = (x) => { let y; for (let i = 0; i < 2; i++) y = ~~x; return typeof y + y }
const mixed = (x, by) => { let y = by, sum = 0; for (let i = 0; i < 3; i++) { y = ~(x ^ by) & y; sum += i / 2 } return typeof y + y + " " + sum }
return [twice(7n), twice(7), twice("7"), twice({ valueOf() { return 5n } }), mixed(5n, 3n), mixed(5, 3), mixed(n, 2.5)]`,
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
			"keys and elements that turn out to be no Numbers",
			agrees({
				"each type as a key to count at": `
const asks = (name, value) => ({ toString() { seen.push(name); return value } })
const count = (keys, counts) => {
  let i = 0
  try { for (i = 0; i < keys.length; i++) counts[keys[i]]++ } catch (error) { return [error.name, i, text(counts)] }
  return Object.entries(counts).map(([key, value]) => key + "=" + text(value)).join()
}
const add = (keys, counts) => { for (let i = 0; i < keys.length; i++) counts[keys[i]] = 5; return Object.entries(counts).map(([key, value]) => key + "=" + text(value)).join() }
const fresh = () => [0, 1.5, "2", 2147483647, -0, 7n]
return [
  count([0, 1, 3, 4, n % 5], fresh()), count([0, 2, 5, 2, 5], fresh()), add([1, asks("1", "1"), 1, asks("x", "x")], fresh()),
  count([0, -1, 0.5, 6, 6, 9], fresh()), count(["0", "length", undefined, null, 0], [1]), count([0, Symbol.iterator, 1], fresh()),
  count([0, 1], [Symbol("one")]), count([0], undefined)]`,
				"a key that is a counter on one turn and an object on the next": `
const count = (keys) => {
  const counts = new Uint8Array(4)
  for (let i = 0; i < keys.length; i++) { const x = keys[i]; if (x > 4) continue; const key = i ? x : 0; counts[key]++ }
  return counts.join()
}
// Node converts the key of an update twice.
const wary = () => { let asked = 0; return { valueOf() { return 1 }, toString() { if (++asked > 2) throw new Error("asked " + asked); return "1" } } }
return [count([0, 1, 1, 9, n % 4]), count([0, wary(), 2]), count([0, "2", wary()])]`,
				"an element that is read twice is missing": `
const most = (values) => { let m = 0; for (let i = 0; i < values.length; i++) if (values[i] > m) m = values[i]; return m }
const holes = [1, 5, , 3, , 9]
const results = [most([1, 5, 2]), most(holes)]
Object.setPrototypeOf(holes, Object.create(Array.prototype, { 2: { get() { seen.push("read"); return n + 7 } } }))
results.push(most(holes), most(["1", "10", "9"]), most([1n, 3n, 2]), most([NaN, 0.5, -0]), most([{ valueOf() { seen.push("compared"); return 4 } }, 2]))
return results`,
				"a field that is read twice asks every time": `
const most = (rows) => { let m = 0; for (const row of rows) if (row.kind > m) m = row.kind; return m }
let reads = 0
const row = (kind) => ({ kind, other: 1 })
const asked = { get kind() { reads++; return 20 + reads }, other: 1 }
return [most([row(1), row(n), row(3)]), most([row(1), asked, row(2), asked]), reads, most([row("5"), row(6), row("51")]), most([row(1), { other: 1 }, row(2)])]`,
				"a sort by insertion of what isn't all Numbers": `
const sorted = (values) => {
  const a = Array.from(values)
  for (let i = 1; i < a.length; i++) { const v = a[i]; let j = i - 1; while (j >= 0 && a[j] > v) { a[j + 1] = a[j]; j-- } a[j + 1] = v }
  return a.map(text).join()
}
const numbers = Array.from({ length: n + 3 }, (_, i) => (i * 7919) % 11)
return [sorted(numbers), sorted([3, 0.5, -0, NaN, 2, 1e10]), sorted([3, "10", 2, "9"]), sorted([5n, 2, 3n, 1]), sorted([2, undefined, 1]), sorted("cab")]`,
				"arrays whose kind only the run knows": `
const dot = (x, y, n) => { let s = 0; for (let i = 0; i < n; i++) s += x[i] * y[i]; return s }
const norm = (x) => { let s = 0; for (let i = 0; i < x.length; i++) s += x[i] * x[i]; return s }
const mixed = (x, y, a, n) => { for (let i = 0; i < n; i++) y[i] = y[i] * a + x[i]; return y.length + ":" + Array.from(y, text) }
const next = (x, y, n) => { for (let i = 0; i < n; i++) y[i] = x[i] + 1; return Array.from(y, text).join() }
const values = [0, 1, 0.5, -0, NaN, 200, -3, 4294967295, 65535.5, 1e300, 7]
const kinds = [Array, Float64Array, Float32Array, Float16Array, Int32Array, Uint32Array, Int16Array, Uint16Array, Int8Array, Uint8Array, Uint8ClampedArray]
const made = (kind, shift) => kind.from({ length: n + 3 }, (_, i) => values[(i + shift) % values.length])
return kinds.map((kind, at) => {
  const x = made(kind, round), y = made(kinds[(at + round * 4) % kinds.length], 3)
  return [kind.name, text(dot(x, y, n)), text(dot(x, y, n + 5)), text(norm(x)), mixed(x, y, 0.5, n), mixed(y, x, 2, n), next(x, y, n), next(x, y, n + 9), next(y, x, n)].join(" ")
})`,
				"arrays that lose their elements between two turns": `
const total = (x, y, at, act) => { let s = 0; for (let i = 0; i < y.length; i++) { if (i === at) act(); s += x[i] * 0.5; y[i] = y[i] * 0.5 + x[i] } return text(s) + " " + Array.from(y, text) }
const plain = () => {}
const acts = [(b) => b.transfer(), (b) => b.resize(8), (b) => b.resize(b.maxByteLength)]
return acts.map((act) => [Float64Array, Uint8Array, Int32Array].map((kind) => {
  const buffer = new ArrayBuffer((n + 2) * 8, { maxByteLength: (n + 4) * 8 })
  const x = new kind(buffer); for (let i = 0; i < x.length; i++) x[i] = i + 0.5
  const y = Array.from({ length: n + 2 }, (_, i) => i / 4)
  return [total(x, y, 0, plain), total(x, y, 2, () => act(buffer)), total(x, y, 0, plain), x.length].join(" ")
}))`,
				"a store at a key from the end and past it": `
const reversed = (from, to) => { for (let i = 0; i < from.length; i++) to[from.length - 1 - i] = from[i] * 3 - 1; return to.length + ":" + to.map(text) }
const x = Array.from({ length: n + 2 }, (_, i) => i)
return [reversed(x, Array.from(x)), reversed(x, []), reversed(x, [9]), reversed(["1", 2n], [0, 0].fill(1, n)), reversed([4, 5], Object.freeze([1, 2, 3]))]`,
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
				"the last bit where a double has no more integers": `
const up = (x) => (9007199254740992 + (x & 1)) | 0
const down = (x) => (-9007199254740992 - (x & 3)) | 0
const product = (x, y) => ((x >>> 0) * 2097152 + (y & 2097151) * 2) % 1000
return [up(n), up(n + 1), down(n), down(n + 1), down(n + 3), product(-1, n), product(-1, -1), product(-1, -n)]`,
				"fractions between integers": `
const values = Array.from({ length: n }, (_, i) => i % 3 === 1 ? i + 0.5 : i)
let sum = 0, index = 0
for (let i = 0; i < values.length; i++) { sum += values[i] * 2; index = (index + values[i]) % 7 }
return [sum, index, values[index]]`,
				"counters stay what they are once a sum is a fraction": `
const values = Array.from({ length: n + 2 }, (_, i) => i === 1 ? 0.5 : i)
const walk = (values, limit) => {
  let sum = 0, slot = 0, back = values.length, last = -1
  for (let i = 0; i < limit; i++) {
    sum += values[i]; slot = (slot * 3 + i) & 7; back = back - 1; last = i % 3 - slot
    for (let k = values.length - 1; k >= 0; k -= 2) sum -= values[k] * k
    if (i > 40) break
  }
  return [sum, slot, back, last].map(text).join()
}
return [walk(values, n), walk(values, values.length), walk(values, n + 0.5), walk(values, "3"), walk(values, 2 ** 33), walk([], n)]`,
				"counters that nothing limits pass the last int32 next to a fraction": `
const up = (values) => { let sum = 0, k = 2147483640; for (let i = 0; i < values.length; i++) { sum += values[i] * 3; k++ } return text(sum) + " " + k }
const down = (values) => { let sum = 0, k = -2147483640; for (const value of values) { sum += value * 3; k -= 2 } return text(sum) + " " + k }
const key = (values) => { let sum = 0, i = 2147483640; while (values[i - 2147483640] !== undefined) { sum += values[i - 2147483640] / 2; i++ } return text(sum) + " " + i }
const values = Array.from({ length: n + 9 }, (_, i) => i === 1 ? 0.5 : i)
return [values, new Float64Array(values), new Float32Array(values), values.map(String)].map((list) => [up(list), down(list), key(list)].join())`,
				"a sum that nothing reads, next to a counter": `
const items = Array.from({ length: 6 }, (_, i) => i * 0.25)
const scale = (items, factor) => { let sum = 0; for (let i = 0; i < items.length; i++) sum += items[i] * factor; return sum }
let rounds = 0
for (let round = 0; round < n; round++) { scale(items, round); rounds++ }
return [scale(items, 1.5), rounds]`,
				"counters that leave the int32s after a sum is a fraction": `
const count = (from, to, by) => { let sum = 0.5, turns = 0; for (let i = from; i < to; i += by) { sum += i; if (++turns === 9) return [i, sum] } return [turns, sum] }
const down = (from) => { let sum = 0, turns = 0; for (let i = from; turns < 5; i--) { sum += i / 2; turns++; if (turns === 5) return [i, sum] } }
return [count(2147483640, 2147483647, 1), count(2147483640, 4294967296, 1), count(2147483640, 1e10, 3), count(-3, n, 1), count(1, 1e300, 1e40), down(-2147483646), down(2)]`,
				"a sum that wrapped to a negative int32 is read after its loop": `
const unsigned = (turns) => { let sum = 0; for (let i = 0; i < 1000 * turns; i++) sum = (sum + i * 5000001) | 0; return sum >>> 0 }
const less = (turns) => { let sum = 0; for (let i = 0; i < 1000 * turns; i++) sum = (sum + i * 5000001) | 0; return sum - 2147483647 }
return [unsigned(n), less(n), unsigned(n + 1), less(n + 1), unsigned(n + 2), less(n + 2)]`,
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

/** A scanner whose loop runs code of the program for a `!`, and for whatever `like` asks. */
const SCANNER = `
const words = "ab cd\\nef! gh ".repeat(n + 1)
let each = () => {}
class Scanner {
  constructor(text, pos = 0) { this.text = text; this.pos = pos; this.lines = 0; this.state = { pos, last: 0 } }
  isBlank(unit) { return unit === 32 }
  words() {
    const start = this.pos
    while (this.pos < this.text.length) {
      const unit = this.text.charCodeAt(this.pos)
      if (unit === 10) this.lines++
      else if (unit === 33) each(this)
      else if (this.isBlank(unit) && this.lines > n) break
      this.pos++
    }
    return [start, text(this.pos), this.lines]
  }
  nested() {
    while (this.state.pos < this.text.length) {
      const unit = this.text.charCodeAt(this.state.pos)
      if (unit === 33) break
      this.state.last = unit
      ++this.state.pos
    }
    return [text(this.state.pos), this.state.last]
  }
}
const show = (scanner) => [scanner.words(), scanner.words(), scanner.nested(), scanner.nested(), Object.keys(scanner).join()]
const plain = show(new Scanner(words))
`;

describe.skipIf(!buildsNative)("a loop that scans with the fields of an object", () => {
	const scans = (cases: Readonly<Record<string, string>>) =>
		agrees(
			Object.fromEntries(
				Object.entries(cases).map(([name, source]) => [name, SCANNER + source]),
			),
		);

	test(
		"code that a turn runs finds the fields and changes them",
		scans({
			"it reads and moves on": `
each = (scanner) => { seen.push(scanner.pos, scanner.lines); scanner.pos += 2; scanner.lines = 0 }
return [plain, show(new Scanner(words))]`,
			"it throws": `
const scanner = new Scanner(words)
each = () => { throw new Error("at " + scanner.pos) }
try { scanner.words() } catch (error) { seen.push(error.message) }
return [scanner.pos, scanner.lines]`,
			"it gives the scanner another text, state and method": `
const scanner = new Scanner(words)
each = (it) => {
  it.text = it.text.slice(3); it.state = { pos: 1, last: it.pos }
  it.isBlank = (unit) => (seen.push(unit), unit === 97)
}
return [show(scanner), show(scanner)]`,
			"it puts another method on the prototype": `
const { isBlank } = Scanner.prototype
each = () => { Scanner.prototype.isBlank = (unit) => (seen.push(unit), unit === 97) }
const found = show(new Scanner(words))
Scanner.prototype.isBlank = isBlank
return [found, show(new Scanner(words))]`,
			"it puts an accessor in the place of the position": `
each = (it) => {
  let pos = it.pos
  Object.defineProperty(it, "pos", { get: () => pos, set: (next) => { seen.push(next); pos = next + 1 } })
}
return show(new Scanner(words))`,
		}),
		360_000,
	);

	test(
		"an object that is not like the others is read and stored as it says",
		scans({
			"it is frozen": `
const scanner = Object.freeze(new Scanner(words, 1))
return show(scanner)`,
			"its position can't be written": `
const scanner = new Scanner(words)
Object.defineProperty(scanner, "pos", { writable: false })
return show(scanner)`,
			"it is a Proxy": `
const log = (name) => (...rest) => { seen.push(name + " " + String(rest[1])); return Reflect[name](...rest) }
return Scanner.prototype.words.call(new Proxy(new Scanner("a b\\n!c", 1), { get: log("get"), set: log("set") }))`,
			"it has its fields in another order, or lacks one": `
const other = Object.setPrototypeOf({ lines: 1, pos: 2, text: words, state: { last: 1, pos: 3 } }, Scanner.prototype)
const without = new Scanner(words)
delete without.lines
const inherits = Object.create(new Scanner(words, 1))
return [show(other), show(without), show(inherits), show(Object.getPrototypeOf(inherits))]`,
			"its text is no string": `
const like = { length: 9, at: 0, charCodeAt(at) { seen.push(at); return at === 4 ? 10 : 33 } }
return [show(new Scanner(like)), show(new Scanner(Object(words)))]`,
		}),
		360_000,
	);

	test(
		"a position is what it was, whatever its kind",
		scans({
			"it has a fraction, is -0 or is no Number": `
return [0.5, -0, -1.5, NaN, "1", "x", null, undefined, true, 1n, words.length, Infinity, { valueOf: () => 1 }]
  .map((pos) => { try { return String(show(new Scanner(words, pos))) } catch (error) { return error.name } })`,
			"it outgrows an int32": `
class Counter {
  constructor(place, end, text) { this.place = place; this.end = end; this.turns = 0; this.text = text }
  run() { while (this.place < this.end) { this.turns += this.text.charCodeAt(this.place & 1); this.place++ } return [this.place, this.turns] }
}
const top = 2 ** 31
return [[top - 3, top + n], [-3, n], [2 ** 53 - 2, 2 ** 53], [0.5, n], [-0, n]].map(([at, end]) => new Counter(at, end, words).run())`,
		}),
		360_000,
	);

	test(
		"two names of one object give one field",
		scans({
			"an object that has itself in a field": `
class Pair {
  constructor(text) { this.text = text; this.place = 0; this.other = this }
  skip() {
    let sum = 0
    while (this.place < this.text.length) {
      sum += this.text.charCodeAt(this.place)
      this.place++
      if (this.other.place < this.other.text.length) this.other.place += 2
      sum += this.place
    }
    return [sum, this.place, this.other.place]
  }
}
const apart = new Pair(words)
apart.other = new Pair(words)
return [new Pair(words).skip(), apart.skip()]`,
			"a field that gets another object": `
class List {
  constructor(count) { this.node = undefined; this.left = count; this.sum = 0; for (let i = 0; i < count; i++) this.node = { next: this.node, value: i } }
  run() {
    while (this.node !== undefined) { this.sum += this.node.value | 0; this.node = this.node.next; this.left-- }
    return [this.sum, this.left]
  }
}
return [new List(n).run(), new List(3).run()]`,
		}),
		360_000,
	);
});

describe.skipIf(!buildsNative)("regional register homes", () => {
	test("keeps live state through nested exits, misses and generator resumption", () => {
		const loops = Object.fromEntries(
			[5, 23, 79].map((seed) => {
				const width = 12 + (seed % 5);
				const words = Array.from({ length: width }, (_, index) => `w${index}`);
				const initial = words.map((word, index) => `${word} = input[${index}] | 0`);
				const rotate = words
					.slice(0, -1)
					.map((word, index) => `${word} = ${words[index + 1]}`)
					.join("\n");
				const total = words.join(" + ");
				return [
					`seed ${seed}`,
					`
const seed = ${seed}
const typed = new Uint32Array(27)
for (let k = 0; k < typed.length; k++) typed[k] = (seed * (k + 3) * 991) ^ -k
const sparse = Array.from(typed)
Object.defineProperty(sparse, 3, {
  get() {
    seen.push("get");
    return { valueOf() { seen.push("coerce"); return -123 } }
  }
})
const stamp = { label: "seed " + seed }
const cold = (turn, item) => {
  seen.push(item.label, turn)
  if ((turn & 1) === 0) throw new RangeError(item.label)
  return turn / 3
}
function* step(input, turns, interrupt) {
  let ${initial.join(", ")}
  let double = seed / 7
  let mixed = stamp
  outer: for (let i = 0; i < turns; i++) {
    for (let j = 0; j < (i & 3) + 2; j++) {
      const key = (i * 3 + j + seed) & 31
      const next = (${words[0]} ^ ${words[3]} ^ (input[key] | 0) ^ j) | 0
      ${rotate}
      ${words.at(-1)} = next
      double += (next & 15) / 7
      if (interrupt !== 0 && key === (seed & 31)) {
        try {
          double += cold(i, mixed)
        } catch (error) {
          mixed = { label: error.name }
          if (interrupt === 2) break outer
        }
      }
      if ((next & 127) === seed) continue outer
    }
    if ((i & 3) === 1) {
      const received = yield [(${total}) | 0, double, mixed.label]
      if (received === 1) break
    }
  }
  return [(${total}) | 0, double, mixed.label]
}
const stream = step(round === 0 ? typed : sparse, n, round)
const output = []
for (let delivery = 0; ; delivery++) {
  const part = stream.next(round === 1 && delivery === 5 ? 1 : 0)
  output.push(part.value)
  if (part.done) break
}
return output`,
				];
			}),
		);
		return agreeWithNodeInBothRootModes(
			program(loops),
			[["0"], ["1"], ["20"], ["61"]],
			[["20"], ["61"]],
			stress,
			undefined,
			true,
		);
	}, 360_000);

	test("a field of an integer goes below the bits of a literal, and joins those that it meets", () => {
		const fields = [
			"x & 255",
			"(x >> 8) & 255",
			"(x >>> 24) & 127",
			"255 & x",
			"x & 0",
			"(x ^ y) & 15",
			"x & y & 255",
			"(y & x & 1023) & 127",
		];
		const literals = [256, 768, 16, 15, 1, 4096 + 7, 65280, 65536, -256, 0, -1, 2.5];
		const all = fields.flatMap((field) => [
			...literals.map((literal) => `${literal} | (${field})`),
			`(${field}) | 512`,
			`256 | (${field}) | y`,
			`y | (x | (1024 | (${field})))`,
		]);
		return agreeWithNodeInBothRootModes(
			`
const n = +process.argv[2]
function fill(out, words) {
  let sum = 0
  for (let i = 0; i < words.length; i++) {
    let x = words[i]
    const y = words[i ^ 1]
    ${all.map((each, index) => `out[${index}] = ${each}; sum = (sum + out[${index}]) | 0`).join("\n    ")}
    x = 256 | (x & 255); sum = (sum ^ x) | 0
    x = (x >> 4) & 15; x = 32 | (x & 7); sum = (sum + x) | 0
    words[i] = sum
  }
}
const out = new Int32Array(${all.length}), words = new Int32Array(8)
words.set([3, -7, 0x12345678, -1, 2 ** 31 - 1, -(2 ** 31), 255, 65535])
for (let k = 0; k < n; k++) { fill(out, words); console.log(out.join(), words.join()) }`,
			[["5"]],
			[["5"]],
			stress,
			undefined,
			true,
		);
	}, 360_000);

	test.each(["^", "|", "&"])(
		"a run of %s has all its operands, whichever is read first",
		(operator) => {
			const words = Array.from({ length: 14 }, (_, index) => `w${index}`);
			const mixed = (word: string) =>
				`((table[${word} >>> 28] + table[16 | ((${word} >> 8) & 15)]) ^ table[32 | (${word} & 15)])`;
			return agreeWithNodeInBothRootModes(
				`
const n = +process.argv[2]
function straight(table, keys, state) {
  let left = state[0], right = state[1]
  ${[1, 2, 3]
		.map(
			(key) => `right ${operator}= ${mixed("left")} ${operator} keys[${key}]
  left ${operator}= (${mixed("right")} ${operator} keys[${key + 1}]) ${operator} keys[${key + 2}]
  state[${key}] = left; state[${key + 3}] = right; left += ${key}`,
		)
		.join("\n  ")}
}
function rounds(table, keys, state) {
  let left = state[0], right = state[1]
  let ${words.map((word, index) => `${word} = keys[${index % 8}]`).join(", ")}
  for (let i = 0; i < 8; i++) {
    const next = right ${operator} (${mixed("left")} ${operator} keys[i]) ${operator} w3
    ${words.map((word, index) => `${word} = ${words[index + 1] ?? "next"}`).join("; ")}
    right = left ^ i
    left = (next + w5) | 0
  }
  state[0] = left; state[1] = right; state[7] = ${words.join(" ^ ")}
}
const table = new Int32Array(64), keys = new Int32Array(8), state = new Int32Array(8)
for (let k = 0; k < table.length; k++) table[k] = Math.imul(k + 5, 0x9e3779b1) ^ (k << 20)
for (const values of [[3, -7, 1 << 30, -1, 12345, 99, 8, 0], [2 ** 31 - 1, -(2 ** 31), 5.5, NaN, -0, 2 ** 32 + 9, -2, -3]]) {
  keys.set(values)
  state.set(values, 0)
  for (let k = 0; k < n; k++) {
    straight(table, keys, state)
    console.log(state.join())
    rounds(table, keys, state)
    console.log(state.join())
  }
}`,
				[["1"], ["9"]],
				[["9"]],
				stress,
				undefined,
				true,
			);
		},
		360_000,
	);

	test("preserves quotient bits and whole Numbers at integer range boundaries", () => {
		const bodies = Object.fromEntries(
			[3, 10, 19, 32, 53].map((shift) => [
				`shift ${shift}`,
				`
function positive(a, b, c) {
  const total = (a >>> 0) + (b >>> 0) + (c >>> 0)
  return [(total / 2 ** ${shift}) | 0, total | 0]
}
function negative(a, b) {
  const total = (a >>> 0) - (b >>> 0)
  return (total / 2 ** ${shift}) | 0
}
function boundary(a, b) {
  const total = (a >>> 0) * 2 ** 21 + (b >>> 0)
  const quotient = total / 2 ** ${shift}
  const zero = (a + b) / 2 ** ${shift}
  return [quotient, quotient | 0, text(zero)]
}
const edges = [-0, 0, -1, 0.5, -(2 ** 31), 2 ** 31 - 1, 2 ** 31,
  2 ** 32 - 1, 2 ** 32, 2 ** 53 - 1, 2 ** 53, 2 ** 53 + 2, -(2 ** 53)]
let random = (${shift} * (round + 1)) | 0
function word() {
  random ^= random << 13; random ^= random >>> 17; random ^= random << 5
  return random
}
const result = []
for (const a of edges) for (const b of edges)
  result.push([positive(a, b, word()), negative(a, b), boundary(a, b)])
for (let i = 0; i < n; i++) {
  const a = word(), b = word()
  result.push([positive(a, b, word()), negative(a, b), boundary(a, b)])
}
return JSON.stringify(result)`,
			]),
		);
		return agreeWithNodeInBothRootModes(
			program(bodies),
			[["0"], ["64"]],
			[["64"]],
			stress,
			undefined,
			true,
		);
	}, 360_000);
});
