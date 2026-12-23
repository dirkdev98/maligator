/**
 * Owner: H. Programs whose reads leave compiled code: `exits.test.ts` checks which of their
 * sites share the code for that, and the differential test that sharing it can't be told
 * from the output.
 */

const NAMES = ["a", "b", "c", "d", "e", "f"];

/** The six reads of `every` never find a value of their own. */
export const EVERY_SITE_MISSES = `
const n = +process.argv[2]
const log = []
let effects = 0
const caller = (error, depth) => /at (\\w+).*:(\\d+:\\d+)/.exec(error.stack.split("\\n")[depth]).slice(1).join(" ")
const churn = () => { let last; for (let i = 0; i < 12; i++) last = { i, list: [i] }; return last.list.length }
class Row {
  constructor(refused) { this.refused = refused }
  ${NAMES.map((name) => `get ${name}() { return this.miss("${name}") }`).join("\n  ")}
  miss(name) {
    churn()
    log.push(name + " " + ++effects + " " + caller(new Error(), 3))
    if (name === this.refused) throw new RangeError("no " + name)
    return { name, n }
  }
}
// Six sites with more live at each, none of which ever finds a value of its own.
function every(row, scale) {
  const own = { n }, size = scale * 1.5
  const a = row.a, half = size / 2, b = row.b, list = [own, a], c = row.c
  const d = row.d, text = "live " + scale, e = row.e, f = row.f
  return [a, b, c, d, e, f, own, size, half, list, text]
}
const lookups = (tag) => new Proxy({}, { get: (_, key) => { churn(); log.push(key + " " + ++effects); return tag + key } })
for (let round = 0; round < 3; round++)
  for (const row of [new Row(), lookups("proxy " + round), ...${JSON.stringify(NAMES)}.map((name) => new Row(name))])
    try { console.log(JSON.stringify(every(row, n + round))) } catch (error) { console.log(error.message, caller(error, 2), caller(error, 3)) }
console.log(log.join())`;

/** The reads of `read` and `guarded` miss never, every other time and always. */
export const MIXED_RATES = `
const n = +process.argv[2]
class Late { constructor(at) { this.at = at } get value() { if (this.at % 5 === 4) throw new RangeError("late " + this.at); return { got: this.at } } }
const hit = (at) => ({ value: { got: at } })
const miss = [
  (at) => new Late(at),
  (at) => Object.create({ value: { got: at } }),
  (at) => ({ ["other" + at]: 0, value: { got: at } }),
  (at) => new Proxy({}, { get: (_, key) => ({ got: at, key }) }),
]
function read(row, scale) { const own = { row }, size = scale * 1.5; const value = row.value; return [value.got, own.row === row, size, row.a, row.b, row.c, row.value.got] }
function guarded(row, scale) { const own = [scale]; try { own.push(row.value.got); own.push(row.a, row.b, row.value.got) } catch (error) { own.push(error.message) } return own }
for (const every of [Infinity, 2, 1]) {
  const lines = []
  for (let at = 0; at < 40; at++) {
    const row = at % every === every - 1 || every === 1 ? miss[(at >> 1) % miss.length](at) : hit(at)
    try { lines.push(read(row, n)) } catch (error) { lines.push(error.message, error.stack.split("\\n").slice(1, 3).map((line) => /at (.*) \\(.*:(\\d+:\\d+)/.exec(line).slice(1).join(" "))) }
    lines.push(guarded(row, n))
  }
  console.log(JSON.stringify(lines))
}`;
