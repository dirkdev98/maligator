import { BUILTIN_RESULT_WORDS } from "./abi.ts";
import type { FamilyAnalysis, OptionalRevisits } from "./analysis.ts";
import { Demands } from "./demand.ts";
import { accessedField, isIndex } from "./fields.ts";
import { makeConstant } from "./folding.ts";
import { FamilyFlag, hasFamilyFlag, Op, toGraph } from "./ir.ts";
import type { FamilyIr, Graph } from "./ir.ts";
import { runtime } from "./runtime-operations.ts";
import { suspensionBetween } from "./suspend.ts";
import { Type } from "./value-types.ts";

const PROJECT = runtime("builtinResultCall");
const DISCARD = runtime("builtinResultDiscard");
const READ = runtime("builtinResultRead");
const WHOLE = runtime("builtinResultWhole");
const REGEXP_LITERAL = runtime("regexpLiteral");
const REGEXP_SHARED = runtime("regexpShared");

const projections = [
	{ owner: "JSON", member: "parse", recipe: "j", arity: 1 },
	{ owner: undefined, member: "match", recipe: "m", arity: 1 },
	{ owner: undefined, member: "splice", recipe: "s", arity: 2 },
] as const;

interface Field {
	readonly mode: "n" | "l";
	/** Every read only asks for the number, which a captured text needs no string for. */
	numeric: boolean;
	readonly reads: Map<number, boolean>;
}

/** Shares the existing result demand and leaves every observable property access on the miss path. */
export function projectBuiltinResults(
	analysis: FamilyAnalysis,
	revisits: OptionalRevisits,
): FamilyAnalysis {
	const { ir } = analysis;
	if (!hasFamilyFlag(ir, FamilyFlag.methodCalls)) return analysis;
	if (
		!projections.some(
			({ owner, member }) =>
				(owner === undefined || ir.names.includes(owner)) && ir.names.includes(member),
		)
	)
		return analysis;
	const suspended = hasFamilyFlag(ir, FamilyFlag.await);
	let crosses: ((value: number, user: number) => boolean) | undefined;
	let demands: Demands | undefined;
	let graph: Graph | undefined;
	const changed: Array<number> = [];
	const uses = (value: number) => {
		const { userStart, users } = analysis.uses;
		return users.subarray(userStart[value], userStart[value + 1]);
	};

	for (let call = 0; call < ir.length; call++) {
		if (ir.op[call] !== Op.CallMethod) continue;
		const member = ir.a[call]!;
		const start = ir.b[call]!;
		const receiver = ir.operands[start]!;
		if (ir.op[member] !== Op.GetNamed || ir.a[member] !== receiver) continue;
		const owner = ir.op[receiver] === Op.Global ? ir.names[ir.a[receiver]!] : undefined;
		const name = ir.names[ir.b[member]!]!;
		const contract = projections.find(
			(row) =>
				row.arity + 1 === ir.c[call] &&
				row.member === name &&
				(row.owner === undefined || row.owner === owner),
		);
		if (contract === undefined) continue;
		if (contract.recipe === "s") {
			if (uses(call).length !== 0) continue;
			const block = analysis.blockOf[call]!;
			const first = ir.operands[start + 1]!;
			const second = ir.operands[start + 2]!;
			if (
				(analysis.kindsIn(first, block) &
					analysis.kindsIn(second, block) &
					Type.number) ===
				0
			)
				continue;
			graph ??= toGraph(ir);
			writeRuntime(graph, call, DISCARD, [member, receiver, first, second]);
			changed.push(call);
			continue;
		}
		const match = contract.recipe === "m";
		if (
			match &&
			(!mayMatchOnce(
				analysis,
				receiver,
				ir.operands[start + 1]!,
				analysis.blockOf[call]!,
			) ||
				(analysis.kindsIn(receiver, analysis.blockOf[call]!) & Type.string) === 0)
		)
			continue;
		const terminalReturn = (site: number) =>
			!match && ir.op[site] === Op.Return && ir.c[site] === 0 && ir.a[site] === call;
		const truth = (site: number) =>
			match &&
			ir.a[site] === call &&
			(ir.op[site] === Op.Branch ||
				ir.op[site] === Op.Not ||
				ir.op[site] === Op.IsNullish);
		const demand = (demands ??= new Demands(analysis, revisits)).of(
			call,
			(site) => terminalReturn(site) || truth(site),
		);
		if (demand === undefined || (!match && demand.length === 0)) continue;
		if (match && demand.length > BUILTIN_RESULT_WORDS) continue;
		const truthOnly = match && demand.length === 0;
		const fields = new Map<string, Field>();
		let closed = true;
		const returns: Array<number> = [];
		const truthTests: Array<number> = [];
		for (const read of uses(call)) {
			if (truth(read)) {
				truthTests.push(read);
				continue;
			}
			if (terminalReturn(read)) {
				returns.push(read);
				continue;
			}
			const key = accessedField(ir, read);
			if (
				key === undefined ||
				(ir.op[read] !== Op.GetNamed && ir.op[read] !== Op.GetElement) ||
				ir.a[read] !== call ||
				!demand.includes(key) ||
				(match
					? matchField(key) === undefined
					: !/^[$A-Z_a-z][$0-9A-Z_a-z]{0,62}$/.test(key) || key === "__proto__") ||
				(suspended && (crosses ??= suspensionBetween(analysis))(call, read))
			) {
				closed = false;
				break;
			}
			const nested = uses(read);
			const lengthOnly =
				!match &&
				nested.length > 0 &&
				nested.every(
					(user) =>
						ir.op[user] === Op.GetNamed &&
						ir.a[user] === read &&
						ir.names[ir.b[user]!] === "length" &&
						!(suspended && crosses!(call, user)),
				);
			if (!match && !lengthOnly && !nested.every((user) => numericUse(ir, user))) {
				closed = false;
				break;
			}
			const mode = lengthOnly ? "l" : "n";
			const numeric =
				match &&
				isIndex(key) &&
				nested.length > 0 &&
				nested.every((user) => ir.op[user] !== Op.Add && numericUse(ir, user));
			const old = fields.get(key);
			if (old !== undefined && old.mode !== mode) {
				closed = false;
				break;
			}
			const field = old ?? { mode, numeric, reads: new Map<number, boolean>() };
			field.numeric &&= numeric;
			fields.set(key, field);
			field.reads.set(read, !lengthOnly);
			if (lengthOnly) for (const user of nested) field.reads.set(user, true);
		}
		if (
			!closed ||
			fields.size !== demand.length ||
			// The cost of projecting most capture strings already approaches the cost of
			// building the dense result.
			(match && [...fields.values()].filter(({ numeric }) => !numeric).length > 2) ||
			// A count alone rarely pays for scanning the remaining record.
			(!match &&
				(fields.size < 2 || ![...fields.values()].some(({ mode }) => mode === "l"))) ||
			(truthOnly && truthTests.length === 0)
		)
			continue;
		graph ??= toGraph(ir);
		const recipe = match
			? matchRecipe(fields)
			: `j${fields.size}${[...fields]
					.map(([key, { mode }]) => mode + String.fromCharCode(key.length) + key)
					.join("")}`;
		const descriptor = prepend(graph, analysis.blockOf[call]!, call, Op.String);
		makeConstant(graph, descriptor, recipe);
		writeRuntime(graph, call, PROJECT, [
			member,
			receiver,
			ir.operands[start + 1]!,
			descriptor,
		]);
		changed.push(call);
		for (const test of truthOnly ? [] : new Set(truthTests)) {
			const block = analysis.blockOf[test]!;
			const present = prepend(graph, block, test, Op.Boolean);
			graph.a[present] = 1;
			const missing = prepend(graph, block, test, Op.Undefined);
			const value = prepend(graph, block, test, Op.Runtime);
			writeRuntime(graph, value, READ, [call, present, call, missing]);
			graph.a[test] = value;
			changed.push(test);
		}
		for (const terminal of returns) {
			const whole = prepend(graph, analysis.blockOf[terminal]!, terminal, Op.Runtime);
			// A terminal use cannot share the reconstructed identity with any later use.
			writeRuntime(graph, whole, WHOLE, [call, ir.operands[start + 1]!, descriptor]);
			graph.a[terminal] = whole;
			changed.push(terminal);
		}

		let fieldIndex = 0;
		for (const field of fields.values()) {
			for (const [read, needed] of field.reads) {
				const block = analysis.blockOf[read]!;
				const value = prepend(graph, block, read, needed ? Op.Element : Op.Undefined);
				if (needed) {
					graph.a[value] = call;
					graph.b[value] = fieldIndex;
				}
				let key = ir.b[read]!;
				if (ir.op[read] !== Op.GetElement) {
					const name = accessedField(ir, read)!;
					key = prepend(graph, block, read, Op.String);
					makeConstant(graph, key, match && isIndex(name) ? Number(name) : name);
				}
				writeRuntime(graph, read, READ, [call, value, ir.a[read]!, key]);
				changed.push(read);
			}
			fieldIndex++;
		}
	}
	return graph === undefined
		? analysis
		: analysis.replace(analysis.layOut(graph, undefined, changed));
}

/**
 * Whether this can be a text that is matched with a RegExp without `g`, which the runtime
 * checks. An object that calls `this.match(type)` has a method of its own, as parsers do, and
 * its compiled calls are much cheaper than that check.
 */
function mayMatchOnce(
	analysis: FamilyAnalysis,
	receiver: number,
	pattern: number,
	block: number,
): boolean {
	const { ir } = analysis;
	if (
		ir.op[pattern] !== Op.Runtime ||
		(ir.a[pattern] !== REGEXP_LITERAL && ir.a[pattern] !== REGEXP_SHARED)
	)
		return (
			ir.op[receiver] !== Op.This &&
			(analysis.kindsIn(pattern, block) & Type.object) !== 0
		);
	const flags = ir.operands[ir.b[pattern]! + 1]!;
	return ir.op[flags] === Op.String && !ir.names[ir.a[flags]!]!.includes("g");
}

function numericUse(ir: FamilyIr, user: number): boolean {
	switch (ir.op[user]) {
		case Op.Add:
			// A literal text operand gives this sum no numeric demand.
			return ir.op[ir.a[user]!] !== Op.String && ir.op[ir.b[user]!] !== Op.String;
		case Op.Sub:
		case Op.Mul:
		case Op.Div:
		case Op.Mod:
		case Op.Neg:
		case Op.ToNumber:
			return true;
		default:
			return false;
	}
}

/** The fields of a match behind the number of groups they need, or a dash for its truth only. */
function matchRecipe(fields: ReadonlyMap<string, Field>): string {
	if (fields.size === 0) return "m-";
	const groups = [...fields.keys()].filter(isIndex).map((key) => Number(key) + 1);
	const letters = [...fields].map(([key, { numeric }]) => matchField(key, numeric));
	return `m${String.fromCharCode(64 + Math.max(0, ...groups))}${letters.join("")}`;
}

/** The letter of a field in the recipe, where a capture that is read as a number has another. */
function matchField(name: string, numeric = false): string | undefined {
	if (name === "index") return "!";
	if (name === "length") return "?";
	if (name === "input") return ".";
	return isIndex(name) && Number(name) < 32
		? String.fromCharCode((numeric ? 97 : 65) + Number(name))
		: undefined;
}

function prepend(graph: Graph, block: number, before: number, op: number): number {
	const id = graph.op.push(op) - 1;
	graph.a.push(0);
	graph.b.push(0);
	graph.c.push(0);
	graph.position.push(graph.position[before]!);
	const operations = graph.blocks[block]!;
	operations.splice(operations.indexOf(before), 0, id);
	return id;
}

function writeRuntime(
	graph: Graph,
	op: number,
	runtimeOp: number,
	operands: ReadonlyArray<number>,
) {
	graph.op[op] = Op.Runtime;
	graph.a[op] = runtimeOp;
	graph.b[op] = graph.operands.length;
	graph.c[op] = operands.length;
	graph.operands.push(...operands);
}
