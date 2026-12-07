import { describe, expect, it } from "vitest";
import { resolveBuildConfig } from "../src/build-config.ts";
import { analyzeSourceAndRunSemanticAnalysis } from "../src/compiler/frontend/semantic-analysis.ts";
import { compileSemanticProgramToProgramImage } from "../src/compiler/pipeline/compile-core.ts";
import { compilerProgramFactsFromConfig } from "../src/compiler/shared/compiler-facts.ts";
import {
	deserializeCompilerArtifact,
	serializeCompilerArtifact,
} from "../src/compiler/target/compiler-artifact-codec.ts";
import type { NativeNumericLoopRegionPlan } from "../src/compiler/target/lower-native-fast-paths.ts";
import {
	numericLoopOrder,
	numericLoopShape,
	numericLoopSupportsCheckedIntegers,
} from "../src/compiler/target/lower-native-fast-paths.ts";
import { validateNativeProgramStorage } from "../src/compiler/target/lower-native-storage.ts";
import { analyzeNativeBodyFacts } from "../src/compiler/target/native-body-facts.ts";
import type { ProgramImage } from "../src/compiler/target/program-image.ts";
import type { BytecodeInstruction } from "../src/compiler/target/runtime-image.ts";
import { mergeProgramImages } from "../src/test262/program-image-merge.ts";

function compile(body: string, profile = false, locked = false) {
	return compileSemanticProgramToProgramImage(
		analyzeSourceAndRunSemanticAnalysis(
			`globalThis.step = function step(start, limit) { ${body} };`,
			"/integer-loop-plan.js",
		),
		{
			profile,
			...(locked
				? { facts: compilerProgramFactsFromConfig(resolveBuildConfig({})) }
				: {}),
		},
	);
}

const COLLATZ = `
	let steps = 0;
	let value = start;
	while (value > 1) {
		value = (value & 1) === 0 ? value / 2 : value * 3 + 1;
		steps++;
	}
	return steps;
`;

function regions(image: ProgramImage): ReadonlyArray<NativeNumericLoopRegionPlan> {
	return image.native.functions[1]!.storage!.numericLoopRegions;
}

describe("native safe-integer loop regions", () => {
	it.each([
		["limit = limit | 0", true],
		["limit = ~limit", true],
		["limit = limit + 1", false],
		["limit = limit - 1", false],
		["limit = limit * 3", false],
		["limit = limit / 3", false],
		["limit = limit % 3", false],
		["limit = -limit", false],
		["limit++", false],
	] as const)("keeps the store commit boundary before %s", (suffix, admitted) => {
		const image = compile(`
				let count = 1;
				while (count-- > 0) { start[0] = (start[0] + 1) | 0; ${suffix}; }
				return limit;
			`);
		const fn = image.native.functions[1]!;
		const plan = regions(image).find((candidate) => candidate.kind === "fixed-numeric");
		if (plan === undefined) throw new Error("Missing Array number region");
		const order = numericLoopOrder(
			fn.body,
			plan.id,
			new Set(plan.claimedIps.filter((ip) => ip !== plan.entryIp)),
			true,
		);
		if (order === undefined) throw new Error("Missing region instruction order");
		expect(numericLoopSupportsCheckedIntegers(fn.body, plan.id, order)).toBe(admitted);
	});

	it("admits a compound element update with a terminal store", () => {
		const image = compile(`
			for (let index = 0; index < start.length; index++) start[index] += 0.5;
			return start;
		`);
		expect(
			regions(image).some(
				(plan) =>
					plan.kind === "fixed-numeric" && plan.views.some((view) => view.writable),
			),
		).toBe(true);
		expect(
			regions(deserializeCompilerArtifact(serializeCompilerArtifact(image))),
		).toEqual(regions(image));
	});

	it("checks independent element indices before a terminal loop store", () => {
		const image = compile(`
			const left = start.left, right = start.right;
			let source = 1, target = 2, count = limit;
			while (--count >= 0) right[target++] = left[source++] * 2 + 1;
			return target;
		`);
		const [plan] = regions(image);
		expect(plan?.kind).toBe("fixed-numeric");
		if (plan?.kind !== "fixed-numeric") throw new Error("Missing numeric storage loop");
		expect(plan.counter).toBeUndefined();
		expect(plan.views.some((view) => view.writable && view.checked)).toBe(true);
		expect(
			regions(deserializeCompilerArtifact(serializeCompilerArtifact(image))),
		).toEqual(regions(image));
	});

	it.each([
		"right[target++] = left[source++]; right[target++] = 1;",
		"right[target++] = left[source++]; total += left[source++];",
	])("declines iteration replay after an independent store: %s", (body) => {
		const image = compile(`
			const left = start.left, right = start.right;
			let source = 1, target = 2, count = limit, total = 0;
			while (--count >= 0) { ${body} }
			return total + target;
		`);
		expect(regions(image)).toEqual([]);
	});

	it.each(["Math.imul(value, 1664525)", "Math.clz32(value)"])(
		"keeps the integer builtin recurrence %s in a region",
		(expression) => {
			const image = compile(
				`
				let value = start;
				for (let index = 0; index < limit; index++) value = ${expression};
				return value;
			`,
				false,
				true,
			);
			expect(regions(image).map((region) => region.kind)).toEqual(["integer"]);
			expect(() => serializeCompilerArtifact(image)).not.toThrow();
		},
	);

	it.each([false, true])(
		"preserves contained fusion admission and profile boundaries with profiling %s",
		(profile) => {
			const original = compile(
				`let value=start;for(let i=0;i<limit;i++)value=(value+1)|0;return value;`,
				profile,
			);
			for (const image of [
				original,
				deserializeCompilerArtifact(serializeCompilerArtifact(original)),
			]) {
				const native = image.native.functions[1]!;
				const fusion = native.specializations.find((r) => r.kind === "numeric-fusion");
				expect(fusion).toBeDefined();
				const selected = native.storage!.numericLoopRegions;
				expect(selected).toHaveLength(profile ? 0 : 1);
				if (profile || fusion?.kind !== "numeric-fusion") continue;
				for (const pair of fusion.pairs) {
					expect(selected[0]!.claimedIps).toContain(pair.firstIp);
					expect(selected[0]!.claimedIps).toContain(pair.finishIp);
				}
			}
		},
	);

	it("preserves terminating and cyclic outside paths when proving the loop entry", () => {
		const body = compile(COLLATZ).native.functions[1]!.body;
		for (const terminal of [
			{ opcode: "RETURN", value: 0 },
			{ opcode: "THROW", value: 0 },
			{ opcode: "JUMP", targetIp: 2 },
		] satisfies Array<BytecodeInstruction>) {
			const fn = {
				...body,
				instructions: [
					{ opcode: "JUMP_IF", cond: 2, targetIp: 2 },
					{ opcode: "JUMP", targetIp: 3 },
					terminal,
					{ opcode: "BINARY", operator: "<", left: 0, right: 1, dst: 2 },
					{ opcode: "JUMP_IF", cond: 2, targetIp: 6 },
					{ opcode: "RETURN", value: 0 },
					{ opcode: "BINARY", operator: "%", left: 0, right: 1, dst: 0 },
					{ opcode: "JUMP", targetIp: 3 },
				] satisfies Array<BytecodeInstruction>,
			};
			const facts = analyzeNativeBodyFacts(fn);
			const shape = numericLoopShape(fn, facts, 3);
			expect(shape?.entryIp).toBe(1);
			expect(shape?.order).toEqual([3, 4, 6, 7]);
			expect(
				numericLoopShape(fn, { ...facts, externalEntries: new Set([6]) }, 3),
			).toBeUndefined();
			const bypass = {
				...fn,
				instructions: fn.instructions.with(2, { opcode: "JUMP", targetIp: 6 }),
			};
			expect(numericLoopShape(bypass, analyzeNativeBodyFacts(bypass), 3)).toBeUndefined();
			const unreachable = {
				...bypass,
				instructions: bypass.instructions.with(0, { opcode: "JUMP", targetIp: 3 }),
			};
			expect(
				numericLoopShape(unreachable, analyzeNativeBodyFacts(unreachable), 3),
			).toBeUndefined();
		}
	});

	it("restores the loop-carried values and continues at the loop exit", () => {
		const image = compile(COLLATZ);
		const [plan] = regions(image);
		const fn = image.native.functions[1]!;
		expect(fn.body.instructions[plan!.entryIp]).toEqual({
			opcode: "JUMP",
			targetIp: plan!.id,
		});
		expect(plan!.carried.length).toBe(2);
		expect(plan!.exits).toHaveLength(1);
		expect(plan!.exits[0]!.outputs).toHaveLength(1);
	});

	it("leaves a loop that calls out to the double path", () => {
		const image = compile(`
			let value = start;
			while (value > 1) value = limit(value & 7);
			return value;
		`);
		expect(regions(image)).toEqual([]);
	});

	it("leaves additions and comparisons to the double path", () => {
		const image = compile(`
			let total = 0;
			for (let index = 0; index < limit; index++) total = total + index;
			return total;
		`);
		expect(regions(image)).toEqual([]);
	});

	it("admits only the innermost loop of a nest", () => {
		const image = compile(`
			let hits = 0;
			for (let value = 2; value < limit; value++)
				for (let divisor = 2; divisor * divisor <= value; divisor++)
					if (value % divisor === 0) hits++;
			return hits;
		`);
		const fn = image.native.functions[1]!;
		const [plan] = regions(image);
		expect(regions(image)).toHaveLength(1);
		expect(
			plan!.claimedIps.some(
				(ip) =>
					fn.body.instructions[ip]!.opcode === "BINARY" &&
					(fn.body.instructions[ip] as { operator: string }).operator === "%",
			),
		).toBe(true);
	});

	it("rejects forged entries, restores, and exits at serialization", () => {
		const image = compile(COLLATZ);
		const native = image.native.functions[1]!;
		const plan = regions(image)[0]!;
		for (const forged of [
			{ ...plan, entryIp: plan.entryIp - 1 },
			{ ...plan, carried: plan.carried.slice(1) },
			{ ...plan, inputs: plan.inputs.slice(1) },
			{ ...plan, exits: [{ ...plan.exits[0]!, targetIp: plan.exits[0]!.targetIp + 1 }] },
			{ ...plan, exits: [{ ...plan.exits[0]!, outputs: [] }] },
			{ ...plan, claimedIps: plan.claimedIps.slice(1) },
		])
			expect(() =>
				serializeCompilerArtifact({
					...image,
					native: {
						...image.native,
						functions: image.native.functions.with(1, {
							...native,
							storage: { ...native.storage!, numericLoopRegions: [forged] },
						}),
					},
				}),
			).toThrow(/invalid or stale storage plan/);
	});

	it("enters a loop that a try/catch protects, keeping what serialization keeps", () => {
		const image = compileSemanticProgramToProgramImage(
			analyzeSourceAndRunSemanticAnalysis(
				`
					function scenario() {
						const base = { inherited: 5 };
						const item = Object.assign(Object.create(base), { a: 1, value: 3 });
						function read() { return item.value + item.inherited + item.a; }
						return function step(count) {
							let result, error;
							for (let i = 0; i < count; i++) {
								try { result = read(); } catch (e) { error = e.name; }
							}
							return [result, error];
						};
					}
					globalThis.step = scenario();
				`,
				"/protected-loop-plan.js",
			),
			{ facts: compilerProgramFactsFromConfig(resolveBuildConfig({})) },
		);
		const index = image.native.functions.findIndex(
			(fn) =>
				fn.body.handlers.length > 0 && (fn.storage?.numericLoopRegions.length ?? 0) > 0,
		);
		const native = image.native.functions[index]!;
		const plan = native.storage!.numericLoopRegions[0]!;
		expect(plan.invariantLoads).toHaveLength(3);
		expect(plan.kept).toHaveLength(1);
		expect(plan.elided?.length).toBeGreaterThan(0);
		const restored = deserializeCompilerArtifact(serializeCompilerArtifact(image));
		expect(restored.native.functions[index]!.storage!.numericLoopRegions).toEqual(
			native.storage!.numericLoopRegions,
		);
		for (const forged of [
			{ ...plan, kept: [] },
			{ ...plan, elided: plan.elided!.slice(1) },
		])
			expect(() =>
				serializeCompilerArtifact({
					...image,
					native: {
						...image.native,
						functions: image.native.functions.with(index, {
							...native,
							storage: { ...native.storage!, numericLoopRegions: [forged] },
						}),
					},
				}),
			).toThrow(/invalid or stale storage plan/);
	});

	it("enters an inlined method's loop through its loads and callee check, which serialization keeps", () => {
		const image = compileSemanticProgramToProgramImage(
			analyzeSourceAndRunSemanticAnalysis(
				`
					class Account {
						constructor() { this.offset = 11; }
						calculate(prefix, value) { return prefix + value + this.offset; }
					}
					const account = new Account();
					globalThis.step = function step(limit) {
						let total = 0;
						for (let i = 0; i < limit; i++) total += account.calculate(7, i & 15);
						return total;
					};
				`,
				"/invariant-loop-plan.js",
			),
			{ facts: compilerProgramFactsFromConfig(resolveBuildConfig({})) },
		);
		const index = image.native.functions.findIndex((fn) =>
			fn.storage?.numericLoopRegions.some((plan) => plan.calleeGuards !== undefined),
		);
		const native = image.native.functions[index]!;
		const plan = native.storage!.numericLoopRegions.find(
			(candidate) => candidate.calleeGuards !== undefined,
		)!;
		const loaded = (plan.invariantLoads ?? []).map((ip) => {
			const op = native.body.instructions[ip]!;
			return op.opcode === "LOAD_PROPERTY_STATIC"
				? String.fromCharCode(...image.runtime.stringConstants[op.stringIndex]!)
				: op.opcode;
		});
		expect(loaded).toEqual(["calculate", "offset"]);
		expect(plan.calleeGuards!.map((ip) => native.body.instructions[ip]!.opcode)).toEqual([
			"GUARD_FUNCTION_INDEX",
		]);
		const restored = deserializeCompilerArtifact(serializeCompilerArtifact(image));
		expect(restored.native.functions[index]!.storage!.numericLoopRegions).toEqual(
			native.storage!.numericLoopRegions,
		);
		for (const forged of [
			{ ...plan, invariantLoads: plan.invariantLoads!.slice(1) },
			{ ...plan, calleeGuards: [] },
		])
			expect(() =>
				serializeCompilerArtifact({
					...image,
					native: {
						...image.native,
						functions: image.native.functions.with(index, {
							...native,
							storage: { ...native.storage!, numericLoopRegions: [forged] },
						}),
					},
				}),
			).toThrow(/invalid or stale storage plan/);
	});

	it("enters a bound function's loop through its check, slot reads and target check, which serialization keeps", () => {
		const image = compileSemanticProgramToProgramImage(
			analyzeSourceAndRunSemanticAnalysis(
				`
					(function () {
						function receiverCall(prefix, value) { return prefix + value + this.offset; }
						const bound = receiverCall.bind({ offset: 11 }, 5);
						globalThis.step = function step(limit) {
							let total = 0;
							for (let i = 0; i < limit; i++) total += bound(i & 15);
							return total;
						};
					})();
				`,
				"/bound-loop-plan.js",
			),
			{ facts: compilerProgramFactsFromConfig(resolveBuildConfig({})) },
		);
		const index = image.native.functions.findIndex((fn) =>
			fn.storage?.numericLoopRegions.some((plan) => plan.calleeGuards !== undefined),
		);
		const native = image.native.functions[index]!;
		const plan = native.storage!.numericLoopRegions.find(
			(candidate) => candidate.calleeGuards !== undefined,
		)!;
		const opcodes = (ips: ReadonlyArray<number> | undefined) =>
			(ips ?? []).map((ip) => native.body.instructions[ip]!.opcode);
		expect(opcodes(plan.calleeGuards)).toEqual([
			"GUARD_BOUND_FUNCTION",
			"GUARD_FUNCTION_INDEX",
		]);
		expect(opcodes(plan.invariantLoads)).toEqual([
			"LOAD_BOUND_FUNCTION_SLOT",
			"LOAD_BOUND_FUNCTION_SLOT",
			"LOAD_BOUND_FUNCTION_SLOT",
			"LOAD_PROPERTY_STATIC",
		]);
		// Neither the generic call of the bound function nor that of its target is a member.
		const claimed = new Set(plan.claimedIps);
		expect(
			native.body.instructions.some((op, ip) => op.opcode === "CALL" && claimed.has(ip)),
		).toBe(false);
		const restored = deserializeCompilerArtifact(serializeCompilerArtifact(image));
		expect(restored.native.functions[index]!.storage!.numericLoopRegions).toEqual(
			native.storage!.numericLoopRegions,
		);
		expect(() =>
			serializeCompilerArtifact({
				...image,
				native: {
					...image.native,
					functions: image.native.functions.with(index, {
						...native,
						storage: {
							...native.storage!,
							numericLoopRegions: [
								{ ...plan, calleeGuards: plan.calleeGuards!.slice(1) },
							],
						},
					}),
				},
			}),
		).toThrow(/invalid or stale storage plan/);
	});

	it("enters a getter's loop through its probe and closure environment check, which serialization keeps", () => {
		const image = compileSemanticProgramToProgramImage(
			analyzeSourceAndRunSemanticAnalysis(
				`
					(function () {
						const record = Object.assign(Object.create({ inherited: 5 }), { a: 1, value: 3 });
						class Reader {
							get value() { return record.value + record.inherited + record.a; }
						}
						const reader = new Reader();
						globalThis.step = function step(limit) {
							let total = 0;
							for (let i = 0; i < limit; i++) total += reader.value;
							return total;
						};
					})();
				`,
				"/getter-loop-plan.js",
			),
			{ facts: compilerProgramFactsFromConfig(resolveBuildConfig({})) },
		);
		const index = image.native.functions.findIndex((fn) =>
			fn.storage?.numericLoopRegions.some((plan) => plan.calleeGuards !== undefined),
		);
		const native = image.native.functions[index]!;
		const plan = native.storage!.numericLoopRegions.find(
			(candidate) => candidate.calleeGuards !== undefined,
		)!;
		const opcodes = (ips: ReadonlyArray<number> | undefined) =>
			(ips ?? []).map((ip) => native.body.instructions[ip]!.opcode);
		expect(opcodes(plan.calleeGuards)).toEqual([
			"PROBE_READ",
			"GUARD_CLOSURE_ENVIRONMENT",
		]);
		expect(opcodes(plan.invariantLoads)).toEqual([
			"LOAD_PROPERTY_STATIC",
			"LOAD_PROPERTY_STATIC",
			"LOAD_PROPERTY_STATIC",
		]);
		// Neither the getter's generic call nor the probe miss's ordinary read is a member.
		const claimed = new Set(plan.claimedIps);
		expect(
			native.body.instructions.some(
				(op, ip) =>
					claimed.has(ip) &&
					(op.opcode === "CALL" ||
						(op.opcode === "LOAD_PROPERTY_STATIC" && !plan.invariantLoads!.includes(ip))),
			),
		).toBe(false);
		const restored = deserializeCompilerArtifact(serializeCompilerArtifact(image));
		expect(restored.native.functions[index]!.storage!.numericLoopRegions).toEqual(
			native.storage!.numericLoopRegions,
		);
		expect(() =>
			serializeCompilerArtifact({
				...image,
				native: {
					...image.native,
					functions: image.native.functions.with(index, {
						...native,
						storage: {
							...native.storage!,
							numericLoopRegions: [
								{ ...plan, calleeGuards: plan.calleeGuards!.slice(1) },
							],
						},
					}),
				},
			}),
		).toThrow(/invalid or stale storage plan/);
	});

	it("enters a getter's loop through the closure check of a helper that reads an object literal", () => {
		const image = compileSemanticProgramToProgramImage(
			analyzeSourceAndRunSemanticAnalysis(
				`
					(function () {
						const record = { a: 1, value: 3, inherited: 5 };
						function read() { return record.value + record.inherited + record.a; }
						class Reader {
							get value() { return read(); }
						}
						const reader = new Reader();
						globalThis.update = (value) => { record.value = value; };
						globalThis.step = function step(limit) {
							let total = 0;
							for (let i = 0; i < limit; i++) total += reader.value;
							return total;
						};
					})();
				`,
				"/getter-literal-record-plan.js",
			),
			{ facts: compilerProgramFactsFromConfig(resolveBuildConfig({})) },
		);
		const native = image.native.functions.find((fn) =>
			fn.storage?.numericLoopRegions.some((plan) => plan.calleeGuards !== undefined),
		);
		const plan = native?.storage!.numericLoopRegions.find(
			(candidate) => candidate.calleeGuards !== undefined,
		);
		const guards = (plan?.calleeGuards ?? []).map((ip) => native!.body.instructions[ip]!);
		expect(guards.map((op) => op.opcode)).toContain("GUARD_CLOSURE_ENVIRONMENT");
		expect(plan!.invariantLoads).toHaveLength(3);
		// The guard finds the owner's scope only in a closure that links it.
		for (const guard of guards)
			if (guard.opcode === "GUARD_CLOSURE_ENVIRONMENT")
				expect(
					image.runtime.functions[guard.functionIndex]!.closureCaptureValues,
				).toBeUndefined();
	});

	it("enters a dispatching loop through every candidate's callee check, which serialization keeps", () => {
		const image = compileSemanticProgramToProgramImage(
			analyzeSourceAndRunSemanticAnalysis(
				`
					class Account {
						constructor() { this.offset = 11; }
						calculate(prefix, value) { return prefix + value + this.offset; }
					}
					class Ledger {
						constructor() { this.offset = 5; }
						calculate(prefix, value) { return prefix - value + this.offset; }
					}
					globalThis.step = function step(limit, account) {
						let total = 0;
						for (let i = 0; i < limit; i++) total += account.calculate(7, i & 15);
						return total;
					};
					step(10, new Account());
					step(10, new Ledger());
				`,
				"/dispatch-loop-plan.js",
			),
			{ facts: compilerProgramFactsFromConfig(resolveBuildConfig({})) },
		);
		const index = image.native.functions.findIndex((fn) =>
			fn.storage?.numericLoopRegions.some((plan) => plan.calleeGuards !== undefined),
		);
		const native = image.native.functions[index]!;
		const plan = native.storage!.numericLoopRegions.find(
			(candidate) => candidate.calleeGuards !== undefined,
		)!;
		const checks = plan.calleeGuards!.map((ip) => native.body.instructions[ip]!);
		expect(checks.map((op) => op.opcode)).toEqual([
			"GUARD_FUNCTION_INDEX",
			"GUARD_FUNCTION_INDEX",
		]);
		// The fallback call the last failed check reaches stays outside the region.
		const claimed = new Set(plan.claimedIps);
		expect(
			native.body.instructions.some(
				(op, ip) =>
					op.opcode === "CALL" &&
					checks.some((check) => "callee" in check && check.callee === op.callee) &&
					claimed.has(ip),
			),
		).toBe(false);
		const restored = deserializeCompilerArtifact(serializeCompilerArtifact(image));
		expect(restored.native.functions[index]!.storage!.numericLoopRegions).toEqual(
			native.storage!.numericLoopRegions,
		);
	});

	it("reads an element's class layout field inside an iteration region", () => {
		const image = compileSemanticProgramToProgramImage(
			analyzeSourceAndRunSemanticAnalysis(
				`
					class Item {
						constructor(i) {
							this.price = i & 63;
							for (let k = 0; k < (i & 1); k++) this.price += 0;
						}
					}
					const items = [];
					for (let i = 0; i < 100; i++) items.push(new Item(i));
					globalThis.total = function total(list) {
						let sum = 0;
						for (const item of list) sum += item.price;
						return sum;
					};
					total(items);
				`,
				"/class-field-loop-plan.js",
			),
			{ facts: compilerProgramFactsFromConfig(resolveBuildConfig({})) },
		);
		const layoutReads = image.native.functions.flatMap((native) =>
			native.instructions.flatMap((plan, ip) =>
				plan?.kind === "class-layout" &&
				plan.site.kind === "slot" &&
				native.storage?.numericLoopRegions.some(
					(region) => region.kind === "array-iteration" && region.claimedIps.includes(ip),
				)
					? [ip]
					: [],
			),
		);
		expect(layoutReads).toHaveLength(1);
	});

	it("keeps the global slots it holds in locals valid when merged behind another program", () => {
		const script = (source: string, file: string) =>
			compileSemanticProgramToProgramImage(
				analyzeSourceAndRunSemanticAnalysis(source, file),
			);
		const loop = script(
			"let sum = 0;\nfor (let i = 0; i < 1000; i++) sum += (i * 3) % 7;\nglobalThis.sum = sum;\n",
			"/global-loop.js",
		);
		const globals = loop.native.functions.flatMap(
			(fn) =>
				fn.storage?.numericLoopRegions.flatMap((plan) => plan.slotSites ?? []) ?? [],
		);
		expect(globals).not.toHaveLength(0);
		const merged = mergeProgramImages([
			script(
				"let first = 1, second = 2;\nglobalThis.total = first + second;\n",
				"/other.js",
			),
			loop,
		]);
		expect(() =>
			validateNativeProgramStorage(
				merged.image.native,
				merged.image.runtime.stringConstants,
			),
		).not.toThrow();
	});
});
