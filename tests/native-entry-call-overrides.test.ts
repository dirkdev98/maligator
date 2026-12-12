import { describe, expect, it } from "vitest";
import { lowerNativeFunctionStorage } from "../src/compiler/target/lower-native-storage.ts";
import { createConservativeNativePlan } from "../src/compiler/target/program-image.ts";
import type {
	NativeDirectEntryPlan,
	NativeFunctionPlan,
	VmRegisterRepresentation,
} from "../src/compiler/target/program-image.ts";
import {
	directCompiledEntryKey,
	createNativeFunctionRenderer,
	emitCompiledFunction,
} from "../src/compiler/target/render-native-c.ts";
import type { NativeFastTryAbi } from "../src/compiler/target/render-native-fast-entry.ts";
import type { BytecodeFunction } from "../src/compiler/target/runtime-image.ts";
import { privateRootRegisters } from "./helpers/native-c-source.ts";

const fn: BytecodeFunction = {
	nameStringIndex: -1,
	isGenerator: false,
	isAsync: false,
	parameterCount: 2,
	mappedArguments: false,
	mappedArgumentSlots: [],
	length: 2,
	registerCount: 3,
	capturedCount: 0,
	strict: true,
	needsArguments: false,
	argumentSnapshotCount: 0,
	argumentSnapshotPlan: [],
	isDerivedConstructor: false,
	isClassConstructor: false,
	constructorSlotReserve: 0,
	hasPrototype: false,
	propertyIcCount: 0,
	literalShapeCount: 0,
	handlers: [],
	fileIndex: -1,
	positions: [],
	instructions: [
		{
			opcode: "CALL",
			dst: 2,
			callee: 0,
			thisValue: -1,
			argumentCount: 1,
			arguments: [1],
		},
		{ opcode: "RETURN", value: 2 },
	],
};

const targetEntry: NativeDirectEntryPlan = {
	id: 0,
	parameterRepresentations: ["number"],
	resultRepresentation: "number",
	registerRepresentations: ["number"],
	gc: { safepoints: [] },
};

function emit(
	available = true,
	guarded = false,
	result: VmRegisterRepresentation = guarded ? "boxed" : "number",
	targetResult: VmRegisterRepresentation = "number",
	fast: {
		canonicalTarget?: boolean;
		availableTargets?: Parameters<typeof emitCompiledFunction>[16];
	} = {},
) {
	const selectedTarget = { ...targetEntry, resultRepresentation: targetResult };
	const base = createConservativeNativePlan([fn]).functions[0]!;
	const numeric: NativeDirectEntryPlan = {
		id: 0,
		parameterRepresentations: ["boxed", "number"],
		resultRepresentation: result,
		registerRepresentations: ["boxed", "number", result],
		callOverrides: [
			{
				instructionIp: 0,
				functionIndex: 1,
				entryId: 0,
				...(guarded ? { guarded: true as const } : {}),
			},
		],
		gc: {
			safepoints: base.gc.safepoints.map((point) => ({
				...point,
				rootRegisters: point.rootRegisters.filter(
					(register) => register === 0 || (result === "boxed" && register === 2),
				),
				incomingRootRegisters: point.incomingRootRegisters.filter(
					(register) => register === 0 || (result === "boxed" && register === 2),
				),
				outgoingRootRegisters: point.outgoingRootRegisters.filter(
					(register) => register === 0 || (result === "boxed" && register === 2),
				),
			})),
		},
	};
	const native: NativeFunctionPlan = {
		...base,
		storageValues: [0, 1, 2],
		instructions: [
			fast.canonicalTarget === false
				? undefined
				: { kind: "call", directFunctionIndex: 1 },
			undefined,
		],
		directEntries: [
			numeric,
			{
				id: 1,
				parameterRepresentations: ["boxed", "boxed"],
				resultRepresentation: "boxed",
				registerRepresentations: base.registerRepresentations,
				gc: base.gc,
			},
		],
	};
	const emitted = emitCompiledFunction(
		lowerNativeFunctionStorage(
			native,
			new Map([[directCompiledEntryKey(1, 0), selectedTarget]]),
		),
		0,
		"",
		false,
		"static",
		new Set([1]),
		[],
		new Map(available ? [[directCompiledEntryKey(1, 0), selectedTarget]] : []),
		false,
		new Set([1]),
		undefined,
		undefined,
		undefined,
		undefined,
		undefined,
		undefined,
		fast.availableTargets,
	)!;
	expect(emitted).not.toBeNull();
	expect(native.instructions[0]).toEqual(
		fast.canonicalTarget === false ? undefined : { kind: "call", directFunctionIndex: 1 },
	);
	return emitted;
}

function emitFullCallProbe(
	abi: NativeFastTryAbi | undefined,
	arguments_: ReadonlyArray<number> = [1],
	mode: "guarded" | "direct" | "multiple" = "guarded",
	render = emitCompiledFunction,
	strict = true,
) {
	const native = createConservativeNativePlan([
		{
			...fn,
			capturedCount: 1,
			instructions: fn.instructions.map((op) =>
				op.opcode === "CALL"
					? { ...op, arguments: [...arguments_], argumentCount: arguments_.length }
					: op,
			),
		},
	]).functions[0]!;
	return render(
		lowerNativeFunctionStorage({
			...native,
			instructions: [
				mode === "direct"
					? { kind: "call", directFunctionIndex: 1 }
					: { kind: "call", guardedFunctionIndices: mode === "multiple" ? [2, 1] : [1] },
				undefined,
			],
		}),
		0,
		"",
		false,
		"static",
		new Set([1]),
		[],
		new Map(),
		false,
		new Set(strict ? [1] : []),
		undefined,
		undefined,
		undefined,
		undefined,
		undefined,
		undefined,
		abi === undefined ? new Map() : new Map([[1, abi]]),
	)!.source;
}

describe("native entry call overrides", () => {
	it.each(["guarded", "direct"] as const)(
		"projects unused %s inputs while retaining ordinary fallback arguments",
		(mode) => {
			const source = emitFullCallProbe(
				{
					parameters: ["boxed", "unused"],
					result: { kind: "undefined" },
					omitReceiver: true,
					omitEnvironment: true,
				},
				[1, 0],
				mode,
			);
			expect(source).toContain("mal_compiled_1_try(vm, r1)");
			expect(source).toContain("((MalValue[]){ r1, r0 }), 2, MAL_VALUE_UNDEFINED,");
		},
	);
	it("checks direct completion only inside the ordinary miss", () => {
		const source = emitFullCallProbe({ result: { kind: "undefined" } }, [1], "direct");
		const probe = source.indexOf("if (!mal_compiled_1_try(");
		const end = source.indexOf("\n", probe);
		expect(probe).toBeGreaterThan(0);
		expect(source.slice(probe, end)).toContain(
			") { __direct_value_0 = mal_compiled_1_full(",
		);
		expect(source.slice(probe, end)).toContain("if (MAL_THREW())");
		const result = source.indexOf("r2 = __direct_value_0", end);
		expect(result).toBeGreaterThan(end);
		expect(source.slice(end, result)).not.toContain("MAL_THREW()");
	});

	it.each([
		["missing", undefined, true],
		["boxed", { result: { kind: "boxed" } }, true],
		["sloppy", { result: { kind: "undefined" } }, false],
	] as const)("checks ordinary completion for a %s fast callee", (_name, abi, strict) => {
		const source = emitFullCallProbe(abi, [1], "direct", emitCompiledFunction, strict);
		const call = source.indexOf("MalValue __direct_value_0 = mal_compiled_1(");
		const result = source.indexOf("r2 = __direct_value_0", call);
		expect(call).toBeGreaterThan(0);
		expect(result).toBeGreaterThan(call);
		expect(source.slice(call, result)).toContain("if (MAL_THREW())");
	});

	it("leaves the guarded callee realm before checking completion", () => {
		const source = emitFullCallProbe({ result: { kind: "undefined" } });
		const probe = source.indexOf("!mal_compiled_1_try(");
		const leave = source.indexOf("MAL_CALLEE_REALM_LEAVE()", probe);
		const check = source.indexOf("if (MAL_THREW())", probe);
		expect(leave).toBeGreaterThan(probe);
		expect(check).toBeGreaterThan(leave);
	});
	it("records undefined-only direct dependencies before admitting a fast callee", () => {
		for (const abi of [
			undefined,
			{ result: { kind: "boxed" } },
			{ result: { kind: "undefined" } },
		] as const) {
			const lookups: Array<"undefined" | undefined> = [];
			const render = createNativeFunctionRenderer((_caller, _target, kind) =>
				lookups.push(kind),
			);
			const source = emitFullCallProbe(abi, [1], "direct", render);
			expect(lookups.length).toBeGreaterThan(0);
			expect(lookups.every((kind) => kind === "undefined")).toBe(true);
			expect(source.includes("!mal_compiled_1_try(")).toBe(
				abi?.result.kind === "undefined",
			);
		}
	});
	it("selects a frameless callee from an exact typed override absent from the canonical plan", () => {
		const emitted = emit(true, false, "number", "number", {
			canonicalTarget: false,
			availableTargets: new Map([[1, { result: { kind: "boxed" } }]]),
		});
		expect(emitted.directEntries[0]!.source).toContain("mal_compiled_1_try(vm,");
		expect(emitted.source).not.toContain("mal_compiled_1_try(vm,");
	});

	it.each([false, true])(
		"reuses a loop callback index only for an unchanged argument (reassigned %s)",
		(reassigned) => {
			const callbackLoop: BytecodeFunction = {
				...fn,
				instructions: [
					fn.instructions[0]!,
					...(reassigned ? [{ opcode: "MOVE" as const, dst: 0, src: 1 }] : []),
					{ opcode: "JUMP_IF", cond: 2, targetIp: 0 },
					{ opcode: "RETURN", value: 2 },
				],
			};
			const [plan] = createConservativeNativePlan([callbackLoop]).functions;
			const source = emitCompiledFunction(
				lowerNativeFunctionStorage(plan!),
				0,
				"",
				false,
			)!.source;
			const resolve = source.indexOf("mal_vm_compiled_call_index(");
			if (reassigned) {
				expect(resolve).toBe(-1);
				expect(source).toContain("mal_vm_call_cached(");
			} else {
				expect(resolve).toBeGreaterThan(-1);
				expect(resolve).toBeLessThan(source.indexOf("L0:;"));
				expect(source).toContain("mal_vm_call_prepared(");
			}
		},
	);

	it("uses a strict callee's frameless entry on a later guarded arm", () => {
		const source = emitFullCallProbe({ result: { kind: "boxed" } }, [1], "multiple");
		const arm = source.indexOf("else if (__guarded_index_0 == 1)");
		expect(arm).toBeGreaterThan(0);
		expect(source.slice(arm)).toMatch(
			/if \(!mal_compiled_1_try\(.*?\)\) \w+ = mal_compiled_1_full\(/,
		);
	});

	it("keeps guarded call bodies byte-identical across target renumbering", () => {
		const base = createConservativeNativePlan([fn]).functions[0]!;
		const render = (target: number) => {
			const symbolStems = Array.from({ length: target + 1 }, (_, index) =>
				index === target ? "target" : `function_${index}`,
			);
			return emitCompiledFunction(
				lowerNativeFunctionStorage({
					...base,
					instructions: [{ kind: "call", guardedFunctionIndices: [target] }, undefined],
				}),
				0,
				"",
				false,
				"external",
				new Set([target]),
				[],
				new Map(),
				{ symbolStem: "caller", symbolStems },
				new Set([target]),
			)!;
		};
		const before = render(1);
		const after = render(8);
		expect(before.source).toContain("mal_compiled_target(vm,");
		expect(after.source).toBe(before.source);
		expect(after.link).toContainEqual({ base: "function_base", index: 8 });
	});

	it("guards the loaded target before entering the frameless callee of a guarded override", () => {
		const source = emit(true, true, "number", "number", {
			availableTargets: new Map([[1, { result: { kind: "boxed" } }]]),
		}).directEntries[0]!.source;
		expect(source).toContain(
			"!(mal_vm_callee_has_index(vm, __fast_r0, 1)) || !mal_compiled_1_try(vm,",
		);
		expect(source).toContain("if (__guarded_index_0 == 1)");
		expect(source).toContain("mal_vm_call_cached(vm,");
	});

	it.each([
		["undefined", { kind: "undefined" }, "MAL_VALUE_UNDEFINED"],
		["argument", { kind: "parameter", index: 0 }, "r1"],
		["omitted argument", { kind: "parameter", index: 1 }, "MAL_VALUE_UNDEFINED"],
	] as const)(
		"reconstructs a guarded %s result and enters the full body on a miss",
		(_name, result, value) => {
			const source = emitFullCallProbe({ result });
			expect(source).toMatch(
				new RegExp(
					String.raw`MalValue (\w+) = ${value};\s+if \(!mal_compiled_1_try\(vm, [^\n]+creation_env\)\) \1 = mal_compiled_1_full\(`,
				),
			);
		},
	);

	it.each([
		[
			"omitted boxed argument",
			["boxed", "boxed"],
			[1],
			"r1, MAL_VALUE_UNDEFINED",
			undefined,
		],
		["integer argument", ["i32"], [1], "mal_value_to_i32(r1)", "!mal_value_is_int32(r1)"],
		[
			"omitted integer argument",
			["i32"],
			[],
			"mal_value_to_i32(MAL_VALUE_UNDEFINED)",
			"!mal_value_is_int32(MAL_VALUE_UNDEFINED)",
		],
		["unused extra argument", ["boxed"], [1, 0], "r1", undefined],
	] as const)(
		"adapts a guarded %s without changing the miss arguments",
		(_name, parameters, args, expected, guard) => {
			const source = emitFullCallProbe({ parameters, result: { kind: "boxed" } }, args);
			const call = `mal_compiled_1_try(vm, MAL_VALUE_UNDEFINED, ${expected}, mal_value_to_function_object(__guarded_callee_0)->creation_env, `;
			const callOffset = source.indexOf(call);
			expect(callOffset).toBeGreaterThanOrEqual(0);
			expect(source.slice(callOffset + call.length)).toMatch(
				/^&(\w+)\)\) \1 = mal_compiled_1_full\(/,
			);
			if (guard !== undefined)
				expect(source).toContain(`${guard} || !mal_compiled_1_try(`);
			expect(source).toContain(
				`${args.length === 0 ? "nullptr" : `((MalValue[]){ ${args.map((value) => `r${value}`).join(", ")} })`}, ${args.length}, MAL_VALUE_UNDEFINED,`,
			);
		},
	);

	it("keeps the typed full body when its frameless callee is unavailable", () => {
		const source = emit(true, false, "number", "number", {
			canonicalTarget: false,
			availableTargets: new Map(),
		}).directEntries[0]!.source;
		expect(source).not.toContain("mal_compiled_1_try(vm,");
		expect(source).toContain("mal_direct_1_0(vm,");
	});

	it.each([
		[["boxed", "boxed"], [1], "r1, MAL_VALUE_UNDEFINED", undefined],
		[["i32"], [1], "mal_value_to_i32(r1)", "!mal_value_is_int32(r1)"],
		[
			["i32"],
			[],
			"mal_value_to_i32(MAL_VALUE_UNDEFINED)",
			"!mal_value_is_int32(MAL_VALUE_UNDEFINED)",
		],
	] as const)(
		"adapts exact validation arguments %j",
		(parameters, args, expected, guard) => {
			const source = emitFullCallProbe(
				{ parameters, result: { kind: "undefined" } },
				args,
				"direct",
			);
			expect(source).toContain("MalValue __direct_value_0 = MAL_VALUE_UNDEFINED;");
			expect(source).toContain(
				`mal_compiled_1_try(vm, MAL_VALUE_UNDEFINED, ${expected}, mal_value_to_function_object(__direct_callee_0)->creation_env)`,
			);
			if (guard !== undefined)
				expect(source).toContain(`${guard} || !mal_compiled_1_try(`);
			expect(source).toContain("__direct_value_0 = mal_compiled_1_full(vm,");
		},
	);

	it("keeps scalar downstream calls local to the proven entry", () => {
		const emitted = emit();
		const numeric = emitted.directEntries[0]!.source;
		expect(numeric).toContain("mal_direct_1_0(vm, MAL_VALUE_UNDEFINED, r1,");
		expect(numeric).toContain("r2 = __direct_value_0;");
		expect(numeric).not.toContain("((MalValue[])");
		for (const source of [emitted.source, emitted.directEntries[1]!.source]) {
			expect(source).toContain("mal_compiled_1(vm,");
			expect(source).toContain("((MalValue[]){ r1 })");
			expect(source).not.toContain("mal_direct_1_0(");
			expect(source).not.toContain("mal_ops_number_as_f64(");
		}
	});

	it("constructs the generic argument bridge when the typed target is unavailable", () => {
		const source = emit(false).directEntries[0]!.source;
		expect(source).toContain("mal_compiled_1(vm,");
		expect(source).toContain("((MalValue[]){ mal_ops_number_value(r1) })");
		expect(source).not.toContain("mal_direct_1_0(");
	});

	it("retains identity checks and generic fallback for a guarded entry override", () => {
		const emitted = emit(true, true);
		const source = emitted.directEntries[0]!.source;
		expect(source).toContain("if (__guarded_index_0 == 1)");
		expect(source).toContain("mal_direct_1_0(vm, MAL_VALUE_UNDEFINED, r1,");
		expect(source).toContain("mal_vm_call_cached(vm,");
		expect(emitted.source).not.toContain("__guarded_index_0");
	});
	it.each([true, false])(
		"publishes the private guarded boxed result when typed availability is %s",
		(available) => {
			const source = emit(available, true, "boxed", "boxed").directEntries[0]!.source;
			expect(privateRootRegisters(source)).toContain(2);
			expect(source).toMatch(
				/if \(mal_vm_gc_poll_requested\(vm\)\) \{[^}]*__gc_slots\[\d+\] = r2;/,
			);
			expect(source).not.toContain("__private_r2 = __gc_slots[");
			expect(source).toContain("mal_vm_call_cached(vm,");
			if (available) expect(source).toContain("mal_direct_1_0(");
			else
				expect(source).toMatch(
					/if \(__guarded_index_\d+ == 1\) \{[^}]*MalValue \w+ = mal_compiled_1\(vm,/,
				);
		},
	);
	it.each([
		["number", "number", "__guarded_entry_value_0"],
		["int32", "int32", "__guarded_entry_value_0"],
		["boolean", "boolean", "__guarded_entry_value_0"],
		["number", "int32", "(f64) __guarded_entry_value_0"],
		["int32", "number", "mal_ops_number_to_i32(__guarded_entry_value_0)"],
	] as const)(
		"transports guarded %s destinations from %s results without a boxed completion",
		(result, targetResult, value) => {
			const source = emit(true, true, result, targetResult).directEntries[0]!.source;
			expect(source).toContain(`r2 = ${value};`);
			expect(source).not.toContain(".value = mal_");
			expect(source).toContain("mal_vm_call_cached(vm,");
			expect(source).toContain("MAL_CALLEE_REALM_LEAVE();");
		},
	);
	it("uses defined Number-to-int32 conversion for an exact typed result", () => {
		const source = emit(true, false, "int32").directEntries[0]!.source;
		expect(source).toContain("r2 = mal_ops_number_to_i32(__direct_value_0);");
	});
});
