import { COMPILER_VALUE_KIND_NUMBER } from "../shared/compiler-value-kinds.ts";
import {
	instructionInputIntegerRange,
	instructionInputKind,
} from "../shared/instruction-facts.ts";
import { stringConstantEquals } from "../shared/string-constant.ts";
import { bytecodeLoopInstructions } from "./bytecode-loops.ts";
import { nativeSuspensionIps } from "./lower-native-suspension.ts";
import type { NativeBodyFacts } from "./native-body-facts.ts";
import { bytecodeDominates, singleWriters } from "./native-body-facts.ts";
import {
	nativeVirtualValueFlow,
	validateNativeVirtualValue,
} from "./native-virtual-value.ts";
import type { NativeFunctionPlan } from "./program-image.ts";

export const NATIVE_ENUMERATION_SNAPSHOT_CAPACITY = 16;
export const NATIVE_ENUMERATION_ENTRY_FIELD_CAPACITY = 8;
export const NATIVE_ENUMERATION_SNAPSHOT_KINDS = [
	"keys",
	"values",
	"entries",
	"names",
	"symbols",
	"own_keys",
] as const;

export interface NativeObjectEnumerationSnapshotPlan {
	readonly callIp: number;
	readonly kind: (typeof NATIVE_ENUMERATION_SNAPSHOT_KINDS)[number];
	readonly lengthIps: ReadonlyArray<number>;
	readonly elementIps: ReadonlyArray<number>;
	readonly entryProjections: ReadonlyArray<{
		readonly elementIp: number;
		readonly fields: ReadonlyArray<{
			readonly ip: number;
			readonly field: 0 | 1;
		}>;
	}>;
	readonly claimedIps: ReadonlyArray<number>;
	readonly borrowedRegisters: ReadonlyArray<number>;
	readonly fallback: "original-instructions";
}

function entryProjection(
	native: NativeFunctionPlan,
	body: NativeBodyFacts,
	callIp: number,
	elementIp: number,
	strings: ReadonlyArray<ReadonlyArray<number>>,
	unavailable: (ip: number) => boolean,
	suspensions: ReadonlySet<number> | undefined,
): NativeObjectEnumerationSnapshotPlan["entryProjections"][number] | undefined {
	const fn = native.body,
		producer = fn.instructions[elementIp];
	if (producer?.opcode !== "LOAD_PROPERTY" || fn.instructions.length > 512)
		return undefined;
	const resets = new Set([callIp, ...(suspensions ?? [])]);
	const flow = nativeVirtualValueFlow(
		fn.instructions,
		elementIp,
		producer.dst,
		resets,
		body.handlerTargets,
		body,
	);
	const fields: Array<{ ip: number; field: 0 | 1 }> = [];
	const consumers = new Map<number, ReadonlyArray<number>>();
	const writers = singleWriters(body);
	for (const [ip, aliases] of flow) {
		if (
			aliases.may.size > 0 &&
			(body.handlerTargets[ip] !== undefined || body.handlerEntries.has(ip))
		)
			return undefined;
		if (ip === elementIp) continue;
		const op = fn.instructions[ip]!;
		const reads = body.reads[ip]!.filter((register) => aliases.may.has(register));
		if (reads.length === 0 || op.opcode === "MOVE" || op.opcode === "THROW_IF_TDZ")
			continue;
		if (reads.length !== 1 || !aliases.must.has(reads[0]!) || unavailable(ip))
			return undefined;
		let field: 0 | 1 | undefined;
		if (op.opcode === "LOAD_PROPERTY" && op.object === reads[0]) {
			const writerIp = writers.get(op.key);
			const writer = writerIp === undefined ? undefined : fn.instructions[writerIp];
			const range = instructionInputIntegerRange(native.facts?.[ip], op.key);
			const representation = native.registerRepresentations[op.key];
			if (
				writer?.opcode === "CREATE_NUMBER" &&
				(writer.value === 0 || writer.value === 1) &&
				bytecodeDominates(fn, body, writerIp!, ip)
			)
				field = writer.value;
			else if (
				(representation === "int32" ||
					representation === "number" ||
					instructionInputKind(native.facts?.[ip], op.key) ===
						COMPILER_VALUE_KIND_NUMBER) &&
				range !== undefined &&
				range.minimum === range.maximum &&
				(range.minimum === 0 || range.minimum === 1)
			)
				field = range.minimum;
		} else if (op.opcode === "LOAD_PROPERTY_STATIC" && op.object === reads[0]) {
			if (stringConstantEquals(strings[op.stringIndex], "0")) field = 0;
			else if (stringConstantEquals(strings[op.stringIndex], "1")) field = 1;
		}
		if (field === undefined || fields.length === NATIVE_ENUMERATION_ENTRY_FIELD_CAPACITY)
			return undefined;
		fields.push({ ip, field });
		consumers.set(ip, reads);
	}
	if (fields.length === 0) return undefined;
	try {
		validateNativeVirtualValue(
			fn.instructions,
			elementIp,
			producer.dst,
			consumers,
			() => {
				throw new RangeError("Observed enumeration pair");
			},
			undefined,
			false,
			resets,
			body.handlerTargets,
			body,
		);
	} catch (error) {
		if (!(error instanceof RangeError)) throw error;
		return undefined;
	}
	return {
		elementIp,
		fields: fields.sort((left, right) => left.ip - right.ip),
	};
}

export function selectNativeObjectEnumerationSnapshots(
	native: NativeFunctionPlan,
	body: NativeBodyFacts,
	strings: ReadonlyArray<ReadonlyArray<number>>,
	unavailable: (ip: number) => boolean,
): Array<NativeObjectEnumerationSnapshotPlan> {
	const fn = native.body;
	if (fn.profileSiteIds !== undefined || fn.instructions.length > 4096) return [];
	// A snapshot or a projected entry must be produced again before any read after resume.
	const suspensions =
		native.mode === "resumable" ? new Set(nativeSuspensionIps(fn)) : undefined;
	const named = (index: number, name: string): boolean =>
		stringConstantEquals(strings[index], name);
	const maximumPlans = 8;
	const maximumCandidates = 16;
	const candidates: Array<{
		ip: number;
		result: number;
		kind: NativeObjectEnumerationSnapshotPlan["kind"];
	}> = [];
	for (const ip of body.callIps) {
		const call = fn.instructions[ip]!;
		if (
			(call.opcode !== "CALL" && call.opcode !== "CALL_KNOWN") ||
			call.arguments.length === 0 ||
			body.projection?.unreachable.has(ip) ||
			body.handlerTargets[ip] !== undefined ||
			unavailable(ip)
		)
			continue;
		let kind: NativeObjectEnumerationSnapshotPlan["kind"] | undefined;
		if (call.opcode === "CALL_KNOWN") {
			if (call.construct || call.argumentMode !== undefined) continue;
			switch (call.operation) {
				case "Object.keys":
					kind = "keys";
					break;
				case "Object.values":
					kind = "values";
					break;
				case "Object.entries":
					kind = "entries";
					break;
				case "Object.getOwnPropertyNames":
					kind = "names";
					break;
				case "Reflect.ownKeys":
					kind = "own_keys";
					break;
				case "Object.getOwnPropertySymbols":
					kind = "symbols";
					break;
				default:
					continue;
			}
		}
		if (call.opcode === "CALL") {
			for (let prior = ip - 1; prior >= Math.max(0, ip - 16); prior--) {
				if (body.jumpTargets.has(prior + 1)) break;
				const op = fn.instructions[prior]!;
				if (
					op.opcode === "JUMP" ||
					op.opcode === "JUMP_IF" ||
					op.opcode === "RETURN" ||
					op.opcode === "THROW"
				)
					break;
				if (!body.writes[prior]!.includes(call.callee)) continue;
				// The captured callee survives argument evaluation; runtime still guards its identity.
				if (op.opcode === "LOAD_PROPERTY_STATIC") {
					if (named(op.stringIndex, "keys")) kind = "keys";
					else if (named(op.stringIndex, "values")) kind = "values";
					else if (named(op.stringIndex, "entries")) kind = "entries";
					else if (named(op.stringIndex, "getOwnPropertyNames")) kind = "names";
					else if (named(op.stringIndex, "getOwnPropertySymbols")) kind = "symbols";
					else if (named(op.stringIndex, "ownKeys")) kind = "own_keys";
				}
				break;
			}
		}
		if (kind !== undefined) candidates.push({ ip, result: call.dst, kind });
	}
	// Inlining moves enumeration sites into larger functions. Give repeated
	// allocations first claim on the bounded lifetime analysis and plan budgets.
	if (candidates.length > maximumPlans) {
		const loops = bytecodeLoopInstructions(fn);
		candidates.sort((left, right) => loops[right.ip]! - loops[left.ip]!);
	}
	const plans: Array<NativeObjectEnumerationSnapshotPlan> = [];
	const countsBeforeHandlers: Array<NativeObjectEnumerationSnapshotPlan> = [];
	for (const { ip, result, kind } of candidates.slice(0, maximumCandidates)) {
		if (plans.length === maximumPlans) break;
		const flow = nativeVirtualValueFlow(
			fn.instructions,
			ip,
			result,
			suspensions,
			body.handlerTargets,
			body,
		);
		const consumers = new Map<number, ReadonlyArray<number>>();
		const lengthIps: Array<number> = [],
			elementIps: Array<number> = [];
		let safe = true;
		let reachesExceptionBoundary = false;
		let hasOtherReads = false;
		for (const [consumerIp, aliases] of flow) {
			const atExceptionBoundary =
				aliases.may.size > 0 &&
				(body.handlerTargets[consumerIp] !== undefined ||
					body.handlerEntries.has(consumerIp));
			reachesExceptionBoundary ||= atExceptionBoundary;
			const op = fn.instructions[consumerIp]!;
			const reads = body.reads[consumerIp]!.filter((r) => aliases.may.has(r));
			if (reads.length === 0) continue;
			if (consumerIp === ip || op.opcode === "MOVE" || op.opcode === "THROW_IF_TDZ") {
				hasOtherReads = true;
				continue;
			}
			if (
				atExceptionBoundary ||
				reads.length !== 1 ||
				!aliases.must.has(reads[0]!) ||
				unavailable(consumerIp)
			) {
				safe = false;
				break;
			}
			if (
				op.opcode === "LOAD_PROPERTY_STATIC" &&
				op.object === reads[0] &&
				named(op.stringIndex, "length")
			)
				lengthIps.push(consumerIp);
			else if (op.opcode === "LOAD_PROPERTY" && op.object === reads[0])
				elementIps.push(consumerIp);
			else {
				safe = false;
				break;
			}
			consumers.set(consumerIp, reads);
		}
		if (!safe || !consumers.size || consumers.size > 16) continue;
		// The placeholder may remain in its register at a later handler. An immediate,
		// sole length read has consumed it before then, with no alias read on any edge.
		if (
			reachesExceptionBoundary &&
			(hasOtherReads || consumers.size !== 1 || lengthIps[0] !== ip + 1)
		)
			continue;
		try {
			validateNativeVirtualValue(
				fn.instructions,
				ip,
				result,
				consumers,
				() => {
					throw new RangeError("Observed enumeration array");
				},
				undefined,
				false,
				suspensions,
				body.handlerTargets,
				body,
			);
		} catch (error) {
			if (!(error instanceof RangeError)) throw error;
			continue;
		}
		lengthIps.sort((a, b) => a - b);
		elementIps.sort((a, b) => a - b);
		// A second indexed observation can materialize or mutate the same cached pair.
		const projection =
			kind === "entries" && elementIps.length === 1
				? entryProjection(
						native,
						body,
						ip,
						elementIps[0]!,
						strings,
						unavailable,
						suspensions,
					)
				: undefined;
		(reachesExceptionBoundary ? countsBeforeHandlers : plans).push({
			callIp: ip,
			kind,
			lengthIps,
			elementIps,
			entryProjections: projection === undefined ? [] : [projection],
			claimedIps: [
				ip,
				...consumers.keys(),
				...(projection?.fields.map((field) => field.ip) ?? []),
			].sort((a, b) => a - b),
			borrowedRegisters: [],
			fallback: "original-instructions",
		});
	}
	// Previously eligible regions retain first claim on the per-function budget.
	plans.push(...countsBeforeHandlers.slice(0, maximumPlans - plans.length));
	return plans.sort((left, right) => left.callIp - right.callIp);
}
