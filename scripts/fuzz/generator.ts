// Historical replay loads this file alone from the recorded revision.
type Choose = <T>(options: ReadonlyArray<T>) => T;
type Observation = [label: string, expression: string];
interface Family {
	name: string;
	operations: Array<string>;
	scenario: (choose: Choose) => {
		setup: string;
		transition: string;
		transitionKind: string;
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
];
function integerTransition(literal: string): string {
	if (literal.endsWith("n")) return "bigint";
	const n = Number(literal);
	if (Number.isNaN(n)) return "nan";
	if (Object.is(n, -0)) return "signed-zero";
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
];

export const maxPhaseIterations = 262144;
export const familyNames = families.map((family) => family.name);

export interface Program {
	source: string;
	family: string;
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
	const { setup, transition, transitionKind, observations } = family.scenario(choose);
	const rounds = choose([4, 8, 16, 48]);
	const warmup = choose([0, 8, 16]);
	if (recipe && recipe.length !== choices.length)
		throw new Error("Invalid reduction recipe for seed");
	const fields: Array<Observation> = [
		["result", "result"],
		["error", "error"],
		...observations,
	];
	const labels = ["before", "after"].flatMap((phase) =>
		fields.map(([field]) => `${phase}.${field}`),
	);
	const emit = fields.map(
		([label, expression]) => `observe(phase + ".${label}", ${expression}, timed);`,
	);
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
  ${transition}
  const after = sample("after", afterCount);
  return [before, after];
}
scenario(0, 0, false);
if (process.argv[2] === "calibrate") {
  const counts = scenario(64, 64, true);
  scenario(counts[0], counts[1], false);
} else if (process.argv[2] === "measure") {
  scenario(Number(process.argv[3]), Number(process.argv[4]), false);
}
`;
	return { source, family: family.name, operation, transitionKind, choices, labels };
}
