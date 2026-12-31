import {
	BUILTINS,
	builtinHasReceiver,
	builtinIdentity,
	FORWARD_APPLY,
	FORWARD_CALL,
	forwardsBuiltin,
	REFLECT_APPLY,
} from "./builtins.ts";
import type { CallSites } from "./calls.ts";
import type { Growth } from "./code-size.ts";
import { GraphWriter } from "./graph-writer.ts";
import {
	compact,
	FamilyFlag,
	familyIr,
	Forwarding,
	lacksFamilyFlag,
	Op,
	recounted,
	toGraph,
} from "./ir.ts";
import type { FamilyIr } from "./ir.ts";
import { runtime } from "./runtime-operations.ts";
import { checksSolved, Kind, Made, Solved } from "./solver/answers.ts";
import type { SolvedInputs } from "./solver/answers.ts";

const ARGUMENTS_OBJECT = runtime("argumentsObject");
const APPLY_LIST = runtime("applyList");
const CALL_ITERABLE = runtime("callIterable");

function forwardedCall(ir: FamilyIr, at: number): number | undefined {
	const op = ir.op[at];
	const first = ir.b[at]!;
	const count = ir.c[at]!;
	const spread = op === Op.Runtime && ir.a[at] === CALL_ITERABLE && count > 4;
	if (op !== Op.CallMethod && !spread) return undefined;
	const callee = spread ? ir.operands[first]! : ir.a[at]!;
	if (ir.op[callee] !== Op.GetNamed) return undefined;
	const name = ir.names[ir.b[callee]!];
	if (name === "call") {
		if (spread) return FORWARD_CALL;
		const receiver = ir.operands[first + 1]!;
		// Keep the incoming vector path for methods such as slice.call(arguments).
		return count <= 3 &&
			count > 1 &&
			ir.op[receiver] === Op.Runtime &&
			ir.a[receiver] === ARGUMENTS_OBJECT
			? undefined
			: FORWARD_CALL;
	}
	if (name !== "apply" || spread) return undefined;
	const receiver = ir.operands[first]!;
	const reflect =
		ir.op[receiver] === Op.Global && ir.names[ir.a[receiver]!] === "Reflect";
	if (reflect) return count >= 4 ? REFLECT_APPLY : undefined;
	return FORWARD_APPLY;
}

/** Gives the forwarded invocation to the same analyses as other calls with a receiver. */
export function forwardCalls(ir: FamilyIr, growth: Growth): FamilyIr {
	if (
		(lacksFamilyFlag(ir, FamilyFlag.methodCalls) &&
			lacksFamilyFlag(ir, FamilyFlag.runtime)) ||
		(!ir.names.includes("call") && !ir.names.includes("apply"))
	)
		return ir;
	return rewrite(ir, (at) => forwardedCall(ir, at), growth)?.ir ?? ir;
}

/** Resolves candidate builtins at the indices described for the program and the solver. */
export function identifyBuiltinCalls(
	ir: FamilyIr,
	sites: CallSites,
	hints: ReadonlyArray<readonly [number, number, boolean]> | undefined,
	solved: SolvedInputs | undefined,
	symbol: string,
	growth: Growth,
	keepsRealmChecks: boolean,
):
	| { readonly body: FamilyIr; readonly sites: CallSites; readonly direct: boolean }
	| undefined {
	if (hints === undefined && solved === undefined) return undefined;
	const bySite = new Map<number, { builtin: number; guarded: boolean }>();
	for (const [request, builtin, guarded] of hints ?? [])
		for (const at of sites[request]!) bySite.set(at, { builtin, guarded });
	const answers = solved === undefined ? undefined : new Solved(solved, symbol);
	const guarded = new Map<number, number>();
	const direct = new Map<number, number>();
	const candidates = answers === undefined ? bySite.keys() : ir.op.keys();
	for (const at of candidates) {
		const op = ir.op[at];
		if (op !== Op.CallValue && op !== Op.CallMethod) continue;
		const targets = answers?.call(at).targets;
		const path = targets?.length === 1 ? targets[0] : undefined;
		const solvedBuiltin = path?.startsWith(Made.builtin)
			? builtinIdentity(path.slice(1))
			: undefined;
		const prediction = bySite.get(at);
		const index = solvedBuiltin ?? prediction?.builtin;
		if (index === undefined) continue;
		const method = op === Op.CallMethod;
		const count = ir.c[at]! - Number(method);
		if (index === REFLECT_APPLY) {
			if (count >= 3) guarded.set(at, index);
			continue;
		}
		const builtin = BUILTINS[index]!;
		if (count < builtin.arity) continue;
		// If lowering would only call a vector runtime wrapper, keep the installed
		// function's native register entry. A square has a Number kernel of its own.
		if ("called" in builtin && builtin.called) {
			const exponent = ir.operands[ir.b[at]! + Number(method) + 1]!;
			if (
				builtin.name !== "pow" ||
				ir.op[exponent] !== Op.Number ||
				ir.constants[ir.a[exponent]!] !== 2
			)
				continue;
		}
		const value = solvedBuiltin === undefined ? undefined : answers?.value(ir.a[at]!);
		const confirmed =
			value?.kinds === Kind.object &&
			value.objects?.length === 1 &&
			value.objects[0] === path;
		const exact =
			solvedBuiltin !== undefined
				? confirmed && !checksSolved()
				: prediction?.guarded === false;
		if (exact && !keepsRealmChecks && (method || !builtinHasReceiver(index)))
			direct.set(at, index);
		else guarded.set(at, index);
	}

	const body = direct.size === 0 ? ir : directCalls(ir, direct);
	const remaining =
		direct.size === 0
			? sites
			: sites.map((calls) => calls.filter((at) => !direct.has(at)));
	if (guarded.size === 0)
		return body === ir ? undefined : { body, sites: remaining, direct: true };
	const places = new Int32Array(ir.length);
	const rewritten = rewrite(body, (at) => guarded.get(at), growth, places);
	if (rewritten === undefined)
		return body === ir ? undefined : { body, sites: remaining, direct: true };
	return {
		body: rewritten.ir,
		direct: direct.size > 0,
		sites: remaining.map((calls) =>
			calls.map((at) => rewritten.fallbacks.get(at) ?? places[at]!),
		),
	};
}

function directCalls(ir: FamilyIr, direct: ReadonlyMap<number, number>): FamilyIr {
	const op = ir.op.slice();
	const a = ir.a.slice();
	const b = ir.b.slice();
	const c = ir.c.slice();
	for (const [at, builtin] of direct) {
		if (op[at] === Op.CallMethod && !builtinHasReceiver(builtin)) {
			b[at]!++;
			c[at]!--;
		}
		op[at] = Op.BuiltinCall;
		a[at] = builtin;
	}
	return familyIr(ir, { ...ir, op, a, b, c }, recounted(ir, op, a, direct.keys()));
}

function rewrite(
	ir: FamilyIr,
	identityAt: (at: number) => number | undefined,
	growth: Growth,
	places?: Int32Array,
): { ir: FamilyIr; fallbacks: ReadonlyMap<number, number> } | undefined {
	let writer: GraphWriter | undefined;
	let operations = growth.operations;
	let bytes = growth.bytes;
	const forward = new Forwarding();
	const ends = new Map<number, number>();
	const fallbacks = new Map<number, number>();
	const take = (at: number, protectedCall: boolean): number | undefined => {
		const identity = identityAt(at);
		if (identity === undefined) return undefined;
		const added = protectedCall ? 12 : 7;
		const code = protectedCall ? 248 : 176;
		if (operations < added || bytes < code) return undefined;
		operations -= added;
		bytes -= code;
		return identity;
	};
	for (let block = 0; block < ir.blocks; block++) {
		const start = ir.blockStart[block]!;
		const limit = ir.blockStart[block + 1]!;
		const protectedCall = ir.op[limit - 1] === Op.Check;
		let first = start;
		let identity: number | undefined;
		while (first < limit && (identity = take(first, protectedCall)) === undefined)
			first++;
		if (identity === undefined) continue;

		writer ??= new GraphWriter(toGraph(ir));
		const { blocks } = writer.graph;
		const source = blocks[block]!.splice(first - start);
		// Parameters stay in the entry block. Those of a constructor follow the initializers of
		// the fields, which can call.
		blocks[block]!.push(...source.filter((at) => ir.op[at] === Op.Param));
		const behind = source.slice(1).filter((at) => ir.op[at] !== Op.Param);
		const place = (at: number, home: number, builtin: number) =>
			placeCall(writer!, home, at, builtin, forward, fallbacks);
		if (protectedCall) {
			writer.placeProtected(
				block,
				first,
				behind,
				() => blocks[place(first, block, identity)]!,
			);
			continue;
		}
		let last = place(first, block, identity);
		for (const at of behind) {
			const next = take(at, false);
			if (next === undefined) blocks[last]!.push(at);
			else last = place(at, last, next);
		}
		ends.set(block, last);
	}
	if (writer === undefined) return undefined;
	for (const incoming of writer.graph.edges)
		for (const [at, { from, slot }] of incoming.entries()) {
			const end = ends.get(from);
			if (end !== undefined) incoming[at] = { from: end, slot };
		}
	const mapped =
		places === undefined ? undefined : new Int32Array(writer.graph.op.length);
	const result = compact(writer.graph, forward.find, mapped);
	if (mapped !== undefined) {
		places!.set(mapped.subarray(0, ir.length));
		for (const [from, to] of fallbacks) fallbacks.set(from, mapped[to]!);
	}
	return { ir: result, fallbacks };
}

function placeCall(
	writer: GraphWriter,
	block: number,
	call: number,
	identity: number,
	forward: Forwarding,
	fallbacks: Map<number, number>,
): number {
	const { a, b, c, op, blocks, operands, position } = writer.graph;
	const where = position[call]!;
	const start = b[call]!;
	const count = c[call]!;
	const spread = op[call] === Op.Runtime;
	const callee = spread ? operands[start]! : a[call]!;
	const method = op[call] === Op.CallMethod;
	const forwards = forwardsBuiltin(identity);
	const reflected = identity === REFLECT_APPLY;
	const target = forwards
		? operands[start + Number(spread || (reflected && method))]!
		: callee;
	const hit = writer.newBlock();
	const miss = writer.newBlock();
	const next = writer.newBlock();
	// The method read and all argument evaluations have already run. A miss calls the value
	// that the original read supplied, even if an argument has since changed the property.
	const matches = writer.operation(Op.IsBuiltin, where, identity, callee, target);
	blocks[block]!.push(matches, writer.operation(Op.Branch, where, matches, hit, miss));
	const first = start + Number(method);
	const passed = count - Number(method);
	const needsReceiver = forwards || builtinHasReceiver(identity);
	let args = needsReceiver && method && !forwards ? start : first;
	let size = needsReceiver && method && !forwards ? count : passed;
	let appliedOp: number = forwards ? Op.CallMethod : Op.BuiltinCall;
	let appliedTarget = forwards ? target : identity;
	const missingReceiver = () => {
		const absent = writer.operation(Op.Undefined, where);
		blocks[hit]!.push(absent);
		return absent;
	};
	if (spread) {
		args = operands.length;
		operands.push(
			target,
			operands[start + 4]!,
			operands[start + 2]!,
			operands[start + 3]!,
			...operands.slice(start + 5, start + count),
		);
		size = count - 1;
		appliedOp = Op.Runtime;
		appliedTarget = CALL_ITERABLE;
	} else if (identity === FORWARD_APPLY || reflected) {
		const receiverAt = first + Number(reflected);
		const receiver =
			receiverAt < start + count ? operands[receiverAt]! : missingReceiver();
		const list = receiverAt + 1 < start + count ? operands[receiverAt + 1]! : -1;
		args = operands.length;
		if (list === call - 1 && op[list] === Op.Array) {
			// A just-created array has each element as an own data property.
			operands.push(receiver, ...operands.slice(b[list], b[list]! + c[list]!));
		} else if (
			list < 0 ||
			(!reflected && (op[list] === Op.Null || op[list] === Op.Undefined))
		) {
			operands.push(receiver);
		} else {
			operands.push(target, receiver, list, callee);
			appliedOp = Op.Runtime;
			appliedTarget = APPLY_LIST;
		}
		size = operands.length - args;
	} else if (needsReceiver && (forwards ? passed === 0 : !method)) {
		args = operands.length;
		operands.push(missingReceiver(), ...operands.slice(first, first + passed));
		size = passed + 1;
	}
	const applied = writer.operation(appliedOp, where, appliedTarget, args, size);
	blocks[hit]!.push(applied, writer.jump(next, where, [applied]));
	const fallback = writer.operation(op[call]!, where, a[call], start, count);
	blocks[miss]!.push(fallback, writer.jump(next, where, [fallback]));
	fallbacks.set(call, fallback);
	const result = writer.operation(Op.Phi, where);
	blocks[next]!.push(result);
	forward.set(call, result);
	return next;
}
