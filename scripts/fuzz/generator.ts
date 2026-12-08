import { builtinFamilies } from "./builtins/families.ts";

type Choose = <T>(options: ReadonlyArray<T>) => T;
type Observation = [label: string, expression: string];
interface Scenario {
	operation?: string;
	beforeRead?: string;
	harness?: string;
	setup: string;
	transition: string;
	transitionKind: string;
	eval?: true;
	realms?: true;
	intl?: true;
	temporal?: true;
	cleanup?: string;
	resource?: { setup: string; cleanup: string };
	result?: string;
	observations: Array<Observation>;
	async?: boolean;
	// The raw result differs between runs or engines, such as a clock, a random number
	// or implementation-defined source text, so consumers and carried forms see only
	// its type.
	volatile?: boolean;
	imports?: string;
	files?: Record<string, string>;
}
export interface Family {
	name: string;
	primordials?: "mutable";
	operations: Array<string>;
	scenario: (choose: Choose, operation: string) => Scenario;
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

// A case-local prototype keeps inherited accessors away from the harness and other scenarios.
function inheritedGetter(receiver: string, key: string, body: string): string {
	return `Object.setPrototypeOf(${receiver}, { __proto__: Object.getPrototypeOf(${receiver}), get [${key}]() { ${body} } });`;
}

const asyncOperations: Record<string, string> = {
	"chain()": 'answer = await left.then(v => { order.push("link"); return v + 1; });',
	"all()": 'answer = (await Promise.all([left, right])).join(",");',
	"allSettled()":
		'answer = (await Promise.allSettled([left, right])).map(s => s.status).join(",");',
	"race()": "answer = await Promise.race([left, right]);",
	"forAwait()": `async function* sequence() { yield left; yield right; }
    answer = 0;
    for await (const value of sequence()) { order.push("yield"); answer += value; }`,
};

function change(choose: Choose, variants: ReadonlyArray<readonly [string, string]>) {
	const [transitionKind, transition] = choose(variants);
	return { transitionKind, transition };
}

const textChanges = [
	["empty", 'text = "";'],
	["accented", 'text = "aéa";'],
	["surrogate-pair", 'text = "a\\u{1f680}a";'],
	["lone-high-surrogate", 'text = "a\\ud800a";'],
	["lone-low-surrogate", 'text = "a\\udc00a";'],
	["replacement-character", 'text = "a\\ufffda";'],
] as const;

function commonJS(binding: string, source: string) {
	const file = `${binding}.cjs`;
	return {
		imports: `import ${binding} from "./${file}";`,
		files: { [file]: `module.exports = ${source};\n` },
	};
}

const generatorSteps: Record<string, string> = {
	"resume()": "iterator.next(sent)",
	"close()": "iterator.return(sent)",
	"raise()": "iterator.throw(new RangeError())",
};
const generatorLoops: Record<string, string> = {
	"head()": "const [head] = walk(); return head;",
	"spread()": 'return [...walk()].join(",");',
	"breakLoop()":
		"let seen; for (const value of walk()) { seen = value; break; } return seen;",
};

const streamCollectors: Record<string, { imports: string; consume: string }> = {
	"collectPipeline()": {
		imports:
			'import { Readable, Writable } from "node:stream";\nimport { pipeline } from "node:stream/promises";',
		consume: `await pipeline(input, new Writable({ objectMode: true,
    write(item, encoding, done) { collected.push(item.n); done(); }
  }));`,
	},
	"collectIterator()": {
		imports: 'import { Readable } from "node:stream";',
		consume: "for await (const item of input) collected.push(item.n);",
	},
	"collectTransform()": {
		imports: 'import { Readable, Transform } from "node:stream";',
		consume: `const transformed = input.pipe(new Transform({ objectMode: true,
    transform(item, encoding, done) { done(null, { text: String(item.n) }); },
    flush(done) { this.push({ text: "end" }); done(); }
  }));
  for await (const item of transformed) collected.push(item.text);`,
	},
};

const batchOperations: Record<string, string> = {
	"settleBatch()": `const entries = await Promise.allSettled(jobs);
  answer = entries.map(e => e.status === "fulfilled" ? e.value : e.reason.name).join(",");`,
	"firstFulfilled()": `try { answer = await Promise.any(jobs); }
  catch (e) { answer = e.name + ":" + e.errors.map(reason => reason.name).join(","); }`,
	"awaitEach()": `answer = "";
  for (const job of jobs) {
    try { answer += ":" + await job; }
    catch (e) { answer += ":" + e.name; }
  }`,
};

const arrayMutations: Record<string, string> = {
	"pushPop()": "total += weight(values.pop()); values.push(item, item);",
	"shiftUnshift()": "total += weight(values.shift()); values.unshift(item, item);",
	"spliceMiddle()":
		"const removed = values.splice(1, 2, item); total += removed.length + weight(removed[0]);",
	"truncateRefill()":
		"total += values.length + weight(values[values.length - 1]); values.length = 0; values.push(item, 2, 3);",
};

const viewMutations: Record<string, string> = {
	"overlapSet()": "view.set(view.subarray(from, from + 3), to);",
	"overlapCopyWithin()": "view.copyWithin(to, from, from + 3);",
	"sortWindow()": "view.subarray(from, from + 3).sort();",
};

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
						transitionKind: "inherited-index-getter",
						transition: `delete value[slot]; ${inheritedGetter(
							"value",
							"slot",
							`return ${literal};`,
						)}`,
					},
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
		operations: [
			"value.x",
			"Object.hasOwn(value, 'x')",
			"value.x + 1",
			"value.y",
			"readNested()",
			"sumFields()",
			"sumMethods()",
			"readWarm()",
			"readDictionary()",
		],
		scenario(choose, operation) {
			if (operation === "readWarm()") {
				// The site warms on one layout; the transition adds layouts that differ in key
				// order and extra fields, past any polymorphic limit.
				const added = choose([3, 7, 15]);
				return {
					setup: `const records = [{ value: 1, weight: 2 }];
function readWarm() {
  let total = 0;
  for (const record of records) total += record.value * record.weight;
  return total;
}`,
					transitionKind: `warm-to-${added + 1}-layouts`,
					transition: `for (let i = 0; i < ${added}; i++) {
  records.push(i % 2 === 0
    ? { ["extra" + i]: i, weight: 1, value: i + 2 }
    : { weight: 3, value: i, ["extra" + i]: -i });
}`,
					observations: [
						["records", "records.length"],
						["keys", 'Object.keys(records[records.length - 1]).join(",")'],
					],
				};
			}
			if (operation === "readDictionary()") {
				const literal = choose(integers);
				const [transitionKind, transition] = choose([
					["delete-middle", "delete record.b;"],
					[
						"many-properties",
						'for (let i = 0; i < 48; i++) record["extra" + i] = i; delete record.extra3;',
					],
					[
						"accessor-sibling",
						`Object.defineProperty(record, "a", { get() { calls++; return ${literal}; }, configurable: true });`,
					],
					[
						"prototype-dictionary",
						'for (let i = 0; i < 48; i++) base["p" + i] = i; delete base.p0; delete base.inherited; base.inherited = 9;',
					],
					["delete-reinsert-read", `delete record.value; record.value = ${literal};`],
				] as const);
				return {
					setup: `const base = { inherited: 5 };
const record = Object.assign(Object.create(base), { a: 1, b: 2, value: 3, c: 4 });
function readDictionary() { return record.value + record.c + record.inherited + record.a; }`,
					transitionKind,
					transition,
					observations: [
						["keys", 'Object.keys(record).join(",")'],
						["calls", "calls"],
					],
				};
			}
			if (operation === "sumFields()" || operation === "sumMethods()") {
				const width = choose([2, 4, 8]);
				const increment = choose([1, 3, 7]);
				const layouts = [
					"value: 1, bias: 1, factor: 2, score",
					"score, value: 2, bias: 1, factor: 2",
					"bias: 1, value: 3, score, factor: 2",
					"factor: 2, score, value: 4, bias: 1",
					"value: 5, factor: 2, score, bias: 1",
					"score, bias: 1, value: 6, factor: 2",
					"bias: 1, score, factor: 2, value: 7",
					"factor: 2, value: 8, bias: 1, score",
				];
				const records = layouts.slice(0, width).map((fields) => `{ ${fields} }`);
				const read = operation === "sumFields()" ? "record.value" : "record.score()";
				return {
					setup: `function score() { return this.value * this.factor + this.bias; }
const records = [${records.join(", ")}], first = records[0];
function ${operation} {
  let total = 0;
  for (const record of records) total += ${read};
  return total;
}`,
					transitionKind: `reinsert-field-${width}-layouts`,
					transition: `const saved = first.value; delete first.value; first.value = saved + ${increment};`,
					observations: [
						["records", "records.length"],
						["keys", 'Object.keys(first).join(",")'],
					],
				};
			}
			if (operation === "readNested()") {
				const width = choose([5, 6, 8, 12]);
				const receivers = Array.from(
					{ length: width },
					(_, i) =>
						`{ tag${i}: ${i}, item: { slot${i}: ${i}, child: { value: ${i + 1} } } }`,
				);
				return {
					setup: `const receivers = [${receivers.join(", ")}];
let active = 1;
function readNested() {
  let total = 0;
  for (let i = 0; i < active; i++) total += receivers[i].item.child.value;
  return total;
}`,
					transitionKind: "megamorphic-nested-read",
					transition: `active = receivers.length; const child = receivers[active - 1].item.child;
delete child.value; ${inheritedGetter("child", '"value"', "calls++; return 7;")}`,
					observations: [
						["receivers", "active"],
						["getterCalls", "calls"],
					],
				};
			}
			const literal = choose(integers);
			return {
				setup: "const value = { x: 1, y: 2 };",
				...choose([
					{ transitionKind: "delete", transition: "delete value.x;" },
					{
						transitionKind: "inherited-getter",
						transition: `delete value.x; ${inheritedGetter(
							"value",
							'"x"',
							`calls++; return ${literal};`,
						)}`,
					},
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
		operations: [
			"state.visit(0)",
			"state.visit(2)",
			"state.visit(0) + state.visit(2)",
			"evaluated()",
			"constructed(input)",
		],
		scenario(choose, operation) {
			if (operation === "evaluated()" || operation === "constructed(input)") {
				const input = choose([3, 5, 9]);
				const direct = operation === "evaluated()";
				return {
					eval: true,
					setup: `let input = 2;
${direct ? 'const evaluated = eval("() => input + 1");' : 'const constructed = Function("n", "return n * 2");'}`,
					transitionKind: direct ? "eval-captured-binding" : "function-argument",
					transition: `input = ${input};`,
					observations: [["input", "input"]],
				};
			}
			const binding = choose(["let", "var"]);
			const [steps, transitionKind] = choose([
				["[0, 1]", "integer-steps"],
				["[0.5, 1.5]", "fractional-steps"],
				['[0.5, "x"]', "mixed-steps"],
				["[2147483647, 2147483648]", "wide-steps"],
				["[]", "empty-steps"],
				[
					"Object.assign(Object.create({ get 1() { calls++; return 7; } }), { 0: 2, length: 2 })",
					"inherited-step",
				],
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
		operations: [
			"value.x",
			"value.read()",
			"Base.prototype.read.call(value)",
			"describe.call(other)",
			'value.get("entry")',
			"value.slice(1)",
			"chain()",
		],
		scenario(choose, operation) {
			if (operation === "describe.call(other)")
				return {
					setup: `class Fault extends Error {
  describe = () => this.message;
}
const value = new Fault("first"), other = new Fault("other");
let describe = value.describe;`,
					...change(choose, [
						["edit-message", 'value.message = "edited";'],
						["borrow-arrow", "describe = other.describe;"],
					]),
					observations: [["errorSubclass", "value instanceof Error"]],
				};
			if (operation === 'value.get("entry")')
				return {
					setup: `class Table extends Map {
  get(key) { calls++; return super.get(key); }
}
let value = new Table([["entry", 1]]);`,
					...change(choose, [
						["update-entry", 'value.set("entry", 3);'],
						["base-map", 'value = new Map([["entry", 2]]);'],
					]),
					observations: [["overrides", "calls"]],
				};
			if (operation === "value.slice(1)" || operation === "chain()") {
				const promise = operation === "chain()";
				const parent = promise ? "Promise" : "Array";
				return {
					async: promise,
					setup: `class Items extends ${parent} {
  static get [Symbol.species]() { calls++; return species; }
}
let species = Items;
${promise ? "const value = Items.resolve(1); let subclass; function chain() { const next = value.then(n => n + 1); subclass = next instanceof Items; return next; }" : "const value = new Items(1, 2, 3);"}`,
					...change(choose, [
						["base-species", `species = ${parent};`],
						["default-species", "species = null;"],
					]),
					result: promise ? "result" : 'result?.join(",")',
					observations: [
						["subclass", promise ? "subclass" : "result instanceof Items"],
						["speciesReads", "calls"],
					],
				};
			}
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
				[
					'Object.assign(Object.create({ get length() { return 5; }, get charCodeAt() { return String.prototype.charCodeAt; }, get slice() { return String.prototype.slice; } }), { toString() { return "boxed"; } })',
					"inherited-string-method",
				],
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
					["input", "String(value)"],
					["length", "value.length"],
				],
			};
		},
	},
	{
		name: "control",
		operations: [
			"consume(false)",
			"consume(true)",
			"complete(false)",
			"complete(true)",
			'handle("catch")',
			'handle("rethrow")',
			'handle("replace")',
		],
		scenario(choose, operation) {
			if (operation.startsWith("handle(")) {
				const code = choose([3, 5, 9]);
				return {
					setup: `class CaseError extends Error {
  constructor(code) { super(); this.code = code; }
}
let failing = false, trace, sameError;
function handle(mode) {
  let original;
  trace = "try";
  sameError = undefined;
  try {
    try {
      if (failing) throw new CaseError(${code});
      return 1;
    } catch (e) {
      trace += ",catch";
      calls++;
      original = e;
      if (mode === "catch") return e.code;
      throw e;
    } finally {
      trace += ",finally";
      if (failing && mode === "replace") throw new CaseError(${code + 1});
    }
  } catch (e) {
    trace += ",outer";
    sameError = e === original;
    return e instanceof CaseError ? e.code : -1;
  }
}`,
					transitionKind: "normal-to-throw",
					transition: "failing = true;",
					observations: [
						["caught", "calls"],
						["trace", "trace"],
						["sameError", "sameError"],
					],
				};
			}
			const limit = choose([3, 4, 5]);
			if (operation.startsWith("complete"))
				return {
					setup: `let policy = { mode: 0 }, readers;
function complete(willReturn) {
  readers = [];
  outer: for (let i = 0; i < ${limit}; i++) {
    for (let j = 0; j < 2; j++) {
      readers.push(() => i * 10 + j);
      if (i !== 1 || j !== 1) continue;
      try {
        if (willReturn) return i;
        break outer;
      } finally {
        switch (policy.mode) {
          case 1:
            const captured = i + j;
            readers.push(() => captured);
          case 2: continue outer;
          case 3: return -i;
          case 4: break outer;
        }
      }
    }
  }
  return readers.length;
}`,
					...change(choose, [
						["fallthrough-continue", "policy = Object.create({ mode: 1 });"],
						["finally-return", "policy = { get mode() { calls++; return 3; } };"],
						["finally-break", "policy.mode = 4;"],
					]),
					observations: [
						["captured", 'readers.map(read => read()).join(",")'],
						["getterCalls", "calls"],
					],
				};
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
					{
						transitionKind: "inherited-gate",
						transition: "gate = Object.create({ get x() { return 7; } });",
					},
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
						transitionKind: "inherited-argument-getter",
						transition: "args = [Object.create({ get x() { return 8; } }), [3], 2];",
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
				[undefined, "inherited-method"],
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
				transition:
					key === undefined
						? inheritedGetter("map", '"get"', "calls++; return Map.prototype.get;") +
							inheritedGetter("set", '"has"', "calls++; return Set.prototype.has;")
						: `key = ${key};`,
				transitionKind,
				observations: [
					["mapped", "map.get(key)"],
					["member", "set.has(key)"],
					["mapSize", "map.size"],
					["setSize", "set.size"],
					["methodReads", "calls"],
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
			"value.map(callback, receiver)",
			"value.some(callback, receiver)",
			"value.flatMap(callback)",
			"value.findLast(callback)",
			"value.findLastIndex(callback)",
			"Array.prototype.map.call(value, callback)",
			"value.toSorted(callback)",
		],
		scenario(choose, operation) {
			const bump = choose([1, 2, 4]);
			const sort =
				operation === "value.sort(callback)" || operation === "value.toSorted(callback)";
			const reduce = operation === "value.reduce(callback, 0)";
			const transitions: Array<[kind: string, change: string]> = [
				["hole", "delete value[1];"],
				["string-element", 'value[1] = "7";'],
				["bound-callback", `callback = callback.bind({ offset: ${bump} });`],
				[
					"generator-input",
					`value = [...(function* () { for (let i = 0; i < ${bump + 5}; i++) yield i % 4; })()];`,
				],
				["iterator-input", "value = Array.from(new Set([5, 1, 3, 2, 4]).values());"],
			];
			if (!sort)
				transitions.push(
					[
						"inherited-index-getter",
						`delete value[1]; ${inheritedGetter("value", "1", `return ${bump};`)}`,
					],
					[
						"callback-this-getter",
						`callback = callback.bind(Object.create({ get offset() { return ${bump}; } }));`,
					],
					["write-next-element", "mutate = true;"],
					["throw-in-callback", "fail = true;"],
				);
			else
				transitions.push([
					"equal-sort-keys",
					"value = [21, 12, 11, 22]; callback = (a, b) => Math.trunc(a / 10) - Math.trunc(b / 10);",
				]);
			if (operation === "Array.prototype.map.call(value, callback)")
				transitions.push([
					"array-like",
					"value = Object.assign(Object.create({ get 1() { return 7; } }), { 0: 2, 3: 4, length: 4 });",
				]);
			const [transitionKind, transition] = choose(transitions);
			// A sort may compare different pairs on different engines. Only its final order is observable here.
			if (sort)
				return {
					setup: `let value = [4, 3, 1, 2];
let callback = function(a, b) { return this ? b - a : a - b; };`,
					transitionKind,
					transition,
					result: 'result.join("|")',
					observations: [["lastOwn", "Object.hasOwn(value, 3)"]],
				};
			let answer = "n > 2";
			if (reduce) answer = "sum + n";
			if (operation === "value.every(callback)") answer = "n < 4";
			if (operation.includes(".map")) answer = "n";
			if (operation === "value.flatMap(callback)") answer = "[n, , n + 1]";
			return {
				setup: `let value = [1, 3, 2, 4];
const receiver = { offset: ${bump} };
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
					...choose([
						{
							transitionKind: "own-iterator",
							transition: `value[Symbol.iterator] = function*() { calls++; yield ${element}; };`,
						},
						{
							transitionKind: "inherited-iterator",
							transition: inheritedGetter(
								"value",
								"Symbol.iterator",
								`calls++; return function*() { yield ${element}; };`,
							),
						},
					]),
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
				[
					"inherited-index-getter",
					`delete value[1]; ${inheritedGetter("value", "1", `calls++; return ${n};`)}`,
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
		operations: ["store()", ...Object.keys(viewMutations)],
		scenario(choose, operation) {
			if (operation !== "store()") {
				const type = choose(["BigInt64Array", "BigUint64Array"]);
				const first = choose(["-1n", "-4n", "9007199254740993n"]);
				return {
					setup: `const initial = new ${type}([${first}, 20n, 3n, 2n]);
const backing = new ${type}([91n, 0n, 0n, 0n, 0n, 92n]);
const view = backing.subarray(1, 5);
let from = 0, to = 1;
function ${operation} {
  view.set(initial);
  ${viewMutations[operation]}
  return view[1];
}`,
					transitionKind: `${type}-shift-window`,
					transition: "from = 1; to = 0;",
					observations: [["backing", 'backing.join(",")']],
				};
			}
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
				[
					"inherited-coercion",
					`input = Object.create({ get valueOf() { calls++; return () => ${converted}; } });`,
				],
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
			"BigInt.asIntN(width, value)",
			"BigInt.asUintN(width, value)",
		],
		scenario(choose, operation) {
			const bits = choose([64, 128]);
			const offset = choose([-1, 0, 1]);
			const sign = choose([1, -1]);
			const argument = operation.startsWith("BigInt.")
				? `width = ${choose([0, 1, 8, 63, 64, 128])}`
				: `shift = ${choose([1, 63, 64, 127, 128])}n`;
			return {
				setup: `let value = 3n; const ${argument};`,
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
			"Array.from(text.matchAll(pattern), capture)",
			"text.replace(pattern, renderGroup)",
			"compile()",
		],
		scenario(choose, operation) {
			if (operation === "compile()") {
				return {
					eval: true,
					realms: true,
					imports: 'import { runInNewContext } from "node:vm";',
					setup: `const pattern = /a/g;
let source = /b/i;
function compile() {
  pattern.lastIndex = 2;
  return RegExp.prototype.compile.call(pattern, source) === pattern;
}`,
					...change(choose, [
						["cross-realm-pattern", 'source = runInNewContext("/c/u");'],
						["local-prototype", "Object.setPrototypeOf(pattern, null);"],
					]),
					observations: [
						["lastIndex", "pattern.lastIndex"],
						[
							"source",
							'Object.getOwnPropertyDescriptor(RegExp.prototype, "source").get.call(pattern)',
						],
					],
				};
			}
			const stickyFlags = operation.includes("matchAll") ? "gy" : "y";
			const [transitionKind, transition] = choose([
				[
					"sticky",
					`pattern = /(?<letter>[ab])(?<digit>2)?/${stickyFlags}; pattern.lastIndex = 2;`,
				],
				["global-last-index", "pattern.lastIndex = 2;"],
				["unicode", "pattern = /(?<letter>\\u{1f680})(?<digit>b)?/gu;"],
				["lookbehind", "pattern = /(?<=a)(?<letter>2)(?<digit>b)?/g;"],
				["unmatched-capture", 'text = "bab";'],
				[
					"inherited-exec",
					inheritedGetter(
						"pattern",
						'"exec"',
						"execReads++; return RegExp.prototype.exec;",
					),
				],
				["set-intersection", "pattern = /(?<letter>[[a-c]&&[b-d]])(?<digit>2)?/gv;"],
				["set-subtraction", "pattern = /(?<letter>[[a-c]--[b]])(?<digit>2)?/gv;"],
			] as const);
			let setup =
				'let pattern = /(?<letter>[ab])(?<digit>2)?/g; let text = "a2b\\ud83d\\ude80b";';
			if (operation.includes("matchAll"))
				setup += `
function capture(hit) { return [hit.index, hit[0], hit.groups.letter, hit.groups.digit]; }`;
			if (operation.includes("renderGroup"))
				setup += `
function renderGroup(match, first, second, offset, input, groups) {
  return "[" + offset + ":" + groups.letter + ":" + (groups.digit ?? "-") + "]";
}`;
			const observations: Array<Observation> = [["lastIndex", "pattern.lastIndex"]];
			if (transitionKind === "inherited-exec") {
				setup += "\nlet execReads = 0;";
				observations.push(["execReads", "execReads"]);
			}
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
					[
						"revived-getter",
						'reviver = (key, x) => key === "" ? Object.create({ get n() { calls++; return x.n; } }) : x;',
					],
				] as const);
				return {
					setup: "let text = '{\"n\":1}'; let reviver;",
					transitionKind,
					transition,
					observations: [["calls", "calls"]],
				};
			}
			const [transitionKind, transition] = choose([
				[
					"inherited-to-json",
					inheritedGetter(
						"value",
						'"toJSON"',
						"calls++; return function() { return [this.n]; };",
					),
				],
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
				[undefined, "inherited-lookup"],
			] as const);
			return {
				setup: `const marker = {};
let key = 1;
function makeLookup() {
  const values = new Map([[1, 2], [NaN, 3], ["1", 4], [marker, 5], [1n, 6]]);
  return { lookup() { calls++; return values.get(key); }, inherit() { ${inheritedGetter("values", '"get"', "calls++; return Map.prototype.get;")} } };
}
const { lookup, inherit } = makeLookup();`,
				transition: key === undefined ? "inherit();" : `key = ${key};`,
				transitionKind,
				observations: [["calls", "calls"]],
			};
		},
	},
	{
		name: "async-order",
		operations: Object.keys(asyncOperations),
		scenario(choose, operation) {
			const n = choose([2, 5, 11]);
			const [transitionKind, factory] = choose([
				["await-value", `() => ${n}`],
				["await-rejection", "() => Promise.reject(new RangeError())"],
				["await-chain", `() => Promise.resolve(${n}).then(v => v + 1)`],
				[
					"await-thenable",
					`() => ({ then(resolve) { order.push("then"); resolve(${n}); } })`,
				],
				[
					"queued-thenable",
					`() => Object.create({ get then() {
    order.push("get");
    return resolve => queueMicrotask(async () => { order.push("delay"); await 0; await 0; order.push("resolve"); resolve(${n}); });
  } })`,
				],
			] as const);
			return {
				async: true,
				setup: `let input = () => 1;
let order, settled;
async function ${operation} {
  order = [];
  const left = (async () => {
    try {
      const value = await input();
      order.push("left");
      return value;
    } catch (e) { order.push("left-reject"); throw e; }
  })();
  const right = Promise.resolve(${n}).then(v => {
    order.push("chain");
    return v + 1;
  }).then(v => { order.push("right"); return v; });
  const queued = new Promise(resolve => queueMicrotask(() => { order.push("micro"); resolve(); }));
  let answer;
  try {
    ${asyncOperations[operation]}
    order.push("done");
  } catch (e) { answer = e.name; order.push("caught"); }
  function settlement(p) { return p.then(v => "ok:" + v, e => "err:" + e.name); }
  const first = await settlement(left);
  const second = await settlement(right);
  await queued;
  settled = first + "," + second;
  return answer;
}`,
				transition: `input = ${factory};`,
				transitionKind,
				observations: [
					["order", 'order.join(",")'],
					["settled", "settled"],
				],
			};
		},
	},
	{
		name: "modules",
		operations: [
			"current",
			"space.current",
			"readRoute()",
			"bridge.read()",
			"space.viaPeer()",
			"readDynamic()",
			"readInterop()",
		],
		scenario(choose, operation) {
			if (operation === "readDynamic()" || operation === "readInterop()") {
				const dynamic = operation === "readDynamic()";
				const initial = choose([1, 3, 7]);
				const files: Record<string, string> = {
					"state.mjs": `import { readPeer } from "./peer.mjs";
export const initial = await Promise.resolve(${initial});
export let current = initial;
export function set(value) { current = value; }
export function read() { return readPeer(); }
`,
					"peer.mjs":
						'import { current } from "./state.mjs";\nexport function readPeer() { return current; }\n',
					"bridge.cjs": "exports.step = value => value + 1;\n",
				};
				if (dynamic)
					files["late.mjs"] = 'export { readPeer as read } from "./peer.mjs";\n';
				const reader = dynamic
					? 'async function readDynamic() { const sibling = await import("./late.mjs"); return sibling.read(); }'
					: "function readInterop() { return bridge.step(current) + namedStep(readCycle()); }";
				return {
					files,
					imports: `import { current, initial, read as readCycle, set } from "./state.mjs";
import bridge, { step as namedStep } from "./bridge.cjs";`,
					async: dynamic,
					setup: `set(initial);\n${reader}`,
					...change(choose, [
						["advance-live-export", "set(namedStep(current));"],
						["negate-live-export", "set(-bridge.step(current));"],
					]),
					observations: [
						["live", "current"],
						["cycle", "readCycle()"],
						["sameExport", "namedStep === bridge.step"],
					],
				};
			}
			const depth = choose([0, 1, 2, 3]);
			const cycle = choose([false, true]);
			const bridgeFirst = choose([false, true]);
			const getter = choose([false, true]);
			const initial = choose([1, 3, 7]);
			const [transitionKind, transition] = choose([
				["write-live-export", "space.set(current + bridge.data.step);"],
				["write-through-commonjs", "bridge.set(current * 2);"],
				["write-through-namespace", "space.set(-current);"],
			] as const);
			const trace = 'import log from "./trace.cjs";';
			const files: Record<string, string> = {
				"trace.cjs": 'module.exports = ["trace"];\n',
				"data.json": `${JSON.stringify({ initial, step: initial + 2 })}\n`,
				"bridge.cjs": `const log = require("./trace.cjs");
log.push("bridge");
exports.data = require("./data.json");
function read() { return require("./state.mjs").current; }
${getter ? "Object.setPrototypeOf(exports, { get read() { return read; } });" : "exports.read = read;"}
exports.set = v => require("./state.mjs").set(v);
`,
				"state.mjs": `${trace}
${cycle ? 'import { read } from "./peer.mjs";' : ""}
log.push("state");
export let current = 0;
export function set(v) { current = v; }
export function viaPeer() { return ${cycle ? "read()" : "current"}; }
`,
				"peer.mjs": `${trace}
import { current } from "./state.mjs";
log.push("peer");
export function read() { return current; }
`,
			};
			let route = "peer.mjs";
			for (let i = 0; i < depth; i++) {
				const next = `route-${i}.mjs`;
				files[next] = `${trace}
export { read } from "./${route}";
log.push("route-${i}");
`;
				route = next;
			}
			const bridge = 'import bridge from "./bridge.cjs";';
			const imports = `${bridgeFirst ? bridge : ""}
import { read as readRoute } from "./${route}";
import * as space from "./state.mjs";
import { current } from "./state.mjs";
${bridgeFirst ? "" : bridge}
${trace}
log.push("entry");`;
			return {
				files,
				imports,
				setup: "space.set(bridge.data.initial);",
				transition,
				transitionKind,
				observations: [
					["evaluation", 'log.join(",")'],
					["live", "current"],
					["required", "bridge.read()"],
					["namespace", 'Object.keys(space).join(",")'],
				],
			};
		},
	},
	{
		name: "buffer-codec",
		operations: [
			'Buffer.from(text, encoding).toString("utf8")',
			'Buffer.from(text, encoding).toString("hex")',
			'Buffer.from(text, encoding).toString("base64")',
			"Buffer.concat([prefix, Buffer.from(text, encoding)])",
			"Buffer.alloc(text.length, prefix[0])",
		],
		scenario(choose) {
			const n = choose([1, 2, 4]);
			return {
				setup: `const prefix = Buffer.alloc(${n}, 33);
let text = "aba", encoding = "utf8";`,
				...change(choose, [
					...textChanges,
					["hex-input", 'text = "61c3a9"; encoding = "hex";'],
					["base64-input", 'text = "YcOp"; encoding = "base64";'],
				]),
				result: 'Buffer.isBuffer(result) ? result.toString("hex") : result',
				observations: [["encoding", "encoding"]],
			};
		},
	},
	{
		name: "buffer-view",
		operations: [
			"view.readUInt16LE(0)",
			"view.readUInt32BE(0)",
			"view.writeUInt16BE(word, 1)",
			"view.writeUInt32LE(word, 0)",
			"Buffer.compare(view, expected)",
			"view.equals(expected)",
			'view.slice(1, 3).toString("hex")',
			'view.subarray(1, 3).toString("hex")',
			"view.indexOf(expected.subarray(0, 2))",
			'Buffer.concat([view, expected]).toString("hex")',
			"data.getUint32(0, little)",
			"data.setUint32(0, word, little)",
			"sliceBlob()",
		],
		scenario(choose, operation) {
			if (operation === "sliceBlob()") {
				return {
					async: true,
					setup: `const blob = new Blob([Buffer.from([16, 32, 48, 64])]);
let start = 1, end = 3;
async function sliceBlob() {
  const part = blob.slice(start, end, "TEXT/PLAIN");
  return [part.type, ...(await part.bytes())].join(",");
}`,
					...change(choose, [
						["relative-bounds", "start = -2; end = -1;"],
						["rounded-bounds", "start = 1.5; end = 3.5;"],
						["empty-range", "start = 3; end = 1;"],
					]),
					observations: [["sourceSize", "blob.size"]],
				};
			}
			if (operation.startsWith("data.")) {
				const word = choose([0x01020304, 0x7f0080ff, 0xfedcba98]);
				const little = choose([false, true]);
				return {
					setup: `const original = new ArrayBuffer(8, { maxByteLength: 16 });
let data = new DataView(original, 1), little = ${little};
const word = ${word};
data.setUint32(0, 0x12345678, false);`,
					...change(choose, [
						["reverse-endian", "little = !little;"],
						["grow-buffer", "original.resize(12);"],
						[
							"transfer-buffer",
							"data = new DataView(original.transferToFixedLength(), 1);",
						],
					]),
					observations: [
						["bytes", 'new Uint8Array(data.buffer).join(",")'],
						["length", "data.byteLength"],
						["originalLength", "original.byteLength"],
					],
				};
			}
			const word = choose([0x1234, 0xfedc]);
			return {
				setup: `const word = ${word};
const backing = Buffer.from([33, 1, 2, 3, 4, 44]);
const expected = Buffer.from([1, 2, 3, 4]);
let view = Buffer.from(expected);`,
				...change(choose, [
					["shared-slice", "view = backing.slice(1, 5); backing[1] = 9;"],
					["shared-subarray", "view = backing.subarray(1, 5); backing[1] = 9;"],
					["fresh-copy", "view = Buffer.from(backing.subarray(1, 5)); backing[1] = 9;"],
				]),
				observations: [
					["bytes", 'view.toString("hex")'],
					["backing", 'backing.toString("hex")'],
				],
			};
		},
	},
	{
		name: "text-codec",
		operations: ["encoder.encode(text)", "decoder.decode(bytes)"],
		scenario(choose, operation) {
			if (operation === "encoder.encode(text)")
				return {
					setup: 'const encoder = new TextEncoder(); let text = "aba";',
					...change(choose, textChanges),
					result: 'result?.join(",")',
					observations: [["input", "text"]],
				};
			const [transitionKind, bytes] = choose([
				["empty", []],
				["accented", [0xc3, 0xa9]],
				["surrogate-pair", [0xf0, 0x9f, 0x9a, 0x80]],
				["replacement-character", [0xef, 0xbf, 0xbd]],
				["truncated-utf8", [0x61, 0xe2, 0x82]],
			] as const);
			return {
				setup: "const decoder = new TextDecoder(); let bytes = Uint8Array.of(65);",
				transitionKind,
				transition: `bytes = Uint8Array.of(${bytes.join(", ")});`,
				observations: [["bytes", 'bytes.join(",")']],
			};
		},
	},
	{
		name: "url",
		operations: [
			"new URL(url.href).href",
			"params.toString()",
			'params.getAll("a").join("|")',
			"JSON.stringify([...params])",
			"new URLSearchParams(url.search).toString()",
			"rewrite()",
			"resolveObjectURL(id)?.size",
			"route.exec(url.href)?.pathname.groups.id",
		],
		scenario(choose, operation) {
			if (operation === "route.exec(url.href)?.pathname.groups.id")
				return {
					setup:
						'const route = new URLPattern({ pathname: "/items/:id" }); const url = new URL("https://example.test/items/one");',
					...change(choose, [
						["new-id", 'url.pathname = "/items/two";'],
						["encoded-id", 'url.pathname = "/items/a%2Fb";'],
						["missing-id", 'url.pathname = "/items/";'],
					]),
					observations: [["match", "route.test(url.href)"]],
				};
			if (operation === "resolveObjectURL(id)?.size")
				return {
					imports: 'import { resolveObjectURL } from "node:buffer";',
					setup: 'const id = URL.createObjectURL(new Blob(["bytes"]));',
					...change(choose, [
						["revoke-id", "URL.revokeObjectURL(id);"],
						[
							"revoke-another-id",
							'URL.revokeObjectURL(URL.createObjectURL(new Blob(["other"])));',
						],
					]),
					cleanup: "URL.revokeObjectURL(id);",
					observations: [],
				};
			const value = choose(["!", "é", "x + y"]);
			const rewrite =
				operation === "rewrite()"
					? `
function rewrite() {
  const copy = new URLSearchParams(url.search);
  copy.set("a", ${JSON.stringify(value)});
  copy.append("b", "v");
  return copy.toString();
}`
					: "";
			return {
				setup: `const url = new URL("../items?a=1&b=2&a=3", "https://example.test/shop/");
const params = url.searchParams;${rewrite}`,
				...change(choose, [
					["append-param", `params.append("a", ${JSON.stringify(value)});`],
					["set-param", `params.set("a", ${JSON.stringify(value)});`],
					["delete-param", 'params.delete("a");'],
					["sort-params", "params.sort();"],
					["replace-search", 'url.search = "?a=two+words&b=%2B";'],
					["empty-search", 'url.search = "";'],
				]),
				observations: [["href", "url.href"]],
			};
		},
	},
	{
		name: "posix-path",
		operations: [
			"posix.normalize(input)",
			'posix.join("/root", input)',
			'posix.relative("/root", posix.resolve("/root", input))',
			"posix.format(posix.parse(input))",
			"posix.extname(input)",
		],
		scenario(choose) {
			return {
				imports: 'import posix from "node:path/posix";',
				setup: 'let input = "dir/file.js";',
				...change(choose, [
					["empty", 'input = "";'],
					["parent-segment", 'input = "../dir/./file";'],
					["absolute", 'input = "/dir//sub/../é/";'],
					["dotfile", 'input = "dir/.config";'],
					["multiple-extensions", 'input = "./dir/file.tar.gz";'],
				]),
				observations: [["input", "input"]],
			};
		},
	},
	{
		name: "node-util",
		operations: [
			'format("%s %d %%", text, n)',
			'format("extra", record)',
			"inspect(record)",
			"inspect(text)",
			"isDeepStrictEqual(left, right)",
		],
		scenario(choose, operation) {
			if (operation === "isDeepStrictEqual(left, right)")
				return {
					imports: 'import { isDeepStrictEqual } from "node:util";',
					setup: "const left = { items: [NaN, 0] }; let right = { items: [NaN, 0] };",
					...change(choose, [
						["signed-zero", "right.items[1] = -0;"],
						["array-hole", "delete right.items[0];"],
						["different-prototype", "Object.setPrototypeOf(right, null);"],
					]),
					observations: [],
				};
			const imports = 'import { format, inspect } from "node:util";';
			if (operation.includes("record"))
				return {
					imports,
					setup: "let record = {};",
					...change(choose, [
						["numeric-field", "record = { value: 1 };"],
						["boolean-field", "record = { value: false };"],
					]),
					observations: [["field", "record.value"]],
				};
			return {
				imports,
				setup: 'let text = "hello"; const n = 4;',
				...change(choose, [
					["empty", 'text = "";'],
					["spaces", 'text = "two words";'],
					["percent", 'text = "%s";'],
				]),
				observations: [["input", "text"]],
			};
		},
	},
	{
		name: "structured-clone",
		operations: ["structuredClone(input)"],
		scenario(choose) {
			const n = choose([2, 5, 9]);
			return {
				setup: "const input = { left: { n: 1 }, right: { n: 1 }, items: [1] };",
				...change(choose, [
					["shared-child", "input.right = input.left;"],
					["nested-array", `input.items = [input.left, [${n}]];`],
					["mutated-child", `input.left.n = ${n};`],
				]),
				result: "JSON.stringify(result)",
				observations: [
					["detachedChild", "result?.left !== input.left"],
					["sharedChild", "result?.left === result?.right"],
					["arrayAlias", "result?.items[0] === result?.left"],
				],
			};
		},
	},
	{
		name: "string-format",
		operations: [
			'text.padStart(width, "ab")',
			'text.padEnd(width, "ab")',
			'text.replaceAll("a", "[$&]")',
			'text.replaceAll("a", (match, index) => { calls++; return index + match; })',
			"text.at(index)",
			"text.codePointAt(index)",
			'text.replace(/(?<letter>a)(.)?/, "$&:$1:$<letter>")',
			'text.replaceAll(/(?<letter>a)(.)?/g, "$&:$1:$<letter>")',
			'text.split("a", index).join("|")',
			"String.raw`a\\n${text}z`",
			"text.isWellFormed()",
			"text.toWellFormed()",
		],
		scenario(choose) {
			const width = choose([3, 5, 8]);
			const index = choose([-1, 0, 1, 2]);
			return {
				setup: `let text = "aba"; const width = ${width}, index = ${index};`,
				...change(choose, textChanges),
				observations: [["replacements", "calls"]],
			};
		},
	},
	{
		name: "number-format",
		operations: [
			"n.toFixed(digits)",
			"n.toPrecision(digits)",
			"n.toExponential(digits)",
			"n.toString(radix)",
			"formatter.format(n)",
			"formatter.format(evaluated())",
			"rules.selectRange(start, end)",
			"money.format(n)",
			"JSON.stringify(money.formatToParts(n))",
			"JSON.stringify(notation.formatToParts(n))",
		],
		scenario(choose, operation) {
			if (operation.includes("notation.")) {
				const locale = choose(["en-US", "de-DE", "ja-JP", "fr-FR", "hi-IN"]);
				const options = {
					notation: choose(["scientific", "engineering", "compact"]),
					compactDisplay: choose(["short", "long"]),
					roundingPriority: choose(["auto", "morePrecision", "lessPrecision"]),
					maximumSignificantDigits: 3,
					maximumFractionDigits: 1,
				};
				return {
					intl: true,
					setup: `const notation = new Intl.NumberFormat(${JSON.stringify(locale)}, ${JSON.stringify(options)}); let n = 0;`,
					...change(choose, [
						["rounds-up", "n = 999950;"],
						["negative-exponent", 'n = "-1.235e-30";'],
						["regional-magnitude", "n = 12345678;"],
					]),
					observations: [["formatted", "notation.format(n)"]],
				};
			}
			if (operation.includes("money.")) {
				const locale = choose(["en-US", "de-DE", "ja-JP", "fr-FR", "nl-NL"]);
				const currency = choose(["USD", "EUR", "JPY", "GBP", "BHD", "ZZZ"]);
				const currencyDisplay = choose(["code", "symbol", "narrowSymbol", "name"]);
				const currencySign = choose(["standard", "accounting"]);
				const options = { style: "currency", currency, currencyDisplay, currencySign };
				return {
					intl: true,
					setup: `const money = new Intl.NumberFormat(${JSON.stringify(locale)}, ${JSON.stringify(options)}); let n = 1;`,
					...change(choose, [
						["rounded-negative", 'n = "-1234.567";'],
						["negative-zero", "n = -0;"],
						["nonfinite", "n = Infinity;"],
					]),
					observations: [["currency", "money.resolvedOptions().currency"]],
				};
			}
			if (operation === "rules.selectRange(start, end)")
				return {
					intl: true,
					setup:
						'const rules = new Intl.PluralRules("sl", { maximumFractionDigits: 1 }); let start = 1, end = 2;',
					...change(choose, [
						["reversed", "start = 4; end = 1;"],
						["fractional", "end = 3.17;"],
						["nonfinite", "end = Infinity;"],
					]),
					observations: [["end", "end"]],
				};
			if (operation.startsWith("formatter.")) {
				const input = choose([12, 125, 1024]);
				const evaluated = operation === "formatter.format(evaluated())";
				return {
					intl: true,
					eval: evaluated || undefined,
					setup: `const formatter = new Intl.NumberFormat("en-US", { numberingSystem: "latn", useGrouping: false, maximumFractionDigits: 0 });
let n = 1;${evaluated ? ' const evaluated = eval("() => n + 1");' : ""}`,
					transitionKind: "larger-integer",
					transition: `n = ${input};`,
					observations: [["input", "n"]],
				};
			}
			if (operation === "n.toString(radix)") {
				const radix = choose([2, 8, 16, 36]);
				return {
					setup: `let n = 7; const radix = ${radix};`,
					...change(choose, [
						["signed-zero", "n = -0;"],
						["negative", "n = -255;"],
						["wide-integer", "n = 4294967295;"],
					]),
					observations: [["radix", "radix"]],
				};
			}
			const digits = choose([1, 2, 4]);
			return {
				setup: `let n = 12; const digits = ${digits};`,
				...change(choose, [
					["signed-zero", "n = -0;"],
					["rounding-tie", "n = 1.25;"],
					["decimal-fraction", "n = 1.005;"],
					["negative-fraction", "n = -0.00125;"],
					["exponent", "n = 1e21;"],
					["nonfinite", "n = Infinity;"],
				]),
				observations: [["input", "n"]],
			};
		},
	},
	{
		name: "number-parse",
		operations: [
			"Number.parseFloat(text)",
			"Number.parseInt(text)",
			"Number.parseInt(text, radix)",
		],
		scenario(choose) {
			const radix = choose([2, 10, 16]);
			return {
				setup: `let text = "10"; const radix = ${radix};`,
				...change(choose, [
					["empty", 'text = "";'],
					["signed-zero", 'text = " -0!";'],
					["hex-prefix", 'text = "0xfz";'],
					["incomplete-exponent", 'text = "1.25e+";'],
					["fraction-and-tail", 'text = "  -.5e2px";'],
					["infinity-and-tail", 'text = "+Infinity!";'],
				]),
				observations: [["input", "text"]],
			};
		},
	},
	{
		name: "private-brand",
		operations: [
			"Base.owns(item)",
			"Derived.owns(item)",
			"item.value",
			"update()",
			"Brand.has(owner)",
			"Brand.read.call(owner)",
		],
		scenario(choose, operation) {
			if (operation.startsWith("Brand."))
				return {
					setup: `let order = "";
class Brand {
  static #n = 2;
  static { order += this.#n; this.#n++; }
  static has(obj) { return #n in obj; }
  static read() { return this.#n; }
}
class Child extends Brand { static { order += "C"; } }
let owner = Brand;`,
					...change(choose, [
						["subclass-constructor", "owner = Child;"],
						["unbranded-instance", "owner = new Brand();"],
					]),
					observations: [["initialization", "order"]],
				};
			const n = choose([1, 3, 7]);
			return {
				setup: `let initialized = "";
class Base {
  static { initialized += "B"; }
  #n = ${n};
  static owns(obj) { return #n in obj; }
  get value() { return this.#n; }
  set value(n) { this.#n = n; }
}
class Derived extends Base {
  static { initialized += "D"; }
  #twice() { return super.value * 2; }
  static owns(obj) { return #twice in obj; }
  get value() { return this.#twice(); }
  set value(n) { super.value = n + 1; }
}
let item = new Derived();
function update() { item.value = ${n}; return item.value; }`,
				...change(choose, [
					["base-instance", "item = new Base();"],
					["unbranded-prototype", "item = Object.create(Derived.prototype);"],
					["plain-object", `item = { value: ${n} };`],
				]),
				observations: [["initialization", "initialized"]],
			};
		},
	},
	{
		name: "descriptor",
		operations: [
			'Reflect.set(obj, "field", obj.field ^ 1)',
			'Object.defineProperty(obj, "field", { value: obj.field ^ 1 }).field',
			'Reflect.defineProperty(obj, "field", { configurable: true })',
			"writeLoop()",
			"readItem()",
			"Object.isFrozen(obj)",
			"Object.isSealed(obj)",
		],
		scenario(choose, operation) {
			const n = choose([1, 5, 17]);
			if (
				["readItem()", "Object.isFrozen(obj)", "Object.isSealed(obj)"].includes(operation)
			) {
				const [kind, setup, key] = choose([
					["shaped", `const obj = { field: ${n} };`, '"field"'],
					[
						"dictionary",
						`const obj = { field: ${n} }; for (let i = 0; i < 96; i++) obj["key" + i] = i;`,
						'"field"',
					],
					["dense", `const obj = [${n}, 3];`, "0"],
				] as const);
				const level = choose(["preventExtensions", "seal", "freeze"]);
				return {
					setup: `${setup} function readItem() { return obj[${key}]; }`,
					transitionKind: `${kind}-${level}`,
					transition: `Object.${level}(obj);`,
					observations: [
						["extensible", "Object.isExtensible(obj)"],
						["writable", `Object.getOwnPropertyDescriptor(obj, ${key}).writable`],
						["configurable", `Object.getOwnPropertyDescriptor(obj, ${key}).configurable`],
					],
				};
			}
			if (operation === "writeLoop()")
				return {
					setup: `let freezeAt = -1, writes;
function writeLoop() {
  const obj = { field: ${n} };
  writes = 0;
  for (let i = 0; i < 4; i++) {
    if (i === freezeAt) Object.freeze(obj);
    if (Reflect.set(obj, "field", i)) writes++;
  }
  return obj.field;
}`,
					transitionKind: "freeze-mid-loop",
					transition: `freezeAt = ${choose([1, 2, 3])};`,
					observations: [["writes", "writes"]],
				};
			return {
				setup: `const obj = { field: ${n} };`,
				...change(choose, [
					["non-writable", 'Object.defineProperty(obj, "field", { writable: false });'],
					[
						"non-configurable",
						'Object.defineProperty(obj, "field", { configurable: false });',
					],
					["frozen", "Object.freeze(obj);"],
				]),
				observations: [
					["value", "obj.field"],
					["writable", 'Object.getOwnPropertyDescriptor(obj, "field").writable'],
					["configurable", 'Object.getOwnPropertyDescriptor(obj, "field").configurable'],
				],
			};
		},
	},
	{
		name: "coercion",
		operations: ["numeric()", "concat()", "stringify()"],
		scenario(choose) {
			const n = choose([2, 4, 8]);
			return {
				setup: `let order = "";
const value = {
  valueOf() { order += "v"; return ${n}; },
  toString() { order += "s"; return "3"; }
};
function numeric() { order = ""; return +value; }
function concat() { order = ""; return value + ""; }
function stringify() { order = ""; return String(value); }`,
				...change(choose, [
					[
						"exotic-primitive",
						'value[Symbol.toPrimitive] = hint => { order += hint; return "5"; };',
					],
					["valueof-fallback", 'value.valueOf = () => { order += "v"; return {}; };'],
					["tostring-fallback", 'value.toString = () => { order += "s"; return {}; };'],
				]),
				observations: [["order", "order"]],
			};
		},
	},
	{
		name: "short-circuit",
		operations: [
			"base?.[key()]?.value",
			"box.field ??= rhs()",
			"box.field ||= rhs()",
			"box.field &&= rhs()",
		],
		scenario(choose, operation) {
			if (operation.startsWith("base?"))
				return {
					setup:
						'let base = { child: { value: 3 } }; function key() { calls++; return "child"; }',
					...change(choose, [
						["null-base", "base = null;"],
						["missing-child", "base = {};"],
						["null-child", "base.child = null;"],
					]),
					observations: [["keys", "calls"]],
				};
			return {
				setup: `let initial = 1, writes = 0, assigned;
const box = { get field() { return initial; }, set field(next) { writes++; assigned = next; } };
function rhs() { calls++; return 7; }`,
				...change(choose, [
					["null", "initial = null;"],
					["undefined", "initial = undefined;"],
					["zero", "initial = 0;"],
					["empty-string", 'initial = "";'],
				]),
				observations: [
					["assignments", "writes"],
					["assigned", "assigned"],
					["rhsCalls", "calls"],
				],
			};
		},
	},
	{
		name: "tagged-template",
		operations: ["site()"],
		scenario(choose) {
			const n = choose([2, 3, 5]);
			return {
				setup: `let first, same, frozen, input = 1;
function tag(strings, x) {
  first ??= strings;
  same = first === strings;
  frozen = Object.isFrozen(strings) && Object.isFrozen(strings.raw);
  return strings[0] + x + strings.raw[0];
}
function leftSite() { return tag\`line\\n\${input}!\`; }
function rightSite() { return tag\`line\\n\${input}!\`; }
let site = leftSite;`,
				...change(choose, [
					["same-site", `input = ${n};`],
					["different-site", `input = ${n}; site = rightSite;`],
				]),
				observations: [
					["sameStrings", "same"],
					["frozen", "frozen"],
				],
			};
		},
	},
	{
		name: "iterator-protocol",
		operations: ["visit()", "head()", "[...input]", "Array.from(input, x => x * 2)"],
		scenario(choose, operation) {
			const length = choose([2, 3, 4]);
			const transitions: Array<[string, string]> = [
				["empty-iterator", "limit = 0;"],
				["single-element", "limit = 1;"],
			];
			if (operation === "visit()") transitions.push(["early-break", "stop = true;"]);
			if (operation.startsWith("Array.from"))
				transitions.push(["array-like", "input = { 0: 8, 1: 9, length: 2 };"]);
			return {
				setup: `let limit = ${length}, stop = false, requests = 0;
let input = { [Symbol.iterator]() {
  let i = 0;
  return {
    next() { requests++; return i < limit ? { value: ++i, done: false } : { done: true }; },
    return() { calls++; return { done: true }; }
  };
} };
function visit() {
  let sum = 0;
  for (const n of input) { sum += n; if (stop) break; }
  return sum;
}
function head() { const [first] = input; return first; }`,
				...change(choose, transitions),
				result: 'Array.isArray(result) ? result.join(",") : result',
				observations: [
					["nextCalls", "requests"],
					["returnCalls", "calls"],
				],
			};
		},
	},
	{
		name: "collection-iteration",
		operations: ["walkMap()", "walkSet()"],
		scenario(choose, operation) {
			const map = operation === "walkMap()";
			const n = choose([4, 7, 9]);
			return {
				setup: `let edit = () => {};
function ${operation} {
  const values = ${map ? "new Map([[1, 1], [2, 2], [3, 3]])" : "new Set([1, 2, 3])"};
  let seen = "";
  for (const ${map ? "[key, value]" : "key"} of values) {
    seen += ${map ? 'key + "=" + value' : "key"} + ",";
    if (key === 1) edit(values);
  }
  return seen;
}`,
				...change(choose, [
					["delete-next", "edit = values => values.delete(2);"],
					["append", `edit = values => values.${map ? `set(${n}, ${n})` : `add(${n})`};`],
					[
						"reinsert-next",
						`edit = values => { values.delete(2); values.${map ? `set(2, ${n})` : "add(2)"}; };`,
					],
				]),
				observations: [],
			};
		},
	},
	{
		name: "mapped-arguments",
		operations: ["probe(2, 4)", "probe(2)", "probe(2, 4, 6)", "probe(2, 4)()"],
		scenario(choose, operation) {
			const index = choose([0, 1]);
			const first = choose(["first", "second"]);
			const param = index === 0 ? first : "second";
			const slot = `arguments[${index}]`;
			const n = choose([3, 7, 11]);
			const [transitionKind, edit] = choose([
				["write-parameter", `${param} = ${n};`],
				["write-slot", `${slot} = ${n};`],
				["shorten-length", "arguments.length = 0;"],
				["extend-length", "arguments.length += 2;"],
				["delete-slot", `delete ${slot};`],
				["reinsert-slot", `delete ${slot}; ${slot} = ${n};`],
				[
					"detach-readonly-slot",
					`Object.defineProperty(arguments, ${index}, { writable: false });`,
				],
			] as const);
			// The arrow retains both the parameter binding and the invocation's arguments object.
			const escaped = operation.endsWith(")()");
			const body = `if (state.changed) { ${edit} }
    state.length = arguments.length;
    state.own = Object.hasOwn(arguments, ${index});
    state.parameter = ${param};
    state.slot = ${slot};
    ${param} = 13;
    state.throughParameter = ${slot};
    ${slot} = 17;
    return ${param};`;
			return {
				...commonJS(
					"makeProbe",
					`function(state) {
  return function(${first}, second) {
    ${escaped ? `return () => { ${body} };` : body}
  };
}`,
				),
				setup: "const state = { changed: false }; const probe = makeProbe(state);",
				transitionKind,
				transition: "state.changed = true;",
				observations: [
					["length", "state.length"],
					["own", "state.own"],
					["parameter", "state.parameter"],
					["slot", "state.slot"],
					["throughParameter", "state.throughParameter"],
				],
			};
		},
	},
	{
		name: "sloppy-script",
		operations: ["receiver()", "block()", "loop()", "implicit()", "assign()", "scoped()"],
		scenario(choose, operation) {
			const n = choose([2, 4, 7]);
			if (operation === "scoped()")
				return {
					...commonJS(
						"readScope",
						`function(scope) {
  const local = ${n};
  with (scope) { return () => local; }
}`,
					),
					setup:
						"const scope = { __proto__: null }; function scoped() { return readScope(scope)(); }",
					transitionKind: "shadow-outer-binding",
					transition: `scope.local = ${n + 1};`,
					observations: [],
				};
			if (operation === "receiver()")
				return {
					...commonJS(
						"getReceiver",
						`function() {
  if (this === globalThis) return "global";
  return typeof this + ":" + Object.prototype.toString.call(this) + ":" + this.valueOf();
}`,
					),
					setup: "let input = 1; function receiver() { return getReceiver.call(input); }",
					...change(choose, [
						["undefined-this", "input = undefined;"],
						["null-this", "input = null;"],
						["string-this", 'input = "cedar";'],
						["boolean-this", "input = false;"],
						["bigint-this", "input = 3n;"],
					]),
					observations: [],
				};
			if (operation === "block()")
				return {
					...commonJS(
						"readBlock",
						`function(enter) {
  const before = typeof declared;
  let inside;
  if (enter) { inside = declared(); function declared() { return ${n}; } }
  return [before, inside, typeof declared, declared?.()].join("|");
}`,
					),
					setup: "let enter = false; function block() { return readBlock(enter); }",
					transitionKind: "enter-block",
					transition: "enter = true;",
					observations: [],
				};
			if (operation === "loop()")
				return {
					...commonJS(
						"readLoop",
						`function(limit) {
  const before = value;
  const readers = [];
  for (var i = 0; i < limit; i++) {
    var value = i + 1;
    readers.push(() => value + i);
  }
  return [typeof before, value, readers.map(read => read()).join(",")].join("|");
}`,
					),
					setup: "let limit = 0; function loop() { return readLoop(limit); }",
					transitionKind: "capture-hoisted-var",
					transition: `limit = ${n};`,
					observations: [],
				};
			if (operation === "implicit()")
				return {
					...commonJS(
						"readGlobal",
						`function(create) {
  if (!create) return typeof fuzzSloppyImplicit;
  try {
    fuzzSloppyImplicit = ${n};
    return globalThis.fuzzSloppyImplicit;
  } finally { delete globalThis.fuzzSloppyImplicit; }
}`,
					),
					setup: "let create = false; function implicit() { return readGlobal(create); }",
					transitionKind: "create-global",
					transition: "create = true;",
					observations: [],
				};
			return {
				...commonJS("writeField", `function(target) { return target.value = ${n}; }`),
				setup:
					"let target = { value: 1 }; function assign() { return writeField(target); }",
				...change(choose, [
					[
						"own-readonly",
						'Object.defineProperty(target, "value", { value: 1, writable: false });',
					],
					["inherited-readonly", "target = Object.create(Object.freeze({ value: 1 }));"],
					["getter-only", "target = { get value() { return 1; } };"],
				]),
				observations: [
					["value", "target.value"],
					["own", 'Object.hasOwn(target, "value")'],
				],
			};
		},
	},
	{
		name: "event-dispatch",
		operations: ['dispatch("work")', 'dispatch("error")', "fireEvent()", "abort()"],
		scenario(choose, operation) {
			if (operation === "fireEvent()" || operation === "abort()") {
				const abort = operation === "abort()";
				return {
					setup: `let mode = "normal", order;
function ${operation} {
  ${abort ? 'const controller = new AbortController(), target = controller.signal, name = "abort";' : 'const target = new EventTarget(), name = "work";'}
  order = "";
  function last() { order += "L"; }
  target.addEventListener(name, e => {
    order += "F";
    if (mode === "remove") target.removeEventListener(name, last);
    if (mode === "stop") e.stopImmediatePropagation();
  }, { once: true });
  target.addEventListener(name, last);
  ${abort ? 'controller.abort("first"); controller.abort("second"); return target.reason;' : "target.dispatchEvent(new Event(name)); target.dispatchEvent(new Event(name)); return order;"}
}`,
					...change(choose, [
						["remove-during-dispatch", 'mode = "remove";'],
						["stop-immediate", 'mode = "stop";'],
					]),
					observations: abort ? [["order", "order"]] : [],
				};
			}
			return {
				imports: 'import { EventEmitter } from "node:events";',
				setup: `const token = Symbol("token"), payload = new Error();
let register = (emitter, name, listener) => emitter.on(name, listener);
let order, remaining, names;
function dispatch(name) {
  const emitter = new EventEmitter();
  order = "";
  emitter.on(token, () => {});
  function tail(value) { order += value === payload ? "t" : "?"; }
  emitter.on(name, tail);
  register(emitter, name, () => { order += "p"; });
  const first = emitter.emit(name, payload);
  order += "|";
  const second = emitter.emit(name, payload);
  remaining = emitter.listenerCount(name);
  names = emitter.eventNames().map(key => key === token ? "symbol" : key).sort().join(",");
  return first && second;
}`,
				...change(choose, [
					["once", "register = (e, k, f) => e.once(k, f);"],
					["prepend", "register = (e, k, f) => e.prependListener(k, f);"],
					["prepend-once", "register = (e, k, f) => e.prependOnceListener(k, f);"],
					[
						"remove-during-emit",
						`register = (e, k, f) => {
    const tail = e.listeners(k)[0];
    e.prependListener(k, () => { f(); e.removeListener(k, tail); e.removeAllListeners(token); });
  };`,
					],
				]),
				observations: [
					["order", "order"],
					["count", "remaining"],
					["names", "names"],
				],
			};
		},
	},
	{
		name: "stream",
		operations: [...Object.keys(streamCollectors), "readClone()"],
		scenario(choose, operation) {
			if (operation === "readClone()") {
				return {
					async: true,
					setup: `let bytes = [65, 66], expose = false;
async function readClone() {
  const response = new Response(Uint8Array.from(bytes));
  if (expose) void response.body;
  const clone = response.clone();
  return (await clone.text()) + "|" + (await response.text());
}`,
					...change(choose, [
						["empty-body", "bytes = [];"],
						["exposed-body", "expose = true;"],
					]),
					observations: [],
				};
			}
			const collector = streamCollectors[operation]!;
			return {
				async: true,
				imports: collector.imports,
				setup: `let chunks = [{ n: 1 }], collectedCount;
async function ${operation} {
  const input = Readable.from(chunks, { objectMode: true });
  const collected = [];
  ${collector.consume}
  collectedCount = collected.length;
  return collected.join("|");
}`,
				...change(choose, [
					["empty-source", "chunks = [];"],
					["mixed-fields", 'chunks = [{ n: 0 }, { n: "x" }, { n: false }];'],
					["repeated-object", "chunks = [chunks[0], { n: 3 }, chunks[0]];"],
				]),
				observations: [["chunks", "collectedCount"]],
			};
		},
	},
	{
		name: "date-utc",
		operations: [
			"date.toISOString()",
			"date.toJSON()",
			"Date.prototype.valueOf.call(date)",
			"fields()",
			"new Date(date).setUTCDate(date.getUTCDate() + 1)",
			"new Date(date).setUTCMonth(date.getUTCMonth() + 1)",
			"new Date(date).setUTCFullYear(2001)",
			"new Date(date).setUTCHours(24)",
			"new Date(date).setUTCMinutes(60)",
			"new Date(date).setUTCSeconds(60)",
			"new Date(date).setUTCMilliseconds(1000)",
			"locale.getHourCycles().join()",
			"locale.getTimeZones()?.join()",
			"locale.getCalendars().join()",
			"locale.getCollations().join()",
			"locale.getNumberingSystems().join()",
			"JSON.stringify(locale.getWeekInfo())",
			"locale.toString()",
		],
		scenario(choose, operation) {
			if (operation === "locale.toString()") {
				return {
					intl: true,
					setup: 'let locale = new Intl.Locale("en");',
					...change(choose, [
						["keyword-alias", 'locale = new Intl.Locale("en-u-kb-yes-kn-yes");'],
						[
							"measurement-alias",
							'locale = new Intl.Locale("en-u-ms-imperial-ks-primary");',
						],
						["time-zone-alias", 'locale = new Intl.Locale("en-u-tz-eire");'],
						["transform-alias", 'locale = new Intl.Locale("en-t-iw-m0-names");'],
						["empty-case-first", 'locale = new Intl.Locale("en-u-kf-true");'],
						["opaque-numeric", 'locale = new Intl.Locale("en-u-kn-other");'],
					]),
					observations: [
						["caseFirst", "locale.caseFirst"],
						["numeric", "locale.numeric"],
					],
				};
			}
			if (
				operation === "locale.getCollations().join()" ||
				operation === "locale.getNumberingSystems().join()"
			)
				return {
					intl: true,
					setup: 'let locale = new Intl.Locale("de");',
					...change(choose, [
						["region", 'locale = new Intl.Locale("ar-EG");'],
						["restricted", 'locale = new Intl.Locale("zh-u-co-pinyin-nu-hanidec");'],
						["unavailable", 'locale = new Intl.Locale("qfz");'],
					]),
					observations: [["tag", "locale.toString()"]],
				};
			if (operation === "JSON.stringify(locale.getWeekInfo())") {
				return {
					intl: true,
					setup: 'let locale = new Intl.Locale("en-US");',
					...change(choose, [
						["short-weekend", 'locale = new Intl.Locale("en-IN");'],
						["region-override", 'locale = new Intl.Locale("fa-u-rg-afzzzz");'],
						["weekday-option", 'locale = new Intl.Locale("en", { firstDayOfWeek: 2 });'],
					]),
					observations: [["locale", "locale.toString()"]],
				};
			}
			if (operation === "locale.getCalendars().join()") {
				return {
					intl: true,
					setup: 'let locale = new Intl.Locale("ja");',
					...change(choose, [
						["restricted", 'locale = new Intl.Locale("th", { calendar: "coptic" });'],
						["region-override", 'locale = new Intl.Locale("en-US-u-rg-thzzzz");'],
						["subdivision", 'locale = new Intl.Locale("en-u-sd-inka");'],
					]),
					observations: [["locale", "locale.toString()"]],
				};
			}
			if (operation === "locale.getTimeZones()?.join()") {
				return {
					intl: true,
					setup: 'let locale = new Intl.Locale("en-GB");',
					...change(choose, [
						["no-region", 'locale = new Intl.Locale("en-u-rg-gbzzzz");'],
						["unknown-region", 'locale = new Intl.Locale("en-ZZ");'],
						["multi-zone", 'locale = new Intl.Locale("en-NZ");'],
					]),
					observations: [["locale", "locale.toString()"]],
				};
			}
			if (operation === "locale.getHourCycles().join()") {
				return {
					intl: true,
					setup: 'let locale = new Intl.Locale("en-US");',
					...change(choose, [
						["language-region", 'locale = new Intl.Locale("fr-CA");'],
						["region-override", 'locale = new Intl.Locale("en-US-u-rg-gbzzzz");'],
						[
							"hour-cycle-option",
							'locale = new Intl.Locale("en", { hourCycle: "h24" });',
						],
					]),
					observations: [["locale", "locale.toString()"]],
				};
			}
			let setup = "let date = new Date(Date.UTC(2000, 1, 28, 23, 59, 59, 999));";
			if (operation === "fields()")
				setup += `
function fields() {
  return [date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate(), date.getUTCDay(),
    date.getUTCHours(), date.getUTCMinutes(), date.getUTCSeconds(), date.getUTCMilliseconds()].join(",");
}`;
			return {
				setup,
				...change(choose, [
					["leap-day", "date = new Date(Date.UTC(2000, 1, 29, 23, 59, 59, 999));"],
					["common-century", "date = new Date(Date.UTC(1900, 1, 28, 23, 59, 59, 999));"],
					["month-end", "date = new Date(Date.UTC(2024, 0, 31));"],
					["iso-offset", 'date = new Date(Date.parse("2000-03-01T00:15:00.000+01:00"));'],
					["iso-utc", 'date = new Date("1969-12-31T23:59:59.999Z");'],
					["invalid-time", "date = new Date(NaN);"],
				]),
				observations: [["time", "date.valueOf()"]],
			};
		},
	},
	{
		name: "symbol-protocol",
		operations: [
			"item instanceof Match",
			"items.slice()",
			"prefix.concat(item)",
			"Object.prototype.toString.call(item)",
		],
		scenario(choose, operation) {
			if (operation === "items.slice()")
				return {
					setup: `class Result extends Array {}
class Items extends Array { static get [Symbol.species]() { calls++; return species; } }
let species = Items;
const items = new Items(1, 2);`,
					...change(choose, [
						["array-species", "species = Array;"],
						["null-species", "species = null;"],
						["sibling-species", "species = Result;"],
					]),
					result: 'result?.join(",")',
					observations: [
						["items", "result instanceof Items"],
						["sibling", "result instanceof Result"],
						["speciesReads", "calls"],
					],
				};
			if (operation === "prefix.concat(item)")
				return {
					setup: "const prefix = [0]; const item = { 0: 1, 1: 2, length: 2 };",
					...change(choose, [
						["spread-array-like", "item[Symbol.isConcatSpreadable] = true;"],
						[
							"inherited-spread",
							"Object.setPrototypeOf(item, { [Symbol.isConcatSpreadable]: true });",
						],
					]),
					result: 'result?.map(v => v === item ? "item" : v).join(",")',
					observations: [],
				};
			if (operation === "item instanceof Match")
				return {
					setup: `class Match { static [Symbol.hasInstance](value) { calls++; return value?.match === true; } }
let item = { match: true };`,
					...change(choose, [
						["prototype-match", "item = Object.create({ match: true });"],
						["prototype-without-match", "item = Object.create(Match.prototype);"],
						["null-candidate", "item = null;"],
					]),
					observations: [["hookCalls", "calls"]],
				};
			return {
				setup: "const item = {};",
				...change(choose, [
					["own-tag", 'item[Symbol.toStringTag] = "Seed";'],
					[
						"inherited-tag",
						'Object.setPrototypeOf(item, { get [Symbol.toStringTag]() { calls++; return "Branch"; } });',
					],
					["non-string-tag", "item[Symbol.toStringTag] = 4;"],
				]),
				observations: [["tagReads", "calls"]],
			};
		},
	},
	{
		name: "object-keys",
		operations: [
			"Reflect.ownKeys(record)",
			"Object.getOwnPropertySymbols(record)",
			"Object.entries(record)",
			"Object.fromEntries(entries)",
			"Object.getOwnPropertyDescriptors(record)",
			"Object.groupBy(items, keyOf)",
			"Map.groupBy(items, keyOf)",
			"define()",
		],
		scenario(choose, operation) {
			if (operation.includes(".groupBy(")) {
				const object = operation.startsWith("Object.");
				return {
					setup: `let items = [1, 2, 3]; const even = Symbol("even");
function keyOf(n) { calls++; return n % 2 ? "odd" : even; }`,
					...change(choose, [
						["reverse-groups", "items = [2, 3, 4];"],
						["one-group", "items = [1, 3];"],
					]),
					result: object
						? 'result && Reflect.ownKeys(result).map(k => result[k].join(",")).join("|")'
						: 'result && [...result.values()].map(v => v.join(",")).join("|")',
					observations: [
						["keyCalls", "calls"],
						[
							"evenGroup",
							object ? 'result?.[even]?.join(",")' : 'result?.get(even)?.join(",")',
						],
					],
				};
			}
			if (operation === "Object.fromEntries(entries)")
				return {
					setup:
						'const token = Symbol("entry"); let entries = [["first", 1], [token, 2]];',
					...change(choose, [
						["duplicate-entry", 'entries.push(["first", 3]);'],
						["prototype-key", 'entries.push(["__proto__", 4]);'],
					]),
					result:
						'result && Reflect.ownKeys(result).map(k => (k === token ? "symbol" : k) + "=" + result[k]).join(",")',
					observations: [],
				};
			if (operation === "define()")
				return {
					setup: `let keys = ["b", "a"], order, target;
function define() {
  order = ""; target = {};
  const descriptors = {};
  for (const key of keys) Object.defineProperty(descriptors, key, {
    enumerable: true, get() { order += key + Object.keys(target).length; return { value: key, enumerable: true }; }
  });
  return Object.keys(Object.defineProperties(target, descriptors)).join(",");
}`,
					...change(choose, [
						["index-first", 'keys = ["b", "2", "1"];'],
						["reverse-definitions", "keys.reverse();"],
					]),
					observations: [["descriptorReads", "order"]],
				};
			const name = choose(["fuzz", "seed", ""]);
			return {
				setup: `const name = ${JSON.stringify(name)};
const registered = Symbol.for(name), local = Symbol(name);
const record = { z: 1, [local]: 2, 4: 3, [registered]: 4 };
let key = registered;
function label(k) { return k === local ? "local" : k === registered ? "registered" : String(k); }`,
				...change(choose, [
					["fresh-symbol", "key = Symbol(name); record[key] = 5;"],
					["registered-overwrite", "key = Symbol.for(name); record[key] = 5;"],
					["symbol-reinsert", "key = local; delete record[key]; record[key] = 5;"],
					[
						"mixed-key-order",
						"record.b = 5; record[1] = 6; Object.defineProperty(record, local, { enumerable: false });",
					],
				]),
				result:
					operation === "Object.entries(record)"
						? 'result?.map(([k, v]) => k + "=" + v).join(",")'
						: operation === "Object.getOwnPropertyDescriptors(record)"
							? 'result && Reflect.ownKeys(result).map(k => label(k) + "=" + result[k].value + ":" + result[k].enumerable).join(",")'
							: 'result?.map(label).join(",")',
				observations: [
					["registryKey", "Symbol.keyFor(key)"],
					["same", "key === Symbol.for(name)"],
					["value", "record[key]"],
				],
			};
		},
	},
	{
		name: "weak-collection",
		operations: ["map.get(key)", "map.has(key)", "set.has(key)"],
		scenario(choose) {
			const n = choose([3, 5, 7]);
			return {
				setup: `const original = { n: 1 }, other = { n: 1 };
let key = original, mapDeleted, setDeleted;
const map = new WeakMap(), set = new WeakSet();
map.set(original, 1); set.add(original);`,
				...change(choose, [
					["equal-looking-key", "key = other;"],
					["overwrite", `map.set(key, ${n}); set.add(key);`],
					[
						"delete-present",
						"mapDeleted = map.delete(key); setDeleted = set.delete(key);",
					],
					[
						"delete-absent",
						"mapDeleted = map.delete(other); setDeleted = set.delete(other);",
					],
					["new-key", `key = other; map.set(key, ${n}); set.add(key);`],
					[
						"reinsert",
						`mapDeleted = map.delete(key); setDeleted = set.delete(key); map.set(key, ${n}); set.add(key);`,
					],
				]),
				observations: [
					["mapDeleted", "mapDeleted"],
					["setDeleted", "setDeleted"],
					["originalValue", "map.get(original)"],
					["originalMember", "set.has(original)"],
				],
			};
		},
	},
	{
		name: "error-object",
		operations: ["brands()", "raise()", "Error.prototype.toString.call(display)"],
		scenario(choose, operation) {
			const constructors = [
				"Error",
				"EvalError",
				"RangeError",
				"ReferenceError",
				"SyntaxError",
				"TypeError",
				"URIError",
				"AggregateError",
				"SuppressedError",
			];
			const type = choose(constructors);
			const options = choose(["{}", "{ cause: undefined }", "{ cause: reason }"]);
			const construct =
				type === "AggregateError"
					? `new AggregateError(input, undefined, ${options})`
					: type === "SuppressedError"
						? "new SuppressedError(reason, 2)"
						: `new ${type}(undefined, ${options})`;
			let setup = "const reason = {}; let subject = new Error();";
			let transition = `subject = ${construct};`;
			if (type === "AggregateError") {
				setup += "\nconst input = [3, 5];";
				transition += " input[0] = 9;";
			}
			if (operation === "brands()")
				setup += `\nfunction brands() { return [${constructors.map((c) => `subject instanceof ${c}`).join(", ")}].join(","); }`;
			else if (operation === "raise()")
				setup +=
					"\nconst initial = subject; function raise() { if (subject !== initial) throw subject; return subject.name; }";
			else {
				const displayName = choose(["", "Branch"]);
				setup += "\nlet display = subject;";
				transition += ` display = Object.create(subject, { name: { value: ${JSON.stringify(displayName)} } });`;
			}
			return {
				setup,
				transitionKind: type,
				transition,
				observations: [
					["name", "subject.name"],
					["hasCause", 'Object.hasOwn(subject, "cause")'],
					["sameCause", "subject.cause === reason"],
					["errors", 'subject.errors?.join(",")'],
				],
			};
		},
	},
	{
		name: "crypto-hash",
		operations: [
			'hash("sha256")',
			'hash("sha1")',
			'hash("md5")',
			"streamDigest()",
			"webDigest()",
		],
		scenario(choose, operation) {
			if (operation === "webDigest()")
				return {
					async: true,
					setup: `let bytes = new Uint8Array([0]);
async function webDigest() {
  const result = await SubtleCrypto.prototype.digest.call(crypto.subtle, "SHA-256", bytes);
  return Buffer.from(result).toString("hex");
}`,
					...change(choose, [
						["empty", "bytes = new Uint8Array();"],
						["subarray", "bytes = new Uint8Array([1, 2, 3]).subarray(1);"],
					]),
					observations: [
						["same", "crypto.subtle.digest === SubtleCrypto.prototype.digest"],
					],
				};
			if (operation === "streamDigest()") {
				const split = choose([1, 2]);
				return {
					async: true,
					imports: 'import { createHash } from "node:crypto";',
					setup: `const data = Buffer.from("abc"); let chunks = [data];
async function streamDigest() {
  const hash = createHash("sha256");
  for (const chunk of chunks) hash.write(chunk);
  hash.end();
  const digest = [];
  for await (const chunk of hash) digest.push(chunk);
  return Buffer.concat(digest).toString("hex");
}`,
					transitionKind: "split-hash-input",
					transition: `chunks = [data.subarray(0, ${split}), data.subarray(${split})];`,
					observations: [["chunks", "chunks.length"]],
				};
			}
			const n = choose([55, 63, 64]);
			return {
				imports: 'import { createHash } from "node:crypto";',
				setup: `let chunks = ["a"];
function hash(algorithm) {
  const hash = createHash(algorithm);
  for (const chunk of chunks) hash.update(chunk);
  return hash.digest("hex");
}`,
				...change(choose, [
					["empty-digest", "chunks = [];"],
					["utf8-updates", 'chunks = ["é", "", "🚀"];'],
					["block-boundary", `chunks = [Buffer.alloc(${n}, 97), Buffer.from([0, 255])];`],
				]),
				observations: [],
			};
		},
	},
	{
		name: "string-decoder",
		operations: ["decode()"],
		scenario(choose) {
			const [kind, bytes] = choose([
				["two-byte", [0xc2, 0xa2]],
				["three-byte", [0xe2, 0x82, 0xac]],
				["four-byte", [0xf0, 0x9f, 0x98, 0x80]],
				["truncated", [0xe2, 0x82]],
				["bad-continuation", [0xe1, 0x80, 0x41]],
			] as const);
			// A fixed choice domain lets the reducer change the sequence independently of the split.
			const split = 1 + (choose([0, 1, 2]) % (bytes.length - 1));
			return {
				imports: 'import { StringDecoder } from "node:string_decoder";',
				setup: `let first = Buffer.from([65]), last = Buffer.from([66]), prefix, suffix;
function decode() {
  const decoder = new StringDecoder("utf8");
  prefix = decoder.write(first);
  suffix = decoder.write(last);
  return decoder.end();
}`,
				transitionKind: kind,
				transition: `first = Buffer.from([${bytes.slice(0, split).join(", ")}]); last = Buffer.from([${bytes.slice(split).join(", ")}]);`,
				observations: [
					["firstWrite", "prefix"],
					["lastWrite", "suffix"],
				],
			};
		},
	},
	{
		name: "generator-delegation",
		operations: [...Object.keys(generatorSteps), ...Object.keys(generatorLoops)],
		scenario(choose, operation) {
			const sent = choose([3, 5, 9]);
			const step = generatorSteps[operation];
			const body = step
				? `const iterator = walk();
  first = iterator.next().value;
  const rows = [];
  let step = ${step};
  while (!step.done) { rows.push("yield=" + step.value); step = iterator.next(); }
  rows.push("return=" + step.value);
  return rows.join(",");`
				: generatorLoops[operation];
			const observations: Array<Observation> = [["trace", "trace"]];
			if (step) observations.push(["first", "first"]);
			return {
				setup: `const sent = ${sent}; let trace${step ? ", first" : ""};
class Feed {
  *[Symbol.iterator]() {
    try { const reply = yield 1; yield reply; return 4; }
    catch (e) { trace += e.name; return sent; }
    finally { trace += "i"; }
  }
}
let feed = new Feed();
function* walk() {
  try { const value = yield* feed; trace += "r"; return value; }
  finally { trace += "o"; }
}
function ${operation} {
  trace = "";
  ${body}
}`,
				...change(choose, [
					["array-delegate", "feed = [3, , sent];"],
					[
						"subclass-delegate",
						"feed = new (class extends Feed { *[Symbol.iterator]() { yield 2; return yield* super[Symbol.iterator](); } })();",
					],
					[
						"replace-delegate-method",
						'Feed.prototype[Symbol.iterator] = function* () { try { yield sent; } finally { trace += "f"; yield 8; } };',
					],
				]),
				observations,
			};
		},
	},
	{
		name: "async-generator",
		operations: ["collect(false)", "collect(true)"],
		scenario(choose) {
			const n = choose([2, 5, 9]);
			return {
				async: true,
				setup: `let feed = [1, 2], trace;
async function* walk() {
  try { yield* feed; }
  finally {
    await new Promise(resolve => queueMicrotask(() => { trace += "f"; resolve(); }));
  }
}
async function collect(stop) {
  trace = "";
  let sum = 0;
  for await (const value of walk()) {
    trace += "v"; sum += value;
    if (stop) break;
  }
  return sum;
}`,
				...change(choose, [
					["promised-elements", `feed = [Promise.resolve(${n}), 3];`],
					[
						"async-delegate",
						`feed = { async *[Symbol.asyncIterator]() {
    try { yield Promise.resolve(${n}); yield 4; } finally { await 0; trace += "i"; }
  } };`,
					],
				]),
				observations: [["trace", "trace"]],
			};
		},
	},
	{
		name: "object-pattern",
		operations: ["unpack()", "copy()"],
		scenario(choose, operation) {
			const n = choose([2, 5, 9]);
			const unpack = operation === "unpack()";
			const read = unpack
				? `let picked;
function key() { trace += "k"; return "row"; }
function fallback() { trace += "d"; return ${n}; }
function unpack() {
  trace = "";
  const { [key()]: { amount = fallback() } = {}, ...rest } = source;
  picked = amount;
  return rest;
}`
				: 'function copy() { trace = ""; return { first: 0, ...source, last: 8 }; }';
			return {
				setup: `const token = Symbol("item");
const source = { row: { amount: 1 }, extra: 2, ["__proto__"]: 4, [token]: 5 };
let trace;
Object.defineProperty(source, "hidden", { get() { trace += "h"; return 0; } });
${read}`,
				...change(choose, [
					[
						"data-to-getters",
						`Object.defineProperties(source, {
    row: { get() { trace += "r"; return { get amount() { trace += "a"; return undefined; } }; } },
    extra: { get() { trace += "e"; return ${n}; } },
    [token]: { get() { trace += "s"; return 7; } }
  });`,
					],
					[
						"inherited-row",
						'delete source.row; Object.setPrototypeOf(source, { get row() { trace += "p"; return undefined; } });',
					],
					[
						"nonenumerable-symbol",
						"Object.defineProperty(source, token, { enumerable: false }); source[2] = 8; source.row = {};",
					],
				]),
				result:
					'result && Reflect.ownKeys(result).map(k => k === token ? "symbol" : k).join(",")',
				observations: [
					["trace", "trace"],
					...(unpack ? ([["picked", "picked"]] satisfies Array<Observation>) : []),
					["extra", "result?.extra"],
					["symbol", "result?.[token]"],
					[
						"protoKey",
						'result && Object.getOwnPropertyDescriptor(result, "__proto__")?.value',
					],
					[
						"ordinaryPrototype",
						"!!result && Object.getPrototypeOf(result) === Object.prototype",
					],
				],
			};
		},
	},
	{
		name: "array-pattern",
		operations: ["unpack()", "pack(...input)", "[0, ...input]"],
		scenario(choose, operation) {
			const n = choose([3, 5, 9]);
			const unpack = operation === "unpack()";
			const read = unpack
				? `let closed = 0;
function fallback() { calls++; return ${n}; }
function unpack() {
  const [first = fallback(), , [inner = fallback()] = [], ...tail] = input;
  return [first, inner, ...tail];
}`
				: operation.startsWith("pack(")
					? "function pack(...items) { return items; }"
					: "";
			return {
				setup: `let input = [1, 2, [3, 4], 5];\n${read}`,
				...change(choose, [
					["holes-and-defaults", "input = [, 2, [, 4], undefined];"],
					[
						"generator-argument",
						`input = { *[Symbol.iterator]() {
    yield undefined; yield 2;
    yield ${unpack ? `(function* () { try { yield ${n}; yield 8; } finally { closed++; } })()` : `[${n}, 8]`};
    yield 7;
  } };`,
					],
					[
						"index-getter",
						"Object.defineProperty(input, 0, { get() { calls++; return undefined; } });",
					],
				]),
				result:
					'result?.map(v => v === undefined ? "undefined" : Array.isArray(v) ? "[" + v.join(",") + "]" : v).join("|")',
				observations: [
					["length", "result?.length"],
					["calls", "calls"],
					...(unpack ? ([["closed", "closed"]] satisfies Array<Observation>) : []),
				],
			};
		},
	},
	{
		name: "proxy-reflect",
		operations: ["update()", "checkFixed()"],
		scenario(choose, operation) {
			const n = choose([3, 5, 9]);
			if (operation === "checkFixed()") {
				const [transitionKind, read, trap] = choose([
					["get-invariant", 'Reflect.get(view, "fixed")', "get() { return 0; }"],
					[
						"own-keys-invariant",
						'Reflect.ownKeys(view).join(",")',
						"ownKeys() { return []; }",
					],
					[
						"define-invariant",
						'Reflect.defineProperty(view, "fixed", { value: 2 })',
						"defineProperty() { return true; }",
					],
				] as const);
				return {
					setup: `const target = { fixed: 1 }; let view = target;
function checkFixed() { return ${read}; }`,
					transitionKind,
					transition: `Object.defineProperty(target, "fixed", { value: ${n}, configurable: false, writable: false }); view = new Proxy(target, { ${trap} });`,
					observations: [],
				};
			}
			return {
				setup: `let view = { score: 1 }, trace, keys;
const handler = {
  get(t, k, r) { trace += "g" + k + ","; return Reflect.get(t, k, r); },
  set(t, k, v, r) { trace += "s" + k + ","; return Reflect.set(t, k, v, r); },
  has(t, k) { trace += "h" + k + ","; return Reflect.has(t, k); },
  deleteProperty(t, k) { trace += "x" + k + ","; return Reflect.deleteProperty(t, k); },
  ownKeys(t) { trace += "keys,"; return Reflect.ownKeys(t); },
  getOwnPropertyDescriptor(t, k) { trace += "d" + k + ","; return Reflect.getOwnPropertyDescriptor(t, k); },
  defineProperty(t, k, d) { trace += "p" + k + ","; return Reflect.defineProperty(t, k, d); }
};
function update() {
  trace = "";
  const found = Reflect.has(view, "score");
  const old = Reflect.get(view, "score");
  const wrote = Reflect.set(view, "score", old === 1 ? ${n} : 1);
  const defined = Reflect.defineProperty(view, "temp", { value: old, configurable: true });
  keys = Reflect.ownKeys(view);
  const saved = Reflect.getOwnPropertyDescriptor(view, "temp").value;
  const removed = Reflect.deleteProperty(view, "temp");
  return [found, wrote, defined, saved, removed, Reflect.get(view, "score")];
}`,
				...change(choose, [
					[
						"array-proxy",
						"view = new Proxy(Object.assign([4, , 6], { score: 1 }), handler);",
					],
					[
						"class-proxy",
						"view = new Proxy(new (class { cell = 1; get score() { return this.cell; } set score(v) { this.cell = v; } })(), handler);",
					],
				]),
				result: 'result?.join(",")',
				observations: [
					["trace", "trace"],
					["keys", 'keys?.join(",")'],
				],
			};
		},
	},
	{
		name: "array-method",
		operations: [
			"value.flat(2)",
			"value.slice().copyWithin(1, 0, 3)",
			"value.slice().fill(8, 1, -1)",
			"value.at(-2)",
			"value.toSorted()",
			"value.toSpliced(1, 1, 8)",
			"value.toReversed()",
			"value.with(-2, 8)",
			"value.includes(NaN)",
			"value.indexOf(NaN)",
			"value.includes(-0)",
			"value.indexOf(-0)",
			"value.includes(undefined)",
			"value.indexOf(undefined)",
		],
		scenario(choose, operation) {
			const n = choose([2, 5, 9]);
			const nested = operation === "value.flat(2)";
			const last = nested ? `[1, , [${n}]]` : String(n);
			return {
				setup: `class Items extends Array {}
let value = [3, 1, 2, ${last}];
function snapshot(v) {
  if (!Array.isArray(v)) return Object.is(v, -0) ? "-0" : v;
  const cells = [];
  for (let i = 0; i < v.length; i++) cells.push(Object.hasOwn(v, i) ? String(snapshot(v[i])) : "hole");
  return "[" + cells.join(",") + "]";
}`,
				...change(choose, [
					["holey", `value = [, -0, NaN, ${last}];`],
					["array-subclass", `value = new Items(NaN, -0, 1, ${last});`],
					[
						"indexed-getter",
						`Object.defineProperty(value, 1, { get() { calls++; return -0; } }); value[2] = NaN;`,
					],
				]),
				result: "Array.isArray(result) ? snapshot(result) : result",
				observations: [
					["getterCalls", "calls"],
					["subclassResult", "result instanceof Items"],
					["input", "snapshot(value)"],
				],
			};
		},
	},
	{
		name: "math-edge",
		operations: [
			"Math.fround(x)",
			"Math.clz32(x)",
			"Math.imul(x, y)",
			"Math.hypot(x, y)",
			"Math.trunc(x)",
			"Math.sign(x)",
			"Math.min(x, y)",
			"Math.max(x, y)",
			"x ** y",
			"x % y",
			"x << y",
			"x >> y",
			"x >>> y",
		],
		scenario(choose, operation) {
			// hypot and exponentiation have implementation-approximated finite results. These
			// inputs take only the branches for which ECMAScript specifies the exact value.
			let inputs: Array<[string, string, string]> = [
				["signed-zero", "-0", "0"],
				["nan", "NaN", "-0"],
				["negative-fraction", "-7.5", "2.25"],
				["negative-divisor", "-6", "-3"],
				["binary32-tie", "16777217", "3"],
				["uint32-boundary", "4294967295", "3"],
			];
			if (operation === "Math.hypot(x, y)")
				inputs = [
					["infinity-and-nan", "-Infinity", "NaN"],
					["finite-and-nan", "3", "NaN"],
					["signed-zero", "-0", "-0"],
				];
			else if (operation === "x ** y")
				inputs = [
					["negative-fractional-power", "-4", "0.5"],
					["negative-odd-reciprocal", "-Infinity", "-3"],
					["negative-zero-reciprocal", "-0", "-3"],
					["unit-infinite-power", "-1", "Infinity"],
				];
			else if (operation.includes(">>") || operation.includes("<<"))
				inputs = [
					["negative-count", "-9", "-1"],
					["large-count", "-2147483648", "4294967329"],
					["fractional-count", "4294967295", "-32.5"],
				];
			const [kind, x, y] = choose(inputs);
			const boxed = choose([false, true]);
			return {
				setup: "let x = 0, y = 0;",
				transitionKind: boxed ? `coerce-${kind}` : kind,
				transition: `x = ${boxed ? `{ valueOf() { calls++; return ${x}; } }` : x}; y = ${y};`,
				observations: [["coercions", "calls"]],
			};
		},
	},
	{
		name: "querystring",
		operations: ["qs.parse(input, sep, eq)", "qs.stringify(input, sep, eq)"],
		scenario(choose, operation) {
			const key = choose(["item", "q", "é"]);
			const parse = operation.startsWith("qs.parse");
			return {
				imports: 'import qs from "node:querystring";',
				setup: `let sep = "&", eq = "=", input = ${parse ? '"item=one"' : '{ item: "one" }'};`,
				...change(
					choose,
					parse
						? [
								["repeat-key", `input = "${key}=one&${key}=&${key}=a+b";`],
								["encoded-values", `input = "${key}=%C3%A9&bad=%GG&__proto__=value";`],
								[
									"custom-separators",
									`sep = ";;"; eq = "=>"; input = "${key}=>x;;empty=>";`,
								],
							]
						: [
								["array-value", `input = { ["${key}"]: ["one", "", "a b"], nil: null };`],
								[
									"value-getter",
									`Object.defineProperty(input, "item", { get() { calls++; return ["${key}", "é"]; } });`,
								],
								[
									"custom-separators",
									`sep = ";;"; eq = "=>"; input = { ["${key}"]: "x y", empty: "" };`,
								],
							],
				),
				result: parse ? "JSON.stringify(result)" : "result",
				observations: parse
					? [["nullPrototype", "!!result && Object.getPrototypeOf(result) === null"]]
					: [["getterCalls", "calls"]],
			};
		},
	},
	{
		name: "zlib-roundtrip",
		operations: [
			"zlib.inflateSync(zlib.deflateSync(input))",
			"zlib.gunzipSync(zlib.gzipSync(input))",
		],
		scenario(choose) {
			const n = choose([1, 128, 254]);
			return {
				imports: 'import zlib from "node:zlib";',
				setup: 'let input = "seed", expected = Buffer.from(input);',
				...change(choose, [
					["empty-buffer", "input = Buffer.alloc(0); expected = Buffer.alloc(0);"],
					["utf8-text", 'input = "aé🚀"; expected = Buffer.from(input);'],
					[
						"offset-byte-view",
						`input = new Uint8Array([99, 0, ${n}, 255, 88]).subarray(1, 4); expected = Buffer.from([0, ${n}, 255]);`,
					],
				]),
				result: 'result?.toString("hex")',
				observations: [["equal", "result?.equals(expected)"]],
			};
		},
	},
	{
		name: "array-mutation",
		operations: Object.keys(arrayMutations),
		scenario(choose, operation) {
			const n = choose([3, 7, 11]);
			return {
				setup: `let input = [1, 2, 3], distance = 0, last;
function weight(v) { return v === undefined ? -1 : typeof v === "object" ? v.n : v; }
function ${operation} {
  const values = [1, 2, 3];
  let total = 0;
  for (const item of input) {
    values[values.length + distance] = item;
    ${arrayMutations[operation]}
  }
  last = values;
  return total;
}`,
				...change(choose, [
					["mixed-elements", `input = [${n}, ${n}.5, { n: ${n + 1} }];`],
					["sparse-write", `distance = 1024; input = [${n}, { n: ${n} }, 0.5];`],
					["missing-input", `distance = 2; input = [, ${n}, undefined];`],
				]),
				observations: [
					["length", "last.length"],
					["entries", 'Object.keys(last).map(k => k + "=" + weight(last[k])).join(",")'],
				],
			};
		},
	},
	{
		name: "router",
		operations: ["routeBatch()"],
		scenario(choose) {
			const id = choose([2, 7, 42]);
			return {
				setup: `const routes = [["GET", /^\\/item\\/(\\d+)$/], ["POST", /^\\/item$/], ["GET", /^\\/home$/]];
let batch = [{ method: "GET", path: "/home" }], matches;
function routeBatch() {
  let total = 0;
  matches = 0;
  for (const request of batch) {
    for (let i = 0; i < routes.length; i++) {
      const [method, pattern] = routes[i];
      if (request.method !== method) continue;
      const match = pattern.exec(request.path);
      if (match) { total += (i + 1) * 10 + Number(match[1] || 0); matches++; break; }
    }
  }
  return total;
}`,
				...change(choose, [
					[
						"mixed-requests",
						`batch = [{ path: "/item/${id}", method: "GET" }, { method: "POST", body: {}, path: "/item" }, { path: "/missing", method: "GET" }];`,
					],
					[
						"inherited-method",
						`batch = [Object.assign(Object.create({ method: "GET" }), { path: "/item/${id}" })];`,
					],
				]),
				observations: [["matches", "matches"]],
			};
		},
	},
	{
		name: "middleware",
		operations: ["handleRequest()"],
		scenario(choose) {
			const amount = choose([2, 5, 9]);
			return {
				setup: `let request = { amount: 1 }, trace;
const chain = [
  (ctx, next) => { trace += "a"; const result = next(); trace += "z"; return result + 1; },
  (ctx, next) => { trace += "b"; return ctx.denied ? -1 : next(); },
  ctx => { trace += "c"; return ctx.amount * 2; },
];
function handleRequest() {
  trace = "";
  let index = 0;
  function next() { return chain[index++](request, next); }
  return next();
}`,
				...change(choose, [
					["denied-request", `request = { denied: true, amount: ${amount} };`],
					[
						"inherited-amount",
						`request = Object.assign(Object.create({ amount: ${amount} }), { denied: false });`,
					],
				]),
				observations: [["trace", "trace"]],
			};
		},
	},
	{
		name: "template-renderer",
		operations: ["render()"],
		scenario(choose) {
			const name = choose(["oak", "elm", "ash"]);
			return {
				setup: `const template = "{{name}}/{{count}}/{{name}}";
let data = { name: "fir", count: 1 };
function render() {
  return template.replace(/\\{\\{(\\w+)\\}\\}/g, (_, key) => String(data[key] ?? "?"));
}`,
				...change(choose, [
					["optional-field", `data = { tag: true, name: "${name}" };`],
					[
						"accessor-field",
						`data = { count: 0, get name() { calls++; return "${name}"; } };`,
					],
				]),
				observations: [["reads", "calls"]],
			};
		},
	},
	{
		name: "json-pipeline",
		operations: ["transformRows()"],
		scenario(choose) {
			const n = choose([2, 7, 15]);
			return {
				setup: `let json = '[{"id":1,"value":2}]', selected;
function transformRows() {
  const rows = JSON.parse(json).filter(row => !row.hidden).map(row =>
    ({ id: row.id, value: Number(row.value ?? row.meta?.value ?? 0) }));
  selected = rows.length;
  return JSON.stringify(rows);
}`,
				...change(choose, [
					[
						"nested-records",
						`json = '[{"meta":{"value":${n}},"id":2},{"hidden":true,"id":3},{"id":4}]';`,
					],
					["mixed-records", `json = '[{"value":"${n}","id":5},{"id":6,"value":null}]';`],
				]),
				observations: [["selected", "selected"]],
			};
		},
	},
	{
		name: "event-machine",
		operations: ["runEvents()", "warningCode()"],
		scenario(choose, operation) {
			if (operation === "warningCode()")
				return {
					setup: `let warning = {}, type = "Warning";
function warningCode() {
  try { process.emitWarning(warning, type); } catch (error) { return error.code; }
}`,
					...change(choose, [
						["invalid-type", 'warning = "message"; type = 1;'],
						["invalid-code", 'warning = "message"; type = { code: 7 };'],
					]),
					observations: [],
				};
			const n = choose([2, 5, 11]);
			return {
				imports: 'import { EventEmitter as MachineEvents } from "node:events";',
				setup: `const bus = new MachineEvents();
let events = [{ type: "start" }, { type: "add", n: 1 }], active, count;
bus.on("start", () => { active = true; });
bus.on("stop", () => { active = false; });
bus.on("add", e => { if (active) count += e.n ?? e.data.n; });
function runEvents() {
  active = false;
  count = 0;
  for (const event of events) bus.emit(event.type, event);
  return count;
}`,
				...change(choose, [
					[
						"stopped-state",
						`events = [{ type: "start" }, { data: { n: ${n} }, type: "add" }, { type: "stop" }, { type: "add", n: 99 }];`,
					],
					[
						"resumed-state",
						`events = [{ type: "add", n: 99 }, { type: "start" }, { type: "add", data: { n: ${n} } }];`,
					],
				]),
				observations: [["active", "active"]],
			};
		},
	},
	{
		name: "async-batch",
		operations: Object.keys(batchOperations),
		scenario(choose, operation) {
			const n = choose([3, 5, 11]);
			return {
				async: true,
				setup: `let batch = [1, 2], visits, settled;
function deferred(value, error) {
  return { then(resolve, reject) {
    visits++;
    queueMicrotask(() => { if (error) reject(error); else resolve(value); });
  } };
}
async function ${operation} {
  visits = 0;
  const jobs = batch.map(item => Promise.resolve(item));
  const outcomes = jobs.map(p => p.then(v => "ok:" + v, e => "err:" + e.name));
  let answer;
  ${batchOperations[operation]}
  settled = (await Promise.all(outcomes)).join(",");
  return answer;
}`,
				...change(choose, [
					[
						"mixed-thenables",
						`batch = [deferred(${n}), 2, deferred(0, new TypeError())];`,
					],
					[
						"all-rejected",
						"batch = [deferred(0, new RangeError()), deferred(0, new TypeError())];",
					],
					[
						"repeated-thenable",
						`const shared = deferred(${n}); batch = [shared, shared];`,
					],
				]),
				observations: [
					["visits", "visits"],
					["settled", "settled"],
				],
			};
		},
	},
	{
		name: "filesystem",
		operations: ["syncFiles()", "promiseFiles()"],
		scenario(choose, operation) {
			const asynchronous = operation === "promiseFiles()";
			const call = (method: string) =>
				asynchronous ? `await fs.promises.${method}` : `fs.${method}Sync`;
			const suffix = choose(["!", "é", "🚀"]);
			const [transitionKind, content] = choose([
				["utf8-text", '"café"'],
				["buffer-content", "Buffer.from([97, 0, 98])"],
				["empty-content", '""'],
			] as const);
			return {
				async: asynchronous,
				imports:
					'import fs from "node:fs";\nimport { tmpdir } from "node:os";\nimport { join } from "node:path";',
				resource: {
					setup: 'const directory = fs.mkdtempSync(join(tmpdir(), "mal-fuzz-files-"));',
					cleanup: "fs.rmSync(directory, { recursive: true, force: true });",
				},
				setup: `const original = join(directory, "draft"), marker = join(directory, "middle");
let name = "z-last", content = "log", suffix = ".", size, names, remaining;
${asynchronous ? "async " : ""}function ${operation} {
  const moved = join(directory, name);
  ${call("writeFile")}(marker, "");
  ${call("writeFile")}(original, content);
  ${call("appendFile")}(original, suffix);
  ${call("rename")}(original, moved);
  size = (${call("stat")}(moved)).size;
  names = (${call("readdir")}(directory)).sort().join(",");
  const text = ${call("readFile")}(moved, "utf8");
  ${call("rm")}(moved);
  remaining = (${call("readdir")}(directory)).sort().join(",");
  return text;
}`,
				transitionKind,
				transition: `name = "a-first"; content = ${content}; suffix = ${JSON.stringify(suffix)};`,
				observations: [
					["size", "size"],
					["names", "names"],
					["remaining", "remaining"],
				],
			};
		},
	},
	{
		name: "keyed-crypto",
		operations: ["hmac()", "derive()", "equalBytes()"],
		scenario(choose, operation) {
			const byte = choose([1, 97, 255]);
			if (operation === "equalBytes()")
				return {
					imports: 'import { timingSafeEqual } from "node:crypto";',
					setup: `const backing = Buffer.from([0, ${byte}, 2, 0]);
const left = backing.subarray(1, 3);
let right = Buffer.from(left);
function equalBytes() { return timingSafeEqual(left, right); }`,
					...change(choose, [
						["unequal-bytes", "right[1] = 3;"],
						[
							"equal-offset-view",
							"right = new Uint8Array(backing.buffer, backing.byteOffset + 1, 2);",
						],
					]),
					observations: [],
				};
			if (operation === "derive()")
				return {
					imports: 'import { pbkdf2Sync } from "node:crypto";',
					setup: `let salt = "salt", iterations = 1;
function derive() { return pbkdf2Sync("reed", salt, iterations, 16, "sha256").toString("hex"); }`,
					...change(choose, [
						["repeat-derivation", `iterations = ${choose([2, 3, 5])};`],
						["byte-salt", `salt = Buffer.from([0, ${byte}]);`],
					]),
					observations: [],
				};
			return {
				imports: 'import { createHmac } from "node:crypto";',
				setup: `let key = "key", tail = "";
function hmac() { return createHmac("sha256", key).update("reed").update(tail).digest("hex"); }`,
				...change(choose, [
					["long-key", `key = Buffer.alloc(65, ${byte});`],
					["binary-update", `tail = Buffer.from([0, ${byte}]);`],
				]),
				observations: [],
			};
		},
	},
	{
		name: "loopback-http",
		operations: ["exchange()"],
		scenario(choose) {
			const path = choose(["/items?q=two", "/notes/7"]);
			return {
				async: true,
				imports: 'import http from "node:http";',
				setup: `let path = "/", status = 200, body = "ok", receivedStatus;
async function exchange() {
  const server = http.createServer((request, response) => {
    response.writeHead(status, { "Connection": "close" });
    response.end(request.url + "|" + body);
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  try {
    return await new Promise((resolve, reject) => {
      const request = http.get({ hostname: "127.0.0.1", port: server.address().port, path, agent: false }, response => {
        receivedStatus = response.statusCode;
        const chunks = [];
        response.on("data", chunk => chunks.push(chunk));
        response.on("error", reject);
        response.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
      });
      request.on("error", reject);
    });
  } finally {
    await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
}`,
				...change(choose, [
					[
						"created-response",
						`path = ${JSON.stringify(path)}; status = 201; body = "créé";`,
					],
					[
						"missing-response",
						`path = ${JSON.stringify(path)}; status = 404; body = "absent";`,
					],
				]),
				observations: [["status", "receivedStatus"]],
			};
		},
	},
	{
		name: "iterator-helpers",
		primordials: "mutable",
		operations: [
			"mapped().filter(n => n % 2).toArray()",
			"mapped().take(2).toArray()",
			"mapped().drop(1).toArray()",
			"mapped().flatMap(n => [n, -n]).toArray()",
			"mapped().reduce((sum, n) => sum + n, 0)",
			"mapped().some(n => n > 4)",
			"mapped().every(n => n < 5)",
			"mapped().find(n => n > 2)",
		],
		scenario(choose) {
			const n = choose([3, 5, 7]);
			return {
				setup: `const values = [1, 2, 3], original = Iterator.prototype.map;
function mapped() { return values.values().map(n => n + 1); }`,
				...change(choose, [
					["replace-source-values", `values.splice(0, 3, ${n}, 0, 4, 1);`],
					[
						"patch-map",
						`Iterator.prototype.map = function(fn) {
  return original.call(this, (value, index) => fn(value, index) + ${n});
};`,
					],
				]),
				cleanup: "Iterator.prototype.map = original;",
				result: 'Array.isArray(result) ? result.join(",") : result',
				observations: [],
			};
		},
	},
	{
		name: "set-methods",
		operations: [
			"left.union(other)",
			"left.intersection(other)",
			"left.difference(other)",
			"left.symmetricDifference(other)",
			"left.isSubsetOf(other)",
			"left.isSupersetOf(other)",
			"left.isDisjointFrom(other)",
		],
		scenario(choose) {
			const values = choose(["[3, 1, 2, 4]", "[4]", "[2, 1]"]);
			return {
				setup: "const left = new Set([1, 2]); let other = new Set([2, 3]);",
				transitionKind: "set-like-argument",
				transition: `const keys = ${values};
other = { size: keys.length, has(n) { return keys.includes(n); }, keys() { return keys.values(); } };`,
				result: 'result instanceof Set ? [...result].join(",") : result',
				observations: [],
			};
		},
	},
	{
		name: "promise-capability",
		operations: ["settle()"],
		scenario(choose) {
			const n = choose([2, 5, 8]);
			return {
				async: true,
				setup: `let rejectFirst = false;
async function settle() {
  const { promise, resolve, reject } = Promise.withResolvers();
  const answer = promise.then(n => "ok:" + n, error => "err:" + error.name);
  if (rejectFirst) reject(new RangeError());
  resolve(${n});
  return await answer;
}`,
				transitionKind: "reject-before-resolve",
				transition: "rejectFirst = true;",
				observations: [],
			};
		},
	},
	{
		name: "array-from-async",
		operations: ["collect()"],
		scenario(choose) {
			const n = choose([2, 4, 7]);
			return {
				async: true,
				setup: `let source = [Promise.resolve(2), 3];
async function collect() {
  const items = await Array.fromAsync(source, async (n, index) => n + index);
  return items.join(",");
}`,
				transitionKind: "async-iterable",
				transition: `source = { async *[Symbol.asyncIterator]() { yield ${n}; yield 4; yield 0; } };`,
				observations: [],
			};
		},
	},
	{
		name: "resource-stack",
		operations: ["disposeSync()", "disposeAsync()"],
		scenario(choose, operation) {
			const async = operation === "disposeAsync()";
			const name = choose(["last", "inner"]);
			return {
				async,
				setup: `let fail = false, trace;
${async ? "async " : ""}function ${operation} {
  trace = "";
  {
    ${async ? "await " : ""}using stack = new ${async ? "AsyncDisposableStack" : "DisposableStack"}();
    stack.defer(() => { trace += "outer"; });
    stack.defer(${async ? "async " : ""}() => {
      ${async ? "await Promise.resolve();" : ""}
      trace += "${name},";
      if (fail) throw new RangeError();
    });
  }
  return trace;
}`,
				transitionKind: "throw-from-disposer",
				transition: "fail = true;",
				observations: [["disposalOrder", "trace"]],
			};
		},
	},
	{
		name: "float16",
		operations: ["Math.f16round(value)", "(half[0] = value, half[0])"],
		scenario(choose, operation) {
			const array = operation !== "Math.f16round(value)";
			return {
				setup: array
					? "let value = 0.5; const half = new Float16Array(1), words = new Uint16Array(half.buffer);"
					: "let value = 0.5;",
				...change(choose, [
					["halfway-to-even", "value = 1 + 3 / 2048;"],
					["negative-zero", "value = -(2 ** -26);"],
					["minimum-subnormal", "value = 2 ** -24;"],
				]),
				observations: array ? [["bits", "words[0]"]] : [],
			};
		},
	},
	{
		name: "regexp-escape",
		operations: ["RegExp.escape(text)"],
		scenario(choose) {
			const text = choose(["a+b[c]", "1 pear-fig", "gum/tree"]);
			return {
				setup: 'let text = "seed";',
				transitionKind: "literal-punctuation",
				transition: `text = ${JSON.stringify(text)};`,
				observations: [
					["literalMatch", 'new RegExp("^(?:" + result + ")$", "u").test(text)'],
				],
			};
		},
	},
	{
		name: "cipher-roundtrip",
		operations: ['roundTrip("aes-256-gcm")', 'roundTrip("aes-256-cbc")'],
		scenario(choose) {
			const n = choose([2, 7, 255]);
			return {
				imports: 'import { createCipheriv, createDecipheriv } from "node:crypto";',
				setup: `const key = Buffer.alloc(32, 1);
let input = Buffer.from("reed"), encrypted, tag;
function roundTrip(algorithm) {
  const gcm = algorithm === "aes-256-gcm", iv = Buffer.alloc(gcm ? 12 : 16, 2);
  const cipher = createCipheriv(algorithm, key, iv);
  encrypted = Buffer.concat([cipher.update(input), cipher.final()]);
  tag = gcm ? cipher.getAuthTag() : undefined;
  const decipher = createDecipheriv(algorithm, key, iv);
  if (gcm) decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(encrypted), decipher.final()]).toString("hex");
}`,
				transitionKind: "binary-message",
				transition: `input = Buffer.from([0, ${n}, 128, 255]);`,
				observations: [
					["ciphertext", 'encrypted?.toString("hex")'],
					["tag", 'tag?.toString("hex")'],
				],
			};
		},
	},
	{
		name: "ed25519",
		operations: ["signAndVerify()"],
		scenario(choose) {
			const text = choose(["reed", "pear", "fig"]);
			return {
				imports:
					'import { createPrivateKey, createPublicKey, sign, verify } from "node:crypto";',
				setup: `const privateKey = createPrivateKey({ format: "jwk", key: {
  kty: "OKP", crv: "Ed25519", d: "nWGxne_9WmC6hEr0kuwsxERJxWl7MmkZcDusAxyuf2A",
  x: "11qYAYKxCrfVS_7TyWQHOg7hcvPapiMlrwIaaPcHURo"
} });
const publicKey = createPublicKey(privateKey);
let message = Buffer.alloc(0), valid;
function signAndVerify() {
  const signature = sign(null, message, privateKey);
  valid = verify(null, message, publicKey, signature);
  return signature.toString("hex");
}`,
				transitionKind: "nonempty-message",
				transition: `message = Buffer.from("${text}");`,
				observations: [["valid", "valid"]],
			};
		},
	},
	{
		name: "zlib-stream",
		operations: ["roundTripChunks()"],
		scenario(choose) {
			const n = choose([2, 7, 255]);
			return {
				async: true,
				imports: `import { createDeflate, createInflate } from "node:zlib";
import { Readable as ZlibInput, Writable as ZlibOutput } from "node:stream";
import { pipeline as zlibPipeline } from "node:stream/promises";`,
				setup: `let chunks = [Buffer.from("reed")];
async function roundTripChunks() {
  const output = [];
  await zlibPipeline(ZlibInput.from(chunks), createDeflate(), createInflate(), new ZlibOutput({
    write(chunk, encoding, done) { output.push(chunk); done(); }
  }));
  return Buffer.concat(output).toString("hex");
}`,
				transitionKind: "split-binary-chunks",
				transition: `chunks = [Buffer.from([0, ${n}]), Buffer.from([128, 255])];`,
				observations: [],
			};
		},
	},
	{
		name: "temporal-arithmetic",
		operations: ["date.add(delta)", "time.add(delta)", "duration.add(delta)"],
		scenario(choose, operation) {
			const [value, type, start, unit, nextUnit] = operation.startsWith("date.")
				? ["date", "PlainDate", "2024-02-29", "days", "years"]
				: operation.startsWith("time.")
					? ["time", "PlainTime", "23:59:30", "seconds", "minutes"]
					: ["duration", "Duration", "PT1H", "hours", "minutes"];
			const n = choose([1, 2, 5]);
			return {
				temporal: true,
				setup: `const ${value} = Temporal.${type}.from("${start}"); let delta = { ${unit}: 1 };`,
				transitionKind: `add-${nextUnit}`,
				transition: `delta = { ${nextUnit}: ${n} };`,
				result: "result?.toString()",
				observations: [
					["comparison", `result && Temporal.${type}.compare(result, ${value})`],
				],
			};
		},
	},
	...builtinFamilies,
];

export const maxPhaseIterations = 262144;
export const familyNames = [...families.map((family) => family.name), "combined"];

/**
 * How big a generated program may get. The fuzzer looks for disagreements and slowdowns
 * in code that reads like an application, so a slowdown must stay attributable to what
 * the case runs and a case must stay fast enough for a few hundred per run; it is not a
 * benchmark suite. `programSize` holds the current step and grows only in steps, and
 * never past `programSizeCeiling`.
 */
export interface ProgramSize {
	// Operations interleaved in the one measured loop.
	operations: number;
	// Statements of deterministic scaffolding in one helper or read function.
	scaffoldingStatements: number;
	// Classes and object shapes one call site alternates between.
	receiverTypes: number;
	// Read contexts nested around one operation.
	readLayers: number;
}
export const programSizeCeiling: ProgramSize = {
	operations: 4,
	scaffoldingStatements: 40,
	receiverTypes: 8,
	readLayers: 5,
};
export const programSize: ProgramSize = {
	operations: 3,
	scaffoldingStatements: 35,
	receiverTypes: 7,
	readLayers: 4,
};

// Total operation counts drawn uniformly: a third of cases keep one operation, and a
// third operation comes up half as often as a second.
const operationCounts = [1, 1, 1, 2, 2, 2, 2, 3, 3].filter(
	(count) => count <= programSize.operations,
);
// Scaffolding is drawn in whole groups of `scaffoldingKinds`, so each record a statement
// reads exists; the smallest still crosses Core's inline limit.
const scaffoldingSizes = [10, 15, 20, 25, 30, 35].filter(
	(count) => count <= programSize.scaffoldingStatements,
);
const receiverCounts = [5, 6, 7].filter((count) => count <= programSize.receiverTypes);
// A nesting read draws its outermost layer one time in sixteen.
const outerLayerPlain = 0.9375;

/** The sizes a program's scaffolded helpers and wide receiver sites draw. */
export interface ScaffoldSize {
	statements: number;
	receivers: number;
	// Whether the statements nothing else reads call small helpers instead.
	calls?: boolean;
	// Whether the statements move values between representations.
	mixed?: boolean;
}
const smallestScaffold: ScaffoldSize = {
	statements: scaffoldingSizes[0]!,
	receivers: receiverCounts[0]!,
};

const scaffoldingKinds: ReadonlyArray<(k: number, index: string, mix: string) => string> =
	[
		(k, index) => `ctxAcc = (ctxAcc + ${k} * (${index} & 3)) | 0;`,
		(k, index) =>
			`if ((${index} + ${k}) & 1) ctxAcc = (ctxAcc ^ ${k * 7}) | 0;
    else ctxAcc = (ctxAcc + ${k}) | 0;`,
		(k) => `const ctxRecord${k} = { low: ctxAcc & 15, high: (ctxAcc >>> 4) & 15 };`,
		(k) =>
			`for (let ctxK = 0; ctxK < ${2 + (k % 3)}; ctxK++) ctxAcc = (ctxAcc * 3 + ctxK + ctxRecord${k - 1}.low) | 0;`,
		(k, index, mix) => `switch ((ctxAcc + ${index}) & 3) {
      case 0: ctxAcc = (ctxAcc + ${k}) | 0; break;
      case 1: ctxAcc = (ctxAcc - ctxRecord${k - 2}.high) | 0; break;
      default: ctxAcc = ${mix}(ctxAcc, ${k});
    }`,
	];

// The same groups, written the way application code moves values between representations:
// a double accumulator with fractional steps folded back into the int32 checksum, a value
// that is an int32 on some passes and a fraction or `-0` on others, a record whose shape
// depends on the counter so the later statements read two or three shapes at one site, a
// closure created and called in the bounded loop, a template literal over a fraction or
// an integer compared to a string, and a record thrown and caught on some passes. The
// template is compared rather than measured: Maligator builds the whole string to read its
// `length`, which on its own passed the warm slowdown bar.
const mixedScaffoldingKinds: ReadonlyArray<
	(k: number, index: string, mix: string) => string
> = [
	(k, index) =>
		`${k ? "" : `let ctxReal = (${index} & 7) * 0.25;\n    `}ctxReal = ctxReal * 0.5 + (${index} & 3) * 0.75 + ${(k % 4) * 0.125};
    ctxAcc = (ctxAcc + ctxReal * 8) | 0;`,
	(k, index) =>
		`const ctxValue${k} = (${index} + ${k}) & 1 ? (ctxAcc & 15) - 7 : (ctxAcc & 7) * -0.5;
    ctxAcc = (ctxAcc + (ctxValue${k} === 0 && 1 / ctxValue${k} < 0 ? ${k} : ctxValue${k} * 2.5)) | 0;`,
	(k, index) => `const ctxShape${k} = (${index} + ${k}) & 3;
    const ctxRecord${k} =
      ctxShape${k} === 0
        ? { low: ctxAcc & 15, high: (ctxAcc >>> 4) & 15 }
        : ctxShape${k} === 1
          ? { high: (ctxAcc >>> 4) & 15, low: ctxAcc & 15 }
          : { low: ctxAcc & 15, high: (ctxAcc >>> 4) & 15, wide: true };`,
	(k) => `for (let ctxK = 0; ctxK < ${2 + (k % 3)}; ctxK++) {
      const ctxStep = (acc) => (acc * 3 + ctxK + ctxRecord${k - 1}.low) | 0;
      ctxAcc = ctxStep(ctxAcc);
    }`,
	(k, index, mix) => `switch ((ctxAcc + ${index}) & 3) {
      case 0: ctxAcc = \`\${(ctxAcc & 3) * 0.5}:\${${index} & 1}\` === "1.5:1" ? (ctxAcc + ${k}) | 0 : (ctxAcc ^ ${k * 3}) | 0; break;
      case 1: ctxAcc = (ctxAcc - ctxRecord${k - 2}.high) | 0; break;
      case 2:
        try {
          if (ctxAcc & 8) throw ctxRecord${k - 2};
          ctxAcc = (ctxAcc + ${k}) | 0;
        } catch (ctxThrown) {
          ctxAcc = (ctxAcc ^ ctxThrown.low) | 0;
        }
        break;
      default: ctxAcc = ${mix}(ctxAcc, ${k});
    }`,
];

// Bodies of distinct helpers that `calls` scaffolding calls in turn. Each stays loop-free
// and small enough for Core to inline on its own, so the inlines add up in the one
// scaffolded caller: from 30 statements they pass Core's per-caller budget for generated
// code, which one big helper or a megamorphic site never reaches.
const scaffoldingSteps: ReadonlyArray<string> = [
	"const record = { low: acc & 15, high: (acc >>> 4) & 15 }; if (record.low > record.high) return (acc + record.low * 3 + k) | 0; return (acc - record.high * 2 + k) | 0;",
	"const mixed = (acc ^ (k * 7)) | 0; if ((acc + k) & 1) return (mixed + (mixed >>> 5)) | 0; return (acc + k * 3 + 1) | 0;",
	"switch ((acc + k) & 3) { case 0: return (acc + k) | 0; case 1: return (acc - (k >>> 1)) | 0; case 2: return (acc ^ (k << 3)) | 0; default: return (acc * 31 + k) | 0; }",
	"const shifted = ((acc << 2) ^ (acc >>> 3)) | 0; const folded = (shifted + (k & 7) * 3) | 0; return folded & 1 ? (folded + k) | 0 : (folded - k) | 0;",
	"const pair = { left: acc & 255, right: k & 255 }; const sum = (pair.left * 5 + pair.right * 3) | 0; return (sum ^ (acc >>> 8)) | 0;",
];
// The kinds whose statements no later statement reads, so `calls` scaffolding can replace
// them without leaving a record unbound.
const replaceableKinds = 2;

/**
 * Deterministic work that makes the enclosing function too big to inline: branches over
 * a counter, local records, a short bounded loop and a call to `mix`, a nested helper
 * `scaffoldMix` declares, or with `calls`, calls to the distinct step helpers it also
 * declares, and with `mixed`, the same groups over mixed representations. It reads only
 * `index` and its own locals and folds into `ctxAcc`, which the caller declares and
 * observes.
 */
function scaffolding(size: ScaffoldSize, index: string, mix: string) {
	const kinds = size.mixed ? mixedScaffoldingKinds : scaffoldingKinds;
	return Array.from({ length: size.statements }, (_, k) => {
		const kind = k % kinds.length;
		if (!size.calls || kind >= replaceableKinds) return kinds[kind]!(k, index, mix);
		const call = Math.floor(k / kinds.length) * replaceableKinds + kind;
		return `ctxAcc = ${mix}Step${call % scaffoldingSteps.length}(ctxAcc, ${k} + (${index} & 3));`;
	}).join("\n    ");
}

function scaffoldingLabel(size: ScaffoldSize) {
	return `${size.statements}${size.calls ? "-calls" : ""}${size.mixed ? "-mixed" : ""}`;
}

function scaffoldMix(mix: string, size: ScaffoldSize) {
	const steps = size.calls
		? scaffoldingSteps.map((body, i) => `\n  function ${mix}Step${i}(acc, k) { ${body} }`)
		: [];
	return `function ${mix}(acc, k) { return (acc * 31 + k) | 0; }${steps.join("")}`;
}

interface ReadContext {
	name: string;
	// Names the context's size in the shape label.
	label?: (size: ScaffoldSize) => string;
	// Evaluates the operation in a function other than `read`, which rebinds `this`,
	// `arguments`, `new.target` and a direct eval's scope.
	moves?: true;
	// Bookkeeping the context keeps beside the operation, observed with the scenario.
	observe?: string;
	render: (before: string, operation: string, size?: ScaffoldSize) => string;
}

// Every context runs `beforeRead` and then evaluates the operation exactly once, from a
// single source position, and passes its value or exception through unchanged. None
// applies `??` or `||`, or a default that the operation's value could trigger, or awaits,
// so a returned promise reaches the awaiting loop as is. Index 0 is the plain read that
// reductions fall back to.
export const readContexts: ReadonlyArray<ReadContext> = [
	{
		name: "plain",
		render: (before, operation) => `function read() { ${before}return ${operation}; }`,
	},
	{
		name: "switch",
		observe: "ctxPath",
		render: (before, operation) => `let ctxTicks = 0, ctxPath = 0;
  function read() {
    ${before}let ctxOut;
    switch (ctxTicks++ % 3) {
      case 0:
        ctxPath += 1;
      case 1:
        ctxPath += 2;
      default:
        ctxOut = (${operation});
    }
    return ctxOut;
  }`,
	},
	{
		name: "labeled-loop",
		render: (before, operation) => `function read() {
    ${before}let ctxOut;
    ctxOuter: for (let ctxI = 0; ctxI < 2; ctxI++) {
      for (let ctxJ = 0; ; ctxJ++) {
        if (ctxJ < ctxI) continue;
        if (ctxI === 0) continue ctxOuter;
        ctxOut = (${operation});
        break ctxOuter;
      }
    }
    return ctxOut;
  }`,
	},
	{
		name: "do-while",
		render: (before, operation) => `function read() {
    ${before}let ctxOut, ctxRuns = 0;
    do ctxOut = (${operation});
    while (++ctxRuns < 1);
    return ctxOut;
  }`,
	},
	{
		name: "for-of",
		render: (before, operation) => `function read() {
    ${before}let ctxOut;
    for (const ctxItem of [0]) ctxOut = (${operation});
    return ctxOut;
  }`,
	},
	{
		// The break keeps one iteration even if a scenario adds enumerable inherited keys.
		name: "for-in",
		render: (before, operation) => `function read() {
    ${before}let ctxOut;
    for (const ctxKey in { only: 0 }) { ctxOut = (${operation}); break; }
    return ctxOut;
  }`,
	},
	{
		name: "try-finally",
		observe: "ctxSettled",
		render: (before, operation) => `let ctxSettled = 0;
  function read() {
    ${before}try { return (${operation}); } finally { ctxSettled++; }
  }`,
	},
	{
		name: "nested-blocks",
		render: (before, operation) => `function read() {
    ${before}const ctxValue = 0;
    {
      let ctxValue = (${operation});
      {
        const ctxCopy = ctxValue;
        { const ctxValue = ctxCopy; return ctxValue; }
      }
    }
  }`,
	},
	{
		name: "comma-conditional",
		render: (before, operation) => `let ctxSeen = 0;
  function read() { ${before}return (ctxSeen++, ctxSeen > 0 ? (${operation}) : ctxSeen); }`,
	},
	{
		// The holder drops the value after each read so it outlives the read no longer than
		// in the plain shape.
		name: "optional-holder",
		render: (before, operation) => `const ctxHolder = { inner: null, missing: null };
  function read() {
    ${before}ctxHolder.inner = { value: (${operation}) };
    const ctxOut = ctxHolder?.inner?.value;
    ctxHolder.inner = ctxHolder.missing?.inner;
    return ctxOut;
  }`,
	},
	{
		name: "destructuring",
		render: (before, operation) => `function read() {
    ${before}let ctxOut;
    ({ list: [ctxOut] } = { list: [(${operation})] });
    return ctxOut;
  }`,
	},
	{
		name: "spread",
		render: (before, operation) => `function read() {
    ${before}const ctxList = [0, ...[(${operation})]];
    return ctxList[1];
  }`,
	},
	{
		name: "class-method",
		moves: true,
		render: (
			before,
			operation,
		) => `class CtxReader { read() { ${before}return (${operation}); } }
  const ctxReader = new CtxReader();
  function read() { return ctxReader.read(); }`,
	},
	{
		name: "class-getter",
		moves: true,
		render: (
			before,
			operation,
		) => `class CtxReader { get value() { ${before}return (${operation}); } }
  const ctxReader = new CtxReader();
  function read() { return ctxReader.value; }`,
	},
	{
		name: "class-static",
		moves: true,
		render: (
			before,
			operation,
		) => `class CtxReader { static read() { ${before}return (${operation}); } }
  function read() { return CtxReader.read(); }`,
	},
	{
		name: "class-private",
		moves: true,
		render: (before, operation) => `class CtxReader {
    #read() { ${before}return (${operation}); }
    read() { return this.#read(); }
  }
  const ctxReader = new CtxReader();
  function read() { return ctxReader.read(); }`,
	},
	{
		name: "closure",
		moves: true,
		render: (before, operation) => `function ctxMakeReader() {
    let ctxCount = 0;
    return () => { ctxCount++; ${before}return (${operation}); };
  }
  const ctxReadClosure = ctxMakeReader();
  function read() { return ctxReadClosure(); }`,
	},
	{
		name: "generator",
		moves: true,
		render: (
			before,
			operation,
		) => `function* ctxProduce() { ${before}yield (${operation}); }
  function read() {
    let ctxOut;
    for (const ctxValue of ctxProduce()) ctxOut = ctxValue;
    return ctxOut;
  }`,
	},
	{
		name: "try-catch",
		render: (before, operation) => `function read() {
    ${before}try { return (${operation}); } catch (ctxError) { throw ctxError; }
  }`,
	},
	{
		name: "computed-key",
		render: (before, operation) => `let ctxTurn = 0;
  function read() {
    ${before}const ctxKey = ctxTurn++ & 1 ? "beta" : "alpha";
    const ctxRecord = { [ctxKey]: (${operation}) };
    return ctxRecord[ctxKey];
  }`,
	},
	{
		// The counter stays within 0..3, so both conditions are always false.
		name: "nested-ternary",
		render: (before, operation) => `let ctxDepth = 0;
  function read() {
    ${before}ctxDepth = (ctxDepth + 1) & 3;
    return ctxDepth > 3 ? 0 : ctxDepth < 0 ? "" : (${operation});
  }`,
	},
	{
		// An arrow function shares `this`, `arguments`, `new.target` and the scope a direct
		// eval sees with `read`, so the operation doesn't move.
		name: "immediate-closure",
		render: (before, operation) =>
			`function read() { ${before}return (() => (${operation}))(); }`,
	},
	{
		// `read` calls ctxRead without an argument, so the default always evaluates the
		// operation. `beforeRead` holds only statements, which stay in `read`.
		name: "default-parameter",
		moves: true,
		render: (
			before,
			operation,
		) => `function ctxRead(ctxValue = (${operation})) { return ctxValue; }
  function read() { ${before}return ctxRead(); }`,
	},
	{
		name: "object-getter",
		moves: true,
		render: (
			before,
			operation,
		) => `const ctxSource = { get value() { ${before}return (${operation}); } };
  function read() { return ctxSource.value; }`,
	},
	{
		name: "switch-middle-default",
		observe: "ctxPath",
		render: (before, operation) => `let ctxTurn = 0, ctxPath = 0;
  function read() {
    ${before}switch (ctxTurn++ % 3) {
      case 0: ctxPath += 1;
      default: ctxPath += 2;
      case 1: ctxPath += 4;
    }
    return (${operation});
  }`,
	},
	{
		name: "return-or-throw",
		observe: "ctxCaught",
		render: (before, operation) => `let ctxTurn = 0, ctxCaught = 0;
  function read() {
    ${before}const ctxOut = (${operation});
    if (ctxTurn++ % 4) return ctxOut;
    try { throw ctxOut; } catch (ctxThrown) { ctxCaught++; return ctxThrown; }
  }`,
	},
	{
		name: "getter-setter",
		render: (before, operation) => `let ctxSlot;
  const ctxPair = {
    set value(v) { ctxSlot = v; },
    get value() { const v = ctxSlot; ctxSlot = undefined; return v; }
  };
  function read() { ${before}ctxPair.value = (${operation}); return ctxPair.value; }`,
	},
	{
		name: "recursive-call",
		moves: true,
		render: (before, operation) => `let ctxTurn = 0;
  function ctxRecur(depth) {
    if (depth > 0) return ctxRecur(depth - 1);
    ${before}return (${operation});
  }
  function read() { return ctxRecur(1 + (ctxTurn++ & 1)); }`,
	},
	{
		name: "arguments-rest",
		render: (before, operation) => `let ctxTurn = 0;
  function ctxForward(choice, ...rest) {
    if (choice) return rest[0];
    return arguments[1];
  }
  function read() { ${before}return ctxForward(ctxTurn++ & 1, (${operation})); }`,
	},
	{
		name: "iteration-closure",
		observe: "ctxCaptured",
		render: (before, operation) => `let ctxTurn = 0, ctxCaptured = 0;
  function read() {
    ${before}let ctxChosen;
    const ctxPick = ctxTurn++ & 1;
    for (let ctxI = 0; ctxI < 2; ctxI++) {
      if (ctxPick === ctxI) ctxChosen = () => { ctxCaptured += ctxI; return (${operation}); };
    }
    return ctxChosen();
  }`,
	},
	{
		name: "super-getter",
		moves: true,
		render: (before, operation) => `let ctxReader;
  class CtxBase {
    #evaluate() { ${before}return (${operation}); }
    get value() { return this.#evaluate(); }
  }
  class CtxMiddle extends CtxBase { get value() { return super.value; } }
  class CtxLeaf extends CtxMiddle {
    static { ctxReader = new this(); }
    get value() { return super.value; }
  }
  function read() { return ctxReader.value; }`,
	},
	{
		// Only catch the synthetic throw. An exception from the operation must reach the caller.
		name: "unwind-finally",
		observe: "ctxSettled",
		render: (before, operation) => `let ctxTurn = 0, ctxSettled = 0;
  function ctxFinish(value) {
    if ((ctxTurn++ & 3) === 0) throw value;
    return value;
  }
  function ctxForward(value) {
    try { return ctxFinish(value); } finally { ctxSettled++; }
  }
  function read() {
    ${before}const ctxOut = (${operation});
    try { return ctxForward(ctxOut); }
    catch (ctxThrown) { ctxSettled += 4; return ctxThrown; }
  }`,
	},
	{
		name: "sibling-closures",
		observe: "ctxSumTurns",
		render: (before, operation) => `function ctxMakePair() {
    let turn = 0;
    return { advance: () => { turn = (turn + 1) & 3; }, current: () => turn };
  }
  const ctxPair = ctxMakePair();
  let ctxSumTurns = 0;
  function read() {
    ctxPair.advance();
    ctxSumTurns += ctxPair.current();
    ${before}return (${operation});
  }`,
	},
	{
		name: "labeled-block",
		observe: "ctxStayed",
		render: (before, operation) => `let ctxTurn = 0, ctxStayed = 0;
  function read() {
    ${before}let ctxOut;
    ctxBlock: {
      ctxOut = (${operation});
      if (ctxTurn++ & 1) break ctxBlock;
      ctxStayed++;
    }
    return ctxOut;
  }`,
	},
	{
		// Both handlers rethrow anything but the private signal, so an exception from the
		// operation reaches the caller unchanged.
		name: "counted-rethrow",
		observe: "ctxRethrown",
		render: (before, operation) => `const ctxSignal = {};
  let ctxTurn = 0, ctxRethrown = 0;
  function read() {
    ${before}let ctxOut;
    try {
      try {
        ctxOut = (${operation});
        if (ctxTurn++ % 3 === 0) throw ctxSignal;
      } catch (ctxError) {
        if (ctxError !== ctxSignal || ctxTurn & 1) throw ctxError;
        ctxRethrown += 4;
      }
    } catch (ctxOuter) {
      if (ctxOuter !== ctxSignal) throw ctxOuter;
      ctxRethrown++;
    }
    return ctxOut;
  }`,
	},
	{
		name: "spin-break",
		observe: "ctxSpun",
		render: (before, operation) => `let ctxTurn = 0, ctxSpun = 0;
  function read() {
    ${before}let ctxOut, ctxLeft = ctxTurn++ % 3;
    while (true) {
      if (ctxLeft === 0) {
        ctxOut = (${operation});
        break;
      }
      ctxLeft--;
      ctxSpun++;
    }
    return ctxOut;
  }`,
	},
	{
		// The spot cycles through every cell, so each call returns from inside the loops
		// and never falls off the end.
		name: "nested-return",
		moves: true,
		render: (before, operation) => `let ctxTurn = 0;
  function ctxFirstAt(ctxSpot) {
    for (let ctxRow = 0; ctxRow < 2; ctxRow++) {
      for (let ctxColumn = 0; ctxColumn < 2; ctxColumn++) {
        if (ctxRow * 2 + ctxColumn === ctxSpot) return (${operation});
      }
    }
  }
  function read() { ${before}return ctxFirstAt(ctxTurn++ & 3); }`,
	},
	{
		// Each closure captures the binding of its own block, which an inner block shadows,
		// and the outer binding changes after its closure exists.
		name: "shadowed-capture",
		observe: "ctxShadowed",
		render: (before, operation) => `let ctxTurn = 0, ctxShadowed = 0;
  function read() {
    ${before}let ctxLevel = ctxTurn++ & 3;
    const ctxSeenOuter = () => ctxLevel;
    ctxLevel ^= 1;
    {
      let ctxLevel = 4;
      const ctxSeenMiddle = () => ctxLevel;
      ctxLevel += 1;
      {
        const ctxLevel = (${operation});
        ctxShadowed = (ctxShadowed + ctxSeenOuter() * 8 + ctxSeenMiddle()) | 0;
        return ctxLevel;
      }
    }
  }`,
	},
	{
		// Odd passes carry the result out of the `try` block in a thrown record that the
		// `catch` clause destructures. The operation runs before the `try`, so its own
		// exception never reaches the pattern, and the record has no prototype, so the
		// pattern reads only own data properties.
		name: "catch-destructure",
		observe: "ctxCaught",
		render: (before, operation) => `let ctxTurn = 0, ctxCaught = 0;
  function read() {
    ${before}const ctxOut = (${operation});
    try {
      if (ctxTurn++ & 1) throw { __proto__: null, value: ctxOut, turn: ctxTurn };
      return ctxOut;
    } catch ({ value, turn }) {
      ctxCaught = (ctxCaught + (turn & 3) + 1) | 0;
      return value;
    }
  }`,
	},
	{
		// A plain `break` leaves only the `switch`, so the loop passes through the other
		// cases before the read's case leaves the loop through its label.
		name: "switch-break",
		observe: "ctxScanned",
		render: (before, operation) => `let ctxTurn = 0, ctxScanned = 0;
  function read() {
    ${before}let ctxOut, ctxLeft = ctxTurn++ % 3;
    ctxScan: for (;;) {
      switch (ctxLeft--) {
        case 0:
          ctxOut = (${operation});
          break ctxScan;
        case 1:
          ctxScanned += 2;
          break;
        default:
          ctxScanned++;
      }
    }
    return ctxOut;
  }`,
	},
	{
		// The counter cycles through five steps, and each takes a different branch.
		name: "else-if-chain",
		observe: "ctxBranch",
		render: (before, operation) => `let ctxTurn = 0, ctxBranch = 0;
  function read() {
    ${before}const ctxStep = ctxTurn++ % 5;
    const ctxOut = (${operation});
    if (ctxStep === 0) {
      ctxBranch += 1;
      return ctxOut;
    } else if (ctxStep < 2) ctxBranch += 3;
    else if (ctxStep <= 3 && ctxStep !== 2) ctxBranch += 5;
    else if (ctxStep > 3) {
      ctxBranch += 7;
      return ctxOut;
    } else ctxBranch += 11;
    return ctxOut;
  }`,
	},
	{
		// Every read declares a new class in a block, so its constructor, prototype and
		// method are fresh objects on each pass, and its static block runs each time.
		name: "block-class",
		moves: true,
		observe: "ctxDeclared",
		render: (before, operation) => `let ctxDeclared = 0;
  function read() {
    ${before}{
      class CtxLocal {
        static { ctxDeclared++; }
        take() { return (${operation}); }
      }
      return new CtxLocal().take();
    }
  }`,
	},
	{
		// The scaffolding runs before the operation, so a read that throws still adds it.
		name: "scaffolded",
		label: (size) => `scaffolded-${scaffoldingLabel(size)}`,
		observe: "ctxScaffolded",
		render: (before, operation, size = smallestScaffold) => `let ctxScaffolded = 0;
  ${scaffoldMix("ctxReadMix", size)}
  function read() {
    ${before}let ctxAcc = ctxScaffolded & 15;
    ${scaffolding(size, "ctxScaffolded", "ctxReadMix")}
    ctxScaffolded = (ctxScaffolded + ctxAcc + 1) | 0;
    return (${operation});
  }`,
	},
];

// Contexts a choice drawn after all others puts in place of the first operation's innermost
// non-plain context, and another one in place of each following operation's, so earlier
// recipes keep their draws and plain reads keep their share. Index 0 keeps the earlier
// context.
export const laterReadContexts: ReadonlyArray<ReadContext> = [
	readContexts[0]!,
	{
		// `ctxSeen` is assigned before its declaration, and the loop's `var` bindings belong
		// to the whole function, so the closure made after the loop reads their last values.
		name: "var-hoisted",
		observe: "ctxHoisted",
		render: (before, operation) => `let ctxTurn = 0, ctxHoisted = 0;
  function read() {
    ${before}ctxSeen = ctxTurn++ & 3;
    for (var ctxI = 0; ctxI < 2; ctxI++) var ctxLast = ctxI + ctxSeen;
    var ctxSeen;
    const ctxLater = () => ctxI * 4 + ctxLast;
    ctxHoisted = (ctxHoisted + ctxLater()) | 0;
    var ctxOut = (${operation});
    return ctxOut;
  }`,
	},
	{
		// A strict-mode function declared in a block is bound when the block starts, so the
		// block calls it before its declaration, through a binding each read creates anew.
		name: "block-function",
		moves: true,
		observe: "ctxDescents",
		render: (before, operation) => `let ctxTurn = 0, ctxDescents = 0;
  function read() {
    ${before}{
      return ctxDescend(ctxTurn++ & 1);
      function ctxDescend(depth) {
        if (depth === 0) return (${operation});
        ctxDescents++;
        return ctxDescend(depth - 1);
      }
    }
  }`,
	},
	{
		// The expression's own name is bound only inside it, so the recursion goes through
		// that binding rather than the `const` the expression initializes.
		name: "named-function-expression",
		moves: true,
		observe: "ctxStepped",
		render: (before, operation) => `let ctxTurn = 0, ctxStepped = 0;
  const ctxWalk = function ctxStep(depth) {
    if (depth === 0) return (${operation});
    ctxStepped += depth;
    return ctxStep(depth - 1);
  };
  function read() { ${before}return ctxWalk(1 + (ctxTurn++ & 1)); }`,
	},
];

interface CallPath {
	name: string;
	// Names the path's size in the shape label.
	label?: (size: ScaffoldSize) => string;
	// Calls `read` as a detached value or as another object's method, so it receives
	// another `this` than the direct call gives it.
	detaches?: true;
	// `views` maps each part's result expression to what consumers may inspect of it.
	setup?: (
		targets: ReadonlyArray<string>,
		views: ReadonlyArray<(result: string) => string>,
		size?: ScaffoldSize,
	) => string;
	call: (target: string, part: number) => string;
	// Calls the path with a second function each iteration; it adds to `ctxWork`.
	alternate?: string;
	// The call itself adds to `ctxWork`.
	work?: true;
}

function helperFrames(depth: number): CallPath {
	return {
		name: `helpers-${depth}`,
		detaches: true,
		setup: () =>
			Array.from({ length: depth }, (_, i) =>
				i === 0
					? "function ctxHop1(target) { return target(); }"
					: `function ctxHop${i + 1}(target) { return ctxHop${i}(target); }`,
			).join("\n  "),
		call: (target) => `ctxHop${depth}(${target})`,
	};
}

// How the sample loop reaches each part's `read`. A target is the part's read function.
export const callPaths: ReadonlyArray<CallPath> = [
	{ name: "direct", call: (target) => `${target}()` },
	helperFrames(1),
	helperFrames(2),
	helperFrames(3),
	{
		name: "polymorphic-site",
		detaches: true,
		setup: () => `function ctxInvoke(target) { return target(); }
  function ctxOther() { return "other"; }`,
		call: (target) => `ctxInvoke(${target})`,
		alternate: "ctxWork = (ctxWork + ctxInvoke(ctxOther).length) | 0;",
	},
	{
		name: "class-instance",
		detaches: true,
		setup: (targets) => `class CtxDriver {
    constructor(target) { this.target = target; }
    run() { return this.target(); }
  }
  ${targets.map((target, i) => `const ctxDriver${i} = new CtxDriver(${target});`).join("\n  ")}`,
		call: (_, part) => `ctxDriver${part}.run()`,
	},
	{
		name: "object-method",
		setup: (targets) =>
			targets
				.map((target, i) => `const ctxApi${i} = { invoke() { return ${target}(); } };`)
				.join("\n  "),
		call: (_, part) => `ctxApi${part}.invoke()`,
	},
	{
		name: "array-closure",
		setup: (targets) =>
			`const ctxReaders = [${targets.map((target) => `() => ${target}()`).join(", ")}];`,
		call: (_, part) => `ctxReaders[${part}]()`,
	},
	{ name: "optional-call", call: (target) => `${target}?.()` },
	{
		name: "spread-call",
		setup: () => "const ctxNoArgs = [];",
		call: (target) => `${target}(...ctxNoArgs)`,
	},
	{
		name: "destructured",
		detaches: true,
		setup: (targets) =>
			targets
				.map((target, i) => `const { read: ctxRead${i} } = { read: ${target} };`)
				.join("\n  "),
		call: (_, part) => `ctxRead${part}()`,
	},
	{
		// Folding the captured index into `ctxWork` observes each iteration's own binding.
		name: "per-iteration-closure",
		work: true,
		call: (target) => `(() => (ctxWork = (ctxWork + i) | 0, ${target}()))()`,
	},
	{
		// An unrolled loop duplicates the call expression. Each component needs one template site.
		name: "template-tag",
		detaches: true,
		work: true,
		setup: (targets) => `let ctxTagSite;
  function ctxTag(strings, target) {
    if (strings === ctxTagSite) ctxWork++;
    ctxTagSite = strings;
    return target();
  }
  ${targets.map((target, i) => `function ctxTagged${i}() { return ctxTag\`read \${${target}}\`; }`).join("\n  ")}`,
		call: (_, part) => `ctxTagged${part}()`,
	},
	{
		name: "overridden-method",
		work: true,
		setup: (targets) =>
			targets
				.map(
					(target, i) => `class CtxCaller${i} {
    run() { ctxWork++; return ${target}(); }
  }
  class CtxOtherCaller${i} extends CtxCaller${i} {
    run() { ctxWork += 2; return ${target}(); }
  }
  const ctxEven${i} = new CtxCaller${i}(), ctxOdd${i} = new CtxOtherCaller${i}();`,
				)
				.join("\n  "),
		call: (_, part) => `(i & 1 ? ctxOdd${part} : ctxEven${part}).run()`,
	},
	{
		name: "recursive-helper",
		detaches: true,
		work: true,
		setup: () => `function ctxDescend(target, depth) {
    if (depth === 0) return target();
    ctxWork = (ctxWork + depth) | 0;
    return ctxDescend(target, depth - 1);
  }`,
		call: (target) => `ctxDescend(${target}, 2)`,
	},
	{
		// The closure captures a binding that changes after the closure exists, so it can't
		// be copied in when the closure is created.
		name: "deferred-closure",
		work: true,
		setup: (targets) =>
			targets
				.map(
					(target, i) => `function ctxDeferred${i}(index) {
    let ctxSeen = index & 7;
    const ctxLater = () => (ctxWork = (ctxWork + ctxSeen) | 0, ${target}());
    ctxSeen += 2;
    ctxWork = (ctxWork * 3) | 0;
    return ctxLater();
  }`,
				)
				.join("\n  "),
		call: (_, part) => `ctxDeferred${part}(i)`,
	},
	{
		name: "static-private",
		work: true,
		setup: (targets) =>
			targets
				.map(
					(target, i) => `class CtxGate${i} {
    static #enter(turn) { ctxWork = (ctxWork + turn) | 0; return ${target}(); }
    static run(index) { return this.#enter(index & 3); }
  }`,
				)
				.join("\n  "),
		call: (_, part) => `CtxGate${part}.run(i)`,
	},
	{
		// The object outlives the phase, so its own counter carries across iterations.
		name: "carried-getter",
		work: true,
		setup: (targets) =>
			targets
				.map(
					(target, i) => `const ctxCarrier${i} = {
    reads: 0,
    get value() { this.reads++; ctxWork = (ctxWork + (this.reads & 3)) | 0; return ${target}(); }
  };`,
				)
				.join("\n  "),
		call: (_, part) => `ctxCarrier${part}.value`,
	},
	{
		name: "handler-table",
		work: true,
		setup: (targets) =>
			targets
				.map(
					(target, i) => `const ctxHandlers${i} = {
    even: () => ${target}(),
    odd: () => (ctxWork = (ctxWork + 5) | 0, ${target}())
  };`,
				)
				.join("\n  "),
		call: (_, part) => `ctxHandlers${part}[i & 1 ? "odd" : "even"]()`,
	},
	{
		// A base class runs its field initializers before the constructor body, so a read
		// that throws leaves `ctxWork` unchanged.
		name: "constructed-box",
		work: true,
		setup: (targets) =>
			targets
				.map(
					(target, i) => `class CtxBox${i} {
    value = ${target}();
    constructor(index) { ctxWork = (ctxWork + (index & 3)) | 0; }
  }`,
				)
				.join("\n  "),
		call: (_, part) => `new CtxBox${part}(i).value`,
	},
	{
		// Each read stores a closure over its own index and calls the one stored two reads
		// earlier, so a closure runs after the iteration that created it ended. The queue
		// outlives the phase, so the after phase starts with the before phase's closures.
		name: "closure-ring",
		work: true,
		setup: (targets) =>
			targets
				.map(
					(target, i) => `const ctxQueued${i} = [null, null, null, null];
  function ctxLater${i}(index) {
    const ctxDue = ctxQueued${i}[(index + 2) & 3];
    const ctxMade = () => (ctxWork = (ctxWork + (index & 7)) | 0, ${target}());
    ctxQueued${i}[index & 3] = ctxMade;
    return (ctxDue ?? ctxMade)();
  }`,
				)
				.join("\n  "),
		call: (_, part) => `ctxLater${part}(i)`,
	},
	{
		// An explicit `undefined` takes the default like a missing argument, and a later
		// initializer reads an earlier parameter.
		name: "default-initializer",
		work: true,
		setup: (targets) =>
			targets
				.map(
					(
						target,
						i,
					) => `function ctxDefaulted${i}(index, offset = index & 3, value = ${target}()) {
    ctxWork = (ctxWork + offset) | 0;
    return value;
  }`,
				)
				.join("\n  "),
		call: (_, part) => `ctxDefaulted${part}(i, i & 1 ? undefined : 4)`,
	},
	{
		// The depth alternates with the index, so the two helpers take turns reading.
		name: "mutual-recursion",
		work: true,
		setup: (targets) =>
			targets
				.map(
					(target, i) => `function ctxPing${i}(depth) {
    if (depth === 0) return ${target}();
    ctxWork = (ctxWork + depth) | 0;
    return ctxPong${i}(depth - 1);
  }
  function ctxPong${i}(depth) {
    if (depth === 0) return ${target}();
    ctxWork = (ctxWork * 3 + depth) | 0;
    return ctxPing${i}(depth - 1);
  }`,
				)
				.join("\n  "),
		call: (_, part) => `ctxPing${part}(1 + (i & 1))`,
	},
	{
		// Each read's result picks the call site of the next read. It sees the result
		// through the consumers' view, so a volatile result routes only by its type. The
		// route outlives the phase, like the scenario's state.
		name: "result-routed",
		work: true,
		setup: (targets, views) =>
			targets
				.map(
					(target, i) => `let ctxRoute${i} = 0;
  const ctxDetour${i} = { run(index) { ctxWork = (ctxWork + (index & 7) + 1) | 0; return ${target}(); } };
  function ctxRouted${i}(index) {
    const ctxValue = ctxRoute${i} ? ctxDetour${i}.run(index) : ${target}();
    const ctxSeen = ${views[i]!("ctxValue")};
    ctxRoute${i} = (${primitiveOf("ctxSeen")} + index) & 1;
    return ctxValue;
  }`,
				)
				.join("\n  "),
		call: (_, part) => `ctxRouted${part}(i)`,
	},
	{
		// Even indices omit `value` and odd ones pass an explicit `undefined`, so both take
		// the default. The records have no prototype, so the missing key never reaches an
		// accessor a scenario adds to `Object.prototype`.
		name: "destructured-default",
		work: true,
		setup: (targets) =>
			targets
				.map(
					(target, i) => `function ctxUnpacked${i}({ index, value = ${target}() }) {
    ctxWork = (ctxWork + (index & 3) + 1) | 0;
    return value;
  }`,
				)
				.join("\n  "),
		call: (_, part) =>
			`ctxUnpacked${part}(i & 1 ? { __proto__: null, index: i, value: undefined } : { __proto__: null, index: i })`,
	},
	{
		// Both methods are defined under computed keys, and the odd one calls the even one
		// through a computed member of `this`.
		name: "computed-method",
		work: true,
		setup: (targets) =>
			targets
				.map(
					(target, i) => `const ctxMethodKeys${i} = ["even${i}", "odd${i}"];
  const ctxComputed${i} = {
    [ctxMethodKeys${i}[0]](index) { ctxWork = (ctxWork + (index & 3)) | 0; return ${target}(); },
    [ctxMethodKeys${i}[1]](index) { ctxWork = (ctxWork + 5) | 0; return this[ctxMethodKeys${i}[0]](index); }
  };`,
				)
				.join("\n  "),
		call: (_, part) => `ctxComputed${part}[ctxMethodKeys${part}[i & 1]](i)`,
	},
	{
		// The middle class overrides the root's getter, and the leaf inherits it while
		// overriding the getter it reads through `this`.
		name: "middle-getter",
		work: true,
		setup: (targets) =>
			targets
				.map(
					(target, i) => `class CtxTier${i} {
    get value() { return undefined; }
    get step() { return 1; }
  }
  class CtxMiddleTier${i} extends CtxTier${i} {
    get value() { ctxWork = (ctxWork + this.step) | 0; return ${target}(); }
  }
  class CtxLeafTier${i} extends CtxMiddleTier${i} { get step() { return 2; } }
  const ctxTier${i} = new CtxLeafTier${i}();`,
				)
				.join("\n  "),
		call: (_, part) => `ctxTier${part}.value`,
	},
	{
		// Odd indices pass an instance, which carries the private field, to the private
		// method, and even ones a bare record, which reads directly.
		name: "brand-check",
		work: true,
		setup: (targets) =>
			targets
				.map(
					(target, i) => `class CtxBrand${i} {
    #weight = 3;
    #read(index) { ctxWork = (ctxWork + this.#weight + (index & 3)) | 0; return ${target}(); }
    static run(ctxHolder, index) {
      if (#weight in ctxHolder) return ctxHolder.#read(index);
      ctxWork = (ctxWork * 3 + 1) | 0;
      return ${target}();
    }
  }
  const ctxBranded${i} = new CtxBrand${i}(), ctxUnbranded${i} = { __proto__: null };`,
				)
				.join("\n  "),
		call: (_, part) =>
			`CtxBrand${part}.run(i & 1 ? ctxBranded${part} : ctxUnbranded${part}, i)`,
	},
	{
		// An arrow picked from a table calls a closure that a factory made over a binding
		// changed after the closure exists, so each read passes through two closure paths.
		name: "relayed-closure",
		work: true,
		setup: (targets) =>
			targets
				.map(
					(target, i) => `function ctxInner${i}(index) {
    let ctxSeen = index & 7;
    const ctxLater = () => (ctxWork = (ctxWork + ctxSeen) | 0, ${target}());
    ctxSeen ^= 1;
    return ctxLater;
  }
  const ctxRelays${i} = [
    (index) => ctxInner${i}(index)(),
    (index) => (ctxWork = (ctxWork * 3) | 0, ctxInner${i}(index + 1)())
  ];`,
				)
				.join("\n  "),
		call: (_, part) => `ctxRelays${part}[i & 1](i)`,
	},
	{
		// One site calls two helpers that read in different statement contexts: even
		// indices in a `try` whose `finally` adds to the work, odd ones in a labeled loop.
		name: "two-helpers",
		work: true,
		setup: (targets) =>
			targets
				.map(
					(target, i) => `function ctxGuarded${i}(index) {
    try { return ${target}(); } finally { ctxWork = (ctxWork + (index & 3)) | 0; }
  }
  function ctxScanned${i}(index) {
    let ctxOut;
    ctxFound: for (let ctxK = 0; ; ctxK++) {
      if (ctxK < (index & 2)) continue;
      ctxOut = ${target}();
      break ctxFound;
    }
    ctxWork = (ctxWork + 5) | 0;
    return ctxOut;
  }`,
				)
				.join("\n  "),
		call: (_, part) => `(i & 1 ? ctxScanned${part}(i) : ctxGuarded${part}(i))`,
	},
	{
		// The helper's scaffolding runs before the read, so a read that throws still adds it.
		name: "scaffolded-helper",
		label: (size) => `scaffolded-helper-${scaffoldingLabel(size)}`,
		work: true,
		setup: (targets, _, size = smallestScaffold) => `${scaffoldMix("ctxPathMix", size)}
  ${targets
		.map(
			(target, i) => `function ctxScaffoldedHelper${i}(index) {
    let ctxAcc = index & 15;
    ${scaffolding(size, "index", "ctxPathMix")}
    ctxWork = (ctxWork + ctxAcc) | 0;
    return ${target}();
  }`,
		)
		.join("\n  ")}`,
		call: (_, part) => `ctxScaffoldedHelper${part}(i)`,
	},
	{
		// One method call site cycles through more classes and literal shapes than Core
		// inlines candidates for or a cache row keeps layouts of. Each literal starts with
		// its own key, so no two receivers share a layout.
		name: "receivers",
		label: (size) => `receivers-${size.receivers}`,
		work: true,
		setup: (targets, _, size = smallestScaffold) =>
			targets
				.map((target, i) => {
					const run = `run(index) { ctxWork = (ctxWork + this.weight + (index & 1)) | 0; return ${target}(); }`;
					const receivers = Array.from({ length: size.receivers }, (_, k) =>
						k % 2
							? `{ slot${k}: ${k}, weight: ${k + 1}, ${run} }`
							: `new (class CtxReceiver${k} {
      weight = ${k + 1};
      ${run}
    })()`,
					);
					return `const ctxReceivers${i} = [
    ${receivers.join(",\n    ")}
  ];`;
				})
				.join("\n  "),
		call: (_, part) => `ctxReceivers${part}[i % ctxReceivers${part}.length].run(i)`,
	},
];

// Call paths a choice drawn after all others puts in place of a non-plain call path, like
// `laterReadContexts`. Index 0 keeps the earlier path. A constructor function called with
// and without `new`, `super` in an object literal method and a generator delegating
// through `yield*` stay out: each passed the warm slowdown bar on its own, because
// Maligator constructs and calls them several times slower than Node.
// So do a class that extends a derived class and a derived class whose base or own
// constructor branches, at 32 to 49 ns per construct against 1 to 4 for Node, and a
// derived class without a constructor of its own, which passed the warm bar on its own
// at up to 4 times Node: its default constructor costs Maligator 27 ns per construct
// when the case's function declares the class, against 4 at top level. `super(...rest)`
// stays out because spreading the rest calls the array iterator, which an operation may
// replace.
// So does a helper that also stores into a static field of its class on every call, at 5
// to 11 times Node, or reads a second one, at up to 3 times on a fresh binary: Maligator
// loads and stores static fields through slower paths than Node's inline caches.
// So does an instance a base class declared in the case's function constructs per read
// and then stores past the read, such as the latest instance in a scenario binding, or
// holds across reads: Maligator allocates it and reaches its fields and method through
// property caches, while it scalar-replaces an instance that stays in the reading frame,
// whose fields the call site reads back or whose prototype method it calls, right away
// or after reading one of its fields from a local.
export const laterCallPaths: ReadonlyArray<CallPath> = [
	callPaths[0]!,
	{
		// The helper never mentions `arguments`, so the rest array is the only copy of its
		// extra arguments, and odd indices pass two of them.
		name: "rest-parameters",
		work: true,
		setup: (targets) =>
			targets
				.map(
					(target, i) => `function ctxGathered${i}(index, ...ctxExtra) {
    ctxWork = (ctxWork + ctxExtra.length * 4 + (ctxExtra.length > 1 ? ctxExtra[1] : index & 3)) | 0;
    return ${target}();
  }`,
				)
				.join("\n  "),
		call: (_, part) =>
			`(i & 1 ? ctxGathered${part}(i, 1, i & 7) : ctxGathered${part}(i))`,
	},
	{
		// The constructor body assigns the fields in order, so a read that throws leaves
		// `ctxWork` unchanged and the half-built instance unreachable.
		name: "constructor-fields",
		work: true,
		setup: (targets) =>
			targets
				.map(
					(target, i) => `class CtxTask${i} {
    constructor(index) {
      this.index = index;
      this.value = ${target}();
      this.weight = (index & 3) + 1;
      ctxWork = (ctxWork + this.weight) | 0;
    }
  }`,
				)
				.join("\n  "),
		call: (_, part) => `new CtxTask${part}(i).value`,
	},
	{
		// Like the `block-function` context, the helper's block calls a function it declares
		// further down, through a binding each call creates anew.
		name: "block-function-helper",
		work: true,
		setup: (targets) =>
			targets
				.map(
					(target, i) => `function ctxBlockRelay${i}(index) {
    {
      return ctxRelay(index & 1);
      function ctxRelay(odd) {
        ctxWork = (ctxWork + odd * 2 + 1) | 0;
        return ${target}();
      }
    }
  }`,
				)
				.join("\n  "),
		call: (_, part) => `ctxBlockRelay${part}(i)`,
	},
	{
		// Every part's expression binds the same inner name, which only its own body sees.
		name: "named-expression-helper",
		work: true,
		setup: (targets) =>
			targets
				.map(
					(target, i) => `const ctxNamedRelay${i} = function ctxHop(depth) {
    if (depth === 0) return ${target}();
    ctxWork = (ctxWork + depth) | 0;
    return ctxHop(depth - 1);
  };`,
				)
				.join("\n  "),
		call: (_, part) => `ctxNamedRelay${part}(1 + (i & 1))`,
	},
	{
		// The prototype method reads back the fields the constructor assigned, so a read
		// that throws never reaches it and leaves `ctxWork` unchanged.
		name: "constructor-method",
		work: true,
		setup: (targets) =>
			targets
				.map(
					(target, i) => `class CtxJob${i} {
    constructor(index) {
      this.index = index;
      this.value = ${target}();
    }
    settle() {
      ctxWork = (ctxWork + (this.index & 7)) | 0;
      return this.value;
    }
  }`,
				)
				.join("\n  "),
		call: (_, part) => `new CtxJob${part}(i).settle()`,
	},
	{
		// Field initializers define every key with a default before the constructor body
		// assigns it, and the weight adds to its default, so a read that throws leaves
		// `ctxWork` unchanged.
		name: "initialized-fields",
		work: true,
		setup: (targets) =>
			targets
				.map(
					(target, i) => `class CtxEntry${i} {
    index = 0;
    value = null;
    weight = 1;
    constructor(index) {
      this.index = index;
      this.value = ${target}();
      this.weight += index & 3;
      ctxWork = (ctxWork + this.weight) | 0;
    }
  }`,
				)
				.join("\n  "),
		call: (_, part) => `new CtxEntry${part}(i).value`,
	},
	{
		// The helper reads a field of the instance it keeps in a local before calling its
		// prototype method, so a read that throws reaches neither and leaves `ctxWork`
		// unchanged.
		name: "held-local",
		work: true,
		setup: (targets) =>
			targets
				.map(
					(target, i) => `class CtxHeld${i} {
    constructor(index) {
      this.index = index;
      this.value = ${target}();
    }
    settle() {
      ctxWork = (ctxWork + (this.index & 7)) | 0;
      return this.value;
    }
  }
  function ctxHold${i}(index) {
    const ctxJob = new CtxHeld${i}(index);
    ctxWork = (ctxWork + (ctxJob.index & 1)) | 0;
    return ctxJob.settle();
  }`,
				)
				.join("\n  "),
		call: (_, part) => `ctxHold${part}(i)`,
	},
	{
		// The helper reads the static field through the class binding before the read, so
		// a read that throws still adds it.
		name: "static-field",
		work: true,
		setup: (targets) =>
			targets
				.map(
					(target, i) => `class CtxLimits${i} {
    static step = ${i + 2};
  }
  function ctxLimited${i}(index) {
    ctxWork = (ctxWork + CtxLimits${i}.step * (index & 7)) | 0;
    return ${target}();
  }`,
				)
				.join("\n  "),
		call: (_, part) => `ctxLimited${part}(i)`,
	},
	{
		// The gauge lives for the whole scenario, so its level carries over from one read
		// and phase to the next, and the method updates it before the read, so a read
		// that throws still moves it.
		name: "private-accessor",
		work: true,
		setup: (targets) =>
			targets
				.map(
					(target, i) => `class CtxGauge${i} {
    #level = 0;
    get #next() {
      return (this.#level + 1) & 15;
    }
    set #next(level) {
      this.#level = level;
    }
    run(index) {
      this.#next = this.#next + (index & 1);
      ctxWork = (ctxWork + this.#level) | 0;
      return ${target}();
    }
  }
  const ctxGauge${i} = new CtxGauge${i}();`,
				)
				.join("\n  "),
		call: (_, part) => `ctxGauge${part}.run(i)`,
	},
	{
		// The derived constructor reads only after `super` returns and adds the weight the
		// base constructor assigned after the read, so a read that throws leaves `ctxWork`
		// unchanged.
		name: "derived-constructor",
		work: true,
		setup: (targets) =>
			targets
				.map(
					(target, i) => `class CtxBaseOrder${i} {
    constructor(index) {
      this.weight = (index & 3) + 1;
    }
  }
  class CtxOrder${i} extends CtxBaseOrder${i} {
    constructor(index) {
      super(index);
      this.value = ${target}();
      ctxWork = (ctxWork + this.weight) | 0;
    }
  }`,
				)
				.join("\n  "),
		call: (_, part) => `new CtxOrder${part}(i).value`,
	},
	{
		// The derived constructor counts odd indices before `super` and reads only after it
		// returns, so a read that throws still adds the count but not the weight.
		name: "derived-prefix",
		work: true,
		setup: (targets) =>
			targets
				.map(
					(target, i) => `class CtxBaseStep${i} {
    constructor(weight) {
      this.weight = weight;
    }
  }
  class CtxStep${i} extends CtxBaseStep${i} {
    constructor(index) {
      ctxWork = (ctxWork + (index & 1)) | 0;
      super((index & 3) + 1);
      this.value = ${target}();
      ctxWork = (ctxWork + this.weight) | 0;
    }
  }`,
				)
				.join("\n  "),
		call: (_, part) => `new CtxStep${part}(i).value`,
	},
	{
		// The derived class inherits the method from its base, which reads back the field
		// the derived constructor assigned, so a read that throws never reaches it and
		// leaves `ctxWork` unchanged.
		name: "derived-method",
		work: true,
		setup: (targets) =>
			targets
				.map(
					(target, i) => `class CtxBaseItem${i} {
    constructor(index) {
      this.weight = (index & 3) + 1;
    }
    total() {
      ctxWork = (ctxWork + this.weight) | 0;
      return this.value;
    }
  }
  class CtxItem${i} extends CtxBaseItem${i} {
    constructor(index) {
      super(index);
      this.value = ${target}();
    }
  }`,
				)
				.join("\n  "),
		call: (_, part) => `new CtxItem${part}(i).total()`,
	},
];

interface AsyncCallPath {
	name: string;
	render?: (name: string, call: string) => string;
}

export const asyncCallPaths: ReadonlyArray<AsyncCallPath> = [
	{ name: "direct" },
	{
		name: "await loop",
		render: (name, call) => `async function ${name}(i) {
    let value;
    for (let turn = 0; turn < 2; turn++) {
      if (turn === 0) value = await ${call};
      else ctxResumes += await turn;
    }
    return value;
  }`,
	},
	{
		name: "await in finally",
		render: (name, call) => `async function ${name}(i) {
    try { return await ${call}; }
    finally { ctxResumes += await 1; }
  }`,
	},
	{
		name: "two async frames",
		render: (name, call) => `async function ${name}Inner(i) {
    const value = await ${call};
    ctxResumes++;
    return value;
  }
  async function ${name}(i) {
    const value = await ${name}Inner(i);
    ctxResumes++;
    return value;
  }`,
	},
	{
		name: "promise chain",
		render: (name, call) => `function ${name}(i) {
    return Promise.resolve(i).then(turn => { ctxResumes++; return turn; }).then(i => ${call});
  }`,
	},
];

interface InterleavedWork {
	name: string;
	setup?: string;
	step: string;
}

// Cheap, deterministic work between reads. It feeds `ctxWork`, which the program
// observes, so it stays live, and never reads the operation's values, so the checksum
// depends only on the iteration counts. Work above the slowdown bars on its own would
// produce findings for every cheap operation it accompanies.
export const interleavedWork: ReadonlyArray<InterleavedWork> = [
	{ name: "none", step: "" },
	{
		name: "object-literal",
		step: "const ctxEntry = { index: i, previous: ctxWork & 7 }; ctxWork = (ctxWork + ctxEntry.index + ctxEntry.previous) | 0;",
	},
	{
		name: "array-literal",
		step: "const ctxPair = [i, ctxWork & 3]; ctxWork = (ctxWork * 3 + ctxPair[0] + ctxPair[1]) | 0;",
	},
	{
		name: "string-concat",
		step: 'const ctxText = "w" + (i & 7) + ":" + ctxWork; ctxWork = (ctxWork + ctxText.length) | 0;',
	},
	{
		name: "push-pop",
		setup: "const ctxStack = [];",
		step: "ctxStack.push(i & 15); ctxWork = (ctxWork + ctxStack.pop()) | 0;",
	},
	{
		// Allocates a small object on every read and stores it into long-lived holders
		// through a field and an element, so both collectors run during the phase and
		// each store crosses the generational write barrier. The objects escape into
		// scenario state, so neither engine can scalar-replace them, and the checksum
		// reads objects stored up to 16 reads earlier, which may have crossed a
		// collection since.
		name: "young-into-old",
		setup:
			"const ctxLongLived = { latest: { value: 0 }, slots: [] }; for (let s = 0; s < 32; s++) ctxLongLived.slots[s] = { value: s & 7 };",
		step: "const ctxYoung = { value: (i + ctxWork) & 7 }; ctxLongLived.slots[i & 31] = ctxYoung; ctxWork = (ctxWork + ctxLongLived.slots[(i + 16) & 31].value + ctxLongLived.latest.value) | 0; ctxLongLived.latest = ctxYoung;",
	},
];

interface ResultConsumer {
	name: string;
	// Folds a successful read's `value` into `ctxSum`. `previous` names a sample-local
	// variable the fold may keep the last value in.
	fold: (value: string, previous: string) => string;
	previous?: true;
	// Declares sample-local state the folds share.
	locals?: string;
}

// How the measured loop uses each read's result, beyond keeping the last one for the
// observations. A fold only inspects the value with `typeof`, strict or null equality,
// ToBoolean and a primitive string's length, which never run user code, so a proxy or
// an object with getters or conversion methods sees the same operations as in the plain
// shape. Object key counts are left out: listing keys runs proxy traps and spreading runs
// getters. Index 0 keeps only the last result.
export const resultConsumers: ReadonlyArray<ResultConsumer> = [
	{ name: "last", fold: () => "" },
	{
		name: "typeof-dispatch",
		fold: (value) => `switch (typeof ${value}) {
          case "number": ctxSum = (ctxSum + ${value}) | 0; break;
          case "string": ctxSum = (ctxSum + ${value}.length) | 0; break;
          case "boolean": ctxSum = (ctxSum + (${value} ? 2 : 1)) | 0; break;
          default: ctxSum = (ctxSum + 3) | 0;
        }`,
	},
	{
		name: "compare-previous",
		previous: true,
		fold: (value, previous) =>
			`if (${value} !== ${previous}) ctxSum = (ctxSum + 1) | 0; ${previous} = ${value};`,
	},
	{
		name: "truthiness",
		fold: (value) =>
			`if (${value}) ctxSum = (ctxSum + 1) | 0; else ctxSum = (ctxSum * 3 + 1) | 0;`,
	},
	{
		name: "nullish-check",
		fold: (value) => `ctxSum = (ctxSum + (${value} == null ? 5 : 1)) | 0;`,
	},
];

// Consumers a choice drawn after all others puts in place of a non-plain consumer, like
// `laterReadContexts`. Index 0 keeps the earlier consumer. A running total per result
// type, which `ctxTotals[typeof value] += n` updates in a record the sample declares with
// every type's key, stays out: it passed both slowdown bars on its own on array
// operations, at 2.8 to 4.7 times Node. Maligator folds `typeof` and updates the record
// faster than Node only when it proves the result's type; for a number it can't prove,
// such as an array's `length`, the computed key costs it 9 to 10 ns against 3 for Node.
export const laterConsumers: ReadonlyArray<ResultConsumer> = [
	resultConsumers[0]!,
	{
		// Each result's type gains a key the first time it appears and loses it once its
		// count grows large, so the tally's keys keep the order they were last added in,
		// which `for`-`in` follows in every engine. The record has no prototype, so neither
		// `in` nor `for`-`in` sees keys a scenario adds to `Object.prototype`.
		name: "keyed-tally",
		locals: "const ctxTally = { __proto__: null };",
		fold: (value) => `const ctxKind = typeof ${value};
        if (ctxKind in ctxTally) ctxTally[ctxKind]++;
        else ctxTally[ctxKind] = 1;
        if ((ctxTally[ctxKind] & 7) === 0) {
          for (const ctxSeen in ctxTally) ctxSum = (ctxSum * 3 + ctxTally[ctxSeen]) | 0;
          if (ctxTally[ctxKind] > 31) delete ctxTally[ctxKind];
        }`,
	},
];

interface LoopShape {
	name: string;
	// Runs `body` once for each index from 0 below `iterations`, in order, with the index
	// bound to a fresh `i` in every step, including for zero and odd counts.
	render: (body: string) => string;
	// Declares the loop's bookkeeping once per scenario, so both phases continue it.
	setup?: string;
	// The bookkeeping observed after each phase.
	observe?: string;
}

export const loopShapes: ReadonlyArray<LoopShape> = [
	{
		name: "for",
		render: (body) => `for (let i = 0; i < iterations; i++) {
        ${body}
      }`,
	},
	{
		name: "while",
		render: (body) => `let ctxNext = 0;
      while (ctxNext < iterations) {
        const i = ctxNext++;
        ${body}
      }`,
	},
	{
		name: "do-while",
		render: (body) => `if (iterations > 0) {
        let ctxNext = 0;
        do {
          const i = ctxNext++;
          ${body}
        } while (ctxNext < iterations);
      }`,
	},
	{
		name: "countdown",
		render: (body) => `for (let ctxLeft = iterations; ctxLeft > 0; ctxLeft--) {
        const i = iterations - ctxLeft;
        ${body}
      }`,
	},
	{
		name: "unrolled",
		render: (body) => `let ctxNext = 0;
      for (; ctxNext + 1 < iterations; ctxNext += 2) {
        { const i = ctxNext; ${body} }
        { const i = ctxNext + 1; ${body} }
      }
      if (ctxNext < iterations) { const i = ctxNext; ${body} }`,
	},
	{
		name: "paired-do-while",
		render: (body) => `if (iterations > 0) {
        let ctxNext = 0;
        do {
          { const i = ctxNext++; ${body} }
          if ((ctxNext & 3) < 2 || ctxNext === iterations) continue;
          { const i = ctxNext++; ${body} }
        } while (ctxNext < iterations);
      }`,
	},
	{
		name: "labeled-rows",
		render: (body) => `let ctxNext = 0;
      ctxRows: for (;;) {
        for (let ctxColumn = 0; ; ctxColumn++) {
          if (ctxNext >= iterations) break ctxRows;
          if (ctxColumn === 3) continue ctxRows;
          const i = ctxNext++;
          ${body}
        }
      }`,
	},
	{
		// Two or more remaining reads enter at the default clause and fall through into the
		// second site; the last odd read enters at the second site directly.
		name: "switch-fallthrough",
		render: (body) => `let ctxNext = 0;
      while (ctxNext < iterations) {
        switch (iterations - ctxNext) {
          default: { const i = ctxNext++; ${body} }
          case 1: { const i = ctxNext++; ${body} }
        }
      }`,
	},
	{
		name: "generator-driven",
		render: (body) => `function* ctxIndices(count) {
        for (let k = 0; k < count; k++) yield k;
      }
      for (const i of ctxIndices(iterations)) {
        ${body}
      }`,
	},
	{
		name: "comma-update",
		render: (
			body,
		) => `for (let i = 0, ctxLeft = iterations; ctxLeft > 0; i++, ctxLeft--) {
        ${body}
      }`,
	},
	{
		// Each pass reads at a plain site and then inside a `try` whose `finally` advances
		// the index.
		name: "try-paired",
		render: (body) => `let ctxNext = 0;
      while (ctxNext < iterations) {
        { const i = ctxNext++; ${body} }
        if (ctxNext === iterations) break;
        try { const i = ctxNext; ${body} } finally { ctxNext++; }
      }`,
	},
	{
		// The site that runs next depends on the site that ran last, not only on the index.
		name: "state-machine",
		render: (body) => `let ctxNext = 0, ctxSite = 0;
      while (ctxNext < iterations) {
        const i = ctxNext++;
        if (ctxSite === 0) {
          ${body}
          ctxSite = i % 3 === 2 ? 1 : 0;
        } else {
          ${body}
          ctxSite = (i & 3) === 3 ? 0 : 1;
        }
      }`,
	},
	{
		// The whole loop sits in the `try`, so its index and every value the reads keep
		// live stay reachable from the `finally` block.
		name: "try-wrapped",
		setup: "let ctxReached = 0;",
		render: (body) => `let ctxNext = 0;
      try {
        for (; ctxNext < iterations; ctxNext++) {
          const i = ctxNext;
          ${body}
        }
      } finally {
        ctxReached = (ctxReached * 7 + ctxNext) | 0;
      }`,
		observe: "ctxReached",
	},
	{
		// Each pass reads at a plain site and then at a site whose index is the parameter
		// of a `catch` clause, so the two reads of one pass bind their index differently.
		name: "catch-bound",
		render: (body) => `let ctxNext = 0;
      while (ctxNext < iterations) {
        { const i = ctxNext++; ${body} }
        if (ctxNext === iterations) break;
        try { throw ctxNext++; } catch (i) { ${body} }
      }`,
	},
	{
		// Interprets a fixed op list: ops 0 to 2 read at their own site, and op 3 jumps to
		// the address in the next slot without reading.
		name: "op-dispatch",
		render: (body) => `const ctxOps = [0, 1, 3, 4, 2, 1, 0, 3, 0];
      let ctxNext = 0, ctxPc = 0;
      while (ctxNext < iterations) {
        switch (ctxOps[ctxPc++]) {
          case 0: { const i = ctxNext++; ${body} break; }
          case 1: { const i = ctxNext++; ${body} break; }
          case 2: { const i = ctxNext++; ${body} break; }
          default: ctxPc = ctxOps[ctxPc];
        }
      }`,
	},
];

interface CarriedForm {
	name: string;
	// Declares the form's variables once per scenario, so both phases continue them.
	setup: string;
	// Runs after the iteration's reads. `results` names each part's latest result.
	step: (results: ReadonlyArray<string>) => string;
	// The value observed after each phase.
	observe: string;
}

// A primitive view of a read's latest result that never runs user code: results can be
// proxies or objects with getters and conversion methods.
function primitiveOf(result: string) {
	return `(typeof ${result} === "number" ? ${result} : typeof ${result} === "string" ? ${result}.length : typeof ${result} === "boolean" ? +${result} : -1)`;
}

// Expressions the measured loop evaluates after its reads, on their own variables and a
// primitive view of the results, which they never pass back to an operation. They call
// no built-in methods, which a scenario may replace, and integer powers and IEEE
// arithmetic keep both engines exact. Index 0 adds nothing.
export const expressionForms: ReadonlyArray<CarriedForm> = [
	{ name: "none", setup: "", step: () => "", observe: "" },
	{
		name: "compound-assignment",
		setup:
			"let ctxExpr = 0, ctxBits = -1, ctxPower = 1, ctxHalf = 0.5, ctxFlag = 0, ctxMaybe = null;",
		step: () => `ctxBits >>>= i & 3; ctxBits ^= i << 9; ctxBits &= 0xfffff;
        ctxPower = (i & 3) + 1; ctxPower **= (i & 1) + 1; ctxHalf *= 1.5; ctxHalf %= 7;
        ctxFlag &&= i % 3; ctxFlag ||= i & 6; ctxMaybe ??= i & 15; if ((i & 7) === 7) ctxMaybe = null;
        ctxExpr += ctxBits % 251 + ctxPower + ctxFlag + ctxMaybe + (ctxHalf * 4 | 0); ctxExpr |= 0;`,
		observe: "ctxExpr",
	},
	{
		name: "mixed-chain",
		setup: "let ctxExpr = 0;",
		step: () => `const ctxDouble = i / 4 + 0.125, ctxDigits = "" + (i % 10) + ctxDouble;
        ctxExpr = (((ctxExpr ^ i << 3) + (ctxDouble * 3 | 0) - ctxDigits.length * 2 + (+ctxDigits[0] >>> 0)
          + (~i & 0xff) % 7 + (ctxDigits > "5" ? ctxDigits.length : -ctxDouble * 2)
          + (ctxExpr + "|" + ctxDouble).length) | 0);`,
		observe: "ctxExpr",
	},
	{
		name: "ternary-logic",
		setup: "let ctxExpr = 0, ctxMaybe = null;",
		step: (results) => `ctxMaybe = i & 4 ? ${primitiveOf(results[0]!)} : null;
        ctxExpr = (i & 1 ? ctxExpr + 3 : i % 3 ? ctxExpr - 1 : ctxExpr ^ 0x55) | 0;
        ctxExpr = (ctxExpr > 0 && (i > 5 || !(ctxExpr & 2)) ? ctxExpr >> 1 : (ctxExpr || i) + (ctxMaybe ?? i & 3)) | 0;`,
		observe: "ctxExpr",
	},
	{
		name: "comma-sequence",
		setup: "let ctxExpr = 0, ctxTemp = 0;",
		step: () =>
			"ctxExpr = ((ctxTemp = i * 3 + 1, ctxTemp ^= ctxExpr, ctxTemp -= i >> 1, ctxTemp & 0xffff) + (ctxTemp++, i % 5)) | 0;",
		observe: "ctxExpr",
	},
	{
		name: "optional-template",
		setup:
			"let ctxExpr = 0; const ctxNodes = [null, { v: 1, next: null }, { v: 3, next: { v: 2, at: (n) => n + 1 } }];",
		step: (results) => `const ctxNode = ctxNodes[i % 3];
        ctxExpr = (ctxExpr + (ctxNode?.next?.v ?? -1) + (ctxNode?.next?.at?.(i) ?? 0)
          + \`\${i}:\${ctxNode?.next?.v}:\${typeof ${results[0]!}}\`.length) | 0;`,
		observe: "ctxExpr",
	},
	{
		name: "void-fallback",
		setup: "let ctxExpr = 0;",
		step: () => `let ctxOffset = i & 7;
        const ctxTerm = (i & 1 ? 0 : void (ctxOffset += 3)) ?? ctxOffset;
        ctxExpr = (ctxExpr + ctxTerm) | 0;`,
		observe: "ctxExpr",
	},
	{
		// The patterns destructure fresh literals holding the primitive view, never the
		// result, which could run getters or iterators. Like the destructuring and spread
		// contexts, the array pattern relies on the original array iterator. The object
		// literals have no prototype, so a missing key reaches its default without a
		// lookup that a scenario could intercept.
		name: "destructuring-defaults",
		setup: "let ctxExpr = 0, ctxHead = 0, ctxTail = 0, ctxLow = 0, ctxHigh = 0;",
		step: (results) => `const ctxView = ${primitiveOf(results[0]!)} | 0;
        [ctxHead = -1, ctxTail = ctxHead + 2] = i & 1 ? [ctxView] : [];
        ({ low: ctxLow = i & 7, high: ctxHigh = ctxLow * 2 } = i & 2 ? { __proto__: null, low: ctxView & 15 } : { __proto__: null });
        ctxExpr = (ctxExpr + ctxHead * 3 + ctxTail + ctxLow + ctxHigh) | 0;`,
		observe: "ctxExpr",
	},
	{
		// The line restarts once it grows past a few entries, so its length stays bounded.
		name: "template-fold",
		setup: 'let ctxExpr = 0, ctxLine = "";',
		step: (results) => `const ctxPiece = ${primitiveOf(results[0]!)} & 255;
        ctxLine = \`\${ctxLine.length > 24 ? "" : ctxLine}\${ctxPiece}:\${i & 3};\`;
        ctxExpr = (ctxExpr * 3 + ctxLine.length) | 0;`,
		observe: "ctxExpr",
	},
	{
		// `in` and `instanceof` only see the form's own records, never a result. `instanceof`
		// uses the non-writable `Function.prototype[Symbol.hasInstance]`, and the bare
		// records have no prototype.
		name: "membership-checks",
		setup: `let ctxExpr = 0;
  class CtxMark { constructor(tag) { if (tag & 1) this.tag = tag; } }
  const ctxBare = { __proto__: null, size: 1 }, ctxEmpty = { __proto__: null };
  let ctxHeld = ctxBare;`,
		step: (results) => `const ctxKind = (${primitiveOf(results[0]!)} + i) & 3;
        ctxHeld = ctxKind === 0 ? ctxBare : ctxKind === 1 ? new CtxMark(i & 7) : ctxKind === 2 ? ctxHeld : ctxEmpty;
        ctxExpr = (ctxExpr + (ctxHeld instanceof CtxMark ? "tag" in ctxHeld ? ctxHeld.tag + 2 : 1 : "size" in ctxHeld ? 4 : 3)) | 0;`,
		observe: "ctxExpr",
	},
	{
		// The logical assignments take both branches as the view and the index change. The
		// shifts stay within 16 bits and the powers within exact small integers.
		name: "view-assignment",
		setup: "let ctxExpr = 0, ctxHeld = null, ctxGate = 0, ctxMask = 1, ctxBase = 1;",
		step: (results) => `const ctxView = ${primitiveOf(results[0]!)} & 15;
        ctxHeld ??= ctxView; ctxGate ||= ctxView & 3; ctxGate &&= (ctxGate + i) & 3;
        ctxMask <<= ctxView & 3; ctxMask |= i & 1; ctxMask &= 0xffff; ctxMask >>>= i & 1;
        ctxBase = (ctxView & 3) + 1; ctxBase **= i & 3;
        ctxExpr = (ctxExpr * 3 + ctxHeld + ctxGate + ctxMask + ctxBase) | 0;
        if ((i & 7) === 7) ctxHeld = null;`,
		observe: "ctxExpr",
	},
	{
		// Spread and rest copy only the form's own plain records, whose data properties run
		// no user code. Both define properties on the copy, which skips any setter a
		// scenario adds to `Object.prototype`, and every key read is an own key.
		name: "record-spread",
		setup: `let ctxExpr = 0;
  const ctxDefaults = { __proto__: null, low: 1, high: 2, tag: 3 };
  const ctxMix = (ctxLeft, ctxRight) => (ctxLeft = ctxLeft * 3 + 1, ctxLeft ^ ctxRight);`,
		step: (results) => `const ctxView = ${primitiveOf(results[0]!)} & 255;
        const ctxMerged = { ...ctxDefaults, ...(i & 1 ? { low: ctxView } : null), high: i & 7 };
        const { low: ctxLow, ...ctxRest } = ctxMerged;
        ctxExpr = (ctxExpr + ctxMix(ctxLow, ctxRest.high) + ctxRest.tag) | 0;`,
		observe: "ctxExpr",
	},
	{
		// `switch (true)` takes the first case whose comparison of the view holds, and the
		// third case falls through into the default's nested conditionals.
		name: "switch-true",
		setup: "let ctxExpr = 0;",
		step: (results) => `const ctxView = ${primitiveOf(results[0]!)} & 31;
        switch (true) {
          case ctxView < 4: ctxExpr = (ctxExpr + 1) | 0; break;
          case (ctxView & 3) === (i & 3): ctxExpr = (ctxExpr * 3 + 2) | 0; break;
          case ctxView > i % 29: ctxExpr ^= ctxView;
          default:
            ctxExpr = (ctxExpr + (i & 1 ? ctxView > 16 ? 5 : ctxView > 8 ? 6 : 7 : i & 2 ? 8 : ctxView & 1 ? 9 : 10)) | 0;
        }`,
		observe: "ctxExpr",
	},
	{
		// Walks a chain of the form's own records, whose links go missing at different
		// depths, through optional member, element and call steps. The records have no
		// prototype, so a missing key never reaches an accessor a scenario adds.
		name: "optional-links",
		setup: `let ctxExpr = 0;
  const ctxLast = { __proto__: null, depth: 3, weigh: (n) => n * 2 };
  const ctxLinked = { __proto__: null, depth: 2, next: ctxLast, kids: [ctxLast, null] };
  const ctxHeads = [
    { __proto__: null, depth: 1, next: ctxLinked },
    { __proto__: null, depth: 1, next: null },
    { __proto__: null, depth: 1, next: { __proto__: null, depth: 2 } },
    null
  ];`,
		step: (results) => `const ctxHead = ctxHeads[(${primitiveOf(results[0]!)} + i) & 3];
        ctxExpr = (ctxExpr + (ctxHead?.next?.next?.depth ?? 0) + (ctxHead?.next?.kids?.[i & 1]?.weigh?.(i & 7) ?? -1)
          + (ctxHead?.depth ?? 4)) | 0;`,
		observe: "ctxExpr",
	},
];

// State the measured loop carries from one iteration to later ones. Index 0 carries none.
export const stateForms: ReadonlyArray<CarriedForm> = [
	{ name: "none", setup: "", step: () => "", observe: "" },
	{
		name: "accumulator",
		setup: "let ctxState = 0, ctxCarry = 1;",
		step: () =>
			"ctxState = (ctxState * 31 + ctxCarry) | 0; ctxCarry = (ctxState >>> 27) + (i & 3);",
		observe: "ctxState",
	},
	{
		// Mixes small integers and strings in one array that reads two iterations back.
		name: "ring-buffer",
		setup: "let ctxState = 0; const ctxRing = [0, 1, 2, 3];",
		step: () => `const ctxOld = ctxRing[(i + 2) & 3];
        ctxState = (ctxState + (typeof ctxOld === "string" ? ctxOld.length * 5 : ctxOld)) | 0;
        ctxRing[i & 3] = i & 1 ? ctxState & 255 : "r" + (i & 7);`,
		observe: "ctxState",
	},
	{
		// Each read's primitive view reaches the fold after the next read.
		name: "threaded-result",
		setup: "let ctxState = 0, ctxThread = 0;",
		step: (results) =>
			results
				.map(
					(result) =>
						`ctxState = (ctxState * 3 + ctxThread) | 0; ctxThread = ${primitiveOf(result)} | 0;`,
				)
				.join("\n        "),
		observe: "ctxState",
	},
	{
		// Switches the state's representation at the middle of every phase.
		name: "mode-switch",
		setup: "let ctxState = 0, ctxMode = 0;",
		step: () => `if (i === iterations >> 1) ctxMode++;
        if (ctxMode === 0) ctxState = (ctxState + i) | 0;
        else if (ctxMode === 1) ctxState = ctxState / 2 + 0.25;
        else ctxState = \`\${ctxState}\`.length + i;`,
		observe: "ctxState",
	},
	{
		name: "changing-record",
		setup: "let ctxState = 0; const ctxRecord = { __proto__: null, value: 0 };",
		step: () => `if (i === (iterations >> 1)) {
          if ("offset" in ctxRecord) delete ctxRecord.offset;
          else ctxRecord.offset = 1 + (ctxRecord.value & 7);
        }
        ctxState = (ctxState + ctxRecord.value + (ctxRecord.offset ?? 0)) | 0;
        ctxRecord.value = i & 15;`,
		observe: "ctxState",
	},
	{
		// `&&=` and `||=` take both branches as the mask cycles through zero.
		name: "logical-record",
		setup:
			"let ctxState = 0; const ctxSlots = { __proto__: null, first: null, flag: 0, mask: 1 };",
		step: (results) => `ctxSlots.first ??= ${primitiveOf(results[0]!)} | 0;
        ctxSlots.flag ||= i & 3;
        ctxSlots.mask &&= (ctxSlots.mask + i) & 7;
        ctxSlots.mask ||= 1 + (i & 1);
        ctxState = (ctxState * 5 + ctxSlots.first + ctxSlots.flag + ctxSlots.mask) | 0;
        if ((i & 7) === 7) { ctxSlots.first = null; ctxSlots.flag = 0; }`,
		observe: "ctxState",
	},
	{
		// Reads the record the previous iteration left, which is `undefined` on every
		// third iteration and before the first.
		name: "optional-record",
		setup: "let ctxState = 0, ctxLatest;",
		step: (
			results,
		) => `ctxState = (ctxState + (ctxLatest?.view ?? 3) + (ctxLatest?.inner?.depth ?? -1)) | 0;
        ctxLatest = i % 3 === 2 ? undefined : { view: ${primitiveOf(results[0]!)} | 0, inner: i & 1 ? { depth: i & 7 } : undefined };`,
		observe: "ctxState",
	},
];

// Text that reads differently when the operation moves to another function or `read`
// is called with another receiver.
const receiverSensitive = /\b(?:this|arguments|eval)\b|\bnew\.target\b/;

// The local bindings an import statement declares.
function importedNames(statement: string) {
	const clause = /^import\s+(.*?)\s+from\s/.exec(statement)?.[1] ?? "";
	return clause
		.replace(/[{}]/g, ",")
		.split(",")
		.map((specifier) =>
			specifier
				.trim()
				.split(/\s+as\s+/)
				.at(-1)!,
		)
		.filter(Boolean);
}

export interface Program {
	source: string;
	files?: Record<string, string>;
	caseParts?: Array<{ family: string; setup: string; operation: string }>;
	fixedChoices?: number;
	family: string;
	engine?: {
		primordials: "locked" | "mutable";
		eval: boolean;
		realms?: boolean;
		intl: boolean;
		temporal?: boolean;
	};
	// Historical generators recorded only this override.
	primordials?: "mutable";
	operation: string;
	// Older standalone generators return only the correctness workload.
	transitionKind?: string;
	transition?: string;
	// A readable label of the language code around the operation: read contexts, call
	// path, interleaved work, result consumer and loop form. Historical generators
	// recorded none and always used the plain shape.
	shape?: string;
	// Recipe positions of the shape choices; zeroing all of them yields the plain shape.
	shapeChoices?: Array<number>;
	// Recipe positions of the operations drawn after `fixedChoices`. Like the fixed
	// choices, reductions keep them, because they decide the length of the recipe.
	operationChoices?: Array<number>;
	// Recipe positions whose zero drops one operation of a multi-operation case. The first
	// operation stays when all of them are zero.
	dropChoices?: Array<number>;
	// Shape choices whose lower values draw smaller scaffolding and receiver sites, so a
	// reduction can step them down rather than only to their smallest.
	sizeChoices?: Array<number>;
	choices: Array<number>;
	labels: Array<string>;
}

// Each block owns its read function and counters for the lifetime of the scenario.
// Outer readers call the inner function directly, even when two layers use the same names.
function renderRead(
	contexts: ReadonlyArray<ReadContext>,
	before: string,
	operation: string,
	size: ScaffoldSize,
) {
	const code: Array<string> = [];
	const observations: Array<Observation> = [];
	for (const [i, context] of contexts.entries()) {
		const last = i === contexts.length - 1;
		const layer = `ctxLayer${i + 1}`;
		const observed = `${layer}Observed`;
		const body = context.render(before, operation, size);
		if (last) code.push(body);
		else {
			const capture = context.observe
				? `\n    ${observed} = () => ${context.observe};`
				: "";
			code.push(`let ${layer}${context.observe ? `, ${observed}` : ""};
  {
    ${body}
    ${layer} = read;${capture}
  }`);
		}
		if (context.observe) {
			observations.push([
				i ? `context${i + 1}` : "context",
				last ? context.observe : `${observed}()`,
			]);
		}
		before = "";
		operation = `${layer}()`;
	}
	return { code: code.join("\n  "), observations };
}

// Names each part of a multi-operation case in its labels; only the first part changes.
export const sides = ["left", "right", "third", "fourth"] as const;
type Side = (typeof sides)[number];

function component(
	scenario: Scenario,
	operation: string,
	contexts: ReadonlyArray<ReadContext>,
	size: ScaffoldSize,
	side?: Side,
) {
	const read = renderRead(
		contexts,
		scenario.beforeRead ? `${scenario.beforeRead} ` : "",
		operation,
		size,
	);
	const fields: Array<Observation> = [
		["result", scenario.result ?? "result"],
		["error", "error"],
		...scenario.observations,
		...read.observations,
	];
	const labels = fields.map(([field]) => (side ? `${side}.${field}` : field));
	const observe = fields
		.map(([, expr], i) => `observe(phase + ".${labels[i]}", ${expr}, timed);`)
		.join("\n      ");
	const setup = `let calls = 0;
  ${scenario.setup}
  ${read.code}`;
	const change = side === "left" ? `change() { ${scenario.transition} },` : "";
	const cleanup =
		side === "left" && scenario.cleanup ? `cleanup() { ${scenario.cleanup} },` : "";
	const result = side ? `${side}Result` : "result";
	const error = side ? `${side}Error` : "error";
	return {
		labels,
		target: side ? `${side}.read` : "read",
		result,
		error,
		setup: side
			? `const ${side} = (() => {
    ${setup}
    return { read, ${change} ${cleanup} observe(phase, timed, result, error) { ${observe} } };
  })();`
			: setup,
		locals: `let ${result}, ${error};`,
		emit: side ? `${side}.observe(phase, timed, ${result}, ${error});` : observe,
	};
}

export function generate(seed: number, recipe?: ReadonlyArray<number>): Program {
	if (!Number.isInteger(seed) || seed < 0 || seed > 0xffffffff)
		throw new Error("Invalid uint32 seed");
	let state = seed || 0x9e3779b9;
	const choices: Array<number> = [];
	const originalChoices: Array<number> = [];
	const draw = <T>(options: ReadonlyArray<T>, index: (unit: number) => number) => {
		state ^= state << 13;
		state ^= state >>> 17;
		state ^= state << 5;
		const original = index((state >>> 0) / 4294967296);
		originalChoices.push(original);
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
	const choose: Choose = (options) =>
		draw(options, (unit) => Math.floor(unit * options.length));
	// Each shape choice keeps its plain option with probability `plain` and spreads the
	// rest evenly. A case then wraps its operation in a few kinds of language code rather
	// than all of them, and plain or near-plain cases keep a share: shapes add the same
	// work to both engines, which dilutes the ratio of a slow operation they surround.
	const chooseShape = <T>(options: ReadonlyArray<T>, plain = 0.5) =>
		draw(options, (unit) =>
			unit < plain
				? 0
				: 1 + Math.floor(((unit - plain) / (1 - plain)) * (options.length - 1)),
		);
	const selection = choose([...families, "combined"] as const);
	const paired = selection === "combined";
	const first = paired ? choose(families) : selection;
	const participants = paired
		? [first, choose(families.filter((f) => f !== first))]
		: [first];
	const operations = participants.map((f) => choose(f.operations));
	const primary = participants.length;
	// Changing a participant or its operation can change the length and bounds of the
	// remaining recipe.
	const fixedChoices = choices.length;
	const scenarios = participants.map((f, i) => f.scenario(choose, operations[i]!));
	const measured = scenarios.map((s, i) => s.operation ?? operations[i]!);
	// The shape options may depend only on what the fixed choices decide, such as the code
	// `read()` evaluates. Reducing a scenario choice then keeps every shape choice within
	// its bounds.
	const shapeStart = choices.length;
	const isSensitive = (scenario: Scenario, operation: string) =>
		receiverSensitive.test(`${scenario.beforeRead ?? ""} ${operation}`);
	const sensitive = scenarios.map((scenario, i) => isSensitive(scenario, measured[i]!));
	const chooseInner = (sensitiveRead: boolean) =>
		chooseShape(
			sensitiveRead ? readContexts.filter((context) => !context.moves) : readContexts,
		);
	const innerContexts = sensitive.map(chooseInner);
	const keepsReceiver = sensitive.some(Boolean);
	const allowedPaths = (paths: ReadonlyArray<CallPath>) =>
		keepsReceiver ? paths.filter((path) => !path.detaches) : paths;
	let callPath = chooseShape(allowedPaths(callPaths));
	const work = chooseShape(interleavedWork);
	let consumer = chooseShape(resultConsumers);
	const loop = chooseShape(loopShapes);
	const shapeChoices = choices.slice(shapeStart).map((_, i) => shapeStart + i);
	const rounds = choose([4, 8, 16, 48]);
	const warmup = choose([0, 8, 16]);
	// Stored recipes end here if they predate nesting. Keeping the original draws in
	// place also gives each seed the same warmup and loop counts as before.
	const drawLayers = recipe?.length !== choices.length;
	// A seed that drew a plain read stays plain. Use its original draw so reducing the
	// innermost layer can still leave the outer ones in place. A sensitive read needs its
	// original receiver and frame.
	const nests = innerContexts.map(
		(_, i) => !sensitive[i] && originalChoices[shapeStart + i] !== 0,
	);
	const drawMiddleLayers = (layers: Array<ReadContext>) => {
		for (const plain of [0.75, 0.875]) {
			shapeChoices.push(choices.length);
			layers.push(chooseShape(readContexts, plain));
		}
	};
	const layerSets = innerContexts.map((inner, i) => {
		const layers = [inner];
		if (nests[i] && drawLayers) drawMiddleLayers(layers);
		return layers;
	});
	// Stored recipes from generators without expression and state forms end here.
	const drawForms = recipe?.length !== choices.length;
	const carried = [expressionForms, stateForms].map((forms) => {
		if (!drawForms) return forms[0]!;
		shapeChoices.push(choices.length);
		return chooseShape(forms, 0.75);
	});
	const [expressionForm, stateForm] = carried as [CarriedForm, CarriedForm];
	const tracked = [
		{ form: expressionForm, label: "expression" },
		{ form: stateForm, label: "state" },
	].filter(({ form }) => form.observe);
	// Historical recipes end after the carried forms. Async eligibility depends only on
	// the fixed operations, so reducing a scenario keeps this choice at the same slot.
	let asyncPath = asyncCallPaths[0]!;
	if (scenarios.some((s) => s.async) && recipe?.length !== choices.length) {
		shapeChoices.push(choices.length);
		asyncPath = chooseShape(asyncCallPaths, 0.75);
	}
	// Stored recipes from generators with at most two operations end here; the two size
	// choices open what follows. Everything below is drawn in a fixed order whose length
	// the fixed choices and the added operations decide, so dropping an operation or
	// reducing a scenario keeps every later choice at its slot.
	let size = smallestScaffold;
	const sizeChoices: Array<number> = [];
	const operationChoices: Array<number> = [];
	const dropChoices: Array<number> = [];
	const kept = participants.map(() => true);
	if (recipe?.length !== choices.length) {
		shapeChoices.push(choices.length, choices.length + 1);
		sizeChoices.push(choices.length, choices.length + 1);
		size = { statements: choose(scaffoldingSizes), receivers: choose(receiverCounts) };
		const drawn = participants.length;
		operationChoices.push(choices.length);
		const total = choose(operationCounts.filter((count) => count >= drawn));
		for (let k = drawn; k < total; k++) {
			operationChoices.push(choices.length, choices.length + 1);
			const family = choose(families.filter((f) => !participants.includes(f)));
			participants.push(family);
			operations.push(choose(family.operations));
		}
		for (const [i, layers] of layerSets.entries()) {
			if (!nests[i]) continue;
			shapeChoices.push(choices.length);
			layers.push(chooseShape(readContexts, outerLayerPlain));
		}
		for (let k = drawn; k < total; k++) {
			const scenario = participants[k]!.scenario(choose, operations[k]!);
			scenarios.push(scenario);
			measured.push(scenario.operation ?? operations[k]!);
			sensitive.push(isSensitive(scenario, measured[k]!));
			shapeChoices.push(choices.length);
			const layers = [chooseInner(sensitive[k]!)];
			nests.push(!sensitive[k] && originalChoices[choices.length - 1] !== 0);
			if (nests[k]) {
				drawMiddleLayers(layers);
				shapeChoices.push(choices.length);
				layers.push(chooseShape(readContexts, outerLayerPlain));
			}
			layerSets.push(layers);
			kept.push(true);
		}
		// Zeroing one of these drops its operation, so a reduction can keep only the
		// operations a finding needs.
		if (total > 1) {
			for (const i of kept.keys()) {
				dropChoices.push(choices.length);
				kept[i] = draw([false, true], () => 1);
			}
		}
	}
	// Stored recipes from generators without helper-calling scaffolding end here. The
	// choice is drawn for every case, so its slot doesn't depend on any shape choice.
	if (recipe?.length !== choices.length) {
		shapeChoices.push(choices.length);
		size = { ...size, calls: chooseShape([false, true]) };
	}
	// Stored recipes from generators without mixed-representation scaffolding end here.
	if (recipe?.length !== choices.length) {
		shapeChoices.push(choices.length);
		size = { ...size, mixed: chooseShape([false, true]) };
	}
	// Stored recipes from generators without the later forms end here. Each replaces only
	// an option that is already non-plain, so every plain share stays as it was, and
	// zeroing the choice restores the earlier option.
	let laterContext = laterReadContexts[0]!;
	if (recipe?.length !== choices.length) {
		shapeChoices.push(choices.length, choices.length + 1, choices.length + 2);
		laterContext = chooseShape(
			sensitive[0]
				? laterReadContexts.filter((context) => !context.moves)
				: laterReadContexts,
		);
		const laterPath = chooseShape(allowedPaths(laterCallPaths));
		if (callPath !== callPaths[0] && laterPath !== laterCallPaths[0])
			callPath = laterPath;
		const laterConsumer = chooseShape(laterConsumers);
		if (consumer !== resultConsumers[0] && laterConsumer !== laterConsumers[0])
			consumer = laterConsumer;
	}
	// Stored recipes from generators without later contexts around the other operations end
	// here. The choice is drawn for every case, so its slot doesn't depend on how many
	// operations follow the first, and it replaces the innermost non-plain context of each.
	let followingContext = laterReadContexts[0]!;
	if (recipe?.length !== choices.length) {
		shapeChoices.push(choices.length);
		followingContext = chooseShape(
			sensitive.slice(1).some(Boolean)
				? laterReadContexts.filter((context) => !context.moves)
				: laterReadContexts,
		);
	}
	// An added operation never brings dynamically compiled code, another realm, a
	// resource, modules or an import binding another operation declares differently:
	// they would turn off the case's timing or clash in its shared scope. Its draws still
	// happen, so the recipe keeps its length.
	const imported = new Set<string>();
	const importLines = new Set<string>();
	const available = scenarios.map((scenario, i) => {
		const lines = scenario.imports?.split("\n") ?? [];
		const added = lines.filter((line) => !importLines.has(line));
		const names = added.flatMap(importedNames);
		if (
			i >= primary &&
			(scenario.eval ||
				scenario.realms ||
				scenario.resource ||
				scenario.files ||
				names.some((name) => imported.has(name)))
		)
			return false;
		for (const line of added) importLines.add(line);
		for (const name of names) imported.add(name);
		return true;
	});
	const engaged = [...scenarios.keys()].filter((i) => available[i]);
	// Zeroing every drop choice, like zeroing every reducible choice, leaves the first
	// operation.
	const remaining = engaged.filter((i) => kept[i]);
	const active = remaining.length ? remaining : [0];
	const evalEnabled = engaged.some((i) => scenarios[i]!.eval);
	const intlEnabled = engaged.some((i) => scenarios[i]!.intl);
	// A reduction keeps its engine policy even when every scenario choice is zeroed or
	// operations are dropped.
	const mutable =
		engaged.some((i) => participants[i]!.primordials === "mutable") ||
		((evalEnabled || intlEnabled) && seed % 2 === 1);
	const combined = active.length > 1;
	const contexts = layerSets.map((layers) => {
		const nested = layers.filter((context) => context !== readContexts[0]);
		return nested.length ? nested : [readContexts[0]!];
	});
	for (const [p, layers] of contexts.entries()) {
		const later = p === 0 ? laterContext : followingContext;
		if (layers[0] !== readContexts[0] && later !== laterReadContexts[0])
			contexts[p] = [later, ...layers.slice(1)];
	}
	const parts = active.map((p, i) => {
		const scenario = scenarios[p]!;
		const part = component(
			scenario,
			measured[p]!,
			contexts[p]!,
			size,
			combined ? sides[i] : undefined,
		);
		// The call path was drawn before the added operations, so one that detaches
		// reaches an added receiver-sensitive read directly.
		const call =
			sensitive[p] && callPath.detaches
				? `${part.target}()`
				: callPath.call(part.target, i);
		const name = `ctxAsyncRead${i}`;
		const asyncSetup = scenario.async ? asyncPath.render?.(name, call) : undefined;
		const read = `${scenario.async ? "await " : ""}${asyncSetup ? `${name}(i)` : call}`;
		const view = (result: string) => (scenario.volatile ? `typeof ${result}` : result);
		const value = view(part.result);
		const fold = consumer.fold(value, `ctxPrevious${i}`);
		return {
			...part,
			value,
			view,
			asyncSetup,
			read,
			step: `try { ${part.result} = ${read}; ${fold ? `${fold} ` : ""}} catch (e) { ${part.error} = e.name; }`,
		};
	});
	const asynchronous = active.some((p) => scenarios[p]!.async);
	const usesAsyncPath = parts.some((p) => p.asyncSetup);
	const named = (entry: ReadContext | CallPath) => entry.label?.(size) ?? entry.name;
	const shape =
		[
			...active.flatMap((p, i) =>
				contexts[p]![0] === readContexts[0]
					? []
					: [
							`${combined ? `${sides[i]} ` : ""}read in ${contexts[p]!.map(named).join(" inside ")}`,
						],
			),
			...(callPath === callPaths[0] ? [] : [`called via ${named(callPath)}`]),
			...(work === interleavedWork[0] ? [] : [`with ${work.name} work`]),
			...(consumer === resultConsumers[0] ? [] : [`consumed by ${consumer.name}`]),
			...(loop === loopShapes[0]
				? []
				: [`in ${/^[aeiou]/.test(loop.name) ? "an" : "a"} ${loop.name} loop`]),
			...(expressionForm === expressionForms[0]
				? []
				: [`with ${expressionForm.name} expressions`]),
			...(stateForm === stateForms[0] ? [] : [`carrying ${stateForm.name} state`]),
			...(usesAsyncPath ? [`async read via ${asyncPath.name}`] : []),
		].join(", ") || "plain";
	const tracksWork =
		!!callPath.alternate || !!callPath.work || work !== interleavedWork[0];
	const consumes = consumer !== resultConsumers[0];
	const consumerLocals = consumes
		? [
				`let ctxSum = 0${consumer.previous ? parts.map((_, i) => `, ctxPrevious${i}`).join("") : ""};`,
				...(consumer.locals ? [consumer.locals] : []),
			]
		: [];
	const shapeSetup = [
		...(tracksWork ? ["let ctxWork = 0;"] : []),
		...(work.setup ? [work.setup] : []),
		...(callPath.setup
			? [
					callPath.setup(
						parts.map((p) => p.target),
						parts.map((p) => p.view),
						size,
					),
				]
			: []),
		...(usesAsyncPath ? ["let ctxResumes = 0;"] : []),
		...parts.flatMap((p) => (p.asyncSetup ? [p.asyncSetup] : [])),
		...tracked.map(({ form }) => form.setup),
		...(loop.setup ? [loop.setup] : []),
	];
	const carriedSteps = tracked.map(({ form }) => form.step(parts.map((p) => p.value)));
	const between = [callPath.alternate, work.step].filter(Boolean).join(" ");
	if (recipe && recipe.length !== choices.length)
		throw new Error("Invalid reduction recipe for seed");
	const labels = ["before", "after"].flatMap((phase) => [
		...parts.flatMap((part) => part.labels.map((field) => `${phase}.${field}`)),
		...(tracksWork ? [`${phase}.work`] : []),
		...(consumes ? [`${phase}.consumed`] : []),
		...tracked.map(({ label }) => `${phase}.${label}`),
		...(usesAsyncPath ? [`${phase}.resumes`] : []),
		...(loop.observe ? [`${phase}.loop`] : []),
	]);
	const asyncFn = asynchronous ? "async " : "";
	const wait = asynchronous ? "await " : "";
	const changing = scenarios[active[0]!]!;
	let afterPhase = `${combined ? "left.change();" : changing.transition}
const after = ${wait}sample("after", afterCount);
return [before, after];`;
	if (changing.cleanup)
		afterPhase = `try {\n  ${afterPhase.replaceAll("\n", "\n  ")}\n} finally { ${combined ? "left.cleanup();" : changing.cleanup} }`;
	const included = active.map((p) => scenarios[p]!);
	const modules = included.flatMap((s) => (s.files ? Object.entries(s.files) : []));
	const imports = [
		...new Set(included.flatMap((s) => (s.imports ? s.imports.split("\n") : []))),
	].join("\n");
	let invocation = `${wait}scenario(0, 0, false);
if (process.argv[2] === "calibrate") {
  const counts = ${wait}scenario(64, 64, true);
  ${wait}scenario(counts[0], counts[1], false);
} else if (process.argv[2] === "measure") {
  ${wait}scenario(Number(process.argv[3]), Number(process.argv[4]), false);
}`;
	for (const { resource } of included) {
		if (resource)
			invocation = `${resource.setup}\ntry {\n  ${invocation.replaceAll("\n", "\n  ")}\n} finally { ${resource.cleanup} }`;
	}
	const helpers = [...new Set(included.flatMap((s) => (s.harness ? [s.harness] : [])))];
	const warmReads = parts
		.map((p, i) =>
			included[i]!.operation ? `try { ${p.read}; } catch {}` : `${p.read};`,
		)
		.join(" ");
	const source = `"use strict";
${imports ? `${imports}\n` : ""}function observe(label, v, timed) {
  let text = typeof v + ":" + String(v);
  if (Object.is(v, -0)) text = "number:-0";
  if (typeof v === "string" && !label.endsWith(".error")) {
    text = "utf16:";
    for (let i = 0; i < v.length; i++) text += v.charCodeAt(i).toString(16).padStart(4, "0");
  }
  if (timed) console.error(label + "=" + text);
  else console.log(label + "=" + text);
}
${helpers.length ? `${helpers.join("\n")}\n` : ""}${asyncFn}function scenario(beforeCount, afterCount, calibrate) {
  ${[...parts.map((p) => p.setup), ...shapeSetup].join("\n  ")}
  ${asyncFn}function sample(phase, count) {
    const timed = count > 0;
    let iterations = count || ${rounds};
    ${[...parts.map((p) => p.locals), ...consumerLocals].join("\n    ")}
    let elapsed;
    while (true) {
      const start = timed ? performance.now() : 0;
      ${loop.render([...(between ? [between] : []), ...parts.map((p) => p.step), ...carriedSteps].join("\n        "))}
      elapsed = timed ? performance.now() - start : 0;
      if (!calibrate || elapsed >= 3 || iterations >= ${maxPhaseIterations}) break;
      iterations *= 4;
    }
    if (!calibrate) {
      ${[
				...parts.map((p) => p.emit),
				...(tracksWork ? ['observe(phase + ".work", ctxWork, timed);'] : []),
				...(consumes ? ['observe(phase + ".consumed", ctxSum, timed);'] : []),
				...tracked.map(
					({ form, label }) => `observe(phase + ".${label}", ${form.observe}, timed);`,
				),
				...(usesAsyncPath ? ['observe(phase + ".resumes", ctxResumes, timed);'] : []),
				...(loop.observe ? [`observe(phase + ".loop", ${loop.observe}, timed);`] : []),
			].join("\n      ")}
      if (timed) console.error("fuzz-time " + phase + " " + iterations + " " + elapsed);
    }
    return iterations;
  }
  ${warmup ? `for (let i = 0; i < ${warmup}; i++) { ${warmReads} }\n  ` : ""}const before = ${wait}sample("before", beforeCount);
  ${afterPhase.replaceAll("\n", "\n  ")}
}
${invocation}
`;
	return {
		source,
		files: modules.length ? Object.fromEntries(modules) : undefined,
		caseParts: active.map((p) => ({
			family: participants[p]!.name,
			setup: [scenarios[p]!.imports, scenarios[p]!.resource?.setup, scenarios[p]!.setup]
				.filter(Boolean)
				.join("\n"),
			operation: measured[p]!,
		})),
		family: combined ? "combined" : participants[active[0]!]!.name,
		engine: {
			primordials: mutable ? "mutable" : "locked",
			eval: evalEnabled,
			realms: engaged.some((i) => scenarios[i]!.realms),
			intl: intlEnabled,
			temporal: engaged.some((i) => scenarios[i]!.temporal),
		},
		operation: !combined
			? operations[active[0]!]!
			: active.map((p) => `${participants[p]!.name}: ${operations[p]}`).join(" + "),
		transitionKind: !combined
			? changing.transitionKind
			: `${participants[active[0]!]!.name}-${changing.transitionKind}`,
		transition: changing.transition,
		shape,
		shapeChoices,
		fixedChoices,
		operationChoices,
		sizeChoices,
		dropChoices: dropChoices.filter((_, i) => available[i]),
		choices,
		labels,
	};
}
