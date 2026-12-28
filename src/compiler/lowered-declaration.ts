import { POSITION_LIMIT, PositionName } from "./abi.ts";
import type { SourceOrigin } from "./abi.ts";
import { checksAnswers, FamilyAnalysis, OptionalRevisits } from "./analysis.ts";
import type {
	FamilyReconstruction,
	FamilySummary,
	ImportRecord,
	UseAt,
} from "./analyzed-module.ts";
import { inlineCallbacks } from "./callback-loops.ts";
import type { CallbackPositions, WithCallbacks } from "./callback-loops.ts";
import { describeCalls } from "./calls.ts";
import type { CallSites, DeclaredFamily, FamilyCalls } from "./calls.ts";
import {
	checkCaptureKinds,
	layOutContextKinds,
	layOutVectors,
	observeCopyKinds,
	shareVectors,
} from "./capture-vectors.ts";
import { growthLimit } from "./code-size.ts";
import type { Growth } from "./code-size.ts";
import { checkFamilyContract, deriveFamilyContract } from "./contracts.ts";
import type { FamilyContract } from "./contracts.ts";
import { copyableBody } from "./copies.ts";
import { COMMONJS_WRAPPER, ENTRY_LAUNCHER, familySymbol, MODULE_BODY } from "./graph.ts";
import type { ModuleRole } from "./graph.ts";
import {
	canonicalBytes,
	familyIr,
	FamilyFlag,
	GlobalRead,
	hasFamilyFlag,
	hasLoop,
	isDeclaredCell,
	mayThrow,
	namedKind,
	Op,
	READ_CONTEXT,
	positionRow,
	sourceOffsetOf,
	visitClosures,
} from "./ir.ts";
import type { FamilyIr, PositionTable } from "./ir.ts";
import { languageMembers } from "./language-members.ts";
import type { LimitsProfile } from "./limits.ts";
import { GLOBAL_OBJECT } from "./member-installers.ts";
import type { OpenedFamily } from "./module-outline.ts";
import {
	canonicalHostSpecifier,
	HOST_IMPORTS,
	hostImportKey,
	hostImportSlot,
	NODE_HOST_NAMESPACE,
} from "./node-host.ts";
import { optimize } from "./optimize.ts";
import { RUNTIME } from "./runtime-operations.ts";
import { describeFlow, positionOf } from "./value-flow.ts";
import type { DescribedFlow, NamedUse, ValueFlow } from "./value-flow.ts";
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
	readonly mutablePrimordials: boolean;
	readonly digest: ((bytes: Uint8Array) => string) | undefined;
	readonly hostInitializers: ReadonlySet<string>;
	readonly imports: ReadonlyArray<Pick<ImportRecord, "require">>;
	readonly lateTables: ReadonlySet<string>;
	readonly optionalInitializer: boolean;
	readonly initializesImports: boolean;
	readonly moduleCells: number;
}

/** A family summary before the outline places it in the file. */
export type LoweredSummary = Omit<FamilySummary, "origin">;

export interface OptimizedFamily {
	readonly ir: FamilyIr;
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
	const result = shareVectors(optimize(ir, { revisits }));
	lap?.("optimize");
	if (result !== ir) {
		FamilyAnalysis.verify(result);
		lap?.("verify");
	}
	const growth = growthLimit(ir, limits);
	const callbackGrowth =
		ir.closures.length === 0 || hasLoop(ir) ? growth : growthLimit(ir, limits, true);
	lap?.("optimize");
	return { ir: result, revisits: revisits.left, growth, callbackGrowth };
}

const NO_FLOW: DescribedFlow = { flow: undefined, global: [], intl: [], methods: [] };
const POSITION_KINDS = Object.values(PositionName);
const NO_CALLBACK_POSITIONS: CallbackPositions = new Map();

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
	const created = new Set<string>();
	const reachable = [unit.name];
	for (const family of reachable) {
		const ir = optimized.get(family)!;
		visitClosures(ir, (index) => {
			const child = ir.closures[ir.a[index]!]!;
			if (created.has(child)) return;
			created.add(child);
			reachable.push(child);
		});
	}

	// A closure comes after the function that makes it, and may itself take the body of a
	// callback before it goes into that function.
	const callbacks = new Map<string, CallbackPositions>();
	const callbackInputs = new Map<string, ReadonlyArray<string>>();
	for (const name of [...reachable].reverse()) {
		let read: Set<string> | undefined;
		const inlined = inlineCallbacks(
			optimized.get(name)!,
			(family) => {
				const ir = optimized.get(family);
				if (ir === undefined) return undefined;
				if (recordsReconstruction) (read ??= new Set()).add(family);
				return { ir, callbacks: callbacks.get(family) ?? NO_CALLBACK_POSITIONS };
			},
			{
				callback: limits.callback,
				// A function that runs a callback itself has the loop of the method.
				growth: local.get(name)!.callbackGrowth,
				revisits: optional.get(name)!,
			},
		);
		if (inlined === undefined) continue;
		callbacks.set(name, inlined.callbacks);
		if (read !== undefined) callbackInputs.set(name, [...read]);
		growth.set(name, inlined.growth);
		lap?.("optimize");
		FamilyAnalysis.verify(inlined.ir);
		lap?.("verify");
		optimized.set(name, inlined.ir);
	}
	const beforeVectors = recordsReconstruction ? new Map(optimized) : undefined;
	const ownerOf = (name: string) => unit.families.get(name)!.owner;
	for (const name of reachable) layOutVectors(name, optimized);
	// A maker can store what it read from a cell, so the vectors take their kinds again once
	// the cells have theirs.
	if (layOutContextKinds(optimized, reachable, ownerOf))
		for (const name of reachable) layOutVectors(name, optimized);
	if (checksAnswers()) checkCaptureKinds(optimized, reachable, ownerOf);
	observeCopyKinds(optimized, reachable);
	lap?.("optimize");

	const kept = new Map<string, DeclaredFamily>();
	for (const [name, { owner }] of unit.families) {
		const ir = optimized.get(name)!;
		if (ir.kind === "closure" && !created.has(name)) continue;
		kept.set(name, { ir, owner, revisits: optional.get(name)! });
	}
	const described = describesCalls ? describeCalls(kept) : undefined;
	lap?.("calls");
	const place = (position: number) =>
		relativePosition(lineStarts, unit.origin, sourceOffsetOf(position));
	// What a program does with the global object and `Intl` selects its installers. A
	// running program has them already.
	const objects = runtimeSource ? NO_FLOW : describeFlow(kept, place, mutablePrimordials);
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
		const table = positionTable(ir, unit, family, inputs, callbacks.get(name));
		positions.set(name, table);
		lap?.("positions");
		const calls = described?.get(name);
		if (calls !== undefined) callSites.set(name, calls.sites);
		const copy = copyableBody(
			ir,
			table,
			(family) => familySymbol(id, role, family),
			limits.copy,
		);
		lap?.("copies");
		const uses = {
			global: objects.global.filter(({ family }) => family === name),
			intl: objects.intl.filter(({ family }) => family === name),
			methods: objects.methods.filter(({ family }) => family === name),
			place,
			flow: name === standing ? objects.flow : undefined,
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
			copy === undefined ? calls?.calls : { ...calls?.calls, copy },
			contract,
			sites,
			left,
			uses,
			inputs,
		);
		if (
			beforeVectors !== undefined ||
			(digest !== undefined && ir.contextKinds !== undefined)
		)
			summary.reconstruction = reconstructionOf(
				ir,
				beforeVectors?.get(name) ?? family.ir,
				left.revisits,
				sites,
				callbackInputs.get(name),
				uses,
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
	callbacks: ReadonlyArray<string> | undefined,
	uses: ObjectUses,
): FamilyReconstruction {
	const captures: Array<number> = [];
	if (
		(ir.b !== before.b || ir.c !== before.c) &&
		hasFamilyFlag(ir, FamilyFlag.captureReads)
	)
		for (let index = 0; index < ir.length; index++)
			if (
				ir.op[index] === Op.CaptureRead &&
				(ir.b[index] !== before.b[index] || ir.c[index] !== before.c[index])
			)
				captures.push(index, ir.b[index]!, ir.c[index]!);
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
		callbacks,
		captures: orNone(captures),
		contextKinds: ir.contextKinds === undefined ? undefined : [...ir.contextKinds],
		vectors: orNone(vectors),
		global: orNone(uses.global),
		intl: orNone(uses.intl),
		methods: orNone(uses.methods),
	};
}

/** The recorded callback inputs are closed under callbacks, without the other closures of a maker. */
export function reconstructionInputs(
	name: string,
	summaries: ReadonlyMap<string, LoweredSummary>,
) {
	const pending = new Set([name]);
	const needed = new Set<string>();
	const children = new Map<string, Set<string>>();
	for (const body of pending) {
		for (const child of summaries.get(body)?.reconstruction?.callbacks ?? [])
			pending.add(child);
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
	const bodies = new Map<string, WithCallbacks & { readonly growth: Growth }>();
	// The walk joins children before makers, as callback bodies may themselves inline a child.
	const local = unit.local?.();
	for (const [family, own] of local ?? [])
		if (summaries.get(family)?.reconstruction?.callbacks === undefined)
			bodies.set(family, {
				ir: own.ir,
				callbacks: NO_CALLBACK_POSITIONS,
				growth: own.growth,
			});
	for (const family of unit.families.keys()) {
		if (bodies.has(family)) continue;
		const recorded = summaries.get(family)?.reconstruction?.callbacks;
		if (recorded === undefined) continue;
		const own = local?.get(family);
		if (own === undefined || recorded.some((child) => !bodies.has(child))) continue;
		const result = inlineCallbacks(own.ir, (child) => bodies.get(child), {
			callback: inputs.limits.callback,
			growth: own.callbackGrowth,
			revisits: new OptionalRevisits(own.revisits),
		});
		if (result !== undefined) bodies.set(family, result);
	}
	const body = bodies.get(name);
	if (body === undefined) return undefined;
	const ir = reconstructVectors(body.ir, reconstruction);
	if (ir === undefined) return undefined;
	const positions = positionTable(ir, unit, family, inputs, body.callbacks);
	const copy = copyableBody(
		ir,
		positions,
		(family) => familySymbol(inputs.id, inputs.role, family),
		inputs.limits.copy,
	);
	let calls = expected.calls;
	if (copy !== undefined || calls?.copy !== undefined) calls = { ...calls, copy };
	const callSites = reconstruction.sites ?? [];
	const place = (position: number) =>
		relativePosition(inputs.lineStarts, unit.origin, sourceOffsetOf(position));
	const left = { revisits: reconstruction.revisits, growth: body.growth };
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
		},
		inputs,
	);
	lap?.("summarize");
	const { reconstruction: _recorded, ...recorded } = expected;
	return JSON.stringify(summary) === JSON.stringify(recorded)
		? { ir, positions, callSites, ...left }
		: undefined;
}

function reconstructVectors(
	ir: FamilyIr,
	{ captures, contextKinds, vectors }: FamilyReconstruction,
): FamilyIr | undefined {
	if (captures === undefined && contextKinds === undefined && vectors === undefined)
		return ir;
	if (captures !== undefined && captures.length % 3 !== 0) return undefined;
	const b = captures === undefined ? ir.b : ir.b.slice();
	const c = captures === undefined ? ir.c : ir.c.slice();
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
			!Number.isInteger(kinds) ||
			kinds <= 0 ||
			kinds >= ANY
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
 * so the code reports none there.
 */
function positionTable(
	ir: FamilyIr,
	unit: LoweredDeclaration,
	{ initializers, names: spellings }: LoweredFamily,
	{ id, role, lineStarts }: OptimizeDeclarationInputs,
	callbacks: CallbackPositions | undefined,
): PositionTable {
	const offsets = positionsOf(ir.length + 1);
	let count = 0;
	let isSorted = true;
	const named: Array<Set<number> | undefined> = [];
	if (ir.entry >= unit.start && ir.entry < unit.end) offsets[count++] = ir.entry;
	for (let index = 0; index < ir.length; index++) {
		const offset = ir.position[index]!;
		const source = sourceOffsetOf(offset);
		if (mayThrow(ir.op[index]!) && source >= unit.start && source < unit.end) {
			if (count > 0 && offset < offsets[count - 1]!) isSorted = false;
			offsets[count++] = offset;
		}
		const kind = namedKind(ir, index);
		if (kind !== undefined) (named[kind] ??= new Set()).add(offset);
	}
	const kept: Array<number> = [];
	const rows: Array<number> = [];
	const names: Array<PositionTable["names"][number]> = [];
	const copied: Array<{ symbol: string; call: number }> = [];
	if (!isSorted) offsets.subarray(0, count).sort();
	let previous = -1;
	// The next position is mostly on the line of the one before.
	let at = 0;
	let lineStart = 0;
	let lineEnd = 0;
	for (let entry = 0; entry < count; entry++) {
		const position = offsets[entry]!;
		if (position === previous) continue;
		previous = position;
		const offset = sourceOffsetOf(position);
		if (offset < lineStart || offset >= lineEnd) {
			const located = locate(lineStarts, offset);
			at = located.line;
			lineStart = offset - located.column;
			lineEnd = lineStarts[at] ?? Infinity;
		}
		const line = at - unit.origin.line;
		const column = relativeColumn(unit.origin, line, offset - lineStart);
		if (line > POSITION_LIMIT || column > POSITION_LIMIT) continue;
		const initializer = initializers.findLast(
			({ start, end }) => offset >= start && offset < end,
		);
		const callback = callbacks?.get(position);
		// The runtime looks up what a callback calls in the callback's own table.
		if (callback === undefined) {
			for (const kind of POSITION_KINDS) {
				const text = named[kind]?.has(position) ? spellings[kind].get(offset) : undefined;
				if (text !== undefined) names.push({ row: kept.length, kind, text });
			}
		} else
			copied.push({
				symbol: familySymbol(id, role, callback.family),
				call: callback.call,
			});
		kept.push(position);
		rows.push(line, column | (initializer?.kind ?? 0));
	}
	const table = { offsets: new Int32Array(kept), rows: new Int32Array(rows), names };
	if (copied.length === 0) return table;
	return {
		...table,
		copied: copied.map(({ symbol, call }) => ({
			symbol,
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
		digest,
		hostInitializers,
		imports,
		lateTables,
		optionalInitializer,
		initializesImports,
		moduleCells,
	}: OptimizeDeclarationInputs,
): LoweredSummary {
	const reads: Array<FamilySummary["reads"][number]> = [];
	const closures: Array<string> = [];
	let members:
		| Map<
				string,
				{
					readonly specifier: string | null;
					readonly name: string;
					readonly fields: Set<string>;
				}
		  >
		| undefined;
	let importMeta = false;
	let createdRequires = false;
	const globals = new Map<string, { optional: boolean; at?: UseAt }>();
	const useGlobal = (
		name: string,
		optional: boolean,
		index = ir.length,
		why?: string,
	) => {
		const known = globals.get(name);
		if (known === undefined) globals.set(name, { optional, ...useAt(index, why) });
		else known.optional &&= optional;
	};
	const useAt = (index: number, why?: string): { at?: UseAt } => {
		if (index >= ir.length) return {};
		const position = positionOf(ir, index);
		if (position < 0) return {};
		const at = objects.place(position);
		return { at: why === undefined ? at : [...at, why] };
	};
	const seen = new Set<string>();
	if (ir.name === MODULE_BODY)
		for (const specifier of hostInitializers)
			useGlobal(
				hostImportKey(
					specifier,
					specifier.startsWith("maligator:") ? NODE_HOST_NAMESPACE : "default",
				),
				false,
			);
	if (ir.name === COMMONJS_WRAPPER) {
		for (const { require } of imports) {
			if (require === undefined) continue;
			const specifier = canonicalHostSpecifier(require);
			if (hostImportSlot(specifier, "default") >= 0)
				useGlobal(hostImportKey(specifier, "default"), false);
		}
	}
	const first = (key: string) => {
		if (seen.has(key)) return false;
		seen.add(key);
		return true;
	};
	for (let index = 0; index < ir.length; index++) {
		const op = ir.op[index]!;
		const a = ir.a[index]!;
		if (op === Op.ConstantRead && first(`read ${a}`)) {
			const { specifier, name, namespace, deferred, dynamic } = ir.constantRefs[a]!;
			if (dynamic) useGlobal("import.meta", false);
			if (first(JSON.stringify([specifier, name, namespace, deferred, dynamic])))
				reads.push({
					specifier,
					name,
					...(namespace ? { namespace } : {}),
					...(deferred ? { deferred } : {}),
					...(dynamic ? { dynamic } : {}),
				});
		} else if (op === Op.Closure && first(`closure ${a}`)) {
			closures.push(ir.closures[a]!);
		} else if (op === Op.GetNamed) {
			let specifier: string | null = null;
			let name: string;
			if (ir.op[a] === Op.ConstantRead) {
				const ref = ir.constantRefs[ir.a[a]!]!;
				if (ref.specifier === null || ref.namespace || ref.dynamic) continue;
				({ specifier, name } = ref);
			} else if (ir.op[a] === Op.ModuleRead) {
				name = ir.names[ir.b[a]!]!;
				if (!isDeclaredCell(ir.c[a]!) && !lateTables.has(name)) continue;
			} else continue;
			const key = `${specifier ?? ""}\t${name}`;
			members ??= new Map();
			let reads = members.get(key);
			if (reads === undefined)
				members.set(key, (reads = { specifier, name, fields: new Set() }));
			reads.fields.add(ir.names[ir.b[index]!]!);
		} else if (op === Op.Global) {
			// Uses of the global object itself are followed to its members below.
			if (ir.names[a] !== GLOBAL_OBJECT)
				useGlobal(ir.names[a]!, ir.b[index] === GlobalRead.typeof, index);
		} else if (op === Op.SetGlobal) {
			useGlobal(ir.names[a]!, false, index);
		} else if (op === Op.Runtime && RUNTIME[a]?.name === "attachCreatedRequire") {
			createdRequires = true;
		} else if (op === Op.Runtime && RUNTIME[a]?.name === "importMeta") {
			importMeta = true;
			useGlobal("import.meta", false, index);
		} else if (
			op === Op.Runtime &&
			(RUNTIME[a]?.name === "importRegisteredModule" ||
				RUNTIME[a]?.name === "importModuleRequest")
		) {
			useGlobal("import.meta", false, index);
			// The request finds a built-in only among those the program installs.
			const source = ir.operands[ir.b[index]!]!;
			if (ir.op[source] === Op.String) {
				const specifier = canonicalHostSpecifier(ir.names[ir.a[source]!]!);
				if (hostImportSlot(specifier, NODE_HOST_NAMESPACE) >= 0)
					useGlobal(hostImportKey(specifier, NODE_HOST_NAMESPACE), false, index);
			}
		} else if (op === Op.Runtime && RUNTIME[a]?.name === "jsonModule") {
			useGlobal("JSON", false, index);
		} else if (op === Op.Runtime && RUNTIME[a]?.name === "newDisposeCapability") {
			// Declarations use the stack's GC hooks even without a constructor read.
			useGlobal("DisposableStack", false, index);
		} else if (
			op === Op.Runtime &&
			(RUNTIME[a]?.name === "regexpLiteral" || RUNTIME[a]?.name === "regexpShared")
		) {
			useGlobal("RegExp", false, index);
		} else if (op === Op.MathCall) {
			useGlobal("Math", false, index);
		} else if (op === Op.Runtime && RUNTIME[a]?.name === "bigintLiteral") {
			// The literal needs the BigInt implementation even without a global read.
			useGlobal("BigInt", false, index);
		} else if (op === Op.Runtime && RUNTIME[a]?.name === "assetHandle") {
			useGlobal("maligator:assets", false, index);
		} else if (op === Op.Runtime && RUNTIME[a]?.name === "hostRead") {
			const slot = ir.operands[ir.b[index]!]!;
			const entry = HOST_IMPORTS[ir.constants[ir.a[slot]!]!]!;
			useGlobal(hostImportKey(entry.specifier, entry.imported), false, index);
		}
	}
	// The program may test for any of these before it uses them, so none is required.
	for (const { name, index, why } of objects.global)
		useGlobal(name ?? GLOBAL_OBJECT, true, index, why);
	return {
		name: ir.name,
		...(importMeta ? { importMeta: true as const } : {}),
		// The loader of a file read at run time passes a `require` of its own.
		...(ir.name === COMMONJS_WRAPPER && !loaded ? { requires: true as const } : {}),
		...(createdRequires ? { createdRequires: true as const } : {}),
		symbol: familySymbol(id, role, ir.name),
		kind: ir.kind,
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
				codeInputs(
					ir,
					positions,
					callSites,
					left,
					ir.kind === "module" ? moduleCells : 0,
				),
			) ?? "",
		declaration,
		...(contract === undefined ? {} : { contract }),
		reads,
		...(members === undefined
			? {}
			: {
					members: [...members.values()].map(({ specifier, name, fields }) => ({
						specifier,
						name,
						fields: [...fields].sort(),
					})),
				}),
		closures,
		globals: [...globals]
			.sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
			.map(([name, use]) => ({ name, ...use })),
		languageMembers: runtimeSource
			? []
			: languageMembers(ir, objects).map(({ name, index, why }) => ({
					name,
					...useAt(index, why),
				})),
		...(objects.flow === undefined ? {} : { flow: objects.flow }),
		...(calls === undefined ? {} : { calls }),
		operations: ir.length,
		blocks: ir.blocks,
	};
}
/** What a declaration does with the global object and `Intl`, as far as one family shows it. */
interface ObjectUses {
	readonly global: ReadonlyArray<NamedUse>;
	readonly intl: ReadonlyArray<NamedUse>;
	readonly methods: ReadonlyArray<NamedUse>;
	readonly flow: ValueFlow | undefined;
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
	for (let index = 0; index < ir.length; index++)
		if (mayThrow(ir.op[index]!)) words.push(positionRow(table, ir.position[index]!));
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
