import {
	MAX_STRING_CODE_UNITS,
	MAX_STRING_CONCAT_INPUTS,
} from "../shared/compiler-instruction.ts";
import {
	COMPILER_VALUE_KIND_NUMBER,
	compilerOperatorIsPrimitiveStringConcatenation,
	COMPILER_VALUE_KIND_TO_STRING_PRIMITIVE,
	compilerValueKindMaskIsSubset,
} from "../shared/compiler-value-kinds.ts";
import { effectSummariesEqual, NO_EFFECT_SUMMARY } from "../shared/effect-summary.ts";
import { CoreEditor } from "./core-editor.ts";
import {
	removeInstructionAndOwnedProof,
	removeUnsharedProof,
} from "./core-effect-proof-edits.ts";
import { coreInstructionEffects } from "./core-ir-opcodes.ts";
import { CORE_LOCAL_VALUE_KIND_ANALYSIS } from "./core-ir-value-kinds.ts";
import type { CoreValueKindAnalysis } from "./core-ir-value-kinds.ts";
import type { CoreInstructionId, CoreValueId } from "./core-ir.ts";
import { literalDefinition, literalResult } from "./core-literal-graph.ts";
import type { CoreFunctionPass, CoreFunctionPassContext } from "./core-pass.ts";
import type { CoreFunctionStore } from "./core-store.ts";

function input(fn: CoreFunctionStore, instruction: CoreInstructionId, index: number) {
	return fn.kernel.operandAt(fn.kernel.instructionOperandStart(instruction) + index);
}

function singleUse(fn: CoreFunctionStore, value: CoreValueId): boolean {
	return fn.valueUseCount(value) === 1 && fn.kernel.valueHandlerUseCount(value) === 0;
}

function definingOperation(fn: CoreFunctionStore, value: CoreValueId) {
	const instruction = literalDefinition(fn, value);
	return instruction !== undefined && fn.instructionKind(instruction) === "operation"
		? instruction
		: undefined;
}

function isAddition(fn: CoreFunctionStore, instruction: CoreInstructionId): boolean {
	return (
		fn.instructionOpcodeName(instruction) === "binary" &&
		fn.instructionAttributes(instruction).operator === "+"
	);
}

function stringConstruction(fn: CoreFunctionStore, instruction: CoreInstructionId) {
	return (
		fn.instructionOpcodeName(instruction) === "concatStrings" ||
		isAddition(fn, instruction)
	);
}

function numberConversion(
	fn: CoreFunctionStore,
	value: CoreValueId,
	kinds: CoreValueKindAnalysis,
) {
	const def = definingOperation(fn, value);
	if (
		def !== undefined &&
		fn.instructionOpcodeName(def) === "unary" &&
		fn.instructionAttributes(def).operator === "tostring" &&
		kinds.kindMask(input(fn, def, 0)) === COMPILER_VALUE_KIND_NUMBER
	)
		return def;
	return undefined;
}

function concatReceiver(fn: CoreFunctionStore, instruction: CoreInstructionId) {
	const receiver = input(fn, instruction, 0);
	const concat = definingOperation(fn, receiver);
	if (concat === undefined || !singleUse(fn, receiver)) return undefined;
	const opcode = fn.instructionOpcodeName(concat);
	return opcode === "concatStrings" ||
		(opcode === "unary" && fn.instructionAttributes(concat).operator === "tostring")
		? concat
		: undefined;
}

/**
 * Rewrite the `length` of a template built only from Numbers and constant strings
 * into running template lengths, which measure each Number's spelling without
 * materializing it. The concatenation, or a lone substitution's conversion, then has
 * no use left. A Number's conversion cannot throw, and the concatenation's only
 * possible exception is the RangeError past the string limit, which these bounded
 * parts cannot reach, so removing it keeps every observable effect.
 */
function foldConcatLength(
	context: CoreFunctionPassContext,
	fn: CoreFunctionStore,
	kinds: CoreValueKindAnalysis,
	site: CoreInstructionId,
	concat: CoreInstructionId,
) {
	const numbers: Array<CoreValueId> = [];
	// following[i] holds the constant units after numbers[i - 1]; following[0] leads.
	const following = [0];
	const count = fn.kernel.instructionOperandCount(concat);
	for (let i = 0; i < count; i++) {
		const part = input(fn, concat, i);
		if (kinds.kindMask(part) === COMPILER_VALUE_KIND_NUMBER) {
			numbers.push(part);
			following.push(0);
			continue;
		}
		const def = definingOperation(fn, part);
		const units =
			def !== undefined && fn.instructionOpcodeName(def) === "createString"
				? context.program.stringConstants[
						fn.instructionAttributes(def).stringIndex as number
					]
				: undefined;
		if (units === undefined) return undefined;
		following[following.length - 1]! += units.length;
	}
	const constants = following.reduce((sum, length) => sum + length, 0);
	// Every ECMAScript Number spelling fits in 32 UTF-16 units.
	if (
		numbers.length === 0 ||
		constants + 32 * numbers.length > MAX_STRING_CODE_UNITS ||
		context.remainingEdits < 4 + numbers.length
	)
		return undefined;
	const editor = CoreEditor.open(context.program, fn.id);
	const sourcePosition = fn.instructionSourcePosition(site);
	const block = fn.instructionBlock(site);
	let prefix = editor.insertInstruction(block, site, "createNumber", [], {
		attributes: { value: following[0]! },
		sourcePosition,
	}).outputs[0]!;
	for (let i = 0; i < numbers.length - 1; i++) {
		prefix = editor.insertInstruction(
			block,
			site,
			"stringConcatLength",
			[prefix, numbers[i]!],
			{
				attributes: { followingQuasiLength: following[i + 1]! },
				sourcePosition,
			},
		).outputs[0]!;
	}
	const proof = fn.instructionEffectRefinement(site)?.proof;
	editor.replaceInstruction(site, "stringConcatLength", [prefix, numbers.at(-1)!], {
		attributes: { followingQuasiLength: following.at(-1)! },
		sourcePosition,
	});
	removeUnsharedProof(editor, fn, proof);
	removeInstructionAndOwnedProof(editor, fn, concat);
	return editor.commit();
}

function canDelayPrefix(
	fn: CoreFunctionStore,
	prefix: CoreInstructionId,
	last: CoreInstructionId,
) {
	if (
		fn.instructionBlock(last) !== fn.instructionBlock(prefix) ||
		fn.instructionSourcePosition(last) !== fn.instructionSourcePosition(prefix)
	)
		return false;
	// Delaying a prefix length error across an effect would let user code run
	// or a different exception win. Keep its handler and all observable ordering.
	let scanned = 0;
	for (
		let next = fn.instructionNext(prefix);
		next !== undefined && scanned++ < 128;
		next = fn.instructionNext(next)
	) {
		if (next === last) return true;
		if (fn.instructionKind(next) !== "operation") break;
		if (!effectSummariesEqual(coreInstructionEffects(fn, next), NO_EFFECT_SUMMARY)) break;
	}
	return false;
}

export const fusePrimitiveStringConcatenations: CoreFunctionPass = {
	name: "fuse-primitive-string-concatenations",
	stage: "canonicalize",
	candidates: {
		dependencies: ["body", "cfg", "exceptionFlow"],
		opcodes: ["binary", "concatStrings", "stringConcatLength", "loadPropertyStatic"],
		matches: (fn, instruction, opcode) => {
			if (opcode === "loadPropertyStatic")
				return concatReceiver(fn, instruction) !== undefined;
			if (opcode !== "binary") return true;
			if (!isAddition(fn, instruction)) return false;
			const left = input(fn, instruction, 0);
			const def = definingOperation(fn, left);
			return def !== undefined && stringConstruction(fn, def) && singleUse(fn, left);
		},
	},
	requiredAnalyses: [CORE_LOCAL_VALUE_KIND_ANALYSIS],
	wakesOn: [
		"body",
		"cfg",
		"exceptionFlow",
		"facts",
		"normalResults",
		"representations",
		"memoryEffects",
	],
	changes: { cfg: false, calls: false, facts: true, representations: false },
	budget: { maxWorkItems: 256, maxEdits: 4096, exhaustion: "stop" },
	run(context) {
		const fn = context.program.function(context.item.function);
		const kinds = context.analysis(CORE_LOCAL_VALUE_KIND_ANALYSIS);
		for (const site of context.instructions()) {
			const opcode = fn.instructionOpcodeName(site);
			if (opcode === "loadPropertyStatic") {
				const key = fn.instructionAttributes(site).stringIndex;
				// A concatenation produces a primitive string, whose own `length` no
				// prototype can shadow.
				const concat =
					typeof key === "number" && context.program.stringConstantText(key) === "length"
						? concatReceiver(fn, site)
						: undefined;
				const change =
					concat === undefined
						? undefined
						: foldConcatLength(context, fn, kinds, site, concat);
				if (change !== undefined) return change;
				continue;
			}
			if (opcode === "stringConcatLength") {
				const result = literalResult(fn, site);
				if (fn.valueUseCount(result) || fn.kernel.valueHandlerUseCount(result)) continue;
				const prefix = definingOperation(fn, input(fn, site, 0));
				if (
					prefix === undefined ||
					fn.instructionOpcodeName(prefix) !== "createNumber" ||
					numberConversion(fn, input(fn, site, 1), kinds) === undefined
				)
					continue;
				const length = fn.instructionAttributes(prefix).value;
				const quasi = fn.instructionAttributes(site).followingQuasiLength;
				// Every ECMAScript Number spelling fits in 32 UTF-16 units.
				if (
					typeof length !== "number" ||
					!Number.isSafeInteger(length) ||
					length < 0 ||
					typeof quasi !== "number" ||
					length + 32 + quasi > MAX_STRING_CODE_UNITS ||
					context.remainingEdits < 2
				)
					continue;
				const editor = CoreEditor.open(context.program, fn.id);
				removeInstructionAndOwnedProof(editor, fn, site);
				return editor.commit();
			}
			let prefix = site;
			if (opcode === "binary") {
				const left = input(fn, site, 0);
				prefix = literalDefinition(fn, left)!;
				if (
					!compilerValueKindMaskIsSubset(
						kinds.kindMask(input(fn, site, 1)),
						COMPILER_VALUE_KIND_TO_STRING_PRIMITIVE,
					) ||
					!canDelayPrefix(fn, prefix, site)
				)
					continue;
				if (
					isAddition(fn, prefix) &&
					!compilerOperatorIsPrimitiveStringConcatenation("binary", "+", [
						kinds.kindMask(input(fn, prefix, 0)),
						kinds.kindMask(input(fn, prefix, 1)),
					])
				)
					continue;
			}
			const count = fn.kernel.instructionOperandCount(prefix);
			if (prefix !== site && count >= MAX_STRING_CONCAT_INPUTS) continue;
			const parts: Array<CoreValueId> = [];
			const conversions: Array<CoreInstructionId> = [];
			for (let i = 0; i < count; i++) {
				const value = input(fn, prefix, i);
				const def = singleUse(fn, value) ? numberConversion(fn, value, kinds) : undefined;
				if (def !== undefined) {
					parts.push(input(fn, def, 0));
					conversions.push(def);
				} else parts.push(value);
			}
			if (prefix !== site) parts.push(input(fn, site, 1));
			else if (conversions.length === 0) continue;
			if (context.remainingEdits < 4 + 2 * conversions.length) continue;
			const editor = CoreEditor.open(context.program, fn.id);
			const proof = fn.instructionEffectRefinement(site)?.proof;
			editor.replaceInstruction(site, "concatStrings", parts, {
				sourcePosition: fn.instructionSourcePosition(site),
			});
			removeUnsharedProof(editor, fn, proof);
			if (prefix !== site) removeInstructionAndOwnedProof(editor, fn, prefix);
			for (const conversion of conversions)
				removeInstructionAndOwnedProof(editor, fn, conversion);
			return editor.commit();
		}
		return undefined;
	},
};
