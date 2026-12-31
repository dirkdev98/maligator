import { ORDINARY_SHAPED_FIELDS } from "./abi.ts";
import { FamilyAnalysis } from "./analysis.ts";
import { literalNames } from "./fields.ts";
import { COMMONJS_WRAPPER, MODULE_BODY } from "./graph.ts";
import { FamilyFlag, hasFamilyFlag, mayThrow, Op, toGraph } from "./ir.ts";
import type { FamilyIr } from "./ir.ts";
import { ModuleData, moduleDataKey, writeModuleConstant } from "./module-data.ts";
import { runtime } from "./runtime-operations.ts";

const TABLE_ELEMENT = runtime("tableElement");
/** Making an array of fewer elements costs less than the call that reads one from a table. */
const LEAST_ELEMENTS = 4;

/**
 * Reads what a literal of constants has under a key, such as `{ m: "month", d: "day" }[unit]`,
 * from one that the runtime keeps. No code but that of the reads has the literal, so nothing
 * can tell. The runtime makes a new one for a read whose getter sees it. That can keep or change
 * the literal, so where a program can give a prototype a getter, one read has to be all it gets.
 */
export function readConstantTables(ir: FamilyIr): FamilyIr {
	if (
		// These run once, and the literal of a loop in them hardly matters.
		ir.name === MODULE_BODY ||
		ir.name === COMMONJS_WRAPPER ||
		!(hasFamilyFlag(ir, FamilyFlag.objects) || hasFamilyFlag(ir, FamilyFlag.arrays))
	)
		return ir;
	const { op, a, b } = ir;
	const literals = new Set<number>();
	for (
		let at = op.indexOf(Op.GetElement);
		at >= 0;
		at = op.indexOf(Op.GetElement, at + 1)
	)
		if (op[a[at]!] === Op.Object || op[a[at]!] === Op.Array) literals.add(a[at]!);
	if (literals.size === 0) return ir;

	const analysis = FamilyAnalysis.begin(ir, "optimize");
	const { uses, blockOf, repeats } = analysis;
	const usersOf = (value: number) =>
		uses.users.subarray(uses.userStart[value], uses.userStart[value + 1]);
	const tables = new Map<number, string>();
	for (const literal of literals) {
		const isRepeated = repeats[blockOf[literal]!] !== 0;
		const users = usersOf(literal);
		const isReadOnce = () =>
			users.length === 1 && !comesBack(analysis, blockOf[users[0]!]!, blockOf[literal]!);
		const isTable =
			(ir.fixedBuiltins === true || isReadOnce()) &&
			users.every(
				(use) =>
					op[use] === Op.GetElement &&
					a[use] === literal &&
					b[use] !== literal &&
					// One that a loop reads many times is worth making.
					(isRepeated || repeats[blockOf[use]!] === 0),
			);
		const text = isTable && tableOf(ir, literal);
		if (text) tables.set(literal, text);
	}
	if (tables.size === 0) {
		analysis.handOver();
		return ir;
	}

	const graph = toGraph(ir);
	const changed: Array<number> = [];
	/** The constants that only the literals had a use for. */
	const unread = new Set<number>();
	for (const [literal, text] of tables) {
		for (const value of ir.operands.subarray(b[literal], b[literal]! + ir.c[literal]!))
			if (usersOf(value).every((user) => tables.has(user))) unread.add(value);
		graph.op[literal] = Op.String;
		graph.a[literal] = graph.names.push(text) - 1;
		graph.b[literal] = graph.c[literal] = 0;
		changed.push(literal);
		// Making the literal could throw, which a handler may have been there for.
		const block = graph.blocks[blockOf[literal]!]!;
		const last = block.at(-1)!;
		if (graph.op[last] === Op.Check && !block.some((at) => mayThrow(graph.op[at]!))) {
			graph.op[last] = Op.Jump;
			graph.a[last] = graph.b[last]!;
			graph.b[last] = graph.operands.length;
			graph.c[last] = 0;
			changed.push(last);
		}
		for (const use of usersOf(literal)) {
			const key = b[use]!;
			graph.op[use] = Op.Runtime;
			graph.a[use] = TABLE_ELEMENT;
			graph.b[use] = graph.operands.push(literal, key) - 2;
			graph.c[use] = 2;
			changed.push(use);
		}
	}
	graph.blocks.forEach((block, at) => {
		graph.blocks[at] = block.filter((index) => !unread.has(index));
	});
	const result = analysis.layOut(graph, undefined, changed);
	analysis.replace(result).handOver();
	return result;
}

/** Whether a loop can run `block` again without `maker`, which every way to `block` leads through. */
function comesBack(
	{ predecessors: { predecessorStart, predecessors } }: FamilyAnalysis,
	block: number,
	maker: number,
): boolean {
	const met = new Set([block]);
	for (const at of met)
		for (let edge = predecessorStart[at]!; edge < predecessorStart[at + 1]!; edge++) {
			const from = predecessors[edge]!;
			if (from === maker) continue;
			if (from === block) return true;
			met.add(from);
		}
	return false;
}

/** What the runtime makes a literal from, if that is only constants under different names. */
function tableOf(ir: FamilyIr, literal: number): string | undefined {
	const count = ir.c[literal]!;
	const start = ir.b[literal]!;
	const data = new ModuleData();
	const value = (at: number) => writeModuleConstant(data, ir, ir.operands[start + at]!);
	if (ir.op[literal] === Op.Array) {
		if (count < LEAST_ELEMENTS) return undefined;
		data.array(count);
		for (let at = 0; at < count; at++) if (!value(at)) return undefined;
	} else {
		const names = literalNames(ir, literal);
		if (
			names === undefined ||
			count === 0 ||
			count > ORDINARY_SHAPED_FIELDS ||
			new Set(names).size !== count ||
			!names.every(moduleDataKey) ||
			!data.object(names, value)
		)
			return undefined;
	}
	return data.finish(Infinity);
}
