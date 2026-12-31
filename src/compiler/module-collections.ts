import { Op } from "./ir.ts";
import type { FamilyIr, UseIndex } from "./ir.ts";
import { ModuleData, writeModuleConstant } from "./module-data.ts";
import { runtime } from "./runtime-operations.ts";

const CONSTRUCT = runtime("construct");
const MAX_ENTRIES = 4096;
const MIN_VALUES = 8;

export interface ModuleCollection {
	readonly arrays: ReadonlyArray<number>;
	readonly constants: ReadonlySet<number>;
	readonly ctor: number;
	readonly diagnostic: number;
	readonly map: boolean;
	readonly data: string;
}

export function isModuleCollection(ir: FamilyIr, index: number): boolean {
	if (ir.op[index] !== Op.Runtime || ir.a[index] !== CONSTRUCT || ir.c[index] !== 3)
		return false;
	const start = ir.b[index]!;
	const ctor = ir.operands[start]!;
	if (ir.op[ctor] !== Op.Global || ir.op[ir.operands[start + 2]!] !== Op.Array)
		return false;
	const name = ir.names[ir.a[ctor]!]!;
	return name === "Map" || name === "Set";
}

/** The fallback receives the original iterable, including duplicate entries and their order. */
export function prepareModuleCollection(
	ir: FamilyIr,
	{ users, userStart }: UseIndex,
	root: number,
	blockStart: number,
	charge: (count: number) => boolean,
): ModuleCollection | undefined {
	const start = ir.b[root]!;
	const ctor = ir.operands[start]!;
	const diagnostic = ir.operands[start + 1]!;
	const iterable = ir.operands[start + 2]!;
	const map = ir.names[ir.a[ctor]!] === "Map";
	const count = ir.c[iterable]!;
	if (
		count < (map ? MIN_VALUES / 2 : MIN_VALUES) ||
		count > MAX_ENTRIES ||
		!charge(count)
	)
		return undefined;
	const arrays: Array<number> = [];
	const ownArray = (index: number, user: number): boolean => {
		const first = userStart[index]!;
		if (
			index < blockStart ||
			ir.op[index] !== Op.Array ||
			userStart[index + 1] !== first + 1 ||
			users[first] !== user
		)
			return false;
		arrays.push(index);
		return true;
	};
	if (!ownArray(iterable, root)) return undefined;

	const constants = new Set<number>();
	const plan = new ModuleData();
	const emit = (index: number): boolean => {
		const length = ir.op[index] === Op.String ? ir.names[ir.a[index]!]!.length : 0;
		if (!charge(1 + Math.ceil(length / 16)) || !writeModuleConstant(plan, ir, index))
			return false;
		constants.add(index);
		return true;
	};
	plan.array(count);
	const elements = ir.b[iterable]!;
	for (let row = elements; row < elements + count; row++) {
		const value = ir.operands[row]!;
		if (map) {
			if (!ownArray(value, iterable) || ir.c[value] !== 2) return undefined;
			plan.array(2);
			const pair = ir.b[value]!;
			if (!emit(ir.operands[pair]!) || !emit(ir.operands[pair + 1]!)) return undefined;
		} else if (!emit(value)) return undefined;
	}
	const data = plan.finish(count * (map ? 40 : 16) + 32);
	return data === undefined
		? undefined
		: { arrays, constants, ctor, diagnostic, map, data };
}
