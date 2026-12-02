// Historical replay loads this file alone from the recorded revision.
const families = ["integer", "array", "shape"] as const;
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
const operations = [
	["value + 1", "value * -1", "value >>> 0", "value + value"],
	["value[slot]", "Object.hasOwn(value, slot)", "value.length", "value[slot] + 1"],
	["value.x", "Object.hasOwn(value, 'x')", "value.x + 1", "value.y"],
];

export interface Program {
	source: string;
	family: string;
	operation: string;
	choices: Array<number>;
	labels: Array<string>;
}

export function generate(seed: number, recipe?: ReadonlyArray<number>): Program {
	if (!Number.isInteger(seed) || seed < 0 || seed > 0xffffffff)
		throw new Error("Invalid uint32 seed");
	let state = seed || 0x9e3779b9;
	const draw = (limit: number) => {
		state ^= state << 13;
		state ^= state >>> 17;
		state ^= state << 5;
		return Math.floor(((state >>> 0) / 4294967296) * limit);
	};
	const original = [
		draw(families.length),
		draw(operations[0]!.length),
		draw(integers.length),
		draw(4),
		draw(4),
		draw(4),
		draw(3),
	];
	if (
		recipe &&
		(recipe.length !== original.length ||
			original.some((n, i) => {
				const choice = recipe[i]!;
				return !Number.isInteger(choice) || choice < 0 || choice > n;
			}))
	)
		throw new Error("Invalid reduction recipe for seed");
	const choices = recipe ? [...recipe] : original;
	const family = families[choices[0]!]!;
	const operation = operations[choices[0]!]![choices[1]!]!;
	const literal = integers[choices[2]!]!;
	const slot = choices[4]!;
	const rounds = [4, 8, 16, 48][choices[5]!]!;
	const statements: Array<string> = [];
	let observations: Array<[label: string, expression: string]>;
	let transition: string;
	if (family === "integer") {
		const initial = choices[3]! - 1;
		statements.push(
			`let value = ${String(initial) === literal ? initial + 1 : initial};`,
		);
		transition = `value = ${literal};`;
		observations = [["input", "value"]];
	} else if (family === "array") {
		statements.push(`const slot = ${slot};`, "const value = [1, 2, 3, 4];");
		transition = [
			"delete value[slot];",
			"value[slot] = undefined;",
			"value.length = slot;",
			`value.length = slot; value.length = slot + 1; value[slot] = ${literal};`,
		][choices[3]!]!;
		observations = [
			["length", "value.length"],
			["own", "Object.hasOwn(value, slot)"],
			["slot", "value[slot]"],
		];
	} else {
		statements.push("const value = { x: 1, y: 2 };");
		transition = [
			"delete value.x;",
			`delete value.x; value.x = ${literal};`,
			`Object.defineProperty(value, "x", { get() { calls++; return ${literal}; } });`,
			'Object.defineProperty(value, "x", { get() { calls++; throw new RangeError(); } });',
		][choices[3]!]!;
		observations = [
			["own", 'Object.hasOwn(value, "x")'],
			["calls", "calls"],
		];
	}
	const warmup =
		choices[6]! === 0 ? "" : `for (let i = 0; i < ${choices[6]! * 8}; i++) read();\n`;
	const fields: Array<[string, string]> = [
		["result", "result"],
		["error", "error"],
		...observations,
	];
	const labels = ["before", "after"].flatMap((phase) =>
		fields.map(([field]) => `${phase}.${field}`),
	);
	const emit = fields.map(
		([label, expression]) => `observe(phase + ".${label}", ${expression});`,
	);
	const source = `"use strict";
function observe(label, v) {
  let text = typeof v + ":" + String(v);
  if (Object.is(v, -0)) text = "number:-0";
  console.log(label + "=" + text);
}
let calls = 0;
${statements.join("\n")}
function read() { return ${operation}; }
function sample(phase) {
  let result;
  let error;
  for (let i = 0; i < ${rounds}; i++) {
    try { result = read(); } catch (e) { error = e.name; }
  }
  ${emit.join("\n  ")}
}
${warmup}sample("before");
${transition}
sample("after");
`;
	return { source, family, operation, choices, labels };
}
