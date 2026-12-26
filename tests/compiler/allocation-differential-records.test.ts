import { describe, test } from "vitest";
import { buildsNative } from "../poc/support.ts";
import {
	agreeWithNode,
	agreeWithNodeInBothRootModes,
	propertyQueries,
	setupAllocationTests,
} from "./allocation-testing.ts";

setupAllocationTests();

/** Every equality, presence test and `typeof` of values whose operations tell their kind. */
function operandTests(): Array<string> {
	const values = [
		...["undefined", "null", "({ a: 1 })", "[1]", "(() => 1)", "typeof n", "'object'"],
		...["+n", "0", "n > 1", "10n", "Symbol()"],
	];
	const answers = ["undefined", "object", "function", "string", "number", "boolean"];
	const tests = values.flatMap((value) => [
		`!${value}`,
		`(${value} ?? "none") === "none"`,
		`(${value} ? 1 : 2) === 1`,
		...[...answers, "bigint", "symbol", "none"].map(
			(answer) => `typeof ${value} === "${answer}"`,
		),
		...values.flatMap((other) =>
			["==", "!=", "===", "!=="].map((operator) => `${value} ${operator} ${other}`),
		),
	]);
	return tests.map((test, at) => `seen.push(((n) => ${test})(n) ? ${at % 10} : "-")`);
}

const LONG = Array.from(
	{ length: 90 },
	(_, at) => `pad = (pad * ${at + 3} + x) | 0`,
).join("; ");

describe.skipIf(!buildsNative)("records only their own function observes", () => {
	const stress = { MAL_GC_STRESS: "1", MAL_GC_VERIFY: "1" };
	const prelude = `
const n = +process.argv[2];
let log = [];
const step = (name, value) => { log.push(name); if (value === "throw") throw new Error(name); return value };
const show = (...values) => { console.log(...values, log.join()); log = [] };`;

	test.each<[name: string, source: string]>([
		[
			"an update runs both initializers and its value in order",
			`
function updated(a, b) { const p = { start: 0, end: a() }; p.end = b(); return p.end }
function renamed(first, next) { const cell = { end: first(), size: first() }; cell.size += next(); return cell.end + ":" + cell.size-- + ":" + cell.size }
show(updated(() => step("a", 1), () => step("b", n)), renamed(() => step("c", n), () => step("d", "2")))`,
		],
		[
			"a join runs one arm, whose other fields still take effect",
			`
function joined(flag, a, b) { const p = flag ? { end: a() } : { end: b() }; return p.end }
function wider(flag) { const p = flag ? { end: step("x", 1), size: step("y", 2) } : { size: step("z", n), end: "s", size: step("again", 4) }; return p.size + p.end }
show(joined(n > 1, () => step("a", 1), () => step("b", 2)), joined(n < 1, () => step("a", 1), () => step("b", 2)), wider(n > 1), wider(false))`,
		],
		[
			"a handler sees the fields as the throw left them",
			`
function caught(values) { const p = { at: 0, seen: "none" }; try { for (const value of values) { p.at++; p.seen = step("v" + p.at, value); p.at += 10 } } catch (error) { return [error.message, p.at, p.seen] } finally { step("f" + p.at) } return [p.at, p.seen] }
function kept(act) { const p = { at: 0 }; try { act(0); p.at = 1; act(1); p.at = 2; act(2) } catch { return p.at } return 9 }
const until = (last) => (at) => step("k" + at, at === last ? "throw" : at);
show(caught([n, "throw", 3]), caught([1, 2]), caught([]), kept(until(0)), kept(until(1)), kept(until(2)), kept(until(n)))`,
		],
		[
			"loops update, replace and exchange records",
			`
function count(limit) { const p = { n: 0, last: "none" }; while (p.n < limit) { p.last = p.n; p.n++; if (p.n === 3) continue; if (p.n > 5) break } return [p.n, p.last] }
function replace(limit) { let p = { n: 0, text: "" }; while (p.n < limit && p.n < 9) p = { text: p.text + p.n, n: p.n + 2 }; return p }
function text(limit) { const { n: end, text: all } = replace(limit); let p = { n: 0, text: "" }; while (p.n < limit && p.n < 9) p = { text: p.text + p.n, n: p.n + 2 }; return [end, all, p.n, p.text] }
function exchange(rounds) { let a = { n: 0 }, b = { n: 100 }; for (let i = 0; i < rounds && i < 9; i++) { const t = a; a = b; b = t; a.n++ } return a.n + "/" + b.n }
function least(limit) { const p = { n: 0, last: "none" }; while (p.n < limit) { p.last = p.n; p.n++; if (p.n > 5) break } return [p.n, p.last] }
function inner(limit) { const p = { n: 0 }; let turns = 0; while (step("n" + p.n, p.n < limit && p.n < 9)) for (;;) { if (++turns % 3 === 0) break; p.n++ } return p.n + "/" + turns }
show(count(n), text(n), exchange(n), exchange(2), least(n), inner(n))`,
		],
		[
			"loops keep a record in some rounds and replace or write it in others",
			`
function skip(limit) { let p = { n: 0 }; let i = 0; while (i < limit && i < 9) { i++; if (i & 1) continue; p = { n: p.n + i } } return p.n }
function wrote(limit) { let p = { n: 0, last: "none" }; let i = 0; while (i < limit && i < 9) { i++; if (i % 3 === 1) { p.n += i; continue } if (i % 3 === 2) { p.last = i; continue } p = { last: p.last + "/" + i, n: p.n * 2 } } return p.n + ":" + p.last }
function traded(limit) { let p = { n: 0 }, q = { n: 100 }; let i = 0; while (i < limit && i < 9) { i++; if (i & 1) continue; if (i & 2) { const t = p; p = q; q = t; continue } p.n++; q = { n: q.n + p.n } } return p.n + "," + q.n }
function again(limit) { let p = { n: 1 }; a: for (;;) { for (let i = 0; i < limit && i < 9; i++) { if (i === 2) continue; if (step("at" + p.n, p.n) > 20) break a; if (i === 3) { p = { n: p.n * 2 }; continue a } p.n++ } return p.n } return -p.n }
function thrown(limit) { let p = { n: 0 }; let i = 0; while (i < limit && i < 9) { i++; try { if (i & 1) continue; if (i === 4) throw p; p = { n: p.n + i } } catch (error) { p.n = error.n + 50 } } return p.n }
for (const limit of [n, 2, 5]) show(skip(limit), wrote(limit), traded(limit), again(limit), thrown(limit))`,
		],
		[
			"a record stays one object under two names, in another object, for a caller and in a comparison",
			`
function names(flag) { const a = { n: 0 }; let p = { n: 1 }; if (flag) p = a; p.n = 7; return a.n }
function twice(flag) { const a = { n: 0 }; let p = { n: 1 }, q = { n: 2 }; if (flag) { p = a; q = a } p.n = 7; return q.n + "," + (p === q) }
function handed(use) { const p = { n: 1 }; use(p); p.n += 1; return p.n }
function nested(value) { const p = { n: 0 }, q = { p: null }; q.p = p; p.n = value; const { ...copy } = p; p.n = "after"; return [q, copy] }
function shared(flag, use) { const q = { n: 0 }; use(q); let p = { n: 1 }; if (flag) p = q; p.n += 2; return p.n + ":" + q.n }
show(nested(n), shared(true, (q) => { q.n = n }), shared(false, (q) => { q.n = n })); show(names(true), names(false), twice(true), twice(false), handed((p) => { p.n = n }), handed((p) => { Object.defineProperty(p, "n", { get: () => step("get", 5), set() { step("set") } }) }))`,
		],
		[
			"small functions read, write and make the records of their callers",
			`
function width(p) { return p.end - p.start }
function span(start, end) { return { end, start } }
function either(a, b) { if (a > b) return { start: b, end: a, turned: "yes" }; return { start: a, end: b, turned: "no" } }
function update(p, enabled, y) { if (enabled) p.x = y }
function climb(p) { for (let i = 0; i < 3 && p.at < 9; i++) { p.at++; p.steps += p.at } }
const passed = (a, b) => width(span(a, b))
const picked = (flag, a, b) => width(flag ? { start: a, end: b } : { start: b, end: a, more: [a] })
const ordered = (a, b) => { const p = either(a, b); return width(p) + p.turned }
const updated = (enabled, y) => { const p = { x: "first" }; update(p, enabled, y); return p.x }
const climbed = (rounds) => { const p = { at: 0, steps: "" }; for (let i = 0; i < rounds && i < 4; i++) climb(p); return p.steps + "/" + p.at }
const once = (value) => width({ start: { valueOf: () => step("start", 1) }, end: { valueOf: () => step("end", value) } })
show(passed(n, 9), picked(n > 1, n, 9), picked(false, n, 9), ordered(n, 3), ordered(3, n), updated(true, n), updated(false, n), climbed(n), once(n))`,
		],
		[
			"small functions keep the records of their callers, replace a field or throw between two",
			`
const kept = []
function keep(p) { kept.push(p); return p.x }
function set(p, x) { p.x = x; return p }
function move(p, q) { p.x = 1; return q.x }
function fill(p, value) { p.x = value; step("fill", value); p.y = value }
const later = () => { for (const p of kept) p.x += "!" }
const seen = (x) => { const p = { x, y: 0 }; const first = keep(p); p.y = first; later(); return p.x }
const same = (x) => { const p = { x }; return set(p, 1) === p && set({ x }, 2).x + move(p, p) + move({ x: 5 }, p) }
const failed = (value) => { const p = { x: "x", y: "y" }; try { fill(p, 1); fill(p, value) } catch (error) { p.y += error.message } return p.x + p.y }
show(seen(n), seen("s"), same(n), failed("throw"), failed(n), JSON.stringify(kept), kept[0] === kept[1])`,
		],
		[
			"records in records, and what only code that never runs observes",
			`
const DEBUG = false
const tree = (a) => { const p = { left: { v: a }, right: { v: 1 } }; const q = p.left; q.v += 1; p.right.v = p.left.v; return p.right.v + ":" + (p.left === q) }
const swapped = (a) => { const p = { in: { v: a } }, old = p.in; p.in = { v: "new" }; old.v = "old"; return p.in.v + old.v }
const shared = (a) => { const o = { v: 0 }, p = { x: o, y: o }; p.x.v = a; if (DEBUG) step(p); return p.y.v }
const looped = (rounds) => { const p = { at: { n: 0 }, all: "" }; while (p.at.n < rounds && p.at.n < 5) { p.at.n++; p.all += p.at.n; if (DEBUG) step(p.at) } return p.all }
const handled = (value) => { const p = { v: 0 }; try { p.v = 1; step("h", value); p.v = 2; if (DEBUG) step(p) } catch { return "caught " + p.v } return p.v }
const given = (value) => { const p = { in: { v: value } }; ((o) => { o.in.v = o; o.in = { v: 2 } })(p); return p.in.v }
show(tree(n), swapped(n), shared(n), looped(n), handled(n), handled("throw"), given(n))`,
		],
		[
			"a record from the only arm that a settled branch leaves",
			`
const settled = (a, b) => {
	let text = ""
	${Array.from({ length: 24 }, (_, at) => `text += a * ${at} + b`).join("; ")}
	const spare = { x: b, y: b }
	const p = true ? { x: a, y: b } : spare
	try { p.x -= b; step(p.y) } catch { p.x = "caught" }
	return [text, p.x, p.y, spare.x].join()
}
show(settled(n, 5), settled(0, "s"))`,
		],
		[
			"an object that one path needs has the fields as they are there, and stays the one that is used",
			`
let saved
const use = (x, y, debug, observe) => { const p = { x }; p.x = y; if (debug) return observe(p); return p.x }
const length = (first, second, observe) => { const p = { start: first(), end: second() }; if (observe) observe(p); return p.end - p.start }
const from = (end, observe) => { const p = { start: 2, end }; if (observe) observe(p); return p.end - p.start }
const accessor = (p) => { saved = p; Object.defineProperty(p, "end", { get() { p.start = 4; return step("get", 10) } }) }
const lazy = () => ({ valueOf() { if (saved) saved.start = 4; return step("valueOf", 10) } })
const twice = (a, b, see) => { const p = { a, b }; if (a) see(p); p.a = 7; if (b) see(p); return p.a + p.b }
const chosen = (a, see) => { const p = { a }, q = { a: 1 }; const r = a ? p : q; if (a) see(p); p.a += 1; return r.a + ":" + q.a + (r === p) }
const mine = (x, see) => { const p = { x, me: null }; if (x) { p.me = p; see(p) } return p.x }
const own = []
const keep = (p) => { own.push(p); for (const key of Object.keys(p)) if (typeof p[key] === "number") p[key] += 100 }
let sum = (p) => p.x + p.y
const guarded = (x, flag) => { const p = { x, y: 1 }; if (flag) return sum(p) + p.x; return p.x }
show(guarded(n, false), guarded(n, true)); sum = (p) => { p.x += "!"; return p.y }; show(guarded(n, false), guarded(n, true))
show(use(1, n, false), use(1, n, true, (p) => JSON.stringify(p)), length(() => step("a", n), () => step("b", 9)))
show(length(() => step("a", n), () => step("b", 9), (p) => { step("see", 0); p.start = 1 }), from(5), from(5, accessor), saved.start)
show(from(lazy(), (p) => { saved = p }), saved.start); saved = undefined; show(from(lazy()))
show(twice(0, 0, keep), twice(n, 0, keep), twice(0, n, keep), twice(n, n, keep), own.length, own.at(-1) === own.at(-2), JSON.stringify(own))
show(chosen(n, keep), chosen(0, keep), mine(0, keep), mine(n, keep), own.at(-1).me === own.at(-1))
try { show(twice(n, 1, Object.freeze)) } catch (error) { show(error.name) }`,
		],
		[
			"an object that one path needs, in loops, handlers and suspensions",
			`
const seen = []
const see = (p) => { seen.push(p); for (const key of Object.keys(p)) if (typeof p[key] === "number") p[key] += 10; if (seen.length % 4 === 3) step("throw", "throw") }
const attempt = (run) => { try { return run() } catch (error) { return "threw " + (error.message ?? JSON.stringify(error)) } }
const loop = (rounds, at) => { const p = { sum: 0, last: -1 }; for (let i = 0; i < rounds; i++) { p.sum += i; p.last = i; if (i === at) see(p) } return p.sum + p.last }
const each = (rounds, every) => { let sum = 0; for (let i = 0; i < rounds; i++) { const p = { i, twice: i * 2 }; if (i % every === 1) see(p); sum += p.twice + p.i } return sum }
const caught = (x) => { const p = { x, y: 0 }; try { if (x > 1) see(p); p.y = 3 } catch (error) { p.y = error.message } return p.x + ":" + p.y }
const handed = (x, first, second) => { const p = { x }; let q = p; try { q = first(); second() } catch { return q } return p.x }
const thrown = (x) => { const p = { x, y: 1 }; if (x > 5) throw p; if (x > 3) { try { see(p) } finally { p.y = 9 } } return p.y + p.x }
const pair = (x) => { const p = { x }, q = { one: 1, y: x }; if (x) ((...all) => all.forEach(see))(p, q, p); return p.x + q.y + q.one }
function* turns(x) { const p = { x, n: 0 }; p.n++; if (x > 1) yield p; p.n++; yield p.n; return p.x }
const slow = async (x) => { const p = { x, n: 0 }; p.n++; if (x > 1) await see(p); p.n++; return p.n + p.x }
for (let round = 0; round < 3; round++) {
	show(...[-1, 0, 3].map((at) => attempt(() => loop(5, at))), attempt(() => each(5, 2)), attempt(() => each(5, 9)))
	show(...[0, 2, 4, n].flatMap((x) => [caught(x), attempt(() => thrown(x)), attempt(() => pair(x)), attempt(() => JSON.stringify([...turns(x)]))]))
}
show(handed(n, () => { throw 1 }, see).x, handed(n, () => ({ x: "other" }), () => { throw 1 }).x, handed(n, () => 1, () => 1))
show(JSON.stringify(seen))
Promise.all([0, 2, n].map((x) => slow(x).catch((error) => error.message))).then((all) => show(...all, JSON.stringify(seen.at(-1))))`,
		],
		[
			"an object that one path needs, in functions long enough for tests of whether it is there",
			`
const seen = []
const see = (p, ...rest) => { seen.push(p); for (const key of Object.keys(p)) if (typeof p[key] === "number") p[key] += 10; if (seen.length % 5 === 4) step("throw", "throw"); return rest.length }
const attempt = (run) => { try { return run() } catch (error) { return "threw " + error.message } }
const joined = (x, y) => { let pad = x; ${LONG}; const p = { a: x, b: y }, q = { a: 2, b: pad }; const r = x > 1 ? p : q; return [q.b, p.a, r.b, r === p].join() }
const chosen = (x, y) => { let pad = x; ${LONG}; const p = { a: 2, b: pad }; p.a = p.a; const by = pad * (p.a ? y : 2); const q = { a: by, b: y }; const r = x > 1 ? q : p; return [p.a, p.b, q.a, r.b].join() }
const compared = (x, other) => { let pad = x; ${LONG}; const p = { x, y: pad }; let same = "none"; try { if (x > 1) { same = p === other; see(other, same) } } catch { return same + ":" + p.y } return same + ":" + p.x }
const counted = (x) => { let pad = x; ${LONG}; const p = { x, n: 0 }; let at = "start"; try { if (x > 1) { at = "first"; see(p); at = "second"; see(p, p.n) } p.n++ } catch { return at + p.n + p.x } return at + p.n + pad }
const nested = (x, y) => { let pad = x; ${LONG}; const q = { x, y: pad }; if (x > 1) { const p = { q, n: 1, z: 2 }; if (y) see(p); return (p.q === q) + ":" + p.n + p.z } return q.y }
const looped = (x, at) => { let pad = x; ${LONG}; const p = { sum: 0, last: -1 }; let i = 0; do { p.sum += i; p.last = i + pad; if (i === at) see(p) } while (++i < 5); return p.sum + ":" + p.last }
const spun = (x) => { let pad = x; ${LONG}; const p = { n: 0, m: pad }; if (x > 1) see(p); while (p.n < 25) p.n += 7; return p.n + ":" + p.m }
const written = (x, y) => { let pad = x; ${LONG}; const p = { a: x, b: y }; let t; if (x > 1) { see(p); t = p.a } else t = "small"; p.b = t; p.a = p.b; return p.a + ":" + p.b + pad }
const guarded = (x) => { let pad = x; ${LONG}; const p = { x, y: pad }; if (x > 1) see(p); try { p.x = step("in", x); p.y = step("on", x > 5 ? "throw" : x) } catch { p.x += "!" } return p.x + ":" + p.y }
const deny = (p) => { Object.defineProperty(p, "x", { get() { throw new Error("denied") } }) }
const early = (x) => { let pad = x; ${LONG}; const p = { x, y: pad }; try { if (x > 1) deny(p); return p.x + p.y } catch (error) { return error.message } }
const last = (x) => { let pad = x; ${LONG}; const p = { n: 0 }; let q = { n: pad }; do { p.n += 7; if (p.n > 12) see(p); q.n++; if (x > 1) q = p } while (p.n < 30); return p.n + ":" + q.n }
for (let round = 0; round < 3; round++) for (const x of [0, 2, n]) {
	show(joined(x, "y"), chosen(x, "y"), attempt(() => compared(x, { x: 5 })), attempt(() => counted(x)), attempt(() => nested(x, true)), nested(x, false))
	show(early(x), attempt(() => last(x)), attempt(() => looped(x, 2)), looped(x, 9), attempt(() => spun(x)), attempt(() => written(x, 3)), attempt(() => guarded(x)))
}
show(JSON.stringify(seen))`,
		],
		[
			"functions that stay calls get the fields of records in their place",
			`
function area(o, k) { let t = 0; for (let i = 0; i < k; i++) t += (o.right - o.left) * (i & 3) - (o.bottom - o.top) + (t % 7) - (t >> 2); return t + o.left + o.top * 3 }
function outer(o, k) { let s = 0; for (let i = 0; i < 3; i++) s += area(o, k + i) - area({ left: i, right: k, top: s, bottom: o.left }, i + 2); return s }
function walk(p, k) { if (k < 1) return p.x + p.y; let s = walk(p, k - 1) + p.x * k; for (let i = 0; i < 2; i++) s ^= p.y + i; return s }
function add(p, q) { let x = p.x + q.x, y = p.y + q.y; for (let i = 0; i < 3; i++) { x = (x * 3 + i) | 0; y = (y * 5 - i) | 0 } return { x, y } }
function option({ a = 1, b } = {}) { let s = a; for (let i = 0; i < 5; i++) s = (s * 7 + b) | 0; return s }
function asked(o) { let s = 0; for (let i = 0; i < 5; i++) s += i * n; if (o == null || typeof o !== "object") return s; return s + (o ? o.a : "none") }
const joined = (flag) => area(flag ? { left: n, right: 9, top: 2, bottom: 5 } : { bottom: 5, top: n, right: 1, left: 3, more: [n] }, 4)
const looped = () => { const o = { left: 1, right: 2, top: 3, bottom: 4 }; let s = ""; for (let i = 0; i < 4; i++) { o.left = i; o.right += n; s += area(o, i + 2) + " " } return s }
const added = () => { const r = add({ x: n, y: 2 }, { x: 5, y: n }); return r.x - r.y }
show(outer({ left: n, right: 9, top: 2, bottom: 5 }, 7), walk({ x: n, y: 4 }, 5), joined(n > 1), joined(false), looped(), added(), JSON.stringify(add({ x: n, y: 2 }, { x: 5, y: n })))
show(option({ a: undefined, b: n }), option({ a: 5, b: n }), option(), asked({ a: n }), asked(null), asked(n))
const seen = new Proxy({ left: 1, right: { valueOf: () => step("right", 5) }, top: 2, bottom: n }, { get: (o, k) => step(k, o[k]) })
show(area(seen, 2))
let conversions = 0
const failing = { valueOf() { conversions++; throw new Error("no " + conversions) } }
for (let i = 0; i < 2; i++) try { area({ left: failing, right: 1, top: failing, bottom: 1 }, 3) } catch (error) { show(error.message, conversions) }`,
		],
		[
			"fields that travel as Numbers, from inputs of any kind",
			`
const attempt = (run) => { try { return run() } catch (error) { return error.name } }
const noisy = (name, value) => ({ valueOf() { return step(name, value) } })
const inputs = [0, -0, 1.5, -7, 2147483647, NaN, Infinity, "12", "pear", null, undefined, true, 5n, Symbol.iterator, [3], n]
function area(o, k) { let t = 0; for (let i = 0; i < k; i++) t += (o.right - o.left) * (i & 3) - (t % 7) - (t >> 2); return t + o.left * 3 }
function span(o, k) { let t = 0; for (let i = 0; i < k; i++) t += (o.right - o.left) * (i & 3) - i; return t + o.left * 3 }
function inverse(o) { let t = 1; for (let i = 0; i < 4; i++) t = t * 3 - i * t; return t / o.x + ":" + t / o.y }
function least(o) { let t = 0; for (let i = 0; i < 4; i++) t += i * o.x; return t > 9 ? o.y : o.x }
function twice(o) { let t = 0; for (let i = 0; i < 4; i++) t += i * t; return area(o, 4) + area(o, 5) + t }
function sum(p, k) { if (k < 1) return p.x * p.y; let t = 0; for (let i = 0; i < 4; i++) t = (t * 3 + i * k) | 0; return sum(p, k - 1) + p.x * t }
function walk(p) { if (p.x < 0) return 1 + walk(p.next); let t = 0; for (let i = 0; i < 9; i++) t = (t * 3 + i * p.x) | 0; return p.x }
const both = (a, b) => area({ left: +a, right: b | 0 }, 3) - 1
const mixed = (a, b) => span({ left: a, right: +b }, 3)
const joined = (a, b) => twice(a ? { left: +a, right: 1 } : { right: 2, left: +b }) - 1
const updated = (a, b) => { const p = { x: +a, y: b | 0 }; if (p.y) p.x = p.y * p.x; else p.y = -p.x; return inverse(p) }
const replaced = (a, b) => { const p = { x: +a, y: 1 }; if (b) p.y = b; return inverse(p) }
const chosen = (a, b) => 1 / least({ x: +a, y: +b })
const chain = (a, b) => sum({ x: a | 0, y: +b }, 3) - 1
const walked = (a, b) => walk({ x: a | 0, next: { x: b } })
for (const use of [both, mixed, joined, updated, replaced, chosen, chain, walked]) for (const a of inputs) show(...inputs.map((b) => attempt(() => use(a, b))))
for (const use of [both, mixed, joined, updated, replaced, chosen, chain, walked]) show(attempt(() => use(noisy("a", 3), noisy("b", 4))), attempt(() => use(noisy("c", "throw"), noisy("d", 1))), attempt(() => use(noisy("e", 0), noisy("f", "throw"))))`,
		],
		[
			"what a call left in a field decides the operation on it",
			`
const inputs = [n, "a", 41, null, undefined]
let last
function put(p, key, value) { p[key] = value }
function keep(p) { last = p }
function read(p) { return p.x }
function both(p, q) { return p.x + q.x }
function bump(p) { p.x += 1; return p.x }
const attempt = (act) => { try { return act() } catch (error) { return error.message } }
const add = (v) => { const p = { x: 1 }; put(p, "x", v); try { return read(p) + 1 } catch { return "caught" } }
const under = (v) => { const p = { x: 1 }; put(p, "x", v); try { return read(p) < 5 } catch { return "caught" } }
const kept = (v) => { const p = { x: 1 }; keep(p); last.x = v; try { return read(p) - 1 } catch { return "caught" } }
const beside = (v) => { const p = { x: 1 }, q = { x: 2 }; put(q, "x", v); try { return both(p, q) + 1 } catch { return "caught" } }
const twice = (v) => { const p = { x: 1 }; put(p, "x", v); try { return bump(p) + read(p) } catch { return "caught" } }
const filled = (v = 3) => { const p = { x: 1 }; put(p, "x", v); try { return read(p) + 1 } catch { return "caught" } }
const numbers = () => { const p = { x: +n }; try { return read(p) + 1 } catch { return "caught" } }
for (const use of [add, under, kept, beside, twice, filled, numbers]) for (const order of [inputs, inputs.toReversed()]) {
	show(...order.map((v) => attempt(() => use(v))))
	let calls = 0; show(use({ valueOf() { calls++; return 4 } }), calls)
}`,
		],
		[
			"tests that the kind of an operand answers",
			`
const seen = []
${operandTests().join("\n")}
show(seen.join(""), n)`,
		],
		[
			"functions that observe the object of a record get it",
			`
let last
function save(o) { let s = 0; for (let i = 0; i < 4; i++) s += o.v * i; last = o; return s }
function mutate(o) { for (let i = 0; i < 4; i++) o.v = (o.v * 3 + i) | 0; o.w = o.v ^ 5 }
function same(o, p) { let s = o.v; for (let i = 0; i < 6; i++) s = (s * 5 + p.v) | 0; return o === p ? s : -s }
function vector(o) { let s = o.v; for (let i = 0; i < 6; i++) s = (s * 5 + i) | 0; arguments[0].v = 1; return s + o.v + arguments.length }
function caught(o) { let s = o.v; for (let i = 0; i < 6; i++) s = (s * 5 + i) | 0; return () => o.v++ + s }
const saved = () => { const o = { v: n }; const s = save(o); o.v = 77; return [s, last.v, last === o] }
const mutated = () => { const o = { v: n, w: 0 }; mutate(o); return o.v + o.w }
const compared = () => { const o = { v: n }; return [same(o, o), same(o, { v: n })] }
const counted = () => { const o = { v: n }; const next = caught(o); next(); return [next(), o.v] }
show(saved(), mutated(), compared(), vector({ v: n }), counted())`,
		],
		[
			"a name of the record on another one hands on the record itself",
			`
const plain = (out, x) => { const p = { x }, h = { p }; out.x = h.p }
const nested = (out, x) => { const p = { x }, h = { q: { p } }; out.x = h.q.p }
const written = (out, x) => { const p = { x }, h = { p }; h.p.x = [x]; out.x = h.p; return p.x }
const computed = (out, key, x) => { const p = { x }, h = { p }; out[key] = h.p; return p.x }
const later = (out, x) => { const p = { x }, h = { p }; out.x = h.p; out.x.x = "late"; return p.x }
const own = (x) => { const p = { x, self: 0 }, h = { p }; p.self = h.p; return p.self === p && p.self.x }
const thrown = (x) => { const p = { x }, h = { p }; try { throw h.p } catch (e) { return e === p && e.x } }
const taken = { set x(p) { step("set " + typeof p, 0); this.last = p } }
const refusing = { set x(p) { step("refused", "throw") } }
const attempt = (act) => { try { return act() } catch (error) { return error.message } }
for (const put of [plain, nested, written, later, (out, x) => computed(out, "x", x), (out, x) => computed(out, "y" + x, x)]) {
	const out = {}; show(put(out, n), JSON.stringify(out)); show(put(taken, n), JSON.stringify(taken.last)); show(attempt(() => put(refusing, n)))
}
show(own(n), thrown(n))`,
		],
		[
			"a write to a record shows under the name that a dropped branch left it",
			`
const DEBUG = false
const returned = (x) => { const inner = { v: x }, o = { inner, k: x }; if (DEBUG) show(o); o.k++; const p = o.inner; inner.v = o.k; return p }
const joined = (x, y) => { const inner = { v: x }, o = { inner, k: x }; if (DEBUG) show(o); o.k++; const p = y ? o.inner : null; inner.v = o.k; return p }
const captured = (x) => { const inner = { v: x }, o = { inner, k: x }; if (DEBUG) show(o); o.k++; const p = o.inner; inner.v = o.k; return () => p }
const stored = (x) => { const inner = { v: x }, o = { inner, k: x }; if (DEBUG) show(o); o.k++; const { inner: p } = o; inner.v = o.k; return [p] }
show(...[returned(n), joined(n, true), joined(n, false), captured(n)(), stored(n)].map((value) => JSON.stringify(value)))`,
		],
		[
			"a missing field asks the prototype",
			`
function missing(flag, base) { const p = flag ? { end: 1 } : { __proto__: base, size: 2 }; return p.end }
function inherited(value) { const p = { n: value }; return typeof p.toString + p.n }
show(missing(true), missing(false, { get end() { return step("get", n) } }), missing(false), inherited(n))`,
		],
		[
			"fields across suspensions",
			`
function* totals(start) { const p = { sum: start, count: 0 }; try { while (p.count < 4) { p.sum += yield p.sum; p.count++ } } catch (error) { p.count = error.message } finally { step("end" + p.count) } return p.sum + ":" + p.count }
const run = (last) => { const it = totals(n), out = [it.next().value, it.next(1).value, it.next(2).value]; out.push(last(it)); return out };
show(run((it) => it.throw(new Error("in")).value), run((it) => it.return(5).value), run((it) => { it.next(3); return it.next("s").value }))
function* turns(start) { const p = { n: start }; while (p.n < 9) p.n += yield p.n; return p.n }
const it = turns(n); show(it.next().value, it.next(1).value, it.next(1).value, it.next(1).done)
async function slow(times) { const p = { sum: 0, text: "" }; for (let i = 0; i < times; i++) { p.sum += await i; p.text = [p.text, i] } return [p.sum, String(p.text)] }
slow(4).then((value) => show(value))`,
		],
		[
			"arrays that only carry values swap, join, grow by a round and come up short",
			`
const flip = (a, b) => { [a, b] = [b, a]; return [a, b].join() }
const joined = (flag, a) => { const p = flag ? [1, a] : [a]; const [x, y = "none", z = step("z", 3)] = p; return [x, y, z, p.length, p[1], p[7]].join("|") }
const rounds = (limit) => { let p = [0, 1]; for (let i = 0; i < limit && i < 9; i++) p = [p[1], p[0] + p[1]]; return p[0] + "/" + p[1] }
const caught = (act) => { const p = [0, "none"]; try { p[0]++; p[1] = act(1); p[0]++; p[1] = act(2) } catch { return p[0] + ":" + p[1] } return p[1] }
const nested = (a) => { const [[x, y = step("y", 2)], { z }, ...rest] = [[a], { z: step("in", a) }, 4, 5]; rest[0]++; return [x, y, z, rest, Array.isArray(rest)].join(";") }
show(flip(n, "b"), joined(n > 1, n), joined(false, null), joined(true), rounds(n), caught((v) => step("c" + v, v)), caught((v) => step("d" + v, v === 2 ? "throw" : v)), nested(n))`,
		],
		[
			"arrays go between functions as elements, and whole where something else sees them",
			`
const text = "ab12cd345";
function scan(from, kept) { let end = from; while (end < text.length && (text[end] < "a") === (text[from] < "a")) end++; if (kept) return kept; if (end === from) return ["end", from, "extra"]; return [text.slice(from, end), end] }
const all = () => { let at = 0; const seen = []; for (;;) { const [piece, end, more] = scan(at); if (more) return seen.join(); seen.push(piece); at = end } }
const other = (kept) => { const [a, b, c] = scan(0, kept); return [a, b, c].join() }
function area(p, twice) { let sum = 0; for (let i = 0; i < (twice ? 2 : 1); i++) sum += p[0] * p[1] + p.length; return sum }
function total([x, y = step("missing", 5), z]) { let sum = 0; for (let i = 0; i < 2; i++) sum += x * y; return sum + ":" + z }
const last = []; function keep(p) { last.push(p); return p[0] }
const wide = (a) => { const p = [a, 2]; const first = keep(p); last[0][1] = 9; return first + p[1] }
show(all(), other(), other("xy"), other(new Set([1, 2])), other({ *[Symbol.iterator]() { try { yield 1; yield 2; yield 3; yield 4 } finally { step("closed") } } }))
show(area([n, 2], true), area({ 0: 1, 1: 2, length: "x" }), area("35"), total([n]), total([n, 2, 3]), total("45"), wide(n), last.length)
try { total({ 0: 1, 1: 2, length: 2 }) } catch (error) { show(error.name) }`,
		],
		[
			"arrays that are changed in every other way are arrays",
			`
const longer = (a) => { const p = [a]; p[1] = 2; p[4] = 5; return [p.length, p.join()] }
const shorter = (a) => { const p = [a, 2, 3]; p.length = 1; const [x, y] = p; return [x, y, p.length] }
const holes = (a) => { const p = [a, , 3]; const [x, y = "hole", z] = p; return [x, y, z, 1 in p, p.length] }
const gone = (a) => { const p = [a, 2]; delete p[0]; return [p[0], 0 in p, p.length] }
const own = (a) => { const p = [a, 2]; p[Symbol.iterator] = function* () { yield "own" }; const [x, y] = p; return [x, y] }
const same = (a) => { const p = [a]; const q = p; const r = [...p]; q[0] = 7; return [p === q, p === r, p[0], r[0]] }
const keyed = (key) => { const p = [n, 2]; p[key] = 9; return [p[0], p[1], p.length, p[key]] }
const frozen = (a) => { const p = Object.freeze([a]); try { p[0] = 1 } catch (error) { return error.name } }
show(longer(n), shorter(n), holes(n), gone(n), own(n), same(n), keyed("0"), keyed("x"), keyed(3), frozen(n))
function* turns(limit) { let p = [0, ""]; while (p[0] < limit && p[0] < 3) { const sent = yield p[0]; p = [p[0] + 1, p[1] + sent] } return p.length + p[1] }
const it = turns(n); show(it.next().value, it.next("a").value, it.next("b").value, it.next("c").value)
async function slow() { let p = [1, 2], q = 0; for (let i = 0; i < 3; i++) { [p[0], q] = [await q, p[0]]; p = [p[1], p[0]] } return [p, q] }
slow().then((value) => show(JSON.stringify(value)))`,
		],
		[
			"an array that a function returns is cut like any other",
			`
const pair = () => [1, 2], either = (flag) => flag ? [1, 2] : { 0: 3, 1: 4, length: 9 };
const cut = (p, length) => { p.length = length; return p[1] };
const own = (length) => { const p = pair(); p.length = length; const [x, y = "gone"] = p; return x + ":" + y };
const held = (length) => { const o = { p: pair() }; o.p.length = length; return o.p[1] };
const joined = (flag, length) => { let p = pair(); if (flag) p = [3, 4]; p.length = length; return p[1] };
const mixed = (flag, length) => { const p = either(flag); p.length = length; return p[1] + ":" + p.length };
const grown = () => { const p = pair(); p[1] = 5; p[4] = 6; return p[1] + ":" + p.length };
for (const length of [0, 1, 2, 3, -1, 1.5]) for (const run of [() => cut(pair(), length), () => own(length), () => held(length), () => joined(true, length), () => joined(false, length), () => mixed(true, length), () => mixed(false, length)])
	try { show(run()) } catch (error) { show(error.name) }
show(grown())`,
		],
		[
			"an assignment pattern leaves what the iterator and its handler can see",
			`
const values = (...items) => ({ [Symbol.iterator]: () => { let at = 0; return { next: () => ({ value: step("next" + at, items[at++]), done: at > items.length }), return() { step("return"); return {} } } } });
const plain = (source) => { let a = "a", b = "b"; [a, b = a] = source; return [a, b].join() }
const kept = (source) => { let a = "a", b = "b"; try { [a, b] = source } catch { return a + b } return b + a }
const seen = (make) => { let a = "a", b = "b"; [a, b] = make(() => a + b); return [a, b].join() }
const fixed = () => { const c = 1; let a = 0; try { [a, c] = values(5, 6) } catch (error) { return a + error.name } }
const members = (o) => { let i = 0; [o[i++], o[i++]] = [i, step("value", i)]; return JSON.stringify(o) }
const setter = { set 0(v) { step("set " + v) }, get length() { return 1 } };
show(plain(values(1, 2, 3)), plain(values(1)), plain([4]), plain("xyz"), kept(values(1, "throw")), kept(values(1, 2)))
show(seen((read) => values(1, 2, read())), seen((read) => ({ *[Symbol.iterator]() { yield read(); yield read() } })), fixed(), members({}), members(setter))
for (const bad of [null, undefined, 5, {}]) try { plain(bad) } catch (error) { show(error.name) }
try { plain(values("throw")) } catch (error) { show(error.message) }`,
		],
		[
			"an array that a write makes longer counts, and an object is no iterable",
			`
const longer = (a) => { const p = [a]; p[3] = 5; return p.length + ":" + p[3] }
const next = (a) => { const p = [a]; p[1] = 5; const [x, y] = p; return x + y + p.length }
const none = (a) => { const p = { a }; const [] = p; return p.a }
const either = (flag, a) => { const p = flag ? [a, 1] : { a }; const [x] = p; return x }
const caught = (act) => { try { return act(n) } catch (error) { return error.name } }
const copied = (a) => { const p = [...[a, , 3]]; return [p.length, 1 in p, Object.keys(p).join("/")].join() }
const passed = (...all) => [all.length, 1 in all].join()
show(longer(n), next(n), caught(none), caught((a) => either(true, a)), caught((a) => either(false, a)), copied(n), passed(...[n, , 3]))`,
		],
		[
			"a record that a function only hands to itself goes without any field",
			`
let left = 3;
function object(at, end) { if (left-- > 0) object(at, end) }
function array(at, end) { if (left-- > 0) array(at, end) }
for (let i = 0; i < n; i++) { object({}, 0); left += 9; array([], 0) }
show(left, object.length)`,
		],
		[
			"a pattern in another one binds from its own value",
			`
{ const { 0: [x, y] } = [[7, n]]; show(x, y); }
{ const { 0: [x, y], length } = [[7, n], 5]; show(x, y, length); }
{ const { 0: { 0: [x] } } = [[[n]]]; show(x); }
{ const { length: size, 1: [x, ...r] } = [0, [n, 2, 3]]; show(size, x, r); }
{ let x, y; ({ 0: [x, y] } = [[7, n]]); show(x, y); }
{ const list = [[n, 1]]; const [[a, b], ...[[c], d]] = [...list, [3, 4], 5]; show(a, b, c, d); }
{ const list = [[n, 1]]; const [first, [a, b] = [8, 9]] = [...list]; show(first, a, b); }
{ const [[a, b], { c: [d] }] = [[1, n], { c: [4, 5] }]; show(a, b, d); }
{ const [[a] = [6], [b] = [n]] = [undefined, [3]]; show(a, b); }
const map = () => new Map([["m", [1, n]], ["o", "xy"]]);
{ const out = []; for (const [k, [a, b]] of map()) out.push(k, a, b); show(out); }
{ const out = []; for (const [k, { length }] of map()) out.push(k, length); show(out); }
{ const out = []; for (const [[a], b] of [["pq", n], [[3, 4], 5]]) out.push(a, b); show(out); }
{ const out = []; for (const [k, ...[v]] of map()) out.push(k, v); show(out); }
{ const out = []; for (const { 1: [a, b] } of map()) out.push(a, b); show(out); }
{ const out = []; for (const [k, [a, b]] of Object.entries({ p: [1, n], q: "zw" })) out.push(k, a, b); show(out); }
{ const out = []; let k, a, b; for ([k, [a, b]] of map()) out.push(k, a, b); show(out); }
{ const out = [], o = {}; for ([o.k, [o.a]] of map()) out.push(o.k, o.a); show(out); }
{ const f = ([[a, b], c] = [[1, n], 3]) => [a, b, c]; show(f(), f([[4, 5], 6])); }
{ try { for (const [k, [a]] of new Map([["m", 5]])) show(k, a); } catch (e) { show(e.name); } }`,
		],
		[
			"methods that only read a short literal find, join and convert as on an array",
			`
const has = (a, k) => [a, "b", 3].includes(k); const at = (a, k) => [a, "b", 3, a].indexOf(k)
const text = (a, b) => [a, b, "c"].join(), glued = (a) => [a].join("+"), dashed = (a, b) => [a, b].join("--")
const odd = [NaN, 0, -0, undefined, null, "b", 3, 3n, "3", n]
for (const a of odd) show(odd.map((k) => (has(a, k) ? 1 : 0) + ":" + at(a, k)).join())
const named = (name) => ({ toString() { return step(name, name) } })
show(text(null, undefined), text([1, [2, null]], {}), glued(null), glued(n), dashed(named("x"), named("y")), Math.max(...[n, 3], ...[...[9]]))
for (const act of [() => [step("e1", 1), step("e2", "throw")].includes(step("k", 1)), () => text(Symbol("s")), () => dashed(named("throw"), named("z"))]) try { show(act()) } catch (error) { show(error.message) }`,
		],
		[
			"an array that only some paths hand on is the same one to all that get it",
			`
const got = [];
const place = (x, hand) => { const at = [x, x + 1]; at[0] += 5; if (hand) { got.push(at); hand(at); at[1] = "own" } const sum = at[0] + ":" + at[1]; if (hand) got.push(at); return sum }
show(place(n), place(n, () => {}), place(n, (at) => { at.length = 0 }), place(n, (at) => { Object.defineProperty(at, 0, { get() { return step("get", "g") } }) }))
show(got.map((at) => at.join("/")).join(), got[0] === got[1], got[1] === got[2], got.map((at) => at.length).join(), Array.isArray(got[0]))
const caught = (hand) => { const at = [n, 0]; try { at[1] = 1; if (hand) hand(at); at[1] = 2 } catch { return at.join() } return at[0] + "|" + at[1] }
show(caught(), caught((at) => { at[1] = 7; throw new Error() }), caught((at) => { at.push(8) }), caught(Object.freeze))
const rounds = (limit) => { let out = ""; for (let i = 0; i < limit; i++) { const at = [i, i * 2]; if (i % 3 === 1) got.push(at); at[1]++; out += at[0] + at[1] + ","; } return out }
got.length = 0; show(rounds(8), JSON.stringify(got))`,
		],
		[
			"an array that one function makes for another is whole wherever something keeps it",
			`
const kept = [];
const keep = (p) => { kept.push(p); p[0]++; p.push("k") };
function span(text, at) { let end = at; while (text(end)) end++; return [at, end] }
function later(text, at) { let from = at; while (text(-from)) from++; return span(text, from) }
function either(flag, at) { let end = at; while (end % 4) end++; if (flag) return [at, end]; return [at, end, "more"] }
function mixed(flag, at) { let end = at; while (end % 4) end++; return flag ? [at, end] : { 0: at, 1: end, length: 2 } }
function area([x, y], rounds) { let s = 0; for (let i = 0; i < rounds; i++) s += x * y; return s }
function size(p, rounds) { let s = 0; for (let i = 0; i < rounds; i++) s += p.length + p[1]; return s }
const cut = (a) => { const p = [a, 2, 3]; p.length = 1; return p };
const until = (limit) => (at) => at < limit && at >= 0;
const some = (go, all) => { const p = span(until(9), 1); if (go) keep(p); return p[0] + p[1] + (all ? p.length : 0) };
const far = (go) => { const p = later(until(6), 2); const [from, to] = p; if (go) { keep(p); return p.join("/") } return from + to };
const copy = (go) => { const p = cut(n); if (go) keep(p); return p[0] + ":" + p.length };
for (const go of [false, true]) show(some(go), some(go, true), far(go), copy(go));
show(area(span(until(5), 2), 3), area(later(until(5), 2), 3), size(span(until(5), 2), 3), size(either(n > 5, 3), 2), area(either(n > 5, 3), 2));
const joined = (flag) => { const p = flag ? span(until(3), 1) : [n, 4]; const [a, b] = p; return a + "," + b };
const lengths = (flag) => { const p = either(flag, 1); const [, , c = "none"] = p; if (p.length > 2) keep(p); return p[1] + c };
show(joined(true), joined(false), lengths(true), lengths(false));
for (const flag of [true, false]) try { const [a, b] = mixed(flag, 1); show(a, b) } catch (error) { show(error.name) }
for (const flag of [true, false]) try { show(area(mixed(flag, 1), 2)) } catch (error) { show(error.name) }
let total = 0; for (let i = 0; i < 9; i++) { const [a, b] = span(until(i), 0); total += a - b } show(total);
show(JSON.stringify(kept), kept.every(Array.isArray), new Set(kept).size)`,
		],
		[
			"a loop over the entries of an object reads all of them first",
			`
const pairs = (object) => { const out = []; for (const [key, value] of Object.entries(object)) out.push(key, value); return JSON.stringify(out) }
const whole = (object) => { const out = []; for (const entry of Object.entries(object)) { entry.push(9); out.push(entry) } return JSON.stringify(out) }
const early = (object) => { for (const [key, value] of Object.entries(object)) if (value === n) return key; return "none" }
function* lazily(object) { for (const [key, value] of Object.entries(object)) yield key + value }
const wide = Object.fromEntries(Array.from({ length: 70 }, (_, i) => ["w" + i, i]));
const traps = { ownKeys(t) { step("keys"); return Reflect.ownKeys(t) }, get(t, k) { return step("get " + String(k), t[k]) } };
for (const object of [{ a: 1, b: n, 3: "x" }, {}, [5, , n], "h\u00e9", 4, wide, { get g() { return step("g", "got") }, h: n }, { [Symbol("s")]: 1, t: 2 }, new Proxy({ a: 1, b: n }, traps)])
	show(pairs(object), whole(object), early(object), [...lazily(object)].join())
for (const bad of [null, undefined, { a: 1, get b() { return step("b", "throw") } }]) try { pairs(bad) } catch (error) { show(error.name, error.message) }
const gone = { get a() { delete gone.b; return 1 }, b: 2, c: 3 }; show(pairs(gone))
const grown = { a: 1, b: 2 }; const met = []; for (const [k, v] of Object.entries(grown)) { grown.b = 5; grown.c = 6; met.push(k, v) } show(met.join())
const mixed = []; for (const [k, v, more = "none"] of Object.entries(grown)) mixed.push(k, v, more); for (const [k, ...rest] of Object.entries(grown)) mixed.push(k, rest.length, rest); for (const { 0: k, length } of Object.entries(grown)) mixed.push(k + length); show(mixed.join())
{ const Object = { entries: (value) => [[value, "own"]] }; const seen = []; for (const [k, v] of Object.entries(n)) seen.push(k, v); show(seen.join()) }`,
		],
		[
			"a rest element gets a new array of all that is left",
			`
const rest = (source) => { const [first, ...others] = source; others.push("own"); return [first, others.length, 1 in others, others] }
const dense = [{ n: 1 }, { n: 2 }, { n: 3 }], cut = [1, 2], shifted = [0, 1, 2, 3]; cut.length = 4; shifted.shift();
const own = [1, 2, 3]; own[Symbol.iterator] = function* () { yield "a"; yield "b" };
for (const source of [dense, [1], [], [1, , 3], cut, shifted, own, "a\u00e9\u{1f600}z", new Map([[1, 2], [3, 4]]), new Set([1, 2, 3]), new Uint8Array([1, 2, 3]), (function* () { yield 1; yield 2; yield 3 })()]) show(JSON.stringify(rest(source)))
show(dense.length, rest(dense)[3][0] === dense[1])
const steps = (last) => ({ [Symbol.iterator]: () => { let i = 0; return { next() { step("next"); if (i === 2) return last(); return { value: i++, done: false } }, return() { step("return"); return {} } } } });
for (const last of [() => ({ done: true }), () => step("last", "throw"), () => 5]) try { show(JSON.stringify(rest(steps(last)))) } catch (error) { show(error.name, error.message) }
const past = () => { const [a, b, c, ...others] = steps(() => ({ done: true })); return [a, b, c, others.length].join() }; show(past())
const nested = () => { const [a, ...[b, ...c]] = new Set([1, 2, 3, 4]); const o = {}; let x; [x, ...o.rest] = new Set([1, 2, 3]); return JSON.stringify([a, b, c, x, o]) }; show(nested())`,
		],
		[
			"loops over entries get both values, whatever makes the entries",
			`
const map = new Map([["a", n], ["b", 2], ["c", 3]]), set = new Set([4, "five"]);
const pairs = (source) => { let out = ""; for (const [k, v] of source) out += k + "=" + v + ";"; return out }
const parts = (source) => { let out = ""; for (const [, v, more = "none"] of source) out += v + more; for (const [k] of source) out += k; for (const [] of source) out += "."; return out }
const assigned = (source) => { let k, v; for ([k, v] of source) if (v === 2) break; return k + v }
const closures = (source) => { const all = []; for (const [k, v] of source) all.push(() => k + v); return all.map((read) => read()).join() }
const within = () => { let out = ""; for (const [k, v] of map) for (const [i, x] of [k, v].entries()) { for (const [s] of set.entries()) out += s; out += i + x } return out }
const holed = [1, , 3]; const typed = new Uint8Array([7, 8]);
show(pairs(map), pairs(set.entries()), pairs(holed.entries()), pairs(typed.entries()), pairs(Object.entries({ x: 1, y: n })), pairs(["ab", [1, 2], new Set([5, 6])]))
show(parts(map), parts([...map]), assigned(map), assigned([[1, 2], [3, 4]]), closures(map), within())
const grown = new Map([[1, 1]]); let turns = 0; for (const [k, v] of grown) { if (turns++ < 5) grown.set(k + 1, v * 2); grown.delete(k) } show(turns, grown.size)
const it = map.entries(); it.next(); show(pairs(it), pairs(it))
function* lazy() { try { for (const [k, v] of map) yield k + v } finally { step("end") } } const g = lazy(); show(g.next().value, g.next().value, g.return(5).value)
class Own extends Map { *[Symbol.iterator]() { yield ["own", 1] } } show(pairs(new Own([[1, 2]])))
for (const bad of [[1], [[1, 2], null], 5]) try { pairs(bad) } catch (error) { show(error.message) }
const slow = async () => { let out = ""; for (const [k, v] of map) { await null; out += k + v } for await (const [k, v] of map) out += v + k; return out }
slow().then((value) => show(value))`,
		],
	])("%s", async (_, source) => {
		await agreeWithNodeInBothRootModes(
			prelude + source,
			[["7"], ["0"], ["abc"]],
			[["7"]],
			stress,
		);
	});
});

describe.skipIf(!buildsNative)("names only known when the program runs", () => {
	const stress = { MAL_GC_STRESS: "1", MAL_GC_VERIFY: "1" };
	const cases: ReadonlyArray<readonly [name: string, source: string]> = [
		[
			"objects of many shapes",
			`
const letters = [..."abcdefghijkl"]
const objects = letters.map((_, at) => Object.fromEntries(letters.slice(at % 7, at + 2).map((name, i) => [name, i * n])))
for (const object of [...objects, ...objects]) console.log(letters.map((name) => about(object, name)).join(), listed(object).join(), walked(object).join())
const copy = (from) => { const to = {}; for (const name of Object.keys(from)) to[name] = from[name]; return to }
for (const object of [...objects, ...objects]) console.log(Object.keys(copy(object)).join())`,
		],
		[
			"names that are numbers, symbols, objects and spelled index-like",
			`
const mark = Symbol("mark")
const odd = [0, "0", 12, "12", -1, "-1", 1.5, "1.5", "01", -0, NaN, "NaN", null, undefined, true, "", mark, Symbol.iterator, { toString: () => "a" }, 4294967294, "4294967295"]
for (const make of [() => ({}), () => ({ a: 1 }), () => [7, 8], () => Object.create(null)]) {
  const object = make()
  console.log(odd.map((name) => about(object, name).join()))
  for (const name of odd) twice(() => write(object, name, n))
  console.log(odd.map((name) => about(object, name).join()), all(object), Object.getOwnPropertySymbols(object))
}`,
		],
		[
			"__proto__ and constructor",
			`
const parent = { inherited: n }
for (const name of ["__proto__", "constructor", "hasOwnProperty"]) {
  const object = write({ a: 1 }, name, parent)
  console.log(name, Object.getPrototypeOf(object) === parent, all(object), about(object, "inherited"), owns(object, name), read(object, name) === parent)
  const own = JSON.parse('{ "' + name + '": 5, "b": 1 }')
  console.log(about(own, name), all(own), all(write(own, name, null)))
  const bare = write(Object.create(null), name, parent)
  console.log(about(bare, name)[1], Object.keys(bare))
}
console.log(attempt(() => write({}, "__proto__", 3)), attempt(() => { const a = {}; write(write({}, "__proto__", a), "x", 1); return write(a, "__proto__", write({}, "__proto__", a)) }))`,
		],
		[
			"getters, setters and read-only names, on the object and its prototypes",
			`
let calls = 0
const base = { get got() { calls++; return this.x }, set got(value) { calls++; this.kept = value }, get only() { return calls } }
Object.defineProperty(base, "fixed", { value: 1, writable: false })
const own = { x: 1, get got() { return calls++ } }
for (const make of [() => Object.create(base), () => ({ __proto__: base, x: n }), () => ({ ...own }), () => own]) {
  const object = make()
  for (const name of ["got", "only", "fixed", "x"]) console.log(name, about(object, name), attempt(() => twice(() => write(object, name, n))) === object, about(object, name), calls)
  console.log(all(object), attempt(() => write(object, "only", 1)), attempt(() => write(object, "fixed", 1)))
}
const bare = { a: 1 }, getting = { a: 1, get b() { return n } }
for (const object of [bare, getting, bare, getting]) console.log(about(object, "b"))`,
		],
		[
			"a prototype that gains, loses and replaces names",
			`
class Base { method() {} }
class Derived extends Base { x = 1; y = 2 }
const one = new Derived(), plain = { x: 1 }
const names = ["x", "method", "later", "toString"]
const report = () => console.log(names.map((name) => [one, plain].map((object) => [typeof read(object, name), has(object, name), owns(object, name)].join())))
report(); report()
Base.prototype.later = 1; report(); report()
delete Base.prototype.method; report()
delete Base.prototype.later; report()
Object.setPrototypeOf(Base.prototype, { later: 3 }); report()
Object.setPrototypeOf(one, null); report()
const above = { shared: 1 }, below = Object.create(above), fixed = (object) => object.shared
console.log(twice(() => [read(below, "shared"), fixed(below), has(below, "gained"), read(below, "gained")]))
write(above, "shared", n)
console.log(read(below, "shared"), fixed(below))
for (let i = 0; i < 4; i++) console.log(twice(() => [read(below, "shared"), fixed(below)]), write(above, "shared", i) === above, read(below, "shared"), fixed(below))
write(above, "gained", n)
console.log(about(below, "gained"), about(below, "shared"), fixed(below), walked(below))
twice(() => write({ shared: 1, gained: 1 }, "last", 1))
console.log(about(below, "last")[1])
write(above, "last", n)
console.log(about(below, "last"))`,
		],
		[
			"an object that changes inside its loop",
			`
const changes = {
  adds: (object, name) => { object[name + "+"] = 1 },
  removes: (object) => { delete object.c },
  moves: (object) => { delete object.b; object.b = "again" },
  writes: (object, name) => { object[name] = name + n },
  hides: (object) => { Object.defineProperty(object, "c", { enumerable: false }) },
  freezes: (object) => { Object.freeze(object) },
  reparents: (object) => { Object.setPrototypeOf(object, { c: "above", d: 1 }) },
}
for (const [kind, change] of Object.entries(changes))
  for (const loop of ["keys", "in"]) {
    const object = { a: 1, b: 2, c: 3 }, seen = []
    if (loop === "in") for (const name in object) { seen.push(name, read(object, name), has(object, name)); change(object, name) }
    else for (const name of Object.keys(object)) { seen.push(name, read(object, name), has(object, name)); change(object, name) }
    console.log(kind, loop, seen, all(object))
  }`,
		],
		[
			"frozen, sealed and closed objects, hidden names and constant ones",
			`
for (const close of [Object.freeze, Object.seal, Object.preventExtensions]) {
  const object = close({ a: 1, b: 2 })
  console.log(about(object, "a"), about(object, "c"))
  console.log(twice(() => ["a", "c"].map((name) => attempt(() => read(write(object, name, n), name)))), about(object, "a"), about(object, "c"), all(object))
  const child = Object.create(object)
  console.log(attempt(() => read(write(child, "a", n), "a")), attempt(() => read(write(child, "c", n), "c")), all(child))
}
const hidden = () => Object.defineProperty({ a: 1 }, "b", { value: 2, writable: true, configurable: true })
for (const object of [hidden(), hidden(), write(hidden(), "c", 3)]) console.log(about(object, "b"), all(object))
const constant = () => Object.defineProperty({ a: 1 }, "b", { value: 2, enumerable: true })
for (const object of [constant(), constant()]) console.log(about(object, "b"), attempt(() => write(object, "b", n)), about(object, "b"))
const grown = (closed) => { const object = {}; if (closed) Object.preventExtensions(object); return attempt(() => Object.keys(write(object, "a", 1))) }
console.log(grown(false), grown(false), grown(true), grown(false))`,
		],
		[
			"proxies, functions, arguments, strings, wrappers and typed arrays",
			`
const log = []
const proxy = new Proxy({ a: 1, b: 2 }, new Proxy({}, { get: (_, trap) => (...rest) => { log.push(trap + ":" + String(typeof rest[1] === "string" ? rest[1] : "")); return Reflect[trap](...rest) } }))
console.log(about(proxy, "a"), about(proxy, "c"), all(proxy), Object.keys(write(proxy, "c", n)), log.length)
const own = (function () { return arguments })(1, 2)
const wrapped = new String("ab"), typed = new Uint8Array(2), list = [1, , 3], called = Object.assign(() => 1, { a: 1 })
list.a = 1
for (const object of [own, wrapped, typed, list, called, new Map(), new Date(0), /x/g])
  console.log(["a", "length", "0", "1", "2", "size", "zz"].map((name) => about(object, name).slice(1)), Object.keys(object), walked(object).length, attempt(() => read(write(object, "a", n), "a")), attempt(() => read(write(object, "0", n), "0")), Object.keys(object))
for (const parent of [own, wrapped, list, called, proxy])
  console.log(["length", "0", "7", "a", "zz"].map((name) => about(Object.create(parent), name)))
console.log(["0", "7", "a"].map((name) => about(Object.create(typed), name)))
console.log(twice(() => [has(own, "callee"), owns(own, "callee"), attempt(() => read(own, "callee"))]))
for (const value of ["text", n, true, 5n, Symbol.iterator]) console.log(read(value, "length"), attempt(() => has(value, "length")), owns(value, "length"), Object.keys(value), attempt(() => listed(value)), attempt(() => write(value, "x", 1) === value))
for (const value of [null, undefined]) console.log([read, has, owns, write, listed, walked].map((ask) => attempt(() => ask(value, "a", 1))))`,
		],
		[
			"names that were put together",
			`
const long = "a rather long name of a field ", parts = "one,two,three," + long + n
const object = {}
for (const part of parts.split(",")) twice(() => write(object, part, part.length))
write(object, long + "x" + n, "rope")
write(object, parts.slice(4, 7) + "s", "slice")
console.log(all(object), about(object, "t" + "wo"), about(object, parts.slice(0, 3)), about(object, long + "x" + String(n)), about(object, long + "y" + n), "three" in object, about(object, parts.slice(3)))`,
		],
		[
			"a dictionary whose names come and go",
			`
const table = {}
for (let i = 0; i < 400; i++) table["name" + i] = i
const ask = (name) => [read(table, name), has(table, name), owns(table, name)]
let sum = 0
for (let i = 0; i < 420; i++) { const [value, there, own] = ask("name" + i); sum += (value ?? 7) + there * 2 + own * 3 }
for (let i = 0; i < 400; i += 3) delete table["name" + i]
for (let i = 0; i < 400; i++) { const [value, there, own] = ask("name" + i); sum += (value ?? 7) + there * 2 + own * 3 }
table.name3 = "again"
console.log(sum, ask("name3"), ask("name6"), ask("toString").slice(1), Object.keys(table).at(-1), named(table).length, listed(table).length)
for (const name of Object.keys(table)) delete table[name]
console.log(all(table), Object.keys(write(table, "first", 1)))
const emptied = (name) => { const object = { a: 1, b: 2, c: 3 }; delete object.b; delete object.a; delete object.c; return write(object, name, n) }
const left = emptied("left"), right = emptied("right")
for (const name of ["left", "right", "left"]) console.log(about(left, name), about(right, name))`,
		],
		[
			"a list of names that the program keeps and changes",
			`
const object = { a: 1, b: 2, c: 3 }
twice(() => listed(object)); twice(() => walked(object))
const mine = Object.keys(object), yours = Object.keys({ a: 0, b: 0, c: 0 })
mine.push("mine"); mine[0] = "changed"; yours.length = 1
console.log(mine, yours, mine === yours, Object.keys(object), all(object))
const after = (object) => { const list = Object.keys(object); let seen = ""; for (const name of list) seen += name; list.push(seen); return list }
const during = (object) => { const list = Object.keys(object); for (const name of list) if (list.length < 9) list.push(name + name); return list }
console.log(twice(() => [after(object), during(object)]), all(object))
const kept = []
for (const list of [Object.keys(object)]) kept.push(list)
kept[0].reverse()
const [first, ...rest] = Object.keys(object)
rest.push(first)
console.log(kept, rest, all(object), [...Object.keys(object), "end"])`,
		],
	];

	test.each(cases)("%s", async (_, source) => {
		await agreeWithNodeInBothRootModes(
			propertyQueries + source,
			[["7"], ["abc"]],
			[["7"]],
			stress,
		);
	});

	test("the queues of a stream, which exist once something reads them", async () => {
		const source = `${propertyQueries}import { Readable } from "node:stream"
for (let i = 0; i < 3; i++) {
  const state = new Readable({ read() {} })._readableState
  for (const name of ["buffer", "pipes", "length", "awaitDrainWriters"])
    console.log(twice(() => [has(state, name), Array.isArray(read(state, name)), typeof read(state, name)]))
}`;
		await agreeWithNode(source, undefined, [["7"]]);
	});

	test("a module namespace", async () => {
		const files = {
			"main.js": `${propertyQueries}import * as space from "./other.js"
console.log(["b", "a", "zz", "default"].map((name) => about(space, name)), all(space), attempt(() => write(space, "a", 1)))`,
			"other.js": "export let b = 2; export const a = 1; export default 3",
		};
		await agreeWithNode(files, undefined, [["7"]]);
	});
});
