import type { OptionalRevisits } from "./analysis.ts";
import { growthLeft } from "./code-size.ts";
import type { Growth } from "./code-size.ts";
import { chooseCopies, copyFurther } from "./copies.ts";
import type { CopiedFamily, CopySizes } from "./copies.ts";
import { isConstruct } from "./effects.ts";
import type { ResolvedCall, ResolvedTargets } from "./facts.ts";
import { familyIr, isGuardedCall, Op, recounted } from "./ir.ts";
import type { FamilyIr } from "./ir.ts";

/**
 * A copied body can make calls of its own. Its function has copies of what those reach, and
 * the copy would run slower than the function without them, so they are looked for once more
 * where the copy ended up. What each reaches was resolved in the module that the body is from.
 */

/** Copies what the bodies in `copied` call in turn, as far as `growth` goes from `before` on. */
export function copyWithin(
	before: FamilyIr,
	copied: CopiedFamily,
	choice: {
		readonly isCallback: boolean;
		readonly largest: CopySizes;
		readonly growth: Growth;
	},
	revisits: OptionalRevisits,
): CopiedFamily {
	let family = copied;
	while (family.within.size > 0) {
		const calls = callsWithin(family.ir, family.within);
		if (calls === undefined) break;
		const { unlinked, sites, targets } = calls;
		const placed = chooseCopies(
			unlinked,
			sites,
			targets,
			{
				...choice,
				isGuarded: (target, at) => isGuarded(unlinked, target, at),
				calleeOf: () => "",
				callbacks: () => [],
				growth: growthLeft(choice.growth, [[before, family.ir]]),
			},
			revisits,
		);
		const { copies, chains, constructions } = placed;
		if (copies.size + chains.size + constructions.size === 0) break;
		family = copyFurther(family, unlinked, placed, revisits);
	}
	return family;
}

function isGuarded(ir: FamilyIr, target: ResolvedCall, at: number): boolean {
	const { fills, certain, guarded, targets } = target;
	if (fills !== undefined) return true;
	if (certain || !guarded) return false;
	const loaded = ir.a[at]!;
	if (ir.op[at] !== Op.CallValue || ir.op[loaded] !== Op.FunctionValue) return true;
	const callee = ir.callees[ir.a[loaded]!]!;
	return callee.kind !== "symbol" || callee.symbol !== targets[0]!.symbol;
}

/** The calls in the last copies of a family as they were before they named what they reach. */
interface CallsWithin {
	/** The family, whose guarded calls load their function again. */
	readonly unlinked: FamilyIr;
	readonly sites: ReadonlyArray<ReadonlyArray<number>>;
	readonly targets: ReadonlyArray<ResolvedCall>;
}

function callsWithin(
	ir: FamilyIr,
	within: ReadonlyMap<number, ResolvedTargets>,
): CallsWithin | undefined {
	const sites: Array<ReadonlyArray<number>> = [];
	const targets: Array<ResolvedCall> = [];
	const changed: Array<number> = [];
	const op = ir.op.slice();
	const [a, b, c] = [ir.a.slice(), ir.b.slice(), ir.c.slice()];
	for (let at = 0; at < ir.length; at++) {
		const code = ir.op[at]!;
		const guarded = isGuardedCall(code);
		const reads = code === Op.GetNamed;
		if (!guarded && !reads && code !== Op.Call && !isConstruct(ir, at)) continue;
		const reached = within.get(ir.position[at]!);
		if (reached === undefined || (reached.reads === true) !== reads) continue;
		// A call that can reach several functions stays with the first of them.
		if (reached.targets.length !== 1 && !reads) continue;
		if (guarded) {
			op[at] = code === Op.GuardedCallMethod ? Op.CallMethod : Op.CallValue;
			a[at] = ir.operands[b[at]!]!;
			b[at]!++;
			c[at]!--;
			changed.push(at);
		}
		targets.push({ request: sites.length, ...reached });
		sites.push([at]);
	}
	if (sites.length === 0) return undefined;
	const unlinked =
		changed.length === 0
			? ir
			: familyIr(ir, { ...ir, op, a, b, c }, recounted(ir, op, a, changed));
	return { unlinked, sites, targets };
}
