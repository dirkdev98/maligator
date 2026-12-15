import { unconfinedDynamicCode } from "../shared/compiler-facts.ts";
import { wellKnownSymbolDescription } from "../shared/primordial-catalog.ts";
import type { CoreCompilationContext } from "./core-compilation.ts";
import type { CoreEditor } from "./core-editor.ts";
import {
	bridges,
	cellKey,
	coreIterationProtocol,
	operands,
	parameters,
	privacyIndex,
	results,
	uses,
} from "./core-generator-fusion.ts";
import type { CoreIterationProtocol, PrivacyIndex } from "./core-generator-fusion.ts";
import { coreUnscopedInstructionAttributes } from "./core-internal-attributes.ts";
import { buildCoreControlFlow, coreTerminatorInput } from "./core-ir-control-flow.ts";
import type { CoreControlFlow } from "./core-ir-control-flow.ts";
import type { CoreProgramSummaries } from "./core-ir-summaries.ts";
import { coreInstructionId } from "./core-ir.ts";
import type {
	CoreBlockId,
	CoreEdge,
	CoreExceptionHandler,
	CoreFunctionId,
	CoreInstructionId,
	CoreRepresentation,
	CoreValueId,
} from "./core-ir.ts";
import { coreFunctionVersionsAreCurrent } from "./core-store.ts";
import type {
	CoreFunctionStore,
	CoreFunctionVersions,
	CoreProgram,
} from "./core-store.ts";

/**
 * A traversal over a private iterable literal whose `[Symbol.iterator]` method
 * returns a `{ next, return }` literal of its own closures. The fusion inlines the
 * factory at GetIterator, `next` at the step and `return` at each close, and keeps
 * the factory's cells as values the loop threads, so neither the iterator, its
 * closures, their environment nor the result objects are allocated.
 */
export interface CoreIterableFusion extends CoreIterationProtocol {
	readonly factory: CoreFunctionId;
	readonly next: CoreFunctionId;
	readonly return: CoreFunctionId;
	readonly versions: ReadonlyArray<{
		readonly function: CoreFunctionId;
		readonly versions: CoreFunctionVersions;
	}>;
	readonly functionsVersion: number;
	readonly dataVersion: number;
	readonly cost: number;
}

/**
 * Operations whose meaning does not depend on the activation they run in, so a
 * copy in the consumer's frame behaves as the original did in the callee's.
 */
const RELOCATABLE = new Set([
	"createNumber",
	"createI32",
	"createF64",
	"createBoolean",
	"createUndefined",
	"createNull",
	"createString",
	"createEmpty",
	"move",
	"rootUse",
	"binary",
	"unary",
	"throwIfTdz",
	"loadCaptured",
	"storeCaptured",
	"loadGlobal",
	"storeGlobal",
	"createObject",
	"createObjectShaped",
	"loadPropertyStatic",
	"storePropertyStatic",
	"loadProperty",
	"storeProperty",
	"typeofCompare",
]);

const ENVIRONMENT_REBINDS = new Set(["envPush", "envCopy", "envPop", "envRestore"]);

const BOOLEAN_OPERATORS = new Set(["<", "<=", ">", ">=", "==", "!=", "===", "!=="]);

const MAX_BLOCKS = 16;
const MAX_INSTRUCTIONS = 64;

function definition(
	fn: CoreFunctionStore,
	value: CoreValueId,
): CoreInstructionId | undefined {
	return fn.kernel.valueDefinitionKind(value) === 1
		? coreInstructionId(fn.kernel.valueDefinitionOwner(value))
		: undefined;
}

function opcodeOf(fn: CoreFunctionStore, value: CoreValueId): string | undefined {
	const instruction = definition(fn, value);
	return instruction === undefined ? undefined : fn.instructionOpcodeName(instruction);
}

/** The opcode of a use, which may also be a terminator. */
function useOpcode(
	fn: CoreFunctionStore,
	instruction: CoreInstructionId,
): string | undefined {
	return fn.instructionKind(instruction) === "operation"
		? fn.instructionOpcodeName(instruction)
		: undefined;
}

function soleUse(
	fn: CoreFunctionStore,
	value: CoreValueId,
): { instruction: CoreInstructionId; position: number } | undefined {
	if (fn.kernel.valueHandlerUseCount(value) !== 0) return undefined;
	const all = uses(fn, value);
	return all.length === 1 ? all[0] : undefined;
}

/** The literal's own keys, in order, paired with their field values. */
function shapedFields(
	program: CoreProgram,
	fn: CoreFunctionStore,
	instruction: CoreInstructionId,
): Map<string, CoreValueId> | undefined {
	if (fn.instructionOpcodeName(instruction) !== "createObjectShaped") return undefined;
	const keys = fn.instructionAttributes(instruction).keyStringIndices;
	const inputs = operands(fn, instruction);
	if (!Array.isArray(keys) || keys.length !== inputs.length) return undefined;
	const fields = new Map<string, CoreValueId>();
	for (const [index, key] of keys.entries()) {
		const text = typeof key === "number" ? program.stringConstants[key] : undefined;
		if (text === undefined) return undefined;
		const name = String.fromCharCode(...text);
		if (fields.has(name)) return undefined;
		fields.set(name, inputs[index]!);
	}
	return fields;
}

function isIteratorSymbol(fn: CoreFunctionStore, key: CoreValueId): boolean {
	let instruction = definition(fn, key);
	if (
		instruction !== undefined &&
		fn.instructionOpcodeName(instruction) === "toPropertyKey"
	)
		instruction = definition(fn, operands(fn, instruction)[1]!);
	if (
		instruction === undefined ||
		fn.instructionOpcodeName(instruction) !== "loadPrimordial"
	)
		return false;
	const assumptions = fn.instructionAttributes(instruction).worldAssumptions;
	return (
		typeof assumptions === "object" &&
		assumptions !== null &&
		!Array.isArray(assumptions) &&
		(assumptions as Record<string, unknown>).operation === "%Symbol.iterator%"
	);
}

/**
 * The factory of every literal a private cell can hold. Each store writes either
 * the binding's dead-zone marker or a fresh literal created by the cell's owning
 * activation, whose only other use defines `[Symbol.iterator]` as a closure of the
 * factory created there too, before the store publishes it. Every load of the cell
 * reaches only GetIterator, so nothing reads or changes the literal afterwards.
 */
function literalFactory(
	program: CoreProgram,
	index: PrivacyIndex,
	cell: string,
): { factory: CoreFunctionId; creator: CoreFunctionId } | undefined {
	const owner = cell.startsWith("captured:") ? Number(cell.split(":")[1]) : undefined;
	let factory: CoreFunctionId | undefined, creator: CoreFunctionId | undefined;
	for (const { function: id, value } of index.loads.get(cell) ?? []) {
		const fn = program.function(id);
		if (fn.kernel.valueHandlerUseCount(value) !== 0) return undefined;
		for (const { instruction, position } of uses(fn, value)) {
			const opcode = useOpcode(fn, instruction);
			if (
				position !== 0 ||
				(opcode !== "getIterator" && opcode !== "throwIfTdz" && opcode !== "rootUse")
			)
				return undefined;
		}
	}
	const stores = index.stores.get(cell) ?? [];
	for (const { function: id, instruction: store } of stores) {
		const fn = program.function(id);
		if (owner !== undefined && id !== owner) return undefined;
		const value = operands(fn, store)[0]!;
		const opcode = opcodeOf(fn, value);
		if (opcode === "createEmpty") continue;
		if (
			opcode !== "createObject" &&
			opcode !== "createObjectShaped" &&
			opcode !== "createObjectWithStaticKeys"
		)
			return undefined;
		if (fn.kernel.valueHandlerUseCount(value) !== 0) return undefined;
		let defined: CoreInstructionId | undefined;
		for (const { instruction, position } of uses(fn, value)) {
			const use = useOpcode(fn, instruction);
			if ((use === "storeCaptured" || use === "storeGlobal") && position === 0) {
				if (cellKey(fn, instruction) !== cell) return undefined;
				continue;
			}
			if (
				opcode === "createObjectWithStaticKeys" ||
				use !== "defineProperty" ||
				position !== 0 ||
				defined !== undefined
			)
				return undefined;
			defined = instruction;
		}
		let methodOperand = 2;
		if (opcode === "createObjectWithStaticKeys") {
			defined = definition(fn, value)!;
			const keys = fn.instructionAttributes(defined).keyIndices as ReadonlyArray<number>;
			if (
				keys.length !== 1 ||
				keys[0]! >= 0 ||
				wellKnownSymbolDescription(~keys[0]!) !== "Symbol.iterator"
			)
				return undefined;
			methodOperand = 0;
		} else if (
			defined === undefined ||
			!isIteratorSymbol(fn, operands(fn, defined)[1]!)
		) {
			return undefined;
		}
		const method = operands(fn, defined)[methodOperand]!;
		if (fn.instructionBlock(defined) !== fn.instructionBlock(store)) return undefined;
		let ordered = false;
		for (
			let at = fn.instructionNext(defined);
			at !== undefined;
			at = fn.instructionNext(at)
		)
			if (at === store) {
				ordered = true;
				break;
			}
		const creation = definition(fn, method);
		if (
			!ordered ||
			creation === undefined ||
			fn.instructionOpcodeName(creation) !== "createFunction" ||
			fn.kernel.valueHandlerUseCount(method) !== 0 ||
			uses(fn, method).some(
				({ instruction, position }) =>
					!(instruction === defined && position === methodOperand) &&
					!(useOpcode(fn, instruction) === "setFunctionName" && position === 0),
			)
		)
			return undefined;
		const target = fn.instructionAttributes(creation).functionIndex;
		if (typeof target !== "number") return undefined;
		if (factory !== undefined && (factory !== target || creator !== id)) return undefined;
		factory = target as CoreFunctionId;
		creator = id;
	}
	if (factory === undefined || creator === undefined) return undefined;
	// A copied per-iteration environment can hand a consumer a literal whose factory
	// closed over an earlier iteration's environment, which the consumer cannot reach.
	const creatorFn = program.function(creator);
	for (const instruction of creatorFn.instructionIds())
		if (
			creatorFn.instructionKind(instruction) === "operation" &&
			ENVIRONMENT_REBINDS.has(creatorFn.instructionOpcodeName(instruction))
		)
			return undefined;
	return { factory, creator };
}

/** Functions whose environments enclose `fn`'s, by their single creators. */
function enclosing(index: PrivacyIndex, fn: CoreFunctionId): ReadonlySet<number> {
	const chain = new Set<number>([fn]);
	for (let current = fn; ;) {
		const creators = index.creations.get(current) ?? [];
		if (creators.length === 0) break;
		const parent = creators[0]!.function;
		if (creators.some((alias) => alias.function !== parent) || chain.has(parent))
			return new Set([fn]);
		chain.add(parent);
		current = parent;
	}
	return chain;
}

/**
 * The parameter an empty block returns, which makes a jump into it a return of
 * the matching argument.
 */
function forwardedReturn(fn: CoreFunctionStore, block: CoreBlockId): number | undefined {
	if (fn.bodyInstructionIds(block)[Symbol.iterator]().next().done !== true)
		return undefined;
	const terminal = coreTerminatorInput(fn, fn.blockTerminator(block));
	if (terminal.kind !== "return") return undefined;
	const at = parameters(fn, block).indexOf(terminal.value);
	return at < 0 ? undefined : at;
}

interface Body {
	readonly blocks: ReadonlyArray<CoreBlockId>;
	readonly returns: ReadonlyArray<{
		readonly block: CoreBlockId;
		readonly value: CoreValueId;
	}>;
	readonly instructions: number;
}

/**
 * A small handler-free body of relocatable operations that does not observe its
 * frame. Captured accesses either name `cells`, which become threaded values, or
 * an environment in `shared`, which the consumer reaches through its own chain.
 */
function relocatableBody(
	program: CoreProgram,
	id: CoreFunctionId,
	cells: CoreFunctionId,
	shared: ReadonlySet<number>,
	creates: ReadonlySet<number>,
): Body | undefined {
	const fn = program.function(id);
	if (
		fn.isAsync ||
		fn.isGenerator ||
		fn.parameterCount !== 0 ||
		fn.metadata.mappedArguments ||
		fn.metadata.isClassConstructor ||
		fn.metadata.isDerivedConstructor ||
		fn.handlerBlockCount !== 0 ||
		(id !== cells && fn.metadata.capturedCount !== 0) ||
		fn.kernel.blockParameterCount(fn.entry) !== 0
	)
		return undefined;
	const control = buildCoreControlFlow(program, id, { exceptions: true });
	if (control.reachable.size > MAX_BLOCKS) return undefined;
	const returns: Array<{ block: CoreBlockId; value: CoreValueId }> = [];
	let instructions = 0;
	for (const block of control.reversePostorder) {
		if (fn.kernel.blockHandlerBlock(block) !== undefined) return undefined;
		for (const instruction of fn.bodyInstructionIds(block)) {
			if (++instructions > MAX_INSTRUCTIONS) return undefined;
			const opcode = fn.instructionOpcodeName(instruction);
			const attrs = fn.instructionAttributes(instruction);
			if (opcode === "createFunction") {
				if (!creates.has(attrs.functionIndex as number)) return undefined;
				continue;
			}
			if (!RELOCATABLE.has(opcode)) return undefined;
			if (opcode === "loadCaptured" || opcode === "storeCaptured") {
				const owner = attrs.functionIndex;
				if (typeof owner !== "number" || (owner !== cells && !shared.has(owner)))
					return undefined;
				if (
					owner === cells &&
					opcode === "loadCaptured" &&
					fn.valueRepresentation(results(fn, instruction)[0]!) !== "boxed"
				)
					return undefined;
			}
		}
		const terminal = coreTerminatorInput(fn, fn.blockTerminator(block));
		if (terminal.kind === "return") {
			if (forwardedReturn(fn, block) === undefined)
				returns.push({ block, value: terminal.value });
		} else if (terminal.kind === "jump") {
			const at = forwardedReturn(fn, terminal.edge.block);
			if (at !== undefined) returns.push({ block, value: terminal.edge.arguments[at]! });
		} else if (terminal.kind === "branch") {
			if (
				forwardedReturn(fn, terminal.consequent.block) !== undefined ||
				forwardedReturn(fn, terminal.alternate.block) !== undefined
			)
				return undefined;
		} else if (terminal.kind !== "throw") return undefined;
	}
	return { blocks: control.reversePostorder, returns, instructions };
}

/** Whether `value` is always a boolean primitive. */
function booleanValue(fn: CoreFunctionStore, value: CoreValueId): boolean {
	const instruction = definition(fn, value);
	if (instruction === undefined) return false;
	const opcode = fn.instructionOpcodeName(instruction);
	const operator = fn.instructionAttributes(instruction).operator;
	return (
		opcode === "createBoolean" ||
		(opcode === "binary" && BOOLEAN_OPERATORS.has(operator as string)) ||
		(opcode === "unary" && operator === "!")
	);
}

/**
 * Every return of `next` yields a fresh literal with an own boolean `done` and,
 * unless `done` is the constant `true`, an own `value`, so the step reads both
 * fields without observing anything.
 */
function stepResults(
	program: CoreProgram,
	fn: CoreFunctionStore,
	body: Body,
	value: CoreRepresentation,
	done: CoreRepresentation,
): boolean {
	for (const returned of body.returns) {
		const literal = definition(fn, returned.value);
		const fields = literal === undefined ? undefined : shapedFields(program, fn, literal);
		const field = fields?.get("done");
		if (
			fields === undefined ||
			field === undefined ||
			!returnedOnly(fn, returned) ||
			!booleanValue(fn, field) ||
			!bridges(fn.valueRepresentation(field), done)
		)
			return false;
		const constantTrue =
			opcodeOf(fn, field) === "createBoolean" &&
			fn.instructionAttributes(definition(fn, field)!).value === true;
		const own = fields.get("value");
		if (
			(!constantTrue && own === undefined) ||
			(own !== undefined && !bridges(fn.valueRepresentation(own), value))
		)
			return false;
	}
	return body.returns.length > 0;
}

/** Whether a returned value is used only by its return. */
function returnedOnly(
	fn: CoreFunctionStore,
	returned: { readonly block: CoreBlockId; readonly value: CoreValueId },
): boolean {
	return soleUse(fn, returned.value)?.instruction === fn.blockTerminator(returned.block);
}

/** Every return of `return` yields a fresh object, so a normal close needs no check. */
function closeResults(fn: CoreFunctionStore, body: Body): boolean {
	return body.returns.every((returned) => {
		const opcode = opcodeOf(fn, returned.value);
		return (
			(opcode === "createObject" || opcode === "createObjectShaped") &&
			returnedOnly(fn, returned)
		);
	});
}

export function coreIterableFusion(
	program: CoreProgram,
	context: CoreCompilationContext,
	summaries: CoreProgramSummaries,
	caller: CoreFunctionStore,
	get: CoreInstructionId,
	control: CoreControlFlow,
): CoreIterableFusion | undefined {
	if (
		!summaries.targets.sourceClosed ||
		unconfinedDynamicCode(context.facts) ||
		context.facts.world.realms ||
		caller.isAsync ||
		caller.isGenerator ||
		caller.instructionKind(get) !== "operation" ||
		caller.instructionOpcodeName(get) !== "getIterator"
	)
		return undefined;
	const source = definition(caller, operands(caller, get)[0]!);
	if (source === undefined) return undefined;
	const sourceOpcode = caller.instructionOpcodeName(source);
	if (sourceOpcode !== "loadCaptured" && sourceOpcode !== "loadGlobal") return undefined;
	const cell = cellKey(caller, source);
	const index = privacyIndex(program, context);
	if (cell === undefined || !index.privateCells.has(cell)) return undefined;
	const consumer = coreIterationProtocol(caller, get, control, true);
	if (
		consumer === undefined ||
		(consumer.initial !== consumer.header &&
			caller.instructionNext(get) !== caller.blockTerminator(consumer.initial))
	)
		return undefined;
	const [oldValue, oldDone] = results(caller, consumer.step);
	const dispatch = coreTerminatorInput(caller, caller.blockTerminator(consumer.header));
	if (dispatch.kind !== "branch") return undefined;
	// Cells are read at each close from the values the latest step left, so every
	// close must follow a step that continued the loop.
	for (const close of consumer.closes) {
		const block = caller.instructionBlock(close);
		if (
			caller.instructionNext(close) !== caller.blockTerminator(block) ||
			!control.dominatesEdge(consumer.header, dispatch.alternate.block, block)
		)
			return undefined;
	}
	for (const block of [consumer.initial, consumer.header]) {
		const start = caller.kernel.blockHandlerArgumentStart(block);
		for (let at = 0; at < caller.kernel.blockHandlerArgumentCount(block); at++) {
			const argument = caller.kernel.handlerArgumentAt(start + at);
			if (argument === oldValue || argument === oldDone) return undefined;
		}
	}
	const literal = literalFactory(program, index, cell);
	if (literal === undefined) return undefined;
	const factoryFn = program.function(literal.factory);
	// The factory's environment is the literal's creator's activation, which the
	// consumer reaches through the cell it loads. A module slot gives no such link.
	const shared: ReadonlySet<number> = cell.startsWith("captured:")
		? enclosing(index, literal.creator)
		: new Set();
	// The iterator literal's closures are the factory's only creations.
	let next: CoreFunctionId | undefined, return_: CoreFunctionId | undefined;
	const creations: Array<CoreInstructionId> = [];
	for (const instruction of factoryFn.instructionIds())
		if (
			factoryFn.instructionKind(instruction) === "operation" &&
			factoryFn.instructionOpcodeName(instruction) === "createFunction"
		)
			creations.push(instruction);
	const creates = new Set(
		creations.map(
			(instruction) =>
				factoryFn.instructionAttributes(instruction).functionIndex as number,
		),
	);
	const factory = relocatableBody(
		program,
		literal.factory,
		literal.factory,
		shared,
		creates,
	);
	if (
		factory === undefined ||
		factory.returns.length !== 1 ||
		creations.length !== 2 ||
		!returnedOnly(factoryFn, factory.returns[0]!)
	)
		return undefined;
	const iterator = definition(factoryFn, factory.returns[0]!.value);
	const fields =
		iterator === undefined ? undefined : shapedFields(program, factoryFn, iterator);
	if (fields === undefined || fields.size !== 2) return undefined;
	for (const [name, value] of fields) {
		const creation = definition(factoryFn, value);
		if (
			creation === undefined ||
			factoryFn.instructionOpcodeName(creation) !== "createFunction" ||
			soleUse(factoryFn, value)?.instruction !== iterator
		)
			return undefined;
		const target = factoryFn.instructionAttributes(creation)
			.functionIndex as CoreFunctionId;
		if (name === "next") next = target;
		else if (name === "return") return_ = target;
		else return undefined;
	}
	if (
		next === undefined ||
		return_ === undefined ||
		next === return_ ||
		[literal.factory, next, return_].includes(caller.id)
	)
		return undefined;
	const none = new Set<number>();
	const nextBody = relocatableBody(program, next, literal.factory, shared, none);
	const returnBody = relocatableBody(program, return_, literal.factory, shared, none);
	if (
		nextBody === undefined ||
		returnBody === undefined ||
		!stepResults(
			program,
			program.function(next),
			nextBody,
			caller.valueRepresentation(oldValue!),
			caller.valueRepresentation(oldDone!),
		) ||
		!closeResults(program.function(return_), returnBody)
	)
		return undefined;
	return {
		...consumer,
		factory: literal.factory,
		next,
		return: return_,
		versions: [...program.functionIds()].map((id) => ({
			function: id,
			versions: program.function(id).versions,
		})),
		functionsVersion: program.programVersion("functions"),
		dataVersion: program.programVersion("data"),
		cost:
			factory.instructions +
			nextBody.instructions +
			returnBody.instructions * consumer.closes.length +
			factoryFn.metadata.capturedCount *
				(factory.blocks.length +
					nextBody.blocks.length +
					returnBody.blocks.length * consumer.closes.length),
	};
}

interface Inlined {
	readonly entry: CoreBlockId;
	readonly instructions: number;
	readonly blocks: number;
}

/**
 * Copies a relocatable body into the consumer, threading the factory's cells as
 * block parameters. `exit` ends each return path with the cells it left.
 */
function inlineBody(
	program: CoreProgram,
	editor: CoreEditor,
	id: CoreFunctionId,
	cells: CoreFunctionId,
	handler: CoreExceptionHandler | undefined,
	sourcePosition: number | undefined,
	exit: (
		block: CoreBlockId,
		returned: CoreValueId,
		current: ReadonlyArray<CoreValueId>,
		values: ReadonlyMap<CoreValueId, CoreValueId>,
	) => void,
): Inlined {
	const fn = program.function(id),
		caller = editor.function;
	const count = program.function(cells).metadata.capturedCount;
	const control = buildCoreControlFlow(program, id, { exceptions: true });
	const boxed = Array.from({ length: count }, () => ({
		representation: "boxed" as CoreRepresentation,
	}));
	const values = new Map<CoreValueId, CoreValueId>(),
		blocks = new Map<CoreBlockId, CoreBlockId>(),
		carries = new Map<CoreBlockId, ReadonlyArray<CoreValueId>>();
	const order = control.reversePostorder.filter(
		(block) => forwardedReturn(fn, block) === undefined,
	);
	for (const block of order) {
		const original = parameters(fn, block);
		const created = editor.createBlock([
			...original.map((value) => ({ representation: fn.valueRepresentation(value) })),
			...boxed,
		]);
		if (handler !== undefined)
			editor.setHandler(created, handler.block, handler.arguments);
		blocks.set(block, created);
		const params = parameters(caller, created);
		original.forEach((value, at) => values.set(value, params[at]!));
		carries.set(block, params.slice(original.length));
	}
	const returned = (block: CoreBlockId): CoreValueId | undefined => {
		const terminal = coreTerminatorInput(fn, fn.blockTerminator(block));
		if (terminal.kind === "return") return terminal.value;
		if (terminal.kind !== "jump") return undefined;
		const at = forwardedReturn(fn, terminal.edge.block);
		return at === undefined ? undefined : terminal.edge.arguments[at];
	};
	// Results the fusion reads field by field are never built.
	const skipped = new Set<CoreInstructionId>();
	for (const block of order) {
		const value = returned(block);
		const literal = value === undefined ? undefined : definition(fn, value);
		if (literal !== undefined) skipped.add(literal);
	}
	const mapEdge = (edge: CoreEdge, current: ReadonlyArray<CoreValueId>): CoreEdge => ({
		block: blocks.get(edge.block)!,
		arguments: [...edge.arguments.map((value) => values.get(value)!), ...current],
	});
	let instructions = 0;
	for (const block of order) {
		const destination = blocks.get(block)!;
		const current = [...carries.get(block)!];
		for (const instruction of fn.bodyInstructionIds(block)) {
			if (skipped.has(instruction)) continue;
			const opcode = fn.instructionOpcodeName(instruction);
			const attrs = fn.instructionAttributes(instruction);
			// The iterator's closures exist only as the bodies inlined at its uses.
			if (opcode === "createFunction") continue;
			if (
				(opcode === "loadCaptured" || opcode === "storeCaptured") &&
				attrs.functionIndex === cells
			) {
				const slot = attrs.index as number;
				if (opcode === "loadCaptured") {
					values.set(results(fn, instruction)[0]!, current[slot]!);
					continue;
				}
				let stored = values.get(operands(fn, instruction)[0]!)!;
				if (caller.valueRepresentation(stored) !== "boxed") {
					stored = editor.appendInstruction(destination, "move", [stored], {
						outputRepresentations: ["boxed"],
					}).outputs[0]!;
					instructions++;
				}
				current[slot] = stored;
				continue;
			}
			const inputs = operands(fn, instruction).map((value) => values.get(value));
			if (inputs.some((value) => value === undefined))
				throw new Error("Iterable fusion input is not dominated");
			const outputs = results(fn, instruction);
			const created = editor.appendInstruction(
				destination,
				opcode,
				inputs as ReadonlyArray<CoreValueId>,
				{
					outputCount: outputs.length,
					outputRepresentations: outputs.map((value) => fn.valueRepresentation(value)),
					attributes: coreUnscopedInstructionAttributes(attrs),
					sourcePosition,
				},
			);
			instructions++;
			outputs.forEach((value, at) => values.set(value, created.outputs[at]!));
		}
		const terminal = coreTerminatorInput(fn, fn.blockTerminator(block));
		const result = returned(block);
		if (result !== undefined) exit(destination, result, current, values);
		else if (terminal.kind === "throw")
			editor.setTerminator(destination, {
				kind: "throw",
				value: values.get(terminal.value)!,
				sourcePosition,
			});
		else if (terminal.kind === "jump")
			editor.setTerminator(destination, {
				kind: "jump",
				edge: mapEdge(terminal.edge, current),
				sourcePosition,
			});
		else if (terminal.kind === "branch")
			editor.setTerminator(destination, {
				kind: "branch",
				condition: values.get(terminal.condition)!,
				consequent: mapEdge(terminal.consequent, current),
				alternate: mapEdge(terminal.alternate, current),
				sourcePosition,
			});
		else throw new Error("Unsupported iterable fusion terminator");
	}
	return {
		entry: blocks.get(fn.entry)!,
		instructions,
		blocks: blocks.size,
	};
}

function handlerOf(
	fn: CoreFunctionStore,
	block: CoreBlockId,
): CoreExceptionHandler | undefined {
	const handler = fn.kernel.blockHandlerBlock(block);
	if (handler === undefined) return undefined;
	const start = fn.kernel.blockHandlerArgumentStart(block);
	return {
		block: handler,
		arguments: Array.from(
			{ length: fn.kernel.blockHandlerArgumentCount(block) },
			(_, at) => fn.kernel.handlerArgumentAt(start + at),
		),
	};
}

export function applyCoreIterableFusion(
	program: CoreProgram,
	editor: CoreEditor,
	plan: CoreIterableFusion,
): { instructionsIntroduced: number; blocksIntroduced: number } | undefined {
	if (
		program.programVersion("functions") !== plan.functionsVersion ||
		program.programVersion("data") !== plan.dataVersion ||
		[...program.functionIds()].length !== plan.versions.length ||
		plan.versions.some(
			(entry) =>
				!coreFunctionVersionsAreCurrent(program.function(entry.function), entry.versions),
		)
	)
		return undefined;
	const caller = editor.function;
	const sourcePosition = caller.instructionSourcePosition(plan.get);
	const count = program.function(plan.factory).metadata.capturedCount;
	const boxed = Array.from({ length: count }, () => ({
		representation: "boxed" as CoreRepresentation,
	}));
	const [oldValue, oldDone] = results(caller, plan.step);
	const valueRepresentation = caller.valueRepresentation(oldValue!),
		doneRepresentation = caller.valueRepresentation(oldDone!);
	let instructions = 0,
		blocks = 0;
	const coerce = (
		block: CoreBlockId,
		value: CoreValueId,
		representation: CoreRepresentation,
	): CoreValueId => {
		if (caller.valueRepresentation(value) === representation) return value;
		instructions++;
		return editor.appendInstruction(block, "move", [value], {
			outputRepresentations: [representation],
		}).outputs[0]!;
	};

	const adjacent = plan.initial === plan.header;
	let header = plan.header;
	if (adjacent) {
		header = editor.createBlock();
		blocks++;
		const handler = handlerOf(caller, plan.initial);
		if (handler !== undefined)
			editor.setHandler(header, handler.block, handler.arguments);
		editor.moveInstruction(plan.step, header);
		editor.setTerminator(
			header,
			coreTerminatorInput(caller, caller.blockTerminator(plan.initial)),
		);
		editor.replaceTerminator(plan.initial, {
			kind: "jump",
			edge: { block: header, arguments: [] },
			sourcePosition,
		});
	}
	const carriedCells = editor.appendBlockParameters(header, boxed);
	const join = editor.createBlock([
		{ representation: valueRepresentation },
		{ representation: doneRepresentation },
		...boxed,
	]);
	blocks++;
	const [joinValue, joinDone, ...joinCells] = parameters(caller, join);
	editor.replaceValueUses(oldValue!, joinValue!);
	editor.replaceValueUses(oldDone!, joinDone!);
	const dispatch = coreTerminatorInput(caller, caller.blockTerminator(header));
	if (dispatch.kind !== "branch") throw new Error("Iterable fusion dispatch changed");
	editor.setTerminator(join, dispatch);

	const initialEntry = coreTerminatorInput(caller, caller.blockTerminator(plan.initial));
	if (initialEntry.kind !== "jump" || initialEntry.edge.block !== header)
		throw new Error("Iterable fusion entry changed");
	const factory = inlineBody(
		program,
		editor,
		plan.factory,
		plan.factory,
		handlerOf(caller, plan.initial),
		sourcePosition,
		(block, _returned, current) =>
			editor.setTerminator(block, {
				kind: "jump",
				edge: { block: header, arguments: [...initialEntry.edge.arguments, ...current] },
				sourcePosition,
			}),
	);
	const undefinedCell = editor.appendInstruction(plan.initial, "createUndefined", [], {
		outputRepresentations: ["boxed"],
	}).outputs[0]!;
	instructions++;
	editor.replaceTerminator(plan.initial, {
		kind: "jump",
		edge: {
			block: factory.entry,
			arguments: Array.from({ length: count }, () => undefinedCell),
		},
		sourcePosition: initialEntry.sourcePosition,
	});

	const nextFn = program.function(plan.next);
	const next = inlineBody(
		program,
		editor,
		plan.next,
		plan.factory,
		handlerOf(caller, header),
		sourcePosition,
		(block, returned, current, values) => {
			const fields = shapedFields(program, nextFn, definition(nextFn, returned)!)!;
			const done = coerce(block, values.get(fields.get("done")!)!, doneRepresentation);
			const own = fields.get("value");
			const value = coerce(
				block,
				own === undefined ? undefinedCell : values.get(own)!,
				valueRepresentation,
			);
			const edge: CoreEdge = { block: join, arguments: [value, done, ...current] };
			// Destructuring observes undefined on exhaustion even if next returned a value.
			if (adjacent && own !== undefined) {
				editor.setTerminator(block, {
					kind: "branch",
					condition: done,
					consequent: { block: join, arguments: [undefinedCell, done, ...current] },
					alternate: edge,
					sourcePosition,
				});
			} else {
				editor.setTerminator(block, { kind: "jump", edge, sourcePosition });
			}
		},
	);
	editor.replaceTerminator(header, {
		kind: "jump",
		edge: { block: next.entry, arguments: carriedCells },
		sourcePosition: dispatch.sourcePosition,
	});
	for (const block of plan.predecessors) {
		if (block === plan.initial) continue;
		const terminal = coreTerminatorInput(caller, caller.blockTerminator(block));
		const extend = (edge: CoreEdge): CoreEdge =>
			edge.block === header
				? { block: header, arguments: [...edge.arguments, ...joinCells] }
				: edge;
		if (terminal.kind === "jump")
			editor.replaceTerminator(block, { ...terminal, edge: extend(terminal.edge) });
		else if (terminal.kind === "branch")
			editor.replaceTerminator(block, {
				...terminal,
				consequent: extend(terminal.consequent),
				alternate: extend(terminal.alternate),
			});
		else throw new Error("Unsupported iterable fusion predecessor");
	}

	let closes = { instructions: 0, blocks: 0 };
	for (const close of plan.closes) {
		const block = caller.instructionBlock(close);
		const continuation = coreTerminatorInput(caller, caller.blockTerminator(block));
		const after = editor.createBlock();
		editor.setTerminator(after, continuation);
		let handler = handlerOf(caller, block);
		// IteratorClose with a throw completion keeps that completion, so whatever the
		// inlined `return` throws is discarded.
		if (caller.instructionAttributes(close).normal !== true) {
			const discard = editor.createBlock([
				{ representation: "boxed", role: "exception" },
			]);
			editor.setTerminator(discard, {
				kind: "jump",
				edge: { block: after, arguments: [] },
				sourcePosition,
			});
			handler = { block: discard, arguments: [] };
			closes.blocks++;
		}
		const inlined = inlineBody(
			program,
			editor,
			plan.return,
			plan.factory,
			handler,
			sourcePosition,
			(exit) =>
				editor.setTerminator(exit, {
					kind: "jump",
					edge: { block: after, arguments: [] },
					sourcePosition,
				}),
		);
		editor.replaceTerminator(block, {
			kind: "jump",
			edge: { block: inlined.entry, arguments: joinCells },
			sourcePosition,
		});
		editor.removeInstruction(close);
		closes = {
			instructions: closes.instructions + inlined.instructions,
			blocks: closes.blocks + inlined.blocks + 1,
		};
	}
	editor.removeInstruction(plan.step);
	editor.removeInstruction(plan.get);
	return {
		instructionsIntroduced:
			instructions + factory.instructions + next.instructions + closes.instructions,
		blocksIntroduced: blocks + factory.blocks + next.blocks + closes.blocks,
	};
}
