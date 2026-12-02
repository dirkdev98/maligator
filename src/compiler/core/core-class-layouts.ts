import { coreConstructorSlotReserve } from "./core-constructor-layout.ts";
import { literalTemplateKeys } from "./core-instance-method-hints.ts";
import { coreDirectCreatedFunction } from "./core-ir-call-targets.ts";
import { coreInstructionId } from "./core-ir.ts";
import type {
	CoreBlockId,
	CoreFunctionId,
	CoreInstructionId,
	CoreValueId,
} from "./core-ir.ts";
import * as Op from "./core-opcode-ids.ts";
import { CORE_TERMINATOR_CODES } from "./core-store.ts";
import type { CoreFunctionStore, CoreProgram } from "./core-store.ts";

/** An own instance key: a string constant, or a module-private name held in a global slot. */
export interface CoreClassLayoutKey {
	readonly private: boolean;
	readonly index: number;
}

export interface CoreClassLayoutMethod {
	readonly stringIndex: number;
	readonly target: CoreFunctionId;
}

/**
 * The instance layout a class constructor is predicted to build, and the data
 * methods its instances inherit. Predictions are only hints: the runtime admits a
 * layout for a receiver after checking every key slot and method against it.
 */
export interface CoreClassLayout {
	readonly constructor: CoreFunctionId;
	readonly parent: CoreFunctionId | undefined;
	/** Keys in slot order: the predicted prefix shared by the paths that return a receiver. */
	readonly keys: ReadonlyArray<CoreClassLayoutKey>;
	/** Whether the prediction covers all receiver paths, so subclasses can extend it. */
	readonly complete: boolean;
	readonly slotReserve: number;
	readonly methods: ReadonlyArray<CoreClassLayoutMethod>;
	/** Names an instance resolves to an accessor on its prototype chain. */
	readonly accessors: ReadonlySet<number>;
}

export interface CoreClassLayoutIndex {
	readonly layouts: ReadonlyMap<CoreFunctionId, CoreClassLayout>;
	/** Predicted class whose prototype a static property load reads. */
	prototypeLayout(
		fn: CoreFunctionStore,
		load: CoreInstructionId,
	): CoreClassLayout | undefined;
	/** Names some object literal or store outside `this` gives an own data property. */
	readonly ordinaryKeys: ReadonlySet<number>;
	/** Instance methods and accessors by the constructor of the class defining them. */
	readonly methodClass: ReadonlyMap<CoreFunctionId, CoreFunctionId>;
	/** Each class followed by its transitive subclasses. */
	readonly family: ReadonlyMap<CoreFunctionId, ReadonlyArray<CoreFunctionId>>;
	readonly byMethodName: ReadonlyMap<number, ReadonlyArray<CoreFunctionId>>;
	readonly byKey: ReadonlyMap<string, ReadonlyArray<CoreFunctionId>>;
}

export function coreClassLayoutKeyId(key: CoreClassLayoutKey): string {
	return `${key.private ? "p" : "s"}${key.index}`;
}

function operands(
	fn: CoreFunctionStore,
	instruction: CoreInstructionId,
): Array<CoreValueId> {
	const start = fn.kernel.instructionOperandStart(instruction);
	return Array.from(
		{ length: fn.kernel.instructionOperandCount(instruction) },
		(_, index) => fn.kernel.operandAt(start + index),
	);
}

function definitionOf(
	fn: CoreFunctionStore,
	value: CoreValueId,
): CoreInstructionId | undefined {
	for (let depth = 0; depth < 16; depth++) {
		if (fn.kernel.valueDefinitionKind(value) !== 1) return undefined;
		const instruction = coreInstructionId(fn.kernel.valueDefinitionOwner(value));
		if (fn.instructionOpcode(instruction) !== Op.move) return instruction;
		value = fn.kernel.operandAt(fn.kernel.instructionOperandStart(instruction));
	}
	return undefined;
}

function stringIndexOf(fn: CoreFunctionStore, value: CoreValueId): number | undefined {
	const definition = definitionOf(fn, value);
	if (definition === undefined || fn.instructionOpcode(definition) !== Op.createString)
		return undefined;
	const index = fn.instructionAttributes(definition).stringIndex;
	return typeof index === "number" ? index : undefined;
}

function globalSlotOf(fn: CoreFunctionStore, value: CoreValueId): number | undefined {
	const definition = definitionOf(fn, value);
	if (definition === undefined || fn.instructionOpcode(definition) !== Op.loadGlobal)
		return undefined;
	const index = fn.instructionAttributes(definition).index;
	return typeof index === "number" ? index : undefined;
}

/**
 * The binding a class value was read from: a global slot (`g<slot>`) or a
 * captured cell (`c<owner function>:<index>`), the forms module, script and
 * function scopes keep class declarations in.
 */
function bindingKey(
	opcode: string,
	attributes: Readonly<Record<string, unknown>>,
): string | undefined {
	const index = attributes.index;
	if (typeof index !== "number") return undefined;
	if (opcode === "loadGlobal" || opcode === "storeGlobal") return `g${index}`;
	if (opcode !== "loadCaptured" && opcode !== "storeCaptured") return undefined;
	const owner = attributes.functionIndex;
	return typeof owner === "number" ? `c${owner}:${index}` : undefined;
}

function bindingOf(fn: CoreFunctionStore, value: CoreValueId): string | undefined {
	const definition = definitionOf(fn, value);
	return definition === undefined
		? undefined
		: bindingKey(
				fn.instructionOpcodeName(definition),
				fn.instructionAttributes(definition),
			);
}

function isThis(fn: CoreFunctionStore, value: CoreValueId): boolean {
	const definition = definitionOf(fn, value);
	return definition !== undefined && fn.instructionOpcode(definition) === Op.loadThis;
}

function isPrototypeKey(program: CoreProgram, stringIndex: unknown): boolean {
	const units =
		typeof stringIndex === "number" ? program.stringConstants[stringIndex] : undefined;
	return (
		units !== undefined &&
		units.length === 9 &&
		String.fromCharCode(...units) === "prototype"
	);
}

interface ClassDefinition {
	readonly fn: CoreFunctionStore;
	readonly prototype: CoreValueId;
}

/** Bindings holding exactly one class constructor besides their TDZ marker. */
function classBindings(program: CoreProgram): Map<string, CoreFunctionId> {
	const stores = new Map<string, Array<CoreFunctionId | undefined>>();
	const aliases = new Map<string, Array<string>>();
	for (const functionId of program.functionIds()) {
		const fn = program.function(functionId);
		for (const instruction of fn.instructionIds()) {
			if (fn.instructionCode(instruction) < 0) continue;
			const binding = bindingKey(
				fn.instructionOpcodeName(instruction),
				fn.instructionAttributes(instruction),
			);
			if (binding === undefined) continue;
			const value = operands(fn, instruction)[0];
			if (value === undefined) continue;
			const definition = definitionOf(fn, value);
			const opcode =
				definition === undefined ? undefined : fn.instructionOpcodeName(definition);
			if (opcode === "createEmpty") continue;
			const writes = stores.get(binding) ?? [];
			const source = bindingOf(fn, value);
			if (source !== undefined) {
				const sourced = aliases.get(binding) ?? [];
				sourced.push(source);
				aliases.set(binding, sourced);
				writes.push(undefined);
			} else writes.push(coreDirectCreatedFunction(fn, value));
			stores.set(binding, writes);
		}
	}
	const resolved = new Map<string, CoreFunctionId>();
	for (const [binding, writes] of stores) {
		if (writes.length !== 1 || writes[0] === undefined) continue;
		if (program.function(writes[0]).metadata.isClassConstructor)
			resolved.set(binding, writes[0]);
	}
	// A heritage binding copies a class binding once; follow such copies a few levels.
	for (let round = 0; round < 4; round++)
		for (const [binding, sources] of aliases) {
			if (
				resolved.has(binding) ||
				sources.length !== 1 ||
				stores.get(binding)?.length !== 1
			)
				continue;
			const target = resolved.get(sources[0]!);
			if (target !== undefined) resolved.set(binding, target);
		}
	return resolved;
}

function definesMembers(definition: ClassDefinition): boolean {
	const { fn, prototype } = definition;
	for (
		let use = fn.kernel.valueFirstUse(prototype);
		use >= 0;
		use = fn.kernel.useNext(use)
	) {
		if (fn.kernel.useOperand(use) !== 0) continue;
		const instruction = fn.kernel.useInstruction(use);
		const opcode = fn.instructionCode(instruction) | 0;
		if (opcode < 0) continue;
		if (opcode === Op.defineProperty || opcode === Op.defineAccessor) return true;
	}
	return false;
}

function findClassDefinitions(
	program: CoreProgram,
): Map<CoreFunctionId, ClassDefinition> {
	const definitions = new Map<CoreFunctionId, ClassDefinition>();
	const ambiguous = new Set<CoreFunctionId>();
	const record = (constructor: CoreFunctionId, definition: ClassDefinition) => {
		if (!program.function(constructor).metadata.isClassConstructor) return;
		const known = definitions.get(constructor);
		// A heritage clause or `C.prototype` read loads the prototype again without defining on it.
		if (known !== undefined) {
			const knownDefines = definesMembers(known);
			if (knownDefines === definesMembers(definition)) {
				if (knownDefines) ambiguous.add(constructor);
				return;
			}
			if (knownDefines) return;
		}
		definitions.set(constructor, definition);
	};
	for (const functionId of program.functionIds()) {
		const fn = program.function(functionId);
		for (const instruction of fn.instructionIds()) {
			const opcode = fn.instructionCode(instruction) | 0;
			if (opcode < 0) continue;
			if (opcode === Op.defineProperty) {
				const [owner, key, value] = operands(fn, instruction);
				if (owner === undefined || key === undefined || value === undefined) continue;
				if (!isPrototypeKey(program, stringIndexOf(fn, key))) continue;
				const constructor = coreDirectCreatedFunction(fn, owner);
				if (constructor !== undefined) record(constructor, { fn, prototype: value });
			} else if (opcode === Op.loadPropertyStatic || opcode === Op.loadProperty) {
				const [owner, key] = operands(fn, instruction);
				if (owner === undefined) continue;
				const stringIndex =
					opcode === Op.loadPropertyStatic
						? (fn.instructionAttributes(instruction).stringIndex as number | undefined)
						: key === undefined
							? undefined
							: stringIndexOf(fn, key);
				if (!isPrototypeKey(program, stringIndex)) continue;
				const constructor = coreDirectCreatedFunction(fn, owner);
				if (constructor === undefined) continue;
				// A derived class installs its own prototype object; base classes read theirs.
				if (program.function(constructor).metadata.isDerivedConstructor) continue;
				record(constructor, {
					fn,
					prototype: fn.kernel.resultAt(fn.kernel.instructionResultStart(instruction)),
				});
			}
		}
	}
	for (const constructor of ambiguous) definitions.delete(constructor);
	return definitions;
}

interface OwnMembers {
	readonly methods: Map<number, CoreFunctionId>;
	readonly accessors: Set<number>;
	readonly methodFunctions: Array<CoreFunctionId>;
}

function prototypeMembers(definition: ClassDefinition): OwnMembers {
	const { fn, prototype } = definition;
	const methods = new Map<number, CoreFunctionId>();
	const accessors = new Set<number>();
	const methodFunctions: Array<CoreFunctionId> = [];
	for (const instruction of fn.instructionIds()) {
		const opcode = fn.instructionCode(instruction) | 0;
		if (opcode < 0) continue;
		if (opcode !== Op.defineProperty && opcode !== Op.defineAccessor) continue;
		const [owner, key, value] = operands(fn, instruction);
		if (owner !== prototype || key === undefined || value === undefined) continue;
		const stringIndex = stringIndexOf(fn, key);
		const target = coreDirectCreatedFunction(fn, value);
		if (target !== undefined) methodFunctions.push(target);
		if (stringIndex === undefined) continue;
		if (opcode === Op.defineAccessor) {
			accessors.add(stringIndex);
			methods.delete(stringIndex);
		} else if (target !== undefined && !accessors.has(stringIndex)) {
			methods.set(stringIndex, target);
		}
	}
	return { methods, accessors, methodFunctions };
}

const SUPER_CONSTRUCTS: ReadonlySet<string> = new Set([
	"constructSuper",
	"constructSuperForward",
	"constructSuperSpread",
	"constructSuperExplicit",
]);

interface ConstructorPath {
	readonly keys: ReadonlyArray<CoreClassLayoutKey>;
	readonly complete: boolean;
	readonly hasSuper: boolean;
}

function mergeConstructorPaths(
	first: ConstructorPath | undefined,
	second: ConstructorPath,
): ConstructorPath {
	if (first === undefined || first === second) return second;
	let length = 0;
	while (length < first.keys.length && length < second.keys.length) {
		const left = first.keys[length]!;
		const right = second.keys[length]!;
		if (left.private !== right.private || left.index !== right.index) break;
		length++;
	}
	return {
		keys: length === first.keys.length ? first.keys : first.keys.slice(0, length),
		complete:
			first.complete &&
			second.complete &&
			length === first.keys.length &&
			length === second.keys.length,
		hasSuper: first.hasSuper && second.hasSuper,
	};
}

function scanConstructorBlock(
	fn: CoreFunctionStore,
	block: CoreBlockId,
	input: ConstructorPath,
): ConstructorPath {
	if (!input.complete) return input;
	// A handler may observe a throw between any two key installs in this block.
	if (fn.kernel.blockHandlerBlock(block) !== undefined)
		return { ...input, complete: false };
	let keys: Array<CoreClassLayoutKey> | undefined;
	let seen: Set<string> | undefined;
	const add = (key: CoreClassLayoutKey) => {
		seen ??= new Set(input.keys.map(coreClassLayoutKeyId));
		const id = coreClassLayoutKeyId(key);
		if (seen.has(id)) return;
		seen.add(id);
		(keys ??= [...input.keys]).push(key);
	};
	let hasSuper = input.hasSuper;
	const stop = () => ({ keys: keys ?? input.keys, complete: false, hasSuper });
	for (const instruction of fn.bodyInstructionIds(block)) {
		const opcode = fn.instructionOpcodeName(instruction);
		if (SUPER_CONSTRUCTS.has(opcode)) {
			if (hasSuper || opcode === "constructSuperExplicit") return stop();
			hasSuper = true;
			continue;
		}
		if (opcode === "setThis") return { keys: [], complete: false, hasSuper };
		const start = fn.kernel.instructionOperandStart(instruction);
		const count = fn.kernel.instructionOperandCount(instruction);
		if (count === 0 || !isThis(fn, fn.kernel.operandAt(start))) continue;
		if (opcode === "definePrivate" || opcode === "initPrivateFields") {
			const end = opcode === "definePrivate" ? 2 : count;
			for (let index = 1; index < end; index++) {
				const slot = globalSlotOf(fn, fn.kernel.operandAt(start + index));
				if (slot === undefined) return stop();
				add({ private: true, index: slot });
			}
		} else if (opcode === "storePropertyStatic") {
			const stringIndex = fn.instructionAttributes(instruction).stringIndex;
			if (typeof stringIndex !== "number") return stop();
			add({ private: false, index: stringIndex });
		} else if (opcode === "defineProperty" || opcode === "storeProperty") {
			const stringIndex = stringIndexOf(fn, fn.kernel.operandAt(start + 1));
			if (stringIndex === undefined) return stop();
			add({ private: false, index: stringIndex });
		} else if (opcode === "defineAccessor" || opcode === "copyDataProperties") {
			return stop();
		} else if (opcode === "deleteProperty") {
			return { keys: [], complete: false, hasSuper };
		}
	}
	return keys === undefined && hasSuper === input.hasSuper
		? input
		: { keys: keys ?? input.keys, complete: true, hasSuper };
}

interface ConstructorBlock {
	readonly id: CoreBlockId;
	readonly successors: Array<ConstructorBlock>;
	pending: number;
	input: ConstructorPath | undefined;
}

interface ConstructorControl {
	readonly entry: ConstructorBlock;
	readonly blocks: ReadonlyMap<CoreBlockId, ConstructorBlock>;
	readonly parentBinding: string | undefined;
}

function constructorControl(fn: CoreFunctionStore): ConstructorControl {
	const blocks = new Map<CoreBlockId, ConstructorBlock>();
	const get = (id: CoreBlockId): ConstructorBlock => {
		let block = blocks.get(id);
		if (block === undefined) {
			block = { id, successors: [], pending: 0, input: undefined };
			blocks.set(id, block);
		}
		return block;
	};
	const entry = get(fn.entry);
	const parents = new Set<string | undefined>();
	for (const block of blocks.values()) {
		if (fn.metadata.isDerivedConstructor) {
			for (const instruction of fn.bodyInstructionIds(block.id)) {
				if (!SUPER_CONSTRUCTS.has(fn.instructionOpcodeName(instruction))) continue;
				parents.add(
					bindingOf(
						fn,
						fn.kernel.operandAt(fn.kernel.instructionOperandStart(instruction)),
					),
				);
			}
		}
		const terminator = fn.blockTerminator(block.id);
		const edgeStart = fn.kernel.terminatorEdgeStart(terminator);
		const captured =
			fn.metadata.isDerivedConstructor &&
			fn.instructionCode(terminator) === CORE_TERMINATOR_CODES.branch
				? capturedSuperEdge(fn, edgeStart)
				: undefined;
		const count = fn.kernel.terminatorEdgeCount(terminator);
		for (let edge = 0; edge < count; edge++) {
			const target = fn.kernel.terminatorEdgeBlock(edgeStart + edge);
			if (captured !== undefined && target !== captured) continue;
			const successor = get(target);
			successor.pending++;
			block.successors.push(successor);
		}
	}
	return {
		entry,
		blocks,
		parentBinding: parents.size === 1 ? parents.values().next().value : undefined,
	};
}

function walkConstructor(
	fn: CoreFunctionStore,
	{ entry, blocks }: ConstructorControl,
	parent: CoreClassLayout | undefined,
): ConstructorPath {
	entry.input = {
		keys: parent?.keys ?? [],
		complete: parent?.complete ?? true,
		hasSuper: false,
	};
	const ready = entry.pending === 0 ? [entry] : [];
	let result: ConstructorPath | undefined;
	for (const block of ready) {
		const output = scanConstructorBlock(fn, block.id, block.input!);
		block.input = undefined;
		for (const successor of block.successors) {
			successor.input = mergeConstructorPaths(successor.input, output);
			if (--successor.pending === 0) ready.push(successor);
		}
		const terminator = fn.blockTerminator(block.id);
		if (fn.instructionCode(terminator) === CORE_TERMINATOR_CODES.return) {
			const value = fn.kernel.operandAt(fn.kernel.instructionOperandStart(terminator));
			const definition = definitionOf(fn, value);
			const opcode =
				definition === undefined ? undefined : fn.instructionOpcodeName(definition);
			const keepsReceiver = opcode === "createUndefined" || opcode === "loadThis";
			result = mergeConstructorPaths(
				result,
				keepsReceiver
					? {
							...output,
							complete:
								output.complete && (!fn.metadata.isDerivedConstructor || output.hasSuper),
						}
					: { keys: [], complete: false, hasSuper: output.hasSuper },
			);
		} else if (fn.kernel.blockHandlerBlock(block.id) !== undefined) {
			result = mergeConstructorPaths(result, output);
		}
	}
	// Pending inputs are the entries to cycles. Stop before the first repeat.
	for (const block of blocks.values()) {
		if (block.input !== undefined)
			result = mergeConstructorPaths(result, { ...block.input, complete: false });
	}
	return result ?? { keys: [], complete: false, hasSuper: false };
}

/*
 * SuperCall branches on whether the class's prototype is still the heritage captured
 * at definition. The layout describes that case, so the walk takes the edge whose
 * construct keeps the captured parent; the other edge's instances miss the layout's
 * guarded sites.
 */
function capturedSuperEdge(
	fn: CoreFunctionStore,
	edgeStart: number,
): CoreBlockId | undefined {
	const parents = [0, 1].map((edge) => {
		const block = fn.kernel.terminatorEdgeBlock(edgeStart + edge);
		for (const instruction of fn.bodyInstructionIds(block)) {
			const opcode = fn.instructionOpcodeName(instruction);
			if (!SUPER_CONSTRUCTS.has(opcode)) continue;
			const parent = operands(fn, instruction)[0];
			return {
				block,
				captured: parent !== undefined && bindingOf(fn, parent) !== undefined,
			};
		}
		return undefined;
	});
	const [first, second] = parents;
	if (first === undefined || second === undefined || first.captured === second.captured)
		return undefined;
	return first.captured ? first.block : second.block;
}

function ordinaryDataKeys(program: CoreProgram): Set<number> {
	const keys = new Set<number>();
	for (const functionId of program.functionIds()) {
		const fn = program.function(functionId);
		for (const instruction of fn.instructionIds()) {
			const opcode = fn.instructionCode(instruction) | 0;
			if (opcode < 0) continue;
			const attributes = fn.kernel.instructionAttributes(instruction);
			if (
				opcode === Op.createObjectShaped &&
				Array.isArray(attributes.keyStringIndices)
			) {
				for (const key of attributes.keyStringIndices)
					if (typeof key === "number") keys.add(key);
			} else if (
				opcode === Op.instantiateLiteralTemplate &&
				typeof attributes.templateOffset === "number"
			) {
				literalTemplateKeys(program.literalTemplateData, attributes.templateOffset, keys);
			} else if (
				opcode === Op.storePropertyStatic ||
				opcode === Op.storeProperty ||
				// Class members are non-enumerable definitions; literal members are not.
				(opcode === Op.defineProperty && attributes.enumerable !== false)
			) {
				const args = operands(fn, instruction);
				if (args[0] === undefined || isThis(fn, args[0])) continue;
				const key =
					opcode === Op.storePropertyStatic
						? (attributes.stringIndex as number | undefined)
						: args[1] === undefined
							? undefined
							: stringIndexOf(fn, args[1]);
				if (typeof key === "number") keys.add(key);
			}
		}
	}
	return keys;
}

export function coreClassLayouts(program: CoreProgram): CoreClassLayoutIndex {
	const definitions = findClassDefinitions(program);
	const bindings = classBindings(program);
	const members = new Map<CoreFunctionId, OwnMembers>();
	const methodClass = new Map<CoreFunctionId, CoreFunctionId>();
	for (const [constructor, definition] of definitions) {
		const own = prototypeMembers(definition);
		members.set(constructor, own);
		for (const method of own.methodFunctions) methodClass.set(method, constructor);
	}
	const layouts = new Map<CoreFunctionId, CoreClassLayout>();
	const building = new Set<CoreFunctionId>();
	const build = (constructor: CoreFunctionId): CoreClassLayout | undefined => {
		const known = layouts.get(constructor);
		if (known !== undefined || building.has(constructor)) return known;
		const own = members.get(constructor);
		if (own === undefined) return undefined;
		building.add(constructor);
		const fn = program.function(constructor);
		const control = constructorControl(fn);
		const parentConstructor =
			control.parentBinding === undefined
				? undefined
				: bindings.get(control.parentBinding);
		const parent = parentConstructor === undefined ? undefined : build(parentConstructor);
		building.delete(constructor);
		// An unresolved heritage leaves the inherited slots and methods unknown.
		if (fn.metadata.isDerivedConstructor && parent === undefined) return undefined;
		const { keys, complete } = walkConstructor(fn, control, parent);
		const accessors = new Set([...(parent?.accessors ?? []), ...own.accessors]);
		const methods = new Map<number, CoreFunctionId>();
		for (const method of parent?.methods ?? [])
			methods.set(method.stringIndex, method.target);
		for (const [stringIndex, target] of own.methods) {
			methods.set(stringIndex, target);
			accessors.delete(stringIndex);
		}
		for (const stringIndex of own.accessors) methods.delete(stringIndex);
		const layout: CoreClassLayout = Object.freeze({
			constructor,
			parent: parentConstructor,
			keys: Object.freeze(keys),
			complete,
			slotReserve: coreConstructorSlotReserve(fn, parent),
			methods: Object.freeze(
				[...methods].map(([stringIndex, target]) =>
					Object.freeze({ stringIndex, target }),
				),
			),
			accessors,
		});
		layouts.set(constructor, layout);
		return layout;
	};
	for (const constructor of definitions.keys()) build(constructor);
	const children = new Map<CoreFunctionId, Array<CoreFunctionId>>();
	for (const layout of layouts.values()) {
		if (layout.parent === undefined) continue;
		const siblings = children.get(layout.parent) ?? [];
		siblings.push(layout.constructor);
		children.set(layout.parent, siblings);
	}
	const family = new Map<CoreFunctionId, ReadonlyArray<CoreFunctionId>>();
	const collect = (constructor: CoreFunctionId, into: Array<CoreFunctionId>) => {
		into.push(constructor);
		for (const child of children.get(constructor) ?? []) collect(child, into);
	};
	for (const constructor of layouts.keys()) {
		const members: Array<CoreFunctionId> = [];
		collect(constructor, members);
		family.set(constructor, Object.freeze(members));
	}
	const byMethodName = new Map<number, Array<CoreFunctionId>>();
	const byKey = new Map<string, Array<CoreFunctionId>>();
	for (const layout of layouts.values()) {
		for (const { stringIndex } of layout.methods) {
			const list = byMethodName.get(stringIndex) ?? [];
			list.push(layout.constructor);
			byMethodName.set(stringIndex, list);
		}
		for (const key of layout.keys) {
			const id = coreClassLayoutKeyId(key);
			const list = byKey.get(id) ?? [];
			list.push(layout.constructor);
			byKey.set(id, list);
		}
	}
	return Object.freeze({
		layouts,
		prototypeLayout(fn: CoreFunctionStore, load: CoreInstructionId) {
			if (
				fn.instructionOpcode(load) !== Op.loadPropertyStatic ||
				!isPrototypeKey(program, fn.instructionAttributes(load).stringIndex)
			)
				return undefined;
			const owner = fn.kernel.operandAt(fn.kernel.instructionOperandStart(load));
			const binding = bindingOf(fn, owner);
			const constructor =
				binding === undefined
					? coreDirectCreatedFunction(fn, owner)
					: bindings.get(binding);
			return constructor === undefined ? undefined : layouts.get(constructor);
		},
		ordinaryKeys: ordinaryDataKeys(program),
		methodClass,
		family,
		byMethodName,
		byKey,
	});
}
