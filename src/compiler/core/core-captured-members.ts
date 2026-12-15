import { unconfinedDynamicCode } from "../shared/compiler-facts.ts";
import { compilerPropertyKeyIsArrayIndex } from "../shared/property-key.ts";
import { coreInitializedCapturedReadMembership } from "./core-compilation.ts";
import type { CoreCompilationContext } from "./core-compilation.ts";
import type { CoreEditor } from "./core-editor.ts";
import { removeInstructionAndOwnedProof } from "./core-effect-proof-edits.ts";
import { coreFunctionId } from "./core-ir.ts";
import type {
	CoreFunctionId,
	CoreInstructionId,
	CoreOpcodeId,
	CoreValueId,
} from "./core-ir.ts";
import { literalDefinition, literalResult } from "./core-literal-graph.ts";
import * as Op from "./core-opcode-ids.ts";
import type { CoreFunctionStore, CoreProgram } from "./core-store.ts";

type Site = { fn: CoreFunctionStore; at: CoreInstructionId };
interface Candidate extends Site {
	reads: Array<Site>;
}

function operand(fn: CoreFunctionStore, at: CoreInstructionId, n: number) {
	return fn.kernel.operandAt(fn.kernel.instructionOperandStart(at) + n);
}

function address(fn: CoreFunctionStore, at: CoreInstructionId) {
	const { functionIndex, index } = fn.instructionAttributes(at);
	return `${functionIndex as number}:${index as number}`;
}

function* uses(fn: CoreFunctionStore, value: CoreValueId) {
	for (let use = fn.kernel.valueFirstUse(value); use >= 0; use = fn.kernel.useNext(use)) {
		if (fn.kernel.useLive(use))
			yield { at: fn.kernel.useInstruction(use), position: fn.kernel.useOperand(use) };
	}
}

function memberKey(
	program: CoreProgram,
	fn: CoreFunctionStore,
	at: CoreInstructionId,
	array: boolean,
) {
	const named = fn.instructionCode(at) === Op.loadPropertyStatic;
	const definition = named ? at : literalDefinition(fn, operand(fn, at, 1));
	if (definition === undefined) return undefined;
	const attrs = fn.instructionAttributes(definition);
	if (named || fn.instructionCode(definition) === Op.createString) {
		if (typeof attrs.stringIndex !== "number") return undefined;
		if (!array) return attrs.stringIndex;
		// `"0"` names element 0, while `"00"` and `"-0"` name ordinary properties.
		const text = program.stringConstantText(attrs.stringIndex);
		return compilerPropertyKeyIsArrayIndex(text) ? Number(text) : undefined;
	}
	if (
		array &&
		fn.instructionCode(definition) === Op.createNumber &&
		typeof attrs.value === "number" &&
		Number.isInteger(attrs.value) &&
		attrs.value >= 0 &&
		attrs.value < 0xffffffff
	)
		return attrs.value;
	return undefined;
}

function precedes(
	fn: CoreFunctionStore,
	before: CoreInstructionId,
	after: CoreInstructionId,
) {
	if (fn.instructionBlock(before) !== fn.instructionBlock(after)) return false;
	for (let at = fn.instructionNext(before); at !== undefined; at = fn.instructionNext(at))
		if (at === after) return true;
	return false;
}

function privateMember(
	program: CoreProgram,
	{ fn, at: store }: Site,
	readSlots: ReadonlySet<string>,
	foreignWrites: ReadonlySet<string>,
) {
	const object = operand(fn, store, 0);
	const allocation = literalDefinition(fn, object);
	if (
		allocation === undefined ||
		fn.instructionBlock(allocation) !== fn.instructionBlock(store) ||
		fn.kernel.valueHandlerUseCount(object) !== 0
	)
		return;
	const array = fn.instructionCode(allocation) === Op.createArray;
	const literal = fn.instructionCode(allocation) === Op.createObjectShaped;
	let define: CoreInstructionId | undefined;
	for (const { at, position } of uses(fn, object)) {
		if (position !== 0) return;
		if (at === store) continue;
		const code = fn.instructionCode(at);
		if (
			code === Op.defineProperty &&
			!literal &&
			define === undefined &&
			precedes(fn, at, store)
		) {
			define = at;
			continue;
		}
		if (!array && code === Op.storeCaptured) {
			// Class evaluation publishes its inner name before installing the static members.
			const alias = address(fn, at);
			if (!foreignWrites.has(alias) && !readSlots.has(alias)) continue;
		}
		if (
			!array &&
			!literal &&
			code === Op.loadPropertyStatic &&
			fn.instructionAttributes(at).stringIndex ===
				program.stringConstantSlot("prototype", "first") &&
			fn.valueUseCount(literalResult(fn, at)) === 0 &&
			fn.kernel.valueHandlerUseCount(literalResult(fn, at)) === 0
		)
			continue;
		return;
	}
	const fields = new Map<number, CoreValueId>();
	if (literal) {
		// A shaped literal's keys are unique own data slots, each set by one operand.
		const keys = fn.instructionAttributes(allocation).keyStringIndices;
		if (!Array.isArray(keys)) return;
		for (const [index, key] of keys.entries())
			if (typeof key === "number") fields.set(key, operand(fn, allocation, index));
	} else {
		if (define === undefined) return;
		const key = memberKey(program, fn, define, array);
		if (typeof key !== "number") return;
		if (array) {
			const length = fn.instructionAttributes(allocation).length;
			if (typeof length !== "number" || key >= length) return;
		}
		fields.set(key, operand(fn, define, 2));
	}
	return { allocation, define, array, literal, fields };
}

function memberClosure(program: CoreProgram, fn: CoreFunctionStore, field: CoreValueId) {
	const created = literalDefinition(fn, field);
	if (created === undefined || fn.instructionCode(created) !== Op.createFunction) return;
	const target = program.function(
		coreFunctionId(fn.instructionAttributes(created).functionIndex as number),
	);
	return (
		target.metadata.lexicalThis ||
		(target.metadata.strict &&
			!target.metadata.isClassConstructor &&
			!target.isAsync &&
			!target.isGenerator &&
			!reachesReceiver(program, target, new Set([target.id])))
	);
}

/**
 * A method that reads or captures its receiver can expose or mutate the holder. An arrow
 * function shares its creator's receiver, so the walk follows nested arrows; any other
 * nested function has a receiver of its own.
 */
function reachesReceiver(
	program: CoreProgram,
	fn: CoreFunctionStore,
	seen: Set<CoreFunctionId>,
): boolean {
	const sites = fn.opcodeSites();
	if (sites.hasAny([Op.loadThis, Op.loadSuperProperty, Op.storeSuperProperty]))
		return true;
	for (const at of sites.instructions([Op.loadIntrinsic as CoreOpcodeId]))
		if (fn.instructionAttributes(at).intrinsic === "__directEval") return true;
	for (const at of sites.instructions([Op.createFunction as CoreOpcodeId])) {
		const nested = program.function(
			coreFunctionId(fn.instructionAttributes(at).functionIndex as number),
		);
		if (!nested.metadata.lexicalThis || seen.has(nested.id)) continue;
		seen.add(nested.id);
		if (reachesReceiver(program, nested, seen)) return true;
	}
	return false;
}

/** Every read of the holder must select the same member for one closure to replace it. */
function selectedKey(program: CoreProgram, cell: Candidate, array: boolean) {
	let selected: number | undefined;
	for (const { fn, at: load } of cell.reads) {
		for (const { at, position } of uses(fn, literalResult(fn, load))) {
			const code = fn.instructionCode(at);
			if (position !== 0 || (code !== Op.loadProperty && code !== Op.loadPropertyStatic))
				continue;
			const key = memberKey(program, fn, at, array);
			if (typeof key !== "number" || (selected !== undefined && key !== selected)) return;
			selected = key;
		}
	}
	return selected;
}

function startsEmpty(fn: CoreFunctionStore, key: string) {
	for (const at of fn.bodyInstructionIds(fn.entry)) {
		const code = fn.instructionCode(at);
		if (code === Op.createEmpty) continue;
		if (code !== Op.storeCaptured) break;
		const input = literalDefinition(fn, operand(fn, at, 0));
		if (
			address(fn, at) === key &&
			input !== undefined &&
			fn.instructionCode(input) === Op.createEmpty
		)
			return true;
	}
	return false;
}

function projectedReads(
	program: CoreProgram,
	cell: Candidate,
	address: string,
	member: {
		readonly array: boolean;
		readonly key: number;
		readonly ignoresReceiver: boolean;
	},
	initialized: ReadonlySet<string>,
) {
	const reads: Array<Site & { receiver: CoreValueId }> = [];
	let emptyOnEntry: boolean | undefined;
	for (const { fn, at: load } of cell.reads) {
		const receiver = literalResult(fn, load);
		if (fn.kernel.valueHandlerUseCount(receiver)) return;
		const properties = new Set<CoreInstructionId>();
		const calls: Array<CoreInstructionId> = [];
		const checks: Array<CoreInstructionId> = [];
		for (const { at, position } of uses(fn, receiver)) {
			const code = fn.instructionCode(at);
			if (
				position === 0 &&
				(code === Op.loadProperty || code === Op.loadPropertyStatic) &&
				memberKey(program, fn, at, member.array) === member.key &&
				fn.valueRepresentation(literalResult(fn, at)) === fn.valueRepresentation(receiver)
			)
				properties.add(at);
			else if (position === 0 && code === Op.throwIfTdz) checks.push(at);
			else if (position === 1 && code === Op.call && member.ignoresReceiver)
				calls.push(at);
			else return;
		}
		for (const call of calls) {
			const callee = literalDefinition(fn, operand(fn, call, 0));
			if (callee === undefined || !properties.has(callee)) return;
		}
		const ready = initialized.has(`${fn.id}:${address}`);
		for (const at of properties) {
			// A lookup on undefined must throw before the call evaluates its arguments.
			if (
				!ready &&
				(!(emptyOnEntry ??= startsEmpty(cell.fn, address)) ||
					!checks.some((check) => precedes(fn, check, at)))
			)
				return;
			reads.push({ fn, at, receiver });
		}
	}
	return reads;
}

/**
 * Store the actual member closure from each activation so inlining can use its
 * environment. The holder is private only if every alias and call receiver is accounted for.
 */
export function forwardCapturedMembers(
	program: CoreProgram,
	context: CoreCompilationContext,
	sites: ReadonlyMap<CoreFunctionId, { captures: ReadonlyArray<CoreInstructionId> }>,
	foreignWrites: ReadonlySet<string>,
	edit: (id: CoreFunctionId) => CoreEditor,
) {
	if (unconfinedDynamicCode(context.facts)) return;
	const candidates = new Map<string, Candidate>();
	for (const [id, { captures }] of sites) {
		const fn = program.function(id);
		for (const at of captures) {
			if (fn.instructionCode(at) !== Op.storeCaptured) continue;
			const value = literalDefinition(fn, operand(fn, at, 0));
			if (value === undefined) continue;
			const code = fn.instructionCode(value);
			if (
				code !== Op.createArray &&
				code !== Op.createObjectShaped &&
				(code !== Op.createFunction ||
					!program.function(
						coreFunctionId(fn.instructionAttributes(value).functionIndex as number),
					).metadata.isClassConstructor)
			)
				continue;
			const key = address(fn, at);
			if (!foreignWrites.has(key)) candidates.set(key, { fn, at, reads: [] });
		}
	}
	if (!candidates.size) return;
	const readSlots = new Set<string>();
	for (const [id, { captures }] of sites) {
		const fn = program.function(id);
		for (const at of captures) {
			const code = fn.instructionCode(at);
			if (code !== Op.loadCaptured && code !== Op.storeCaptured) continue;
			const key = address(fn, at);
			const cell = candidates.get(key);
			if (code === Op.loadCaptured) {
				readSlots.add(key);
				cell?.reads.push({ fn, at });
			} else if (cell && (cell.fn !== fn || at !== cell.at)) {
				const input = literalDefinition(fn, operand(fn, at, 0));
				if (input === undefined || fn.instructionCode(input) !== Op.createEmpty)
					candidates.delete(key);
			}
		}
	}
	const initialized = coreInitializedCapturedReadMembership(context);
	for (const [key, cell] of candidates) {
		if (!cell.reads.length) continue;
		const member = privateMember(program, cell, readSlots, foreignWrites);
		if (!member) continue;
		const selected = selectedKey(program, cell, member.array);
		const field = selected === undefined ? undefined : member.fields.get(selected);
		const ignoresReceiver =
			field === undefined ? undefined : memberClosure(program, cell.fn, field);
		if (selected === undefined || field === undefined || ignoresReceiver === undefined)
			continue;
		const reads = projectedReads(
			program,
			cell,
			key,
			{ array: member.array, key: selected, ignoresReceiver },
			initialized,
		);
		if (!reads?.length) continue;
		const editor = edit(cell.fn.id);
		editor.replaceInstruction(cell.at, "storeCaptured", [field], {
			attributes: cell.fn.instructionAttributes(cell.at),
			sourcePosition: cell.fn.instructionSourcePosition(cell.at),
		});
		for (const { fn, at, receiver } of reads) {
			const reader = edit(fn.id);
			reader.replaceValueUses(literalResult(fn, at), receiver);
			removeInstructionAndOwnedProof(reader, fn, at);
		}
		if (member.array) removeInstructionAndOwnedProof(editor, cell.fn, member.define!);
		if (member.array || member.literal)
			removeInstructionAndOwnedProof(editor, cell.fn, member.allocation);
	}
}
