import { GeneratorSpread } from "./abi.ts";
import { FamilyAnalysis } from "./analysis.ts";
import type { CallSites } from "./calls.ts";
import type { FamilyInputs } from "./facts.ts";
import {
	calledSignature,
	FamilyFlag,
	hasFamilyFlag,
	isConstant,
	isGuardedCall,
	Op,
	toGraph,
} from "./ir.ts";
import type { FamilyIr } from "./ir.ts";
import { runtime } from "./runtime-operations.ts";
import { Solved } from "./solver/answers.ts";

const DELEGATE_START = runtime("delegateStart");
const DELEGATE_CALL = runtime("delegateCall");
const ARRAY_FROM = runtime("arrayFrom");
const ARRAY_SPREAD = runtime("arraySpread");
const CALL_ITERABLE = runtime("callIterable");
const CONSTRUCT_ITERABLE = runtime("constructIterable");
const SUPER_ITERABLE = runtime("superConstructIterable");
const SPREAD_GENERATOR_CALL = runtime("spreadGeneratorCall");
const GET_ITERATOR = runtime("getIterator");
const ITERATOR_STEP = runtime("iteratorStep");
const ITERATOR_GENERATOR_CALL = runtime("iteratorGeneratorCall");
const ITERATOR_USES = new Set([
	ITERATOR_STEP,
	runtime("iteratorSkip"),
	runtime("iteratorRest"),
	runtime("iteratorClose"),
	runtime("iteratorCloseQuietly"),
]);

const DESTRUCTURE_GENERATOR_CALL = runtime("destructureGeneratorCall");
const ARRAY_FROM_GENERATOR_CALL = runtime("arrayFromGeneratorCall");

function callsArrayFrom(ir: FamilyIr, index: number): boolean {
	if (ir.op[index] !== Op.CallMethod || ir.c[index] !== 2) return false;
	const read = ir.a[index]!;
	const receiver = ir.operands[ir.b[index]!]!;
	return (
		ir.op[read] === Op.GetNamed &&
		ir.a[read] === receiver &&
		ir.names[ir.b[read]!] === "from" &&
		ir.op[receiver] === Op.Global &&
		ir.names[ir.a[receiver]!] === "Array"
	);
}

function directlyStepped(
	ir: FamilyIr,
	analysis: FamilyAnalysis,
	acquire: number,
): boolean {
	if (hasFamilyFlag(ir, FamilyFlag.await)) return false;
	const uses = analysis.uses;
	for (let at = uses.userStart[acquire]!; at < uses.userStart[acquire + 1]!; at++) {
		const use = uses.users[at]!;
		if (ir.op[use] !== Op.Runtime || !ITERATOR_USES.has(ir.a[use]!)) return false;
	}
	const block = analysis.blockOf[acquire]!;
	let cursor = acquire + 1;
	let end = ir.blockStart[block + 1]!;
	while (cursor < end && isConstant(ir.op[cursor]!)) cursor++;
	if (cursor === end - 1 && (ir.op[cursor] === Op.Jump || ir.op[cursor] === Op.Check)) {
		const header = ir.op[cursor] === Op.Jump ? ir.a[cursor]! : ir.b[cursor]!;
		cursor = ir.blockStart[header]!;
		end = ir.blockStart[header + 1]!;
		while (cursor < end && (ir.op[cursor] === Op.Phi || isConstant(ir.op[cursor]!)))
			cursor++;
	}
	const acquisitionExit = ir.blockStart[block + 1]! - 1;
	const handler = (end: number) => (ir.op[end] === Op.Check ? ir.c[end] : undefined);
	return (
		cursor < end &&
		ir.op[cursor] === Op.Runtime &&
		ir.a[cursor] === ITERATOR_STEP &&
		ir.operands[ir.b[cursor]!] === acquire &&
		ir.position[cursor] === ir.position[acquire] &&
		handler(acquisitionExit) === handler(end - 1)
	);
}

function generatorAdmission(
	body: FamilyIr,
	sites: CallSites,
	inputs: FamilyInputs,
	symbol: string,
) {
	const possible = new Set<number>();
	const ordinary = new Set<number>();
	const bySymbol = new Map<string, boolean>();
	for (const { request, targets, guarded, certain } of inputs.targets ?? []) {
		for (const target of targets)
			bySymbol.set(target.symbol, target.syncGenerator === true);
		const generator = targets.some((target) => target.syncGenerator);
		if (generator || !guarded || certain) {
			const positions = generator ? possible : ordinary;
			for (const at of sites[request]!) positions.add(body.position[at]!);
		}
	}
	if (inputs.solved !== undefined) {
		for (const [at, { targets }] of new Solved(inputs.solved, symbol).callAnswers()) {
			if (
				targets?.every(
					(target) => target.startsWith("#") || bySymbol.get(target) === false,
				)
			)
				ordinary.add(body.position[at]!);
			else if (targets?.some((target) => bySymbol.get(target) === true))
				possible.add(body.position[at]!);
		}
	}
	return (position: number, speculate: boolean) =>
		!ordinary.has(position) && (possible.has(position) || speculate);
}

/** Call and open the iterator together when acquisition is the first and only use. */
export function prepareGeneratorConsumers(
	ir: FamilyIr,
	body: FamilyIr,
	sites: CallSites,
	inputs: FamilyInputs,
	symbol: string,
): FamilyIr {
	const syncDelegation = ir.generator === true && !ir.async;
	if (
		!syncDelegation &&
		inputs.solved === undefined &&
		!inputs.targets?.some(({ targets }) => targets.some((target) => target.syncGenerator))
	)
		return ir;
	if (
		!hasFamilyFlag(ir, FamilyFlag.calls) &&
		!hasFamilyFlag(ir, FamilyFlag.valueCalls) &&
		!hasFamilyFlag(ir, FamilyFlag.methodCalls) &&
		!hasFamilyFlag(ir, FamilyFlag.guards)
	)
		return ir;
	let canStartGenerator: ReturnType<typeof generatorAdmission> | undefined;
	let analysis: FamilyAnalysis | undefined;
	let graph: ReturnType<typeof toGraph> | undefined;
	for (let acquire = 0; acquire < ir.length; acquire++) {
		const destructuring = ir.op[acquire] === Op.Destructure && ir.c[acquire]! > 0;
		const arrayFrom = callsArrayFrom(ir, acquire);
		if (!destructuring && !arrayFrom && ir.op[acquire] !== Op.Runtime) continue;
		const which = ir.a[acquire]!;
		const spread =
			destructuring || arrayFrom
				? undefined
				: which === ARRAY_FROM
					? GeneratorSpread.array
					: which === ARRAY_SPREAD
						? GeneratorSpread.append
						: which === CALL_ITERABLE
							? GeneratorSpread.call
							: which === CONSTRUCT_ITERABLE
								? GeneratorSpread.construct
								: which === SUPER_ITERABLE
									? GeneratorSpread.derived
									: undefined;
		const iterated = !destructuring && !arrayFrom && which === GET_ITERATOR;
		if (
			!destructuring &&
			!arrayFrom &&
			spread === undefined &&
			!iterated &&
			which !== DELEGATE_START
		)
			continue;
		const iterable =
			which === ARRAY_SPREAD || arrayFrom
				? 1
				: spread === GeneratorSpread.call || spread === GeneratorSpread.derived
					? 3
					: spread === GeneratorSpread.construct
						? 2
						: 0;
		const call = destructuring ? ir.a[acquire]! : ir.operands[ir.b[acquire]! + iterable]!;
		const called = ir.op[call]!;
		if (graph !== undefined && graph.op[call] !== called) continue;
		const guarded = isGuardedCall(called);
		const method = called === Op.CallMethod || called === Op.GuardedCallMethod;
		const exact = called === Op.Call && calledSignature(ir, call) === undefined;
		if (!exact && !guarded && !method && called !== Op.CallValue) continue;
		const delegates = !destructuring && !arrayFrom && which === DELEGATE_START;
		// With no evidence about a callback passed as a parameter, keep its normal dispatch.
		const speculate =
			delegates &&
			syncDelegation &&
			!exact &&
			(called !== Op.CallValue || ir.op[ir.a[call]!] !== Op.Param);
		canStartGenerator ??= generatorAdmission(body, sites, inputs, symbol);
		if (!canStartGenerator(ir.position[call]!, speculate)) continue;
		analysis ??= FamilyAnalysis.begin(ir, "suspend");
		if (iterated && !directlyStepped(ir, analysis, acquire)) continue;
		if (analysis.uses.userStart[call + 1]! - analysis.uses.userStart[call]! !== 1)
			continue;
		const block = analysis.blockOf[acquire]!;
		const producer = analysis.blockOf[call]!;
		const across = block === producer ? -1 : ir.blockStart[producer + 1]! - 1;
		let next = call + 1;
		if (across >= 0) {
			const consumerExit = ir.blockStart[block + 1]! - 1;
			if (
				across !== next ||
				ir.op[across] !== Op.Check ||
				ir.b[across] !== block ||
				ir.op[consumerExit] !== Op.Check ||
				ir.c[consumerExit] !== ir.c[across] ||
				analysis.predecessors.predecessorStart[block + 1]! -
					analysis.predecessors.predecessorStart[block]! !==
					1
			)
				continue;
			next = ir.blockStart[block]!;
		}
		const spelling =
			spread === undefined || spread === GeneratorSpread.derived
				? -1
				: ir.operands[
						ir.b[acquire]! +
							(which === ARRAY_FROM || which === CONSTRUCT_ITERABLE ? 1 : 2)
					];
		while (
			next < acquire &&
			(isConstant(ir.op[next]!) || (next === spelling && ir.op[next] === Op.String))
		)
			next++;
		if (next !== acquire) continue;
		graph ??= toGraph(ir);
		if (across >= 0) {
			// Both operations reach the same handler with the same live state.
			graph.op[across] = Op.Jump;
			graph.a[across] = block;
			graph.b[across] = 0;
			graph.c[across] = 0;
		}
		const producerBlock = graph.blocks[producer]!;
		const at = producerBlock.indexOf(call);
		let start = ir.b[call]!;
		let count = ir.c[call]!;
		graph.op[acquire] = Op.Runtime;
		graph.a[acquire] = destructuring
			? DESTRUCTURE_GENERATOR_CALL
			: arrayFrom
				? ARRAY_FROM_GENERATOR_CALL
				: spread !== undefined
					? SPREAD_GENERATOR_CALL
					: iterated
						? ITERATOR_GENERATOR_CALL
						: DELEGATE_CALL;
		graph.b[acquire] = graph.operands.length;
		let callee = guarded ? ir.operands[start++]! : ir.a[call]!;
		if (exact) {
			const read = graph.op.push(Op.FunctionValue) - 1;
			graph.a.push(callee);
			graph.b.push(0);
			graph.c.push(0);
			graph.position.push(ir.position[call]!);
			producerBlock.splice(at, 0, read);
			callee = read;
		}
		graph.operands.push(callee);
		if (guarded) count--;
		if (!method) {
			const receiver = graph.op.push(Op.Undefined) - 1;
			graph.a.push(0);
			graph.b.push(0);
			graph.c.push(0);
			graph.position.push(ir.position[call]!);
			producerBlock.splice(at + Number(exact), 1, receiver);
			graph.operands.push(receiver);
		} else {
			graph.operands.push(ir.operands[start++]!);
			count--;
			producerBlock.splice(at, 1);
		}
		// The native caller keeps the operand call's position during parameter
		// initialization and the consumer's position during the first step.
		const consumer = graph.blocks[block]!;
		const prepared = graph;
		const immediate = (value: number, position: number) => {
			const operand = prepared.op.push(Op.Number) - 1;
			prepared.a.push(prepared.constants.push(value) - 1);
			prepared.b.push(0);
			prepared.c.push(0);
			prepared.position.push(position);
			consumer.splice(consumer.indexOf(acquire), 0, operand);
			prepared.operands.push(operand);
		};
		immediate(ir.position[call]!, ir.position[call]!);
		if (destructuring) {
			immediate(ir.c[acquire]!, ir.position[acquire]!);
			immediate(ir.b[acquire]!, ir.position[acquire]!);
		}
		if (arrayFrom) graph.operands.push(ir.a[acquire]!, ir.operands[ir.b[acquire]!]!);
		if (spread !== undefined)
			immediate(count * 2 ** GeneratorSpread.bits + spread, ir.position[acquire]!);
		for (let index = 0; index < count; index++)
			graph.operands.push(ir.operands[start + index]!);
		if (spread !== undefined)
			for (let index = 0; index < ir.c[acquire]!; index++)
				if (index !== iterable) graph.operands.push(ir.operands[ir.b[acquire]! + index]!);
				else if (spread >= GeneratorSpread.call) {
					const slot = graph.op.push(Op.Undefined) - 1;
					graph.a.push(0);
					graph.b.push(0);
					graph.c.push(0);
					graph.position.push(ir.position[acquire]!);
					consumer.splice(consumer.indexOf(acquire), 0, slot);
					graph.operands.push(slot);
				}
		graph.c[acquire] = graph.operands.length - graph.b[acquire]!;
	}
	return graph === undefined ? ir : analysis!.layOut(graph);
}
