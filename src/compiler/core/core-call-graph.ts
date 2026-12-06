import type { CoreFunctionId } from "./core-ir.ts";

export const CORE_ANY_SCRIPT_AGGREGATE = -1 as const;
export type CoreCallGraphNode = CoreFunctionId | typeof CORE_ANY_SCRIPT_AGGREGATE;

export interface CoreCallGraphRow {
	readonly caller: CoreFunctionId;
	readonly exactTargets: ReadonlyArray<CoreFunctionId>;
	readonly wildcard: boolean;
}

export interface CoreCallGraphStatistics {
	readonly functions: number;
	readonly exactCallEdges: number;
	readonly wildcardCallers: number;
	readonly aggregateDependencies: number;
	readonly storedRows: number;
	readonly storedEntries: number;
}

const emptyTargets: ReadonlyArray<CoreFunctionId> = Object.freeze([]);

function normalizedTargets(
	targets: ReadonlyArray<CoreFunctionId>,
	previous: ReadonlyArray<CoreFunctionId> = emptyTargets,
): ReadonlyArray<CoreFunctionId> {
	if (sameNumbers(previous, targets)) return previous;
	if (targets.length === 0) return emptyTargets;
	for (let index = 1; index < targets.length; index++) {
		if (targets[index - 1]! < targets[index]!) continue;
		const normalized = Object.freeze(
			[...new Set(targets)].sort((left, right) => left - right),
		);
		return sameNumbers(previous, normalized) ? previous : normalized;
	}
	// A new row must remain owned even when the input is already canonical.
	return Object.freeze([...targets]);
}

function sameNumbers(left: ReadonlyArray<number>, right: ReadonlyArray<number>): boolean {
	return (
		left === right ||
		(left.length === right.length && left.every((value, index) => value === right[index]))
	);
}

export class CoreCallerCursor {
	#marks: Uint32Array;
	#epoch = 0;

	constructor(functionCapacity: number) {
		this.#marks = new Uint32Array(functionCapacity);
	}

	begin(functionCapacity: number): void {
		if (this.#marks.length < functionCapacity) {
			this.#marks = new Uint32Array(functionCapacity);
			this.#epoch = 1;
			return;
		}
		this.#epoch++;
		if (this.#epoch !== 0xffff_ffff) return;
		this.#marks.fill(0);
		this.#epoch = 1;
	}

	mark(functionId: CoreFunctionId): boolean {
		if (this.#marks[functionId] === this.#epoch) return false;
		this.#marks[functionId] = this.#epoch;
		return true;
	}
}

export class CoreCallGraph {
	readonly functions: ReadonlyArray<CoreFunctionId>;
	readonly wildcardCallers: ReadonlyArray<CoreFunctionId>;
	readonly changedNodes: ReadonlySet<CoreCallGraphNode>;
	readonly statistics: CoreCallGraphStatistics;
	readonly #exactOutgoing: ReadonlyMap<CoreFunctionId, ReadonlyArray<CoreFunctionId>>;
	readonly #exactCallers: ReadonlyMap<CoreFunctionId, ReadonlyArray<CoreFunctionId>>;
	readonly #wildcardCallerMarks: Uint8Array;

	constructor(
		functions: ReadonlyArray<CoreFunctionId>,
		exactOutgoing: ReadonlyMap<CoreFunctionId, ReadonlyArray<CoreFunctionId>>,
		exactCallers: ReadonlyMap<CoreFunctionId, ReadonlyArray<CoreFunctionId>>,
		wildcardCallers: ReadonlyArray<CoreFunctionId>,
		changedNodes: ReadonlySet<CoreCallGraphNode>,
	) {
		this.functions = Object.freeze([...functions]);
		this.#exactOutgoing = exactOutgoing;
		this.#exactCallers = exactCallers;
		this.wildcardCallers = Object.freeze([...wildcardCallers]);
		const functionCapacity = functions.reduce(
			(capacity, functionId) => Math.max(capacity, functionId + 1),
			0,
		);
		this.#wildcardCallerMarks = new Uint8Array(functionCapacity);
		for (const caller of wildcardCallers) this.#wildcardCallerMarks[caller] = 1;
		this.changedNodes = changedNodes;
		const exactCallEdges = [...exactOutgoing.values()].reduce(
			(total, row) => total + row.length,
			0,
		);
		this.statistics = Object.freeze({
			functions: functions.length,
			exactCallEdges,
			wildcardCallers: wildcardCallers.length,
			aggregateDependencies: wildcardCallers.length === 0 ? 0 : functions.length,
			storedRows:
				exactOutgoing.size + exactCallers.size + (wildcardCallers.length === 0 ? 0 : 1),
			storedEntries: functions.length * 2 + wildcardCallers.length + exactCallEdges * 2,
		});
	}

	hasAggregate(): boolean {
		return this.wildcardCallers.length > 0;
	}

	exactOutgoing(functionId: CoreFunctionId): ReadonlyArray<CoreFunctionId> {
		return this.#exactOutgoing.get(functionId) ?? emptyTargets;
	}

	exactCallers(functionId: CoreFunctionId): ReadonlyArray<CoreFunctionId> {
		return this.#exactCallers.get(functionId) ?? emptyTargets;
	}

	isWildcardCaller(functionId: CoreFunctionId): boolean {
		return this.#wildcardCallerMarks[functionId] === 1;
	}

	outgoingRows(): ReadonlyMap<CoreFunctionId, ReadonlyArray<CoreFunctionId>> {
		return this.#exactOutgoing;
	}

	callerRows(): ReadonlyMap<CoreFunctionId, ReadonlyArray<CoreFunctionId>> {
		return this.#exactCallers;
	}

	visitSuccessors(
		node: CoreCallGraphNode,
		visit: (node: CoreCallGraphNode) => void,
	): void {
		if (node === CORE_ANY_SCRIPT_AGGREGATE) {
			for (const functionId of this.functions) visit(functionId);
			return;
		}
		for (const callee of this.exactOutgoing(node)) visit(callee);
		if (this.isWildcardCaller(node)) visit(CORE_ANY_SCRIPT_AGGREGATE);
	}

	visitPredecessors(
		node: CoreCallGraphNode,
		visit: (node: CoreCallGraphNode) => void,
	): void {
		if (node === CORE_ANY_SCRIPT_AGGREGATE) {
			for (const caller of this.wildcardCallers) visit(caller);
			return;
		}
		for (const caller of this.exactCallers(node)) visit(caller);
		if (this.hasAggregate()) visit(CORE_ANY_SCRIPT_AGGREGATE);
	}

	visitLogicalCallers(
		functionId: CoreFunctionId,
		cursor: CoreCallerCursor,
		visit: (caller: CoreFunctionId) => void,
	): void {
		cursor.begin(this.#wildcardCallerMarks.length);
		for (const caller of this.exactCallers(functionId)) {
			if (cursor.mark(caller)) visit(caller);
		}
		for (const caller of this.wildcardCallers) {
			if (cursor.mark(caller)) visit(caller);
		}
	}
}

export function updateCoreCallGraph(
	previous: CoreCallGraph | undefined,
	functions: ReadonlyArray<CoreFunctionId>,
	rows: ReadonlyArray<CoreCallGraphRow>,
): CoreCallGraph {
	const outgoing = new Map<CoreFunctionId, ReadonlyArray<CoreFunctionId>>();
	const reverse = new Map<CoreFunctionId, Array<CoreFunctionId>>();
	const wildcardCallers: Array<CoreFunctionId> = [];
	for (const row of rows) {
		const targets = normalizedTargets(
			row.exactTargets,
			previous?.exactOutgoing(row.caller),
		);
		if (targets.length > 0) outgoing.set(row.caller, targets);
		for (const target of targets) {
			const callers = reverse.get(target) ?? [];
			callers.push(row.caller);
			reverse.set(target, callers);
		}
		if (row.wildcard) wildcardCallers.push(row.caller);
	}
	wildcardCallers.sort((left, right) => left - right);
	const exactCallers = new Map<CoreFunctionId, ReadonlyArray<CoreFunctionId>>();
	for (const [target, callers] of reverse) {
		exactCallers.set(target, normalizedTargets(callers, previous?.exactCallers(target)));
	}
	const changed = new Set<CoreCallGraphNode>();
	for (const functionId of functions) {
		if (
			!sameNumbers(
				previous?.exactOutgoing(functionId) ?? [],
				outgoing.get(functionId) ?? [],
			)
		) {
			changed.add(functionId);
		}
		if (
			!sameNumbers(
				previous?.exactCallers(functionId) ?? [],
				exactCallers.get(functionId) ?? [],
			)
		) {
			changed.add(functionId);
		}
	}
	if (
		!sameNumbers(previous?.wildcardCallers ?? [], wildcardCallers) ||
		!sameNumbers(previous?.functions ?? [], functions)
	) {
		changed.add(CORE_ANY_SCRIPT_AGGREGATE);
		for (const caller of previous?.wildcardCallers ?? []) changed.add(caller);
		for (const caller of wildcardCallers) changed.add(caller);
	}
	return new CoreCallGraph(
		functions,
		outgoing,
		exactCallers,
		wildcardCallers,
		Object.freeze(changed),
	);
}

function sortedInsert(row: Array<CoreFunctionId>, value: CoreFunctionId): void {
	let low = 0;
	let high = row.length;
	while (low < high) {
		const middle = (low + high) >>> 1;
		if (row[middle]! < value) low = middle + 1;
		else high = middle;
	}
	row.splice(low, 0, value);
}

function sortedRemove(row: Array<CoreFunctionId>, value: CoreFunctionId): void {
	let low = 0;
	let high = row.length;
	while (low < high) {
		const middle = (low + high) >>> 1;
		if (row[middle]! < value) low = middle + 1;
		else high = middle;
	}
	if (row[low] === value) row.splice(low, 1);
}

/**
 * Applies `rows` to `previous` and returns the graph that `updateCoreCallGraph` would build
 * from the complete row list, including the order of `changedNodes`. Every caller without a
 * row in `rows` must keep its previous row. Returns `undefined` when a caller disappeared or
 * `functions` is not ascending, where the patch cannot tell which rows the rebuild drops.
 */
export function patchCoreCallGraph(
	previous: CoreCallGraph,
	functions: ReadonlyArray<CoreFunctionId>,
	rows: ReadonlyArray<CoreCallGraphRow>,
): CoreCallGraph | undefined {
	let capacity = 0;
	for (const functionId of functions) capacity = Math.max(capacity, functionId + 1);
	for (const functionId of previous.functions)
		capacity = Math.max(capacity, functionId + 1);
	for (const row of rows) capacity = Math.max(capacity, row.caller + 1);
	const members = new Uint8Array(capacity);
	for (let index = 0; index < functions.length; index++) {
		if (index > 0 && functions[index - 1]! >= functions[index]!) return undefined;
		members[functions[index]!] = 1;
	}
	for (const functionId of previous.functions)
		if (members[functionId] === 0) return undefined;
	const sameFunctions = sameNumbers(previous.functions, functions);
	let outgoing: Map<CoreFunctionId, ReadonlyArray<CoreFunctionId>> | undefined;
	let callers: Map<CoreFunctionId, ReadonlyArray<CoreFunctionId>> | undefined;
	const editedCallers = new Map<CoreFunctionId, Array<CoreFunctionId>>();
	const candidates: Array<CoreFunctionId> = [];
	let wildcardChanged = false;
	for (const row of rows) {
		const prior = previous.exactOutgoing(row.caller);
		if (row.wildcard !== previous.isWildcardCaller(row.caller)) wildcardChanged = true;
		const targets = normalizedTargets(row.exactTargets, prior);
		if (targets === prior) continue;
		outgoing ??= new Map(previous.outgoingRows());
		if (targets.length > 0) outgoing.set(row.caller, targets);
		else outgoing.delete(row.caller);
		candidates.push(row.caller);
		let priorIndex = 0;
		let nextIndex = 0;
		while (priorIndex < prior.length || nextIndex < targets.length) {
			const removed = prior[priorIndex];
			const added = targets[nextIndex];
			if (removed !== undefined && (added === undefined || removed < added)) {
				priorIndex++;
				let edited = editedCallers.get(removed);
				if (edited === undefined) {
					edited = [...previous.exactCallers(removed)];
					editedCallers.set(removed, edited);
				}
				sortedRemove(edited, row.caller);
			} else if (added !== undefined && (removed === undefined || added < removed)) {
				nextIndex++;
				let edited = editedCallers.get(added);
				if (edited === undefined) {
					edited = [...previous.exactCallers(added)];
					editedCallers.set(added, edited);
				}
				sortedInsert(edited, row.caller);
			} else {
				priorIndex++;
				nextIndex++;
			}
		}
	}
	for (const [target, edited] of editedCallers) {
		const prior = previous.exactCallers(target);
		if (sameNumbers(prior, edited)) continue;
		callers ??= new Map(previous.callerRows());
		if (edited.length > 0) callers.set(target, Object.freeze(edited));
		else callers.delete(target);
		candidates.push(target);
	}
	let wildcardCallers = previous.wildcardCallers;
	if (wildcardChanged) {
		const marks = new Uint8Array(capacity);
		for (const caller of previous.wildcardCallers) marks[caller] = 1;
		for (const row of rows) marks[row.caller] = row.wildcard ? 1 : 0;
		const next: Array<CoreFunctionId> = [];
		for (let caller = 0; caller < marks.length; caller++)
			if (marks[caller] !== 0) next.push(caller as CoreFunctionId);
		wildcardCallers = next;
	}
	candidates.sort((left, right) => left - right);
	const changed = new Set<CoreCallGraphNode>();
	for (const node of candidates) if (members[node] === 1) changed.add(node);
	if (!sameNumbers(previous.wildcardCallers, wildcardCallers) || !sameFunctions) {
		changed.add(CORE_ANY_SCRIPT_AGGREGATE);
		for (const caller of previous.wildcardCallers) changed.add(caller);
		for (const caller of wildcardCallers) changed.add(caller);
	}
	return new CoreCallGraph(
		sameFunctions ? previous.functions : functions,
		outgoing ?? previous.outgoingRows(),
		callers ?? previous.callerRows(),
		wildcardCallers,
		Object.freeze(changed),
	);
}
