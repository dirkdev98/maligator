/**
 * Solved contracts bound what a body and its reachable callees can do.
 *
 * Missing bodies and unresolved dispatches admit arbitrary behavior. Each target
 * contributes because any alternative can run. Openness covers everything
 * program code can already reach, including values that the caller did not hand on.
 * Incoming handoffs inherit the target's uses, including its extra-argument row.
 * Writes through outside values become caller effects because those values can
 * already be shared. The other operand uses either have effects already or add none.
 * The critical case is a returned input: if the result is used, that alias can
 * reach any subsequent use, including either kind of return. A discarded return
 * contributes no alias use. Construction selects the target's construction result.
 * Freshness starts with the local return proof and survives only while all possible
 * returns satisfy it. A fresh callee result alone says nothing about the caller's.
 * The stack entry can throw and collect independently of the body's effects.
 * Effects and alias bits grow, and freshness can only disappear, so a recursive
 * group converges from bottom. Restart affected groups from bottom after an edit
 * to remove facts that a cycle previously justified. Other groups need solving
 * again only when a dependency's answer changes.
 */

import type { ContractResult, FamilyContract } from "./contracts.ts";
import { ANY_OPERAND, Effect, Operand, UNKNOWN } from "./runtime-operations.ts";

export interface ContractGraph {
	/** Indexed by family number, including families whose contract is unavailable. */
	readonly contracts: ReadonlyArray<FamilyContract | undefined>;
	/** A partition into strongly connected groups. Component and member order are immaterial. */
	readonly components: ReadonlyArray<ReadonlyArray<number>>;
	/** Reverse dependencies for the resolved targets, using the same component partition. */
	callers(family: number): ReadonlyArray<number>;
	/** Exact targets of an edge in the local contract, or absent if any origin is unresolved. */
	targets(family: number, edge: number): ReadonlyArray<number> | undefined;
}

export interface SolvedContract {
	readonly effects: { readonly effects: number; readonly open?: true };
	/** Receiver at zero. Use `extra` for every position past the vector. */
	readonly operands: ReadonlyArray<number>;
	readonly extra: number;
	readonly result: ContractResult & { readonly constructed?: ContractResult };
}

export interface ContractChange {
	readonly effects: boolean;
	/** Changed effective operand masks before the common extra-argument tail. */
	readonly operands: ReadonlyArray<number>;
	/** If set, every position from here on changed. */
	readonly extraFrom?: number;
	readonly result: boolean;
}

export interface ContractSolution {
	readonly answers: ReadonlyArray<SolvedContract>;
	/** The least family number of each family's group, for resetting groups that split. */
	readonly groups: ReadonlyArray<number>;
	/** Changed keys by family number, including added and removed families. */
	readonly changed: ReadonlyMap<number, ContractChange>;
}

export interface ContractSolveWork {
	readonly componentsSolved: number;
	readonly recursiveRounds: number;
	readonly functionsResumed: number;
	readonly functionsChanged: number;
}

let observer: ((work: ContractSolveWork) => void) | undefined;

/** Collects one diagnostic report per solve while an observer is installed. */
export function observeContractSolves(
	observe: ((work: ContractSolveWork) => void) | undefined,
): void {
	observer = observe;
}

const BOTTOM: SolvedContract = {
	effects: { effects: 0 },
	operands: [],
	extra: 0,
	result: { returns: 0, fresh: true },
};
const OPAQUE: SolvedContract = {
	effects: { effects: UNKNOWN, open: true },
	operands: [],
	extra: ANY_OPERAND,
	result: { returns: 0, returnsUnknown: true },
};

/**
 * Stack entry can throw and collect even when the body cannot. What a caller does around
 * the call, its exit, its roots and its poll, follows from the call and never from a contract.
 */
export function callSiteEffects(answer?: SolvedContract["effects"]): number {
	return (
		(answer?.effects ?? UNKNOWN) |
		(answer?.open ? Effect.reenters : 0) |
		Effect.throws |
		Effect.collects
	);
}

function resultWithHandoffs(
	local: ContractResult,
	returns: number,
	returnsUnknown: boolean,
): ContractResult {
	return {
		returns: local.returns | returns,
		...(local.returnsUnknown || returnsUnknown ? { returnsUnknown: true } : {}),
		...(local.fresh && returns === 0 && !returnsUnknown ? { fresh: true } : {}),
	};
}

function solveFamily(
	graph: ContractGraph,
	family: number,
	answers: ReadonlyArray<SolvedContract>,
): SolvedContract {
	const local = graph.contracts[family];
	if (local === undefined) return OPAQUE;
	let effects = local.effects;
	let open = local.open;
	const operands = [...local.operands];
	let extra = local.extra;
	let returns = 0;
	let returnsUnknown = false;

	for (const [index, edge] of local.callees.entries()) {
		const targets = graph.targets(family, index);
		const join = (callee: SolvedContract) => {
			effects |= callee.effects.effects;
			open ||= callee.effects.open;
			const result = (edge.constructs && callee.result.constructed) || callee.result;
			for (const position of edge.outside) {
				if (((callee.operands[position] ?? callee.extra) & Operand.changes) !== 0)
					effects |= Effect.writes;
			}
			for (const [incoming, position] of edge.hands) {
				let bits = callee.operands[position] ?? callee.extra;
				if (
					edge.resultUsed &&
					((bits & Operand.returns) !== 0 ||
						result.returnsUnknown ||
						(position < 32 && (result.returns & (1 << position)) !== 0))
				) {
					bits = ANY_OPERAND;
					if (incoming < operands.length && incoming < 32) returns |= 1 << incoming;
					else returnsUnknown = true;
				} else bits &= ~Operand.returns;
				if (incoming < operands.length) operands[incoming]! |= bits;
				else extra |= bits;
			}
		};
		if (targets === undefined || targets.length === 0) join(OPAQUE);
		else for (const target of targets) join(answers[target]!);
	}

	return {
		effects: { effects, ...(open ? { open: true } : {}) },
		operands,
		extra,
		result: {
			...resultWithHandoffs(local, returns, returnsUnknown),
			...(local.constructed === undefined
				? {}
				: {
						constructed: resultWithHandoffs(local.constructed, returns, returnsUnknown),
					}),
		},
	};
}

function sameResult(left: ContractResult, right: ContractResult): boolean {
	return (
		left === right ||
		(left.returns === right.returns &&
			left.returnsUnknown === right.returnsUnknown &&
			left.fresh === right.fresh)
	);
}

function reuseEqualParts(
	next: SolvedContract,
	before: SolvedContract | undefined,
): SolvedContract {
	if (next === before || before === undefined) return next;
	const { effects, operands, extra, result } = next;
	const sameEffects =
		effects.effects === before.effects.effects && effects.open === before.effects.open;
	const sameOperands =
		operands.length === before.operands.length &&
		operands.every((bits, position) => bits === before.operands[position]);
	const sameConstructed =
		result.constructed === before.result.constructed ||
		(result.constructed !== undefined &&
			before.result.constructed !== undefined &&
			sameResult(result.constructed, before.result.constructed));
	const sameReturn = sameConstructed && sameResult(result, before.result);
	if (sameEffects && sameOperands && extra === before.extra && sameReturn) return before;
	return {
		effects: sameEffects ? before.effects : effects,
		operands: sameOperands ? before.operands : operands,
		extra,
		result: sameReturn ? before.result : result,
	};
}

function changesOf(
	before: SolvedContract | undefined,
	after: SolvedContract | undefined,
): ContractChange | undefined {
	if (before === after) return undefined;
	const effects = before?.effects !== after?.effects;
	const result = before?.result !== after?.result;
	const length = Math.max(before?.operands.length ?? 0, after?.operands.length ?? 0);
	const operands: Array<number> = [];
	for (let position = 0; position < length; position++)
		if (
			(before?.operands[position] ?? before?.extra) !==
			(after?.operands[position] ?? after?.extra)
		)
			operands.push(position);
	const extraChanged = before?.extra !== after?.extra;
	if (!effects && !result && operands.length === 0 && !extraChanged) return undefined;
	return { effects, operands, ...(extraChanged ? { extraFrom: length } : {}), result };
}

/**
 * The caller supplies complete exact alternatives and their reverse dependencies.
 * To reuse answers, retain family numbering and mark every changed contract or
 * target list dirty. Treat graph snapshots and answers as immutable. Omitting
 * `dirty` solves from bottom while still sharing equal parts with `previous`.
 * A withdrawal is a dirty family with no local contract.
 */
export function solveContracts(
	graph: ContractGraph,
	previous?: ContractSolution,
	dirty?: ReadonlySet<number>,
): ContractSolution {
	const observe = observer;
	const work = observe && {
		componentsSolved: 0,
		recursiveRounds: 0,
		functionsResumed: 0,
	};
	const count = graph.contracts.length;
	const answers = previous?.answers.slice(0, count) ?? new Array<SolvedContract>(count);
	answers.length = count;
	const groups = new Array<number>(count);
	const groupOf = new Uint32Array(count);
	const components = graph.components.map((members, component) => {
		const ordered = members.every(
			(family, index) => index === 0 || members[index - 1]! < family,
		)
			? members
			: members.toSorted((left, right) => left - right);
		for (const family of ordered) {
			groups[family] = ordered[0]!;
			groupOf[family] = component;
		}
		return ordered;
	});

	const stale = new Uint8Array(components.length);
	if (previous === undefined || dirty === undefined) {
		stale.fill(1);
	} else {
		for (let family = previous.answers.length; family < count; family++)
			stale[groupOf[family]!] = 1;
		const oldGroups = new Set<number>();
		for (const family of dirty) {
			if (family < count) stale[groupOf[family]!] = 1;
			const old = previous.groups[family];
			if (old !== undefined) oldGroups.add(old);
		}
		if (oldGroups.size !== 0)
			for (let family = 0; family < Math.min(count, previous.groups.length); family++)
				if (oldGroups.has(previous.groups[family]!)) stale[groupOf[family]!] = 1;
	}

	// Count the supplied groups' cross edges so even an unordered partition runs
	// each group after its callees, without a second component analysis or stack walk.
	const pending = new Array<number>(components.length).fill(0);
	for (let family = 0; family < count; family++) {
		for (const caller of graph.callers(family)) {
			const depender = groupOf[caller]!;
			if (depender !== groupOf[family]) pending[depender]!++;
		}
	}
	const ready: Array<number> = [];
	for (const [component, remaining] of pending.entries())
		if (remaining === 0) ready.push(component);

	const changes = new Array<ContractChange | undefined>(count);
	for (const component of ready) {
		const members = components[component]!;
		if (stale[component]) {
			if (work) work.componentsSolved++;
			const recursive =
				members.length > 1 || graph.callers(members[0]!).includes(members[0]!);
			for (const family of members) answers[family] = BOTTOM;
			let round: Iterable<number> = members;
			for (;;) {
				if (work && recursive) work.recursiveRounds++;
				const revisit = recursive ? new Set<number>() : undefined;
				for (const family of round) {
					const current = answers[family]!;
					const next = reuseEqualParts(solveFamily(graph, family, answers), current);
					if (next === current) continue;
					answers[family] = next;
					if (revisit)
						for (const caller of graph.callers(family))
							if (groupOf[caller] === component) revisit.add(caller);
				}
				if (!revisit?.size) break;
				round = revisit;
			}
			for (const family of members) {
				const before = previous?.answers[family];
				const after = reuseEqualParts(answers[family]!, before);
				if (work && before !== undefined) work.functionsResumed++;
				answers[family] = after;
				changes[family] = changesOf(before, after);
			}
		}
		for (const family of members) {
			for (const caller of graph.callers(family)) {
				const depender = groupOf[caller]!;
				if (depender === component) continue;
				if (changes[family] !== undefined) stale[depender] = 1;
				if (--pending[depender]! === 0) ready.push(depender);
			}
		}
	}
	if (ready.length !== components.length)
		throw new Error("Contract components contain a dependency cycle");

	const changed = new Map<number, ContractChange>();
	changes.forEach((change, family) => {
		if (change !== undefined) changed.set(family, change);
	});
	if (previous)
		for (let family = count; family < previous.answers.length; family++)
			changed.set(family, changesOf(previous.answers[family], undefined)!);
	if (work) observe({ ...work, functionsChanged: changed.size });
	return { answers, groups, changed };
}
