import { expect, test } from "vitest";
import { compilerOperationAssertions } from "../../contracts/runtime/operation-assertions.ts";
import { HELPERS } from "../../src/compiler/abi.ts";
import {
	BUILTINS,
	builtinOf,
	builtinOperandUse,
	builtinResultIsFresh,
} from "../../src/compiler/builtins.ts";
import { exitOf } from "../../src/compiler/exits.ts";
import { Op } from "../../src/compiler/ir.ts";
import {
	ANY_OPERAND,
	Effect,
	HELPER_ROWS,
	Operand,
	operandUse,
	RUNTIME,
	runtime,
	runtimeMayThrow,
	RUNTIME_DISPATCHERS,
	resultIsFresh,
	useOf,
} from "../../src/compiler/runtime-operations.ts";

test("each ABI entry supplies the claims read by its debug runtime scope", () => {
	const header = compilerOperationAssertions();
	const helpers = Object.keys(HELPERS).filter(
		(role) =>
			role !== "builtin" && !RUNTIME_DISPATCHERS.has(role as keyof typeof HELPERS),
	);
	expect([...HELPER_ROWS.keys()].sort()).toEqual(helpers.sort());
	for (const role of helpers)
		expect(
			header.some((line) => line.startsWith(`#define MAL_POC_ASSERT_HELPER_${role} `)),
		).toBe(true);
	for (const [index, { name, paths }] of RUNTIME.entries()) {
		expect(paths.length, name).toBeGreaterThan(0);
		expect(
			paths.some(({ by }) => by !== "inline"),
			name,
		).toBe(true);
		for (const path of paths) {
			expect(path.use, name).toBeDefined();
			expect(typeof path.fresh, name).toBe("boolean");
			expect(typeof path.effects, name).toBe("number");
			expect(typeof path.polls, name).toBe("boolean");
			expect(["never", "possible", "always"], name).toContain(path.exception);
			if (RUNTIME_DISPATCHERS.has(path.by as keyof typeof HELPERS))
				expect(
					header.some((line) => line.includes(`[${index}] = {"${name}", `)),
					name,
				).toBe(true);
		}
	}
	const builtinTable = header.find((line) =>
		line.startsWith("#define MAL_POC_ASSERT_BUILTIN_ROWS "),
	);
	for (const [index, { owner, name }] of BUILTINS.entries())
		expect(builtinTable).toContain(`[${index}] = {"${owner}.${name}", `);
});

test("appending multiple array literal elements retains every value", () => {
	const append = runtime("arrayAppend");
	expect(operandUse(append, 0)).toBe(Operand.reads | Operand.changes);
	expect(operandUse(append, 1)).toBe(Operand.keeps);
	expect(operandUse(append, 7)).toBe(Operand.keeps);
});

test("checking destructurability leaves the operand alone even when it throws", () => {
	const check = runtime("requireDestructurable");
	expect(operandUse(check, 0)).toBe(0);
	expect(runtimeMayThrow(check)).toBe(true);
});

test("copying properties yields a fresh holder even when a getter can throw", () => {
	const clone = runtime("cloneObject");
	expect(resultIsFresh(clone)).toBe(true);
	expect(runtimeMayThrow(clone)).toBe(true);
	expect(resultIsFresh(runtime("requireThis"))).toBe(false);
	expect(operandUse(runtime("requireThis"), 0)).toBe(Operand.returns);
});

// The union over the paths, which `operandUse` gives, hides a path that claims too little.
test.each(["defineField", "literalDefine"] as const)(
	"%s may enter program code with its object and its value on every path",
	(name) => {
		const given = Operand.reads | Operand.changes | Operand.keeps | Operand.calls;
		for (const { by, effects, use } of RUNTIME[runtime(name)]!.paths) {
			expect(effects & Effect.reenters, by).toBe(Effect.reenters);
			expect(useOf(use, 0, 0) & given, by).toBe(given);
			expect(useOf(use, 2, 0), by).toBe(given | Operand.converts);
		}
	},
);

test("a getter found through `super` can return the key it was found by", () => {
	expect(operandUse(runtime("superGet"), 1) & Operand.returns).toBe(Operand.returns);
});

test("assigning to a name inside `with` can convert the value", () => {
	expect(operandUse(runtime("withSetBinding"), 2) & Operand.converts).toBe(
		Operand.converts,
	);
});

test("declaring functions in a `node:vm` context hands each of them to program code", () => {
	const declarations = runtime("evalDeclarations");
	expect(operandUse(declarations, 3)).toBe(ANY_OPERAND);
	expect(operandUse(declarations, 6)).toBe(ANY_OPERAND);
});

test("a context load needs neither roots nor a trace for its dispatcher", () => {
	const raw = runtime("rawContext");
	const ir = { op: Uint8Array.of(Op.Runtime), a: Int32Array.of(raw) };
	const exit = exitOf(HELPERS.runtime, { ir, index: 0 });
	expect(runtimeMayThrow(raw)).toBe(false);
	expect(exit.collects).toBe(false);
	expect(exit.traces).toBe(false);
});

test("builtin operands distinguish a conversion from a tag test and a custom symbol method", () => {
	const tag = builtinOf("Number", "isFinite", 1);
	expect(builtinOperandUse(tag, 0)).toBe(0);
	const string = builtinOf("String.prototype", "charCodeAt", 1);
	expect(builtinOperandUse(string, 1) & Operand.converts).toBe(Operand.converts);
	expect(builtinOperandUse(string, 2)).toBe(0);
	const match = builtinOf("String.prototype", "match", 1);
	expect(builtinOperandUse(match, 1)).toBe(ANY_OPERAND);
	expect(builtinResultIsFresh(match)).toBe(false);
});
