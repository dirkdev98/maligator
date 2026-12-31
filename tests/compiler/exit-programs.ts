/**
 * Owner: H. Programs whose reads leave compiled code: `exits.test.ts` checks which of their
 * sites share the code for that, and the differential test that sharing it can't be told
 * from the output.
 */

/** The named reads of `every`. */
export const MISSED_READS = ["a", "b", "c", "d", "e", "f"];

/**
 * The six reads of `every` never find a value of their own. Their getters are defined where
 * the compiler doesn't see them, or it copies them into `every`.
 */
export const EVERY_SITE_MISSES = `
const n = +process.argv[2]
const log = []
let effects = 0
const caller = (error, depth) => /at (?:\\w+\\.)?(\\w+).*:(\\d+:\\d+)/.exec(error.stack.split("\\n")[depth]).slice(1).join(" ")
const churn = () => { let last; for (let i = 0; i < 12; i++) last = { i, list: [i] }; return last.list.length }
class Row {
  constructor(refused) { this.refused = refused }
  miss(name) {
    churn()
    log.push(name + " " + ++effects + " " + caller(new Error(), 3))
    if (name === this.refused) throw new RangeError("no " + name)
    return { name, n }
  }
}
for (const name of ${JSON.stringify(MISSED_READS)}) Object.defineProperty(Row.prototype, name, { get() { return this.miss(name) } })
// Six sites with more live at each, none of which ever finds a value of its own.
function every(row, scale) {
  const own = { n }, size = scale * 1.5
  const a = row.a, half = size / 2, b = row.b, list = [own, a], c = row.c
  const d = row.d, text = "live " + scale, e = row.e, f = row.f
  return [a, b, c, d, e, f, own, size, half, list, text]
}
const lookups = (tag) => new Proxy({}, { get: (_, key) => { churn(); log.push(key + " " + ++effects); return tag + key } })
for (let round = 0; round < 3; round++)
  for (const row of [new Row(), lookups("proxy " + round), ...${JSON.stringify(MISSED_READS)}.map((name) => new Row(name))])
    try { console.log(JSON.stringify(every(row, n + round))) } catch (error) { console.log(error.message, caller(error, 2), caller(error, 3)) }
console.log(log.join())`;

/** The named reads of `read` and of `guarded`, of which the last two are in the handler. */
export const MIXED_READS = {
	read: ["first", "got", "a", "b", "c", "last", "got"],
	guarded: ["push", "first", "got", "push", "a", "b", "c", "last", "got", "push", "name"],
} as const;

/**
 * Every read of `read` and `guarded` finds a value of its own, does so every other time and
 * never. A getter or a trap counts the reads that asked it, per site.
 */
export const MIXED_RATES = `
const n = +process.argv[2]
const SITES = ["first", "first.got", "a", "b", "c", "last", "last.got"]
const ROWS = 40
let runs = {}
const count = (site, value) => { runs[site] = (runs[site] ?? 0) + 1; return value }
const refuse = (site) => { throw new RangeError("no " + site) }
const hit = (at) => ({ first: { got: at }, a: "a" + at, b: at * 0.5, c: [at], last: { got: -at } })
const inner = (site, got, refused) => ({ get got() { return refused === site ? refuse(site) : count(site, got) } })
const valueOf = (site, at, refused) => {
  if (site === refused) refuse(site)
  return count(site, site === "first" || site === "last" ? inner(site + ".got", at, refused) : site + at)
}
class Asked {
  constructor(at, refused) { this.at = at; this.refused = refused }
}
for (const site of ["first", "a", "b", "c", "last"])
  Object.defineProperty(Asked.prototype, site, { get() { return valueOf(site, this.at, this.refused) } })
const asked = [(at) => new Asked(at), (at) => new Proxy({}, { get: (_, key) => valueOf(key, at) })]
const elsewhere = [(at) => Object.create(hit(at)), (at) => ({ ["other" + at]: 0, ...hit(at) })]
function read(row, scale) {
  const own = { row }, size = scale * 1.5
  const first = row.first
  return [first.got, own.row === row, size, row.a, row.b, row.c, row.last.got]
}
function guarded(row, scale) {
  const own = [scale]
  try { own.push(row.first.got); own.push(row.a, row.b, row.c, row.last.got) } catch (error) { own.push(error.name, trace(error)) }
  return own
}
const trace = (error) => error.stack.split("\\n").slice(1).flatMap((line) => /at (?:.* )?(read|guarded|attempt) .*:(\\d+:\\d+)/.exec(line)?.slice(1).join(" ") ?? [])
function attempt(run, row) { try { return run(row, n) } catch (error) { return [error.name, trace(error)] } }
const rates = [["none", asked, Infinity], ["half", asked, 2], ["all", asked, 1], ["half in another place", elsewhere, 2]]
for (const [rate, others, every] of rates)
  for (const run of [read, guarded]) {
    for (let at = 0; at < 20; at++) run(hit(at), n)
    runs = {}
    const lines = []
    for (let at = 0; at < ROWS; at++) lines.push(run(at % every === every - 1 ? others[(at >> 1) % 2](at) : hit(at), n))
    console.log(run.name, "asks a getter,", rate + ":", SITES.map((site) => site + " " + (runs[site] ?? 0) + "/" + ROWS).join(", "))
    console.log(JSON.stringify(lines))
    for (const site of SITES) console.log(rate, site, JSON.stringify(attempt(run, new Asked(0, site))))
    for (const row of [{ ...hit(1), first: undefined }, { ...hit(1), last: null }]) console.log(rate, JSON.stringify(attempt(run, row)))
    console.log(JSON.stringify(run(hit(n), n)))
  }`;

/** Generators that end while other requests wait, each of which runs a getter to settle. */
export const ENDS_WITH_REQUESTS = `
const n = +process.argv[2]
const asked = (name) => {
  const value = Promise.resolve(n)
  Object.defineProperty(value, "constructor", { get() { console.log(name, "asked in", where(name)); return Promise } })
  return value
}
const where = (name) => new Error().stack.split("\\n").slice(1).flatMap((line) => new RegExp("at (?:async )?" + name + " .*:(\\\\d+):\\\\d+").exec(line)?.[1] ?? []).join() || "no line of it"
const refuse = (text) => { throw new RangeError(text + n) }
async function* throwsAtOnce() { throw new RangeError("at once") }
async function* throwsLater() {
  await n
  if (n < 1e9) throw new RangeError("later")
  yield 1
  await 2
}
async function* calls() {
  await n
  const kept = [n]
  refuse("called ")
  yield kept
}
async function* rejects() {
  try { await n } finally {
    await Promise.reject(new RangeError("rejected"))
  }
}
async function* catches() {
  try { refuse("caught ") } catch (error) { await n; throw error }
}
async function* ends() {
  await n
}
for (const make of [throwsAtOnce, throwsLater, calls, rejects, catches, ends]) {
  const made = make(), first = made.next(), others = [made.return(asked(make.name)), made.return(asked(make.name)), made.next()]
  console.log(make.name, await first.catch((error) => error.name + " " + error.message + " at " + /:(\\d+:\\d+)/.exec(error.stack)[1]))
  console.log(JSON.stringify(await Promise.all(others)))
}`;
