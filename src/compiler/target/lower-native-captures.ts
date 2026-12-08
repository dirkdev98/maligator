import { COMPILER_VALUE_KIND_NUMBER } from "../shared/compiler-value-kinds.ts";
import { instructionInputKind } from "../shared/instruction-facts.ts";
import { numericLoopShape, numberRecordSuccessors } from "./lower-native-fast-paths.ts";
import {
	analyzeNativeBodyFacts,
	bytecodeDominates,
	singleWriters,
} from "./native-body-facts.ts";
import { nativeInstructionEffects } from "./program-image.ts";
import type { NativeFunctionPlan } from "./program-image.ts";
import { vmExceptionHandlerTargets } from "./runtime-image.ts";
import type { BytecodeFunction, BytecodeInstruction } from "./runtime-image.ts";

export interface NativeCaptureAccessPlan {
	readonly ownsEnvironment: boolean;
	readonly owners: ReadonlyArray<{
		readonly ownerFunctionIndex: number;
		readonly lookupIndex: number;
	}>;
	readonly copiedValues: NonNullable<BytecodeFunction["closureCaptureValues"]>;
	readonly copiedClosureIps: ReadonlyArray<number>;
	readonly initialization: "lookup" | "complete-layout";
	readonly layout: ReadonlyArray<number>;
	readonly fallback: "owner-lookup";
}

export function selectNativeCaptureAccess(
	native: Pick<NativeFunctionPlan, "body" | "functionIndex" | "instructions">,
	functions: ReadonlyArray<BytecodeFunction> = [],
): NativeCaptureAccessPlan {
	const { body: fn, functionIndex } = native;
	const copiedValues =
		!fn.isGenerator && !fn.isAsync && fn.capturedCount === 0
			? (fn.closureCaptureValues ?? [])
			: [];
	const copies = new Set(
		copiedValues.map((value) => `${value.ownerFunctionIndex}:${value.capturedIndex}`),
	);
	const layout = fn.closureCaptureOwners;
	const owners = new Set<number>();
	const localScopes = new Set<number>();
	let ownsEnvironment = fn.capturedCount > 0;
	const callOwners = new Set<number>();
	for (const [ip, instruction] of fn.instructions.entries()) {
		const call = native.instructions[ip];
		if (
			call?.kind === "call" &&
			call.directClosureOwner !== undefined &&
			call.directClosureOwner !== functionIndex
		)
			callOwners.add(call.directClosureOwner);
		if (
			(instruction.opcode === "LOAD_CAPTURED" ||
				instruction.opcode === "STORE_CAPTURED" ||
				instruction.opcode === "GUARD_CLOSURE_ENVIRONMENT") &&
			instruction.ownerFunctionIndex !== functionIndex &&
			(instruction.ownerFunctionIndex >= 0 ||
				layout?.includes(instruction.ownerFunctionIndex)) &&
			!(
				instruction.opcode === "LOAD_CAPTURED" &&
				copies.has(`${instruction.ownerFunctionIndex}:${instruction.index}`)
			)
		)
			owners.add(instruction.ownerFunctionIndex);
		if (instruction.opcode === "ENV_PUSH" || instruction.opcode === "ENV_COPY")
			localScopes.add(instruction.scopeId);
		if (
			[
				"ENV_PUSH",
				"ENV_COPY",
				"ENV_POP",
				"ENV_RESTORE",
				"WITH_ENTER",
				"WITH_EXIT",
			].includes(instruction.opcode)
		)
			ownsEnvironment = false;
	}
	// An incoming per-iteration scope keeps its identity for the whole call. A
	// local loop scope can be replaced and must be resolved at each access.
	for (const scope of localScopes) owners.delete(scope);
	const knownLayout =
		layout !== undefined && layout.length <= 16 && !fn.isGenerator && !fn.isAsync
			? layout
			: undefined;
	const inLayout = (owner: number) => knownLayout?.includes(owner) === true;
	// A direct call passes its closure the scope that would have created it. Where the
	// entry resolves its owners from their known layout, resolving that scope with them
	// keeps each call from walking the chain and costs an entry without the call little.
	if ([...owners, ...callOwners].every(inLayout))
		for (const owner of callOwners) owners.add(owner);
	const completeLayout =
		owners.size > 0 && [...owners].every(inLayout) ? knownLayout : undefined;
	return {
		ownsEnvironment,
		copiedClosureIps:
			ownsEnvironment &&
			fn.capturedCount <= 16 &&
			!fn.isGenerator &&
			!fn.isAsync &&
			!fn.mappedArguments
				? fn.instructions.flatMap((instruction, ip) => {
						if (
							instruction.opcode !== "CREATE_FUNCTION" ||
							native.instructions[ip]?.kind === "direct-closure"
						)
							return [];
						const target = functions[instruction.functionIndex];
						const values = target?.closureCaptureValues;
						return values !== undefined &&
							values.length > 0 &&
							values.length <= 16 &&
							values.every((value) => value.ownerFunctionIndex === functionIndex)
							? [ip]
							: [];
					})
				: [],
		owners: [...owners]
			.sort((a, b) => a - b)
			.map((ownerFunctionIndex) => ({
				ownerFunctionIndex,
				lookupIndex: layout?.indexOf(ownerFunctionIndex) ?? -1,
			})),
		copiedValues,
		initialization: completeLayout === undefined ? "lookup" : "complete-layout",
		layout: completeLayout ?? [],
		fallback: "owner-lookup",
	};
}

export function nativeCaptureAccessPlansMatch(
	stored: NativeCaptureAccessPlan | undefined,
	selected: NativeCaptureAccessPlan,
): boolean {
	return (
		stored !== undefined &&
		stored.ownsEnvironment === selected.ownsEnvironment &&
		stored.copiedClosureIps.length === selected.copiedClosureIps.length &&
		stored.copiedClosureIps.every(
			(ip, index) => ip === selected.copiedClosureIps[index],
		) &&
		stored.initialization === selected.initialization &&
		stored.fallback === selected.fallback &&
		stored.layout.length === selected.layout.length &&
		stored.layout.every((owner, index) => owner === selected.layout[index]) &&
		stored.owners.length === selected.owners.length &&
		stored.owners.every((owner, index) => {
			const expected = selected.owners[index]!;
			return (
				owner.ownerFunctionIndex === expected.ownerFunctionIndex &&
				owner.lookupIndex === expected.lookupIndex
			);
		}) &&
		stored.copiedValues.length === selected.copiedValues.length &&
		stored.copiedValues.every((value, index) => {
			const expected = selected.copiedValues[index]!;
			return (
				value.ownerFunctionIndex === expected.ownerFunctionIndex &&
				value.capturedIndex === expected.capturedIndex
			);
		})
	);
}

/**
 * Until a closure needs shared storage, captured bindings live in rooted frame
 * slots. Certified immutable closures can copy those values without a heap owner.
 */
export interface NativeLazyCaptureEnvironment {
	/** Per instruction: ENVIRONMENT_ABSENT and/or ENVIRONMENT_PRESENT on arrival. */
	readonly states: Uint8Array;
	/** Some instruction can arrive in both states and must test a runtime flag. */
	readonly guarded: boolean;
}

export const ENVIRONMENT_ABSENT = 1;
export const ENVIRONMENT_PRESENT = 2;

export function needsCaptureEnvironmentObject(instruction: BytecodeInstruction): boolean {
	return (
		instruction.opcode === "CREATE_FUNCTION" ||
		instruction.opcode === "CREATE_PRIVATE_NAMES"
	);
}

export function planLazyCaptureEnvironment(
	fn: BytecodeFunction,
	captures: NativeCaptureAccessPlan,
): NativeLazyCaptureEnvironment | undefined {
	if (
		fn.capturedCount === 0 ||
		!captures.ownsEnvironment ||
		fn.isGenerator ||
		fn.isAsync ||
		fn.mappedArguments
	)
		return undefined;
	const count = fn.instructions.length;
	const copies = new Set(captures.copiedClosureIps);
	const needsEnvironment = (ip: number) =>
		!copies.has(ip) && needsCaptureEnvironmentObject(fn.instructions[ip]!);
	const handlers =
		fn.handlers.length === 0 ? [] : vmExceptionHandlerTargets(count, fn.handlers);
	const successors = (ip: number): Array<number> => {
		const instruction = fn.instructions[ip]!;
		const handler = handlers[ip];
		const exceptional = handler === undefined ? [] : [handler];
		switch (instruction.opcode) {
			case "JUMP":
				return [instruction.targetIp, ...exceptional];
			case "JUMP_IF":
				return [instruction.targetIp, ip + 1, ...exceptional];
			case "RETURN":
			case "THROW":
			case "LOAD_UNDECLARED":
				return exceptional;
			default:
				return [ip + 1, ...exceptional];
		}
	};
	const states = new Uint8Array(count);
	const walk = (pending: Array<number>, state: number, stopAtCreation: boolean) => {
		while (pending.length > 0) {
			const ip = pending.pop()!;
			if (ip < 0 || ip >= count || (states[ip]! & state) !== 0) continue;
			states[ip]! |= state;
			if (stopAtCreation && needsEnvironment(ip)) continue;
			pending.push(...successors(ip));
		}
	};
	walk([0], ENVIRONMENT_ABSENT, true);
	const returnsWithout = fn.instructions.some(
		(instruction, ip) =>
			instruction.opcode === "RETURN" && (states[ip]! & ENVIRONMENT_ABSENT) !== 0,
	);
	if (!returnsWithout) return undefined;
	const created: Array<number> = [];
	for (const [ip] of fn.instructions.entries())
		if ((states[ip]! & ENVIRONMENT_ABSENT) !== 0 && needsEnvironment(ip))
			created.push(...successors(ip));
	walk(created, ENVIRONMENT_PRESENT, false);
	return {
		states,
		guarded: states.some((state) => state === (ENVIRONMENT_ABSENT | ENVIRONMENT_PRESENT)),
	};
}

interface DeferredCapture {
	owner: number;
	slot: number;
	integer: boolean;
	stores: Array<number>;
}

/** Scalar stores can cross a backedge only when every path to an observer publishes them.
 * Service at the polling edge can throw or hand the scope to another fiber.
 */
export function deferredLoopCaptures(
	fn: BytecodeFunction,
	facts: NativeFunctionPlan["facts"],
	reps: NativeFunctionPlan["registerRepresentations"],
	stable: ReadonlySet<number>,
	required: ReadonlySet<number>,
	safepoints: ReadonlyMap<number, NativeFunctionPlan["gc"]["safepoints"][number]["kind"]>,
	expressionLocals: ReadonlySet<number>,
	reserved: (ip: number) => boolean,
) {
	if (
		fn.handlers.length ||
		fn.isGenerator ||
		fn.isAsync ||
		fn.instructions.length > 2048 ||
		!fn.instructions.some((op) => op.opcode === "GUARD_SERVICE_EPOCH") ||
		!fn.instructions.some(
			(op) =>
				op.opcode === "STORE_CAPTURED" &&
				(reps[op.src] === "int32" || reps[op.src] === "number"),
		)
	)
		return;
	const body = analyzeNativeBodyFacts(fn);
	const headers = new Set(
		fn.instructions.flatMap((op, ip) =>
			op.opcode === "JUMP" && op.targetIp <= ip ? [op.targetIp] : [],
		),
	);
	for (const header of headers) {
		const loop = numericLoopShape(fn, body, header);
		if (
			!loop ||
			loop.entryIp >= header ||
			safepoints.has(loop.entryIp) ||
			reserved(loop.entryIp) ||
			!loop.order.some((ip) => fn.instructions[ip]!.opcode === "GUARD_SERVICE_EPOCH")
		)
			continue;
		const cells = new Map<string, DeferredCapture>();
		const polls: Array<number> = [];
		const exits = new Set<number>();
		const eligible = loop.order.every((ip) => {
			const op = fn.instructions[ip]!;
			if (reserved(ip)) return false;
			const safepoint = safepoints.get(ip);
			if (safepoint === "loop-backedge") polls.push(ip);
			else if (safepoint !== undefined) return false;
			for (const to of numberRecordSuccessors(op, ip))
				if (!loop.members.has(to)) exits.add(to);
			switch (op.opcode) {
				case "STORE_CAPTURED": {
					if (
						!stable.has(op.ownerFunctionIndex) ||
						!required.has(op.ownerFunctionIndex) ||
						(reps[op.src] !== "number" && reps[op.src] !== "int32")
					)
						return false;
					const key = `${op.ownerFunctionIndex}:${op.index}`;
					let cell = cells.get(key);
					if (!cell) {
						cell = {
							owner: op.ownerFunctionIndex,
							slot: op.index,
							integer: true,
							stores: [],
						};
						cells.set(key, cell);
					}
					cell.stores.push(ip);
					cell.integer &&= reps[op.src] === "int32";
					return cells.size <= 4;
				}
				case "MOVE":
				case "JUMP":
				case "JUMP_IF":
				case "CREATE_NUMBER":
				case "CREATE_F64":
				case "GUARD_SERVICE_EPOCH":
				case "TYPEOF_COMPARE":
				case "PROBE_READ":
				case "CHECKED_INT32_ADD":
					return true;
				case "UNARY":
				case "BINARY": {
					if (
						op.opcode === "UNARY" &&
						op.operator === "+" &&
						instructionInputKind(facts?.[ip], op.src) === COMPILER_VALUE_KIND_NUMBER
					)
						return true;
					const effects = nativeInstructionEffects(op, facts?.[ip]);
					return !effects.throwing && !effects.reentry && !effects.collection;
				}
				default:
					return false;
			}
		});
		if (eligible && cells.size && polls.length) {
			const written = new Set(loop.order.flatMap((ip) => body.writes[ip]!));
			const indexed = loop.order.flatMap((ip) => {
				const op = fn.instructions[ip]!;
				return op.opcode === "PROBE_READ" &&
					op.readKind === "indexed" &&
					reps[op.object] === "boxed" &&
					reps[op.key] === "int32" &&
					!expressionLocals.has(op.object) &&
					!written.has(op.object)
					? [{ ip, receiver: op.object }]
					: [];
			});
			const writers = singleWriters(body);
			const epochs = loop.order.flatMap((ip) => {
				const op = fn.instructions[ip]!;
				if (op.opcode !== "GUARD_SERVICE_EPOCH") return [];
				const read = writers.get(op.epoch);
				return read !== undefined &&
					fn.instructions[read]!.opcode === "READ_SERVICE_EPOCH" &&
					!reserved(read) &&
					!expressionLocals.has(op.epoch) &&
					!written.has(op.epoch) &&
					bytecodeDominates(fn, body, read, loop.entryIp)
					? [{ ip, read }]
					: [];
			});
			return {
				cells: [...cells.values()],
				polls,
				exits,
				entry: loop.entryIp,
				indexed,
				epoch: epochs.length === 1 ? epochs[0] : undefined,
			};
		}
	}
	return;
}
