import type { SourceOrigin } from "./abi.ts";
import type { AnalyzedModule, FamilySummary, ModuleShape } from "./analyzed-module.ts";
import type { CallSites } from "./calls.ts";
import type { Growth } from "./code-size.ts";
import { privateEntries, requestsWithin } from "./entries.ts";
import type { PrivateEntry } from "./entries.ts";
import { addEntry, calleesWithin } from "./facts.ts";
import { familySymbol } from "./graph.ts";
import type { FamilyIr, PositionTable } from "./ir.ts";
import type {
	LoweredDeclaration,
	LoweredSummary,
	OptimizeDeclarationInputs,
	optimizeDeclaration,
} from "./lowered-declaration.ts";

export type OptimizedDeclaration = ReturnType<typeof optimizeDeclaration>;

export interface ModuleOutlineUnit {
	readonly name: string;
	readonly identity: string;
	readonly origin: SourceOrigin;
	reused: ReadonlyArray<LoweredSummary> | undefined;
	optimized: OptimizedDeclaration | undefined;
}

export interface ModuleOutlineFinalization<Unit extends ModuleOutlineUnit> {
	readonly shape: ModuleShape;
	readonly text: string;
	readonly units: ReadonlyArray<Unit>;
	readonly inputs: OptimizeDeclarationInputs;
	readonly work: AnalyzedModule["work"];
	readonly requestCells: ReadonlyMap<string, number> | undefined;
	readonly contradicted: ReadonlyArray<string> | undefined;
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

/** Reuse the previous summaries without their positions or their caller-selected private entries. */
export function selectPendingDeclarations<Unit extends ModuleOutlineUnit>(
	units: ReadonlyArray<Unit>,
	previousSummaries: ReadonlyArray<FamilySummary> | undefined,
): Array<Unit> {
	const previous = new Map<string, Array<LoweredSummary>>();
	for (const { origin: _origin, ...summary } of previousSummaries ?? []) {
		if (summary.entry !== undefined) continue;
		const group = previous.get(summary.declaration);
		if (group) group.push(summary);
		else previous.set(summary.declaration, [summary]);
	}
	for (const unit of units) {
		const reused = previous.get(unit.identity);
		if (reused) unit.reused = reused;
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
		reproduce,
		lap,
	}: ModuleOutlineFinalization<Unit>,
	optimized: ReadonlyArray<OptimizedDeclaration>,
): AnalyzedModule {
	const { id, role, limits, digest } = inputs;
	const unitOf = new Map<string, Unit>();
	const entries = new Map<string, PrivateEntry>();
	/** The family that a family's own operations and positions are kept under. */
	const bodyOf = (name: string) => entries.get(name)?.family ?? name;
	const families: Array<FamilySummary> = [];
	let next = 0;
	for (const unit of units) {
		if (unit.reused === undefined) unit.optimized = optimized[next++]!;
		for (const summary of unit.optimized?.summaries ?? unit.reused!) {
			unitOf.set(summary.name, unit);
			families.push({ ...summary, origin: unit.origin });
		}
	}
	const outline = { ...shape, families };
	// A function can be called anything by its key, also what an entry of another one would be.
	const taken = new Set(
		families.flatMap(({ name }) => (/:(?:fields|numbers)/.test(name) ? [name] : [])),
	);
	const entryName = ({ family, fields, takes }: PrivateEntry) => {
		const first = `${family}:${fields.length > 0 || takes !== undefined ? "fields" : "numbers"}`;
		let name = first;
		for (let number = 2; taken.has(name); number++) name = `${first}#${number}`;
		return name;
	};
	const added = privateEntries(
		families,
		calleesWithin(outline),
		limits,
		(entry) => contradicted?.includes(familySymbol(id, role, entryName(entry))) === true,
	);
	const byName = new Map(
		added.length > 0 ? families.map((base) => [base.name, base]) : [],
	);
	for (const entry of added) {
		const base = byName.get(entry.family)!;
		const { calls, ...shared } = base;
		const name = entryName(entry);
		addEntry(outline, {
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
							entry.iterated,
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

	lap?.("summarize");
	return {
		outline,
		...(requestCells ? { requestCells } : {}),
		text,
		largestCopy: limits.copy,
		work,
		family,
		positions(name: string): PositionTable {
			family(name);
			return unitOf.get(name)!.optimized!.positions.get(bodyOf(name))!;
		},
		callSites(name: string): CallSites {
			family(name);
			return unitOf.get(name)!.optimized!.callSites.get(bodyOf(name)) ?? [];
		},
		revisits(name: string): number {
			family(name);
			return unitOf.get(name)!.optimized!.revisits.get(bodyOf(name))!;
		},
		growth(name: string): Growth {
			family(name);
			return unitOf.get(name)!.optimized!.growth.get(bodyOf(name))!;
		},
		entry(name: string): PrivateEntry | undefined {
			return entries.get(name);
		},
		origin(name: string): SourceOrigin {
			const unit = unitOf.get(name);
			if (!unit) throw new Error(`${id} has no family ${name}`);
			return unit.origin;
		},
	};

	function family(name: string): FamilyIr {
		const unit = unitOf.get(name);
		if (!unit) throw new Error(`${id} has no family ${name}`);
		if (unit.optimized === undefined) {
			const result = reproduce(unit);
			// The reused summaries chose this family's record key, so the body about to
			// be emitted must be the one they describe.
			if (JSON.stringify(result.summaries) !== JSON.stringify(unit.reused))
				throw new Error(
					`${id}: declaration ${unit.name} no longer lowers to the summaries recorded for it`,
				);
			unit.optimized = result;
		}
		return unit.optimized.lowered.get(bodyOf(name))!;
	}
}
