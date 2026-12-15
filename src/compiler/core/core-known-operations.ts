import { builtinWorldAssumptions } from "../shared/builtin-assumptions.ts";
import type { KnownArgumentMode } from "../shared/known-operations.ts";
import { knownOperationCall, knownOperationIndex } from "../shared/known-operations.ts";
import { getPrimordialCatalog } from "../shared/primordial-catalog-data.ts";
import {
	provePrimordialAccess,
	primordialNode,
	primordialNodeAvailable,
	primordialConstantDescription,
	primordialNodeAt,
} from "../shared/primordial-catalog.ts";
import type { PrimordialKey } from "../shared/primordial-catalog.ts";
import type { StaticDescriptionId } from "../shared/static-values.ts";
import { CoreEditor } from "./core-editor.ts";
import type { CoreAttributeValue, CoreInstructionId, CoreValueId } from "./core-ir.ts";
import { coreInstructionId } from "./core-ir.ts";
import * as Op from "./core-opcode-ids.ts";
import { CORE_O2_PASS_BUDGETS } from "./core-optimization-families.ts";
import type { CoreFunctionPass } from "./core-pass.ts";
import {
	coreStaticMemberOperation,
	coreStaticConstantOperation,
} from "./core-static-value-selection.ts";
import type { CoreStaticMemberOperation } from "./core-static-value-selection.ts";
import { CORE_STATIC_VALUE_ANALYSIS } from "./core-static-values.ts";
import type { CoreStaticValueAnalysis } from "./core-static-values.ts";
import type { CoreFunctionStore } from "./core-store.ts";
import type { CoreProgram } from "./core-store.ts";

const invocationAdapters = new Set([
	"Function.prototype.call",
	"Function.prototype.apply",
	"Reflect.apply",
	"Reflect.construct",
]);

// A comparator call keeps its loaded callee: region selection nominates comparators for
// the native sort kernels by the `sort`/`toSorted` property call, and a known call would
// save only one dispatch next to the sort itself.
const comparatorSorts = new Set([
	"Array.prototype.sort",
	"Array.prototype.toSorted",
	"Int8Array.prototype.[[Prototype]].sort",
	"Int8Array.prototype.[[Prototype]].toSorted",
]);

type Argument = CoreValueId | CoreStaticMemberOperation;
const undefinedArgument: CoreStaticMemberOperation = {
	opcode: "createUndefined",
	inputs: [],
};

interface InvocationTarget {
	readonly operation: string;
	readonly receiver?: Argument;
	readonly leading: ReadonlyArray<Argument>;
}

function invocationTarget(
	analysis: CoreStaticValueAnalysis,
	fn: CoreFunctionStore,
	value: CoreValueId,
	depth = 0,
): InvocationTarget | undefined {
	if (depth > 8) return undefined;
	const fact = analysis.query(value);
	if (
		fact.kind === "known" &&
		fact.canonical !== undefined &&
		knownOperationIndex(fact.canonical) !== undefined
	)
		return { operation: fact.canonical, leading: [] };
	if (fn.kernel.valueDefinitionKind(value) !== 1) return undefined;
	const definition = coreInstructionId(fn.kernel.valueDefinitionOwner(value));
	const opcode = fn.instructionOpcode(definition) | 0,
		args = inputs(fn, definition);
	if (opcode === Op.move) return invocationTarget(analysis, fn, args[0]!, depth + 1);
	let binding: ReadonlyArray<CoreValueId>;
	if (
		opcode === Op.callKnown &&
		fn.instructionAttributes(definition).operation === "Function.prototype.bind" &&
		fn.instructionAttributes(definition).argumentMode === undefined
	)
		binding = args;
	else if (opcode === Op.call) {
		const callee = analysis.query(args[0]!);
		if (callee.kind !== "known" || callee.canonical !== "Function.prototype.bind")
			return undefined;
		binding = args.slice(1);
	} else return undefined;
	const target = invocationTarget(analysis, fn, binding[0]!, depth + 1);
	return target === undefined
		? undefined
		: {
				operation: target.operation,
				receiver: target.receiver ?? binding[1] ?? undefinedArgument,
				leading: [...target.leading, ...binding.slice(2)],
			};
}

function argumentList(
	program: CoreProgram,
	analysis: CoreStaticValueAnalysis,
	value: CoreValueId | undefined,
	consumer: CoreInstructionId,
	nullable: boolean,
): ReadonlyArray<Argument> | undefined {
	if (value === undefined) return nullable ? [] : undefined;
	const fact = analysis.queryAt(value, consumer);
	if (fact.kind !== "known") return undefined;
	if (nullable && (fact.brand === "undefined" || fact.brand === "null")) return [];
	const description = program.staticDescriptions.description(fact.description);
	if (
		description.kind !== "array" ||
		description.length === null ||
		description.length > 64 ||
		description.ownKeysComplete === false
	)
		return undefined;
	const arguments_: Array<Argument> = [];
	for (let index = 0; index < description.length; index++) {
		const property = description.properties.find(
			(property) => property.key === String(index),
		);
		if (property === undefined) {
			if (analysis.inherited(fact, String(index))?.kind !== "absent") return undefined;
			arguments_.push(undefinedArgument);
		} else {
			if (property.descriptor.kind !== "data") return undefined;
			const operation = coreStaticMemberOperation(
				program,
				property.descriptor.value,
				fact.operands,
			);
			if (operation === undefined) return undefined;
			arguments_.push(operation);
		}
	}
	analysis.verify(fact, consumer);
	return arguments_;
}

function inputs(
	fn: CoreFunctionStore,
	instruction: CoreInstructionId,
): Array<CoreValueId> {
	const start = fn.kernel.instructionOperandStart(instruction);
	return Array.from(
		{ length: fn.kernel.instructionOperandCount(instruction) },
		(_, index) => fn.kernel.operandAt(start + index),
	);
}

function propertyKey(
	analysis: CoreStaticValueAnalysis,
	fn: CoreFunctionStore,
	instruction: CoreInstructionId,
	args: ReadonlyArray<CoreValueId>,
): PrimordialKey | undefined {
	if (fn.instructionOpcodeName(instruction).endsWith("Static"))
		return analysis.string(fn.instructionAttributes(instruction).stringIndex as number);
	const constant = analysis.constant(args[1]!);
	if (constant !== undefined)
		return constant.kind === "undefined" ? "undefined" : String(constant.value);
	const key = analysis.query(args[1]!);
	return key.kind === "known" && key.brand === "symbol" && key.canonical !== undefined
		? { symbol: key.canonical }
		: undefined;
}

const KNOWN_OPERATION_CANDIDATES = [
	"call",
	"callKnown",
	"construct",
	"callSpread",
	"callSpreadIterable",
	"constructSpread",
	"constructSpreadIterable",
	"loadProperty",
	"loadPropertyStatic",
	"loadGlobalProperty",
	"storeProperty",
	"storePropertyStatic",
] as const;

export const resolveKnownOperations: CoreFunctionPass = {
	name: "resolve-known-operations",
	stage: "memory",
	requiredFunctionOpcodesAny: KNOWN_OPERATION_CANDIDATES,
	candidates: { dependencies: ["body"], opcodes: KNOWN_OPERATION_CANDIDATES },
	admission: {
		predicate: "exact primordial operation in a locked single realm",
		hasOpportunity({ compilationContext }) {
			return (
				compilationContext.facts.world.primordialPolicy === "locked" &&
				!compilationContext.facts.world.realms
			);
		},
	},
	requiredAnalyses: [CORE_STATIC_VALUE_ANALYSIS],
	wakesOn: ["body", "memoryEffects", "facts"],
	changes: { cfg: false, calls: true, facts: true, representations: false },
	budget: CORE_O2_PASS_BUDGETS["provenance-escape-scalar-replacement"],
	run(context) {
		const { program, item, compilationContext } = context;
		if (
			compilationContext.facts.world.primordialPolicy !== "locked" ||
			compilationContext.facts.world.realms
		)
			return undefined;
		const fn = program.function(item.function),
			analysis = context.analysis(CORE_STATIC_VALUE_ANALYSIS);
		const plans: Array<{
			instruction: CoreInstructionId;
			opcode: "loadPrimordial" | "call" | "callKnown" | "construct";
			args: ReadonlyArray<Argument>;
			attributes: Record<string, CoreAttributeValue>;
			store?: boolean;
		}> = [];
		const constants: Array<{
			instruction: CoreInstructionId;
			description: StaticDescriptionId;
		}> = [];
		const loadPrimordial = (instruction: CoreInstructionId, nodeIndex: number) => {
			const node = primordialNodeAt(nodeIndex)!;
			plans.push({
				instruction,
				opcode: "loadPrimordial",
				args: [],
				attributes: {
					nodeIndex,
					worldAssumptions: {
						...builtinWorldAssumptions(node[0], "exact-builtin-proof", true),
					},
				},
			});
		};
		const call = (
			instruction: CoreInstructionId,
			operation: string,
			args: ReadonlyArray<Argument>,
			construct = false,
			store = false,
			argumentMode?: KnownArgumentMode,
		) => {
			if (knownOperationIndex(operation) === undefined) return;
			plans.push({
				instruction,
				opcode: "callKnown",
				args,
				store,
				attributes: {
					...(typeof fn.instructionAttributes(instruction).sourceCall === "number"
						? { sourceCall: fn.instructionAttributes(instruction).sourceCall! }
						: {}),
					operation,
					...(construct ? { construct: true } : {}),
					...(argumentMode === undefined ? {} : { argumentMode }),
					knownBuiltinCall: knownOperationCall(
						operation,
						fn.id,
					) as unknown as CoreAttributeValue,
					worldAssumptions: {
						...builtinWorldAssumptions(operation, "exact-builtin-proof", true),
					},
				},
			});
		};
		const directInvocation = (
			instruction: CoreInstructionId,
			opcode: "call" | "construct",
			args: ReadonlyArray<Argument>,
		) => {
			plans.push({
				instruction,
				opcode,
				args,
				attributes:
					typeof fn.instructionAttributes(instruction).sourceCall === "number"
						? { sourceCall: fn.instructionAttributes(instruction).sourceCall! }
						: {},
			});
		};
		for (const instruction of context.instructions()) {
			if (plans.length + constants.length * 2 + 2 > context.remainingEdits) break;
			if (fn.instructionCode(instruction) < 0) continue;
			const opcode = fn.instructionOpcodeName(instruction),
				args = inputs(fn, instruction);
			const attributes =
				opcode === "callKnown" ? fn.instructionAttributes(instruction) : undefined;
			if (
				typeof attributes?.operation === "string" &&
				args.length === 2 &&
				(attributes.argumentMode === "array-like" ||
					attributes.argumentMode === "nullable-array-like")
			) {
				const list = argumentList(
					program,
					analysis,
					args[1],
					instruction,
					attributes.argumentMode === "nullable-array-like",
				);
				if (list !== undefined) {
					call(
						instruction,
						attributes.operation,
						[args[0]!, ...list],
						attributes.construct === true,
					);
					continue;
				}
			}
			if (
				(attributes?.operation === "Object.getPrototypeOf" ||
					attributes?.operation === "Reflect.getPrototypeOf") &&
				attributes.construct !== true &&
				attributes.argumentMode === undefined &&
				args[1] !== undefined
			) {
				const base = analysis.queryAt(args[1], instruction);
				if (base.kind !== "known") continue;
				if (
					base.privateUntilObservation &&
					base.prototype.kind === "intrinsic" &&
					base.prototype.id === "Object.prototype" &&
					base.identity?.kind === "fresh-per-evaluation" &&
					base.identity.function === fn.id &&
					fn.kernel.valueDefinitionKind(base.identity.value) === 1
				) {
					const origin = base.identity.value;
					const allocation = coreInstructionId(fn.kernel.valueDefinitionOwner(origin));
					const producer = fn.instructionOpcodeName(allocation);
					// Only a query directly after its allocation folds. Between the two, a
					// suspension can hold the literal's field values through the literal
					// itself, and folding a later query would drop that holder.
					if (
						origin === args[1] &&
						fn.instructionNext(allocation) === instruction &&
						(producer === "createObjectShaped" ||
							(producer === "createObject" &&
								fn.kernel.instructionOperandCount(allocation) === 0))
					) {
						analysis.verify(base, instruction);
						const prototype = primordialArgument("Object.prototype");
						plans.push({
							instruction,
							opcode: "loadPrimordial",
							args: prototype.inputs,
							attributes: prototype.attributes,
						});
						continue;
					}
				}
				if (base.canonical === undefined) continue;
				const node = primordialNode(base.canonical);
				// Locking an object fixes its prototype. The global object and well-known
				// symbols also have catalog identities, but lack this object guarantee.
				if (node === undefined || (node[2] & 1) === 0) continue;
				analysis.verify(base, instruction);
				if (node[1] === -1) {
					constants.push({
						instruction,
						description: program.staticDescriptions.intern({ kind: "null" }),
					});
				} else if (
					primordialNodeAvailable(
						compilationContext.facts.world,
						primordialNodeAt(node[1])![0],
					)
				) {
					loadPrimordial(instruction, node[1]);
				}
				continue;
			}
			const knownAdapter =
				attributes !== undefined &&
				attributes.construct !== true &&
				typeof attributes.operation === "string" &&
				invocationAdapters.has(attributes.operation) &&
				(attributes.argumentMode === undefined ||
					(attributes.operation === "Function.prototype.call" &&
						attributes.argumentMode === "iterable" &&
						args.length > 2))
					? attributes.operation
					: undefined;
			if (
				knownAdapter !== undefined ||
				opcode === "call" ||
				opcode === "construct" ||
				opcode === "callSpread" ||
				opcode === "callSpreadIterable" ||
				opcode === "constructSpread" ||
				opcode === "constructSpreadIterable"
			) {
				let target: InvocationTarget | undefined =
					knownAdapter === undefined
						? invocationTarget(analysis, fn, args[0]!)
						: { operation: knownAdapter, leading: [] };
				if (target === undefined) continue;
				const loadedOperation = target.operation;
				let construct =
					opcode === "construct" ||
					opcode === "constructSpread" ||
					opcode === "constructSpreadIterable";
				const invocation = knownAdapter === undefined ? args.slice(1) : args;
				let receiver: Argument = construct ? args[0]! : invocation[0]!;
				let arguments_: ReadonlyArray<Argument> =
					opcode === "constructSpreadIterable"
						? [...args.slice(2), args[1]!]
						: construct
							? invocation
							: opcode === "callSpreadIterable"
								? [...args.slice(3), args[2]!]
								: invocation.slice(1);
				let argumentMode: KnownArgumentMode | undefined =
					opcode === "callSpreadIterable" ||
					opcode === "constructSpreadIterable" ||
					(knownAdapter !== undefined && attributes?.argumentMode === "iterable")
						? "iterable"
						: opcode.endsWith("Spread")
							? "array"
							: undefined;
				const directCall =
					argumentMode === undefined && (opcode === "call" || knownAdapter !== undefined);
				if (
					target.operation === "Function.prototype.call" &&
					(directCall ||
						(argumentMode === "iterable" &&
							arguments_.length > 1 &&
							target.receiver === undefined &&
							target.leading.length === 0))
				) {
					const invoked = invocationTarget(analysis, fn, invocation[0]!);
					if (invoked !== undefined) {
						target = invoked;
						receiver = arguments_[0] ?? undefinedArgument;
						arguments_ = arguments_.slice(1);
					}
				} else if (directCall && invocationAdapters.has(target.operation)) {
					const reflect = target.operation.startsWith("Reflect.");
					const isConstruct = target.operation === "Reflect.construct";
					const value = invocation[reflect ? 1 : 0];
					const invoked =
						value === undefined ? undefined : invocationTarget(analysis, fn, value);
					const list = argumentList(
						program,
						analysis,
						invocation[isConstruct ? 2 : reflect ? 3 : 2],
						instruction,
						!reflect,
					);
					if (invoked === undefined && value !== undefined && list !== undefined) {
						if (isConstruct) {
							const explicitNewTarget = invocation[3];
							if (explicitNewTarget === undefined || explicitNewTarget === value) {
								directInvocation(instruction, "construct", [value, ...list]);
								continue;
							}
						} else {
							directInvocation(instruction, "call", [
								value,
								invocation[reflect ? 2 : 1] ?? undefinedArgument,
								...list,
							]);
							continue;
						}
					}
					if (invoked !== undefined) {
						target = invoked;
						construct = isConstruct;
						receiver = isConstruct
							? (invocation[3] ?? value!)
							: (invocation[reflect ? 2 : 1] ?? undefinedArgument);
						arguments_ = list ?? [
							invocation[isConstruct ? 2 : reflect ? 3 : 2] ?? undefinedArgument,
						];
						if (list === undefined)
							argumentMode = reflect ? "array-like" : "nullable-array-like";
						if (construct && invoked.receiver !== undefined && receiver === value)
							receiver = primordialArgument(invoked.operation);
					}
				}
				if (target.operation === knownAdapter) continue;
				if (
					opcode === "call" &&
					(loadedOperation === target.operation ||
						loadedOperation === "Function.prototype.call") &&
					argumentMode === undefined &&
					arguments_.length === 1 &&
					comparatorSorts.has(target.operation)
				)
					continue;
				if (target.receiver !== undefined) {
					if (!construct) receiver = target.receiver;
					else if (receiver === args[0]) receiver = primordialArgument(target.operation);
				}
				call(
					instruction,
					target.operation,
					[receiver, ...target.leading, ...arguments_],
					construct,
					false,
					argumentMode,
				);
				continue;
			}
			if (opcode === "loadGlobalProperty") {
				const fact = analysis.query(
					fn.kernel.resultAt(fn.kernel.instructionResultStart(instruction)),
				);
				if (fact.kind === "known" && fact.canonical !== undefined) {
					const operation = primordialArgument(fact.canonical);
					const node = primordialNodeAt(operation.attributes.nodeIndex);
					if (node === undefined || (node[2] & 9) === 0) continue;
					plans.push({
						instruction,
						opcode: "loadPrimordial",
						args: [],
						attributes: { ...operation.attributes },
					});
				}
				continue;
			}
			const store = opcode === "storeProperty" || opcode === "storePropertyStatic";
			const reflectGet =
				attributes?.operation === "Reflect.get" &&
				attributes.construct !== true &&
				attributes.argumentMode === undefined &&
				args[2] !== undefined;
			if (
				!store &&
				!reflectGet &&
				opcode !== "loadProperty" &&
				opcode !== "loadPropertyStatic"
			)
				continue;
			const lookupArgs = reflectGet ? args.slice(1) : args;
			if (fn.excludesStaticValue(compilationContext, lookupArgs[0]!)) continue;
			const key = propertyKey(analysis, fn, instruction, lookupArgs);
			if (key === undefined) continue;
			const base = analysis.queryAt(lookupArgs[0]!, instruction);
			if (base.kind !== "known") continue;
			if (
				reflectGet &&
				(base.canonical === undefined ||
					(base.brand !== "object" &&
						base.brand !== "function" &&
						base.brand !== "array"))
			)
				continue;
			const proof =
				base.canonical === undefined || base.brand === "symbol"
					? analysis.inherited(base, key)
					: provePrimordialAccess(
							compilationContext.facts.world,
							{ kind: "intrinsic", id: base.canonical, realm: "current" },
							key,
						);
			const resolution = proof?.resolution;
			if (resolution === undefined) continue;
			analysis.verify(base, instruction);
			if (store) {
				if (resolution.setter !== undefined)
					call(
						instruction,
						resolution.setter[0],
						[args[0]!, args[args.length - 1]!],
						false,
						true,
					);
			} else if (resolution.getter !== undefined) {
				call(instruction, resolution.getter[0], [
					reflectGet ? (args[3] ?? args[1]!) : args[0]!,
				]);
			} else if (resolution.value !== undefined && (resolution.value[2] & 9) !== 0) {
				const nodeIndex =
					typeof resolution.descriptor[2] === "number" ? resolution.descriptor[2] : -1;
				if (primordialNodeAt(nodeIndex) !== resolution.value)
					throw new Error("Invalid primordial reference");
				loadPrimordial(instruction, nodeIndex);
			} else {
				const description = primordialConstantDescription(resolution.descriptor[2]);
				if (description !== undefined)
					constants.push({
						instruction,
						description: program.staticDescriptions.intern(description),
					});
			}
		}
		if (plans.length === 0 && constants.length === 0) return undefined;
		const editor = CoreEditor.open(program, fn.id);
		for (const plan of constants) {
			const constant = coreStaticConstantOperation(program, plan.description, editor);
			if (constant !== undefined)
				editor.replaceInstruction(plan.instruction, constant.opcode, constant.inputs, {
					attributes: constant.attributes,
				});
		}
		for (const plan of plans) {
			const options = {
				attributes: plan.attributes,
				sourcePosition: fn.instructionSourcePosition(plan.instruction),
			};
			const args = plan.args.map((argument) =>
				typeof argument === "number"
					? argument
					: editor.insertInstruction(
							fn.instructionBlock(plan.instruction),
							plan.instruction,
							argument.opcode,
							argument.inputs,
							{ attributes: argument.attributes },
						).outputs[0]!,
			);
			if (plan.store) {
				editor.insertInstruction(
					fn.instructionBlock(plan.instruction),
					plan.instruction,
					plan.opcode,
					args,
					options,
				);
				editor.removeInstruction(plan.instruction);
			} else editor.replaceInstruction(plan.instruction, plan.opcode, args, options);
		}
		return editor.commit();
	},
};

function primordialArgument(operation: string) {
	const nodeIndex = getPrimordialCatalog().nodes.findIndex(
		(node) => node?.[0] === operation,
	);
	return {
		opcode: "loadPrimordial",
		inputs: [],
		attributes: {
			nodeIndex,
			worldAssumptions: {
				...builtinWorldAssumptions(operation, "exact-builtin-proof", true),
			},
		},
	} satisfies CoreStaticMemberOperation;
}
