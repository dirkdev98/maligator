import type { SourceOrigin } from "./abi.ts";
import type {
	AnalyzedModule,
	FamilySummary,
	ModuleOutline,
	ModuleShape,
} from "./analyzed-module.ts";
import type { CallSites } from "./calls.ts";
import { growthWithLoop } from "./code-size.ts";
import type { Growth } from "./code-size.ts";
import { copySizes } from "./copies.ts";
import { privateEntries, requestsWithin } from "./entries.ts";
import type { PrivateEntry } from "./entries.ts";
import { familySymbol } from "./graph.ts";
import type { FamilyIr, PositionTable } from "./ir.ts";
import { absoluteOrigin, relativeOrigin } from "./lowered-declaration.ts";
import type {
	LoweredDeclaration,
	LoweredSummary,
	OptimizeDeclarationInputs,
	optimizeDeclaration,
} from "./lowered-declaration.ts";
import { viewOf } from "./program-index.ts";

export type OptimizedDeclaration = ReturnType<typeof optimizeDeclaration>;

export interface OpenedFamily {
	readonly ir: FamilyIr;
	readonly positions: PositionTable;
	readonly callSites: CallSites;
	readonly revisits: number;
	readonly growth: Growth;
}

export interface ModuleOutlineUnit {
	readonly name: string;
	readonly identity: string;
	readonly origin: SourceOrigin;
	reused: ReadonlyArray<LoweredSummary> | undefined;
	optimized: OptimizedDeclaration | undefined;
}

interface ModuleOutlineFinalization<Unit extends ModuleOutlineUnit> {
	readonly shape: ModuleShape;
	readonly text: string;
	readonly units: ReadonlyArray<Unit>;
	readonly inputs: OptimizeDeclarationInputs;
	readonly work: AnalyzedModule["work"];
	readonly requestCells: ReadonlyMap<string, number> | undefined;
	readonly contradicted: ReadonlyArray<string> | undefined;
	readonly reopen: (
		unit: Unit,
		name: string,
		expected: LoweredSummary,
		summaries: ReadonlyMap<string, LoweredSummary>,
	) => OpenedFamily | undefined;
	readonly reproduce: (unit: Unit) => OptimizedDeclaration;
	readonly lap: ((stage: string) => void) | undefined;
}

const encoder = new TextEncoder();

/** What the analysis of a module found for places in it, each by its offset. */
export interface ModuleSites {
	/** The cell of each tagged template, by where its text starts. */
	readonly templates: ReadonlyMap<number, { readonly slot: number }>;
	/** The path that each call of a `createRequire` gives its loader, if that is known. */
	readonly createdRequires: ReadonlyMap<number, string>;
	/** What each literal request asks for that has an alias. */
	readonly requests: ReadonlyMap<number, string>;
	/** The cell of `import.meta`. */
	readonly meta: { readonly slot: number } | undefined;
}

type SiteFact = readonly [position: number, ...fact: ReadonlyArray<number | string>];

/**
 * Gives what the sites in the spans of a declaration add to its identity, if it has any. An edit
 * elsewhere can change such an answer, while the text around the site stays as it is. Positions
 * count from the start of their span, as a declaration that only moved lowers to the same code.
 */
export function declarationSites({
	templates,
	createdRequires,
	requests,
	meta,
}: ModuleSites): (
	spans: ReadonlyArray<{ readonly start: number; readonly end: number }>,
	readsMeta: boolean,
) => ReadonlyArray<unknown> {
	const sites: ReadonlyArray<SiteFact> = [
		...Array.from(templates, ([position, { slot }]): SiteFact => [position, slot]),
		...Array.from(createdRequires, ([position, base]): SiteFact => [
			position,
			"require",
			base,
		]),
		...Array.from(requests, ([position, request]): SiteFact => [
			position,
			"request",
			request,
		]),
	].sort(([left], [right]) => left - right);
	return (spans, readsMeta) => {
		const found: Array<readonly [span: number, ...SiteFact]> = [];
		if (sites.length > 0)
			for (const [index, { start, end }] of spans.entries()) {
				let next = 0;
				for (let after = sites.length; next < after;) {
					const middle = (next + after) >>> 1;
					if (sites[middle]![0] < start) next = middle + 1;
					else after = middle;
				}
				for (; next < sites.length && sites[next]![0] < end; next++) {
					const [position, ...fact] = sites[next]!;
					found.push([index, position - start, ...fact]);
				}
			}
		const cell = readsMeta ? meta?.slot : undefined;
		return found.length === 0 && cell === undefined ? [] : [[cell ?? null, found]];
	};
}

/** Reuse previous summaries with origins relative to their declaration. */
export function selectPendingDeclarations<Unit extends ModuleOutlineUnit>(
	units: ReadonlyArray<Unit>,
	previousSummaries: ReadonlyArray<FamilySummary> | undefined,
): Array<Unit> {
	const previous = new Map<string, Array<FamilySummary>>();
	for (const summary of previousSummaries ?? []) {
		if (summary.entry !== undefined) continue;
		const group = previous.get(summary.declaration);
		if (group) group.push(summary);
		else previous.set(summary.declaration, [summary]);
	}
	for (const unit of units) {
		const reused = unit.identity === "" ? undefined : previous.get(unit.identity);
		const root = reused?.find(({ name }) => name === unit.name);
		if (root !== undefined)
			// Summaries are compared as JSON, so the keys come in the order of a new summary.
			unit.reused = reused!.map(({ origin, reconstruction, ...summary }) => ({
				...summary,
				relativeOrigin: relativeOrigin(origin, root.origin),
				...(reconstruction === undefined ? {} : { reconstruction }),
			}));
	}
	return units.filter((unit) => unit.reused === undefined);
}

export function describesCallsIn(
	runtimeSource: boolean,
	declarations: ReadonlyArray<LoweredDeclaration>,
): boolean {
	// A script without functions calls none whose description could change its code.
	return (
		!runtimeSource ||
		declarations.some(({ families }) =>
			[...families.values()].some(({ ir }) => ir.kind !== "module"),
		)
	);
}

/** Place every summary in the current revision, then resolve private entries across the module. */
export function finalizeModuleOutline<Unit extends ModuleOutlineUnit>(
	{
		shape,
		text,
		units,
		inputs,
		work,
		requestCells,
		contradicted,
		reopen,
		reproduce,
		lap,
	}: ModuleOutlineFinalization<Unit>,
	optimized: ReadonlyArray<OptimizedDeclaration>,
): AnalyzedModule {
	const { id, role, limits, digest } = inputs;
	const unitOf = new Map<string, Unit>();
	const entries = new Map<string, PrivateEntry>();
	const opened = new Map<string, OpenedFamily>();
	const summaries = new Map<string, LoweredSummary>();
	/** The family that a family's own operations and positions are kept under. */
	const bodyOf = (name: string) => entries.get(name)?.family ?? name;
	const families: Array<FamilySummary> = [];
	let next = 0;
	for (const unit of units) {
		if (unit.reused === undefined) unit.optimized = optimized[next++]!;
		for (const summary of unit.optimized?.summaries ?? unit.reused!) {
			unitOf.set(summary.name, unit);
			if (unit.reused !== undefined) summaries.set(summary.name, summary);
			const { relativeOrigin, ...placed } = summary;
			families.push({ ...placed, origin: absoluteOrigin(relativeOrigin, unit.origin) });
		}
	}
	// An outline can't change once it has a view. So the choice of entries looks at one without
	// them, and the module gets another when there are any.
	const written: ModuleOutline = { ...shape, families };
	// A function can be called anything by its key, also what an entry of another one would be.
	const taken = new Set(
		families.flatMap(({ name }) =>
			/:(?:fields|numbers|iterator-next)/.test(name) ? [name] : [],
		),
	);
	const entryName = ({
		family,
		fields,
		takes,
		iteratorNext,
		kindVersion,
	}: PrivateEntry) => {
		const suffix = iteratorNext
			? "iterator-next"
			: fields.length > 0 || takes !== undefined
				? "fields"
				: kindVersion
					? "number-kinds"
					: "numbers";
		const first = `${family}:${suffix}`;
		let name = first;
		for (let number = 2; taken.has(name); number++) name = `${first}#${number}`;
		return name;
	};
	const added = privateEntries(
		families,
		viewOf(written),
		limits,
		(entry) => contradicted?.includes(familySymbol(id, role, entryName(entry))) === true,
	);
	const entryFamilies: Array<FamilySummary> = [];
	for (const entry of added) {
		const base = viewOf(written).families.get(entry.family)!;
		// Its function tells what the values do that they share.
		const {
			calls,
			contract: _contract,
			flow: _flow,
			reconstruction: _reconstruction,
			...shared
		} = base;
		const name = entryName(entry);
		entryFamilies.push({
			...shared,
			name,
			symbol: familySymbol(id, role, name),
			exported: false,
			body:
				digest?.(
					encoder.encode(
						JSON.stringify([
							base.body,
							entry.fields,
							entry.signature,
							entry.takes,
							entry.kinds,
							entry.whole,
							entry.partial,
							entry.split,
							entry.iterated,
							entry.kindVersion,
							entry.iteratorNext,
						]),
					),
				) ?? "",
			...(calls?.requests === undefined
				? {}
				: { calls: { requests: requestsWithin(calls, entry) } }),
			entry,
		});
		unitOf.set(name, unitOf.get(base.name)!);
		entries.set(name, entry);
	}
	const outline: ModuleOutline =
		added.length === 0
			? written
			: { ...shape, families: [...families, ...entryFamilies] };

	lap?.("summarize");
	return {
		outline,
		...(requestCells ? { requestCells } : {}),
		text,
		largestCopy: copySizes(limits),
		versionGrowth: limits.versions,
		work,
		family: (name) => family(name).ir,
		positions: (name) => family(name).positions,
		callSites: (name) => family(name).callSites,
		revisits: (name) => family(name).revisits,
		growth: (name) => family(name).growth,
		growthWithLoop: (name) => growthWithLoop(family(name).growth, limits),
		entry(name: string): PrivateEntry | undefined {
			return entries.get(name);
		},
		origin(name: string): SourceOrigin {
			const family = viewOf(outline).families.get(name);
			if (!family) throw new Error(`${id} has no family ${name}`);
			return family.origin;
		},
	};

	function family(name: string): OpenedFamily {
		const unit = unitOf.get(name);
		if (!unit) throw new Error(`${id} has no family ${name}`);
		const body = bodyOf(name);
		const held = opened.get(body);
		if (held !== undefined) return held;
		if (unit.optimized === undefined) {
			const family = reopen(unit, body, summaries.get(body)!, summaries);
			if (family !== undefined) {
				opened.set(body, family);
				return family;
			}
			const result = reproduce(unit);
			// The reused summaries chose this family's record key, so the body about to
			// be emitted must be the one they describe.
			if (JSON.stringify(result.summaries) !== JSON.stringify(unit.reused))
				throw new Error(
					`${id}: declaration ${unit.name} no longer lowers to the summaries recorded for it`,
				);
			unit.optimized = result;
		}
		const { lowered, positions, callSites, revisits, growth } = unit.optimized;
		const family = {
			ir: lowered.get(body)!,
			positions: positions.get(body)!,
			callSites: callSites.get(body) ?? [],
			revisits: revisits.get(body)!,
			growth: growth.get(body)!,
		};
		opened.set(body, family);
		return family;
	}
}
