import { afterAll, beforeAll, expect, test } from "vitest";
import {
	FamilyAnalysis,
	observeAnalyses,
	OptionalRevisits,
} from "../../src/compiler/analysis.ts";
import { analyzeModule } from "../../src/compiler/analyzed-module.ts";
import type { AnalyzeOptions } from "../../src/compiler/analyzed-module.ts";
import { describeCalls } from "../../src/compiler/calls.ts";
import {
	checkFamilyContract,
	deriveFamilyContract,
	observeContracts,
	publishContracts,
} from "../../src/compiler/contracts.ts";
import type { FamilyContract } from "../../src/compiler/contracts.ts";
import { Op } from "../../src/compiler/ir.ts";
import {
	ANY_OPERAND,
	Effect,
	Operand,
	UNKNOWN,
} from "../../src/compiler/runtime-operations.ts";
import { sha256 } from "./program.ts";

beforeAll(() => publishContracts(true));
afterAll(() => publishContracts(false));

function family(text: string, name = "f", options?: AnalyzeOptions) {
	const module = analyzeModule("main.js", "dependency", text, {
		digest: sha256,
		...options,
	});
	const ir = module.family(name);
	const summaries = module.outline.families;
	const published = summaries.find((summary) => summary.name === name)!;
	const { contractOrigins: resolve } = describeCalls(
		new Map(
			summaries
				.filter(
					({ declaration, entry }) =>
						declaration === published.declaration && entry === undefined,
				)
				.map(({ name, owner }) => [
					name,
					{ ir: module.family(name), owner, revisits: new OptionalRevisits(0) },
				]),
		),
	);
	const analysis = FamilyAnalysis.begin(ir, "calls");
	const contract = deriveFamilyContract(analysis, resolve);
	expect(published.contract).toEqual(contract);
	const check = (given: FamilyContract) => checkFamilyContract(analysis, given, resolve);
	expect(check(contract)).toEqual([]);
	return { contract, check, analysis };
}

function contract(text: string, name?: string, options?: AnalyzeOptions) {
	const { contract, analysis } = family(text, name, options);
	analysis.finish();
	return contract;
}

test("ordinary branches and returns do not publish their optimizer barrier as an effect", () => {
	const fact = contract("export const f = (a, b) => a ? 1 : b === 2;");
	expect(fact.effects).toBe(0);
	expect(fact.open).toBeUndefined();
	expect(fact.operands).toEqual([0, 0, 0]);
	expect(fact.returns).toBe(0);
});

test.each([
	["numeric conversions on known scalars", "export const f = a => (a === 0) - 1;", false],
	["a parameter conversion", "export const f = a => +a;", true],
])("%s distinguishes whether an operand can run code", (_name, text, open) => {
	expect(contract(text).open === true).toBe(open);
});

test("conversion of a parameter records a conversion use", () => {
	const fact = contract("export const f = p => +p;");
	expect(fact.operands[1]).toBe(Operand.converts);
});

test.each([
	["an accessor or a proxy", "export const f = a => a.foo;"],
	["an iterator", "export const f = a => [...a];"],
])("%s can run code outside the callee list", (_name, text) => {
	const fact = contract(text);
	expect(fact.open).toBe(true);
	expect(fact.callees).toEqual([]);
});

test("a computed property records the key conversion separately from the receiver read", () => {
	const fact = contract("export const f = (object, key) => object[key];");
	expect(fact.operands.slice(1)).toEqual([Operand.reads, Operand.converts]);
});

test("await can invoke code through its operand", () => {
	const fact = contract("export async function f(a) { return await a; }");
	expect(fact.operands[1]).toBe(ANY_OPERAND);
	expect(fact.open).toBe(true);
});

test("an eval site accounts for parameters it can reach without an SSA operand", () => {
	expect(
		contract("export const f = (p, code) => eval(code);", "f", { evalPolicy: true })
			.operands[1],
	).toBe(ANY_OPERAND);
});

test("direct eval can publish a local object before the return", () => {
	const fact = contract(
		`export const f = code => {
		const object = {};
		eval(code);
		return object;
	};`,
		"f",
		{ evalPolicy: true },
	);
	expect(fact.fresh).toBeUndefined();
	expect(fact.open).toBe(true);
});

test.each([
	["a direct property", "export function f(p) { p.x = 1; }", false],
	["a computed property", "export function f(p, key) { p[key] = 1; }", false],
	[
		"a property through an alias",
		"export function f(p, q, flag) { const alias = flag ? p : q; alias.x = 1; }",
		false,
	],
	["a property of a child", "export function f(p) { p.x.y = 1; }", true],
])(
	"a write to %s distinguishes a parameter mutation from a general write",
	(_label, text, writes) => {
		const fact = contract(text);
		expect((fact.effects & Effect.writes) !== 0).toBe(writes);
		expect(fact.open).toBe(true);
		if (!writes) expect(fact.operands[1]! & Operand.changes).toBe(Operand.changes);
	},
);

test("writing a private field changes its parameter without a general write", () => {
	const text = `export class Box {
		#value;
		setValue(target) { target.#value = 1; }
	}`;
	const module = analyzeModule("main.js", "dependency", text, { digest: sha256 });
	const body = module.outline.families.find(
		({ name }) => module.family(name).functionName === "setValue",
	)!;
	const fact = contract(text, body.name);
	expect(fact.operands[1]! & Operand.changes).toBe(Operand.changes);
	expect(fact.effects & Effect.writes).toBe(0);
	expect(fact.open).toBeUndefined();
});

test.each([
	["a module cell", "let slot; export function f(p) { slot = p; }"],
	["a global cell", "export function f(p) { globalThis.destination = p; }"],
])("a store to %s has a general write effect", (_which, text) => {
	expect(contract(text).effects & Effect.writes).toBe(Effect.writes);
});

test("a write to a captured binding has a general write effect", () => {
	const text = `export function f(p) {
		let slot = 0;
		return [() => slot, function setCaptured() { slot = p; }];
	}`;
	const module = analyzeModule("main.js", "dependency", text, { digest: sha256 });
	const body = module.outline.families.find(
		({ name }) => module.family(name).functionName === "setCaptured",
	)!;
	expect(contract(text, body.name).effects & Effect.writes).toBe(Effect.writes);
});

test("destructuring reads an incoming object and a default carries the incoming identity", () => {
	const fact = contract("export const f = ({x}, p = {}) => [x, p];");
	expect(fact.operands[1]! & Operand.reads).toBe(Operand.reads);
	expect(fact.operands[2]! & Operand.keeps).toBe(Operand.keeps);
	expect(fact.fresh).toBe(true);
	expect(fact.returns).toBe(0);
});

test("a phi can return either parameter without keeping the test value", () => {
	const fact = contract("export const f = (flag, a, b) => flag ? a : b;");
	expect(fact.returns).toBe((1 << 2) | (1 << 3));
	expect(fact.operands).toEqual([0, 0, Operand.returns, Operand.returns]);
	expect(fact.fresh).toBeUndefined();
});

test("a loop can carry either incoming value to its eventual return", () => {
	const fact = contract(`export const f = (a, b, condition, again) => {
		let result = a;
		while (again()) if (condition) result = b;
		return result;
	};`);
	expect(fact.returns).toBe((1 << 1) | (1 << 2));
	expect(fact.operands.slice(1, 3)).toEqual([Operand.returns, Operand.returns]);
});

test("a call result at a join leaves its alias unknown while preserving the other input", () => {
	const fact = contract("export const f = (flag, p, callback) => flag ? p : callback();");
	expect(fact.returns).toBe(1 << 2);
	expect(fact.returnsUnknown).toBe(true);
	expect(fact.fresh).toBeUndefined();
});

test("a returned holder retains the child's identity without returning it directly", () => {
	const fact = contract("export const f = p => ({ holder: [p] });");
	expect(fact.operands[1]).toBe(Operand.keeps);
	expect(fact.returns).toBe(0);
	expect(fact.fresh).toBe(true);
});

test("a returned object spread is fresh and its getters still run", () => {
	const fact = contract("export const f = p => ({ ...p });");
	expect(fact.fresh).toBe(true);
	expect(fact.open).toBe(true);
	expect(fact.effects & Effect.throws).toBe(Effect.throws);
});

test("a local write to an own data field stays inside the call", () => {
	const { contract: fact, analysis } = family(`export const f = (p, q, flag) => {
		const object = { value: 0 };
		if (flag) object.value = p;
		return object === q;
	}`);
	expect(analysis.ir.op.includes(Op.SetNamed)).toBe(true);
	expect(fact.effects & Effect.writes).toBe(0);
	expect(fact.open).toBeUndefined();
	analysis.finish();
});

test("handing a parameter and its captured alias to a callback is open", () => {
	const fact = contract(
		"export const f = (p, dispatch) => { dispatch(p, () => p.x = 2); return p.x; };",
	);
	expect(fact.operands[1]).toBe(ANY_OPERAND);
	expect(fact.open).toBe(true);
});

test("a published literal is not a fresh result", () => {
	const fact = contract(
		"let slot; export const f = () => { const object = {}; slot = [object]; return object; };",
	);
	expect(fact.fresh).toBeUndefined();
	expect(fact.effects & Effect.writes).toBe(Effect.writes);
});

test("a caught throw can expose an allocation through its exception value", () => {
	const fact = contract(`export const f = publish => {
		const object = {};
		try { throw object; } catch (error) { publish(error); }
		return object;
	};`);
	expect(fact.fresh).toBeUndefined();
	expect(fact.open).toBe(true);
});

test("using a closure as a value does not publish objects it captures", () => {
	const { contract: fact, analysis } = family(
		"export const f = p => { const callback = () => p; return callback === p; };",
	);
	expect(analysis.ir.op.includes(Op.CaptureStore)).toBe(true);
	expect(fact.operands[1]! & Operand.keeps).toBe(0);
	analysis.finish();
});

test("returning a closure publishes its captured values", () => {
	const fact = contract("export const f = p => () => p;");
	expect(fact.operands[1]! & Operand.keeps).toBe(Operand.keeps);
});

test("an unknown call records the callee use and all possible uses of its arguments", () => {
	const fact = contract("export const f = (fn, value) => fn(value);");
	expect(fact.open).toBe(true);
	expect(fact.operands).toEqual([0, Operand.calls, ANY_OPERAND]);
	expect(fact.returnsUnknown).toBe(true);
	expect(fact.returns).toBe(0);
	expect(fact.fresh).toBeUndefined();
});

test("a known call forwards values by position and leaves their effects to the solve", () => {
	const fact = contract(
		"import { run } from './job.js'; export const f = (a, b) => run(b, a);",
	);
	expect(fact.operands).toEqual([0, 0, 0]);
	expect(fact.callees).toEqual([
		{
			origins: ["irun\t./job.js"],
			outside: [],
			hands: [
				[1, 2],
				[2, 1],
			],
			resultUsed: true,
		},
	]);
	expect(fact.returnsUnknown).toBe(true);
});

test("a complete multi-target dispatch is distinct from a guarded guess", () => {
	const known = contract(`export function f(flag, value) {
		const call = flag ? () => 1 : () => 2;
		return call(value);
	}`);
	const partial = contract(`export function f(flag, value, external) {
		const call = flag ? () => 1 : external;
		return call(value);
	}`);
	expect(known.callees).toHaveLength(1);
	expect(known.callees[0]!.origins).toHaveLength(2);
	expect(known.callees[0]!.hands).toEqual([[2, 1]]);
	expect(partial.callees).toEqual([]);
	expect(partial.open).toBe(true);
	expect(partial.operands[2]).toBe(ANY_OPERAND);
});

test("a captured function groups multiple dispatches with the same declaration origin", () => {
	const text = `export function f() {
		const call = () => 1;
		return function invoke(a, b) { call(a); return call(b); };
	}`;
	const module = analyzeModule("main.js", "dependency", text, {
		digest: sha256,
		limits: "apart",
	});
	const body = module.outline.families.find(
		({ name }) => module.family(name).functionName === "invoke",
	)!;
	const fact = contract(text, body.name, { limits: "apart" });
	expect(fact.callees).toEqual([
		expect.objectContaining({
			hands: [
				[1, 1],
				[2, 1],
			],
			resultUsed: true,
		}),
	]);
	expect(fact.operands.slice(1)).toEqual([0, 0]);
});

test("more alternatives than the origin set can hold leave a dispatch open", () => {
	const fact = contract(`export const f = (index, input) => {
		const call = index === 0 ? () => 0 :
			index === 1 ? () => 1 :
			index === 2 ? () => 2 :
			index === 3 ? () => 3 : () => 4;
		return call(input);
	};`);
	expect(fact.open).toBe(true);
	expect(fact.callees).toEqual([]);
	expect(fact.operands[2]).toBe(ANY_OPERAND);
});

test("known construction has its own edge and passes no incoming receiver", () => {
	const fact = contract(
		"export function f(p) { function Box(arg) { this.x = arg; } return new Box(p); }",
	);
	expect(fact.callees).toEqual([
		expect.objectContaining({ constructs: true, hands: [[1, 1]] }),
	]);
	expect(fact.fresh).toBeUndefined();
});

test("a returned rest array owns its trailing arguments", () => {
	const fact = contract("export const f = (head, ...tail) => tail;");
	expect(fact.operands.slice(1)).toEqual([0, Operand.keeps]);
	expect(fact.extra).toBe(Operand.keeps);
	expect(fact.fresh).toBe(true);
});

test("a sloppy arguments read can expose any mapped formal and any extra argument", () => {
	const fact = contract("function f(a, b) { return arguments[0]; } f(1, 2);", "f", {
		script: "sloppy",
	});
	expect(fact.operands.slice(1)).toEqual([ANY_OPERAND, ANY_OPERAND]);
	expect(fact.extra).toBe(ANY_OPERAND);
	expect(fact.returnsUnknown).toBe(true);
});

test("a write to sloppy arguments stays visible to a closure over the parameter", () => {
	const fact = contract(
		"function f(a, b) { const read = () => a; arguments[0] = b; return read; } f(1, 2);",
		"f",
		{ script: "sloppy" },
	);
	expect(fact.effects & Effect.writes).toBe(Effect.writes);
});

test.each([
	"export async function f(p) { return p; }",
	"export function* f(p) { yield p; return p; }",
])("the wrapper result is independent of the body payload for %s", (text) => {
	const fact = contract(text);
	expect(fact.returns).toBe(0);
	expect(fact.returnsUnknown).toBeUndefined();
	expect(fact.operands[1]! & Operand.keeps).toBe(Operand.keeps);
	expect(fact.open).toBe(true);
});

test("construction substitutes its receiver for a primitive without dropping object results", () => {
	const fact = contract("export function f(p) { return p; }");
	expect(fact.returns).toBe(1 << 1);
	expect(fact.constructed?.returns).toBe((1 << 1) | 1);
	expect(fact.constructed?.fresh).toBeUndefined();
});

test("a base class constructor can return an argument object instead of its receiver", () => {
	const text = "export class f { constructor(p) { this.x = 1; return p; } }";
	const module = analyzeModule("main.js", "dependency", text, { digest: sha256 });
	const body = module.outline.families.find(
		({ name }) => module.family(name).classConstructor === "base",
	)!;
	const fact = contract(text, body.name);
	expect(fact.returns).toBe((1 << 1) | 1);
	expect(fact.operands[0]! & Operand.changes).toBe(Operand.changes);
	expect(fact.open).toBe(true);
	expect(fact.effects & Effect.writes).toBe(0);
});

test("a family wider than the return mask publishes a conservative contract", () => {
	const params = Array.from({ length: 32 }, (_, at) => `p${at}`).join(",");
	const fact = contract(`export const f = (${params}) => p31;`);
	expect(fact.effects).toBe(UNKNOWN);
	expect(fact.open).toBe(true);
	expect(fact.returnsUnknown).toBe(true);
	expect(fact.operands).toEqual(new Array<number>(33).fill(ANY_OPERAND));
	expect(fact.fresh).toBeUndefined();
});

test("exhausted alias work gives the same conservative answer before and after the cache is warm", () => {
	const parameters = Array.from({ length: 24 }, (_, at) => `p${at}`);
	const selected =
		parameters
			.slice(0, -1)
			.map((param, at) => `index === ${at} ? ${param} : `)
			.join("") + parameters.at(-1)!;
	const argumentsOfCall = new Array<string>(32).fill("value").join(", ");
	const calls = new Array<string>(65).fill(`callback(${argumentsOfCall});`).join("\n");
	const text = `export const f = (index, callback, ${parameters.join(",")}) => {
		const value = ${selected}; ${calls}
	};`;
	const outcomes: Array<string> = [];
	observeContracts(({ phase, outcome }) => {
		if (phase === "derive") outcomes.push(outcome);
	});
	const { contract: cold, analysis } = family(text);
	try {
		// The fixture first publishes the contract, then derives it on each test read.
		expect(deriveFamilyContract(analysis)).toEqual(cold);
		expect(cold.effects).toBe(UNKNOWN);
		expect(cold.operands.every((mask) => mask === ANY_OPERAND)).toBe(true);
		expect(outcomes).toEqual(["quota", "quota", "quota"]);
	} finally {
		analysis.finish();
		observeContracts(undefined);
	}
});

test.each([
	["effects", "let slot; export const f = p => { slot = p; };", { effects: 0 }],
	["open", "export const f = p => p.name;", { open: undefined }],
	["operands", "export const f = p => p.name;", { operands: [0, 0] }],
	["returns", "export const f = p => p;", { returns: 0 }],
	["returnsUnknown", "export const f = p => p();", { returnsUnknown: undefined }],
	["fresh", "export const f = p => p;", { fresh: true }],
	["extra", "export const f = (...tail) => tail;", { extra: 0 }],
	["constructed", "export function f() { return 7; }", { constructed: { returns: 0 } }],
	[
		"callees",
		"import { run } from './job.js'; export const f = p => run(p);",
		{ callees: [] },
	],
] as const)("the independent checker rejects an understated %s", (field, text, edit) => {
	const { contract, check, analysis } = family(text);
	expect(check({ ...contract, ...edit })).toContainEqual(
		expect.objectContaining({ field }),
	);
	analysis.finish();
});

test("the checker detects stale parameter handoffs after an operand edit", () => {
	const importSource = "import { run } from './job.js';";
	const before = contract(`${importSource} export const f = (a, b) => run(a, b);`);
	const { check, analysis } = family(
		`${importSource} export const f = (a, b) => run(b, a);`,
	);
	expect(check(before)).toContainEqual(
		expect.objectContaining({ field: "callees", operand: 1 }),
	);
	analysis.finish();
});

test("the checker follows the result of a retained call into its eventual use", () => {
	const source = "import { run } from './job.js';";
	const before = contract(`${source} export const f = p => { run(p); return 0; };`);
	const { check, analysis } = family(
		`${source} export const f = p => { return run(p); };`,
	);
	expect(check(before)).toContainEqual(expect.objectContaining({ field: "callees" }));
	analysis.finish();
});

test("a private reset can mutate a shared module value through its argument", () => {
	const text = `
		export class Counter {
			#count = 0;
			static #reset(counter) { counter.#count = 0; }
			static clear() { Counter.#reset(shared); }
		}
		const shared = new Counter();
	`;
	const module = analyzeModule("main.js", "dependency", text, {
		digest: sha256,
		limits: "apart",
	});
	const body = (name: string) =>
		module.outline.families.find(
			(family) => module.family(family.name).functionName === name,
		)!.contract!;
	expect(body("clear").callees).toEqual([
		expect.objectContaining({ outside: [0, 1], hands: [] }),
	]);
	expect(body("#reset").operands[1]! & Operand.changes).toBe(Operand.changes);
	expect(body("#reset").effects & Effect.writes).toBe(0);
});

test.each([
	[
		"a capture",
		`import { run } from "./job.js";
		export function f(value) { return function invoke() { return run(value); }; }`,
		"f/invoke",
	],
	[
		"a call result",
		`import { run } from "./job.js"; export const f = make => run(make());`,
		"f",
	],
	[
		"a field",
		`import { run } from "./job.js"; export const f = record => run(record.child);`,
		"f",
	],
])("a callee can change a value from %s", (_source, text, name) => {
	expect(contract(text, name).callees).toEqual([
		expect.objectContaining({ outside: [1], hands: [] }),
	]);
});

test("a dispatch can receive a private allocation without making that position outside", () => {
	const fact = contract(
		`import { run } from "./job.js"; export const f = () => run({});`,
	);
	expect(fact.callees).toEqual([expect.objectContaining({ outside: [], hands: [] })]);
});

test("a position can receive either a caller input or an outside value", () => {
	const fact = contract(`
		import { run } from "./job.js";
		export const f = (flag, input, holder) => run(flag ? input : holder.child);
	`);
	expect(fact.callees).toEqual([
		expect.objectContaining({ outside: [1], hands: [[2, 1]] }),
	]);
});

test("a known call may keep an object before the caller writes it", () => {
	const fact = contract(`
		import { retain } from "./job.js";
		export function f() { const object = { value: 0 }; retain(object); object.value = 1; }
	`);
	expect(fact.effects & Effect.writes).toBe(Effect.writes);
});

test("the checker finds an outside position missing from an otherwise complete edge", () => {
	const {
		contract: fact,
		check,
		analysis,
	} = family(`
		import { run } from "./job.js";
		export const f = make => run(make(), make());
	`);
	expect(fact.callees[0]!.outside).toEqual([1, 2]);
	expect(
		check({ ...fact, callees: [{ ...fact.callees[0]!, outside: [1] }] }),
	).toContainEqual(expect.objectContaining({ field: "outside", operand: 2 }));
	analysis.finish();
});

test.each([
	["capture initialization", "export const f = value => () => value;"],
	[
		"taking an exception",
		"export function f(value) { try { throw value; } catch (error) { return error; } }",
	],
])("%s has no externally visible write", (_label, text) => {
	expect(contract(text).effects & Effect.writes).toBe(0);
});

test.each([
	["a local class", "export function f() { class Box {} return new Box(); }", false, "f"],
	[
		"a captured class",
		"export function f() { class Box {} return function make() { return new Box(); }; }",
		false,
		"f/make",
	],
	[
		"an imported constructor",
		"import { Box } from './box.js'; export const f = () => new Box();",
		true,
		"f",
	],
])("prototype lookup for %s counts only code it can run", (_label, text, open, name) => {
	const fact = contract(text, name);
	expect(fact.callees).toEqual([
		expect.objectContaining({ constructs: true, outside: [] }),
	]);
	expect(fact.open === true).toBe(open);
});

test("an immutable module cell describes its possible call", () => {
	const fact = contract(`const run = () => 7; export const f = value => run(value);`);
	expect(fact.callees).toEqual([
		expect.objectContaining({ hands: [[1, 1]], outside: [] }),
	]);
	expect(fact.open).toBeUndefined();
});

test.each([
	["immutable", "", false],
	["assigned", "invoke = before;", true],
])(
	"a context slot that is %s determines whether a call is open",
	(_label, assignment, open) => {
		const fact = contract(
			`
		export function f(before) {
			const call = function dispatch() { return invoke(); };
			before(call);
			let invoke = () => 7;
			${assignment}
			return call;
		}
	`,
			"f/dispatch",
		);
		expect(fact.open === true).toBe(open);
		expect(fact.callees).toHaveLength(open ? 0 : 1);
	},
);

test("the observer counts the first open site and separates private from outside handoffs", () => {
	const outcomes: Array<unknown> = [];
	observeContracts(({ family, contract }) => {
		if (family === "f") outcomes.push(contract);
	});
	try {
		analyzeModule(
			"main.js",
			"dependency",
			`
			const privateInput = value => value;
			const outsideInput = value => value;
			export function f(value, callback) {
				privateInput({});
				outsideInput(value.item);
				callback();
			}
		`,
			{ digest: sha256 },
		);
		expect(outcomes).toEqual([
			expect.objectContaining({
				cause: "incoming accessor",
				firstOperation: Op.GetNamed,
				writes: true,
				edgesWithOutside: 1,
				edgesWithoutOutside: 1,
			}),
		]);
	} finally {
		observeContracts(undefined);
	}
});

test("an exact target still has to pass its call entry checks", () => {
	const fact = contract("export function f() { class Box {} return Box(); }");
	expect(fact.callees).toHaveLength(1);
	expect(fact.effects & Effect.throws).toBe(Effect.throws);
	expect(fact.open).toBeUndefined();
});

test("forwarding a captured value through another closure initializes only its own vector", () => {
	const fact = contract(
		`
		export function f(value) {
			return function middle() { return () => value; };
		}
	`,
		"f/middle",
	);
	expect(fact.effects & Effect.writes).toBe(0);
});

test("a caught exception stored in a module cell still has a visible write", () => {
	const fact = contract(`
		let caught;
		export function f(value) {
			try { throw value; } catch (error) { caught = error; }
		}
	`);
	expect(fact.effects & Effect.writes).toBe(Effect.writes);
});

test.each([
	["a local scalar", "export const f = () => 1;", false],
	[
		"an allocation chosen by a phi",
		"export const f = flag => flag ? { x: 1 } : { y: 1 };",
		true,
	],
])(
	"deriving a result from %s asks for kinds only when needed",
	(_label, source, needsTypes) => {
		const module = analyzeModule("main.js", "dependency", source, { digest: sha256 });
		const ir = module.family("f");
		let types = 0;
		observeAnalyses((report) => {
			if (report.ir === ir) types += report.questions.types.requests;
		});
		try {
			const analysis = FamilyAnalysis.begin(ir, "calls");
			const fact = deriveFamilyContract(analysis);
			analysis.finish();
			expect(types > 0).toBe(needsTypes);
			if (needsTypes) expect(fact.fresh).toBe(true);
		} finally {
			observeAnalyses(undefined);
		}
	},
);
