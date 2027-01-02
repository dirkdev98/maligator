import { FamilyAnalysis } from "./analysis.ts";
import { builtinIndex } from "./builtins.ts";
import { GraphWriter } from "./graph-writer.ts";
import { FamilyFlag, lacksFamilyFlag, Op, toGraph } from "./ir.ts";
import type { FamilyIr } from "./ir.ts";
import { runtime } from "./runtime-operations.ts";

const GET_ITERATOR = runtime("getIterator");
const ENTRIES_ITERATOR = runtime("entriesIterator");
const ITERATOR_STEP = runtime("iteratorStep");
const ITERATED_CALL = runtime("iteratedCall");
const FOR_IN_KEYS = runtime("forInKeys");
const HAS_PROPERTY = runtime("hasProperty");
const HAS_OWN_PROPERTY = builtinIndex("Object.prototype.hasOwnProperty");
const ENUMERATED_TEST = runtime("enumeratedTest");
const ENUMERATED_WRITE = runtime("enumeratedWrite");
export const ENUMERATED_READ = runtime("enumeratedRead");

/** The candidate collection may come from an overridden method. Its positions are hints. */
function collection(ir: FamilyIr, value: number): "keys" | "entries" | undefined {
	const { a, b, c, names, op, operands } = ir;
	if (op[value] === Op.Runtime && a[value] === ITERATED_CALL) return "keys";
	if (op[value] !== Op.CallMethod || c[value] !== 2) return undefined;
	const member = a[value]!;
	const receiver = operands[b[value]!]!;
	if (op[member] !== Op.GetNamed || a[member] !== receiver || op[receiver] !== Op.Global)
		return undefined;
	const name = names[b[member]!];
	const owner = names[a[receiver]!];
	if (owner === "Object" && (name === "keys" || name === "entries")) return name;
	if (owner === "Reflect" && name === "ownKeys") return "keys";
	return undefined;
}

/** The ordinal used to get a name, including the first element of an entries pair. */
function directlyEnumerated(ir: FamilyIr, key: number): number | undefined {
	const { a, b, constants, op } = ir;
	if (op[key] !== Op.GetElement) return undefined;
	const base = a[key]!;
	if (collection(ir, base) === "keys") return b[key]!;
	if (
		op[key] === Op.GetElement &&
		op[b[key]!] === Op.Number &&
		constants[a[b[key]!]!] === 0 &&
		(op[base] === Op.GetElement || op[base] === Op.PresentElement) &&
		collection(ir, a[base]!) === "entries"
	)
		return b[base]!;
	return undefined;
}

/** The ordinal of a name read from the compiler's internal for-in snapshot. */
function forInOrdinal(ir: FamilyIr, key: number): number | undefined {
	const { a, b, op } = ir;
	if (op[key] === Op.PropertyKey) key = b[key]!;
	if (op[key] !== Op.GetElement) return undefined;
	const snapshot = a[key]!;
	return op[snapshot] === Op.Runtime && a[snapshot] === FOR_IN_KEYS ? b[key] : undefined;
}

/** An ordinary enumeration iterator already holds an index into its private snapshot. */
function enumerationCursor(ir: FamilyIr, key: number): number | undefined {
	const { a, b, constants, op, operands } = ir;
	const isEntryKey =
		op[key] === Op.GetElement &&
		op[b[key]!] === Op.Number &&
		constants[a[b[key]!]!] === 0;
	const step = isEntryKey ? a[key]! : key;
	if (op[step] !== Op.Runtime || a[step] !== ITERATOR_STEP) return undefined;
	const record = operands[b[step]!]!;
	if (op[record] !== Op.Runtime) return undefined;
	if (isEntryKey && a[record] === ENTRIES_ITERATOR) return record;
	if (a[record] !== GET_ITERATOR) return undefined;
	const kind = collection(ir, operands[b[record]!]!);
	return kind === (isEntryKey ? "entries" : "keys") ? record : undefined;
}

/** Pairs the name with an ordinal after body placement, so copied parameters are ordinary SSA uses. */
export function keepEnumerationPositions(ir: FamilyIr, fromForIn = false): FamilyIr {
	if (lacksFamilyFlag(ir, FamilyFlag.elementReads)) return ir;
	const { a, b, c, op, names, operands } = ir;
	if (fromForIn) {
		if (lacksFamilyFlag(ir, FamilyFlag.runtime) || !a.includes(FOR_IN_KEYS)) return ir;
	} else if (
		!names.includes("keys") &&
		!names.includes("entries") &&
		!names.includes("ownKeys") &&
		(lacksFamilyFlag(ir, FamilyFlag.runtime) ||
			(!a.includes(ITERATED_CALL) && !a.includes(ENTRIES_ITERATOR)))
	)
		return ir;
	let analysis: FamilyAnalysis | undefined;
	const analyze = () => (analysis ??= FamilyAnalysis.begin(ir, "optimize"));
	let writer: GraphWriter | undefined;
	const edit = () => (writer ??= new GraphWriter(toGraph(ir)));
	const changed: Array<number> = [];
	const positions = new Map<number, number | undefined>();
	const positionOf = (key: number, remaining: number): number | undefined => {
		const direct = directlyEnumerated(ir, key);
		if (direct !== undefined) return direct;
		if (remaining === 0) return undefined;
		if (op[key] === Op.PropertyKey) return positionOf(b[key]!, remaining - 1);
		if (op[key] !== Op.Phi) return undefined;
		if (positions.has(key)) return positions.get(key);
		positions.set(key, undefined);
		const { phiStart, phiValues, phiJumps } = analyze().phis;
		const first = phiStart[key]!;
		const end = phiStart[key + 1]!;
		const found: Array<number> = [];
		for (let input = first; input < end; input++) {
			const position = positionOf(phiValues[input]!, remaining - 1);
			if (position === undefined) return undefined;
			found.push(position);
		}
		if (found.length === 0) return undefined;
		const { blockOf } = analyze();
		const block = blockOf[key]!;
		const graph = edit().graph;
		const phi = writer!.operation(Op.Phi, ir.position[key]!);
		const body = graph.blocks[block]!;
		const afterPhis = body.findIndex((value) => graph.op[value] !== Op.Phi);
		body.splice(afterPhis, 0, phi);
		if (graph.edges[block]!.length === 0)
			for (const jump of phiJumps.subarray(first, end))
				graph.edges[block]!.push({ from: blockOf[jump]!, slot: 0 });
		graph.phiInputs.set(phi, found);
		positions.set(key, phi);
		return phi;
	};

	for (let index = 0; index < ir.length; index++) {
		const code = op[index]!;
		const own =
			code === Op.BuiltinCall && a[index] === HAS_OWN_PROPERTY && c[index]! >= 2;
		const inherited = code === Op.Runtime && a[index] === HAS_PROPERTY;
		const store = code === Op.SetElement || code === Op.SetElementSloppy;
		if (code !== Op.GetElement && !store && !own && !inherited) continue;
		const start = b[index]!;
		const receiver = own
			? operands[start]!
			: inherited
				? operands[start + 1]!
				: a[index]!;
		const key = own ? operands[start + 1]! : inherited ? operands[start]! : b[index]!;
		let forIn =
			fromForIn && (code === Op.GetElement || inherited)
				? forInOrdinal(ir, key)
				: undefined;
		if (forIn !== undefined && inherited) {
			// A separate lookup table used only for membership has its own key order.
			const { userStart, users } = analyze().uses;
			const reads = users.subarray(userStart[key], userStart[key + 1]);
			if (
				!reads.some(
					(read) => op[read] === Op.GetElement && a[read] === receiver && b[read] === key,
				)
			)
				forIn = undefined;
		}
		const position = fromForIn ? forIn : positionOf(key, 8);
		const cursor =
			!fromForIn && position === undefined && code === Op.GetElement
				? enumerationCursor(ir, key)
				: undefined;
		if (position === undefined && cursor === undefined) continue;
		const { graph } = edit();
		const passed = [receiver, key, position ?? cursor!];
		let operation = ENUMERATED_READ;
		if (store || own || inherited) {
			const flag = writer!.operation(
				Op.Boolean,
				ir.position[index]!,
				Number(store ? code === Op.SetElement : own),
			);
			const body = graph.blocks[analyze().blockOf[index]!]!;
			body.splice(body.indexOf(index), 0, flag);
			if (store) passed.push(c[index]!);
			passed.push(flag);
			operation = store ? ENUMERATED_WRITE : ENUMERATED_TEST;
		} else if (cursor !== undefined || forIn !== undefined) {
			const cursorMode = writer!.operation(
				Op.Boolean,
				ir.position[index]!,
				Number(cursor !== undefined),
			);
			const body = graph.blocks[analyze().blockOf[index]!]!;
			body.splice(body.indexOf(index), 0, cursorMode);
			passed.push(cursorMode);
		}
		graph.op[index] = Op.Runtime;
		graph.a[index] = operation;
		graph.b[index] = graph.operands.length;
		graph.c[index] = passed.length;
		graph.operands.push(...passed);
		changed.push(index);
	}
	if (changed.length === 0) {
		analysis?.handOver();
		return ir;
	}
	const editAnalysis = analyze();
	const result = editAnalysis.replace(
		editAnalysis.layOut(writer!.graph, undefined, changed),
	);
	result.handOver();
	return result.ir;
}
