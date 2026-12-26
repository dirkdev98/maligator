/**
 * Compares values of every kind with integers: in switches of several lengths, with cases
 * that fall through, repeat or run code, and across awaits, yields and handlers.
 */
export const INTEGER_SWITCHES = `const O = { a: 0, b: 1, c: -5, d: 7, e: 100, f: 5000, g: -2147483647, h: 2147483647, i: 12, j: 13, k: 14, l: 15 };
function long(x) { switch (x) { case O.a: return "a"; case O.b: return "b"; case O.c: return "c"; case O.d: return "d"; case O.e: return "e"; case O.f: return "f"; case O.g: return "g"; case O.h: return "h"; case O.i: return "i"; case O.j: return "j"; case O.k: return "k"; case O.l: return "l"; default: return "?" + String(x) } }
function dup(x) { switch (x) { case 1: return 1; case 2: return 2; case 1: return 3; case 3: return 4; case 4: return 5; case 5: return 6; case 6: return 7; case 7: return 8; case 8: return 9; case 9: return 10; case 2: return 11 } }
function fall(x) { let s = ""; switch (x) { case 1: s += 1; case 2: s += 2; case 3: s += 3; break; case 4: case 5: case 6: s += 6; default: s += "d"; case 7: s += 7; case 8: s += 8; case 9: s += 9 } return s }
function few(x) { if (x === 3) return "three"; if (x === 4) return "four"; if (x === -1) return "neg"; if (x === 0) return "zero"; return x !== 9 ? "n" : "nine" }
function one(x) { return x === 3 }
function none(x) { return x !== 0 ? 1 : 2 }
function min(x) { return x === -2147483648 ? "m" : x === 5 ? "5" : x === 6 ? "6" : "." }
function loop(xs) { let r = ""; for (const x of xs) { if (x === 1 || x === 2 || x === 3 || x === 5 || x === 8 || x === 13 || x === 21 || x === 34 || x === 55) r += "F"; else r += "." } return r }
function mask(x) { switch (x & 15) { case 0: return 1; case 1: return 2; case 2: return 5; case 3: return 6; case 4: return 7; case 8: return 9; case 9: return 11; case 15: return 13; } return 0 }
function num(x) { x = +x; switch (x) { case 0: return 1; case 1: return 2; case 2: return 5; case 3: return 6; case 4: return 7; case 8: return 9; case 9: return 11; case 15: return 13; } return x === 77 ? 0 : -x }
async function wait(x) { if (x === 1) return "1"; await null; if (x === 2) return "2"; await null; switch (x) { case 3: return await "3"; case 4: return "4"; case 5: return "5" } return "-" }
function* gen(x) { if (x === 1) yield 1; if (x === 2) yield 2; yield x === 3 ? 3 : x === 4 ? 4 : 0 }
function thrower(x) { try { switch (x) { case 1: case 2: throw 1; case 3: return o(x); case 4: return 4; case 5: return 5; case 6: return 6; case 7: return 7; case 8: return 8; case 9: return 9 } } catch (e) { return "caught" + (x === 1) + (x === 2) } finally { if (x === 3) return "f" } return "u" }
function o(x) { if (x === 3) throw new Error("x"); return x }
function mixed(x, y) { switch (x) { case 1: return 1; case "1": return "s"; case 2: return 2; case true: return "t"; case y: return "y"; case 3: return 3; case null: return "n"; case undefined: return "u"; case 4: return 4; case 1.5: return "h"; case NaN: return "nan"; case -0: return "z" } return "d" }
function counter() { let r = ""; for (let i = 0; i < 20; i++) switch (i) { case 0: r += "a"; break; case 3: r += "b"; break; case 5: r += "c"; continue; case 6: i++; break; case 9: r += "d"; break; case 11: r += "e"; break; case 12: r += "f"; break; case 15: r += "g"; break; case 19: r += "h" } return r }
const f = new Float64Array([3, 0, -0, 7, 1e10, NaN, 2147483647, -2147483648]);
const values = [0, -0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 12, 13, 14, 15, 16, 21, 34, 55, 56, 77, 100, 5000, -1, -5, -2147483648, -2147483647, 2147483647, 2147483648, 4294967296, 4294967297, -4294967295, 1.5, 3.0000001, 1e300, NaN, Infinity, -Infinity, "0", "1", "3", "", true, false, null, undefined, {}, [], [3], 3n, Symbol.iterator, () => 3, { valueOf() { throw 1 } }, ...f, Math.sqrt(9), 6 / 2, 0.5 * 2, -0 * 1];
const p = (v) => typeof v === "symbol" ? "sym" : typeof v === "object" || typeof v === "function" ? typeof v : typeof v + String(v);
for (const v of values) {
  const row = [one(v), none(v), few(v), min(v), dup(v), fall(v), loop([v, v]), mixed(v, 3), mixed(v, v), thrower(v), [...gen(v)].map(p).join("/"), await wait(v)];
  if (typeof v !== "bigint" && typeof v !== "symbol" && !(v && typeof v === "object" && Object.hasOwn(v, "valueOf"))) row.push(mask(v), num(v), Object.is(num(v), -0));
  const selected = long(v);
  row.push(typeof v === "object" || typeof v === "function" ? selected.slice(0, 1) : selected);
  console.log(p(v), row.map(p).join());
}
console.log(counter());
`;
