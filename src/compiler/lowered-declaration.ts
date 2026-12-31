import { POSITION_LIMIT, PositionName } from "./abi.ts";
import type { SourceOrigin } from "./abi.ts";
import { checksAnswers, FamilyAnalysis, OptionalRevisits } from "./analysis.ts";
import type {
	FamilyReconstruction,
	FamilySummary,
	ImportRecord,
} from "./analyzed-module.ts";
import type { PlacedPosition, PlacedPositions, WithBodies } from "./body-writer.ts";
import { forwardCalls } from "./callee-identities.ts";
import { describeCalls } from "./calls.ts";
import type { CallSites, DeclaredFamily, FamilyCalls } from "./calls.ts";
import {
	checkCaptureKinds,
	layOutContextKinds,
	layOutVectors,
	observeCopyKinds,
	shareVectors,
} from "./capture-vectors.ts";
import { initializerCallbacks } from "./closed-commonjs-graph.ts";
import { growthLeft, growthLimit } from "./code-size.ts";
import type { Growth } from "./code-size.ts";
import { readConstantTables } from "./constant-tables.ts";
import { checkFamilyContract, deriveFamilyContract } from "./contracts.ts";
import type { FamilyContract } from "./contracts.ts";
import { copySizes, offeredBodies } from "./copies.ts";
import { FamilyUses } from "./family-uses.ts";
import {
	COMMONJS_WRAPPER,
	countedCells,
	ENTRY_LAUNCHER,
	familySymbol,
	MODULE_BODY,
} from "./graph.ts";
import type { ModuleRole } from "./graph.ts";
import {
	canonicalBytes,
	ClosureCall,
	compact,
	familyIr,
	hasLoop,
	mayThrow,
	namePosition,
	nameSites,
	NO_SOURCE,
	Op,
	PLACED_POSITIONS,
	positionRow,
	READ_CONTEXT,
	validContextFacts,
	toGraph,
	visitClosures,
} from "./ir.ts";
import type { FamilyIr, PositionTable } from "./ir.ts";
import { languageMembers } from "./language-members.ts";
import type { LimitsProfile } from "./limits.ts";
import { GLOBAL_OBJECT } from "./member-installers.ts";
import type { OpenedFamily } from "./module-outline.ts";
import {
	canonicalHostSpecifier,
	hostImportKey,
	hostImportSlot,
	NODE_HOST_NAMESPACE,
} from "./node-host.ts";
import { optimize } from "./optimize.ts";
import { applyOwnedText } from "./owned-context-text.ts";
import type { OwnedTextEdits } from "./owned-context-text.ts";
import { placeBodies, placeCalls, waitsForOthers } from "./placements.ts";
import type { PlacedFamily } from "./placements.ts";
import { describeFlow } from "./value-flow.ts";
import type { DescribedFlow, NamedUse, Placing, ValueFlow } from "./value-flow.ts";
import { ANY } from "./value-types.ts";

export interface LoweredFamily {
	readonly ir: FamilyIr;
	readonly owner: string | null;
	readonly exported: boolean;
	/** Initializer flags for half-open source ranges, with the last matching range winning. */
	readonly initializers: ReadonlyArray<{ start: number; end: number; kind: number }>;
	/**
	 * V8 diagnostic spellings by `PositionName` and source offset, undefined when ambiguous. What
	 * the code of a callback calls has its spelling in the family of that callback.
	 */
	readonly names: Readonly<Record<PositionKind, ReadonlyMap<number, string | undefined>>>;
}

/** All families lowered together, with the source coordinates and identity of their declaration. */
export interface LoweredDeclaration {
	/** The root family from which surviving closures are reached. */
	readonly name: string;
	readonly identity: string;
	readonly origin: SourceOrigin;
	/** The half-open range of the declaration in module UTF-16 offsets. */
	readonly start: number;
	readonly end: number;
	readonly families: ReadonlyMap<string, LoweredFamily>;
	/**
	 * What the optimizer made of the families on their own, as far as that isn't up to the consumer.
	 * The first call does the work that is left of it.
	 */
	readonly local?: () => ReadonlyMap<string, OptimizedFamily>;
}

type PositionKind = (typeof PositionName)[keyof typeof PositionName];

export interface OptimizeDeclarationInputs {
	readonly id: string;
	readonly role: ModuleRole;
	readonly lineStarts: Int32Array;
	readonly limits: LimitsProfile;
	readonly runtimeSource: boolean;
	/** Whether each summary carries the contract of its function. */
	readonly contracts: boolean;
	readonly loaded: boolean;
	readonly commonJS: boolean;
	readonly mutablePrimordials: boolean;
	/** Whether the module names a constructor of typed arrays. */
	readonly makesViews: boolean;
	/** The names that the module gives a getter, as `gettersIn` has them. */
	readonly getters: ReadonlyArray<string>;
	readonly digest: ((bytes: Uint8Array) => string) | undefined;
	readonly hostInitializers: ReadonlySet<string>;
	readonly imports: ReadonlyArray<Pick<ImportRecord, "require">>;
	readonly lateTables: ReadonlySet<string>;
	readonly optionalInitializer: boolean;
	readonly initializesImports: boolean;
	readonly moduleCells: number;
}

/** A family summary before the outline places its origin within the file. */
export type LoweredSummary = Omit<FamilySummary, "origin"> & {
	readonly relativeOrigin: SourceOrigin;
};

export function relativeOrigin(origin: SourceOrigin, base: SourceOrigin): SourceOrigin {
	const line = origin.line - base.line;
	return { line, column: line === 0 ? origin.column - base.column : origin.column };
}

export function absoluteOrigin(relative: SourceOrigin, base: SourceOrigin): SourceOrigin {
	return {
		line: relative.line + base.line,
		column: relative.line === 0 ? relative.column + base.column : relative.column,
	};
}

/** A closure can run code from before its entry, such as a field initializer. */
function familyOrigin(
	unit: LoweredDeclaration,
	family: LoweredFamily,
	lines: Int32Array,
): SourceOrigin {
	if (family.owner === null) return unit.origin;
	const { ir } = family;
	let first = ir.entry >= unit.start && ir.entry < unit.end ? ir.entry : unit.end;
	for (const place of ir.position)
		if (place >= unit.start && place < first) first = place;
	return first === unit.end ? unit.origin : locate(lines, first);
}

export interface OptimizedFamily {
	readonly ir: FamilyIr;
	/** Whether it is still to be optimized, since other functions may run in it. */
	readonly waits: boolean;
	readonly revisits: number;
	readonly growth: Growth;
	readonly callbackGrowth: Growth;
}

/** The verification and optimization that read one family and its limits alone. */
export function optimizeFamily(
	ir: FamilyIr,
	limits: LimitsProfile,
	lap?: (stage: string) => void,
): OptimizedFamily {
	FamilyAnalysis.verify(ir);
	lap?.("verify");
	const revisits = OptionalRevisits.of(ir, limits);
	const waits = waitsForOthers(ir);
	// A body can run in every function that is made with the vector of its own.
	const limit = growthLimit(ir, limits);
	const locally = waits ? ir : optimize(ir, { revisits });
	const forwarded = forwardCalls(locally, limit);
	const result = shareVectors(forwarded);
	lap?.("optimize");
	if (result !== ir) {
		FamilyAnalysis.verify(result);
		lap?.("verify");
	}
	const growth = growthLeft(limit, [[locally, forwarded]]);
	const callbackGrowth =
		ir.closures.length === 0 || hasLoop(ir)
			? growth
			: growthLeft(growthLimit(ir, limits, true), [[locally, forwarded]]);
	lap?.("optimize");
	return { ir: result, waits, revisits: revisits.left, growth, callbackGrowth };
}

const NO_FLOW: DescribedFlow = { flow: undefined, global: [], intl: [], methods: [] };
const POSITION_KINDS = Object.values(PositionName);

/** The first family, and those that it and the others make. */
function reachableFrom(
	first: string,
	families: ReadonlyMap<string, FamilyIr>,
): ReadonlySet<string> {
	const reachable = new Set([first]);
	for (const family of reachable) {
		const ir = families.get(family)!;
		visitClosures(ir, (site) => reachable.add(ir.closures[ir.a[site]!]!));
	}
	return reachable;
}

/**
 * A function that no code makes or calls any more, since it runs in others. A trace of those
 * still shows its name and reads its table, which come with its code.
 */
function withoutBody(ir: FamilyIr): FamilyIr {
	const graph = toGraph(ir);
	const nothing = graph.op.push(Op.Undefined) - 1;
	const leaves = graph.op.push(Op.Return) - 1;
	graph.a.push(0, nothing);
	graph.b.push(0, 0);
	graph.c.push(0, 0);
	graph.position.push(NO_SOURCE, NO_SOURCE);
	graph.blocks.splice(0, graph.blocks.length, [nothing, leaves]);
	graph.edges.splice(0, graph.edges.length, []);
	return compact(graph);
}

/** The source offset of a position, also of one in a body from another function. */
function offsetAt(position: number, placed: PlacedPositions = []): number {
	return position < PLACED_POSITIONS
		? position
		: placed[position - PLACED_POSITIONS]!.offset;
}

/**
 * Verifies, optimizes and describes the families of a declaration. Capture vectors
 * keep the bindings that surviving closures read. Call descriptions can be skipped
 * when compiling a runtime batch with no functions.
 */
export function optimizeDeclaration(
	unit: LoweredDeclaration,
	inputs: OptimizeDeclarationInputs,
	describesCalls: boolean,
	lap?: (stage: string) => void,
): {
	summaries: Array<LoweredSummary>;
	lowered: Map<string, FamilyIr>;
	positions: Map<string, PositionTable>;
	callSites: Map<string, CallSites>;
	revisits: Map<string, number>;
	growth: Map<string, Growth>;
} {
	const { id, role, limits, lineStarts, runtimeSource, mutablePrimordials, digest } =
		inputs;
	const recordsReconstruction = digest !== undefined && unit.families.size > 1;
	const optimized = new Map<string, FamilyIr>();
	const optional = new Map<string, OptionalRevisits>();
	const growth = new Map<string, Growth>();
	const local = new Map<string, OptimizedFamily>();
	const known = unit.local?.();
	for (const [name, { ir }] of unit.families) {
		const family = known?.get(name) ?? optimizeFamily(ir, limits, lap);
		local.set(name, family);
		optimized.set(name, family.ir);
		optional.set(name, new OptionalRevisits(family.revisits));
		growth.set(name, family.growth);
	}
	let reachable = reachableFrom(unit.name, optimized);
	let placed: ReadonlyMap<string, PlacedFamily> | undefined;
	/** What runs in other functions alone, as it was. */
	const inlined = new Map<string, FamilyIr>();
	if (reachable.size > 1 || local.get(unit.name)!.waits) {
		placed = placeBodies(
			new Map(
				Array.from(reachable, (name) => [
					name,
					{
						ir: optimized.get(name)!,
						waits: local.get(name)!.waits,
						owner: unit.families.get(name)!.owner,
						// A function that runs a callback itself has the loop of the method.
						growth: local.get(name)!.callbackGrowth,
						revisits: optional.get(name)!,
					},
				]),
			),
			limits,
		);
		lap?.("optimize");
		for (const [name, { ir, growth: left }] of placed) {
			// A placement that kept the same revision already has its local verification.
			if (ir !== optimized.get(name)) FamilyAnalysis.verify(ir);
			optimized.set(name, ir);
			if (left !== undefined) growth.set(name, left);
		}
		lap?.("verify");
	}
	if (placed !== undefined && placed.size > 0) {
		reachable = reachableFrom(unit.name, optimized);
		for (const name of reachable)
			for (const { family } of placed.get(name)?.placed ?? [])
				if (!reachable.has(family) && !inlined.has(family)) {
					inlined.set(family, optimized.get(family)!);
					optimized.set(family, withoutBody(optimized.get(family)!));
				}
	}
	// A table is short enough to run in a function that asks for one of its constants.
	for (const name of reachable)
		optimized.set(name, readConstantTables(optimized.get(name)!));
	const beforeVectors = recordsReconstruction ? new Map(optimized) : undefined;
	const ownerOf = (name: string) => unit.families.get(name)!.owner;
	for (const name of reachable) layOutVectors(name, optimized);
	// A maker can store what it read from a cell, so the vectors take their kinds again once
	// the cells have theirs.
	const makersFirst = [...reachable];
	const ownedText = new Map<string, OwnedTextEdits>();
	if (
		layOutContextKinds(
			optimized,
			makersFirst,
			ownerOf,
			inputs.runtimeSource ? undefined : ownedText,
		)
	)
		for (const name of reachable) layOutVectors(name, optimized);
	if (checksAnswers()) checkCaptureKinds(optimized, makersFirst, ownerOf);
	observeCopyKinds(optimized, makersFirst);
	for (const [family, edits] of ownedText) {
		const before = optimized.get(family)!;
		const after = applyOwnedText(before, edits);
		if (after === undefined) throw new Error(`${family}: invalid owned text accesses`);
		if (checksAnswers()) FamilyAnalysis.verify(after);
		FamilyAnalysis.revise(before, after, "values", [...edits.appends, ...edits.seals]);
		optimized.set(family, after);
	}
	lap?.("optimize");

	const kept = new Map<string, DeclaredFamily>();
	for (const [name, { owner }] of unit.families) {
		const ir = optimized.get(name)!;
		if (ir.kind === "closure" && !reachable.has(name) && !inlined.has(name)) continue;
		kept.set(name, { ir, owner, revisits: optional.get(name)! });
	}
	const described = describesCalls
		? describeCalls(kept, inputs.makesViews, inputs.getters)
		: undefined;
	lap?.("calls");
	const origins = new Map<string, SourceOrigin>();
	const originOf = (name: string): SourceOrigin => {
		let origin = origins.get(name);
		if (origin === undefined) {
			origin = familyOrigin(unit, unit.families.get(name)!, lineStarts);
			origins.set(name, origin);
		}
		return origin;
	};
	const placeOf: Placing = (position, family) =>
		relativePosition(
			lineStarts,
			originOf(family),
			offsetAt(position, placed?.get(family)?.placed),
		);
	// What a program does with the global object and `Intl` selects its installers. A
	// running program has them already.
	const objects = runtimeSource
		? NO_FLOW
		: describeFlow(kept, placeOf, mutablePrimordials);
	lap?.("flow");
	const [standing] = kept.keys();

	const summaries: Array<LoweredSummary> = [];
	const positions = new Map<string, PositionTable>();
	const callSites = new Map<string, CallSites>();
	for (const [name, family] of unit.families) {
		const { owner, exported } = family;
		const ir = optimized.get(name)!;
		if (!kept.has(name)) {
			// Optimization removed every creation site, so the family has nothing to emit.
			optimized.delete(name);
			continue;
		}
		// The trace of what runs in another function reads the names of its calls here.
		const table = positionTable(
			inlined.get(name) ?? ir,
			unit,
			family,
			inputs,
			originOf,
			inlined.has(name) ? undefined : placed?.get(name)?.placed,
		);
		positions.set(name, table);
		lap?.("positions");
		const calls = described?.get(name);
		if (calls !== undefined) callSites.set(name, calls.sites);
		const bodies = offeredBodies(
			ir,
			table,
			(family) => familySymbol(id, role, family),
			copySizes(limits),
			calls?.calls?.requests ?? [],
			calls?.sites ?? [],
			described?.passed.has(name) === true,
		);
		lap?.("copies");
		const uses = {
			global: objects.global.filter(({ family }) => family === name),
			intl: objects.intl.filter(({ family }) => family === name),
			methods: objects.methods.filter(({ family }) => family === name),
			place: (position: number) => placeOf(position, name),
			flow: name === standing ? objects.flow : undefined,
			commonJSExports: name === COMMONJS_WRAPPER ? objects.commonJSExports : undefined,
			requiredMembers: objects.requiredMembers?.get(name),
		};
		const sites = calls?.sites ?? [];
		const left = { revisits: optional.get(name)!.left, growth: growth.get(name)! };
		let contract: FamilyContract | undefined;
		if (inputs.contracts && !runtimeSource) {
			const analysis = FamilyAnalysis.begin(ir, "calls");
			try {
				const origins = described?.contractOrigins;
				contract = deriveFamilyContract(analysis, origins);
				if (checksAnswers()) {
					const issues = checkFamilyContract(analysis, contract, origins);
					if (issues.length !== 0)
						throw new Error(
							`Invalid contract for ${id}:${name}: ${JSON.stringify(issues)}`,
						);
				}
			} finally {
				analysis.handOver();
			}
			lap?.("contracts");
		}
		const summary: LoweredSummary & { reconstruction?: FamilyReconstruction } = summarize(
			ir,
			exported,
			owner,
			unit.identity,
			table,
			bodies.copy === undefined && bodies.runner === undefined
				? calls?.calls
				: { ...calls?.calls, ...bodies },
			contract,
			sites,
			left,
			uses,
			inputs,
			relativeOrigin(originOf(name), unit.origin),
		);
		if (
			beforeVectors !== undefined ||
			(digest !== undefined && (ir.contextKinds !== undefined || ownedText.has(name)))
		)
			summary.reconstruction = reconstructionOf(
				ir,
				beforeVectors?.get(name) ?? family.ir,
				left.revisits,
				sites,
				placed?.get(name),
				inlined.has(name),
				described?.passed.has(name) === true,
				uses,
				ownedText.get(name),
			);
		summaries.push(summary);
		lap?.("summarize");
	}
	return {
		summaries,
		lowered: optimized,
		positions,
		callSites,
		revisits: new Map([...kept].map(([name, { revisits }]) => [name, revisits.left])),
		growth,
	};
}

/** Stores inter-family answers that the finalized body alone cannot recover. */
function reconstructionOf(
	ir: FamilyIr,
	before: FamilyIr,
	revisits: number,
	sites: CallSites,
	placed: PlacedFamily | undefined,
	inlined: boolean,
	passed: boolean,
	uses: ObjectUses,
	ownedText: OwnedTextEdits | undefined,
): FamilyReconstruction {
	const captures: Array<number> = [];
	const closureCalls: Array<number> = [];
	if (ir.b !== before.b || ir.c !== before.c) {
		const { op, b, c, length } = ir;
		const { b: slots, c: kinds } = before;
		for (let index = 0; index < length; index++)
			if (
				op[index] === Op.CaptureRead &&
				(b[index] !== slots[index] || c[index] !== kinds[index])
			)
				captures.push(index, b[index]!, c[index]!);
			else if (op[index] === Op.Closure && c[index] === ClosureCall.environment)
				closureCalls.push(index);
	}
	const vectors: Array<NonNullable<FamilyReconstruction["vectors"]>[number]> = [];
	if (ir.vectors !== before.vectors)
		for (const [index, vector] of ir.vectors.entries()) {
			const from = before.vectors[index]!;
			if (from.length !== vector.length)
				vectors.push([index, vector.map((binding) => from.indexOf(binding))]);
		}
	const orNone = <Item>(items: ReadonlyArray<Item>) =>
		items.length === 0 ? undefined : items;
	return {
		revisits,
		sites: orNone(sites),
		placed: orNone(placed?.calls ?? []),
		growth: placed?.growth,
		inlined: inlined || undefined,
		passed: passed || undefined,
		reads: orNone(placed?.reads ?? []),
		captures: orNone(captures),
		closureCalls: orNone(closureCalls),
		contextKinds: ir.contextKinds === undefined ? undefined : [...ir.contextKinds],
		ownedText,
		vectors: orNone(vectors),
		global: orNone(uses.global),
		intl: orNone(uses.intl),
		methods: orNone(uses.methods),
	};
}

/** The families whose bodies run in one, and in those, without the others that a maker has. */
export function reconstructionInputs(
	name: string,
	summaries: ReadonlyMap<string, LoweredSummary>,
) {
	const pending = new Set([name]);
	const needed = new Set<string>();
	const children = new Map<string, Set<string>>();
	for (const body of pending) {
		for (const [, callee] of summaries.get(body)?.reconstruction?.placed ?? [])
			pending.add(callee);
		for (let family: string | null | undefined = body; family;) {
			if (needed.has(family)) break;
			needed.add(family);
			const owner: string | null | undefined = summaries.get(family)?.owner;
			if (owner) {
				let found = children.get(owner);
				if (found === undefined) children.set(owner, (found = new Set()));
				found.add(family);
			}
			family = owner;
		}
	}
	return { walk: needed, optimize: pending, children };
}

/** Recreates the body and checks the summary using the declaration's recorded cross-family facts. */
export function reconstructFamily(
	unit: LoweredDeclaration,
	inputs: OptimizeDeclarationInputs,
	expected: LoweredSummary,
	summaries: ReadonlyMap<string, LoweredSummary>,
	lap?: (stage: string) => void,
): OpenedFamily | undefined {
	const { name, reconstruction } = expected;
	const family = unit.families.get(name);
	if (family === undefined || reconstruction === undefined) return undefined;
	const local = unit.local?.();
	const bodies = new Map<string, WithBodies | undefined>();
	/** A family after the bodies of others were placed in it, those of their own first. */
	const bodyOf = (family: string): WithBodies | undefined => {
		if (bodies.has(family)) return bodies.get(family);
		const own = local?.get(family);
		const recorded = summaries.get(family)?.reconstruction;
		const calls = recorded?.placed;
		const reads = new Map(
			recorded?.reads?.map(([made, bindings]) => [made, new Set(bindings)]),
		);
		if (own === undefined || calls?.some(([, callee]) => bodyOf(callee) === undefined)) {
			bodies.set(family, undefined);
			return undefined;
		}
		const body =
			calls === undefined && !own.waits
				? { ir: own.ir, placed: [] }
				: placeCalls(own.ir, calls ?? [], {
						bodyOf: (callee) => bodyOf(callee)!,
						readsOf: (made) => reads.get(made)!,
						revisits: new OptionalRevisits(own.revisits),
					});
		bodies.set(family, body);
		return body;
	};
	const body = bodyOf(name);
	if (body === undefined) return undefined;
	const withVectors = reconstructVectors(
		reconstruction.inlined ? withoutBody(body.ir) : body.ir,
		reconstruction,
	);
	if (withVectors === undefined) return undefined;
	const ir =
		reconstruction.ownedText === undefined
			? withVectors
			: applyOwnedText(withVectors, reconstruction.ownedText);
	if (ir === undefined) return undefined;
	const originOf = (family: string) =>
		absoluteOrigin(summaries.get(family)!.relativeOrigin, unit.origin);
	const positions = positionTable(
		reconstruction.inlined ? body.ir : ir,
		unit,
		family,
		inputs,
		originOf,
		reconstruction.inlined ? undefined : body.placed,
	);
	const { copy, runner } = offeredBodies(
		ir,
		positions,
		(family) => familySymbol(inputs.id, inputs.role, family),
		copySizes(inputs.limits),
		expected.calls?.requests ?? [],
		reconstruction.sites ?? [],
		reconstruction.passed === true,
	);
	let calls = expected.calls;
	if ((copy ?? runner ?? calls?.copy ?? calls?.runner) !== undefined)
		calls = { ...calls, copy, runner };
	const callSites = reconstruction.sites ?? [];
	const place = (position: number) =>
		relativePosition(inputs.lineStarts, originOf(name), offsetAt(position, body.placed));
	const left = {
		revisits: reconstruction.revisits,
		growth: reconstruction.growth ?? local!.get(name)!.growth,
	};
	const summary = summarize(
		ir,
		family.exported,
		family.owner,
		unit.identity,
		positions,
		calls,
		expected.contract,
		callSites,
		left,
		{
			global: reconstruction.global ?? [],
			intl: reconstruction.intl ?? [],
			methods: reconstruction.methods ?? [],
			place,
			flow: expected.flow,
			commonJSExports: expected.commonJSExports,
			requiredMembers: expected.requiredMembers,
		},
		inputs,
		expected.relativeOrigin,
	);
	lap?.("summarize");
	const { reconstruction: _recorded, ...recorded } = expected;
	return JSON.stringify(summary) === JSON.stringify(recorded)
		? { ir, positions, callSites, ...left }
		: undefined;
}

function reconstructVectors(
	ir: FamilyIr,
	{ captures, closureCalls, contextKinds, vectors }: FamilyReconstruction,
): FamilyIr | undefined {
	if (
		captures === undefined &&
		closureCalls === undefined &&
		contextKinds === undefined &&
		vectors === undefined
	)
		return ir;
	if (captures !== undefined && captures.length % 3 !== 0) return undefined;
	const b = captures === undefined ? ir.b : ir.b.slice();
	const c = captures === undefined && closureCalls === undefined ? ir.c : ir.c.slice();
	const layout = ir.vectors.slice();
	for (let index = 0; index < (captures?.length ?? 0); index += 3) {
		const at = captures![index]!;
		const slot = captures![index + 1]!;
		const excluded = captures![index + 2]!;
		if (
			ir.op[at] !== Op.CaptureRead ||
			!Number.isInteger(slot) ||
			slot < 0 ||
			!Number.isInteger(excluded) ||
			excluded < 0 ||
			excluded >= ANY
		)
			return undefined;
		b[at] = slot;
		c[at] = excluded;
	}
	for (const at of closureCalls ?? []) {
		if (ir.op[at] !== Op.Closure) return undefined;
		c[at] = ClosureCall.environment;
	}
	for (const [index, retained] of vectors ?? []) {
		const vector = ir.vectors[index];
		if (vector === undefined || retained.some((slot) => vector[slot] === undefined))
			return undefined;
		layout[index] = retained.map((slot) => vector[slot]!);
	}
	const known = contextKinds === undefined ? undefined : new Map(contextKinds);
	for (const [site, kinds] of known ?? [])
		if (
			ir.op[site] !== Op.Runtime ||
			ir.a[site] !== READ_CONTEXT ||
			!validContextFacts(kinds)
		)
			return undefined;
	return familyIr({ ...ir, contextKinds: known }, { ...ir, b, c, vectors: layout }, ir);
}

let positionBuffer = new Int32Array(1024);

/** Room for `length` positions, until the next call. */
function positionsOf(length: number): Int32Array {
	if (length > positionBuffer.length) positionBuffer = new Int32Array(length * 2);
	return positionBuffer;
}

/**
 * The positions a family's code can report: where each operation that may throw
 * sits in its declaration. A position beyond what a table row holds is left out,
 * so the code reports none there. Without `placed`, so are those of the bodies placed in it:
 * code that is gone reports nothing, and the functions they name may be gone as well.
 */
function positionTable(
	ir: FamilyIr,
	unit: LoweredDeclaration,
	{ initializers, names: spellings }: LoweredFamily,
	{ id, role, lineStarts }: OptimizeDeclarationInputs,
	originOf: (family: string) => SourceOrigin,
	placed?: PlacedPositions,
): PositionTable {
	const offsets = positionsOf(ir.length + 1 + (placed?.length ?? 0));
	let count = 0;
	let isSorted = true;
	const named: Array<Set<number> | undefined> = [];
	if (ir.entry >= unit.start && ir.entry < unit.end) offsets[count++] = ir.entry;
	for (let index = 0; index < ir.length; index++) {
		const offset = ir.position[index]!;
		if (placed === undefined && offset >= PLACED_POSITIONS) continue;
		const source = offsetAt(offset, placed);
		if (mayThrow(ir.op[index]!) && source >= unit.start && source < unit.end) {
			if (count > 0 && offset < offsets[count - 1]!) isSorted = false;
			offsets[count++] = offset;
		}
		const names = nameSites(ir, index);
		for (let which = 0; which < names.length; which++) {
			const name = names[which]!;
			(named[name.kind] ??= new Set()).add(namePosition(ir, index, name));
		}
	}
	if (placed !== undefined && placed.length > 0) {
		// A trace goes on from a body to the call it took the place of, which is gone.
		const listed = new Set(offsets.subarray(0, count));
		for (const position of listed)
			if (position >= PLACED_POSITIONS)
				listed.add(placed[position - PLACED_POSITIONS]!.call);
		count = 0;
		for (const position of listed) offsets[count++] = position;
		isSorted = false;
	}
	const kept: Array<number> = [];
	const rows: Array<number> = [];
	const names: Array<PositionTable["names"][number]> = [];
	const copied: Array<PlacedPosition> = [];
	if (!isSorted) offsets.subarray(0, count).sort();
	let previous = -1;
	// The next position is mostly on the line of the one before.
	let at = 0;
	let lineStart = 0;
	let lineEnd = 0;
	const ownOrigin = originOf(ir.name);
	for (let entry = 0; entry < count; entry++) {
		const position = offsets[entry]!;
		if (position === previous) continue;
		previous = position;
		const offset = offsetAt(position, placed);
		if (offset < lineStart || offset >= lineEnd) {
			const located = locate(lineStarts, offset);
			at = located.line;
			lineStart = offset - located.column;
			lineEnd = lineStarts[at] ?? Infinity;
		}
		// Rebasing the rows must preserve the declaration's reporting limits.
		const fromDeclaration = at - unit.origin.line;
		if (
			fromDeclaration > POSITION_LIMIT ||
			relativeColumn(unit.origin, fromDeclaration, offset - lineStart) > POSITION_LIMIT
		)
			continue;
		const body =
			position < PLACED_POSITIONS ? undefined : placed![position - PLACED_POSITIONS]!;
		const origin = body === undefined ? ownOrigin : originOf(body.family);
		const line = at - origin.line;
		const column = relativeColumn(origin, line, offset - lineStart);
		// A function that an initializer calls is a frame of its own.
		const initializer =
			body === undefined
				? initializers.findLast(({ start, end }) => offset >= start && offset < end)
				: undefined;
		// The runtime looks up what a placed body calls in the table of its own function.
		if (body === undefined) {
			for (const kind of POSITION_KINDS) {
				const text = named[kind]?.has(position) ? spellings[kind].get(offset) : undefined;
				if (text !== undefined) names.push({ row: kept.length, kind, text });
			}
		} else copied.push(body);
		kept.push(position);
		rows.push(line, column | (initializer?.kind ?? 0));
	}
	const table = { offsets: new Int32Array(kept), rows: new Int32Array(rows), names };
	if (copied.length === 0) return table;
	const symbols = new Map<string, string>();
	const symbolOf = (family: string) => {
		let symbol = symbols.get(family);
		if (symbol === undefined)
			symbols.set(family, (symbol = familySymbol(id, role, family)));
		return symbol;
	};
	return {
		...table,
		copied: copied.map(({ family, call }) => ({
			symbol: symbolOf(family),
			caller: positionRow(table, call) + 1,
			constructs: false,
		})),
	};
}

function summarize(
	ir: FamilyIr,
	exported: boolean,
	owner: string | null,
	declaration: string,
	positions: PositionTable,
	calls: FamilyCalls | undefined,
	contract: FamilyContract | undefined,
	callSites: CallSites,
	left: OptionalWork,
	objects: ObjectUses,
	{
		id,
		role,
		runtimeSource,
		loaded,
		commonJS,
		digest,
		hostInitializers,
		imports,
		lateTables,
		optionalInitializer,
		initializesImports,
		moduleCells,
	}: OptimizeDeclarationInputs,
	relativeOrigin: SourceOrigin,
): LoweredSummary {
	const uses = new FamilyUses(ir, (offset) => objects.place(offset), lateTables);
	// A program that only requires a CommonJS module has its wrapper and no module body.
	if (ir.name === (commonJS ? COMMONJS_WRAPPER : MODULE_BODY))
		for (const specifier of hostInitializers) {
			const isOwn = specifier.startsWith("maligator:");
			const imported = isOwn ? NODE_HOST_NAMESPACE : "default";
			uses.useGlobal(hostImportKey(specifier, imported), false);
		}
	if (ir.name === COMMONJS_WRAPPER)
		for (const { require } of imports) {
			if (require === undefined) continue;
			const specifier = canonicalHostSpecifier(require);
			if (hostImportSlot(specifier, "default") >= 0)
				uses.useGlobal(hostImportKey(specifier, "default"), false);
		}
	uses.gather();
	// The program may test for any of these before it uses them, so none is required.
	for (const { name, index, why } of objects.global)
		uses.useGlobal(name ?? GLOBAL_OBJECT, true, index, why);
	const { reads, closures, members, globals } = uses;
	const callbacks =
		ir.name === COMMONJS_WRAPPER || ir.length > 512
			? initializerCallbacks(ir)
			: undefined;
	return {
		name: ir.name,
		...(uses.importMeta ? { importMeta: true as const } : {}),
		// The loader of a file read at run time passes a `require` of its own.
		...(ir.name === COMMONJS_WRAPPER && !loaded ? { requires: true as const } : {}),
		...(uses.createdRequires ? { createdRequires: true as const } : {}),
		symbol: familySymbol(id, role, ir.name),
		kind: ir.kind,
		...(ir.generator && !ir.async ? { syncGenerator: true as const } : {}),
		owner,
		exported,
		params: ir.params,
		...(ir.name === MODULE_BODY && optionalInitializer
			? { optionalInitializer: true }
			: {}),
		...(ir.name === ENTRY_LAUNCHER && initializesImports
			? { initializesImports: true }
			: {}),
		body:
			digest?.(
				codeInputs(ir, positions, callSites, left, countedCells(ir.name, moduleCells)),
			) ?? "",
		declaration,
		...(contract === undefined ? {} : { contract }),
		reads,
		...(members.size === 0
			? {}
			: {
					members: [...members.values()].map(({ specifier, name, fields, paths }) => ({
						specifier,
						name,
						fields: [...fields].sort(),
						...(paths === undefined ? {} : { paths: [...paths.values()] }),
					})),
				}),
		closures,
		...(callbacks === undefined ? {} : { initializerCallbacks: callbacks }),
		globals: [...globals]
			.sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
			.map(([name, use]) => ({ name, ...use })),
		languageMembers: runtimeSource
			? []
			: languageMembers(ir, objects).map(({ name, index, why }) => ({
					name,
					...uses.at(index, why),
				})),
		...(objects.flow === undefined ? {} : { flow: objects.flow }),
		...(objects.commonJSExports === undefined
			? {}
			: { commonJSExports: objects.commonJSExports }),
		...(objects.requiredMembers === undefined
			? {}
			: { requiredMembers: objects.requiredMembers }),
		...(calls === undefined ? {} : { calls }),
		operations: ir.length,
		blocks: ir.blocks,
		relativeOrigin,
	};
}

/** What a declaration does with the global object and `Intl`, as far as one family shows it. */
interface ObjectUses {
	readonly global: ReadonlyArray<NamedUse>;
	readonly intl: ReadonlyArray<NamedUse>;
	readonly methods: ReadonlyArray<NamedUse>;
	readonly flow: ValueFlow | undefined;
	readonly commonJSExports: FamilySummary["commonJSExports"];
	readonly requiredMembers: FamilySummary["requiredMembers"];
	place(offset: number): readonly [line: number, column: number];
}

/** What a family may still spend on optional work once its declaration is optimized. */
interface OptionalWork {
	readonly revisits: number;
	readonly growth: Growth;
}

/**
 * A family's canonical body together with its position table, the row each operation
 * that may throw reports, the operations of each described call, and the optional work it
 * has left, which together decide its code. The calls belong here because another family of
 * the declaration can change which of them ask for the same callee. What is left follows
 * from the family's size before optimization, which the body no longer shows.
 */
function codeInputs(
	ir: FamilyIr,
	table: PositionTable,
	callSites: CallSites,
	{ revisits, growth }: OptionalWork,
	moduleCells: number,
): Uint8Array {
	const { rows, names, copied = [] } = table;
	const words = [moduleCells, revisits, growth.operations, growth.bytes, rows.length];
	for (const row of rows) words.push(row);
	words.push(positionRow(table, ir.entry));
	const reported = words.push(0);
	let row = 0;
	for (let index = 0; index < ir.length; index++)
		if (mayThrow(ir.op[index]!)) {
			row = positionRow(table, ir.position[index]!, Math.max(0, row));
			words.push(row);
		}
	words[reported - 1] = words.length - reported;
	words.push(callSites.length);
	for (const sites of callSites) {
		words.push(sites.length);
		for (const site of sites) words.push(site);
	}
	const text: Array<string> = [];
	words.push(names.length);
	for (const { row, kind, text: name } of names) {
		words.push(row, kind);
		text.push(name);
	}
	words.push(copied.length);
	for (const { symbol, caller } of copied) {
		words.push(caller);
		text.push(symbol);
	}
	return canonicalBytes(ir, words, text);
}

/**
 * A source offset as a position table row: the lines after `origin`, then the
 * 1-based column, counted from the origin's column on the origin's own line.
 */
export function relativePosition(
	lines: Int32Array,
	origin: SourceOrigin,
	offset: number,
): [number, number] {
	const { line, column } = locate(lines, offset);
	const delta = line - origin.line;
	return [delta, relativeColumn(origin, delta, column)];
}

/** The column of `relativePosition`, for a 0-based one that is `delta` lines after the origin. */
function relativeColumn(origin: SourceOrigin, delta: number, column: number): number {
	return (delta === 0 ? column - origin.column : column) + 1;
}

/** The 1-based line and 0-based UTF-16 column of a source offset. */
export function locate(starts: Int32Array, offset: number): SourceOrigin {
	let low = 0;
	let high = starts.length;
	while (high - low > 1) {
		const middle = (low + high) >>> 1;
		if (starts[middle]! <= offset) low = middle;
		else high = middle;
	}
	return { line: low + 1, column: offset - starts[low]! };
}
