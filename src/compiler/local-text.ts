import { FamilyAnalysis, OptionalRevisits } from "./analysis.ts";
import { dominates } from "./dominators.ts";
import { GraphWriter } from "./graph-writer.ts";
import {
	FamilyFlag,
	forEachValueOperand,
	hasFamilyFlag,
	hasLoop,
	isConstant,
	Op,
	takesReceiver,
	toGraph,
} from "./ir.ts";
import type { FamilyIr } from "./ir.ts";
import { liveAfter } from "./liveness.ts";
import { isInLoopOf } from "./loops.ts";
import { runtime } from "./runtime-operations.ts";
import { Type } from "./value-types.ts";

interface LocalText {
	readonly values: ReadonlySet<number>;
	readonly appends: ReadonlySet<number>;
	readonly observations: ReadonlyArray<TextObservation>;
}

interface TextObservation {
	readonly value: number;
	readonly before: number;
	readonly uses: Array<number>;
}

const MAX_BUILDERS = 4;
const MAX_VALUES = 16;
const MAX_OBSERVATIONS = 8;

function localTextPlans(ir: FamilyIr, analysis: FamilyAnalysis): Array<LocalText> {
	const { loops } = analysis;
	if (loops === undefined) return [];
	const { phiStart, phiValues, phiJumps } = analysis.phis;
	const { blockOf } = analysis;
	const plans: Array<LocalText> = [];
	const claimed = new Set<number>();
	const counted = ir.op.includes(Op.CountsBelow);
	const inCountedLoop = (site: number) => {
		if (!counted) return false;
		for (
			let loop = loops.innermost[blockOf[site]!]!;
			loop !== 0;
			loop = loops.parent[loop - 1]!
		)
			if (ir.op[ir.blockStart[loop]! - 2] === Op.CountsBelow) return true;
		return false;
	};
	const revisits = OptionalRevisits.forLate(ir);
	for (let block = 0; block < ir.blocks; block++) {
		if (loops.innermost[block] !== block + 1) continue;
		for (let root = ir.blockStart[block]!; ir.op[root] === Op.Phi; root++) {
			if (claimed.has(root)) continue;
			const values = new Set<number>([root]);
			const appends = new Set<number>();
			const take = (value: number, at: number): boolean => {
				if (values.has(value)) return true;
				const op = ir.op[value]!;
				if (op === Op.String) return true;
				if (isConstant(op)) return false;
				const home = blockOf[value]!;
				if ((op === Op.Phi || op === Op.Add) && isInLoopOf(loops, home, block)) {
					if (claimed.has(value) || values.size === MAX_VALUES) return false;
					values.add(value);
					return true;
				}
				return analysis.kindsIn(value, at) === Type.string;
			};
			let eligible = true;
			for (const value of values) {
				if (!revisits.spend()) return plans;
				if (ir.op[value] === Op.Add) {
					// Counted turns can omit polls only while there are no collecting helpers.
					if (inCountedLoop(value)) {
						eligible = false;
						break;
					}
					appends.add(value);
					eligible = take(ir.a[value]!, blockOf[value]!);
				} else {
					for (let at = phiStart[value]!; at < phiStart[value + 1]! && eligible; at++) {
						if (!revisits.spend()) return plans;
						eligible = take(phiValues[at]!, blockOf[phiJumps[at]!]!);
					}
				}
				if (!eligible) break;
			}
			if (!eligible || ![...appends].some((site) => values.has(ir.a[site]!))) continue;
			const live = analysis.liveness;
			let appendWeight = 0;
			// A frame slot can back only one live version, including along phi edges.
			for (const append of appends) {
				if (!revisits.spend(values.size)) return plans;
				appendWeight += live.blockWeight[blockOf[append]!]!;
				if (
					values.has(ir.b[append]!) ||
					[...values].some((value) => liveAfter(live, value, 2 * append))
				) {
					eligible = false;
					break;
				}
			}
			if (!eligible) continue;

			const { userStart, users } = analysis.uses;
			const observations: Array<TextObservation> = [];
			let readers = 0;
			for (const text of values) {
				const snapshots: Array<TextObservation> = [];
				let lastRead = -1;
				for (let at = userStart[text]!; at < userStart[text + 1]!; at++) {
					if (!revisits.spend()) return plans;
					const use = users[at]!;
					if (lastRead === use || (appends.has(use) && ir.a[use] === text)) continue;
					let observed = ir.op[use] !== Op.Jump;
					if (!observed) {
						const into = ir.blockStart[ir.a[use]!]!;
						const start = ir.b[use]!;
						forEachValueOperand(ir, use, (value, slot) => {
							if (
								value === text &&
								typeof slot !== "string" &&
								!values.has(into + slot.list - start)
							)
								observed = true;
						});
					}
					if (!observed) continue;
					lastRead = use;
					if (++readers > MAX_OBSERVATIONS) break;
					const block = blockOf[use]!;
					// A character test and the access it proves must read the same SSA value.
					let snapshot = snapshots.find(({ before }) =>
						dominates(analysis.dominators, blockOf[before]!, block),
					);
					if (snapshot === undefined) {
						snapshot = { value: text, before: use, uses: [] };
						snapshots.push(snapshot);
						observations.push(snapshot);
					}
					snapshot.uses.push(use);
				}
				if (readers > MAX_OBSERVATIONS) break;
			}
			// A snapshot can copy the entire prefix and consume a heap builder's spare capacity.
			const snapshotWeight = observations.reduce(
				(weight, { before }) => weight + live.blockWeight[blockOf[before]!]!,
				0,
			);
			if (
				readers === 0 ||
				readers > MAX_OBSERVATIONS ||
				snapshotWeight >= appendWeight ||
				observations.some(({ before }) => inCountedLoop(before))
			)
				continue;
			plans.push({ values, appends, observations });
			for (const value of values) claimed.add(value);
			if (plans.length === MAX_BUILDERS) return plans;
		}
	}
	return plans;
}

const APPEND = runtime("frameTextAppend");
const FINISH = runtime("frameTextFinish");

/** Keeps an unobserved, single-version string in the native frame until its first observer. */
export function keepFrameText(ir: FamilyIr): { ir: FamilyIr; count: number } | undefined {
	if (
		!hasLoop(ir) ||
		ir.async ||
		ir.generator ||
		hasFamilyFlag(ir, FamilyFlag.handlers) ||
		hasFamilyFlag(ir, FamilyFlag.await) ||
		hasFamilyFlag(ir, FamilyFlag.suspend) ||
		!ir.op.includes(Op.Add)
	)
		return undefined;
	const analysis = FamilyAnalysis.begin(ir, "optimize");
	const plans = localTextPlans(ir, analysis);
	if (plans.length === 0) {
		analysis.handOver();
		return undefined;
	}
	const writer = new GraphWriter(toGraph(ir));
	const { graph } = writer;
	const { blockOf } = analysis;
	const before = new Map<number, Array<number>>();
	const changed = new Set<number>();
	const entry = graph.blocks[0]!;
	// What the entry takes from registers comes before anything that could use one of those.
	const entryAt = entry.findIndex(
		(site) =>
			ir.op[site] !== Op.Param &&
			ir.op[site] !== Op.OwnCaptures &&
			!takesReceiver(ir, site),
	);
	const slots: Array<number> = [];
	for (const [slot, plan] of plans.entries()) {
		const constant = graph.constants.push(slot) - 1;
		const slotValue = writer.operation(
			Op.Number,
			ir.position[entry[entryAt]!]!,
			constant,
		);
		slots.push(slotValue);
		for (const { value, before: at, uses } of plan.observations) {
			const first = graph.operands.length;
			graph.operands.push(value, slotValue);
			const snapshot = writer.operation(Op.Runtime, ir.position[at]!, FINISH, first, 2);
			let insert = before.get(at);
			if (insert === undefined) before.set(at, (insert = []));
			insert.push(snapshot);
			for (const use of uses) {
				const into = ir.op[use] === Op.Jump ? ir.blockStart[ir.a[use]!]! : -1;
				forEachValueOperand(ir, use, (operand, slot) => {
					if (operand !== value) return;
					if (
						into >= 0 &&
						typeof slot !== "string" &&
						plan.values.has(into + slot.list - ir.b[use]!)
					)
						return;
					if (typeof slot === "string") graph[slot][use] = snapshot;
					else graph.operands[slot.list] = snapshot;
					changed.add(use);
				});
			}
		}
	}
	entry.splice(entryAt, 0, ...slots);
	for (const [slot, plan] of plans.entries()) {
		for (const site of plan.appends) {
			const first = graph.operands.length;
			graph.operands.push(graph.a[site]!, graph.b[site]!, slots[slot]!);
			graph.op[site] = Op.Runtime;
			graph.a[site] = APPEND;
			graph.b[site] = first;
			graph.c[site] = 3;
			changed.add(site);
		}
	}
	for (const block of new Set([...before.keys()].map((use) => blockOf[use]!)))
		graph.blocks[block] = graph.blocks[block]!.flatMap((site) => [
			...(before.get(site) ?? []),
			site,
		]);
	const rewritten = analysis.layOut(graph, undefined, changed);
	analysis.replace(rewritten).handOver();
	FamilyAnalysis.verify(rewritten);
	return { ir: rewritten, count: plans.length };
}
