import type { ReadAccessorSummary } from "../shared/effect-summary.ts";
import type { CoreControlFlow } from "./core-ir-control-flow.ts";
import { coreTerminatorInput } from "./core-ir-control-flow.ts";
import { coreInstructionId } from "./core-ir.ts";
import type { CoreBlockId, CoreInstructionId, CoreValueId } from "./core-ir.ts";
import type { CoreFunctionStore } from "./core-store.ts";

export type GuardedReadValue =
	| { readonly kind: "receiver" }
	| { readonly kind: "argument"; readonly index: number }
	| { readonly kind: "step"; readonly index: number }
	| { readonly kind: "number"; readonly value: number }
	| { readonly kind: "string"; readonly stringIndex: number }
	| { readonly kind: "undefined" }
	| { readonly kind: "null" };

/**
 * One step of a guarded accessor's hot path, in the accessor's own order. Steps never
 * write or call user code, so a caller may run them and, at any failed read or
 * `require`, still make the original call, which then sees the state the steps saw.
 * A private step names its key by the private name's module global.
 */
export type GuardedReadStep =
	| { readonly kind: "private"; readonly object: GuardedReadValue; readonly slot: number }
	| {
			readonly kind: "named";
			readonly object: GuardedReadValue;
			readonly stringIndex: number;
	  }
	| {
			readonly kind: "indexed";
			readonly object: GuardedReadValue;
			readonly key: GuardedReadValue;
	  }
	| {
			readonly kind: "binary";
			readonly operator: string;
			readonly left: GuardedReadValue;
			readonly right: GuardedReadValue;
	  }
	| {
			readonly kind: "require";
			readonly condition: GuardedReadValue;
			readonly truthy: boolean;
	  }
	| {
			readonly kind: "select";
			readonly condition: GuardedReadValue;
			readonly consequent: GuardedReadValue;
			readonly alternate: GuardedReadValue;
	  };

/** The path an accessor takes when none of its guards fail, such as a retired-store check. */
export interface GuardedReadAccessorSummary {
	readonly steps: ReadonlyArray<GuardedReadStep>;
	readonly result: GuardedReadValue;
}

const GUARDED_READ_COMPARISONS: ReadonlySet<string> = new Set([
	"<",
	"<=",
	">",
	">=",
	"==",
	"===",
	"!=",
	"!==",
]);

const GUARDED_READ_OPCODES: ReadonlySet<string> = new Set([
	"loadThis",
	"move",
	"createNumber",
	"createF64",
	"createString",
	"createUndefined",
	"createNull",
	"loadGlobal",
	"loadPrivate",
	"loadPropertyStatic",
	"loadProperty",
	"binary",
]);

const GUARDED_READ_CONSTANT_OPCODES: ReadonlySet<string> = new Set([
	"move",
	"createNumber",
	"createF64",
	"createString",
	"createUndefined",
	"createNull",
]);

/** Whether a guarded-read step yields a boolean rather than a boxed value. */
export function guardedReadStepIsComparison(step: GuardedReadStep): boolean {
	return step.kind === "binary" && GUARDED_READ_COMPARISONS.has(step.operator);
}

/**
 * Summarizes an accessor whose body, past branches that only lead to a call or a
 * throw, is a chain of reads, compares and constants ending in one return. Those
 * branches become `require` steps; a diamond of constants, such as `?? -1`, becomes a
 * `select`. A caller runs the steps and makes the original call when any read or
 * `require` fails, so the accessor's cold paths, including every exception, stay its
 * own. Recognition looks only at the body's shape, never at class or method names.
 *
 * `callee` gives the summary of a call's single exact target, such as a private
 * helper that validates an id. Its steps join the chain with the target's receiver
 * and parameters bound to the call's, since running them has no effect either.
 * `helper` admits a summary without reads of its own, which only a caller splices.
 */
export function coreGuardedReadAccessorSummary(
	fn: CoreFunctionStore,
	cfg: CoreControlFlow,
	callee?: (call: CoreInstructionId) => GuardedReadAccessorSummary | undefined,
	helper = false,
): GuardedReadAccessorSummary | undefined {
	if (
		!fn.metadata.strict ||
		fn.metadata.lexicalThis ||
		fn.isAsync ||
		fn.isGenerator ||
		fn.parameterCount > 4 ||
		fn.metadata.capturedCount !== 0 ||
		fn.metadata.isClassConstructor ||
		cfg.reachable.size > 16 ||
		cfg.loops.length > 0 ||
		cfg.irreducibleCycles.length > 0
	)
		return undefined;
	const values = new Map<CoreValueId, GuardedReadValue>();
	for (let index = 0; index < fn.parameterCount; index++)
		values.set(fn.kernel.functionParameter(index), { kind: "argument", index });
	const privateKeys = new Map<CoreValueId, number>();
	const steps: Array<GuardedReadStep> = [];
	const push = (step: GuardedReadStep): GuardedReadValue => {
		steps.push(Object.freeze(step));
		return { kind: "step", index: steps.length - 1 };
	};
	const operand = (instruction: CoreInstructionId, index: number): CoreValueId =>
		fn.kernel.operandAt(fn.kernel.instructionOperandStart(instruction) + index);
	const comparison = (value: GuardedReadValue | undefined): boolean =>
		value?.kind === "step" && guardedReadStepIsComparison(steps[value.index]!);
	// A boolean-valued compare feeds only branches and selects; every other value stays boxed.
	const boxed = (value: GuardedReadValue | undefined): value is GuardedReadValue =>
		value !== undefined && !comparison(value);
	const onlyPrivateKey = (value: CoreValueId): boolean => {
		if (fn.kernel.valueHandlerUseCount(value) > 0) return false;
		let uses = 0;
		for (
			let use = fn.kernel.valueFirstUse(value);
			use >= 0;
			use = fn.kernel.useNext(use)
		) {
			const user = fn.kernel.useInstruction(use);
			if (
				fn.instructionKind(user) !== "operation" ||
				fn.instructionOpcodeName(user) !== "loadPrivate" ||
				operand(user, 1) !== value ||
				operand(user, 0) === value
			)
				return false;
			uses++;
		}
		return uses > 0;
	};
	// A callee value whose only uses call it, which `callee` may resolve.
	const callees = new Set<CoreValueId>();
	const onlyCallee = (value: CoreValueId): boolean => {
		if (callee === undefined || fn.kernel.valueHandlerUseCount(value) > 0) return false;
		let uses = 0;
		for (
			let use = fn.kernel.valueFirstUse(value);
			use >= 0;
			use = fn.kernel.useNext(use)
		) {
			const user = fn.kernel.useInstruction(use);
			const transfer =
				fn.instructionKind(user) === "operation"
					? fn.registry.byId(fn.instructionOpcode(user)).callTransfer
					: undefined;
			if (transfer === undefined || operand(user, transfer.calleeOperand) !== value)
				return false;
			uses++;
		}
		return uses > 0;
	};
	const splice = (instruction: CoreInstructionId): GuardedReadValue | undefined => {
		const transfer = fn.registry.byId(fn.instructionOpcode(instruction)).callTransfer;
		if (
			transfer?.invocation !== "call" ||
			transfer.receiverOperand === undefined ||
			transfer.arguments.kind !== "positional" ||
			!callees.has(operand(instruction, transfer.calleeOperand))
		)
			return undefined;
		const summary = callee?.(instruction);
		if (summary === undefined) return undefined;
		const receiver = values.get(operand(instruction, transfer.receiverOperand));
		const parameters: Array<GuardedReadValue> = [];
		for (
			let index = transfer.arguments.firstOperand;
			index < fn.kernel.instructionOperandCount(instruction);
			index++
		) {
			const argument = values.get(operand(instruction, index));
			if (!boxed(argument)) return undefined;
			parameters.push(argument);
		}
		const offset = steps.length;
		let bound = true;
		const bind = (value: GuardedReadValue): GuardedReadValue => {
			switch (value.kind) {
				case "receiver":
					// The target's private reads name the caller's layout only on its receiver.
					if (receiver?.kind !== "receiver") bound = false;
					return value;
				case "argument":
					return parameters[value.index] ?? { kind: "undefined" };
				case "step":
					return { kind: "step", index: value.index + offset };
				default:
					return value;
			}
		};
		for (const step of summary.steps) steps.push(Object.freeze(bindStep(step, bind)));
		const result = bind(summary.result);
		return bound && steps.length <= 32 ? result : undefined;
	};
	const translate = (instruction: CoreInstructionId): boolean => {
		const opcode = fn.instructionOpcodeName(instruction);
		if (
			(!GUARDED_READ_OPCODES.has(opcode) && opcode !== "call") ||
			fn.kernel.instructionResultCount(instruction) !== 1
		)
			return false;
		const output = fn.kernel.resultAt(fn.kernel.instructionResultStart(instruction));
		const representation = fn.valueRepresentation(output);
		// Constants are rematerialized boxed in the caller, whatever their representation here.
		if (
			representation !== "boxed" &&
			representation !== "boolean" &&
			!GUARDED_READ_CONSTANT_OPCODES.has(opcode)
		)
			return false;
		const attributes = fn.instructionAttributes(instruction);
		const input = (index: number) => values.get(operand(instruction, index));
		let value: GuardedReadValue | undefined;
		switch (opcode) {
			case "loadThis":
				value = { kind: "receiver" };
				break;
			case "move":
				value = input(0);
				break;
			case "createNumber":
			case "createF64":
				value =
					typeof attributes.value === "number"
						? { kind: "number", value: attributes.value }
						: undefined;
				break;
			case "createString":
				value =
					typeof attributes.stringIndex === "number"
						? { kind: "string", stringIndex: attributes.stringIndex }
						: undefined;
				break;
			case "createUndefined":
				value = { kind: "undefined" };
				break;
			case "createNull":
				value = { kind: "null" };
				break;
			case "loadGlobal":
				// Only a private name's key or a callee `callee` resolves. A binding that may
				// still be in its TDZ has a `throwIfTdz` use, so neither admits it.
				if (typeof attributes.index !== "number") return false;
				if (onlyPrivateKey(output)) privateKeys.set(output, attributes.index);
				else if (onlyCallee(output)) callees.add(output);
				else return false;
				return true;
			case "call":
				value = splice(instruction);
				break;
			case "loadPrivate": {
				const object = input(0),
					slot = privateKeys.get(operand(instruction, 1));
				if (boxed(object) && slot !== undefined)
					value = push({ kind: "private", object, slot });
				break;
			}
			case "loadPropertyStatic": {
				const object = input(0);
				if (boxed(object) && typeof attributes.stringIndex === "number")
					value = push({ kind: "named", object, stringIndex: attributes.stringIndex });
				break;
			}
			case "loadProperty": {
				const object = input(0),
					key = input(1);
				if (!boxed(object) || !boxed(key)) break;
				value =
					key.kind === "string"
						? push({ kind: "named", object, stringIndex: key.stringIndex })
						: push({ kind: "indexed", object, key });
				break;
			}
			case "binary": {
				const left = input(0),
					right = input(1),
					operator = attributes.operator;
				if (
					typeof operator === "string" &&
					GUARDED_READ_COMPARISONS.has(operator) &&
					boxed(left) &&
					boxed(right)
				)
					value = push({ kind: "binary", operator, left, right });
				break;
			}
		}
		if (value === undefined || steps.length > 32) return false;
		values.set(output, value);
		return true;
	};
	const visited = new Set<CoreBlockId>();
	const enter = (edge: {
		readonly block: CoreBlockId;
		readonly arguments: ReadonlyArray<CoreValueId>;
	}): boolean => {
		if (
			visited.has(edge.block) ||
			visited.size >= 10 ||
			fn.kernel.blockHandlerBlock(edge.block) !== undefined
		)
			return false;
		visited.add(edge.block);
		const start = fn.kernel.blockParameterStart(edge.block);
		// The entry block's parameters are the function's own.
		for (
			let index = 0;
			edge.block !== fn.entry && index < fn.kernel.blockParameterCount(edge.block);
			index++
		) {
			const argument = values.get(edge.arguments[index]!);
			if (argument === undefined) return false;
			values.set(fn.kernel.blockParameterValue(start + index), argument);
		}
		for (const instruction of fn.bodyInstructionIds(edge.block))
			if (!translate(instruction)) return false;
		return true;
	};
	const kind = (block: CoreBlockId) => fn.instructionKind(fn.blockTerminator(block));
	const cold = (block: CoreBlockId): boolean =>
		kind(block) === "throw" ||
		[...fn.bodyInstructionIds(block)].some(
			(instruction) => !GUARDED_READ_OPCODES.has(fn.instructionOpcodeName(instruction)),
		);
	const constants = (block: CoreBlockId): boolean =>
		kind(block) === "jump" &&
		fn.kernel.blockParameterCount(block) === 0 &&
		[...fn.bodyInstructionIds(block)].every((instruction) =>
			GUARDED_READ_CONSTANT_OPCODES.has(fn.instructionOpcodeName(instruction)),
		);
	const returns = (block: CoreBlockId): boolean =>
		kind(block) === "return" && !cold(block);
	const constantValue = (value: CoreValueId): boolean => {
		if (fn.kernel.valueDefinitionKind(value) !== 1) return false;
		const opcode = fn.instructionOpcodeName(
			coreInstructionId(fn.kernel.valueDefinitionOwner(value)),
		);
		return opcode !== "move" && GUARDED_READ_CONSTANT_OPCODES.has(opcode);
	};
	const returnsConstant = (
		edge: { readonly block: CoreBlockId; readonly arguments: ReadonlyArray<CoreValueId> },
		depth = 0,
	): boolean => {
		const start = fn.kernel.blockParameterStart(edge.block);
		const resolve = (value: CoreValueId): CoreValueId => {
			for (let index = 0; index < fn.kernel.blockParameterCount(edge.block); index++)
				if (fn.kernel.blockParameterValue(start + index) === value)
					return edge.arguments[index] ?? value;
			return value;
		};
		if (!constants(edge.block) && kind(edge.block) !== "return") return false;
		if (
			[...fn.bodyInstructionIds(edge.block)].some(
				(instruction) =>
					!GUARDED_READ_CONSTANT_OPCODES.has(fn.instructionOpcodeName(instruction)),
			)
		)
			return false;
		const terminator = coreTerminatorInput(fn, fn.blockTerminator(edge.block));
		if (terminator.kind === "return") return constantValue(resolve(terminator.value));
		return (
			terminator.kind === "jump" &&
			depth < 2 &&
			returnsConstant(
				{
					block: terminator.edge.block,
					arguments: terminator.edge.arguments.map(resolve),
				},
				depth + 1,
			)
		);
	};
	let block = fn.entry;
	if (!enter({ block, arguments: [] })) return undefined;
	for (;;) {
		const terminator = coreTerminatorInput(fn, fn.blockTerminator(block));
		if (terminator.kind === "return") {
			const result = values.get(terminator.value);
			if (
				!boxed(result) ||
				(!helper &&
					!steps.some(
						(step) =>
							step.kind === "private" || step.kind === "named" || step.kind === "indexed",
					))
			)
				return undefined;
			return Object.freeze({ steps: Object.freeze(steps), result });
		}
		if (terminator.kind === "jump") {
			if (!enter(terminator.edge)) return undefined;
			block = terminator.edge.block;
			continue;
		}
		if (terminator.kind !== "branch") return undefined;
		const condition = values.get(terminator.condition);
		if (condition === undefined) return undefined;
		const { consequent, alternate } = terminator;
		const coldConsequent = cold(consequent.block),
			coldAlternate = cold(alternate.block);
		let next: typeof consequent;
		if (coldConsequent && coldAlternate) return undefined;
		if (coldConsequent || coldAlternate) {
			next = coldConsequent ? alternate : consequent;
			const away = coldConsequent ? consequent : alternate;
			// A call whose result the accessor returns, as in `x < 0 ? undefined : wrap(x)`, is
			// likely the common path; summarizing the constant would make most calls bail.
			const leaving = coreTerminatorInput(fn, fn.blockTerminator(away.block));
			if (
				leaving.kind === "jump" &&
				leaving.edge.arguments.length > 0 &&
				returnsConstant(next)
			)
				return undefined;
			push({ kind: "require", condition, truthy: coldAlternate });
		} else {
			// Constant arms that rejoin, as `x ?? -1` lowers, select their arguments.
			const rejoin = (edge: typeof consequent) => {
				if (!constants(edge.block)) return edge;
				if (!enter(edge)) return undefined;
				const jump = coreTerminatorInput(fn, fn.blockTerminator(edge.block));
				return jump.kind === "jump" ? jump.edge : undefined;
			};
			const whenTrue = rejoin(consequent),
				whenFalse = rejoin(alternate);
			if (whenTrue === undefined || whenFalse === undefined) return undefined;
			if (whenTrue.block === whenFalse.block) {
				const merge = whenTrue.block;
				if (visited.has(merge) || fn.kernel.blockHandlerBlock(merge) !== undefined)
					return undefined;
				visited.add(merge);
				const start = fn.kernel.blockParameterStart(merge);
				for (let index = 0; index < fn.kernel.blockParameterCount(merge); index++) {
					const left = values.get(whenTrue.arguments[index]!),
						right = values.get(whenFalse.arguments[index]!);
					if (!boxed(left) || !boxed(right)) return undefined;
					values.set(
						fn.kernel.blockParameterValue(start + index),
						left === right
							? left
							: push({ kind: "select", condition, consequent: left, alternate: right }),
					);
				}
				for (const instruction of fn.bodyInstructionIds(merge))
					if (!translate(instruction)) return undefined;
				block = merge;
				continue;
			}
			// Two exits: keep the one that returns at once, such as `"operation"` for an opcode.
			if (whenTrue !== consequent || whenFalse !== alternate) return undefined;
			const trueReturns = returns(consequent.block),
				falseReturns = returns(alternate.block);
			if (trueReturns === falseReturns) return undefined;
			push({ kind: "require", condition, truthy: trueReturns });
			next = trueReturns ? consequent : alternate;
		}
		if (!enter(next)) return undefined;
		block = next.block;
	}
}

function bindStep(
	step: GuardedReadStep,
	bind: (value: GuardedReadValue) => GuardedReadValue,
): GuardedReadStep {
	switch (step.kind) {
		case "private":
			return { ...step, object: bind(step.object) };
		case "named":
			return { ...step, object: bind(step.object) };
		case "indexed":
			return { ...step, object: bind(step.object), key: bind(step.key) };
		case "binary":
			return { ...step, left: bind(step.left), right: bind(step.right) };
		case "require":
			return { ...step, condition: bind(step.condition) };
		case "select":
			return {
				...step,
				condition: bind(step.condition),
				consequent: bind(step.consequent),
				alternate: bind(step.alternate),
			};
	}
}

/** A pure read chain as guarded steps, so both kinds of accessor share one lowering. */
export function guardedReadChain(
	summary: ReadAccessorSummary,
): GuardedReadAccessorSummary {
	const steps: Array<GuardedReadStep> = [];
	let value: GuardedReadValue = { kind: "receiver" };
	for (const read of summary.reads) {
		steps.push(
			read.kind === "private"
				? { kind: "private", object: value, slot: read.slot }
				: read.kind === "named"
					? { kind: "named", object: value, stringIndex: read.stringIndex }
					: {
							kind: "indexed",
							object: value,
							key: { kind: "argument", index: read.argument },
						},
		);
		value = { kind: "step", index: steps.length - 1 };
	}
	const fallback = summary.defaultValue;
	if (fallback !== undefined) {
		steps.push({
			kind: "binary",
			operator: "==",
			left: value,
			right: { kind: "undefined" },
		});
		steps.push({
			kind: "select",
			condition: { kind: "step", index: steps.length - 1 },
			consequent:
				fallback.kind === "number" ? { kind: "number", value: fallback.value } : fallback,
			alternate: value,
		});
		value = { kind: "step", index: steps.length - 1 };
	}
	return { steps, result: value };
}
