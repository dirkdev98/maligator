import { describe, expect, it } from "vitest";
import {
	COMPILER_VALUE_KIND_NUMBER,
	COMPILER_VALUE_KIND_OBJECT,
	COMPILER_VALUE_KIND_STRING,
	COMPILER_VALUE_KIND_SYMBOL,
	COMPILER_VALUE_KIND_TOP,
	COMPILER_VALUE_KIND_NULLISH,
	COMPILER_VALUE_KIND_BOOLEAN,
	COMPILER_VALUE_KIND_NULL,
	COMPILER_VALUE_KIND_UNDEFINED,
	COMPILER_VALUE_KIND_BIGINT,
	COMPILER_VALUE_KIND_TO_NUMBER_PRIMITIVE,
} from "../src/compiler/shared/compiler-value-kinds.ts";
import type { InstructionFacts } from "../src/compiler/shared/instruction-facts.ts";
import { lowerNativeFunctionStorage } from "../src/compiler/target/lower-native-storage.ts";
import { createConservativeNativePlan } from "../src/compiler/target/program-image.ts";
import type { VmRegisterRepresentation } from "../src/compiler/target/program-image.ts";
import { emitCompiledFunction } from "../src/compiler/target/render-native-c.ts";
import type {
	BytecodeFunction,
	BytecodeInstruction,
} from "../src/compiler/target/runtime-image.ts";
import {
	vmInstructionReadRegisters,
	vmInstructionWriteRegisters,
} from "../src/compiler/target/runtime-image.ts";
import { inputFactsFixture } from "./helpers/native-input-facts.ts";

// Only the function's metadata is reused; building the whole fixture costs ~90 ms.
let baseFunction: BytecodeFunction | undefined;

// An entry closure needs the owned environment at once, so it is allocated eagerly.
const createsClosure: BytecodeInstruction = {
	opcode: "CREATE_FUNCTION",
	dst: 1,
	functionIndex: 0,
};

function emitInputContract(
	instructions: Array<BytecodeInstruction>,
	representations: Array<VmRegisterRepresentation>,
	options: Partial<BytecodeFunction> = {},
	facts?: ReadonlyArray<InstructionFacts | undefined>,
): string {
	const fn: BytecodeFunction = {
		...(baseFunction ??= inputFactsFixture().image.runtime.functions[0]!),
		...options,
		registerCount: representations.length,
		instructions,
	};
	const plan = createConservativeNativePlan([fn]).functions[0]!;
	const emitted = emitCompiledFunction(
		{
			...plan,
			facts,
			registerRepresentations: representations,
			gc: {
				safepoints: plan.gc.safepoints.map((point) => ({
					...point,
					rootRegisters: point.rootRegisters.filter(
						(register) =>
							representations[register] === "boxed" ||
							representations[register] === "string",
					),
					incomingRootRegisters: point.incomingRootRegisters.filter(
						(register) =>
							representations[register] === "boxed" ||
							representations[register] === "string",
					),
					outgoingRootRegisters: point.outgoingRootRegisters.filter(
						(register) =>
							representations[register] === "boxed" ||
							representations[register] === "string",
					),
				})),
			},
		},
		0,
		"",
		false,
	);
	expect(emitted).not.toBeNull();
	return emitted!.source;
}

describe("local native input admission", () => {
	it.each([
		"LOAD_PROPERTY",
		"STORE_PROPERTY",
		"STORE_PROPERTY_STATIC",
		"DEFINE_PROPERTY",
		"in",
	] as const)(
		"uses independent receiver bounds for %s with conservative effects",
		(opcode) => {
			for (const [mask, probe] of [
				[COMPILER_VALUE_KIND_NUMBER, false],
				[COMPILER_VALUE_KIND_STRING, false],
				[COMPILER_VALUE_KIND_BOOLEAN, false],
				[COMPILER_VALUE_KIND_BIGINT, false],
				[COMPILER_VALUE_KIND_SYMBOL, false],
				[COMPILER_VALUE_KIND_NULL, false],
				[COMPILER_VALUE_KIND_UNDEFINED, false],
				[COMPILER_VALUE_KIND_STRING | COMPILER_VALUE_KIND_NUMBER, false],
				[COMPILER_VALUE_KIND_TOP & ~COMPILER_VALUE_KIND_OBJECT, false],
				[COMPILER_VALUE_KIND_OBJECT, true],
				[COMPILER_VALUE_KIND_OBJECT | COMPILER_VALUE_KIND_STRING, true],
				[COMPILER_VALUE_KIND_TOP, true],
				[undefined, true],
			] as const)
				for (const isGenerator of [false, true])
					for (const strict of [false, true]) {
						const instructions: Array<BytecodeInstruction> = isGenerator
							? [
									{ opcode: "GENERATOR_START" },
									{
										opcode: "YIELD",
										yieldedSrc: 0,
										valueDst: 4,
										modeDst: 5,
										delegatedResult: false,
										awaitOperand: false,
									},
								]
							: [];
						const ip = instructions.length;
						const operations = {
							LOAD_PROPERTY: {
								opcode: "LOAD_PROPERTY",
								dst: 3,
								object: 0,
								key: 1,
								icIndex: 0,
							},
							STORE_PROPERTY: {
								opcode: "STORE_PROPERTY",
								object: 0,
								key: 1,
								value: 2,
								icIndex: 0,
							},
							STORE_PROPERTY_STATIC: {
								opcode: "STORE_PROPERTY_STATIC",
								object: 0,
								stringIndex: 0,
								value: 2,
								icIndex: 0,
							},
							DEFINE_PROPERTY: {
								opcode: "DEFINE_PROPERTY",
								object: 0,
								key: 1,
								value: 2,
								enumerable: true,
								writable: true,
								configurable: true,
							},
							in: { opcode: "BINARY", dst: 3, left: 1, right: 0, operator: "in" },
						} satisfies Record<string, BytecodeInstruction>;
						const operation = operations[opcode];
						instructions.push(operation, {
							opcode: "RETURN",
							value: "dst" in operation ? operation.dst : 2,
						});
						const facts = new Array<InstructionFacts | undefined>(instructions.length);
						if (mask !== undefined) {
							const inputs = vmInstructionReadRegisters(operation);
							const outputs = vmInstructionWriteRegisters(operation);
							facts[ip] = {
								registers: [...outputs, ...inputs],
								inputOffset: outputs.length,
								inputKindMasks: inputs.map((register) =>
									register === 0
										? mask
										: register === 1
											? COMPILER_VALUE_KIND_NUMBER |
												(opcode === "in" ? COMPILER_VALUE_KIND_STRING : 0)
											: COMPILER_VALUE_KIND_TOP,
								),
							};
						}
						const source = emitInputContract(
							instructions,
							["boxed", "boxed", "boxed", "boxed", "boxed", "boxed"],
							{ isGenerator, strict, parameterCount: 3, propertyIcCount: 1 },
							facts,
						);
						const guard =
							opcode === "STORE_PROPERTY_STATIC"
								? "mal_vm_as_object("
								: "mal_vm_as_array(";
						expect(source.includes(guard), `${mask}:${isGenerator}:${strict}`).toBe(
							probe,
						);
						if (opcode === "in")
							expect(source.includes("mal_vm_shape_has_own_key(")).toBe(probe);
						expect(source).toContain(
							{
								LOAD_PROPERTY: "mal_vm_indexed_fast_load",
								STORE_PROPERTY: "mal_vm_indexed_fast_store",
								STORE_PROPERTY_STATIC: "mal_vm_op_store_property_ic(",
								DEFINE_PROPERTY: "mal_vm_op_define_property(",
								in: probe ? "mal_vm_in_operator(" : "mal_vm_binary_op(",
							}[opcode],
						);
					}
		},
	);

	it.each([
		"+",
		"-",
		"*",
		"/",
		"%",
		"**",
		"&",
		"|",
		"^",
		"<<",
		">>",
		">>>",
		"<",
		"<=",
		">",
		">=",
	] as const)(
		"uses independent primitive operands in full and resumable %s branches",
		(operator) => {
			const comparison = ["<", "<=", ">", ">="].includes(operator);
			const integer = ["&", "|", "^", "<<", ">>"].includes(operator);
			const results: Array<VmRegisterRepresentation> = ["boxed"];
			if (operator !== "+")
				results.push(comparison ? "boolean" : integer ? "int32" : "number");
			for (const isGenerator of [false, true])
				for (const representation of results)
					for (const position of [0, 1])
						for (const known of [
							COMPILER_VALUE_KIND_BOOLEAN | COMPILER_VALUE_KIND_NULL,
							COMPILER_VALUE_KIND_TO_NUMBER_PRIMITIVE,
						]) {
							const instructions: Array<BytecodeInstruction> = [
								...(isGenerator
									? [
											{ opcode: "GENERATOR_START" } as const,
											{
												opcode: "YIELD",
												yieldedSrc: 0,
												valueDst: 4,
												modeDst: 5,
												delegatedResult: false,
												awaitOperand: false,
											} as const,
										]
									: [
											{
												opcode: "CALL",
												dst: 4,
												callee: 2,
												thisValue: -1,
												argumentCount: 0,
												arguments: [],
											} satisfies BytecodeInstruction,
										]),
								{ opcode: "BINARY", dst: 3, left: 0, right: 1, operator },
								{ opcode: "RETURN", value: 3 },
							];
							const ip = instructions.length - 2;
							const masks = [COMPILER_VALUE_KIND_TOP, COMPILER_VALUE_KIND_TOP];
							masks[position] = known;
							const facts = new Array<InstructionFacts | undefined>(instructions.length);
							facts[ip] = { registers: [3, 0, 1], inputOffset: 1, inputKindMasks: masks };
							const source = emitInputContract(
								instructions,
								["boxed", "boxed", "boxed", representation, "boxed", "boxed"],
								{ isGenerator, parameterCount: 3 },
								facts,
							);
							expect(source).toContain(`mal_ops_is_number(r${1 - position})`);
							expect(source).not.toContain(`mal_ops_is_number(r${position})`);
							expect(source).toContain("mal_vm_binary_op(");
							expect(source).toContain("MAL_THREW()");
							if (operator === "+" && (known & COMPILER_VALUE_KIND_STRING) !== 0)
								expect(source).toContain(`!mal_value_is_string(r${position})`);
							if (operator === "**") expect(source).toContain("mal_number_exponentiate(");
						}
		},
	);

	it.each(["<", "<=", ">", ">="] as const)(
		"keeps lexical String pairs outside full and resumable numeric %s branches",
		(operator) => {
			for (const isGenerator of [false, true]) {
				const instructions: Array<BytecodeInstruction> = [
					...(isGenerator ? [{ opcode: "GENERATOR_START" } as const] : []),
					{ opcode: "BINARY", dst: 2, left: 0, right: 1, operator },
					{ opcode: "RETURN", value: 2 },
				];
				const facts = new Array<InstructionFacts | undefined>(instructions.length);
				facts[instructions.length - 2] = {
					registers: [2, 0, 1],
					inputOffset: 1,
					inputKindMasks: [
						COMPILER_VALUE_KIND_TO_NUMBER_PRIMITIVE,
						COMPILER_VALUE_KIND_TO_NUMBER_PRIMITIVE,
					],
				};
				const source = emitInputContract(
					instructions,
					["boxed", "boxed", "boolean"],
					{ isGenerator, parameterCount: 2 },
					facts,
				);
				expect(source).toContain("!(mal_value_is_string(r0) && mal_value_is_string(r1))");
				expect(source).toContain("mal_ops_to_number(r0)");
				expect(source).toContain("mal_ops_to_number(r1)");
				expect(source).toContain("mal_vm_binary_op(");
			}
		},
	);

	it("uses non-nullish boxed facts for full and resumable coercibility guards", () => {
		for (const generator of [false, true]) {
			for (const kind of [
				COMPILER_VALUE_KIND_STRING |
					COMPILER_VALUE_KIND_SYMBOL |
					COMPILER_VALUE_KIND_OBJECT,
				COMPILER_VALUE_KIND_TOP,
				COMPILER_VALUE_KIND_NULLISH | COMPILER_VALUE_KIND_STRING,
			]) {
				const instructions: Array<BytecodeInstruction> = [
					...(generator ? [{ opcode: "GENERATOR_START" } as const] : []),
					{ opcode: "CREATE_STRING", dst: 0, stringIndex: 0 },
					{ opcode: "REQUIRE_COERCIBLE", src: 0 },
					{ opcode: "RETURN", value: 0 },
				];
				const facts = new Array<InstructionFacts | undefined>(instructions.length);
				facts[generator ? 2 : 1] = {
					registers: [0],
					inputOffset: 0,
					inputKindMasks: [kind],
					resultKindMasks: [],
				};
				const emitted = emitInputContract(
					instructions,
					["boxed"],
					{ isGenerator: generator },
					facts,
				);
				expect(emitted.includes("mal_vm_op_require_coercible(")).toBe(
					(kind & COMPILER_VALUE_KIND_NULLISH) !== 0,
				);
			}
		}
	});
	it("uses owned capture slots only while the activation environment is stable", () => {
		const instructions: Array<BytecodeInstruction> = [
			createsClosure,
			{ opcode: "CREATE_NUMBER", dst: 0, value: 7 },
			{ opcode: "STORE_CAPTURED", src: 0, ownerFunctionIndex: 0, index: 0 },
			{ opcode: "LOAD_CAPTURED", dst: 0, ownerFunctionIndex: 0, index: 0 },
			{ opcode: "RETURN", value: 0 },
		];
		const owned = emitInputContract(instructions, ["boxed", "boxed"], {
			capturedCount: 1,
		});
		expect(owned).not.toContain("mal_vm_load_captured(");
		expect(owned).not.toContain("mal_vm_store_captured(");
		expect(owned).toMatch(
			/mal_gc_write_barrier\(mal_env_slot_load\(env, 0\)\);[\s\S]*mal_env_slot_store\(env, 0, [^;]+\);[\s\S]*mal_gc_card\(&env->header,/,
		);
		for (const rebinding of [
			{ opcode: "ENV_PUSH", scopeId: -2, slotCount: 1 },
			{ opcode: "ENV_COPY", scopeId: -2, slotCount: 1 },
			{ opcode: "ENV_POP" },
			{ opcode: "WITH_ENTER", object: 0, functionIndex: 0, scopeIndex: 0, recordKind: 0 },
			{ opcode: "WITH_EXIT" },
		] satisfies Array<BytecodeInstruction>) {
			const fallback = emitInputContract(
				[rebinding, ...instructions],
				["boxed", "boxed"],
				{
					capturedCount: 1,
				},
			);
			expect(fallback, rebinding.opcode).toContain("mal_vm_load_captured(");
			expect(fallback, rebinding.opcode).toContain("mal_vm_store_captured(");
		}
	});

	it("omits only the generational card for scalar captured stores", () => {
		const stores: Array<{
			create: BytecodeInstruction;
			representation: VmRegisterRepresentation;
		}> = [
			{ create: { opcode: "CREATE_NUMBER", dst: 0, value: 7 }, representation: "int32" },
			{ create: { opcode: "CREATE_F64", dst: 0, value: 1.5 }, representation: "number" },
			{
				create: { opcode: "CREATE_BOOLEAN", dst: 0, value: true },
				representation: "boolean",
			},
		];
		for (const { create, representation } of stores) {
			const instructions: Array<BytecodeInstruction> = [
				createsClosure,
				create,
				{ opcode: "STORE_CAPTURED", src: 0, ownerFunctionIndex: 0, index: 0 },
				{ opcode: "RETURN", value: 0 },
			];
			const owned = emitInputContract(instructions, [representation, "boxed"], {
				capturedCount: 1,
			});
			expect(owned).toContain("mal_gc_write_barrier(mal_env_slot_load(env, 0));");
			expect(owned).toContain("mal_env_slot_store(env, 0, ");
			expect(owned).not.toContain("mal_gc_card(&env->header,");
			const rebound = emitInputContract(
				[{ opcode: "ENV_PUSH", scopeId: -2, slotCount: 1 }, ...instructions],
				[representation, "boxed"],
				{ capturedCount: 1 },
			);
			expect(rebound).toContain("mal_vm_store_captured_non_heap(");
		}
		const pointer = emitInputContract(
			[
				createsClosure,
				{ opcode: "CREATE_STRING", dst: 0, stringIndex: 0 },
				{ opcode: "STORE_CAPTURED", src: 0, ownerFunctionIndex: 0, index: 0 },
				{ opcode: "RETURN", value: 0 },
			],
			["string", "boxed"],
			{ capturedCount: 1 },
		);
		expect(pointer).toContain("mal_gc_card(&env->header,");
	});

	it("keeps a canonical string key's nullish check on the failing branch", () => {
		const instructions: Array<BytecodeInstruction> = [
			{ opcode: "CREATE_F64", dst: 0, value: 0 },
			{ opcode: "CREATE_STRING", dst: 1, stringIndex: 0 },
			{ opcode: "TO_PROPERTY_KEY", dst: 2, object: 0, key: 1 },
			{ opcode: "RETURN", value: 2 },
		];
		const proven = emitInputContract(instructions, ["number", "string", "boxed"]);
		expect(proven).not.toContain("mal_vm_op_to_property_key(");
		const guarded = emitInputContract(instructions, ["boxed", "string", "boxed"]);
		expect(guarded).toMatch(
			/if \(mal_value_is_nil\([^\n]+\)\) \{\s+[^\n]*mal_vm_op_to_property_key\([^\n]+\);\s+if \(MAL_THREW\(\)\)/,
		);
		const coercive = emitInputContract(instructions, ["boxed", "boxed", "boxed"]);
		expect(coercive).toContain("mal_vm_op_to_property_key(");
		expect(coercive).not.toContain("mal_value_is_nil(");
	});

	it("uses boxed key facts while retaining a possible nullish-base failure", () => {
		const instructions: Array<BytecodeInstruction> = [
			{ opcode: "CREATE_F64", dst: 0, value: 0 },
			{ opcode: "CREATE_STRING", dst: 1, stringIndex: 0 },
			{ opcode: "TO_PROPERTY_KEY", dst: 2, object: 0, key: 1 },
			{ opcode: "RETURN", value: 2 },
		];
		for (const key of [
			COMPILER_VALUE_KIND_STRING,
			COMPILER_VALUE_KIND_STRING | COMPILER_VALUE_KIND_SYMBOL,
		]) {
			for (const base of [COMPILER_VALUE_KIND_NUMBER, COMPILER_VALUE_KIND_TOP]) {
				const emitted = emitInputContract(instructions, ["boxed", "boxed", "boxed"], {}, [
					undefined,
					undefined,
					{
						registers: [2, 0, 1],
						inputOffset: 1,
						inputKindMasks: [base, key],
						resultKindMasks: [key],
					},
				]);
				expect(emitted.includes("mal_vm_op_to_property_key(")).toBe(
					base === COMPILER_VALUE_KIND_TOP,
				);
				expect(emitted.includes("if (mal_value_is_nil(")).toBe(
					base === COMPILER_VALUE_KIND_TOP,
				);
			}
		}
	});
	it("decodes a proven boxed Number before the indexed definition helper", () => {
		const emitted = emitInputContract(
			[
				{ opcode: "CREATE_ARRAY", dst: 0, length: 1 },
				{ opcode: "CREATE_NUMBER", dst: 1, value: 0 },
				{ opcode: "CREATE_NUMBER", dst: 2, value: 7 },
				{
					opcode: "DEFINE_PROPERTY",
					object: 0,
					key: 1,
					value: 2,
					enumerable: true,
					writable: true,
					configurable: true,
				},
				{ opcode: "RETURN", value: 0 },
			],
			["boxed", "boxed", "boxed"],
			{},
			[
				undefined,
				undefined,
				undefined,
				{
					registers: [0, 1, 2],
					inputOffset: 0,
					inputKindMasks: [
						COMPILER_VALUE_KIND_OBJECT,
						COMPILER_VALUE_KIND_NUMBER,
						COMPILER_VALUE_KIND_NUMBER,
					],
					resultKindMasks: [],
				},
			],
		);
		expect(emitted).toContain("mal_ops_number_as_f64(r1)");
		expect(emitted).not.toContain("mal_ops_is_number(r1)");
	});
	it("folds primitive guards and reads string length without borrowing boxed facts", () => {
		const instructions: Array<BytecodeInstruction> = [
			{ opcode: "CREATE_STRING", dst: 0, stringIndex: 0 },
			{ opcode: "REQUIRE_COERCIBLE", src: 0 },
			{ opcode: "IS_EMPTY", dst: 1, src: 0 },
			{ opcode: "GUARD_FUNCTION_INDEX", dst: 1, callee: 0, functionIndex: 0 },
			{ opcode: "UNARY", dst: 1, src: 0, operator: "!" },
			{ opcode: "RETURN", value: 1 },
		];
		const primitive = emitInputContract(instructions, ["string", "boolean"]);
		const boxed = emitInputContract(instructions, ["boxed", "boolean"]);
		const coroutine = emitInputContract(
			[{ opcode: "GENERATOR_START" }, ...instructions],
			["boxed", "boxed"],
			{ isGenerator: true },
		);
		for (const helper of [
			"mal_vm_op_require_coercible(",
			"mal_value_is_empty(",
			"mal_vm_callee_has_index(",
			"mal_value_is_truthy(",
		]) {
			expect(primitive).not.toContain(helper);
			expect(boxed).toContain(helper);
			expect(coroutine).toContain(helper);
		}
		expect(primitive).toContain("mal_string_length(");
	});
});

function mathCallSource(stable: boolean, binary: boolean): string {
	const { image } = inputFactsFixture();
	const fn: BytecodeFunction = {
		...image.runtime.functions[0]!,
		registerCount: 5,
		instructions: [
			{ opcode: "CREATE_F64", dst: 0, value: 1.5 },
			{ opcode: "CREATE_F64", dst: 1, value: -0 },
			{ opcode: "CREATE_UNDEFINED", dst: 2 },
			{ opcode: "CREATE_UNDEFINED", dst: 3 },
			{
				opcode: "CALL",
				dst: 4,
				callee: 2,
				thisValue: 3,
				arguments: binary ? [0, 1] : [0],
				argumentCount: binary ? 2 : 1,
			},
			{ opcode: "RETURN", value: 4 },
		],
	};
	const plan = createConservativeNativePlan([fn]).functions[0]!;
	const instructions = [...plan.instructions];
	instructions[4] = {
		kind: "call",
		guardedBuiltinCall: {
			operation: binary ? "Math.max" : "Math.floor",
			guard: {
				dependencies: stable
					? [{ kind: "world", fact: "primordials.locked" }]
					: [{ kind: "epoch", family: "watched-methods" }],
				obligations: ["fallback"],
			},
		},
	};
	const emitted = emitCompiledFunction(
		lowerNativeFunctionStorage({
			...plan,
			registerRepresentations: ["number", "number", "boxed", "boxed", "boxed"],
			instructions,
			gc: {
				safepoints: plan.gc.safepoints.map((point) => ({
					...point,
					rootRegisters: point.rootRegisters.filter((register) => register > 1),
					incomingRootRegisters: point.incomingRootRegisters.filter(
						(register) => register > 1,
					),
					outgoingRootRegisters: point.outgoingRootRegisters.filter(
						(register) => register > 1,
					),
				})),
			},
		}),
		0,
		"",
		false,
	);
	expect(emitted).not.toBeNull();
	return emitted!.source;
}

describe("boxed Math result identity admission", () => {
	it.each([false, true])(
		"keeps loaded-callee guards in locked and mutable worlds (binary: %s)",
		(binary) => {
			const guarded = mathCallSource(false, binary),
				stable = mathCallSource(true, binary);
			expect(guarded).toContain(
				binary
					? "mal_builtin_math_binary_callee_matches"
					: "mal_builtin_math_unary_callee_matches",
			);
			expect(guarded).toContain("mal_vm_call_cached");
			expect(stable).toContain(
				binary
					? "mal_builtin_math_binary_callee_matches"
					: "mal_builtin_math_unary_callee_matches",
			);
			expect(stable).toContain("mal_vm_call_cached");
			expect(stable).toContain("mal_gc_safepoint");
		},
	);
});
