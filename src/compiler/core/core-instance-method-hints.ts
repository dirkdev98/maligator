import { primordialNodeAt } from "../shared/primordial-catalog.ts";
import type { CoreCompilationContext } from "./core-compilation.ts";
import { CORE_ACCESSOR_CANDIDATES_ATTRIBUTE } from "./core-internal-attributes.ts";
import {
	coreCommonJsRequiredModule,
	coreDirectCreatedFunction,
} from "./core-ir-call-targets.ts";
import type { CoreControlFlow } from "./core-ir-control-flow.ts";
import type {
	CoreFunctionId,
	CoreInstructionId,
	CoreOpcodeId,
	CoreValueId,
} from "./core-ir.ts";
import {
	coreBlockId,
	coreFunctionId,
	coreInstructionId,
	coreOpcodeId,
} from "./core-ir.ts";
import * as Op from "./core-opcode-ids.ts";
import type { CoreFunctionStore, CoreProgram } from "./core-store.ts";

function materializeInstructionOperands(
	fn: CoreFunctionStore,
	instruction: CoreInstructionId,
): Array<CoreValueId> {
	const start = fn.kernel.instructionOperandStart(instruction);
	const count = fn.kernel.instructionOperandCount(instruction);
	const values: Array<CoreValueId> = [];
	for (let index = 0; index < count; index++) {
		values.push(fn.kernel.operandAt(start + index));
	}
	return values;
}

export function directStringIndex(
	fn: CoreFunctionStore,
	value: CoreValueId,
	seen = new Set<CoreValueId>(),
): number | undefined {
	if (seen.has(value) || fn.kernel.valueDefinitionKind(value) !== 1) return undefined;
	seen.add(value);
	const definition = coreInstructionId(fn.kernel.valueDefinitionOwner(value));
	const opcode = fn.instructionOpcode(definition) | 0;
	if (opcode === Op.move) {
		const input = materializeInstructionOperands(fn, definition)[0];
		return input === undefined ? undefined : directStringIndex(fn, input, seen);
	}
	if (opcode !== Op.createString) return undefined;
	const index = fn.instructionAttributes(definition).stringIndex;
	return typeof index === "number" ? index : undefined;
}

interface StaticPropertyLoad {
	readonly receiver: CoreValueId;
	readonly stringIndex: number;
}

function staticPropertyLoad(
	fn: CoreFunctionStore,
	value: CoreValueId,
	seen = new Set<CoreValueId>(),
): StaticPropertyLoad | undefined {
	if (seen.has(value) || fn.kernel.valueDefinitionKind(value) !== 1) return undefined;
	seen.add(value);
	const definition = coreInstructionId(fn.kernel.valueDefinitionOwner(value));
	const opcode = fn.instructionOpcode(definition) | 0;
	if (opcode === Op.move) {
		const input = materializeInstructionOperands(fn, definition)[0];
		return input === undefined ? undefined : staticPropertyLoad(fn, input, seen);
	}
	if (opcode !== Op.loadPropertyStatic) return undefined;
	const index = fn.instructionAttributes(definition).stringIndex;
	const receiver = materializeInstructionOperands(fn, definition)[0];
	return typeof index === "number" && receiver !== undefined
		? { receiver, stringIndex: index }
		: undefined;
}

function canonicalMoveRoot(
	fn: CoreFunctionStore,
	value: CoreValueId,
	seen = new Set<CoreValueId>(),
): CoreValueId {
	if (seen.has(value) || fn.kernel.valueDefinitionKind(value) !== 1) return value;
	seen.add(value);
	const definition = coreInstructionId(fn.kernel.valueDefinitionOwner(value));
	if (fn.instructionOpcode(definition) !== Op.move) return value;
	const input = materializeInstructionOperands(fn, definition)[0];
	return input === undefined ? value : canonicalMoveRoot(fn, input, seen);
}

function stringConstantEquals(
	program: CoreProgram,
	index: number,
	value: string,
): boolean {
	const units = program.stringConstants[index];
	return (
		units?.length === value.length &&
		units.every((unit, position) => unit === value.charCodeAt(position))
	);
}

function directFunctionPrototypeOwner(
	program: CoreProgram,
	fn: CoreFunctionStore,
	value: CoreValueId,
	seen = new Set<CoreValueId>(),
): CoreFunctionId | undefined {
	if (seen.has(value) || fn.kernel.valueDefinitionKind(value) !== 1) return undefined;
	seen.add(value);
	const definition = coreInstructionId(fn.kernel.valueDefinitionOwner(value));
	const opcode = fn.instructionOpcode(definition) | 0;
	if (opcode === Op.move) {
		const input = materializeInstructionOperands(fn, definition)[0];
		return input === undefined
			? undefined
			: directFunctionPrototypeOwner(program, fn, input, seen);
	}
	// A derived class creates its prototype object and installs it on the constructor.
	if (opcode === Op.createObject) return installedPrototypeOwner(program, fn, value);
	if (opcode !== Op.loadPropertyStatic) return undefined;
	const stringIndex = fn.instructionAttributes(definition).stringIndex;
	if (
		typeof stringIndex !== "number" ||
		!stringConstantEquals(program, stringIndex, "prototype")
	) {
		return undefined;
	}
	const owner = materializeInstructionOperands(fn, definition)[0];
	return owner === undefined ? undefined : coreDirectCreatedFunction(fn, owner);
}

function installedPrototypeOwner(
	program: CoreProgram,
	fn: CoreFunctionStore,
	prototype: CoreValueId,
): CoreFunctionId | undefined {
	for (
		let use = fn.kernel.valueFirstUse(prototype);
		use >= 0;
		use = fn.kernel.useNext(use)
	) {
		if (fn.kernel.useOperand(use) !== 2) continue;
		const instruction = fn.kernel.useInstruction(use);
		if (fn.instructionCode(instruction) !== Op.defineProperty) {
			continue;
		}
		const [owner, key] = materializeInstructionOperands(fn, instruction);
		const stringIndex = key === undefined ? undefined : directStringIndex(fn, key);
		if (
			owner === undefined ||
			stringIndex === undefined ||
			!stringConstantEquals(program, stringIndex, "prototype")
		) {
			continue;
		}
		return coreDirectCreatedFunction(fn, owner);
	}
	return undefined;
}

/**
 * Functions that guess the callee of a call: prototype methods by name, from class
 * bodies and `F.prototype.name = function` stores, functions objects and cells hold, and
 * sibling methods of one object. The toolchain's own prototype methods guess only for
 * toolchain code: their names say nothing about application calls.
 */
export interface CoreInstanceMethodHints {
	readonly toolchain: ReadonlyMap<number, ReadonlyArray<CoreFunctionId>>;
	readonly application: ReadonlyMap<number, ReadonlyArray<CoreFunctionId>>;
	/** Application functions some object literal holds, by key. */
	readonly literalFunctions: ReadonlyMap<number, ReadonlyArray<CoreFunctionId>>;
	/** Methods of a single-assignment receiver, from its constructor, prototype or own stores. */
	readonly instanceCells: ReadonlyMap<
		string,
		ReadonlyMap<number, ReadonlyArray<CoreFunctionId>>
	>;
	readonly constructorCells: ReadonlyMap<string, CoreFunctionId>;
	readonly objectMethods: ReadonlyMap<
		string,
		ReadonlyMap<number, ReadonlyArray<CoreFunctionId>>
	>;
	readonly prototypeMethods: ReadonlyMap<
		CoreFunctionId,
		ReadonlyMap<number, ReadonlyArray<CoreFunctionId>>
	>;
	/** Methods of the one object literal a module or closure cell is ever assigned, by cell. */
	readonly literalCells: ReadonlyMap<string, ReadonlyMap<number, CoreFunctionId>>;
	/**
	 * The function a module or closure cell holds when it is only ever assigned a required
	 * CommonJS module that exports one function, or one function read from its exports.
	 */
	readonly functionCells: ReadonlyMap<string, CoreFunctionId>;
	/**
	 * For a function stored on an object, as a literal method or by `obj.name = function`,
	 * the functions the same object holds by key.
	 */
	readonly siblingMethods: ReadonlyMap<
		CoreFunctionId,
		ReadonlyMap<number, ReadonlyArray<CoreFunctionId>>
	>;
	/** Methods defined in class bodies, which class layouts may also resolve. */
	readonly classMethods: ReadonlySet<CoreFunctionId>;
}

function cellKey(
	fn: CoreFunctionStore,
	instruction: CoreInstructionId,
): string | undefined {
	const opcode = fn.instructionOpcode(instruction) | 0;
	const { index, functionIndex } = fn.instructionAttributes(instruction);
	if (typeof index !== "number") return undefined;
	if (opcode === Op.loadGlobal || opcode === Op.storeGlobal) return `global:${index}`;
	return (opcode === Op.loadCaptured || opcode === Op.storeCaptured) &&
		typeof functionIndex === "number"
		? `captured:${functionIndex}:${index}`
		: undefined;
}

function movedDefinition(
	fn: CoreFunctionStore,
	value: CoreValueId,
	seen = new Set<CoreValueId>(),
): CoreInstructionId | undefined {
	if (seen.has(value) || fn.kernel.valueDefinitionKind(value) !== 1) return undefined;
	seen.add(value);
	const definition = coreInstructionId(fn.kernel.valueDefinitionOwner(value));
	if (fn.instructionOpcode(definition) !== Op.move) return definition;
	const input = materializeInstructionOperands(fn, definition)[0];
	return input === undefined ? undefined : movedDefinition(fn, input, seen);
}

/** The function a value creates, or reads from a binding only ever assigned one function. */
type CoreFunctionValueResolver = (
	fn: CoreFunctionStore,
	value: CoreValueId,
) => CoreFunctionId | undefined;

/** The functions an object literal holds as its own properties, by key. */
function literalMethods(
	fn: CoreFunctionStore,
	literal: CoreInstructionId,
	functionValue: CoreFunctionValueResolver,
): ReadonlyMap<number, CoreFunctionId> | undefined {
	const keys = fn.instructionAttributes(literal).keyStringIndices;
	if (!Array.isArray(keys)) return undefined;
	const values = materializeInstructionOperands(fn, literal);
	const methods = new Map<number, CoreFunctionId>();
	keys.forEach((key, position) => {
		const value = values[position];
		const target = value === undefined ? undefined : functionValue(fn, value);
		if (typeof key === "number" && target !== undefined) methods.set(key, target);
	});
	return methods.size === 0 ? undefined : methods;
}

interface FunctionPropertyStore {
	readonly fn: CoreFunctionStore;
	readonly receiver: CoreValueId;
	/** The constant key, absent for a computed one. */
	readonly stringIndex: number | undefined;
	readonly value: CoreValueId;
	readonly prototypeOwner?: CoreFunctionId;
}

/**
 * A property store whose value is created in place or read from a binding, either of
 * which may be a function once every binding is known.
 */
function functionPropertyStore(
	fn: CoreFunctionStore,
	instruction: CoreInstructionId,
	opcode: "storePropertyStatic" | "storeProperty",
): FunctionPropertyStore | undefined {
	const operands = materializeInstructionOperands(fn, instruction);
	const [receiver, key] = operands;
	const value = opcode === "storeProperty" ? operands[2] : key;
	const definition = value === undefined ? undefined : movedDefinition(fn, value);
	const source =
		definition === undefined ? undefined : fn.instructionOpcodeName(definition);
	if (
		receiver === undefined ||
		value === undefined ||
		(source !== "createFunction" && source !== "loadCaptured" && source !== "loadGlobal")
	)
		return undefined;
	const stringIndex =
		opcode === "storePropertyStatic"
			? fn.instructionAttributes(instruction).stringIndex
			: key === undefined
				? undefined
				: directStringIndex(fn, key);
	return {
		fn,
		receiver,
		stringIndex: typeof stringIndex === "number" ? stringIndex : undefined,
		value,
	};
}

function addHint(
	hints: Map<number, Array<CoreFunctionId>>,
	stringIndex: number,
	target: CoreFunctionId,
): void {
	const targets = hints.get(stringIndex) ?? [];
	if (!targets.includes(target)) targets.push(target);
	hints.set(stringIndex, targets);
}

// Every opcode the hint scan below reads.
const HINT_SOURCE_OPCODES: ReadonlyArray<CoreOpcodeId> = [
	Op.createObjectShaped,
	Op.storePropertyStatic,
	Op.storeProperty,
	Op.storeGlobal,
	Op.storeCaptured,
	Op.defineProperty,
].map(coreOpcodeId);

export function coreInstanceMethodHints(
	program: CoreProgram,
	context?: CoreCompilationContext,
): CoreInstanceMethodHints {
	const hints = new Map<number, Array<CoreFunctionId>>();
	const classMethods = new Set<CoreFunctionId>();
	const prototypeMethods = new Map<CoreFunctionId, Map<number, Array<CoreFunctionId>>>();
	// A second assignment leaves the cell without one value to guess from.
	const stored = new Map<
		string,
		{ readonly fn: CoreFunctionStore; readonly definition: CoreInstructionId } | null
	>();
	const literals: Array<{
		readonly fn: CoreFunctionStore;
		readonly instruction: CoreInstructionId;
	}> = [];
	const propertyStores: Array<FunctionPropertyStore> = [];
	for (const functionId of program.functionIds()) {
		const fn = program.function(functionId);
		for (const instruction of fn.opcodeSites().instructions(HINT_SOURCE_OPCODES)) {
			const opcode = fn.instructionOpcodeName(instruction);
			if (opcode === "createObjectShaped" && fn.metadata.toolchain !== true) {
				literals.push({ fn, instruction });
				continue;
			}
			if (opcode === "storePropertyStatic" || opcode === "storeProperty") {
				const store = functionPropertyStore(fn, instruction, opcode);
				if (store !== undefined) propertyStores.push(store);
				continue;
			}
			// A direct eval's setter would otherwise count as a second assignment of every
			// binding the eval can see. Each hint feeds guarded dispatch or a heuristic,
			// so a binding eval code does reassign only costs guard misses.
			if (
				(opcode === "storeGlobal" || opcode === "storeCaptured") &&
				fn.metadata.directEvalBridge !== true
			) {
				const key = cellKey(fn, instruction);
				const value = materializeInstructionOperands(fn, instruction)[0];
				const definition = value === undefined ? undefined : movedDefinition(fn, value);
				if (key === undefined) continue;
				if (
					definition !== undefined &&
					fn.instructionOpcode(definition) === Op.createEmpty
				)
					continue;
				stored.set(
					key,
					stored.has(key) || definition === undefined ? null : { fn, definition },
				);
				continue;
			}
			if (
				opcode !== "defineProperty" ||
				fn.instructionAttributes(instruction).enumerable !== false
			) {
				continue;
			}
			const [receiver, key, value] = materializeInstructionOperands(fn, instruction);
			if (receiver === undefined || key === undefined || value === undefined) continue;
			const stringIndex = directStringIndex(fn, key);
			const target = coreDirectCreatedFunction(fn, value);
			if (stringIndex === undefined || target === undefined) continue;
			const constructor = coreDirectCreatedFunction(fn, receiver);
			if (
				constructor !== undefined &&
				program.function(constructor).metadata.isClassConstructor
			) {
				propertyStores.push({ fn, receiver, stringIndex, value });
				continue;
			}
			const owner = directFunctionPrototypeOwner(program, fn, receiver);
			if (owner === undefined || !program.function(owner).metadata.isClassConstructor)
				continue;
			propertyStores.push({ fn, receiver, stringIndex, value, prototypeOwner: owner });
			classMethods.add(target);
		}
	}
	// A guess is only as good as its guard: a function declaration referenced by name, as
	// in `{ run }` or `{ calculate: compute }`, keeps that one function unless reassigned.
	const functionValue: CoreFunctionValueResolver = (fn, value) => {
		const direct = coreDirectCreatedFunction(fn, value);
		if (direct !== undefined) return direct;
		const definition = movedDefinition(fn, value);
		const opcode =
			definition === undefined ? undefined : fn.instructionOpcodeName(definition);
		const source =
			opcode === "loadGlobal" || opcode === "loadCaptured"
				? stored.get(cellKey(fn, definition!) ?? "")
				: undefined;
		if (source === undefined || source === null) return undefined;
		const target = source.fn.instructionAttributes(source.definition).functionIndex;
		return source.fn.instructionOpcode(source.definition) === Op.createFunction &&
			typeof target === "number" &&
			program.hasFunction(coreFunctionId(target))
			? coreFunctionId(target)
			: undefined;
	};
	// An object a binding holds is the one its single assignment created.
	const objectKey = (fn: CoreFunctionStore, value: CoreValueId): string | undefined => {
		const definition = movedDefinition(fn, value);
		if (definition === undefined) return undefined;
		const opcode = fn.instructionOpcode(definition) | 0;
		if (opcode !== Op.loadGlobal && opcode !== Op.loadCaptured)
			return `${fn.id}:${definition}`;
		const source = stored.get(cellKey(fn, definition) ?? "");
		return source === undefined || source === null
			? undefined
			: `${source.fn.id}:${source.definition}`;
	};
	const objectMethods = new Map<string, Map<number, Array<CoreFunctionId>>>();
	const methodObjects = new Map<CoreFunctionId, Set<string>>();
	const addObjectMethod = (
		object: string,
		stringIndex: number | undefined,
		target: CoreFunctionId,
	) => {
		const objects = methodObjects.get(target) ?? new Set<string>();
		objects.add(object);
		methodObjects.set(target, objects);
		if (stringIndex === undefined) return;
		const methods = objectMethods.get(object) ?? new Map<number, Array<CoreFunctionId>>();
		addHint(methods, stringIndex, target);
		objectMethods.set(object, methods);
	};
	for (const { fn, receiver, stringIndex, value, prototypeOwner } of propertyStores) {
		const target = functionValue(fn, value);
		if (target === undefined) continue;
		// A constructor captured by its own methods resolves through its binding once all
		// stores are known. Its prototype and its statics have separate sibling methods.
		let owner = prototypeOwner;
		if (owner === undefined) {
			const load = staticPropertyLoad(fn, receiver);
			if (
				load === undefined ||
				!stringConstantEquals(program, load.stringIndex, "prototype")
			) {
				const object = objectKey(fn, receiver);
				if (object !== undefined) addObjectMethod(object, stringIndex, target);
				continue;
			}
			owner = functionValue(fn, load.receiver);
		}
		if (owner === undefined || stringIndex === undefined) continue;
		const object = `prototype:${owner}`;
		addObjectMethod(object, stringIndex, target);
		prototypeMethods.set(owner, objectMethods.get(object)!);
		if (coreDirectCreatedFunction(fn, value) !== undefined)
			addHint(hints, stringIndex, target);
	}
	for (const { fn, instruction } of literals)
		for (const [key, target] of literalMethods(fn, instruction, functionValue) ?? [])
			addObjectMethod(`${fn.id}:${instruction}`, key, target);
	const siblingMethods = new Map<
		CoreFunctionId,
		ReadonlyMap<number, ReadonlyArray<CoreFunctionId>>
	>();
	for (const [target, objects] of methodObjects) {
		const [first] = objects;
		let siblings = objects.size === 1 ? objectMethods.get(first!) : undefined;
		if (objects.size > 1) {
			const merged = new Map<number, Array<CoreFunctionId>>();
			for (const object of objects)
				for (const [stringIndex, methods] of objectMethods.get(object) ?? [])
					for (const method of methods) addHint(merged, stringIndex, method);
			siblings = merged;
		}
		if (siblings !== undefined && siblings.size > 0) siblingMethods.set(target, siblings);
	}
	const application = new Map<number, ReadonlyArray<CoreFunctionId>>();
	for (const [stringIndex, targets] of hints) {
		const owned = targets.filter(
			(target) => program.function(target).metadata.toolchain !== true,
		);
		if (owned.length > 0) application.set(stringIndex, owned);
	}
	const exports = new Map<number, CommonJsExportFunctions | undefined>();
	const moduleExports = (id: number) => {
		if (!exports.has(id)) {
			const wrapper = context?.data.cjsModuleFunctionIndices[id];
			exports.set(
				id,
				wrapper === undefined || !program.hasFunction(coreFunctionId(wrapper))
					? undefined
					: commonJsExportFunctions(
							program,
							program.function(coreFunctionId(wrapper)),
							functionValue,
						),
			);
		}
		return exports.get(id);
	};
	// `const api = makeApi()` holds whichever literal the factory returns. Each call
	// creates fresh closures, but they share their function, which is all a guard tests.
	const factoryMethods = (
		fn: CoreFunctionStore,
		call: CoreInstructionId,
	): ReadonlyMap<number, CoreFunctionId> | undefined => {
		const callee = materializeInstructionOperands(fn, call)[0];
		const target = callee === undefined ? undefined : functionValue(fn, callee);
		if (target === undefined) return undefined;
		const factory = program.function(target);
		if (factory.isGenerator || factory.isAsync || factory.metadata.isClassConstructor)
			return undefined;
		let methods: Map<number, CoreFunctionId> | undefined;
		for (const block of factory.blockIds()) {
			const terminator = factory.blockTerminator(block);
			if (factory.instructionKind(terminator) !== "return") continue;
			const result = materializeInstructionOperands(factory, terminator)[0];
			const literal = result === undefined ? undefined : movedDefinition(factory, result);
			if (
				literal === undefined ||
				factory.instructionOpcode(literal) !== Op.createObjectShaped
			)
				return undefined;
			const returned = literalMethods(factory, literal, functionValue);
			if (methods === undefined) methods = new Map(returned);
			else
				for (const [key, method] of methods)
					if (returned?.get(key) !== method) methods.delete(key);
		}
		return methods !== undefined && methods.size > 0 ? methods : undefined;
	};
	// A cell holds one literal, directly or as a factory's result, or a CommonJS
	// module's exports either directly or through the slot the program entry stores an
	// eager `require` in.
	const cellMethods = (
		key: string,
		hops: number,
	): ReadonlyMap<number, CoreFunctionId> | undefined => {
		const value = stored.get(key);
		if (value === undefined || value === null) return undefined;
		const { fn, definition } = value;
		const opcode = fn.instructionOpcode(definition) | 0;
		if (opcode === Op.createObjectShaped)
			return literalMethods(fn, definition, functionValue);
		const required = coreCommonJsRequiredModule(fn, definition);
		if (required !== undefined) return moduleExports(required)?.methods;
		if (opcode === Op.call) return factoryMethods(fn, definition);
		const source =
			opcode === Op.loadGlobal || opcode === Op.loadCaptured
				? cellKey(fn, definition)
				: undefined;
		return source === undefined || hops === 0 ? undefined : cellMethods(source, hops - 1);
	};
	// The module a `require` call returns, or the slot the program entry stores it in.
	const requiredModule = (
		fn: CoreFunctionStore,
		definition: CoreInstructionId,
	): number | undefined => {
		const required = coreCommonJsRequiredModule(fn, definition);
		if (required !== undefined) return required;
		const opcode = fn.instructionOpcode(definition) | 0;
		if (opcode !== Op.loadGlobal && opcode !== Op.loadCaptured) return undefined;
		const source = stored.get(cellKey(fn, definition) ?? "");
		return source === undefined || source === null
			? undefined
			: coreCommonJsRequiredModule(source.fn, source.definition);
	};
	// `const parse = require("m")`, `const { parse } = require("m")`,
	// `const parse = require("m").parse` and `import { parse } from "./m.cjs"` all
	// leave a cell one exported function.
	const requiredFunction = (
		fn: CoreFunctionStore,
		definition: CoreInstructionId,
	): CoreFunctionId | undefined => {
		const required = coreCommonJsRequiredModule(fn, definition);
		if (required !== undefined) return moduleExports(required)?.callable;
		if (fn.instructionOpcode(definition) !== Op.loadPropertyStatic) return undefined;
		const stringIndex = fn.instructionAttributes(definition).stringIndex;
		const receiver = materializeInstructionOperands(fn, definition)[0];
		const module = receiver === undefined ? undefined : movedDefinition(fn, receiver);
		const id = module === undefined ? undefined : requiredModule(fn, module);
		return id === undefined || typeof stringIndex !== "number"
			? undefined
			: moduleExports(id)?.methods?.get(stringIndex);
	};
	const instanceCells = new Map<
		string,
		ReadonlyMap<number, ReadonlyArray<CoreFunctionId>>
	>();
	const literalCells = new Map<string, ReadonlyMap<number, CoreFunctionId>>();
	const functionCells = new Map<string, CoreFunctionId>();
	const constructorCells = new Map<string, CoreFunctionId>();
	for (const [key, value] of stored) {
		if (value === null) continue;
		const { fn, definition } = value;
		const opcode = fn.instructionOpcode(definition);
		const own = objectMethods.get(`${fn.id}:${definition}`);
		if (opcode === Op.construct || opcode === Op.createBaseConstructReceiver) {
			const constructor = fn.kernel.operandAt(
				fn.kernel.instructionOperandStart(definition),
			);
			const owner = functionValue(fn, constructor);
			const inherited = owner === undefined ? undefined : prototypeMethods.get(owner);
			if (inherited !== undefined || own !== undefined)
				instanceCells.set(key, new Map([...(inherited ?? []), ...(own ?? [])]));
		} else if (own !== undefined) instanceCells.set(key, own);
		const methods = cellMethods(key, 1);
		if (methods !== undefined) literalCells.set(key, methods);
		if (opcode === Op.createFunction) {
			const constructor = fn.instructionAttributes(definition).functionIndex;
			if (typeof constructor === "number")
				constructorCells.set(key, coreFunctionId(constructor));
		}
		const target = requiredFunction(fn, definition);
		if (target !== undefined) functionCells.set(key, target);
	}
	const literalFunctions = new Map<number, Array<CoreFunctionId>>();
	for (const { fn, instruction } of literals)
		for (const [key, target] of literalMethods(fn, instruction, functionValue) ?? []) {
			if (program.function(target).metadata.toolchain === true) continue;
			const targets = literalFunctions.get(key) ?? [];
			if (!targets.includes(target)) targets.push(target);
			literalFunctions.set(key, targets);
		}
	return {
		toolchain: hints,
		application,
		literalFunctions,
		literalCells,
		instanceCells,
		constructorCells,
		objectMethods,
		prototypeMethods,
		functionCells,
		siblingMethods,
		classMethods,
	};
}

interface CommonJsExportFunctions {
	/**
	 * Functions the wrapper stores on its `exports` object, or puts in the literal it
	 * assigns to `module.exports`, by key.
	 */
	readonly methods?: ReadonlyMap<number, CoreFunctionId>;
	/** The function the wrapper's only assignment to `module.exports` stores. */
	readonly callable?: CoreFunctionId;
}

/**
 * The functions a CommonJS module exports. The wrapper receives `module` and `exports`
 * as its first two parameters.
 */
function commonJsExportFunctions(
	program: CoreProgram,
	wrapper: CoreFunctionStore,
	functionValue: CoreFunctionValueResolver,
): CommonJsExportFunctions | undefined {
	if (wrapper.parameterCount < 2) return undefined;
	const module = wrapper.kernel.functionParameter(0);
	const exportsObject = wrapper.kernel.functionParameter(1);
	const cells = new Map<string, CoreValueId>();
	const created = new Map<string, CoreFunctionId>();
	for (const instruction of wrapper.instructionIds()) {
		if (wrapper.instructionCode(instruction) !== Op.storeCaptured) continue;
		const key = cellKey(wrapper, instruction);
		const value = materializeInstructionOperands(wrapper, instruction)[0];
		if (key === undefined || value === undefined) continue;
		const root = canonicalMoveRoot(wrapper, value);
		if (root === module || root === exportsObject) cells.set(key, root);
		const target = coreDirectCreatedFunction(wrapper, value);
		if (target !== undefined) created.set(key, target);
	}
	const rootOf = (value: CoreValueId): CoreValueId | undefined => {
		const root = canonicalMoveRoot(wrapper, value);
		if (root === module || root === exportsObject) return root;
		const definition = movedDefinition(wrapper, value);
		if (definition === undefined) return undefined;
		const opcode = wrapper.instructionOpcode(definition) | 0;
		if (opcode === Op.loadCaptured) return cells.get(cellKey(wrapper, definition) ?? "");
		if (opcode !== Op.loadPropertyStatic) return undefined;
		const [receiver] = materializeInstructionOperands(wrapper, definition);
		const stringIndex = wrapper.instructionAttributes(definition).stringIndex;
		return receiver !== undefined &&
			rootOf(receiver) === module &&
			typeof stringIndex === "number" &&
			stringConstantEquals(program, stringIndex, "exports")
			? exportsObject
			: undefined;
	};
	const methods = new Map<number, CoreFunctionId>();
	const assigned: Array<CoreFunctionId | undefined> = [];
	for (const instruction of wrapper.instructionIds()) {
		if (wrapper.instructionCode(instruction) !== Op.storePropertyStatic) continue;
		const [receiver, value] = materializeInstructionOperands(wrapper, instruction);
		const stringIndex = wrapper.instructionAttributes(instruction).stringIndex;
		if (receiver === undefined || value === undefined || typeof stringIndex !== "number")
			continue;
		const owner = rootOf(receiver);
		if (owner === exportsObject) {
			const definition = movedDefinition(wrapper, value);
			const target =
				coreDirectCreatedFunction(wrapper, value) ??
				(definition !== undefined &&
				wrapper.instructionOpcode(definition) === Op.loadCaptured
					? created.get(cellKey(wrapper, definition) ?? "")
					: undefined);
			if (target !== undefined) methods.set(stringIndex, target);
		} else if (
			owner === module &&
			stringConstantEquals(program, stringIndex, "exports")
		) {
			assigned.push(functionValue(wrapper, value));
			const literal = movedDefinition(wrapper, value);
			if (
				literal !== undefined &&
				wrapper.instructionOpcode(literal) === Op.createObjectShaped
			)
				for (const [key, target] of literalMethods(wrapper, literal, functionValue) ?? [])
					methods.set(key, target);
		}
	}
	const callable = assigned.length === 1 ? assigned[0] : undefined;
	return methods.size === 0 && callable === undefined
		? undefined
		: {
				...(methods.size === 0 ? {} : { methods }),
				...(callable === undefined ? {} : { callable }),
			};
}

export interface CoreAccessorHints {
	readonly hasInstanceTarget?: CoreFunctionValueResolver;
	readonly getters: ReadonlyMap<number, ReadonlyArray<CoreFunctionId>>;
	readonly setters: ReadonlyMap<number, ReadonlyArray<CoreFunctionId>>;
	/** Names some object literal, store, or definition also gives an ordinary property. */
	readonly ordinary: ReadonlySet<number>;
	receiverGetter(
		fn: CoreFunctionStore,
		receiver: CoreValueId,
		name: number,
	): CoreFunctionId | undefined;
	receiverSetter(
		fn: CoreFunctionStore,
		receiver: CoreValueId,
		name: number,
	): CoreFunctionId | undefined;
}

/** Object keys of a literal template value starting at `position`; returns the next position. */
export function literalTemplateKeys(
	data: ReadonlyArray<number>,
	position: number,
	keys: Set<number>,
	depth = 0,
): number {
	if (depth > 128 || position >= data.length) return data.length;
	const tag = data[position++]!;
	if (tag === 3 || tag === 5 || tag === 6) return position + 1;
	if (tag === 4) return position + 2;
	if (tag !== 8 && tag !== 9) return position;
	const count = data[position++]!;
	for (let index = 0; index < count && position < data.length; index++) {
		if (tag === 9) {
			// Index keys (tag 12) name elements, not string constants.
			const keyTag = data[position++];
			const key = data[position++]!;
			if (keyTag === 10) keys.add(key);
		}
		position = literalTemplateKeys(data, position, keys, depth + 1);
	}
	return position;
}

function isHasInstanceKey(
	fn: CoreFunctionStore,
	program: CoreProgram,
	key: CoreValueId,
): boolean {
	let source = movedDefinition(fn, key);
	if (source !== undefined && fn.instructionCode(source) === Op.toPropertyKey)
		source = movedDefinition(
			fn,
			fn.kernel.operandAt(fn.kernel.instructionOperandStart(source) + 1),
		);
	if (source === undefined) return false;
	const attrs = fn.instructionAttributes(source);
	if (fn.instructionCode(source) === Op.loadPrimordial)
		return primordialNodeAt(attrs.nodeIndex as number)?.[0] === "%Symbol.hasInstance%";
	if (
		fn.instructionCode(source) !== Op.loadPropertyStatic ||
		typeof attrs.stringIndex !== "number" ||
		!stringConstantEquals(program, attrs.stringIndex, "hasInstance")
	)
		return false;
	const base = movedDefinition(
		fn,
		fn.kernel.operandAt(fn.kernel.instructionOperandStart(source)),
	);
	if (base === undefined || fn.instructionCode(base) !== Op.loadGlobalProperty)
		return false;
	const name = fn.instructionAttributes(base).nameStringIndex;
	return typeof name === "number" && stringConstantEquals(program, name, "Symbol");
}

interface AccessorOwner {
	readonly getters: Map<number, CoreFunctionId>;
	readonly setters: Map<number, CoreFunctionId>;
	prototype?: AccessorOwner;
}

/**
 * The class constructor each function's `this` holds when every use of its closures
 * calls them with that constructor as the receiver. A class definition calls its
 * static initializer this way, so `new this()` in a static block or static field
 * constructs the class itself.
 */
function classReceivers(program: CoreProgram): Map<CoreFunctionId, CoreFunctionId> {
	const receivers = new Map<CoreFunctionId, CoreFunctionId | null>();
	const createFunction = [coreOpcodeId(Op.createFunction)];
	for (const id of program.functionIds()) {
		const fn = program.function(id);
		for (const create of fn.opcodeSites().instructions(createFunction)) {
			const closure = fn.kernel.resultAt(fn.kernel.instructionResultStart(create));
			const target = coreDirectCreatedFunction(fn, closure);
			if (target === undefined || program.function(target).metadata.lexicalThis) continue;
			let owner = receivers.get(target);
			for (
				let use = fn.kernel.valueFirstUse(closure);
				use >= 0 && owner !== null;
				use = fn.kernel.useNext(use)
			) {
				if (!fn.kernel.useLive(use)) continue;
				const call = fn.kernel.useInstruction(use);
				const receiver =
					fn.instructionCode(call) === Op.call && fn.kernel.useOperand(use) === 0
						? coreDirectCreatedFunction(
								fn,
								fn.kernel.operandAt(fn.kernel.instructionOperandStart(call) + 1),
							)
						: undefined;
				owner =
					receiver !== undefined &&
					program.function(receiver).metadata.isClassConstructor &&
					(owner === undefined || owner === receiver)
						? receiver
						: null;
			}
			receivers.set(target, owner ?? null);
		}
	}
	const fixed = new Map<CoreFunctionId, CoreFunctionId>();
	for (const [target, owner] of receivers) if (owner !== null) fixed.set(target, owner);
	return fixed;
}

/** Receiver provenance only nominates a callee. Unknown writes may change it before the guarded call. */
function accessorReceiverHints(
	program: CoreProgram,
	objects: Map<string, AccessorOwner>,
	classes: Map<CoreFunctionId, AccessorOwner>,
	constructors: ReadonlyMap<string, CoreFunctionId>,
) {
	const cells = new Map<string, AccessorOwner | null>();
	const setPrototype = [coreOpcodeId(Op.setPrototype)];
	const storeCell = [coreOpcodeId(Op.storeCaptured), coreOpcodeId(Op.storeGlobal)];
	const thisClasses = classReceivers(program);
	const classOf = (fn: CoreFunctionStore, value: CoreValueId) => {
		const direct = coreDirectCreatedFunction(fn, value);
		if (direct !== undefined) return direct;
		const def = movedDefinition(fn, value);
		if (def === undefined) return undefined;
		return fn.instructionCode(def) === Op.loadThis
			? thisClasses.get(fn.id)
			: constructors.get(cellKey(fn, def) ?? "");
	};
	const ownerOf = (
		fn: CoreFunctionStore,
		value: CoreValueId,
	): AccessorOwner | undefined => {
		const def = movedDefinition(fn, value);
		if (def === undefined) return undefined;
		const code = fn.instructionCode(def);
		if (code === Op.loadCaptured || code === Op.loadGlobal)
			return cells.get(cellKey(fn, def)!) ?? undefined;
		const own = objects.get(`${fn.id}:${def}`);
		if (own !== undefined) return own;
		if (code === Op.loadPropertyStatic) {
			const name = fn.instructionAttributes(def).stringIndex;
			if (typeof name !== "number" || !stringConstantEquals(program, name, "prototype"))
				return undefined;
		} else if (code !== Op.construct && code !== Op.createBaseConstructReceiver)
			return undefined;
		const constructor = classOf(
			fn,
			fn.kernel.operandAt(fn.kernel.instructionOperandStart(def)),
		);
		return constructor === undefined ? undefined : classes.get(constructor);
	};
	for (const id of program.functionIds()) {
		const fn = program.function(id);
		for (const set of fn.opcodeSites().instructions(setPrototype)) {
			const start = fn.kernel.instructionOperandStart(set);
			const object = fn.kernel.operandAt(start);
			const def = movedDefinition(fn, object);
			if (def === undefined || fn.instructionCode(def) !== Op.createObject) continue;
			const parent = ownerOf(fn, fn.kernel.operandAt(start + 1));
			if (parent === undefined) continue;
			const objectKey = `${id}:${def}`;
			let owner = objects.get(objectKey);
			if (owner === undefined) {
				owner = { getters: new Map(), setters: new Map() };
				objects.set(objectKey, owner);
				const ctor = installedPrototypeOwner(program, fn, object);
				if (ctor !== undefined) classes.set(ctor, owner);
			}
			owner.prototype = parent;
		}
	}
	for (const id of program.functionIds()) {
		const fn = program.function(id);
		for (const store of fn.opcodeSites().instructions(storeCell)) {
			const cell = cellKey(fn, store);
			const value = fn.kernel.operandAt(fn.kernel.instructionOperandStart(store));
			const owner = ownerOf(fn, value);
			if (cell === undefined || owner === undefined) continue;
			cells.set(cell, !cells.has(cell) || cells.get(cell) === owner ? owner : null);
		}
	}
	return (
		fn: CoreFunctionStore,
		receiver: CoreValueId,
		name: number,
		kind: "getters" | "setters",
	) => {
		const def = movedDefinition(fn, receiver);
		let owner =
			def !== undefined && fn.instructionCode(def) === Op.loadPrototype
				? ownerOf(fn, fn.kernel.operandAt(fn.kernel.instructionOperandStart(def)))
						?.prototype
				: ownerOf(fn, receiver);
		let visited: Set<AccessorOwner> | undefined;
		while (owner !== undefined) {
			const target = owner[kind].get(name);
			// Either half of an accessor ends the lookup on its owner.
			if (
				target !== undefined ||
				owner.getters.has(name) ||
				owner.setters.has(name) ||
				owner.prototype === undefined
			)
				return target;
			visited ??= new Set();
			if (visited.has(owner)) return undefined;
			visited.add(owner);
			owner = owner.prototype;
		}
		return undefined;
	};
}

/** Class definitions nominate callable targets. The runtime probe and call guard establish their identities. */
export function coreAccessorHints(program: CoreProgram): CoreAccessorHints {
	const hasInstance = new Map<CoreFunctionId, CoreFunctionId>();
	const hasInstanceCells = new Map<string, CoreFunctionId>();
	const getters = new Map<number, Array<CoreFunctionId>>();
	const setters = new Map<number, Array<CoreFunctionId>>();
	const ordinary = new Set<number>();
	const objects = new Map<string, AccessorOwner>();
	const classes = new Map<CoreFunctionId, AccessorOwner>();
	const constructors = new Map<string, CoreFunctionId>();
	const siblingAccessors = new Map<CoreFunctionId, AccessorOwner>();
	// A store of a name with a class setter is usually that setter's call.
	const stored = new Set<number>();
	const setterNames = new Set<number>();
	for (const functionId of program.functionIds()) {
		const fn = program.function(functionId);
		const prototypeAccessors = new Map<CoreValueId, AccessorOwner>();
		for (const instruction of fn.instructionIds()) {
			const opcode = fn.instructionCode(instruction) | 0;
			if (opcode < 0) continue;
			const attributes = fn.kernel.instructionAttributes(instruction);
			if (opcode === Op.storeCaptured || opcode === Op.storeGlobal) {
				const target = coreDirectCreatedFunction(
					fn,
					fn.kernel.operandAt(fn.kernel.instructionOperandStart(instruction)),
				);
				if (
					target !== undefined &&
					program.function(target).metadata.isClassConstructor
				) {
					const key = cellKey(fn, instruction);
					if (key !== undefined) constructors.set(key, target);
				}
				continue;
			}
			if (
				opcode === Op.storePropertyStatic &&
				typeof attributes.stringIndex === "number"
			) {
				stored.add(attributes.stringIndex);
				continue;
			}
			if (
				opcode === Op.createObjectShaped &&
				Array.isArray(attributes.keyStringIndices)
			) {
				for (const key of attributes.keyStringIndices)
					if (typeof key === "number") ordinary.add(key);
				continue;
			}
			if (
				opcode === Op.instantiateLiteralTemplate &&
				typeof attributes.templateOffset === "number"
			) {
				literalTemplateKeys(
					program.literalTemplateData,
					attributes.templateOffset,
					ordinary,
				);
				continue;
			}
			if (opcode === Op.storeProperty || opcode === Op.defineProperty) {
				const [receiver, key, method] = materializeInstructionOperands(fn, instruction);
				if (key === undefined) continue;
				const stringIndex = directStringIndex(fn, key);
				if (stringIndex !== undefined) {
					ordinary.add(stringIndex);
					continue;
				}
				if (
					opcode !== Op.defineProperty ||
					attributes.enumerable !== false ||
					receiver === undefined ||
					method === undefined ||
					!isHasInstanceKey(fn, program, key)
				)
					continue;
				const owner = coreDirectCreatedFunction(fn, receiver);
				const target = coreDirectCreatedFunction(fn, method);
				if (
					owner === undefined ||
					!program.function(owner).metadata.isClassConstructor ||
					target === undefined
				)
					continue;
				hasInstance.set(owner, target);
				for (
					let use = fn.kernel.valueFirstUse(receiver);
					use >= 0;
					use = fn.kernel.useNext(use)
				) {
					if (!fn.kernel.useLive(use)) continue;
					const store = fn.kernel.useInstruction(use);
					const code = fn.instructionCode(store);
					if (code !== Op.storeGlobal && code !== Op.storeCaptured) continue;
					const cell = cellKey(fn, store);
					if (cell !== undefined) hasInstanceCells.set(cell, target);
				}
				continue;
			}
			if (opcode !== Op.defineAccessor) continue;
			const [receiver, key, value] = materializeInstructionOperands(fn, instruction);
			if (receiver === undefined || key === undefined || value === undefined) continue;
			const stringIndex = directStringIndex(fn, key);
			if (stringIndex === undefined) continue;
			const owner = directFunctionPrototypeOwner(program, fn, receiver);
			const target = coreDirectCreatedFunction(fn, value);
			const hints =
				attributes.kind === "get"
					? getters
					: attributes.kind === "set"
						? setters
						: undefined;
			const classOwner =
				owner !== undefined && program.function(owner).metadata.isClassConstructor;
			if (!classOwner || target === undefined || hints === undefined)
				ordinary.add(stringIndex);
			if (target === undefined || hints === undefined) continue;
			let origin = prototypeAccessors.get(receiver);
			if (!origin) {
				origin = { getters: new Map(), setters: new Map() };
				prototypeAccessors.set(receiver, origin);
				const def = movedDefinition(fn, receiver);
				if (def !== undefined) objects.set(`${fn.id}:${def}`, origin);
				if (classOwner) classes.set(owner, origin);
			}
			(hints === getters ? origin.getters : origin.setters).set(stringIndex, target);
			if (hints === setters) setterNames.add(stringIndex);
			if (!classOwner && hints !== getters) continue;
			addHint(hints, stringIndex, target);
		}
		for (const [prototype, origin] of prototypeAccessors) {
			for (
				let use = fn.kernel.valueFirstUse(prototype);
				use >= 0;
				use = fn.kernel.useNext(use)
			) {
				if (!fn.kernel.useLive(use) || fn.kernel.useOperand(use) !== 0) continue;
				const definition = fn.kernel.useInstruction(use);
				const opcode = fn.instructionCode(definition);
				if (opcode !== Op.defineProperty && opcode !== Op.defineAccessor) continue;
				const method = coreDirectCreatedFunction(
					fn,
					fn.kernel.operandAt(fn.kernel.instructionOperandStart(definition) + 2),
				);
				if (method !== undefined) siblingAccessors.set(method, origin);
			}
		}
	}
	for (const stringIndex of stored)
		if (!setters.has(stringIndex)) ordinary.add(stringIndex);
	const receiverHint =
		objects.size === 0 && classes.size === 0
			? undefined
			: accessorReceiverHints(program, objects, classes, constructors);
	const receiverAccessor = (
		fn: CoreFunctionStore,
		receiver: CoreValueId,
		name: number,
		kind: "getters" | "setters",
	) => {
		const definition = movedDefinition(fn, receiver);
		return definition !== undefined && fn.instructionCode(definition) === Op.loadThis
			? siblingAccessors.get(fn.id)?.[kind].get(name)
			: receiverHint?.(fn, receiver, name, kind);
	};
	return {
		hasInstanceTarget:
			hasInstance.size === 0
				? undefined
				: (fn, rhs) => {
						const owner = coreDirectCreatedFunction(fn, rhs);
						if (owner !== undefined) return hasInstance.get(owner);
						const source = movedDefinition(fn, rhs);
						const cell = source === undefined ? undefined : cellKey(fn, source);
						return cell === undefined ? undefined : hasInstanceCells.get(cell);
					},
		getters,
		setters,
		ordinary,
		receiverGetter(fn, receiver, name) {
			return getters.has(name)
				? receiverAccessor(fn, receiver, name, "getters")
				: undefined;
		},
		receiverSetter(fn, receiver, name) {
			return setterNames.has(name)
				? receiverAccessor(fn, receiver, name, "setters")
				: undefined;
		},
	};
}

/**
 * The accessors a `probeRead` result can be, when `value` is one. The getter lookup
 * base can differ from the call receiver for a super reference.
 */
export function coreProbedAccessorTargets(
	fn: CoreFunctionStore,
	value: CoreValueId,
): ReadonlyArray<CoreFunctionId> | undefined {
	if (fn.kernel.valueDefinitionKind(value) !== 1) return undefined;
	const definition = coreInstructionId(fn.kernel.valueDefinitionOwner(value));
	if (fn.instructionOpcode(definition) !== Op.probeRead) return undefined;
	const attributes = fn.instructionAttributes(definition);
	const { readKind } = attributes;
	const candidates = attributes[CORE_ACCESSOR_CANDIDATES_ATTRIBUTE];
	return (readKind === "getter" ||
		readKind === "setter" ||
		readKind === "has-instance") &&
		Array.isArray(candidates) &&
		fn.kernel.resultAt(fn.kernel.instructionResultStart(definition)) === value
		? candidates.map((index) => coreFunctionId(index as number))
		: undefined;
}

function receiverMethodTargets(
	fn: CoreFunctionStore,
	definition: CoreInstructionId,
	key: string | undefined,
	name: number,
	hints: CoreInstanceMethodHints,
): ReadonlyArray<CoreFunctionId> | undefined {
	if (key !== undefined) {
		const literal = hints.literalCells.get(key)?.get(name);
		return literal === undefined ? hints.instanceCells.get(key)?.get(name) : [literal];
	}
	const opcode = fn.instructionOpcode(definition);
	if (opcode === Op.loadThis) return hints.siblingMethods.get(fn.id)?.get(name);
	const own = hints.objectMethods.get(`${fn.id}:${definition}`)?.get(name);
	if (
		own !== undefined ||
		(opcode !== Op.construct && opcode !== Op.createBaseConstructReceiver)
	)
		return own;
	const constructor = fn.kernel.operandAt(fn.kernel.instructionOperandStart(definition));
	const source = movedDefinition(fn, constructor);
	const owner =
		coreDirectCreatedFunction(fn, constructor) ??
		(source === undefined
			? undefined
			: hints.constructorCells.get(cellKey(fn, source) ?? ""));
	return owner === undefined ? undefined : hints.prototypeMethods.get(owner)?.get(name);
}

// These are preferences for guarded dispatch. Keeping the first snapshot avoids a
// whole-program scan after every local rewrite; a stale hint only costs a guard miss.
const builtinReceiverHints = new WeakMap<CoreProgram, CoreInstanceMethodHints>();

export function corePrefersScriptMethod(
	program: CoreProgram,
	context: CoreCompilationContext,
	fn: CoreFunctionStore,
	receiver: CoreValueId,
	name: number,
	controlFlow?: () => CoreControlFlow,
): boolean {
	const definition = movedDefinition(fn, receiver);
	if (definition === undefined) {
		// Inlining a constructor joins its new receiver with the ordinary construct result.
		// Inspect one join so loop-carried receivers never trigger a recursive CFG walk.
		if (!controlFlow || fn.kernel.valueDefinitionKind(receiver) !== 0) return false;
		const block = coreBlockId(fn.kernel.valueDefinitionOwner(receiver));
		if (block === fn.entry) return false;
		const cfg = controlFlow();
		const incoming = cfg.predecessors[block]!;
		if (incoming.length === 0 || incoming.length > 4) return false;
		const index = fn.kernel.valueDefinitionIndex(receiver);
		return incoming.every((edge) => {
			if (cfg.edges.kind(edge) !== "ordinary") return false;
			const value = cfg.edges.argument(edge, index);
			return (
				value !== undefined && corePrefersScriptMethod(program, context, fn, value, name)
			);
		});
	}
	const opcode = fn.instructionOpcode(definition);
	if (
		opcode === Op.createObject ||
		opcode === Op.createObjectShaped ||
		opcode === Op.createArray ||
		opcode === Op.createFunction ||
		opcode === Op.createArgumentsObject
	)
		return true;
	const key = cellKey(fn, definition);
	if (
		key === undefined &&
		opcode !== Op.loadThis &&
		opcode !== Op.construct &&
		opcode !== Op.createBaseConstructReceiver
	)
		return false;
	let hints = builtinReceiverHints.get(program);
	if (hints === undefined) {
		hints = coreInstanceMethodHints(program, context);
		builtinReceiverHints.set(program, hints);
	}
	return (
		(key !== undefined && hints.constructorCells.has(key)) ||
		receiverMethodTargets(fn, definition, key, name, hints) !== undefined
	);
}

/**
 * The functions a call guesses: the function its callee's cell holds, or the functions
 * a method call's name points to. `literalFunctions` adds those object literals hold
 * under the name to the prototype methods, for a site that dispatches over several
 * guesses.
 */
export function coreInstanceMethodTargets(
	fn: CoreFunctionStore,
	callee: CoreValueId,
	receiver: CoreValueId | undefined,
	hints: CoreInstanceMethodHints,
	literalFunctions = false,
): ReadonlyArray<CoreFunctionId> | undefined {
	const probed = coreProbedAccessorTargets(fn, callee);
	if (probed !== undefined) return probed;
	const calleeCell = movedDefinition(fn, callee);
	const cellFunction =
		calleeCell === undefined
			? undefined
			: hints.functionCells.get(cellKey(fn, calleeCell) ?? "");
	if (cellFunction !== undefined) return [cellFunction];
	const load = staticPropertyLoad(fn, callee);
	if (
		load === undefined ||
		receiver === undefined ||
		canonicalMoveRoot(fn, load.receiver) !== canonicalMoveRoot(fn, receiver)
	) {
		return undefined;
	}
	const self = movedDefinition(fn, receiver);
	if (self !== undefined) {
		const targets = receiverMethodTargets(
			fn,
			self,
			cellKey(fn, self),
			load.stringIndex,
			hints,
		);
		if (targets !== undefined && targets.length <= 4) return targets;
	}
	// A method that its receiver lacks may come from another object by inheritance.
	const lackingMethod =
		hints.siblingMethods.has(fn.id) &&
		self !== undefined &&
		fn.instructionOpcode(self) === Op.loadThis;
	const methods = (
		fn.metadata.toolchain === true ? hints.toolchain : hints.application
	).get(load.stringIndex);
	const held =
		(literalFunctions || lackingMethod) && fn.metadata.toolchain !== true
			? (hints.literalFunctions.get(load.stringIndex) ?? [])
			: [];
	const guesses = [...new Set([...(methods ?? []), ...held])];
	// A name more prototypes or literals share guesses nothing; the prototype methods alone may.
	const targets = guesses.length > 0 && guesses.length <= 4 ? guesses : methods;
	return targets !== undefined && targets.length > 0 && targets.length <= 4
		? targets
		: undefined;
}

/**
 * The functions `this.name()` calls in a method stored on an object, when that object
 * also holds functions under `name`: mixins such as Express's `app` and `res` call their
 * own methods this way.
 */
export function coreSiblingMethodTargets(
	fn: CoreFunctionStore,
	callee: CoreValueId,
	receiver: CoreValueId | undefined,
	hints: CoreInstanceMethodHints,
): ReadonlyArray<CoreFunctionId> | undefined {
	const load = staticPropertyLoad(fn, callee);
	const self = receiver === undefined ? undefined : movedDefinition(fn, receiver);
	if (
		load === undefined ||
		self === undefined ||
		fn.instructionOpcode(self) !== Op.loadThis ||
		canonicalMoveRoot(fn, load.receiver) !== canonicalMoveRoot(fn, receiver!)
	)
		return undefined;
	const targets = hints.siblingMethods.get(fn.id)?.get(load.stringIndex);
	return targets !== undefined && targets.length <= 4 ? targets : undefined;
}

export function coreInstanceMethodHint(
	fn: CoreFunctionStore,
	callee: CoreValueId,
	receiver: CoreValueId | undefined,
	hints: CoreInstanceMethodHints,
): CoreFunctionId | undefined {
	const targets = coreInstanceMethodTargets(fn, callee, receiver, hints);
	return targets?.length === 1 ? targets[0] : undefined;
}
