import { Op, successors } from "../../src/compiler/ir.ts";
import type { FamilyIr } from "../../src/compiler/ir.ts";

/**
 * How often each way through a family runs the `counted` operations when nothing throws,
 * going around a loop at most once.
 */
export function countPaths<Counted extends string>(
	ir: FamilyIr,
	counted: Readonly<Record<Counted, (index: number) => boolean>>,
): Array<Record<Counted, number>> {
	const names = Object.keys(counted) as Array<Counted>;
	const found: Array<Record<Counted, number>> = [];
	const follow = (
		block: number,
		taken: ReadonlyArray<string>,
		before: Readonly<Record<Counted, number>>,
	): void => {
		const path: Record<Counted, number> = { ...before };
		const end = ir.blockStart[block + 1]!;
		for (let index = ir.blockStart[block]!; index < end; index++)
			for (const name of names) if (counted[name](index)) path[name]++;
		const last = ir.op[end - 1];
		if (last === Op.Return) found.push(path);
		const [first, ...others] = successors(ir, block);
		if (first === undefined) return;
		for (const next of new Set([first, ...(last === Op.Check ? [] : others)])) {
			const edge = `${block}-${next}`;
			if (!taken.includes(edge)) follow(next, [...taken, edge], path);
		}
	};
	follow(
		0,
		[],
		Object.fromEntries(names.map((name) => [name, 0])) as Record<Counted, number>,
	);
	return found;
}
