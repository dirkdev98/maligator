import { FamilyAnalysis, OptionalRevisits } from "./analysis.ts";
import { familyBytes } from "./code-size.ts";
import type { Growth } from "./code-size.ts";
import { foldUnary } from "./folding.ts";
import { GraphWriter } from "./graph-writer.ts";
import {
	FamilyFlag,
	forEachValueOperand,
	hasFamilyFlag,
	isConstant,
	Op,
	successors,
	toGraph,
} from "./ir.ts";
import type { FamilyIr, Graph } from "./ir.ts";
import { isInLoopOf } from "./loops.ts";
import { runtime } from "./runtime-operations.ts";
import type { RuntimeName } from "./runtime-operations.ts";
import { Type } from "./value-types.ts";

// Keeping more parts live across a branch starts to cost frame slots and roots.
const MAX_PARTS = 8;

interface TextGroup {
	readonly materialize: number | undefined;
	readonly sums: ReadonlySet<number>;
}

interface PartList {
	readonly parts: ReadonlyArray<number>;
	readonly length?: number;
	readonly size?: number;
	readonly string?: boolean;
}

/**
 * A concatenation may keep its converted operands and checked length until someone needs
 * a String. The original operation still owns conversion, overflow and their source position.
 */
export function makeTextLate(
	ir: FamilyIr,
	{ revisits, growth }: { readonly revisits: OptionalRevisits; readonly growth: Growth },
): FamilyIr {
	if (
		hasFamilyFlag(ir, FamilyFlag.suspend) ||
		hasFamilyFlag(ir, FamilyFlag.await) ||
		!ir.op.some((op, at) => op === Op.Add && containsThreeAdds(ir, at))
	)
		return ir;
	const analysis = FamilyAnalysis.begin(ir, "optimize", revisits);
	const groups = findGroups(analysis, revisits);
	if (groups.length === 0) {
		analysis.handOver();
		return ir;
	}
	const result = new LateText(analysis).edit(groups);
	if (
		result.length - ir.length > growth.operations ||
		familyBytes(result) - familyBytes(ir) > growth.bytes
	) {
		analysis.handOver();
		return ir;
	}
	analysis.replace(result).handOver();
	return result;
}

const AROUND_NUMBER = runtime("joinAroundNumber");

/** Joins two strings around a proven Number without building either intermediate pair. */
export function joinTextNative(ir: FamilyIr): FamilyIr {
	if (hasFamilyFlag(ir, FamilyFlag.handlers)) return ir;
	const { op, a, b } = ir;
	let analysis: FamilyAnalysis | undefined;
	let writer: GraphWriter | undefined;
	const removed = new Set<number>();
	const edited = new Map<number, Array<number>>();
	for (let block = 0; block < ir.blocks; block++) {
		const first = ir.blockStart[block]!;
		for (let outer = ir.blockStart[block + 1]! - 1; outer > first; outer--) {
			if (op[outer] !== Op.Add || removed.has(outer)) continue;
			let inner = outer - 1;
			while (inner > first && (isConstant(op[inner]!) || op[inner] === Op.String))
				inner--;
			if (op[inner] !== Op.Add) continue;
			const numberFirst = b[outer] === inner;
			if (!numberFirst && a[outer] !== inner) continue;
			const left = a[numberFirst ? outer : inner]!;
			const number = numberFirst ? a[inner]! : b[inner]!;
			const right = b[numberFirst ? inner : outer]!;
			if (
				(op[left] === Op.String && ir.names[a[left]!] === "") ||
				(op[right] === Op.String && ir.names[a[right]!] === "")
			)
				continue;
			const facts = (analysis ??= FamilyAnalysis.begin(ir, "optimize"));
			const { userStart } = facts.uses;
			if (userStart[inner + 1]! - userStart[inner]! !== 1) continue;
			if (
				facts.kindsIn(left, block) !== Type.string ||
				facts.kindsIn(number, block) !== Type.number ||
				facts.kindsIn(right, block) !== Type.string
			)
				continue;
			const edit = (writer ??= new GraphWriter(toGraph(ir)));
			const { graph } = edit;
			const position = ir.position[inner]!;
			const metadata = [Number(numberFirst), position].map((value) =>
				edit.operation(Op.Number, position, graph.constants.push(value) - 1),
			);
			graph.op[outer] = Op.Runtime;
			graph.a[outer] = AROUND_NUMBER;
			graph.b[outer] = graph.operands.length;
			graph.c[outer] = 5;
			graph.operands.push(left, number, right, ...metadata);
			removed.add(inner);
			edited.set(outer, metadata);
		}
	}
	if (writer === undefined || analysis === undefined) {
		analysis?.handOver();
		return ir;
	}
	const { graph } = writer;
	const { blockOf } = analysis;
	for (const block of new Set([...removed].map((site) => blockOf[site]!)))
		graph.blocks[block] = graph.blocks[block]!.flatMap((site) =>
			removed.has(site) ? [] : [...(edited.get(site) ?? []), site],
		);
	const next = analysis.layOut(graph, undefined, edited.keys());
	analysis.replace(next).handOver();
	return next;
}

function containsThreeAdds({ op, a, b }: FamilyIr, root: number): boolean {
	const left = a[root]!;
	const right = b[root]!;
	const isAdd = (site: number) => op[site] === Op.Add;
	return (
		(isAdd(left) && (isAdd(right) || isAdd(a[left]!) || isAdd(b[left]!))) ||
		(isAdd(right) && (isAdd(a[right]!) || isAdd(b[right]!)))
	);
}

function findGroups(
	analysis: FamilyAnalysis,
	revisits: OptionalRevisits,
): ReadonlyArray<TextGroup> {
	const { ir, blockOf } = analysis;
	const checked = (site: number) =>
		ir.op[ir.blockStart[blockOf[site]! + 1]! - 1] === Op.Check;
	const claimed = new Set<number>();
	const required = new Set<number>();
	const virtual = new Set<number>();
	const placement = OptionalRevisits.forLate(ir);
	const result: Array<TextGroup> = [];
	const isAdd = (site: number) =>
		ir.op[site] === Op.Add && !claimed.has(site) && !required.has(site) && !checked(site);
	const isText = (site: number) => {
		const block = blockOf[site]!;
		return (
			analysis.kindsIn(ir.a[site]!, block) === Type.string ||
			analysis.kindsIn(ir.b[site]!, block) === Type.string
		);
	};
	for (let root = ir.length - 1; root >= 0; root--) {
		if (!isAdd(root) || !containsThreeAdds(ir, root)) continue;
		if (!revisits.spend()) break;
		if (!isText(root)) continue;
		const sums = new Set<number>();
		let parts = 1;
		const visit = (site: number) => {
			if (parts === MAX_PARTS) return;
			parts++;
			sums.add(site);
			const left = ir.a[site]!;
			const right = ir.b[site]!;
			if (isAdd(left) && revisits.spend() && isText(left)) visit(left);
			if (isAdd(right) && revisits.spend() && isText(right)) visit(right);
		};
		visit(root);
		if (sums.size < 3) continue;
		const counts = new Map<number, number>();
		const leaves = new Set<number>();
		for (const site of [...sums].sort((a, b) => a - b)) {
			const count = (value: number): number => {
				const nested = counts.get(value);
				if (nested !== undefined) return nested;
				leaves.add(value);
				return 1;
			};
			counts.set(site, count(ir.a[site]!) + count(ir.b[site]!));
		}
		if (counts.get(root)! > MAX_PARTS || [...leaves].some((leaf) => virtual.has(leaf)))
			continue;
		const { userStart, users } = analysis.uses;
		const usesOf = (site: number) => users.subarray(userStart[site], userStart[site + 1]);
		const delayRoot = usesOf(root).some(
			(use) => ir.op[use] !== Op.TypeofIs && readsWithoutText(ir, use, root),
		);
		if (
			[...sums].some((site) => {
				if (site === root && !delayRoot) return false;
				const home = blockOf[site]!;
				const needing = new Set<number>();
				for (const use of usesOf(site)) {
					// A Check describes exactly one throwing operation in this block.
					if (hasFamilyFlag(ir, FamilyFlag.handlers) && checked(use)) return true;
					const block = blockOf[use]!;
					if (block !== home && !isInLoopOf(analysis.loops, home, block)) return true;
					if (!sums.has(use) && !readsWithoutText(ir, use, site)) needing.add(block);
				}
				return !materializesOnce(analysis, home, needing, placement);
			})
		)
			continue;
		for (const sum of sums) {
			claimed.add(sum);
			if (sum !== root || delayRoot) virtual.add(sum);
		}
		for (const leaf of leaves) required.add(leaf);
		result.push({ materialize: delayRoot ? undefined : root, sums });
	}
	return result;
}

/** Proves at most one materialization between executions of the original definition. */
function materializesOnce(
	analysis: FamilyAnalysis,
	home: number,
	needing: ReadonlySet<number>,
	revisits: OptionalRevisits,
): boolean {
	if (needing.size === 0) return true;
	const reached = new Set<number>();
	for (const block of needing) {
		if (needing.size === 1 && (block === home || analysis.repeats[block] === 0))
			return true;
		for (const next of successors(analysis.ir, block))
			if (next !== home) reached.add(next);
	}
	for (const block of reached) {
		if (!revisits.spend() || needing.has(block)) return false;
		for (const next of successors(analysis.ir, block))
			if (next !== home) reached.add(next);
	}
	return true;
}

function readsWithoutText(ir: FamilyIr, use: number, value: number): boolean {
	const op = ir.op[use];
	return (
		op === Op.Branch ||
		op === Op.Not ||
		op === Op.TypeofIs ||
		(op === Op.GetNamed && ir.a[use] === value && ir.names[ir.b[use]!] === "length")
	);
}

class LateText {
	readonly #analysis: FamilyAnalysis;
	readonly #graph: Graph;
	readonly #late = new Map<number, PartList>();
	readonly #before = new Map<number, Array<number>>();
	readonly #removed = new Map<number, number>();
	readonly #changed = new Set<number>();
	readonly #numbers = new Map<number, number>();
	readonly #empty: number;
	readonly #zero: number;

	constructor(analysis: FamilyAnalysis) {
		this.#analysis = analysis;
		const { ir } = analysis;
		const graph = toGraph(ir);
		this.#graph = graph;
		const name = (text: string) => {
			const known = graph.names.indexOf(text);
			return known >= 0 ? known : graph.names.push(text) - 1;
		};
		this.#empty = this.#insert(0, Op.String, name(""));
		this.#zero = this.#number(0);
	}

	edit(groups: ReadonlyArray<TextGroup>): FamilyIr {
		const { ir, blockOf, uses } = this.#analysis;
		const { users, userStart } = uses;
		const order = groups.flatMap(({ materialize, sums }) =>
			[...sums].map((site) => ({ site, materialize, sums })),
		);
		order.sort((left, right) => left.site - right.site);
		// A text that is made at its root has its length checked there. A sum before that needs
		// one when something else reads it, or when it is part of a sum that does.
		const measured = new Set<number>();
		for (const { site, materialize, sums } of order.toReversed()) {
			if (site === materialize) continue;
			const isRead = (use: number) => !sums.has(use) || measured.has(use);
			if (
				materialize === undefined ||
				users.subarray(userStart[site], userStart[site + 1]).some(isRead)
			)
				measured.add(site);
		}
		for (const { site, materialize, sums } of order) {
			const block = blockOf[site]!;
			const operand = (value: number, left: boolean) =>
				(sums.has(value) ? this.#late.get(value) : undefined) ??
				this.#part(value, site, this.#analysis.kindsIn(value, block), left);
			const left = operand(ir.a[site]!, true);
			const right = operand(ir.b[site]!, false);
			const parts = [...left.parts, ...right.parts];
			if (site !== materialize && !measured.has(site)) {
				this.#late.set(site, { parts });
				this.#removed.set(site, parts[0]!);
				continue;
			}
			this.#changed.add(site);
			if (site === materialize) {
				this.#setRuntime(site, "templateConcat", parts);
				continue;
			}
			// By now both parts have been converted. Length addition can read either first.
			const rightSized = right.length !== undefined || right.size !== undefined;
			const leftSized = left.length !== undefined || left.size !== undefined;
			const [prefix, tail] =
				!leftSized && (rightSized || (!left.string && right.string))
					? [right, left]
					: [left, right];
			const tailLength =
				tail.length ?? (tail.size === undefined ? undefined : this.#number(tail.size));
			this.#setRuntime(site, "templateLength", [
				this.#getLength(prefix, site),
				tailLength === undefined ? tail.parts[0]! : this.#empty,
				tailLength ?? this.#zero,
			]);
			this.#late.set(site, { parts, length: site });
		}
		for (const { site, sums } of order) {
			const text = this.#late.get(site);
			if (text === undefined) continue;
			let lastBlock = -1;
			let made = -1;
			for (let entry = userStart[site]!; entry < userStart[site + 1]!; entry++) {
				const use = users[entry]!;
				if (sums.has(use)) continue;
				const block = blockOf[use]!;
				if (block !== lastBlock) {
					lastBlock = block;
					made = -1;
				}
				const needsText = !readsWithoutText(ir, use, site);
				if (!needsText && ir.op[use] === Op.GetNamed) {
					this.#removed.set(use, text.length!);
					continue;
				}
				if (ir.op[use] === Op.TypeofIs) {
					this.#graph.op[use] = Op.Boolean;
					this.#graph.a[use] = Number(foldUnary(Op.TypeofIs, "", ir.b[use], ir.c[use]));
					this.#changed.add(use);
					continue;
				}
				let observed = text.length!;
				if (needsText) {
					if (made === -1) made = this.#insertRuntime(use, "templateConcat", text.parts);
					observed = made;
				}
				this.#replaceInputs(use, site, observed);
			}
		}
		const rebuilt = new Set<number>();
		for (const site of this.#before.keys()) rebuilt.add(blockOf[site]!);
		for (const site of this.#removed.keys()) rebuilt.add(blockOf[site]!);
		for (const block of rebuilt) {
			const sites = this.#graph.blocks[block]!;
			const body: Array<number> = [];
			for (const site of sites) {
				const before = this.#before.get(site);
				if (before !== undefined) body.push(...before);
				if (!this.#removed.has(site)) body.push(site);
			}
			this.#graph.blocks[block] = body;
		}
		return this.#analysis.layOut(
			this.#graph,
			(value) => this.#removed.get(value) ?? value,
			this.#changed,
		);
	}

	#replaceInputs(site: number, from: number, to: number): void {
		const graph = this.#graph;
		forEachValueOperand(graph, site, (value, slot) => {
			if (value !== from) return;
			if (typeof slot === "string") graph[slot][site] = to;
			else graph.operands[slot.list] = to;
			this.#changed.add(site);
		});
	}

	#part(value: number, at: number, kinds: number, left: boolean): PartList {
		const { ir } = this.#analysis;
		switch (ir.op[value]) {
			case Op.String:
				return { parts: [value], size: ir.names[ir.a[value]!]!.length };
			case Op.Number:
				return { parts: [value], size: String(ir.constants[ir.a[value]!]!).length };
		}
		if ((kinds & ~(Type.number | Type.string)) === 0)
			return { parts: [value], string: kinds === Type.string };
		// The empty string forces a known concatenation without changing the Default hint.
		const part = this.#insert(
			at,
			Op.Add,
			left ? value : this.#empty,
			left ? this.#empty : value,
		);
		return { parts: [part], string: true };
	}

	#getLength(part: PartList, at: number): number {
		if (part.length !== undefined) return part.length;
		if (part.size !== undefined) return this.#number(part.size);
		return this.#insertRuntime(at, "templateLength", [
			this.#zero,
			part.parts[0]!,
			this.#zero,
		]);
	}

	#number(value: number): number {
		const known = this.#numbers.get(value);
		if (known !== undefined) return known;
		let constant = this.#graph.constants.findIndex((constant) =>
			Object.is(constant, value),
		);
		if (constant === -1) constant = this.#graph.constants.push(value) - 1;
		const row = this.#insert(0, Op.Number, constant);
		this.#numbers.set(value, row);
		return row;
	}

	#insert(at: number, op: number, a = 0, b = 0, c = 0): number {
		const graph = this.#graph;
		const site = graph.op.push(op) - 1;
		graph.a.push(a);
		graph.b.push(b);
		graph.c.push(c);
		graph.position.push(graph.position[at]!);
		let before = this.#before.get(at);
		if (before === undefined) this.#before.set(at, (before = []));
		before.push(site);
		return site;
	}

	#insertRuntime(at: number, name: RuntimeName, values: ReadonlyArray<number>): number {
		const site = this.#insert(at, Op.Runtime);
		this.#setRuntime(site, name, values);
		return site;
	}

	#setRuntime(site: number, name: RuntimeName, values: ReadonlyArray<number>): void {
		const graph = this.#graph;
		graph.op[site] = Op.Runtime;
		graph.a[site] = runtime(name);
		graph.b[site] = graph.operands.length;
		graph.c[site] = values.length;
		graph.operands.push(...values);
	}
}
