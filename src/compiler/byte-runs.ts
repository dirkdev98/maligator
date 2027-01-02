import { TypedArrayKind } from "./abi.ts";
import { compact, countOf, FamilyFlag, indexUses, Op, toGraph } from "./ir.ts";
import type { FamilyIr, UseIndex } from "./ir.ts";
import { outlivesLook } from "./views.ts";

interface Access {
	readonly base: number;
	readonly length: number;
	readonly key: number;
}

interface ByteRun {
	readonly first: number;
	readonly end: number;
	readonly from: Access;
	readonly to: Access;
	readonly size: number;
}

function access(ir: FamilyIr, at: number, write: boolean): Access | undefined {
	if (
		ir.op[at] !== (write ? Op.ViewWrite : Op.ViewRead) ||
		ir.a[at] !== TypedArrayKind.uint8 ||
		!outlivesLook(ir, at)
	)
		return undefined;
	const start = ir.b[at]!;
	const hint = start + (write ? 3 : 2);
	return {
		base: ir.operands[hint]!,
		length: ir.operands[hint + 1]!,
		key: ir.operands[start + 1]!,
	};
}

function numberAt(ir: FamilyIr, key: number): number | undefined {
	return ir.op[key] === Op.Number ? ir.constants[ir.a[key]!] : undefined;
}

function follows(ir: FamilyIr, first: number, key: number, distance: number): boolean {
	const known = numberAt(ir, first);
	if (known !== undefined) return numberAt(ir, key) === known + distance;
	return (
		ir.op[key] === Op.Add &&
		ir.c[key] === 0 &&
		ir.a[key] === first &&
		numberAt(ir, ir.b[key]!) === distance
	);
}

function storeAfter(ir: FamilyIr, read: number, first: boolean): number {
	let at = read + 1;
	while (ir.op[at] === Op.Number) at++;
	if (first && ir.op[at] === Op.ViewBase && ir.op[at + 1] === Op.ViewLength) {
		at += 2;
		while (ir.op[at] === Op.Number) at++;
	}
	return at;
}

function escapes({ userStart, users }: UseIndex, { first, end, to }: ByteRun): boolean {
	for (let at = first; at < end; at++) {
		// If this run has its own look at the target, it moves before the test.
		if (at === to.base || at === to.length) continue;
		const after = userStart[at + 1]!;
		if (userStart[at]! < after && users[after - 1]! >= end) return true;
	}
	return false;
}

function byteRun(ir: FamilyIr, first: number, uses: () => UseIndex): ByteRun | undefined {
	const from = access(ir, first, false);
	if (from === undefined) return undefined;
	const store = storeAfter(ir, first, true);
	const to = access(ir, store, true);
	if (
		to === undefined ||
		ir.operands[ir.b[store]! + 2] !== first ||
		from.key >= first ||
		to.key >= first
	)
		return undefined;
	// Only the target's look may be between the read and its store.
	for (let at = first + 1; at < store; at++)
		if (ir.op[at] !== Op.Number && at !== to.base && at !== to.length) return undefined;

	let end = store + 1;
	let longest: ByteRun | undefined;
	for (let distance = 1; distance < 16; distance++) {
		let read = end;
		while (
			ir.op[read] === Op.Number ||
			follows(ir, from.key, read, distance) ||
			follows(ir, to.key, read, distance)
		)
			read++;
		const nextFrom = access(ir, read, false);
		if (
			nextFrom === undefined ||
			nextFrom.base !== from.base ||
			nextFrom.length !== from.length ||
			!follows(ir, from.key, nextFrom.key, distance)
		)
			break;
		const write = storeAfter(ir, read, false);
		const nextTo = access(ir, write, true);
		if (
			nextTo === undefined ||
			nextTo.base !== to.base ||
			nextTo.length !== to.length ||
			ir.operands[ir.b[write]! + 2] !== read ||
			!follows(ir, to.key, nextTo.key, distance)
		)
			break;

		end = write + 1;
		const size = distance + 1;
		if ((size & distance) !== 0) continue;
		const run = { first, end, from, to, size };
		if (!escapes(uses(), run)) longest = run;
	}
	return longest;
}

/** Batches byte copies while both looks still find views with enough room. */
export function combineByteRuns(ir: FamilyIr): FamilyIr {
	if (
		ir.views === undefined ||
		countOf(ir, FamilyFlag.elementReads) < 2 ||
		countOf(ir, FamilyFlag.elementWrites) < 2
	)
		return ir;
	let graph: ReturnType<typeof toGraph> | undefined;
	let indexed: UseIndex | undefined;
	const uses = () => (indexed ??= indexUses(ir));
	for (let block = 0; block < ir.blocks; block++) {
		const start = ir.blockStart[block]!;
		const end = ir.blockStart[block + 1]!;
		let entry = block;
		let before = start;
		for (let at = start; at < end; at++) {
			const run = byteRun(ir, at, uses);
			if (run === undefined) continue;
			const edited = (graph ??= toGraph(ir));
			const add = (op: number, a: number, b = 0, c = 0) => {
				edited.a.push(a);
				edited.b.push(b);
				edited.c.push(c);
				edited.position.push(ir.position[at]!);
				return edited.op.push(op) - 1;
			};
			const { first, from, to } = run;
			const guard = edited.operands.length;
			edited.operands.push(from.base, from.length, from.key, to.base, to.length, to.key);
			const test = add(Op.TryCopyBytes, run.size, guard, 6);
			const slow = edited.blocks.length;
			const next = slow + 1;
			const tail = edited.blocks[entry]!;
			tail.length = 0;
			for (; before < first; before++) tail.push(before);
			// A look that ends itself survives hoisting across the first read: every reentrant
			// miss clears its length before the original stores can use its address.
			if (to.base >= first) tail.push(to.base, to.length);
			tail.push(test, add(Op.Branch, test, next, slow));
			const copies: Array<number> = [];
			for (; before < run.end; before++)
				if (before !== to.base && before !== to.length) copies.push(before);
			copies.push(add(Op.Jump, next));
			edited.blocks.push(copies, []);
			edited.edges.push([], []);
			entry = next;
			at = run.end - 1;
		}
		if (entry !== block)
			for (; before < end; before++) graph!.blocks[entry]!.push(before);
	}
	return graph === undefined ? ir : compact(graph);
}
