import { FamilyAnalysis } from "../analysis.ts";
import {
	graphDescriptorCall,
	isWideInitializerObject,
} from "../closed-commonjs-graph.ts";
import type { InitializerValue } from "../closed-commonjs-graph.ts";
import { dominates } from "../dominators.ts";
import { isConstant, Op } from "../ir.ts";
import type { FamilyIr } from "../ir.ts";
import { applyGuardedRegions } from "./partial-module.ts";
import { UNRESOLVED } from "./walk.ts";

/** A call on a literal's exact fields need not construct intermediate descriptors. */
export function prepareDescriptorCalls(
	ir: FamilyIr,
	symbol: string,
	closureSymbol: (closure: string) => string,
	bodies: ReadonlyArray<readonly [string, FamilyIr]>,
) {
	if (
		!ir.fixedBuiltins ||
		bodies.length === 0 ||
		!ir.op
			.subarray(0, ir.length)
			.some((op, index) => op === Op.Object && isWideInitializerObject(ir, index))
	)
		return undefined;
	const available = new Map(bodies);
	const analysis = FamilyAnalysis.begin(ir, "optimize");
	const regions: Array<{
		block: number;
		value: NonNullable<ReturnType<typeof graphDescriptorCall>>;
	}> = [];
	const owners = new Map<number, Array<number>>();
	const deferred = new Set<number>();
	const retained = new Set<number>();
	let offers = 12;
	for (let index = 0; index < ir.length && offers > 0; index++) {
		const op = ir.op[index];
		if (op === Op.Closure) {
			const vector = ir.b[index]!;
			const prior = owners.get(vector);
			if (prior === undefined) owners.set(vector, [index]);
			else if (analysis.blockOf[prior.at(-1)!] !== analysis.blockOf[index])
				prior.push(index);
			continue;
		}
		if (op !== Op.CallValue && op !== Op.GuardedCallValue && op !== Op.Call) continue;
		const guarded = op === Op.GuardedCallValue;
		const direct = op === Op.Call;
		if (ir.c[index] !== (guarded ? 3 : 2)) continue;
		const start = ir.b[index]!;
		const source = ir.operands[start + (guarded ? 2 : 1)]!;
		if (!isWideInitializerObject(ir, source)) continue;
		const loaded = guarded ? ir.operands[start]! : ir.a[index]!;
		const link = guarded || direct ? ir.callees[ir.a[index]!] : undefined;
		const code =
			link?.kind === "local" && direct
				? closureSymbol(link.family)
				: link?.kind === "symbol" &&
					  !link.constructs &&
					  ((direct && !link.environment) || (link.certain && link.environment))
					? link.symbol
					: !direct && ir.op[loaded] === Op.Closure
						? closureSymbol(ir.closures[ir.a[loaded]!]!)
						: undefined;
		const callee = code === undefined ? undefined : available.get(code);
		if (callee === undefined) continue;
		const uses = analysis.uses;
		if (
			uses.userStart[index] !== uses.userStart[index + 1] ||
			uses.userStart[source]! + 1 !== uses.userStart[source + 1]
		)
			continue;
		const block = analysis.blockOf[index]!;
		if (ir.op[ir.blockStart[block + 1]! - 1] === Op.Check) continue;
		const vector = direct ? -1 : ir.op[loaded] === Op.Captures ? loaded : ir.b[loaded]!;
		const ownerFor = (environment: number) =>
			owners
				.get(environment)
				?.find(
					(at) =>
						!deferred.has(at) &&
						dominates(analysis.dominators, analysis.blockOf[at]!, block),
				);
		const owner = !direct && ir.op[loaded] === Op.Closure ? loaded : ownerFor(vector);
		const captures = captureGuards(ir, callee, vector, owner);
		if (captures === false) continue;
		const target = ir.operands[start + Number(guarded)]!;
		if (target === source) continue;
		offers--;
		const connected = connectedDescriptorInputs(
			ir,
			analysis,
			source,
			index,
			ownerFor,
			retained,
			closureSymbol,
		);
		const graph =
			connected === undefined
				? undefined
				: graphDescriptorCall(
						ir,
						callee,
						target,
						source,
						closureSymbol,
						captures,
						connected.read,
					);
		const value =
			graph ?? graphDescriptorCall(ir, callee, target, source, closureSymbol, captures);
		if (value !== undefined) {
			for (const input of value.inputs) retained.add(input);
			const displaced = graph === undefined ? undefined : connected?.deferred;
			if (displaced !== undefined) for (const at of displaced) deferred.add(at);
			regions.push({
				block,
				value: {
					...value,
					from: index,
					end: index + 1,
					...(displaced === undefined ? {} : { deferred: displaced }),
				},
			});
		}
	}
	if (regions.length > 0) return applyGuardedRegions(ir, symbol, analysis, regions);
	analysis.handOver();
	return undefined;
}

/** Defers exclusive closure allocations when the helper owns their only publication. */
function connectedDescriptorInputs(
	ir: FamilyIr,
	analysis: FamilyAnalysis,
	source: number,
	call: number,
	ownerFor: (environment: number) => number | undefined,
	retained: ReadonlySet<number>,
	closureSymbol: (closure: string) => string,
) {
	const block = analysis.blockOf[call];
	if (analysis.blockOf[source] !== block) return undefined;
	const { users, userStart } = analysis.uses;
	const values = new Map<number, InitializerValue>();
	const environments = new Map<number, number | undefined>();
	const deferred = new Set<number>();
	for (const at of ir.operands.subarray(ir.b[source], ir.b[source]! + ir.c[source]!)) {
		if (values.has(at)) continue;
		const op = ir.op[at];
		if (op !== Op.Closure && op !== Op.FunctionValue) continue;
		const environment = ir.b[at]!;
		const empty =
			ir.op[environment] === Op.Captures && ir.vectors[ir.a[environment]!]!.length === 0;
		if (!empty && !environments.has(environment))
			environments.set(environment, ownerFor(environment));
		const owner = environments.get(environment);
		if (
			op === Op.Closure &&
			(empty || owner !== undefined) &&
			at !== owner &&
			analysis.blockOf[at] === block &&
			!retained.has(at) &&
			users.subarray(userStart[at], userStart[at + 1]).every((use) => use === source)
		) {
			deferred.add(at);
			values.set(at, {
				kind: "closure",
				symbol: closureSymbol(ir.closures[ir.a[at]!]!),
				captures:
					empty || owner === undefined
						? undefined
						: { kind: "borrowedCaptures", source: owner },
			});
		} else values.set(at, { kind: "input", source: at, callable: true });
	}
	if (deferred.size < 16) return undefined;
	const ordered = [...deferred].sort((a, b) => a - b);
	// The fallback rebuilds the temporary values at the call without crossing another effect.
	for (let at = ordered[0]!; at < call; at++) {
		const op = ir.op[at]!;
		if (
			isConstant(op) ||
			op === Op.String ||
			op === Op.Captures ||
			op === Op.CaptureStore ||
			op === Op.Closure ||
			op === Op.Object ||
			op === Op.Array ||
			op === Op.FunctionValue
		)
			continue;
		return undefined;
	}
	ordered.push(source);
	return { deferred: ordered, read: (at: number) => values.get(at) ?? UNRESOLVED };
}

function captureGuards(
	ir: FamilyIr,
	callee: FamilyIr,
	vector: number,
	owner: number | undefined,
) {
	const guards = new Set<number>();
	for (let index = 0; index < callee.length; index++)
		if (callee.op[index] === Op.CaptureRead) guards.add(callee.b[index]!);
	if (guards.size === 0) return undefined;
	if (owner === undefined || ir.op[vector] !== Op.Captures || guards.size > 16)
		return false;
	const names = ir.vectors[ir.a[vector]!]!;
	if ([...guards].some((slot) => slot >= names.length)) return false;
	// The runtime compares the live slots before decoding the result of the helper.
	return { owner, names, guards: [...guards] };
}
