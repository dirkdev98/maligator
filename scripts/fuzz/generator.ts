// Historical replay loads this file alone from the recorded revision.
type Choose = <T>(options: ReadonlyArray<T>) => T;
type Observation = [label: string, expression: string];
interface Family {
	name: string;
	primordials?: "mutable";
	operations: Array<string>;
	scenario: (
		choose: Choose,
		operation: string,
	) => {
		setup: string;
		transition: string;
		transitionKind: string;
		cleanup?: string;
		result?: string;
		observations: Array<Observation>;
	};
}

const integers = [
	"0",
	"-0",
	"1",
	"-1",
	"2147483647",
	"2147483648",
	"-2147483648",
	"4294967295",
	"9007199254740991",
	"NaN",
	"1n",
	"0.5",
	"Infinity",
];
function integerTransition(literal: string): string {
	if (literal.endsWith("n")) return "bigint";
	const n = Number(literal);
	if (Number.isNaN(n)) return "nan";
	if (Object.is(n, -0)) return "signed-zero";
	if (!Number.isFinite(n)) return "infinity";
	if (!Number.isInteger(n)) return "fraction";
	return (n | 0) === n ? "int32" : "wide-integer";
}

const families: Array<Family> = [
	{
		name: "integer",
		operations: ["value + 1", "value * -1", "value >>> 0", "value + value"],
		scenario(choose) {
			const literal = choose(integers);
			const initial = choose([-1, 0, 1, 2]);
			return {
				setup: `let value = ${String(initial) === literal ? initial + 1 : initial};`,
				transition: `value = ${literal};`,
				transitionKind: integerTransition(literal),
				observations: [["input", "value"]],
			};
		},
	},
	{
		name: "array",
		operations: [
			"value[slot]",
			"Object.hasOwn(value, slot)",
			"value.length",
			"value[slot] + 1",
		],
		scenario(choose) {
			const literal = choose(integers);
			const slot = choose([0, 1, 2, 3]);
			return {
				setup: `const slot = ${slot};\nconst value = [1, 2, 3, 4];`,
				...choose([
					{ transitionKind: "delete-slot", transition: "delete value[slot];" },
					{ transitionKind: "undefined-slot", transition: "value[slot] = undefined;" },
					{ transitionKind: "truncate", transition: "value.length = slot;" },
					{ transitionKind: "shift", transition: "value.shift();" },
					{
						transitionKind: "regrow",
						transition: `value.length = slot; value.length = slot + 1; value[slot] = ${literal};`,
					},
				]),
				observations: [
					["length", "value.length"],
					["own", "Object.hasOwn(value, slot)"],
					["slot", "value[slot]"],
				],
			};
		},
	},
	{
		name: "shape",
		operations: ["value.x", "Object.hasOwn(value, 'x')", "value.x + 1", "value.y"],
		scenario(choose) {
			const literal = choose(integers);
			return {
				setup: "const value = { x: 1, y: 2 };",
				...choose([
					{ transitionKind: "delete", transition: "delete value.x;" },
					{
						transitionKind: "inherited-property",
						transition: "delete value.x; Object.setPrototypeOf(value, { x: 7 });",
					},
					{
						transitionKind: "reinsert",
						transition: `delete value.x; value.x = ${literal};`,
					},
					{
						transitionKind: "getter",
						transition: `Object.defineProperty(value, "x", { get() { calls++; return ${literal}; } });`,
					},
					{
						transitionKind: "throwing-getter",
						transition:
							'Object.defineProperty(value, "x", { get() { calls++; throw new RangeError(); } });',
					},
				]),
				observations: [
					["own", 'Object.hasOwn(value, "x")'],
					["calls", "calls"],
				],
			};
		},
	},
	{
		name: "closure",
		operations: ["state.visit(0)", "state.visit(2)", "state.visit(0) + state.visit(2)"],
		scenario(choose) {
			const binding = choose(["let", "var"]);
			const [steps, transitionKind] = choose([
				["[0, 1]", "integer-steps"],
				["[0.5, 1.5]", "fractional-steps"],
				['[0.5, "x"]', "mixed-steps"],
				["[2147483647, 2147483648]", "wide-steps"],
				["[]", "empty-steps"],
			] as const);
			return {
				setup: `let steps = [1, 2];
function makeReaders() {
  let captured = 0;
  const readers = [];
  for (${binding} i = 0; i < 3; i++) readers.push(() => captured + i);
  function visit(index) {
    let total = 0;
    for (let j = 0; j < steps.length; j++) {
      captured = j + steps[j];
      total += readers[index]();
    }
    return total;
  }
  return { readers, visit, current() { return captured; } };
}
const state = makeReaders();`,
				transition: `steps = ${steps};`,
				transitionKind,
				observations: [
					["captured", "state.current()"],
					["first", "state.readers[0]()"],
					["last", "state.readers[2]()"],
				],
			};
		},
	},
	{
		name: "class",
		operations: ["value.x", "value.read()", "Base.prototype.read.call(value)"],
		scenario(choose) {
			const literal = choose(["0", "-0", "1.5", "2147483647"]);
			return {
				setup: `class Base {
  #value = ${literal};
  #read() { return this.#value; }
  get x() { calls++; return this.#read(); }
  read() { return this.x + 1; }
}
class Derived extends Base {
  get x() { return super.x + 2; }
  read() { return super.read() + 4; }
}
let value = new Base();`,
				...choose([
					{ transitionKind: "construct-derived", transition: "value = new Derived();" },
					{
						transitionKind: "own-method",
						transition: "value.read = function() { return this.x - 3; };",
					},
					{
						transitionKind: "change-prototype",
						transition: "Object.setPrototypeOf(value, Derived.prototype);",
					},
					{
						transitionKind: "replace-getter",
						transition:
							'Object.defineProperty(Base.prototype, "x", { get() { calls += 2; return 7; } });',
					},
				]),
				observations: [
					["calls", "calls"],
					["derived", "value instanceof Derived"],
				],
			};
		},
	},
	{
		name: "string",
		operations: [
			"value.charCodeAt(slot)",
			"value.slice(slot, slot + 2)",
			"concatenate()",
		],
		scenario(choose) {
			const slot = choose([0, 1, -1, 2]);
			const [value, transitionKind] = choose([
				['""', "empty-string"],
				['"=\\n"', "ascii-string"],
				['"\\u0100"', "wide-string"],
				['"A\\ud83d\\ude80"', "surrogate-pair"],
				['"\\ud83d"', "unpaired-surrogate"],
				['"\\ude80"', "unpaired-surrogate"],
				["String(-0)", "numeric-string"],
				["String(2147483648)", "numeric-string"],
				['"e\\u0301"', "combining-mark"],
			] as const);
			return {
				setup: `const slot = ${slot};
let value = "abc";
function concatenate() {
  let text = "";
  for (let i = 0; i < 3; i++) text += value + (i + slot);
  return text;
}`,
				transition: `value = ${value};`,
				transitionKind,
				observations: [
					["input", "value"],
					["length", "value.length"],
				],
			};
		},
	},
	{
		name: "control",
		operations: ["consume(false)", "consume(true)"],
		scenario(choose) {
			const limit = choose([3, 4, 5]);
			return {
				setup: `let action = 0;
let gate = { x: 1 };
let visits = 0;
function* walk() {
  try {
    outer: for (let i = 0; i < ${limit}; i++) {
      for (let j = 0; j < 2; j++) {
        switch (i) {
          case 1:
            if (action === 1) continue outer;
            yield j;
          case 2:
            if (action === 2) break outer;
            yield +gate.x;
        }
        yield i + j;
      }
    }
  } finally { calls++; }
}
function consume(stopEarly) {
  let sum = 0;
  for (const n of walk()) {
    visits++;
    sum += n;
    if (stopEarly && sum >= 5) break;
  }
  return sum;
}`,
				...choose([
					{ transitionKind: "continue", transition: "action = 1;" },
					{ transitionKind: "break", transition: "action = 2;" },
					{ transitionKind: "numeric-coercion", transition: 'gate = { x: "2.5" };' },
					{
						transitionKind: "throwing-getter",
						transition: "gate = { get x() { throw new RangeError(); } };",
					},
					{
						transitionKind: "throwing-coercion",
						transition: "gate = { x: { valueOf() { throw new TypeError(); } } };",
					},
				]),
				observations: [
					["visits", "visits"],
					["finally", "calls"],
				],
			};
		},
	},
	{
		name: "arguments",
		operations: [
			"inspect(...args)",
			"inspect(...args, 7)",
			"inspect(...args, ...[7, 9])",
		],
		scenario(choose) {
			const fallback = choose([1, -1, 0.5]);
			return {
				setup: `let args = [{ x: 1, y: 2 }, [3, 4], 5];
let arity;
function fallback() { calls++; return ${fallback}; }
function inspect({ x = fallback(), ...props } = {}, [head = fallback(), ...tail] = [], ...rest) {
  arity = arguments.length;
  return x + (props.y ?? 0) + head + tail.length + rest.length + (arguments[2] ?? 0);
}`,
				...choose([
					{ transitionKind: "no-arguments", transition: "args = [];" },
					{
						transitionKind: "inherited-argument",
						transition: "args = [Object.create({ x: 8 }), [3], 2];",
					},
					{
						transitionKind: "missing-elements",
						transition: "args = [undefined, [, 3], 0];",
					},
					{
						transitionKind: "defaults-and-rest",
						transition: "args = [{ y: -2 }, [], 0.5, 8];",
					},
					{
						transitionKind: "spread-tail",
						transition: "args = [{ x: 0 }, [2], ...[3, 4, 5]];",
					},
				]),
				observations: [
					["arity", "arity"],
					["defaults", "calls"],
				],
			};
		},
	},
	{
		name: "collection",
		operations: ["map.get(key)", "set.has(key)", "insert()", "remove()"],
		scenario(choose) {
			const [key, transitionKind] = choose([
				["-0", "signed-zero-key"],
				["NaN", "nan-key"],
				['"0"', "string-key"],
				["marker", "existing-object-key"],
				["{}", "fresh-object-key"],
				["2147483647", "integer-key"],
				["0n", "bigint-key"],
			] as const);
			return {
				setup: `const marker = {};
const map = new Map([[0, 1], [NaN, 2], ["0", 3], [marker, 4]]);
const set = new Set([0, NaN, "0", marker]);
let key = 0;
function insert() {
  const count = (map.get(key) ?? 0) + 1;
  map.set(key, count);
  set.add(key);
  return count;
}
function remove() {
  const deleted = map.delete(key);
  return set.delete(key) === deleted;
}`,
				transition: `key = ${key};`,
				transitionKind,
				observations: [
					["mapped", "map.get(key)"],
					["member", "set.has(key)"],
					["mapSize", "map.size"],
					["setSize", "set.size"],
				],
			};
		},
	},
	{
		name: "array-callback",
		operations: [
			"value.map(callback)",
			"value.filter(callback)",
			"value.reduce(callback, 0)",
			"value.forEach(callback)",
			"value.find(callback)",
			"value.some(callback)",
			"value.every(callback)",
			"value.sort(callback)",
		],
		scenario(choose, operation) {
			const bump = choose([1, 2, 4]);
			const sort = operation === "value.sort(callback)";
			const reduce = operation === "value.reduce(callback, 0)";
			const transitions: Array<[kind: string, change: string]> = [
				["hole", "delete value[1];"],
				["string-element", 'value[1] = "7";'],
				["bound-callback", `callback = callback.bind({ offset: ${bump} });`],
			];
			if (!sort)
				transitions.push(
					["write-next-element", "mutate = true;"],
					["throw-in-callback", "fail = true;"],
				);
			const [transitionKind, transition] = choose(transitions);
			// A sort may compare different pairs on different engines. Only its final order is observable here.
			if (sort)
				return {
					setup: `const value = [4, 3, 1, 2];
let callback = function(a, b) { return this ? b - a : a - b; };`,
					transitionKind,
					transition,
					result: 'result.join("|")',
					observations: [["lastOwn", "Object.hasOwn(value, 3)"]],
				};
			let answer = "n > 2";
			if (reduce) answer = "sum + n";
			if (operation === "value.every(callback)") answer = "n < 4";
			if (operation === "value.map(callback)") answer = "n";
			return {
				setup: `const value = [1, 3, 2, 4];
let mutate = false, fail = false, total = 0;
let callback = function(${reduce ? "sum, " : ""}item, index, array) {
  calls++;
  if (mutate && index === 0) array[1] = array[1] === 8 ? 2 : 8;
  if (fail && index === 1) throw new RangeError();
  const n = Number(item ?? 0) + (this?.offset ?? 0);
  total += n;
  return ${answer};
};`,
				transitionKind,
				transition,
				result: 'Array.isArray(result) ? result.join("|") : result',
				observations: [
					["calls", "calls"],
					["total", "total"],
					["secondOwn", "Array.isArray(result) && Object.hasOwn(result, 1)"],
				],
			};
		},
	},
	{
		name: "builtin",
		primordials: "mutable",
		operations: ["append()", "iterate()"],
		scenario(choose, operation) {
			const element = choose([2, 5, 9]);
			if (operation === "iterate()")
				return {
					setup: `const value = [1, 2];
function iterate() { let sum = 0; for (const n of value) sum += n; return sum; }`,
					transitionKind: "own-iterator",
					transition: `value[Symbol.iterator] = function*() { calls++; yield ${element}; };`,
					cleanup: "delete value[Symbol.iterator];",
					observations: [["calls", "calls"]],
				};
			return {
				setup: `const value = [];
const original = Array.prototype.push;
function append() { value.length = 0; return value.push(1); }`,
				transitionKind: "replace-push",
				transition: `Array.prototype.push = function(...items) {
    if (this === value) { calls++; return original.call(this, ${element}); }
    return Reflect.apply(original, this, items);
  };`,
				cleanup: "Array.prototype.push = original;",
				observations: [
					["first", "value[0]"],
					["calls", "calls"],
				],
			};
		},
	},
	{
		name: "array-receiver",
		operations: ["value[1]", "1 in value", "Object.keys(value)", "write()"],
		scenario(choose) {
			const n = choose([2, 5, 7]);
			const [transitionKind, transition] = choose([
				[
					"proxy",
					`value = new Proxy(value, {
    get(target, key, receiver) { calls++; return Reflect.get(target, key, receiver); },
    set(target, key, x, receiver) { calls++; return Reflect.set(target, key, x, receiver); },
    has(target, key) { calls++; return Reflect.has(target, key); },
    ownKeys(target) { calls++; return Reflect.ownKeys(target); }
  });`,
				],
				["freeze", "Object.freeze(value);"],
				["seal", "Object.seal(value);"],
				["non-extensible", "Object.preventExtensions(value);"],
				["fixed-length", 'Object.defineProperty(value, "length", { writable: false });'],
				[
					"index-accessor",
					`Object.defineProperty(value, "1", {
    get() { calls++; return cell; }, set(x) { calls++; cell = x; }
  });`,
				],
				[
					"inherited-index",
					`delete value[1];
  const proto = Object.create(Array.prototype);
  proto[1] = ${n}; Object.setPrototypeOf(value, proto);`,
				],
			] as const);
			return {
				setup: `let value = [0, 1], cell = ${n};
function write() {
  value[1] = ${n};
  value[2] = ${n + 1};
  value.length = 2;
  return value[1];
}`,
				transitionKind,
				transition,
				result: 'Array.isArray(result) ? result.join("|") : result',
				observations: [
					["calls", "calls"],
					["length", "value.length"],
					["index", "value[1]"],
					["own", "Object.hasOwn(value, 1)"],
				],
			};
		},
	},
	{
		name: "typed-array",
		operations: ["store()"],
		scenario(choose) {
			const [type, initial, converted] = choose([
				["Int8Array", "1", "255"],
				["Uint8Array", "1", "-1"],
				["Uint8ClampedArray", "1", "2.5"],
				["Int16Array", "1", "65535"],
				["Uint16Array", "1", "-2"],
				["Int32Array", "1", "4294967295"],
				["Uint32Array", "1", "-2"],
				["Float32Array", "1", "16777217"],
				["Float64Array", "1", "-0"],
				["BigInt64Array", "1n", "18446744073709551615n"],
				["BigUint64Array", "1n", "-1n"],
			] as const);
			const [transitionKind, transition] = choose([
				["convert-element", `input = ${converted};`],
				["past-end", "slot = value.length;"],
				["negative-index", "slot = -1;"],
				["coerce-object", `input = { valueOf() { calls++; return ${converted}; } };`],
			] as const);
			return {
				setup: `const value = new ${type}(2);
let slot = 1, input = ${initial};
function store() { value[slot] = input; return value[slot]; }`,
				transitionKind: `${type}-${transitionKind}`,
				transition,
				observations: [
					["first", "value[0]"],
					["last", "value[1]"],
					["own", "Object.hasOwn(value, slot)"],
					["calls", "calls"],
				],
			};
		},
	},
	{
		name: "bigint",
		operations: [
			"value + 1n",
			"value * -3n",
			"value << shift",
			"value >> shift",
			"value % 7n",
		],
		scenario(choose) {
			const bits = choose([64, 128]);
			const offset = choose([-1, 0, 1]);
			const sign = choose([1, -1]);
			const shift = choose([1, 63, 64, 127, 128]);
			return {
				setup: `let value = 3n; const shift = ${shift}n;`,
				transitionKind: `boundary-${bits}`,
				transition: `value = ${BigInt(sign) * (2n ** BigInt(bits) + BigInt(offset))}n;`,
				observations: [["input", "value"]],
			};
		},
	},
	{
		name: "regexp",
		operations: [
			"matched(pattern.exec(text))",
			"matched(pattern.test(text))",
			'text.replace(pattern, "<$2:$1>")',
			"text.split(pattern)",
		],
		scenario(choose, operation) {
			const [transitionKind, transition] = choose([
				["sticky", "pattern = /([ab])(2)?/y;"],
				["global-last-index", "pattern.lastIndex = 2;"],
				["unicode", "pattern = /(\\u{1f680})(b)?/gu;"],
				["lookbehind", "pattern = /(?<=a)(2)(b)?/g;"],
				["unmatched-capture", 'text = "bab";'],
			] as const);
			let setup = 'let pattern = /([ab])(2)?/g; let text = "a2b\\ud83d\\ude80b";';
			const observations: Array<Observation> = [["lastIndex", "pattern.lastIndex"]];
			if (operation.startsWith("matched(")) {
				// A final miss resets lastIndex and would hide earlier successful matches.
				setup += `
let lastMatch;
function matched(hit) {
  if (hit) { calls++; lastMatch = hit; }
  return hit;
}`;
				observations.push(
					["matches", "calls"],
					[
						"lastMatch",
						"Array.isArray(lastMatch) ? JSON.stringify(lastMatch) : lastMatch",
					],
					["matchIndex", "lastMatch?.index"],
				);
			}
			return {
				setup,
				transitionKind,
				transition,
				result:
					'result === null ? "null" : Array.isArray(result) ? JSON.stringify(result) : result',
				observations,
			};
		},
	},
	{
		name: "json",
		operations: ["JSON.parse(text, reviver).n", "JSON.stringify(value, replacer, space)"],
		scenario(choose, operation) {
			if (operation === "JSON.parse(text, reviver).n") {
				const [transitionKind, transition] = choose([
					[
						"reviver",
						'reviver = (key, x) => { calls++; return key === "n" ? x + 3 : x; };',
					],
					[
						"reviver-delete",
						'reviver = (key, x) => { calls++; return key === "n" ? undefined : x; };',
					],
					["signed-zero", "text = '{\"n\":-0}';"],
					["overflow", "text = '{\"n\":1e400}';"],
				] as const);
				return {
					setup: "let text = '{\"n\":1}'; let reviver;",
					transitionKind,
					transition,
					observations: [["calls", "calls"]],
				};
			}
			const [transitionKind, transition] = choose([
				["to-json", "value.toJSON = function(key) { calls++; return [this.n, key]; };"],
				[
					"replacer",
					'replacer = (key, x) => { calls++; return key === "n" ? undefined : x; };',
				],
				["indent", 'space = "  ";'],
				["nonfinite", "value.n = Infinity;"],
				["signed-zero", "value.n = -0;"],
			] as const);
			return {
				setup: "const value = { n: 1, a: [2] }; let replacer, space;",
				transitionKind,
				transition,
				observations: [["calls", "calls"]],
			};
		},
	},
	{
		name: "closure-map",
		operations: ["lookup()", "lookup() + lookup()"],
		scenario(choose) {
			const [key, transitionKind] = choose([
				["NaN", "nan-key"],
				['"1"', "string-key"],
				["marker", "object-key"],
				["1n", "bigint-key"],
			] as const);
			return {
				setup: `const marker = {};
let key = 1;
function makeLookup() {
  const values = new Map([[1, 2], [NaN, 3], ["1", 4], [marker, 5], [1n, 6]]);
  return () => { calls++; return values.get(key); };
}
const lookup = makeLookup();`,
				transition: `key = ${key};`,
				transitionKind,
				observations: [["calls", "calls"]],
			};
		},
	},
];

export const maxPhaseIterations = 262144;
export const familyNames = families.map((family) => family.name);

export interface Program {
	source: string;
	family: string;
	primordials?: "mutable";
	operation: string;
	// Older standalone generators return only the correctness workload.
	transitionKind?: string;
	choices: Array<number>;
	labels: Array<string>;
}

export function generate(seed: number, recipe?: ReadonlyArray<number>): Program {
	if (!Number.isInteger(seed) || seed < 0 || seed > 0xffffffff)
		throw new Error("Invalid uint32 seed");
	let state = seed || 0x9e3779b9;
	const choices: Array<number> = [];
	const choose: Choose = (options) => {
		state ^= state << 13;
		state ^= state >>> 17;
		state ^= state << 5;
		const original = Math.floor(((state >>> 0) / 4294967296) * options.length);
		const choice = recipe ? recipe[choices.length] : original;
		if (
			choice === undefined ||
			!Number.isInteger(choice) ||
			choice < 0 ||
			choice > original
		)
			throw new Error("Invalid reduction recipe for seed");
		choices.push(choice);
		return options[choice]!;
	};
	const family = choose(families);
	const operation = choose(family.operations);
	const {
		setup,
		transition,
		transitionKind,
		cleanup,
		result = "result",
		observations,
	} = family.scenario(choose, operation);
	const rounds = choose([4, 8, 16, 48]);
	const warmup = choose([0, 8, 16]);
	if (recipe && recipe.length !== choices.length)
		throw new Error("Invalid reduction recipe for seed");
	const fields: Array<Observation> = [
		["result", result],
		["error", "error"],
		...observations,
	];
	const labels = ["before", "after"].flatMap((phase) =>
		fields.map(([field]) => `${phase}.${field}`),
	);
	const emit = fields.map(
		([label, expression]) => `observe(phase + ".${label}", ${expression}, timed);`,
	);
	let afterPhase = `${transition}
const after = sample("after", afterCount);
return [before, after];`;
	if (cleanup)
		afterPhase = `try {\n  ${afterPhase.replaceAll("\n", "\n  ")}\n} finally { ${cleanup} }`;
	const source = `"use strict";
function observe(label, v, timed) {
  let text = typeof v + ":" + String(v);
  if (Object.is(v, -0)) text = "number:-0";
  if (typeof v === "string" && !label.endsWith(".error")) {
    text = "utf16:";
    for (let i = 0; i < v.length; i++) text += v.charCodeAt(i).toString(16).padStart(4, "0");
  }
  if (timed) console.error(label + "=" + text);
  else console.log(label + "=" + text);
}
function scenario(beforeCount, afterCount, calibrate) {
  let calls = 0;
  ${setup}
  function read() { return ${operation}; }
  function sample(phase, count) {
    const timed = count > 0;
    let iterations = count || ${rounds};
    let result;
    let error;
    let elapsed;
    while (true) {
      const start = timed ? performance.now() : 0;
      for (let i = 0; i < iterations; i++) {
        try { result = read(); } catch (e) { error = e.name; }
      }
      elapsed = timed ? performance.now() - start : 0;
      if (!calibrate || elapsed >= 3 || iterations >= ${maxPhaseIterations}) break;
      iterations *= 4;
    }
    if (!calibrate) {
      ${emit.join("\n      ")}
      if (timed) console.error("fuzz-time " + phase + " " + iterations + " " + elapsed);
    }
    return iterations;
  }
  ${warmup ? `for (let i = 0; i < ${warmup}; i++) read();\n  ` : ""}const before = sample("before", beforeCount);
  ${afterPhase.replaceAll("\n", "\n  ")}
}
scenario(0, 0, false);
if (process.argv[2] === "calibrate") {
  const counts = scenario(64, 64, true);
  scenario(counts[0], counts[1], false);
} else if (process.argv[2] === "measure") {
  scenario(Number(process.argv[3]), Number(process.argv[4]), false);
}
`;
	return {
		source,
		family: family.name,
		primordials: family.primordials,
		operation,
		transitionKind,
		choices,
		labels,
	};
}
