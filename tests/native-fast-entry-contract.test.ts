import { describe, expect, it } from "vitest";
import { analyzeSourceAndRunSemanticAnalysis } from "../src/compiler/frontend/semantic-analysis.ts";
import { compileSemanticProgramToProgramImage } from "../src/compiler/pipeline/compile-core.ts";
import {
	COMPILER_VALUE_KIND_TOP,
	COMPILER_VALUE_KIND_NULLISH,
	COMPILER_VALUE_KIND_OBJECT,
	COMPILER_VALUE_KIND_SYMBOL,
	COMPILER_VALUE_KIND_NUMBER,
	COMPILER_VALUE_KIND_BOOLEAN,
	COMPILER_VALUE_KIND_STRING,
	COMPILER_VALUE_KIND_NUMERIC_PRIMITIVE,
	COMPILER_VALUE_KIND_TO_NUMBER_PRIMITIVE,
	COMPILER_VALUE_KIND_BIGINT,
	COMPILER_VALUE_KIND_NULL,
	COMPILER_VALUE_KIND_UNDEFINED,
} from "../src/compiler/shared/compiler-value-kinds.ts";
import type { InstructionFacts } from "../src/compiler/shared/instruction-facts.ts";
import {
	COMPILER_INT32_RANGE,
	COMPILER_UINT32_RANGE,
} from "../src/compiler/shared/integer-range.ts";
import { emitProgramImage } from "../src/compiler/target/emit-program-image.ts";
import { lowerNativeStorage } from "../src/compiler/target/lower-native-storage.ts";
import { analyzeNativeBodyFacts } from "../src/compiler/target/native-body-facts.ts";
import type { NativeControlFlowPlan } from "../src/compiler/target/native-control-flow.ts";
import { selectNativeStringComparisons } from "../src/compiler/target/native-string-comparisons.ts";
import { createConservativeNativePlan } from "../src/compiler/target/program-image.ts";
import type { NativeDirectEntryPlan } from "../src/compiler/target/program-image.ts";
import {
	nativeFastTryAbiKey,
	renderNativeFastEntry,
} from "../src/compiler/target/render-native-fast-entry.ts";
import type {
	NativeFastEntryInput,
	NativeFastTryAbi,
} from "../src/compiler/target/render-native-fast-entry.ts";
import type {
	BytecodeFunction,
	BytecodeInstruction,
} from "../src/compiler/target/runtime-image.ts";
import { inspectStaticValueFunction } from "./helpers/static-values.ts";

// Helpers that read without collecting, calling JavaScript, or throwing.
const NONCOLLECTING_HELPERS = new Set([
	"mal_vm_leaf_unobserved",
	"mal_vm_as_object",
	"mal_class_receiver",
	"mal_vm_try_has_private",
	"mal_vm_callee_has_index",
	"mal_vm_guard_semantic_epoch",
	"mal_object_leaf_field_load_shaped",
	"mal_vm_leaf_stack_available",
	"mal_vm_deferred_array_values_try_begin",
	"mal_value_is_array_object",
	"mal_value_to_array_object",
	"mal_vm_dense_number_storage",
	"mal_ops_loop_number_tag_limits",
	"mal_ops_try_number_as_f64_with_limits",
	"mal_vm_fixed_numeric_storage",
	"mal_vm_fixed_numeric_load",
	"mal_vm_try_numeric_typed_array_length",
	"mal_scalar_load_native_u64",
	"mal_scalar_f64_from_bits",
	"mal_value_is_undefined",
	"mal_value_is_object",
	"mal_value_is_null",
	"mal_value_is_boolean",
	"mal_value_is_string",
	"mal_value_is_bigint",
	"mal_value_to_bigint",
	"mal_bigint_compare",
	"mal_string_equals",
	"mal_string_compare",
	"mal_string_length",
	"mal_vm_property_leaf_try_load_static",
	"mal_vm_load_known_own_data",
	"mal_vm_property_try_load_length_static",
	"mal_vm_global_data_property_cached",
	"mal_ops_is_number",
	"mal_ops_number_as_f64",
	"mal_ops_to_number",
	"mal_number_exponentiate",
	"mal_number_remainder",
	"mal_ops_number_to_i32",
	"mal_ops_number_value_to_i32",
	"mal_ops_number_value",
	"mal_ops_strict_equal_boxed",
	"mal_ops_same_value",
	"mal_builtin_object_is_callee_matches",
	"mal_builtin_number_predicate_callee_matches",
	"mal_builtin_number_value_is_nan",
	"mal_builtin_number_value_is_finite",
	"mal_builtin_number_value_is_integer",
	"mal_builtin_number_value_is_safe_integer",
	"mal_builtin_math_unary_callee_matches",
	"mal_builtin_math_binary_callee_matches",
	"mal_number_min_max",
	"mal_number_round",
	"mal_number_sign",
	"mal_builtin_math_clz32_number",
	"mal_builtin_math_f16round_number",
	"mal_builtin_math_imul_number",
	"mal_builtin_math_pow_number",
	"mal_builtin_math_hypot_numbers",
	"mal_builtin_math_min_max_numbers",
	"mal_ops_strict_equal_string_constant",
	"mal_string_equals_constant_length",
	"mal_string_equals_constant",
	"mal_value_to_string",
	"mal_value_from_i32",
	"mal_value_is_int32",
	"mal_value_to_i32",
	"mal_value_from_string",
	"mal_value_new_boolean",
	"mal_value_to_boolean",
	"mal_value_leaf_truthiness",
	"mal_number_is_truthy",
	"mal_value_is_nil",
	"mal_value_is_nan",
	"mal_value_is_empty",
	"mal_vm_typeof_compare",
	"mal_vm_load_captured",
	"mal_vm_as_array",
	"mal_vm_array_leaf_get_index",
	"mal_vm_array_leaf_get_proven_index",
	"mal_vm_array_leaf_get_value_index",
	"mal_vm_string_try_get_index",
	"mal_vm_try_default_instanceof",
	"mal_leaf_in",
	"mal_leaf_to_number",
	"mal_leaf_project_i32",
	"mal_leaf_string_char_code_at",
]);

const template = compileSemanticProgramToProgramImage(
	analyzeSourceAndRunSemanticAnalysis(
		`"use strict"; globalThis.read = function read(node) { return node.id; };`,
		"/fast-entry.js",
	),
).runtime.functions.find((fn) => fn.parameterCount === 1)!;

function body(
	instructions: ReadonlyArray<BytecodeInstruction>,
	overrides: Partial<BytecodeFunction> = {},
): BytecodeFunction {
	return {
		...template,
		parameterCount: 2,
		registerCount: 6,
		capturedCount: 0,
		handlers: [],
		instructions: [...instructions],
		positions: instructions.map(() => 0),
		...overrides,
	};
}

const OWN_TRY = "mal_compiled_0_try";
const LENGTH_STRING_INDEX = 7;

describe("pure prefixes with a retained framed body", () => {
	it("projects a bitwise-only parameter once across successful fast returns", () => {
		const ops: Array<BytecodeInstruction> = [
			{ opcode: "BINARY", operator: "&", left: 0, right: 1, dst: 2 },
			{ opcode: "BINARY", operator: "^", left: 0, right: 2, dst: 3 },
			{ opcode: "RETURN", value: 3 },
		];
		const project = (instructions: Array<BytecodeInstruction>) =>
			fastEntry(body(instructions))!
				.join("\n")
				.match(/mal_leaf_project_i32\(&__fast_r0\)/g) ?? [];
		expect(project(ops)).toHaveLength(1);
		expect(
			project([
				{ opcode: "JUMP_IF", cond: 1, targetIp: 4 },
				...ops,
				{ opcode: "RETURN", value: 0 },
			]),
		).toHaveLength(0);
	});

	it("returns undefined from an empty body", () => {
		const lines = fastEntry(body([]));
		expect(lines).toBeDefined();
		expect(lines!.join("\n")).toContain(") return MAL_VALUE_UNDEFINED;");
		expect(unexpectedHelpers(lines!)).toEqual([]);
	});

	it("returns before a loop and restarts before entering it", () => {
		const lines = fastEntry(
			body([
				{ opcode: "JUMP_IF", cond: 0, targetIp: 2 },
				{ opcode: "RETURN", value: 1 },
				{ opcode: "JUMP", targetIp: 2 },
			]),
		);
		expect(lines).toBeDefined();
		expect(lines!.join("\n")).toContain("goto __full;");
		expect(lines!.join("\n")).toMatch(/F2:;\s+goto __full;/);
		expect(unexpectedHelpers(lines!)).toEqual([]);
	});

	it("declines a loop with no successful pure return", () => {
		expect(fastEntry(body([{ opcode: "JUMP", targetIp: 0 }]))).toBeUndefined();
	});

	it("uses the vector ABI for incoming count and constant argument reads", () => {
		const lines = fastEntry(
			body(
				[
					{ opcode: "LOAD_ARGUMENT_COUNT", dst: 2 },
					{ opcode: "CREATE_NUMBER", dst: 3, value: 2 },
					{ opcode: "LOAD_DYNAMIC_ARGUMENT", dst: 4, key: 3 },
					{ opcode: "RETURN", value: 4 },
				],
				{ needsArguments: true, argumentSnapshotCount: 1 },
			),
		);
		expect(lines).toBeDefined();
		expect(lines![0]).toContain("const MalValue *args, i32 arg_count");
		expect(lines!.join("\n")).toContain("arg_count > 2 ? args[2]");
		expect(unexpectedHelpers(lines!)).toEqual([]);
	});

	it("does not substitute an argument index whose definition a branch can bypass", () => {
		expect(
			fastEntry(
				body([
					{ opcode: "JUMP_IF", cond: 0, targetIp: 2 },
					{ opcode: "CREATE_NUMBER", dst: 2, value: 1 },
					{ opcode: "LOAD_DYNAMIC_ARGUMENT", dst: 3, key: 2 },
					{ opcode: "RETURN", value: 3 },
				]),
			),
		).toBeUndefined();
	});

	it("declines a general dynamic argument read", () => {
		expect(
			fastEntry(
				body([
					{ opcode: "LOAD_DYNAMIC_ARGUMENT", dst: 2, key: 0 },
					{ opcode: "RETURN", value: 2 },
				]),
			),
		).toBeUndefined();
	});
});

describe("frameless own-data reads", () => {
	it.each(["LOAD_PROPERTY_STATIC", "LOAD_PROPERTY_STATIC_KNOWN_OWN_SLOT"] as const)(
		"uses the presence proof without a collecting fallback for %s",
		(opcode) => {
			const read = {
				opcode,
				dst: 2,
				object: 0,
				stringIndex: 1,
				icIndex: 0,
				...(opcode === "LOAD_PROPERTY_STATIC_KNOWN_OWN_SLOT" ? { candidates: [] } : {}),
			} as BytecodeInstruction;
			const lines = fastEntry(
				body([read, { opcode: "RETURN", value: 2 }]),
				undefined,
				true,
				undefined,
				[],
				undefined,
				[{ kind: "known-own-data" }],
			);
			expect(lines).toBeDefined();
			const source = lines!.join("\n");
			expect(source).toContain("mal_vm_load_known_own_data(");
			expect(source).not.toContain("__fast_ic");
			expect(source).not.toContain("mal_vm_op_load_property");
			expect(unexpectedHelpers(lines!)).toEqual([]);
		},
	);
});

it.each([false, true])(
	"admits a noncollecting private data read with cached=%s",
	(cached) => {
		const fn = body([
			{
				opcode: "LOAD_PRIVATE",
				dst: 2,
				object: 0,
				key: 1,
				...(cached ? { cached: 3 } : {}),
			},
			{ opcode: "RETURN", value: 2 },
		]);
		const lines = fastEntry(fn, undefined, true, undefined, [], undefined, [
			{
				kind: "class-layout",
				site: { kind: "slot", candidates: [{ layout: 0, index: 1 }] },
			},
		])!;
		expect(lines).toBeDefined();
		expect(unexpectedHelpers(lines)).toEqual([]);
		expect(lines.join("\n")).toContain("MAL_CLASS_SLOT(");
		expect(lines.join("\n")).not.toContain("mal_vm_op_load_private(");
	},
);

it("admits private brand tests in a noncollecting entry", () => {
	const lines = fastEntry(
		body([
			{ opcode: "HAS_PRIVATE", dst: 2, object: 0, key: 1 },
			{ opcode: "RETURN", value: 2 },
		]),
	);
	expect(lines).toBeDefined();
	expect(unexpectedHelpers(lines!)).toEqual([]);
});

it("keeps function identity guards noncollecting inside a fast entry", () => {
	const lines = fastEntry(
		body([
			{ opcode: "GUARD_FUNCTION_INDEX", dst: 2, callee: 0, functionIndex: 7 },
			{ opcode: "RETURN", value: 2 },
		]),
	)!;
	expect(lines).toBeDefined();
	expect(unexpectedHelpers(lines)).toEqual([]);
	expect(lines.join("\n")).toContain("mal_vm_callee_has_index(vm, __fast_r0, 7)");
});

it.each([
	["a for-of", "for (const value of values) total += value;"],
	["an indexed", "for (let i = 0; i < values.length; i++) total += values[i];"],
])("runs %s sum loop in a fast entry that cannot collect", (_, loop) => {
	const image = lowerNativeStorage(
		compileSemanticProgramToProgramImage(
			analyzeSourceAndRunSemanticAnalysis(
				`"use strict"; const values = [1, 2]; function sum() { let total = 0; ${loop} return total; } globalThis.sum = sum;`,
				"/fast-loop.js",
			),
		),
	);
	const index = image.runtime.functions.findIndex(
		(fn) =>
			String.fromCharCode(
				...(image.runtime.stringConstants[fn.nameStringIndex] ?? []),
			) === "sum",
	);
	const entry = new RegExp(
		`bool mal_compiled_${index}_try\\([^\\n]+\\) \\{\\n([\\s\\S]*?)^\\}`,
		"m",
	).exec(emitProgramImage(image, { compiled: true }))?.[1];
	expect(entry).toContain("mal_vm_dense_number_storage(");
	expect(unexpectedHelpers([entry!])).toEqual([]);
});

describe("frameless C identifier hygiene", () => {
	it.each([32, 64])("keeps scalar typedefs visible with register %s", (register) => {
		const lines = fastEntry(
			body(
				[
					{ opcode: "CREATE_NUMBER", dst: register, value: 1.5 },
					{
						opcode: "CALL_KNOWN",
						operation: "Math.fround",
						thisValue: 0,
						arguments: [register],
						argumentCount: 1,
						dst: 2,
					},
					{ opcode: "RETURN", value: 2 },
				],
				{ registerCount: register + 1 },
			),
		);
		expect(lines).toBeDefined();
		expect(lines!.join("\n")).toContain("(f32)");
		const declaration = lines!.find((line) => /^\s+MalValue\s+/.test(line))!;
		expect(declaration).toBeDefined();
		const identifiers = declaration
			.replace(/^\s*MalValue\s+|;$/g, "")
			.split(",")
			.map((identifier) => identifier.trim());
		for (const type of ["f32", "f64", "i32", "u32"])
			expect(identifiers).not.toContain(type);
	});
});

describe("frameless noncoercing Number predicates", () => {
	it.each([
		"Number.isNaN",
		"Number.isFinite",
		"Number.isInteger",
		"Number.isSafeInteger",
	])("uses the input kind and interval independently in %s", (operation) => {
		for (const kind of [
			COMPILER_VALUE_KIND_TOP,
			COMPILER_VALUE_KIND_NUMBER,
			COMPILER_VALUE_KIND_OBJECT,
			COMPILER_VALUE_KIND_NUMBER | COMPILER_VALUE_KIND_STRING,
		]) {
			for (const range of kind === COMPILER_VALUE_KIND_NUMBER
				? [undefined, COMPILER_UINT32_RANGE]
				: [undefined]) {
				const lines = fastEntry(
					body([
						{
							opcode: "CALL_KNOWN",
							operation,
							thisValue: 1,
							arguments: [0],
							argumentCount: 1,
							dst: 2,
						},
						{ opcode: "RETURN", value: 2 },
					]),
					undefined,
					true,
					undefined,
					[
						{
							registers: [2, 1, 0],
							inputOffset: 1,
							inputKindMasks: [COMPILER_VALUE_KIND_TOP, kind],
							inputIntegerRanges: [undefined, range],
							resultKindMasks: [COMPILER_VALUE_KIND_BOOLEAN],
						},
					],
				);
				expect(lines).toBeDefined();
				const code = lines!.join("\n");
				expect(unexpectedHelpers(lines!)).toEqual([]);
				expect(code).not.toContain("mal_ops_to_number(");
				expect(code).not.toContain("!mal_ops_is_number(");
				if (range !== undefined || kind === COMPILER_VALUE_KIND_OBJECT) {
					expect(code).not.toMatch(
						/\b(?:isnan|isfinite|trunc|fabs|mal_builtin_number_value_\w+)\(/,
					);
					expect(code).toContain(
						`mal_value_new_boolean(${range !== undefined && operation !== "Number.isNaN"})`,
					);
				}
			}
		}
	});
	it("retains the mutable predicate's callee check even when its hit folds", () => {
		const lines = fastEntry(
			body([
				{
					opcode: "CALL",
					callee: 4,
					thisValue: 3,
					arguments: [0],
					argumentCount: 1,
					dst: 2,
				},
				{ opcode: "RETURN", value: 2 },
			]),
			undefined,
			true,
			undefined,
			[
				{
					registers: [2, 4, 3, 0],
					inputOffset: 1,
					inputKindMasks: [
						COMPILER_VALUE_KIND_TOP,
						COMPILER_VALUE_KIND_TOP,
						COMPILER_VALUE_KIND_OBJECT,
					],
					resultKindMasks: [COMPILER_VALUE_KIND_TOP],
				},
			],
			undefined,
			[
				{
					kind: "call",
					guardedBuiltinCall: {
						operation: "Number.isInteger",
						guard: {
							dependencies: [{ kind: "epoch", family: "watched-methods" }],
							obligations: ["fallback"],
						},
					},
				},
			],
		);
		expect(lines).toBeDefined();
		expect(lines!.join("\n")).toContain(
			"if (!mal_builtin_number_predicate_callee_matches(MAL_NUMBER_PREDICATE_IS_INTEGER, __fast_r4)) goto __full;",
		);
		expect(lines!.join("\n")).toContain("__fast_r2 = mal_value_new_boolean(false);");
		expect(unexpectedHelpers(lines!)).toEqual([]);
	});
});

describe("frameless numeric builtin kernels", () => {
	it.each([false, true])(
		"preserves bounded rounding without a frame, exported=%s",
		(exported) => {
			for (const operation of [
				"Math.floor",
				"Math.ceil",
				"Math.trunc",
				"Math.round",
			] as const) {
				for (const lowered of [false, true]) {
					const fn = body([
						lowered
							? { opcode: "MATH_UNARY_NUMBER", operation, src: 0, dst: 2 }
							: {
									opcode: "CALL_KNOWN",
									operation,
									thisValue: 1,
									arguments: [0],
									argumentCount: 1,
									dst: 2,
								},
						{ opcode: "RETURN", value: 2 },
					]);
					const lines = fastEntry(fn, undefined, exported, undefined, [
						{
							registers: lowered ? [2, 0] : [2, 1, 0],
							inputOffset: 1,
							inputKindMasks: lowered
								? [COMPILER_VALUE_KIND_NUMBER]
								: [COMPILER_VALUE_KIND_TOP, COMPILER_VALUE_KIND_NUMBER],
							inputIntegerRanges: lowered
								? [COMPILER_UINT32_RANGE]
								: [undefined, COMPILER_UINT32_RANGE],
							resultKindMasks: [COMPILER_VALUE_KIND_NUMBER],
							resultIntegerRanges: [COMPILER_UINT32_RANGE],
						},
					]);
					expect(lines).toBeDefined();
					expect(unexpectedHelpers(lines!)).toEqual([]);
					expect(lines!.join("\n")).not.toMatch(
						/\b(?:floor|ceil|trunc|mal_number_round)\(/,
					);
					expect(lines!.join("\n")).not.toContain("mal_ops_is_number(__fast_r0)");
				}
			}
		},
	);
	it("guards a mutable Math callee and only its unknown numeric operand", () => {
		const fn = body([
			{
				opcode: "CALL",
				callee: 4,
				thisValue: 3,
				arguments: [0, 1],
				argumentCount: 2,
				dst: 2,
			},
			{ opcode: "RETURN", value: 2 },
		]);
		const lines = fastEntry(
			fn,
			undefined,
			true,
			undefined,
			[
				{
					registers: [2, 4, 3, 0, 1],
					inputOffset: 1,
					inputKindMasks: [
						COMPILER_VALUE_KIND_TOP,
						COMPILER_VALUE_KIND_TOP,
						COMPILER_VALUE_KIND_NUMBER,
						COMPILER_VALUE_KIND_TOP,
					],
					resultKindMasks: [COMPILER_VALUE_KIND_TOP],
				},
			],
			undefined,
			[
				{
					kind: "call",
					guardedBuiltinCall: {
						operation: "Math.min",
						guard: {
							dependencies: [{ kind: "epoch", family: "watched-methods" }],
							obligations: ["fallback"],
						},
					},
				},
			],
		);
		expect(lines).toBeDefined();
		const code = lines!.join("\n");
		expect(code).toContain(
			"mal_builtin_math_binary_callee_matches(MAL_MATH_BINARY_MIN, __fast_r4)",
		);
		expect(code).toContain("!mal_ops_is_number(__fast_r1)");
		expect(code).not.toContain("!mal_ops_is_number(__fast_r0)");
		expect(code).toContain("mal_number_min_max(");
		expect(unexpectedHelpers(lines!)).toEqual([]);
	});
	it.each([
		["Math.sin", [0], "sin("],
		["Math.sign", [0], "mal_number_sign("],
		["Math.round", [0], "mal_number_round("],
		["Math.fround", [0], "(f32)"],
		["Math.clz32", [0], "mal_builtin_math_clz32_number("],
		["Math.f16round", [0], "mal_builtin_math_f16round_number("],
		["Math.imul", [0, 1], "mal_builtin_math_imul_number("],
		["Math.pow", [0, 1], "mal_builtin_math_pow_number("],
		["Math.atan2", [0, 1], "atan2("],
		["Math.hypot", [0, 1, 0], "mal_builtin_math_hypot_numbers("],
		["Math.max", [0, 1, 0], "mal_builtin_math_min_max_numbers("],
		["Math.min", [], "mal_builtin_math_min_max_numbers(nullptr, 0, false)"],
	] as const)("admits the noncollecting %s kernel", (operation, args, kernel) => {
		const lines = fastEntry(
			body([
				{
					opcode: "CALL_KNOWN",
					operation,
					arguments: [...args],
					argumentCount: args.length,
					thisValue: 1,
					dst: 2,
				},
				{ opcode: "RETURN", value: 2 },
			]),
		);
		expect(lines).toBeDefined();
		expect(lines!.join("\n")).toContain(kernel);
		expect(unexpectedHelpers(lines!)).toEqual([]);
	});
	it.each([
		COMPILER_VALUE_KIND_OBJECT,
		COMPILER_VALUE_KIND_BIGINT,
		COMPILER_VALUE_KIND_SYMBOL,
	])(
		"keeps observable or throwing coercion outside the frameless Math body for kind %s",
		(kind) => {
			expect(
				fastEntry(
					body([
						{
							opcode: "CALL_KNOWN",
							operation: "Math.round",
							arguments: [0],
							argumentCount: 1,
							thisValue: 1,
							dst: 2,
						},
						{ opcode: "RETURN", value: 2 },
					]),
					undefined,
					true,
					undefined,
					[
						{
							registers: [2, 1, 0],
							inputOffset: 1,
							inputKindMasks: [COMPILER_VALUE_KIND_TOP, kind],
							resultKindMasks: [COMPILER_VALUE_KIND_NUMBER],
						},
					],
				),
			).toBeUndefined();
		},
	);
	it("converts proved primitive inputs and supplies omitted Number arguments", () => {
		for (const kind of [
			COMPILER_VALUE_KIND_TO_NUMBER_PRIMITIVE,
			COMPILER_VALUE_KIND_STRING,
			COMPILER_VALUE_KIND_BOOLEAN,
			COMPILER_VALUE_KIND_NULL,
			COMPILER_VALUE_KIND_UNDEFINED,
		]) {
			const lines = fastEntry(
				body([
					{
						opcode: "CALL_KNOWN",
						operation: "Math.pow",
						arguments: [0],
						argumentCount: 1,
						thisValue: 1,
						dst: 2,
					},
					{ opcode: "RETURN", value: 2 },
				]),
				undefined,
				true,
				undefined,
				[
					{
						registers: [2, 1, 0],
						inputOffset: 1,
						inputKindMasks: [COMPILER_VALUE_KIND_TOP, kind],
						resultKindMasks: [COMPILER_VALUE_KIND_NUMBER],
					},
				],
			);
			expect(lines).toBeDefined();
			expect(lines!.join("\n")).toContain(", NAN)");
			expect(lines!.join("\n")).not.toContain("!mal_ops_is_number(__fast_r0)");
			expect(unexpectedHelpers(lines!)).toEqual([]);
		}
	});
	it("uses disjoint input ranges in lowered binary Math", () => {
		const lines = fastEntry(
			body([
				{
					opcode: "MATH_BINARY_NUMBER",
					operation: "Math.max",
					left: 0,
					right: 1,
					dst: 2,
				},
				{ opcode: "RETURN", value: 2 },
			]),
			undefined,
			true,
			undefined,
			[
				{
					registers: [2, 0, 1],
					inputOffset: 1,
					inputKindMasks: [COMPILER_VALUE_KIND_NUMBER, COMPILER_VALUE_KIND_NUMBER],
					inputIntegerRanges: [
						{ ...COMPILER_INT32_RANGE, maximum: -1 },
						{ ...COMPILER_INT32_RANGE, minimum: 0 },
					],
					resultKindMasks: [COMPILER_VALUE_KIND_NUMBER],
				},
			],
		);
		expect(lines).toBeDefined();
		expect(lines!.join("\n")).not.toContain("mal_number_min_max(");
		expect(unexpectedHelpers(lines!)).toEqual([]);
	});
	it.each([
		{ construct: true as const },
		{ argumentMode: "array-like" as const },
		{ specialized: "Object.is" as const },
	])("rejects constructing, unpacked or mismatched builtin calls %j", (attributes) => {
		expect(
			fastEntry(
				body([
					{
						opcode: "CALL_KNOWN",
						operation: "Math.round",
						arguments: [0],
						argumentCount: 1,
						thisValue: 1,
						dst: 2,
						...attributes,
					},
					{ opcode: "RETURN", value: 2 },
				]),
			),
		).toBeUndefined();
	});
	it.each(["Math.random", "Math.sumPrecise"])(
		"rejects an effectful %s kernel",
		(operation) => {
			expect(
				fastEntry(
					body([
						{
							opcode: "CALL_KNOWN",
							operation,
							arguments: [0],
							argumentCount: 1,
							thisValue: 1,
							dst: 2,
						},
						{ opcode: "RETURN", value: 2 },
					]),
				),
			).toBeUndefined();
		},
	);
	it("ignores already evaluated extra arguments without coercing them", () => {
		const lines = fastEntry(
			body([
				{
					opcode: "CALL_KNOWN",
					operation: "Math.round",
					arguments: [0, 1],
					argumentCount: 2,
					thisValue: 1,
					dst: 2,
				},
				{ opcode: "RETURN", value: 2 },
			]),
			undefined,
			true,
			undefined,
			[
				{
					registers: [2, 1, 0, 1],
					inputOffset: 1,
					inputKindMasks: [
						COMPILER_VALUE_KIND_OBJECT,
						COMPILER_VALUE_KIND_NUMBER,
						COMPILER_VALUE_KIND_OBJECT,
					],
					resultKindMasks: [COMPILER_VALUE_KIND_NUMBER],
				},
			],
		);
		expect(lines).toBeDefined();
		expect(lines!.join("\n")).not.toContain("mal_ops_to_number(__fast_r1)");
		expect(unexpectedHelpers(lines!)).toEqual([]);
	});
});

it.each([
	COMPILER_VALUE_KIND_NUMBER,
	COMPILER_VALUE_KIND_BOOLEAN,
	COMPILER_VALUE_KIND_STRING,
	COMPILER_VALUE_KIND_BIGINT,
	COMPILER_VALUE_KIND_OBJECT,
	COMPILER_VALUE_KIND_SYMBOL,
	COMPILER_VALUE_KIND_NULL,
	COMPILER_VALUE_KIND_UNDEFINED,
	COMPILER_VALUE_KIND_BOOLEAN | COMPILER_VALUE_KIND_NULL | COMPILER_VALUE_KIND_OBJECT,
])("uses a partial kind %s without collecting in equality entries", (kind) => {
	for (const sameValue of [false, true])
		for (const reverse of [false, true])
			for (const exported of [false, true]) {
				const left = reverse ? 1 : 0,
					right = reverse ? 0 : 1;
				const fn = body([
					sameValue
						? {
								opcode: "CALL_KNOWN",
								operation: "Object.is",
								thisValue: 0,
								arguments: [left, right],
								argumentCount: 2,
								dst: 2,
							}
						: { opcode: "BINARY", operator: "===", left, right, dst: 2 },
					{ opcode: "RETURN", value: 2 },
				]);
				const lines = fastEntry(fn, undefined, exported, undefined, [
					{
						registers: [2, 0, 1],
						inputOffset: 1,
						inputKindMasks: [kind, COMPILER_VALUE_KIND_TOP],
						resultKindMasks: [COMPILER_VALUE_KIND_BOOLEAN],
					},
				])!;
				expect(lines).toBeDefined();
				expect(unexpectedHelpers(lines)).toEqual([]);
				expect(lines.join("\n")).not.toContain("mal_ops_same_value(");
				expect(lines.join("\n")).not.toContain("mal_ops_strict_equal_boxed(");
				if (kind === COMPILER_VALUE_KIND_STRING) {
					expect(lines.join("\n")).toContain("mal_value_is_string(__fast_r1)");
					expect(lines.join("\n")).not.toContain("mal_value_is_string(__fast_r0)");
				}
			}
});

it.each([false, true])(
	"uses a partial range in frameless SameValue, exported=%s",
	(exported) => {
		const fn = body([
			{
				opcode: "CALL_KNOWN",
				operation: "Object.is",
				thisValue: 0,
				argumentCount: 2,
				arguments: [0, 1],
				dst: 2,
			},
			{ opcode: "RETURN", value: 2 },
		]);
		const lines = fastEntry(fn, undefined, exported, undefined, [
			{
				registers: [2, 0, 1],
				inputOffset: 1,
				resultKindMasks: [COMPILER_VALUE_KIND_BOOLEAN],
				inputKindMasks: [COMPILER_VALUE_KIND_NUMBER, COMPILER_VALUE_KIND_NUMBER],
				inputIntegerRanges: [{ ...COMPILER_UINT32_RANGE, minimum: 1 }, undefined],
			},
		])!;
		expect(lines).toBeDefined();
		expect(unexpectedHelpers(lines)).toEqual([]);
		expect(lines.join("\n")).not.toContain("isnan(");
		expect(lines.join("\n")).not.toContain("signbit(");
	},
);

it.each([false, true])(
	"guards SameValue before a frameless hit, exported=%s",
	(exported) => {
		const fn = body([
			{
				opcode: "CALL",
				callee: 1,
				thisValue: 0,
				argumentCount: 2,
				arguments: [0, 0],
				dst: 2,
			},
			{ opcode: "RETURN", value: 2 },
		]);
		const lines = fastEntry(fn, undefined, exported, undefined, [], undefined, [
			{
				kind: "call",
				guardedBuiltinCall: {
					operation: "Object.is",
					guard: {
						dependencies: [{ kind: "epoch", family: "watched-methods" }],
						obligations: ["fallback"],
					},
				},
			},
		]);
		expect(lines).toBeDefined();
		expect(unexpectedHelpers(lines!)).toEqual([]);
		expect(lines!.join("\n")).toContain(
			"if (!mal_builtin_object_is_callee_matches(__fast_r1)) goto __full;",
		);
		expect(lines!.join("\n")).toContain("__fast_r2 = mal_value_new_boolean(true);");
	},
);

it.each([undefined, "Object.is"] as const)(
	"compares boxed SameValue without a frame with specialization %s",
	(specialized) => {
		for (const exported of [false, true]) {
			const fn = body([
				{
					opcode: "CALL_KNOWN",
					operation: "Object.is",
					specialized,
					thisValue: 0,
					argumentCount: 2,
					arguments: [0, 1],
					dst: 2,
				},
				{ opcode: "RETURN", value: 2 },
			]);
			const lines = fastEntry(fn, undefined, exported)!;
			expect(lines).toBeDefined();
			expect(unexpectedHelpers(lines)).toEqual([]);
			expect(lines.join("\n")).toContain("mal_ops_same_value(__fast_r0, __fast_r1)");
		}
	},
);

it.each(["===", "!==", "==", "!="] as const)(
	"tests NaN without coercion for frameless reflexive %s",
	(operator) => {
		const fn = body([
			{ opcode: "BINARY", operator, left: 0, right: 0, dst: 2 },
			{ opcode: "RETURN", value: 2 },
		]);
		for (const exported of [false, true]) {
			const lines = fastEntry(fn, undefined, exported)!;
			expect(lines).toBeDefined();
			expect(unexpectedHelpers(lines)).toEqual([]);
			expect(lines.join("\n")).toContain("mal_value_is_nan(__fast_r0)");
			expect(lines.join("\n")).not.toContain("mal_ops_is_number(__fast_r0)");
		}
	},
);

it.each([
	[
		{ ...COMPILER_UINT32_RANGE, maximum: 255 },
		{ ...COMPILER_UINT32_RANGE, minimum: 1, maximum: 256 },
		true,
	],
	[COMPILER_UINT32_RANGE, { ...COMPILER_UINT32_RANGE, minimum: 1 }, true],
	[COMPILER_INT32_RANGE, { ...COMPILER_UINT32_RANGE, minimum: 1 }, false],
	[COMPILER_UINT32_RANGE, COMPILER_UINT32_RANGE, false],
	[
		{ ...COMPILER_UINT32_RANGE, maximum: 8589934591 },
		{ ...COMPILER_UINT32_RANGE, minimum: 1 },
		false,
	],
	[undefined, { ...COMPILER_UINT32_RANGE, minimum: 1 }, false],
	[COMPILER_UINT32_RANGE, undefined, false],
] as const)(
	"uses the shared unsigned remainder domain in frameless entries: %j, %j",
	(left, right, direct) => {
		const fn = body([
			{ opcode: "BINARY", dst: 2, left: 0, right: 1, operator: "%" },
			{ opcode: "RETURN", value: 2 },
		]);
		for (const exported of [false, true]) {
			const lines = fastEntry(fn, undefined, exported, undefined, [
				{
					registers: [2, 0, 1],
					inputOffset: 1,
					inputKindMasks: [COMPILER_VALUE_KIND_NUMBER, COMPILER_VALUE_KIND_NUMBER],
					resultKindMasks: [COMPILER_VALUE_KIND_NUMBER],
					inputIntegerRanges: [left, right],
				},
			]);
			expect(lines).toBeDefined();
			expect(unexpectedHelpers(lines!)).toEqual([]);
			const c = lines!.join("\n");
			expect(c.includes("% (u32)")).toBe(direct);
			expect(c.includes("mal_number_remainder(")).toBe(!direct);
			expect(c).not.toContain("fmod(");
		}
	},
);

it("uses Number and nonnegative integer proofs in frameless indexed reads", () => {
	const fn = body([
		{ opcode: "LOAD_PROPERTY", object: 0, key: 1, dst: 2, icIndex: 0 },
		{ opcode: "RETURN", value: 2 },
	]);
	for (const range of [
		undefined,
		COMPILER_INT32_RANGE,
		{ ...COMPILER_INT32_RANGE, minimum: 0 },
	]) {
		const lines = fastEntry(fn, () => undefined, false, undefined, [
			{
				registers: [2, 0, 1],
				inputOffset: 1,
				inputKindMasks: [COMPILER_VALUE_KIND_OBJECT, COMPILER_VALUE_KIND_NUMBER],
				resultKindMasks: [COMPILER_VALUE_KIND_TOP],
				inputIntegerRanges: [undefined, range],
			},
		])!;
		expect(lines).toBeDefined();
		expect(unexpectedHelpers(lines)).toEqual([]);
		const c = lines.join("\n");
		expect(c).not.toContain("mal_ops_is_number(__fast_r1)");
		expect(c.includes("mal_vm_array_leaf_get_proven_index(")).toBe(range !== undefined);
		expect(c.includes("< 0")).toBe(range !== undefined && range.minimum < 0);
	}
});

it("transports an index as an Int32 only after guarding the canonical arguments", () => {
	const lines = fastEntry(
		body([
			{ opcode: "LOAD_PROPERTY", object: 0, key: 1, dst: 2, icIndex: 0 },
			{ opcode: "RETURN", value: 2 },
		]),
	)!;
	const source = lines.join("\n");
	expect(source).toContain("i32 __fast_p1");
	expect(source).toContain("arg_count > 1 && mal_value_is_int32(args[1])");
	expect(source).toContain("mal_value_to_i32(args[1])");
	expect(source).toContain("mal_vm_array_leaf_get_proven_index");
	expect(unexpectedHelpers(lines)).toEqual([]);
});

it("keeps an overwritten index parameter boxed", () => {
	const lines = fastEntry(
		body([
			{ opcode: "MOVE", src: 0, dst: 1 },
			{ opcode: "LOAD_PROPERTY", object: 0, key: 1, dst: 2, icIndex: 0 },
			{ opcode: "RETURN", value: 2 },
		]),
	)!;
	expect(lines.join("\n")).not.toContain("i32 __fast_p1");
});

it("keeps a bypassable index parameter boxed", () => {
	const lines = fastEntry(
		body([
			{ opcode: "JUMP_IF", cond: 0, targetIp: 2 },
			{ opcode: "RETURN", value: 1 },
			{ opcode: "LOAD_PROPERTY", object: 0, key: 1, dst: 2, icIndex: 0 },
			{ opcode: "RETURN", value: 2 },
		]),
	)!;
	expect(lines.join("\n")).not.toContain("i32 __fast_p1");
});

it("passes small boxed entries directly while adapting missing canonical arguments", () => {
	const source = fastEntry(
		body([
			{ opcode: "BINARY", dst: 2, left: 0, right: 1, operator: "===" },
			{ opcode: "RETURN", value: 2 },
		]),
	)!.join("\n");
	expect(source).toContain(
		"bool mal_compiled_0_try(MalVm *vm, MalValue __fast_p0, MalValue __fast_p1, MalValue *out)",
	);
	expect(source).toContain("__fast_r0 = __fast_p0;");
	expect(source).toContain("__fast_r1 = __fast_p1;");
	expect(source).toContain(
		"mal_compiled_0_try(vm, (arg_count > 0 ? args[0] : MAL_VALUE_UNDEFINED), (arg_count > 1 ? args[1] : MAL_VALUE_UNDEFINED), &__fast_result)",
	);
});

it.each([false, true])(
	"keeps result storage for a partial undefined bailout unless its allocating return is dead=%s",
	(dead) => {
		const source = fastEntry(
			body([
				{ opcode: "JUMP_IF", cond: 0, targetIp: 3 },
				{ opcode: "CREATE_ARRAY", dst: 3, length: 0 },
				{ opcode: "RETURN", value: 3 },
				{ opcode: "CREATE_UNDEFINED", dst: 2 },
				{ opcode: "RETURN", value: 2 },
			]),
			undefined,
			true,
			dead
				? { branches: [{ instructionIp: 0, targetIp: 3 }], unreachableIps: [1, 2] }
				: undefined,
			[
				undefined,
				undefined,
				undefined,
				undefined,
				{
					registers: [2],
					inputOffset: 0,
					inputKindMasks: [COMPILER_VALUE_KIND_UNDEFINED],
				},
			],
		)!.join("\n");
		expect(source.includes("MalValue *out")).toBe(!dead);
		if (dead) expect(source).toContain(")) return MAL_VALUE_UNDEFINED;");
		else expect(source).toContain("&__fast_result)) return __fast_result;");
		expect(source).toContain("return read_full(vm,");
	},
);

it.each([false, true])(
	"omits undefined storage for a cold miss only when it rejoins an admitted return=%s",
	(rejoins) => {
		const source = fastEntry(
			body([
				{ opcode: "CREATE_UNDEFINED", dst: 2 },
				{ opcode: "JUMP_IF", cond: 0, targetIp: 3 },
				{ opcode: "RETURN", value: 2 },
				{
					opcode: "STORE_PROPERTY_STATIC",
					object: 0,
					value: 1,
					stringIndex: 0,
					icIndex: 0,
				},
				rejoins ? { opcode: "JUMP", targetIp: 2 } : { opcode: "RETURN", value: 2 },
			]),
			undefined,
			true,
			undefined,
			[
				undefined,
				undefined,
				{
					registers: [2],
					inputOffset: 0,
					inputKindMasks: [COMPILER_VALUE_KIND_UNDEFINED],
				},
				undefined,
				{
					registers: [2],
					inputOffset: 0,
					inputKindMasks: [COMPILER_VALUE_KIND_UNDEFINED],
				},
			],
		)!.join("\n");
		expect(source.includes("MalValue *out")).toBe(!rejoins);
	},
);

it("reconstructs an unchanged argument including an omitted argument", () => {
	const source = fastEntry(body([{ opcode: "RETURN", value: 1 }]))!.join("\n");
	expect(source).not.toContain("MalValue *out");
	expect(source).toContain(")) return (arg_count > 1 ? args[1] : MAL_VALUE_UNDEFINED);");
});

it.each<[string, ReadonlyArray<BytecodeInstruction>]>([
	[
		"a written parameter",
		[
			{ opcode: "CREATE_NUMBER", dst: 0, value: 7 },
			{ opcode: "RETURN", value: 0 },
		],
	],
	[
		"different returned parameters",
		[
			{ opcode: "JUMP_IF", cond: 0, targetIp: 2 },
			{ opcode: "RETURN", value: 0 },
			{ opcode: "RETURN", value: 1 },
		],
	],
	[
		"normal fallthrough",
		[
			{ opcode: "JUMP_IF", cond: 0, targetIp: 2 },
			{ opcode: "RETURN", value: 0 },
		],
	],
])("retains result storage for %s", (_name, instructions) => {
	expect(fastEntry(body(instructions))!.join("\n")).toContain("MalValue *out");
});

it("changes the result ABI when an admitted call writes the returned parameter", () => {
	const fn = body([
		{ opcode: "JUMP_IF", cond: 0, targetIp: 3 },
		{
			opcode: "CALL",
			dst: 0,
			callee: 1,
			thisValue: -1,
			argumentCount: 0,
			arguments: [],
		},
		{ opcode: "RETURN", value: 0 },
		{ opcode: "RETURN", value: 0 },
	]);
	expect(fastEntry(fn)!.join("\n")).not.toContain("MalValue *out");
	expect(fastEntry(fn, () => "mal_compiled_7_try")!.join("\n")).toContain(
		"MalValue *out",
	);
});

it("retains the captured mapping function offered to a host even with a proven direct target", () => {
	const fn = body(
		[
			{ opcode: "LOAD_CAPTURED", dst: 3, ownerFunctionIndex: 7, index: 4 },
			{
				opcode: "CALL",
				dst: 4,
				callee: 3,
				thisValue: -1,
				argumentCount: 1,
				arguments: [0],
			},
			{
				opcode: "CALL",
				dst: 5,
				callee: 1,
				thisValue: -1,
				argumentCount: 1,
				arguments: [4],
			},
			{
				opcode: "CALL",
				dst: 6,
				callee: 2,
				thisValue: -1,
				argumentCount: 0,
				arguments: [],
			},
			{ opcode: "CREATE_UNDEFINED", dst: 7 },
			{ opcode: "RETURN", value: 7 },
		],
		{ parameterCount: 3, registerCount: 8 },
	);
	const input = fastEntryInput(fn);
	const captures: Array<[number, number]> = [];
	const entry = renderNativeFastEntry({
		...input,
		instructions: [undefined, { kind: "call", directFunctionIndex: 8 }],
		calleeTry: (ip) =>
			ip === 1
				? {
						symbol: "mal_compiled_8_try",
						abi: { result: { kind: "boxed" }, omitEnvironment: true },
						environment: "nullptr",
						readsCallee: false,
						readsCaptures: false,
					}
				: undefined,
		// Feasibility probes also ask for bindings. Only the emitted body owes the host a callee.
		onProbeReachability: () => {
			captures.length = 0;
		},
		capturedLoad: (owner, slot) => {
			captures.push([owner, slot]);
			return input.capturedLoad(owner, slot);
		},
	});
	expect(entry).toBeDefined();
	expect(captures).toContainEqual([7, 4]);
});

it("keys every fast ABI component independently of descriptor allocation", () => {
	const abis: ReadonlyArray<NativeFastTryAbi | undefined> = [
		undefined,
		{ result: { kind: "boxed" } },
		{ parameters: [], result: { kind: "boxed" } },
		{ parameters: ["unused"], result: { kind: "boxed" } },
		{ result: { kind: "boxed" }, omitReceiver: true },
		{ result: { kind: "boxed" }, omitEnvironment: true },
		{ result: { kind: "boxed" }, omitReceiver: true, omitEnvironment: true },
		{ result: { kind: "undefined" } },
		{ result: { kind: "parameter", index: 0 } },
		{ result: { kind: "parameter", index: 1 } },
		{ parameters: ["boxed"], result: { kind: "parameter", index: 0 } },
		{ parameters: ["i32"], result: { kind: "parameter", index: 0 } },
	];
	expect(new Set(abis.map(nativeFastTryAbiKey)).size).toBe(abis.length);
	for (const abi of abis) {
		if (abi === undefined) continue;
		const clone: NativeFastTryAbi = {
			parameters: abi.parameters === undefined ? undefined : [...abi.parameters],
			result: { ...abi.result },
			omitReceiver: abi.omitReceiver,
			omitEnvironment: abi.omitEnvironment,
		};
		expect(nativeFastTryAbiKey(clone)).toBe(nativeFastTryAbiKey(abi));
	}
});

it.each([
	COMPILER_VALUE_KIND_TOP,
	COMPILER_VALUE_KIND_NULLISH,
	COMPILER_VALUE_KIND_OBJECT | COMPILER_VALUE_KIND_SYMBOL,
])("admits a noncollecting coercibility guard for boxed kinds %i", (kind) => {
	const fn = body([
		{ opcode: "REQUIRE_COERCIBLE", src: 0 },
		{ opcode: "CREATE_NUMBER", dst: 2, value: 7 },
		{ opcode: "RETURN", value: 2 },
	]);
	const lines = fastEntry(fn, () => undefined, true, undefined, [
		{ registers: [0], inputOffset: 0, inputKindMasks: [kind], resultKindMasks: [] },
	]);
	if (kind === COMPILER_VALUE_KIND_NULLISH) {
		expect(lines).toBeUndefined();
		return;
	}
	expect(lines).toBeDefined();
	expect(unexpectedHelpers(lines!)).toEqual([]);
	expect(lines!.join("\n").includes("mal_value_is_nil(__fast_r0)")).toBe(
		kind === COMPILER_VALUE_KIND_TOP,
	);
});

/** Runtime helpers a fast body calls beyond the non-collecting ones and its own fast path. */
function unexpectedHelpers(lines: ReadonlyArray<string>): ReadonlyArray<string> {
	const helpers = new Set(
		[...lines.join("\n").matchAll(/\b(mal_[a-z0-9_]+)\(/g)].map((match) => match[1]!),
	);
	return [...helpers]
		.filter((helper) => helper !== OWN_TRY && !NONCOLLECTING_HELPERS.has(helper))
		.sort();
}

function fastEntry(
	...args: Parameters<typeof fastEntryInput>
): ReadonlyArray<string> | undefined {
	return renderNativeFastEntry(fastEntryInput(...args));
}

function fastEntryInput(
	fn: BytecodeFunction,
	calleeTry: (ip: number) =>
		| string
		| {
				readonly symbol: string;
				readonly abi: NativeFastTryAbi;
				readonly guard?: string;
		  }
		| undefined = () => undefined,
	exported = true,
	controlFlow?: NativeControlFlowPlan,
	facts: ReadonlyArray<InstructionFacts | undefined> = [],
	directEntry?: NativeDirectEntryPlan,
	instructions: Parameters<typeof renderNativeFastEntry>[0]["instructions"] = [],
	prologue: ReadonlyArray<string> = [],
): NativeFastEntryInput {
	return {
		controlFlow,
		classLayouts: true,
		elidedPureIps: [],
		stringComparisons: selectNativeStringComparisons(
			createConservativeNativePlan([fn], []).functions[0]!,
			analyzeNativeBodyFacts(fn),
			{ controlFlow, elided: new Set(), stringLength: () => 4 },
		),
		fn,
		facts,
		instructions,
		directEntry,
		specialized: false,
		trySymbol: exported ? OWN_TRY : undefined,
		calleeTry: (ip, callee) => {
			const entry = calleeTry(ip);
			return entry === undefined
				? undefined
				: {
						...(typeof entry === "string"
							? { symbol: entry, abi: { result: { kind: "boxed" as const } } }
							: entry),
						environment: `mal_value_to_function_object(${callee})->creation_env`,
						readsCallee: true,
						readsCaptures: false,
					};
		},
		signature: directEntry
			? "f64 read(MalVm *vm, MalValue this_value, bool p0, MalEnv *env, MalValue callee) {"
			: "MalValue read(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalEnv *env, MalValue callee, void *entry_state) {",
		fullSymbol: "read_full",
		fullArguments: directEntry
			? ["vm", "this_value", "p0", "env", "callee"]
			: [
					"vm",
					"this_value",
					"args",
					"arg_count",
					"new_target",
					"env",
					"callee",
					"entry_state",
				],
		prologue,
		functionIndex: "0",
		functionTargetIndex: String,
		globalIndex: (index) => String(index),
		stringIndex: (index) => String(index),
		stringValue: (index) => `string_${index}`,
		lengthProperty: (index) => index === LENGTH_STRING_INDEX,
		capturePrologue: [],
		capturedLoad: (owner, index) => `mal_vm_load_captured(env, ${owner}, ${index})`,
		f64Literal: String,
	};
}

type BinaryOperator = Extract<BytecodeInstruction, { opcode: "BINARY" }>["operator"];

function binaryEntry(operator: BinaryOperator, masks: ReadonlyArray<number>) {
	return fastEntry(
		body([
			{ opcode: "BINARY", dst: 2, left: 0, right: 1, operator },
			{ opcode: "RETURN", value: 2 },
		]),
		undefined,
		true,
		undefined,
		[{ inputKindMasks: masks, resultKindMasks: [COMPILER_VALUE_KIND_TOP] }],
	);
}

const loadCompareReturn: ReadonlyArray<BytecodeInstruction> = [
	{ opcode: "LOAD_PROPERTY_STATIC", dst: 2, object: 0, stringIndex: 0, icIndex: 0 },
	{ opcode: "BINARY", dst: 3, left: 2, right: 1, operator: "===" },
	{ opcode: "JUMP_IF", cond: 3, targetIp: 6 },
	{ opcode: "LOAD_PROPERTY", dst: 4, object: 2, key: 1, icIndex: 1 },
	{ opcode: "BINARY", dst: 4, left: 4, right: 1, operator: "<" },
	{ opcode: "RETURN", value: 4 },
	{ opcode: "RETURN", value: 3 },
];

describe("native fast entries", () => {
	it("uses source operand unions for addition and relational fast paths independently of their fallback effects", () => {
		for (const operator of ["+", "<="] as const) {
			const out = inspectStaticValueFunction(
				`function choose(first,second,value){const left=first?(value?true:null):'2';const right=second?+value:'11';return left ${operator} right;}globalThis.choose=choose;`,
				"choose",
			);
			const ip = out.native.body.instructions.findIndex(
				(op) => op.opcode === "BINARY" && op.operator === operator,
			);
			expect(out.native.facts![ip]!.inputKindMasks).toEqual([
				COMPILER_VALUE_KIND_BOOLEAN |
					COMPILER_VALUE_KIND_NULL |
					COMPILER_VALUE_KIND_STRING,
				COMPILER_VALUE_KIND_NUMBER | COMPILER_VALUE_KIND_STRING,
			]);
			expect(out.c.trySymbol).toBeDefined();
			if (operator === "+")
				expect(out.native.gc.safepoints.some((point) => point.instructionIp === ip)).toBe(
					true,
				);
			expect(out.c.source).toContain("mal_value_is_string(__fast_r");
			if (operator === "<=") expect(out.c.source).toContain("mal_ops_to_number(");
		}
	});

	it("restarts before an unsupported branch and prunes its reads, writes and cycles", () => {
		const fn = body(
			[
				{ opcode: "JUMP_IF", cond: 0, targetIp: 5 },
				{
					opcode: "CALL",
					dst: 3,
					callee: 1,
					thisValue: -1,
					argumentCount: 0,
					arguments: [],
				},
				{
					opcode: "LOAD_PROPERTY_STATIC",
					dst: 200,
					object: 1,
					stringIndex: 0,
					icIndex: 0,
				},
				{ opcode: "LOAD_CAPTURED", dst: 201, ownerFunctionIndex: 0, index: 0 },
				{ opcode: "JUMP", targetIp: 2 },
				{ opcode: "RETURN", value: 1 },
			],
			{ registerCount: 202 },
		);
		const lines = fastEntry(fn)!;
		expect(lines).toBeDefined();
		expect(unexpectedHelpers(lines)).toEqual([]);
		const c = lines.join("\n");
		expect(c).toContain(
			"const i32 __truth_0 = mal_value_leaf_truthiness(__fast_r0); if (__truth_0 < 0) goto __full; if (__truth_0 > 0) goto F5;",
		);
		expect(c).not.toContain("__fast_r200");
		expect(c).not.toContain("__fast_r201");
		expect(c).not.toContain("__fast_ic");
		expect(c).toContain(
			"return read_full(vm, this_value, args, arg_count, new_target, env, callee, entry_state);",
		);
	});

	it("does not borrow register definitions that follow a restart", () => {
		const c = fastEntry(
			body([
				{ opcode: "JUMP_IF", cond: 0, targetIp: 4 },
				{
					opcode: "CALL",
					dst: 3,
					callee: 1,
					thisValue: -1,
					argumentCount: 0,
					arguments: [],
				},
				{ opcode: "CREATE_NUMBER", dst: 2, value: 99 },
				{ opcode: "JUMP", targetIp: 4 },
				{ opcode: "BINARY", dst: 3, left: 2, right: 1, operator: "+" },
				{ opcode: "RETURN", value: 3 },
			]),
		)!.join("\n");
		expect(c).toContain("__fast_r2 = MAL_VALUE_UNDEFINED;");
		expect(c).toMatch(/__fast_r3 = [^;]*\b__fast_r2\b/);
		expect(c).not.toContain("99");
	});

	it("keeps a sibling return when facts rule out a numeric indexed read", () => {
		const fn = body([
			{ opcode: "JUMP_IF", cond: 0, targetIp: 3 },
			{ opcode: "LOAD_PROPERTY", dst: 2, object: 1, key: 0, icIndex: 0 },
			{ opcode: "RETURN", value: 2 },
			{ opcode: "RETURN", value: 1 },
		]);
		const c = fastEntry(fn, undefined, true, undefined, [
			undefined,
			{
				registers: [2, 1, 0],
				inputOffset: 1,
				inputKindMasks: [COMPILER_VALUE_KIND_OBJECT, COMPILER_VALUE_KIND_SYMBOL],
				resultKindMasks: [COMPILER_VALUE_KIND_TOP],
			},
		])!.join("\n");
		expect(c).not.toContain("mal_vm_array_leaf_get");
		expect(c).not.toContain("__fast_r2");
		expect(c).toContain("F3:;");
	});

	it.each(["-", "+", "~", "tonumeric", "increment", "decrement"] as const)(
		"admits a Boolean direct entry for primitive unary %s",
		(operator) => {
			const fn = body(
				[
					{ opcode: "UNARY", dst: 1, src: 0, operator },
					{ opcode: "RETURN", value: 1 },
				],
				{ parameterCount: 1 },
			);
			const entry: NativeDirectEntryPlan = {
				id: 0,
				parameterRepresentations: ["boolean"],
				resultRepresentation: "number",
				registerRepresentations: ["boolean", "number"],
				gc: { safepoints: [] },
				instructionFacts: [
					{
						instructionIp: 0,
						masks: [COMPILER_VALUE_KIND_BOOLEAN],
						results: [COMPILER_VALUE_KIND_NUMBER],
						effectMask: 0,
					},
				],
			};
			const lines = fastEntry(
				fn,
				undefined,
				false,
				undefined,
				[
					{
						inputKindMasks: [COMPILER_VALUE_KIND_BOOLEAN],
						resultKindMasks: [COMPILER_VALUE_KIND_NUMBER],
					},
				],
				entry,
			)!;
			expect(lines).toBeDefined();
			expect(unexpectedHelpers(lines)).toEqual([]);
			const c = lines.join("\n");
			expect(c).toContain("__fast_r0 = mal_value_new_boolean(p0);");
			expect(c).not.toContain("mal_ops_is_number(__fast_r0)");
			expect(c).toContain("return read_full(vm, this_value, p0, env, callee);");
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
		"uses primitive facts independently for frameless binary %s",
		(operator) => {
			for (const known of [
				COMPILER_VALUE_KIND_BOOLEAN,
				COMPILER_VALUE_KIND_NULLISH,
				COMPILER_VALUE_KIND_NUMERIC_PRIMITIVE,
			]) {
				const proven = binaryEntry(operator, [known, known])!;
				expect(proven).toBeDefined();
				expect(unexpectedHelpers(proven)).toEqual([]);
				expect(proven.join("\n")).not.toContain("mal_ops_is_number(");
				for (const position of [0, 1]) {
					const masks = [COMPILER_VALUE_KIND_TOP, COMPILER_VALUE_KIND_TOP];
					masks[position] = known;
					const partial = binaryEntry(operator, masks)!;
					expect(partial).toBeDefined();
					expect(unexpectedHelpers(partial)).toEqual([]);
					expect(partial.join("\n")).not.toContain(
						`mal_ops_is_number(__fast_r${position})`,
					);
					expect(partial.join("\n")).toContain(
						`mal_ops_is_number(__fast_r${1 - position})`,
					);
				}
			}
		},
	);

	it.each(["-", "*", "/", "%", "**", "&", "|", "^", "<<", ">>", ">>>"] as const)(
		"converts proven primitive Strings for %s without collecting",
		(operator) => {
			const lines = binaryEntry(operator, [
				COMPILER_VALUE_KIND_TO_NUMBER_PRIMITIVE,
				COMPILER_VALUE_KIND_STRING,
			])!;
			expect(lines).toBeDefined();
			expect(unexpectedHelpers(lines)).toEqual([]);
			expect(lines.join("\n")).toContain("mal_ops_to_number(");
			expect(lines.join("\n")).not.toContain("mal_ops_is_number(");
		},
	);

	it.each(["<", "<=", ">", ">="] as const)(
		"compares Strings lexically for %s and converts mixed primitive pairs",
		(operator) => {
			const strings = binaryEntry(operator, [
				COMPILER_VALUE_KIND_STRING,
				COMPILER_VALUE_KIND_STRING,
			])!;
			expect(strings).toBeDefined();
			expect(unexpectedHelpers(strings)).toEqual([]);
			expect(strings.join("\n")).toContain("mal_string_compare(");
			const mixed = binaryEntry(operator, [
				COMPILER_VALUE_KIND_STRING,
				COMPILER_VALUE_KIND_BOOLEAN,
			])!;
			expect(mixed).toBeDefined();
			expect(unexpectedHelpers(mixed)).toEqual([]);
			expect(mixed.join("\n")).toContain("mal_ops_to_number(__fast_r0)");
		},
	);

	it("guards String alternatives in addition instead of numerically converting them", () => {
		expect(
			binaryEntry("+", [COMPILER_VALUE_KIND_STRING, COMPILER_VALUE_KIND_BOOLEAN]),
		).toBeUndefined();
		const c = binaryEntry("+", [
			COMPILER_VALUE_KIND_NUMBER | COMPILER_VALUE_KIND_STRING,
			COMPILER_VALUE_KIND_BOOLEAN,
		])!.join("\n");
		expect(c).toContain("mal_value_is_string(__fast_r0)");
		expect(c).not.toContain("mal_ops_is_number(__fast_r0)");
		expect(c).not.toContain("mal_ops_to_number(");
		const booleanOrString = binaryEntry("+", [
			COMPILER_VALUE_KIND_BOOLEAN | COMPILER_VALUE_KIND_STRING,
			COMPILER_VALUE_KIND_NUMBER,
		])!;
		expect(booleanOrString).toBeDefined();
		expect(unexpectedHelpers(booleanOrString)).toEqual([]);
		expect(booleanOrString.join("\n")).toContain("mal_value_is_string(__fast_r0)");
		expect(booleanOrString.join("\n")).not.toContain("mal_ops_is_number(");
	});

	it.each([0, 1])("reconstructs nested result parameter %i", (index) => {
		const source = fastEntry(
			body([
				{
					opcode: "CALL",
					dst: 2,
					callee: 1,
					thisValue: -1,
					argumentCount: 1,
					arguments: [0],
				},
				{ opcode: "RETURN", value: 2 },
			]),
			() => ({
				symbol: "mal_compiled_7_try",
				abi: { parameters: ["boxed", "boxed"], result: { kind: "parameter", index } },
			}),
		)!.join("\n");
		expect(source).toContain(
			`creation_env)) goto __full; __fast_r2 = ${index === 0 ? "__fast_r0" : "MAL_VALUE_UNDEFINED"};`,
		);
		expect(source).not.toContain("&__fast_r2");
	});

	it.each(["<", "<=", ">", ">="] as const)(
		"retains mixed numeric paths across partial String facts for %s",
		(operator) => {
			const partial = binaryEntry(operator, [
				COMPILER_VALUE_KIND_STRING,
				COMPILER_VALUE_KIND_TOP,
			])!;
			expect(partial).toBeDefined();
			expect(unexpectedHelpers(partial)).toEqual([]);
			expect(partial.join("\n")).toContain("mal_ops_is_number(__fast_r1)");
			expect(partial.join("\n")).toContain("mal_ops_to_number(__fast_r0)");
			const pair = binaryEntry(operator, [
				COMPILER_VALUE_KIND_STRING | COMPILER_VALUE_KIND_BOOLEAN,
				COMPILER_VALUE_KIND_STRING | COMPILER_VALUE_KIND_NUMBER,
			])!;
			expect(pair).toBeDefined();
			expect(unexpectedHelpers(pair)).toEqual([]);
			expect(pair.join("\n")).toContain(
				"mal_value_is_string(__fast_r0) && mal_value_is_string(__fast_r1)",
			);
			expect(pair.join("\n")).not.toContain("mal_ops_is_number(");
		},
	);

	it.each(["==", "!=", "===", "!=="] as const)(
		"keeps nullish equality separate from numeric conversion for %s",
		(operator) => {
			const c = binaryEntry(operator, [
				COMPILER_VALUE_KIND_NULLISH,
				COMPILER_VALUE_KIND_NUMBER,
			])!.join("\n");
			expect(c).not.toContain("mal_ops_to_number(");
			expect(c).not.toContain("__builtin_nan");
		},
	);

	it.each([
		COMPILER_VALUE_KIND_OBJECT,
		COMPILER_VALUE_KIND_SYMBOL,
		COMPILER_VALUE_KIND_BIGINT,
	])("restarts before a numeric operation on effectful or throwing kind %i", (kind) => {
		for (const operator of ["+", "-", "**", "&", "<"] as const) {
			expect(binaryEntry(operator, [kind, COMPILER_VALUE_KIND_BOOLEAN])).toBeUndefined();
		}
	});

	it("omits unreachable stores and cycles without renumbering surviving labels", () => {
		const fn = body([
			{ opcode: "CREATE_BOOLEAN", dst: 2, value: true },
			{ opcode: "JUMP_IF", cond: 2, targetIp: 4 },
			{
				opcode: "STORE_PROPERTY_STATIC",
				object: 0,
				value: 1,
				stringIndex: 0,
				icIndex: 0,
			},
			{ opcode: "JUMP", targetIp: 1 },
			{ opcode: "RETURN", value: 1 },
		]);
		expect(fastEntry(fn)).toBeDefined();
		const lines = fastEntry(fn, undefined, true, {
			branches: [{ instructionIp: 1, targetIp: 4 }],
			unreachableIps: [2, 3],
		})!;
		expect(lines).toBeDefined();
		expect(lines.join("\n")).toContain("goto F4;");
		expect(lines.join("\n")).toContain("F4:;");
		expect(lines.join("\n")).not.toContain("truthiness");
		expect(lines.join("\n")).not.toContain("__fast_r0");
		expect(unexpectedHelpers(lines)).toEqual([]);
	});

	it("budgets only reachable instructions and still rejects a reachable cycle", () => {
		const dead: Array<BytecodeInstruction> = Array.from({ length: 80 }, (_, i) => ({
			opcode: "CREATE_NUMBER",
			dst: i + 100,
			value: i,
		}));
		const fn = body(
			[
				{ opcode: "CREATE_BOOLEAN", dst: 2, value: true },
				{ opcode: "JUMP_IF", cond: 2, targetIp: 82 },
				...dead,
				{ opcode: "RETURN", value: 1 },
			],
			{ registerCount: 512 },
		);
		expect(fastEntry(fn)).toBeUndefined();
		const reachable = fastEntry(fn, undefined, true, {
			branches: [{ instructionIp: 1, targetIp: 82 }],
			unreachableIps: Array.from({ length: 80 }, (_, i) => i + 2),
		});
		expect(reachable).toBeDefined();
		expect(reachable!.join("\n")).not.toContain("__fast_r100");
		expect(reachable!.join("\n")).not.toContain("__fast_r511");
		expect(
			fastEntry(
				body([
					{ opcode: "JUMP_IF", cond: 0, targetIp: 3 },
					{ opcode: "JUMP_IF", cond: 1, targetIp: 0 },
					{ opcode: "JUMP", targetIp: 3 },
					{ opcode: "RETURN", value: 1 },
				]),
				undefined,
				true,
				{
					branches: [{ instructionIp: 1, targetIp: 0 }],
					unreachableIps: [2],
				},
			),
		).toBeUndefined();
	});

	it("does not substitute a dead literal writer for a live parameter", () => {
		const fn = body([
			{ opcode: "CREATE_BOOLEAN", dst: 2, value: true },
			{ opcode: "JUMP_IF", cond: 2, targetIp: 4 },
			{ opcode: "CREATE_NUMBER", dst: 0, value: 99 },
			{
				opcode: "STORE_PROPERTY_STATIC",
				object: 1,
				value: 0,
				stringIndex: 0,
				icIndex: 0,
			},
			{ opcode: "BINARY", dst: 3, left: 0, right: 1, operator: "+" },
			{ opcode: "RETURN", value: 3 },
		]);
		const text = fastEntry(fn, undefined, true, {
			branches: [{ instructionIp: 1, targetIp: 4 }],
			unreachableIps: [2, 3],
		})!.join("\n");
		expect(text).toMatch(/__fast_r3 = [^;]*\b__fast_r0\b/);
		expect(text).not.toContain("99");
	});

	it("retains a literal fact when only unreachable writers disagree", () => {
		const fn = body([
			{ opcode: "CREATE_NUMBER", dst: 2, value: 8 },
			{ opcode: "CREATE_BOOLEAN", dst: 3, value: true },
			{ opcode: "JUMP_IF", cond: 3, targetIp: 5 },
			{ opcode: "CREATE_STRING", dst: 2, stringIndex: 0 },
			{ opcode: "JUMP", targetIp: 5 },
			{ opcode: "BINARY", dst: 4, left: 0, right: 2, operator: "&" },
			{ opcode: "RETURN", value: 4 },
		]);
		const text = fastEntry(fn, undefined, true, {
			branches: [{ instructionIp: 2, targetIp: 5 }],
			unreachableIps: [3, 4],
		})!.join("\n");
		expect(text).toContain("((i32) 8)");
		expect(text).not.toContain("mal_ops_is_number(__fast_r2)");
	});

	it("requires literal and integer definitions on every path to their reads", () => {
		const number = fastEntry(
			body([
				{ opcode: "JUMP_IF", cond: 0, targetIp: 2 },
				{ opcode: "CREATE_NUMBER", dst: 2, value: 99 },
				{ opcode: "BINARY", dst: 3, left: 2, right: 1, operator: "+" },
				{ opcode: "RETURN", value: 3 },
			]),
		)!.join("\n");
		expect(number).toMatch(/__fast_r3 = [^;]*\b__fast_r2\b/);
		expect(number).toContain("__fast_r2 = MAL_VALUE_UNDEFINED;");
		const string = fastEntry(
			body([
				{ opcode: "JUMP_IF", cond: 0, targetIp: 2 },
				{ opcode: "CREATE_STRING", dst: 2, stringIndex: 3 },
				{ opcode: "BINARY", dst: 3, left: 2, right: 1, operator: "===" },
				{ opcode: "RETURN", value: 3 },
			]),
		)!.join("\n");
		expect(string).toContain("mal_ops_strict_equal_boxed(__fast_r2, __fast_r1)");
		expect(string).not.toContain("mal_ops_strict_equal_string_constant");
		const integer = fastEntry(
			body([
				{ opcode: "JUMP_IF", cond: 2, targetIp: 3 },
				{ opcode: "BINARY", dst: 2, left: 0, right: 1, operator: "&" },
				{ opcode: "RETURN", value: 2 },
				{ opcode: "RETURN", value: 1 },
			]),
		)!.join("\n");
		expect(integer).toContain("mal_value_leaf_truthiness(__fast_r2)");
		expect(integer).not.toContain("mal_ops_number_value_to_i32(__fast_r2)");
		expect(integer).toContain("__fast_r2 = MAL_VALUE_UNDEFINED;");
	});

	it("omits a boxed default when every successful helper path writes before reading", () => {
		const source = fastEntry(
			body([
				{ opcode: "JUMP_IF", cond: 0, targetIp: 3 },
				{ opcode: "LOAD_PROPERTY_STATIC", dst: 2, object: 1, stringIndex: 0, icIndex: 0 },
				{ opcode: "JUMP", targetIp: 4 },
				{ opcode: "LOAD_PROPERTY_STATIC", dst: 2, object: 1, stringIndex: 1, icIndex: 1 },
				{ opcode: "RETURN", value: 2 },
			]),
		)!.join("\n");
		expect(source).toContain("&__fast_r2");
		expect(source).not.toContain("__fast_r2 = MAL_VALUE_UNDEFINED;");
		expect(source).toContain("goto __full;");
	});

	it("uses a fixed branch proof to omit a default without borrowing the unreachable read", () => {
		const fn = body([
			{ opcode: "JUMP_IF", cond: 0, targetIp: 3 },
			{ opcode: "RETURN", value: 2 },
			{ opcode: "RETURN", value: 2 },
			{ opcode: "LOAD_PROPERTY_STATIC", dst: 2, object: 1, stringIndex: 0, icIndex: 0 },
			{ opcode: "RETURN", value: 2 },
		]);
		expect(fastEntry(fn)!.join("\n")).toContain("__fast_r2 = MAL_VALUE_UNDEFINED;");
		const selected = fastEntry(fn, undefined, true, {
			branches: [{ instructionIp: 0, targetIp: 3 }],
			unreachableIps: [1, 2],
		})!.join("\n");
		expect(selected).toContain("&__fast_r2");
		expect(selected).not.toContain("__fast_r2 = MAL_VALUE_UNDEFINED;");
	});

	it("serves constructions of a constructible function on the fast path", () => {
		for (const exported of [false, true]) {
			const lines = fastEntry(
				body(loadCompareReturn, { hasPrototype: true }),
				undefined,
				exported,
			);
			expect(lines?.join("\n")).not.toContain("new_target)");
		}
	});
	it("call only helpers that cannot collect or run JavaScript", () => {
		const lines = fastEntry(body(loadCompareReturn));
		expect(lines).toBeDefined();
		expect(unexpectedHelpers(lines!)).toEqual([]);
	});

	it("read `length` through the probe that answers Arrays and strings inline", () => {
		const text = fastEntry(
			body([
				{
					opcode: "LOAD_PROPERTY_STATIC",
					dst: 1,
					object: 0,
					stringIndex: LENGTH_STRING_INDEX,
					icIndex: 0,
				},
				{ opcode: "RETURN", value: 1 },
			]),
		)!.join("\n");
		expect(text).toContain("mal_vm_property_try_load_length_static(vm, __fast_r0,");
	});

	it("branch on a bitwise result by testing the integer", () => {
		const text = fastEntry(
			body([
				{ opcode: "BINARY", dst: 2, left: 0, right: 1, operator: "&" },
				{ opcode: "JUMP_IF", cond: 2, targetIp: 3 },
				{ opcode: "RETURN", value: 0 },
				{ opcode: "RETURN", value: 1 },
			]),
		)!.join("\n");
		expect(text).toContain("if (mal_ops_number_value_to_i32(__fast_r2) != 0)");
		expect(text).not.toContain("mal_value_leaf_truthiness(__fast_r2)");
	});

	it("read a Number constant's literal instead of converting it per call", () => {
		const masked: ReadonlyArray<BytecodeInstruction> = [
			{
				opcode: "CREATE_NUMBER",
				dst: 1,
				value: 1572864,
			} as unknown as BytecodeInstruction,
			{ opcode: "BINARY", dst: 2, left: 0, right: 1, operator: "&" },
			{ opcode: "RETURN", value: 2 },
		];
		const text = fastEntry(body(masked))!.join("\n");
		expect(text).toContain("((i32) 1572864)");
		expect(text).not.toContain("mal_ops_is_number(__fast_r1)");
	});

	it("reach another fast body only through its exported fast path", () => {
		const call: ReadonlyArray<BytecodeInstruction> = [
			{
				opcode: "CALL",
				dst: 2,
				callee: 1,
				thisValue: -1,
				argumentCount: 1,
				arguments: [0],
			} as unknown as BytecodeInstruction,
			{ opcode: "RETURN", value: 2 },
		];
		expect(fastEntry(body(call))).toBeUndefined();
		const lines = fastEntry(body(call), () => "mal_compiled_7_try");
		expect(unexpectedHelpers(lines!)).toEqual([
			"mal_compiled_7_try",
			"mal_value_to_function_object",
		]);
	});

	it("carries a guarded index into another typed fast body without an argument vector", () => {
		const lines = fastEntry(
			body(
				[
					{ opcode: "LOAD_PROPERTY", object: 0, key: 1, dst: 3, icIndex: 0 },
					{
						opcode: "CALL",
						dst: 4,
						callee: 2,
						thisValue: -1,
						argumentCount: 1,
						arguments: [1],
					},
					{ opcode: "RETURN", value: 4 },
				],
				{ parameterCount: 3 },
			),
			() => ({
				symbol: "mal_compiled_7_try",
				abi: { parameters: ["i32"], result: { kind: "boxed" } },
			}),
		)!;
		const source = lines.join("\n");
		expect(source).toContain("i32 __fast_p1");
		expect(source).toContain("mal_compiled_7_try(vm, MAL_VALUE_UNDEFINED, __fast_p1,");
		expect(source).not.toContain("(const MalValue[])");
		expect(source).not.toContain("mal_value_is_int32(__fast_r1)");
	});

	it("fills missing boxed helper parameters without building an argument vector", () => {
		const source = fastEntry(
			body([
				{
					opcode: "CALL",
					dst: 2,
					callee: 1,
					thisValue: -1,
					argumentCount: 1,
					arguments: [0],
				},
				{ opcode: "RETURN", value: 2 },
			]),
			() => ({
				symbol: "mal_compiled_7_try",
				abi: { parameters: ["boxed", "boxed"], result: { kind: "boxed" } },
			}),
		)!.join("\n");
		expect(source).toContain(
			"mal_compiled_7_try(vm, MAL_VALUE_UNDEFINED, __fast_r0, MAL_VALUE_UNDEFINED,",
		);
		expect(source).not.toContain("(const MalValue[])");
	});

	it("exports a zero-parameter helper without argument transport", () => {
		const source = fastEntry(
			body(
				[
					{ opcode: "CREATE_UNDEFINED", dst: 0 },
					{ opcode: "RETURN", value: 0 },
				],
				{ parameterCount: 0 },
			),
			undefined,
			true,
		)!.join("\n");
		expect(source).toContain("bool mal_compiled_0_try(MalVm *vm, MalValue *out)");
		expect(source).toContain("mal_compiled_0_try(vm, &__fast_result)");
	});

	it("omits an unread formal while preserving its original result index", () => {
		const source = fastEntry(body([{ opcode: "RETURN", value: 1 }]))!.join("\n");
		expect(source.split("\n")[0]).toContain(
			"mal_compiled_0_try(MalVm *vm, MalValue __fast_p1)",
		);
		expect(source).toContain(
			"mal_compiled_0_try(vm, (arg_count > 1 ? args[1] : MAL_VALUE_UNDEFINED))",
		);
	});

	it.each([
		["receiver", { opcode: "LOAD_THIS", dst: 2 }, "MalValue this_value"],
		[
			"environment",
			{ opcode: "LOAD_CAPTURED", dst: 2, ownerFunctionIndex: 0, index: 0 },
			"MalEnv *env",
		],
	] as const)("retains an observed %s in the fast ABI", (_name, load, parameter) => {
		const source = fastEntry(body([load, { opcode: "RETURN", value: 2 }]))!;
		expect(source[0]).toContain(parameter);
	});

	it("retains inputs when an opaque entry prologue can observe them", () => {
		const source = fastEntry(
			body([{ opcode: "RETURN", value: 1 }]),
			undefined,
			true,
			undefined,
			[],
			undefined,
			[],
			["(void) this_value; (void) env;"],
		)!;
		expect(source[0]).toContain(
			"MalValue this_value, MalValue __fast_p0, MalValue __fast_p1, MalEnv *env",
		);
	});

	it("calls a zero-parameter helper without forwarding evaluated extra arguments", () => {
		const source = fastEntry(
			body([
				{
					opcode: "CALL",
					dst: 2,
					callee: 1,
					thisValue: -1,
					argumentCount: 1,
					arguments: [0],
				},
				{ opcode: "RETURN", value: 2 },
			]),
			() => ({
				symbol: "mal_compiled_7_try",
				abi: { parameters: [], result: { kind: "boxed" } },
			}),
		)!.join("\n");
		expect(source).toContain(
			"mal_compiled_7_try(vm, MAL_VALUE_UNDEFINED, mal_value_to_function_object(__fast_r1)->creation_env, out)",
		);
	});

	it("counts snapshots when a forwarded fast call succeeds", () => {
		const source = fastEntry(
			body(
				[
					{ opcode: "LOAD_ARGUMENT_COUNT", dst: 2 },
					{
						opcode: "CALL",
						dst: 3,
						callee: 1,
						thisValue: -1,
						argumentCount: 1,
						arguments: [2],
					},
					{ opcode: "RETURN", value: 3 },
				],
				{ needsArguments: true, argumentSnapshotCount: 1 },
			),
			() => ({
				symbol: "mal_compiled_7_try",
				abi: { parameters: ["boxed"], result: { kind: "boxed" } },
			}),
		)!.join("\n");
		expect(source).toContain(
			"if (!mal_compiled_7_try(vm, MAL_VALUE_UNDEFINED, __fast_r2, mal_value_to_function_object(__fast_r1)->creation_env, out)) goto __full; MAL_PERF_ADD(argument_snapshot_logical_values, 1); return true;",
		);
		expect(source).toContain("MAL_PERF_COUNT(argument_snapshot_destination_writes);");
		expect(source).not.toContain("&__fast_r3");
	});

	it("forwards a fast tail call's output while preserving another return predecessor", () => {
		const source = fastEntry(
			body([
				{ opcode: "JUMP_IF", cond: 0, targetIp: 3 },
				{ opcode: "MOVE", src: 0, dst: 2 },
				{ opcode: "JUMP", targetIp: 4 },
				{
					opcode: "CALL",
					dst: 2,
					callee: 1,
					thisValue: -1,
					argumentCount: 1,
					arguments: [0],
				},
				{ opcode: "RETURN", value: 2 },
			]),
			() => ({
				symbol: "mal_compiled_7_try",
				abi: { parameters: ["boxed"], result: { kind: "boxed" } },
				guard: "allowed",
			}),
		)!.join("\n");
		expect(source).toContain(
			"if (!(allowed)) goto __full; return mal_compiled_7_try(vm, MAL_VALUE_UNDEFINED, __fast_r0, mal_value_to_function_object(__fast_r1)->creation_env, out);",
		);
		expect(source).toContain("F4:;");
		expect(source).toContain("*out = __fast_r2; return true;");
		expect(source).not.toContain("&__fast_r2");
	});

	it.each([
		["boxed", "boxed"],
		["boxed", "undefined"],
		["undefined", "boxed"],
		["undefined", "undefined"],
	] as const)("adapts a %s tail return from a %s helper ABI", (caller, callee) => {
		const source = fastEntry(
			body([
				{
					opcode: "CALL",
					dst: 2,
					callee: 1,
					thisValue: -1,
					argumentCount: 1,
					arguments: [0],
				},
				{ opcode: "RETURN", value: 2 },
			]),
			() => ({
				symbol: "mal_compiled_7_try",
				abi: { parameters: ["boxed"], result: { kind: callee } },
			}),
			true,
			undefined,
			caller === "undefined"
				? [
						undefined,
						{
							registers: [2],
							inputOffset: 0,
							inputKindMasks: [COMPILER_VALUE_KIND_UNDEFINED],
						},
					]
				: [],
		)!.join("\n");
		const output =
			callee === "boxed" ? `, ${caller === callee ? "out" : "&__fast_r2"}` : "";
		expect(source).toContain(
			`mal_compiled_7_try(vm, MAL_VALUE_UNDEFINED, __fast_r0, mal_value_to_function_object(__fast_r1)->creation_env${output})`,
		);
		expect(source.includes("return mal_compiled_7_try(")).toBe(caller === callee);
		if (caller === "boxed" && callee === "undefined")
			expect(source).toContain("__fast_r2 = MAL_VALUE_UNDEFINED;");
	});

	it.each([false, true])(
		"keeps local result storage for a non-tail call with exported=%s",
		(exported) => {
			const source = fastEntry(
				body([
					{
						opcode: "CALL",
						dst: 2,
						callee: 1,
						thisValue: -1,
						argumentCount: 1,
						arguments: [0],
					},
					{ opcode: "BINARY", dst: 3, left: 2, right: 0, operator: "+" },
					{ opcode: "RETURN", value: 3 },
				]),
				() => ({
					symbol: "mal_compiled_7_try",
					abi: { parameters: ["boxed"], result: { kind: "boxed" } },
				}),
				exported,
			)!.join("\n");
			expect(source).toContain(
				"mal_value_to_function_object(__fast_r1)->creation_env, &__fast_r2)",
			);
		},
	);

	it("accept a backward jump to a merge block that does not loop", () => {
		expect(
			fastEntry(
				body([
					{ opcode: "JUMP_IF", cond: 0, targetIp: 3 },
					{ opcode: "MOVE", dst: 2, src: 1 },
					{ opcode: "RETURN", value: 2 },
					{ opcode: "MOVE", dst: 2, src: 0 },
					{ opcode: "JUMP", targetIp: 2 },
				]),
			),
		).toBeDefined();
	});

	it.each<[string, ReadonlyArray<BytecodeInstruction>, Partial<BytecodeFunction>]>([
		[
			"a call",
			[
				{ opcode: "CALL", dst: 2, callee: 0, thisValue: 1, arguments: [] },
				{ opcode: "RETURN", value: 2 },
			] as unknown as ReadonlyArray<BytecodeInstruction>,
			{},
		],
		[
			"a store",
			[
				{
					opcode: "STORE_PROPERTY_STATIC",
					object: 0,
					value: 1,
					stringIndex: 0,
					icIndex: 0,
				},
				{ opcode: "RETURN", value: 1 },
			] as unknown as ReadonlyArray<BytecodeInstruction>,
			{},
		],
		[
			"a loop",
			[
				{ opcode: "JUMP_IF", cond: 0, targetIp: 2 },
				{ opcode: "JUMP", targetIp: 0 },
				{ opcode: "RETURN", value: 1 },
			],
			{},
		],
		[
			"a sloppy receiver",
			[
				{ opcode: "LOAD_THIS", dst: 2 },
				{ opcode: "RETURN", value: 2 },
			],
			{ strict: false },
		],
		["an own environment", loadCompareReturn, { capturedCount: 1 }],
	])("decline a body with %s", (_, instructions, overrides) => {
		expect(fastEntry(body(instructions, overrides))).toBeUndefined();
	});
});

it.each([
	COMPILER_VALUE_KIND_STRING,
	COMPILER_VALUE_KIND_STRING | COMPILER_VALUE_KIND_NULL,
	COMPILER_VALUE_KIND_OBJECT,
	COMPILER_VALUE_KIND_TOP,
])(
	"uses an exact primitive String length without a property cache for kinds %i",
	(kind) => {
		const lines = fastEntry(
			body([
				{
					opcode: "LOAD_PROPERTY_STATIC",
					dst: 2,
					object: 0,
					stringIndex: LENGTH_STRING_INDEX,
					icIndex: 0,
				},
				{ opcode: "RETURN", value: 2 },
			]),
			undefined,
			true,
			undefined,
			[
				{
					registers: [0, 2],
					inputOffset: 0,
					inputKindMasks: [kind],
					resultKindMasks: [COMPILER_VALUE_KIND_TOP],
				},
			],
		);
		expect(lines).toBeDefined();
		expect(unexpectedHelpers(lines!)).toEqual([]);
		const source = lines!.join("\n");
		expect(source.includes("mal_string_length(")).toBe(
			kind === COMPILER_VALUE_KIND_STRING,
		);
		expect(source.includes("__fast_ic")).toBe(kind !== COMPILER_VALUE_KIND_STRING);
	},
);

describe("frameless primitive deletion", () => {
	it.each([
		COMPILER_VALUE_KIND_NUMBER,
		COMPILER_VALUE_KIND_BOOLEAN,
		COMPILER_VALUE_KIND_BIGINT,
		COMPILER_VALUE_KIND_SYMBOL,
		COMPILER_VALUE_KIND_NUMBER |
			COMPILER_VALUE_KIND_BOOLEAN |
			COMPILER_VALUE_KIND_BIGINT |
			COMPILER_VALUE_KIND_SYMBOL,
	])(
		"uses empty-wrapper bounds %i and bails out before object key coercion",
		(receiver) => {
			for (const key of [COMPILER_VALUE_KIND_STRING, COMPILER_VALUE_KIND_TOP]) {
				const lines = fastEntry(
					body([
						{ opcode: "DELETE_PROPERTY", dst: 2, object: 0, key: 1 },
						{ opcode: "RETURN", value: 2 },
					]),
					undefined,
					true,
					undefined,
					[
						{
							registers: [2, 0, 1],
							inputOffset: 1,
							inputKindMasks: [receiver, key],
							resultKindMasks: [COMPILER_VALUE_KIND_BOOLEAN],
						},
					],
				);
				expect(lines).toBeDefined();
				expect(unexpectedHelpers(lines!)).toEqual([]);
				const c = lines!.join("\n");
				expect(c).toContain("__fast_r2 = MAL_VALUE_TRUE;");
				expect(c.includes("mal_value_is_object(__fast_r1)")).toBe(
					key === COMPILER_VALUE_KIND_TOP,
				);
				expect(c).not.toContain("mal_vm_op_delete_property");
			}
		},
	);
	it.each([
		COMPILER_VALUE_KIND_STRING,
		COMPILER_VALUE_KIND_NULLISH,
		COMPILER_VALUE_KIND_OBJECT,
		COMPILER_VALUE_KIND_TOP,
		COMPILER_VALUE_KIND_NUMBER | COMPILER_VALUE_KIND_NULL,
	])("retains full semantics for receiver bounds %i", (receiver) => {
		expect(
			fastEntry(
				body([
					{ opcode: "DELETE_PROPERTY", dst: 2, object: 0, key: 1 },
					{ opcode: "RETURN", value: 2 },
				]),
				undefined,
				true,
				undefined,
				[
					{
						registers: [2, 0, 1],
						inputOffset: 1,
						inputKindMasks: [receiver, COMPILER_VALUE_KIND_STRING],
						resultKindMasks: [COMPILER_VALUE_KIND_BOOLEAN],
					},
				],
			),
		).toBeUndefined();
	});
});

describe("successful fast arithmetic Number results", () => {
	it("tests a guarded subtraction as Number while preserving its full numeric domain", () => {
		const fn = body([
			{ opcode: "BINARY", dst: 2, left: 0, right: 1, operator: "-" },
			{ opcode: "JUMP_IF", cond: 2, targetIp: 4 },
			{ opcode: "RETURN", value: 0 },
			{ opcode: "RETURN", value: 1 },
			{ opcode: "RETURN", value: 2 },
		]);
		const lines = fastEntry(fn)!;
		const text = lines.join("\n");
		expect(text).toContain("mal_number_is_truthy(__fast_n2)");
		expect(text).toContain("goto __full");
		expect(unexpectedHelpers(lines)).toEqual([]);
	});
	it("negates a guarded Number with Number truthiness", () => {
		const text = fastEntry(
			body([
				{ opcode: "BINARY", dst: 2, left: 0, right: 1, operator: "-" },
				{ opcode: "UNARY", dst: 3, src: 2, operator: "!" },
				{ opcode: "RETURN", value: 3 },
			]),
		)!.join("\n");
		expect(text).toContain("!mal_number_is_truthy(__fast_n2)");
	});
	it.each([
		["unknown", { opcode: "MOVE", dst: 2, src: 1 }],
		["Boolean", { opcode: "CREATE_BOOLEAN", dst: 2, value: true }],
		["String", { opcode: "CREATE_STRING", dst: 2, stringIndex: 0 }],
	] as const)("retains generic truthiness for a Number and %s merge", (_name, writer) => {
		const text = fastEntry(
			body([
				{ opcode: "JUMP_IF", cond: 0, targetIp: 3 },
				{ opcode: "BINARY", dst: 2, left: 0, right: 1, operator: "-" },
				{ opcode: "JUMP", targetIp: 4 },
				writer,
				{ opcode: "JUMP_IF", cond: 2, targetIp: 6 },
				{ opcode: "RETURN", value: 0 },
				{ opcode: "RETURN", value: 1 },
			]),
		)!.join("\n");
		expect(text).toContain("mal_value_leaf_truthiness(__fast_r2)");
	});

	it("retains generic truthiness when a branch bypasses the numeric definition", () => {
		const text = fastEntry(
			body([
				{ opcode: "JUMP_IF", cond: 0, targetIp: 2 },
				{ opcode: "BINARY", dst: 2, left: 0, right: 1, operator: "-" },
				{ opcode: "JUMP_IF", cond: 2, targetIp: 4 },
				{ opcode: "RETURN", value: 0 },
				{ opcode: "RETURN", value: 1 },
			]),
		)!.join("\n");
		expect(text).toContain("mal_value_leaf_truthiness(__fast_r2)");
	});
});

it("initializes the cached Number on both producing arms", () => {
	const fn = body([
		{ opcode: "JUMP_IF", cond: 0, targetIp: 3 },
		{ opcode: "BINARY", dst: 2, left: 0, right: 1, operator: "-" },
		{ opcode: "JUMP", targetIp: 4 },
		{ opcode: "CREATE_NUMBER", dst: 2, value: 0 },
		{ opcode: "JUMP_IF", cond: 2, targetIp: 6 },
		{ opcode: "RETURN", value: 0 },
		{ opcode: "RETURN", value: 1 },
	]);
	const text = fastEntry(fn)!.join("\n");
	expect(text.match(/__fast_n2 = /g)).toHaveLength(
		fn.instructions.filter((op) => "dst" in op && op.dst === 2).length,
	);
	expect(text).toContain("mal_number_is_truthy(__fast_n2)");
});

it("uses the cached Number directly when a scalar chain feeds a bitwise operation", () => {
	const fn = body([
		{ opcode: "BINARY", dst: 2, left: 0, right: 1, operator: "+" },
		{ opcode: "CREATE_NUMBER", dst: 3, value: 65535 },
		{ opcode: "BINARY", dst: 4, left: 2, right: 3, operator: "&" },
		{ opcode: "RETURN", value: 4 },
	]);
	const text = fastEntry(fn, undefined, true, undefined, [
		{
			inputKindMasks: [COMPILER_VALUE_KIND_NUMBER, COMPILER_VALUE_KIND_NUMBER],
			resultKindMasks: [COMPILER_VALUE_KIND_NUMBER],
		},
	])!.join("\n");
	expect(text).toMatch(/mal_ops_number_to_i32\(__fast_n\d+\)/);
	expect(text).not.toContain("mal_ops_number_value_to_i32(");
});

it("tests a Boolean condition with one comparison and declines nothing", () => {
	const lines = fastEntry(
		body([
			{ opcode: "JUMP_IF", cond: 0, targetIp: 2 },
			{ opcode: "RETURN", value: 1 },
			{ opcode: "RETURN", value: 0 },
		]),
		undefined,
		true,
		undefined,
		[
			{
				registers: [0],
				inputOffset: 0,
				inputKindMasks: [COMPILER_VALUE_KIND_BOOLEAN],
				resultKindMasks: [],
			},
		],
	)!;
	expect(unexpectedHelpers(lines)).toEqual([]);
	expect(lines.join("\n")).toContain("if (__fast_r0 == MAL_VALUE_TRUE) goto F2;");
});

it("compares a boxed Number with an int32 operand through its int32 tag first", () => {
	const lines = fastEntry(
		body([
			{ opcode: "CREATE_NUMBER", dst: 2, value: -8 },
			{ opcode: "BINARY", dst: 3, left: 0, right: 2, operator: "===" },
			{ opcode: "BINARY", dst: 4, left: 2, right: 0, operator: "<" },
			{ opcode: "RETURN", value: 4 },
		]),
		undefined,
		true,
		undefined,
		[
			undefined,
			undefined,
			{
				registers: [4, 2, 0],
				inputOffset: 1,
				inputKindMasks: [COMPILER_VALUE_KIND_NUMBER, COMPILER_VALUE_KIND_NUMBER],
				resultKindMasks: [COMPILER_VALUE_KIND_BOOLEAN],
			},
		],
	)!;
	expect(unexpectedHelpers(lines)).toEqual([]);
	const text = lines.join("\n");
	expect(text).toContain(
		"mal_value_is_int32(__fast_r0) ? (mal_value_to_i32(__fast_r0) == ((i32) -8))",
	);
	expect(text).toContain(
		"mal_value_is_int32(__fast_r0) ? (((i32) -8) < mal_value_to_i32(__fast_r0))",
	);
});

describe("leaf operations that end Express fast paths", () => {
	it.each(["instanceof", "in"] as const)(
		"answers %s from the leaf helper and declines a primitive right operand",
		(operator) => {
			const lines = binaryEntry(operator, [
				COMPILER_VALUE_KIND_TOP,
				COMPILER_VALUE_KIND_OBJECT | COMPILER_VALUE_KIND_NUMBER,
			]);
			expect(lines?.join("\n")).toContain(
				`if (!${operator === "in" ? "mal_leaf_in" : "mal_vm_try_default_instanceof"}(vm, __fast_r0, __fast_r1, &__fast_r2)) goto __full;`,
			);
			expect(unexpectedHelpers(lines!)).toEqual([]);
			expect(
				binaryEntry(operator, [COMPILER_VALUE_KIND_TOP, COMPILER_VALUE_KIND_NUMBER]),
			).toBeUndefined();
		},
	);

	function coercion(operation: string, kind: number) {
		return fastEntry(
			body([
				{
					opcode: "CALL_KNOWN",
					dst: 2,
					thisValue: -1,
					argumentCount: 1,
					arguments: [0],
					operation,
				} as unknown as BytecodeInstruction,
				{ opcode: "RETURN", value: 2 },
			]),
			undefined,
			true,
			undefined,
			[
				{
					registers: [0, 2],
					inputOffset: 0,
					inputKindMasks: [kind],
					resultKindMasks: [COMPILER_VALUE_KIND_TOP],
				},
			],
		);
	}

	it.each(["isNaN", "isFinite", "Number"])(
		"converts %s's primitive argument and restarts on any other",
		(operation) => {
			const unknown = coercion(operation, COMPILER_VALUE_KIND_TOP);
			expect(unknown?.join("\n")).toContain("if (!mal_leaf_to_number(__fast_r0, &");
			expect(unexpectedHelpers(unknown!)).toEqual([]);
			const text = coercion(operation, COMPILER_VALUE_KIND_STRING)?.join("\n");
			expect(text).toContain("mal_ops_to_number(__fast_r0)");
			expect(text).not.toContain("mal_leaf_to_number");
			expect(coercion(operation, COMPILER_VALUE_KIND_OBJECT)).toBeUndefined();
		},
	);

	it("reads a code unit through the guarded charCodeAt leaf", () => {
		const lines = fastEntry(
			body([
				{ opcode: "LOAD_PROPERTY_STATIC", dst: 3, object: 0, stringIndex: 0, icIndex: 0 },
				{
					opcode: "CALL",
					dst: 4,
					callee: 3,
					thisValue: 0,
					argumentCount: 1,
					arguments: [1],
				} as unknown as BytecodeInstruction,
				{ opcode: "RETURN", value: 4 },
			]),
			undefined,
			true,
			undefined,
			[],
			undefined,
			[
				undefined,
				{
					kind: "call",
					guardedBuiltinCall: {
						operation: "String.prototype.charCodeAt",
						guard: {
							dependencies: [{ kind: "epoch", family: "watched-methods" }],
							obligations: ["fallback"],
						},
					},
				},
			],
		);
		expect(lines?.join("\n")).toContain(
			"if (!mal_leaf_string_char_code_at(__fast_r3, __fast_r0, __fast_r1, &__fast_r4)) goto __full;",
		);
		expect(unexpectedHelpers(lines!)).toEqual([]);
	});

	it.each([
		[COMPILER_VALUE_KIND_STRING, false, false],
		[COMPILER_VALUE_KIND_STRING | COMPILER_VALUE_KIND_UNDEFINED, true, false],
		[COMPILER_VALUE_KIND_TOP, true, true],
	])(
		"reads an own code unit of a String receiver with kinds %i",
		(kind, testsString, readsArrays) => {
			const lines = fastEntry(
				body([
					{ opcode: "LOAD_PROPERTY", dst: 2, object: 0, key: 1, icIndex: 0 },
					{ opcode: "RETURN", value: 2 },
				]),
				undefined,
				true,
				undefined,
				[
					{
						registers: [0, 1, 2],
						inputOffset: 0,
						inputKindMasks: [kind, COMPILER_VALUE_KIND_NUMBER],
						resultKindMasks: [COMPILER_VALUE_KIND_TOP],
					},
				],
			);
			const source = lines?.join("\n") ?? "";
			expect(source).toContain(
				"mal_vm_string_try_get_index(vm, mal_value_to_string(__fast_r0)",
			);
			expect(source.includes("mal_value_is_string(__fast_r0)")).toBe(testsString);
			expect(source.includes("mal_vm_as_array(")).toBe(readsArrays);
			expect(unexpectedHelpers(lines!)).toEqual([]);
		},
	);
});
