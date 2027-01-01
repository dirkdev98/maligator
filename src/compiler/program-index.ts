import type { CommonJSExportPrediction } from "./analyzed-module.ts";
import type { FamilySummary, ModuleOutline } from "./analyzed-module.ts";
import {
	EXPORTS,
	Gap,
	importOf,
	join,
	Root,
	rootOf,
	SEVERAL,
	stepOf,
	UNKNOWN_RESULT,
} from "./calls.ts";
import type {
	CallRequest,
	FamilyCalls,
	FamilyResult,
	Found,
	Origin,
	Step,
} from "./calls.ts";
import {
	changesImported,
	changesOwn,
	namesObject,
	objectNamed,
	propertyNamed,
} from "./constant-objects.ts";
import type { ConstantObject, ImportedChanges } from "./constant-objects.ts";
import { copyTerms } from "./copies.ts";
import {
	arraysName,
	asksExport,
	explicitExport,
	ExportMemo,
	exportShape,
	memberId,
	Question,
	resolveExport,
} from "./exports.ts";
import type { ExportScope, ReadKey } from "./exports.ts";
import { decodeConstant } from "./facts.ts";
import { fingerprint } from "./fingerprint.ts";
import { COMMONJS_WRAPPER } from "./graph.ts";
import { cellSlot } from "./ir.ts";
import { receivedLayout, solveLayouts } from "./layouts.ts";
import type { ExpectedLayout, Placement, SolvedLayouts } from "./layouts.ts";
import { moduleDataKey, moduleDataPrimitive } from "./module-data.ts";
import type { ProgramWork } from "./program-work.ts";
import { file } from "./value-flow.ts";
import type { Place as FlowPlace, FunctionFlow, Uses, ValueFlow } from "./value-flow.ts";
import {
	CONSTRUCTOR,
	constructorOf,
	NO_VIEW,
	returnedBy,
	solveViews,
} from "./view-places.ts";
import type { SolvedViews } from "./view-places.ts";
import { isPlaceOfModule } from "./views.ts";

/** What the declarations of a module store, for candidates that generated code checks. */
export interface ModuleStores {
	readonly slots: ReadonlyMap<number, { readonly value: Found; readonly exact: boolean }>;
	/** By the path to the member. */
	readonly members: ReadonlyMap<Origin, Found>;
	/** The `Gap` of a slot, a member or a result, by the path to it. */
	readonly gaps: ReadonlyMap<Origin, number>;
	readonly parents: ReadonlyMap<string, Origin>;
	readonly instances: ReadonlyMap<string, Found>;
	/** The functions that any object holds, by member name. */
	readonly methods: ReadonlyMap<string, Found>;
	/** What calls of a function give, by its name. */
	readonly returns: ReadonlyMap<string, Found>;
}

/** What a declaration of a module does with a value. */
export interface Seen {
	readonly module: string;
	readonly uses: Uses;
}

/**
 * What the declarations of a module do with values from elsewhere, for answers that nothing
 * checks at run time. Its stores keep the origins that `ModuleStores` leaves out because
 * nothing is known of them, so neither can stand in for the other.
 */
export interface ModuleFlow {
	readonly flows: ReadonlyArray<ValueFlow>;
	readonly functions: ReadonlyMap<string, FunctionFlow>;
	readonly reads: ReadonlyMap<FlowPlace, ReadonlyArray<Seen>>;
	readonly stores: ReadonlyMap<FlowPlace, ReadonlyArray<Origin>>;
	/** It can load what it requires by a name it computes. */
	readonly computesRequires: boolean;
}

/** Functions whose copies a family is expected to have. */
const MOST_COPIED = 16;

/**
 * What follows from one outline, whatever the program holds. All but the names of its
 * families is found by the first question about it, in any order, as each part is a pure
 * function of the outline.
 */
export class ModuleView {
	readonly outline: ModuleOutline;
	/** By name, in the order of the outline. */
	readonly families: ReadonlyMap<string, FamilySummary>;
	/** The private entries, by the function they belong to. */
	readonly entries: ReadonlyMap<string, FamilySummary>;
	readonly #bySymbol = new Map<string, FamilySummary>();
	readonly #resolver = new Resolver(LOCAL_SCOPE);
	readonly #callees = new WeakMap<CallRequest, string | null>();
	#stores: ModuleStores | undefined;
	#flow: ModuleFlow | undefined;
	#changed: ReadonlySet<string> | undefined;
	#views: SolvedViews<FamilySummary> | undefined;
	#storedNames: ReadonlySet<string> | undefined;
	#layouts: SolvedLayouts<FamilySummary> | undefined;
	#hasLayoutUses: boolean | undefined;
	#expectedLayouts: WeakMap<FamilySummary, ReadonlyArray<ExpectedLayout>> | undefined;

	constructor(outline: ModuleOutline) {
		const families = new Map<string, FamilySummary>();
		const entries = new Map<string, FamilySummary>();
		for (const family of outline.families) {
			families.set(family.name, family);
			this.#bySymbol.set(family.symbol, family);
			if (family.entry !== undefined) entries.set(family.entry.family, family);
		}
		this.outline = outline;
		this.families = families;
		this.entries = entries;
	}

	/** None for the symbol of a function that was left out because nothing reaches it. */
	familyWith(symbol: string): FamilySummary | undefined {
		return this.#bySymbol.get(symbol);
	}

	/** The function of this module that a request most likely reaches. */
	calleeOf(request: CallRequest): string | undefined {
		const known = this.#callees.get(request);
		if (known !== undefined) return known ?? undefined;
		const { callee, exact, certain } = request;
		const resolved = (
			exact || certain
				? this.#resolver.exactFunctionOf(this, callee[0]!)
				: this.#resolver.functionOf(this, callee)
		)?.family;
		this.#callees.set(request, resolved ?? null);
		return resolved;
	}

	/** The functions of this module that a request can reach, as far as names tell. */
	calleesOf(request: CallRequest): ReadonlyArray<string> {
		if (request.exact || request.certain) {
			const callee = this.calleeOf(request);
			return callee === undefined ? [] : [callee];
		}
		const pointedAt = this.#resolver.functionsOf(this, request.callee);
		return (
			pointedAt.length > 0 ? pointedAt : this.#resolver.methodsOf(this, request.callee)
		).map(({ family }) => family);
	}

	get stores(): ModuleStores {
		return this.#stores ?? this.#indexStores();
	}

	get flow(): ModuleFlow {
		return (this.#flow ??= flowOf(this.outline));
	}

	/** The constant objects that its own code may change, or lets out. */
	get changed(): ReadonlySet<string> {
		return (this.#changed ??= changesOwn(this.outline));
	}

	/** What the module tells of the typed arrays in the places of its functions. */
	get views(): SolvedViews<FamilySummary> {
		return (this.#views ??= solveViews(this.outline.families, (request) =>
			this.calleesOf(request),
		));
	}

	/**
	 * The kinds of typed arrays that a family can expect to take elements from, by place.
	 * Without a `resolver` for the program it says nothing of what other modules make.
	 */
	viewsOf(
		family: FamilySummary,
		resolver?: Resolver,
	): ReadonlyArray<readonly [place: string, kind: number]> {
		const expected = new Map<string, number>();
		const elsewhere =
			resolver === undefined
				? undefined
				: (place: string) => resolver.viewAt(this, place);
		for (const each of this.#copiedInto(family))
			if (each.calls?.views?.takes !== undefined)
				for (const [place, kind] of this.views.expected(each, elsewhere))
					if (each === family || isPlaceOfModule(place)) expected.set(place, kind);
		return [...expected];
	}

	/** Whether another module may tell what a family takes elements from. */
	asksViews(family: FamilySummary): boolean {
		return [...this.#copiedInto(family)].some(
			(each) => each.calls?.views?.takes !== undefined && this.views.asks(each),
		);
	}

	/** The names that the modules of a program are found by, for whoever looks for what has one. */
	get storedNames(): ReadonlySet<string> {
		return (this.#storedNames ??= new Set([
			...this.stores.methods.keys(),
			...this.views.members.map(arraysName),
		]));
	}

	/** A family with the functions of the module whose bodies its calls may take a copy of. */
	#copiedInto(family: FamilySummary): ReadonlySet<FamilySummary> {
		const copied = new Set([family]);
		for (const { calls } of copied)
			for (const request of calls?.requests ?? []) {
				if (request.kept === true || copied.size > MOST_COPIED) continue;
				const callee = this.families.get(this.calleeOf(request) ?? "");
				if ((callee?.calls?.copy ?? callee?.calls?.runner) !== undefined)
					copied.add(callee!);
			}
		return copied;
	}

	/**
	 * The objects that a family most likely gets, with where they have their fields. A copy of
	 * a function brings the values along that this one reads.
	 */
	layoutsOf(family: FamilySummary): ReadonlyArray<ExpectedLayout> {
		if (family.calls?.layouts?.uses === undefined && family.calls?.requests === undefined)
			return [];
		this.#hasLayoutUses ??= this.outline.families.some(
			({ calls }) => calls?.layouts?.uses !== undefined,
		);
		if (!this.#hasLayoutUses) return [];
		const finished = (this.#expectedLayouts ??= new WeakMap());
		const known = finished.get(family);
		if (known !== undefined) return known;
		const copied = this.#copiedInto(family);
		if (![...copied].some(({ calls }) => calls?.layouts?.uses !== undefined)) {
			const none: ReadonlyArray<ExpectedLayout> = [];
			finished.set(family, none);
			return none;
		}
		const expected = new Map<string, ExpectedLayout>();
		for (const each of copied)
			for (const found of this.layouts.expected(each)) {
				// Its own parameters aren't those of the function that copies it.
				const { place, layout } = found;
				const known =
					each === family || place === undefined || isPlaceOfModule(place)
						? found
						: { layout };
				expected.set(`${known.place ?? ""}\n${layout}`, known);
			}
		// A place without an order only keeps a layout away from what comes from there.
		const found = [...expected.values()];
		const layouts = found.some(({ layout }) => layout !== "") ? found : [];
		finished.set(family, layouts);
		return layouts;
	}

	/** What a caller that enters a family directly can tell it of its receiver. */
	receivedBy(name: string): string | undefined {
		const family = this.families.get(name);
		return family?.calls?.direct?.receiver === true
			? receivedLayout(this.layoutsOf(family))
			: undefined;
	}

	/** Where the objects that its families make have their fields. */
	get layouts(): SolvedLayouts<FamilySummary> {
		return (this.#layouts ??= solveLayouts(this.outline.families, {
			objectOf: (origins) => this.#resolver.objectOf(this, origins),
			functionOf: (origins) => this.#functionOf(origins),
			parentOf: (name) => {
				const parent = this.stores.parents.get(name);
				return parent === undefined ? undefined : this.#functionOf([parent]);
			},
			heldAt: (own, others) => this.#resolver.heldAt(this, own, others),
			idOf: (maker) => {
				const text = new TextEncoder().encode(`${this.outline.id}\n${maker}`);
				return fingerprint(text).split(":", 1)[0]!;
			},
		}));
	}

	/** The slots that the objects of a family keep, for the makers that keep any. */
	placementsOf(name: string): ReadonlyArray<Placement> | undefined {
		// Most families make no object, and only the first that does solves the module.
		const described = this.families.get(name)?.calls?.layouts;
		return described?.literals === undefined && described?.constructs !== true
			? undefined
			: this.layouts.placements.get(name);
	}

	#functionOf(origins: ReadonlyArray<Origin>): string | undefined {
		const found = this.#resolver.functionOf(this, origins);
		return found?.module === this ? found.family : undefined;
	}

	#indexStores(): ModuleStores {
		const { families } = this.outline;
		const slots = new Map<number, { value: Found; exact: boolean }>();
		const members = new Map<Origin, Found>();
		const gaps = new Map<Origin, number>();
		const addGap = (path: Origin, gap: number) =>
			gaps.set(path, (gaps.get(path) ?? 0) | gap);
		const farGaps: Array<readonly [from: Origin, next: Step, gap: number]> = [];
		const parents = new Map<string, Origin>();
		const instances = new Map<string, Found>();
		const methods = new Map<string, Found>();
		const returns = new Map<string, Found>();
		const evaluates = families.some(({ calls }) => calls?.evaluates === true);
		// Declarations of one module may store to the same place.
		const store = <Key>(map: Map<Key, Found>, key: Key, value: Found) =>
			map.set(key, join(map.get(key) ?? [], value));
		// `module.exports.read = read` names the object by the path to it, and `state.read = read`
		// by the variable that has it.
		const leadsOn = (object: Origin) =>
			rootOf(object) !== object || object.startsWith(Root.slot);
		const paths: Array<readonly [object: Origin, name: string, value: Found]> = [];
		for (const { calls } of families) {
			if (calls?.definitions === undefined) continue;
			for (const [slot, value, exact] of calls.definitions.slots) {
				const before = slots.get(slot);
				slots.set(slot, {
					value: join(before?.value ?? [], value),
					exact: exact && before === undefined && !evaluates,
				});
			}
			for (const member of calls.definitions.members) {
				const [object, name, value] = member;
				store(members, stepOf(object, `.${name}`), value);
				if (leadsOn(object)) paths.push(member);
			}
			for (const [from, gap, steps] of calls.definitions.gaps ?? []) {
				if (steps.length === 0) addGap(from, gap);
				for (const next of steps) {
					addGap(stepOf(from, next), gap);
					if (leadsOn(from)) farGaps.push([from, next, gap]);
				}
			}
			for (const [child, parent] of calls.definitions.parents) parents.set(child, parent);
			for (const [name, value] of calls.definitions.instances)
				store(instances, name, value);
			for (const [name, value] of calls.definitions.methods) store(methods, name, value);
			for (const [name, value] of calls.definitions.returns) returns.set(name, value);
		}
		const stores = { slots, members, gaps, parents, instances, methods, returns };
		// Following a path asks this view for the stores found so far.
		this.#stores = stores;
		for (const [object, name, value] of paths) {
			const place = this.#resolver.placeOf(this, object);
			if (place !== undefined && place !== object)
				store(members, stepOf(place, `.${name}`), value);
		}
		for (const [from, next, gap] of farGaps) {
			const place = this.#resolver.placeOf(this, from);
			if (place !== undefined && place !== from) addGap(stepOf(place, next), gap);
		}
		return stores;
	}
}

function flowOf(outline: ModuleOutline): ModuleFlow {
	const flows: Array<ValueFlow> = [];
	const functions = new Map<string, FunctionFlow>();
	const reads = new Map<FlowPlace, Array<Seen>>();
	const stores = new Map<FlowPlace, Array<Origin>>();
	for (const { flow } of outline.families) {
		if (flow === undefined) continue;
		flows.push(flow);
		for (const [name, described] of Object.entries(flow.functions ?? {}))
			functions.set(name, described);
		for (const [place, uses] of Object.entries(flow.reads ?? {}))
			file(reads, place, { module: outline.id, uses });
		for (const [place, found] of Object.entries(flow.stores ?? {}))
			for (const origin of found) file(stores, place, origin);
	}
	const computesRequires = flows.some(({ loads }) => loads !== undefined);
	return { flows, functions, reads, stores, computesRequires };
}

const views = new WeakMap<ModuleOutline, ModuleView>();

/**
 * The view of an outline, one per outline object. An outline never changes once it has a
 * view, and an edited module has another outline, so there is nothing to invalidate.
 */
export function viewOf(outline: ModuleOutline, work?: ProgramWork): ModuleView {
	let view = views.get(outline);
	if (view === undefined) {
		work?.indexed(outline.families.length);
		views.set(outline, (view = new ModuleView(outline)));
	}
	return view;
}

/** Where an index finds the modules of its program. */
export interface IndexScope extends Pick<ExportScope, "exportsOf" | "resolve" | "work"> {
	readonly outlineOf: (moduleId: string) => ModuleOutline | undefined;
	/** Every module of the program, in an order that follows from the program alone. */
	readonly evaluation: ReadonlyMap<string, number>;
}

/**
 * What the modules of one program say of each other, found once. It lives as long as the
 * solve that made it. An edited program gets another, so no answer outlives its graph.
 */
export class ProgramIndex {
	/** For whoever resolves something in the program, with the memo that all of them share. */
	readonly scope: IndexScope & { readonly memo: ExportMemo };
	readonly #changes = new Map<
		string,
		{
			readonly found: ImportedChanges;
			readonly asked: ReadonlyArray<readonly [moduleId: string, key: ReadKey]>;
		}
	>();
	#changed: ImportedChanges | undefined;
	#storing: ReadonlyMap<string, ReadonlyArray<string>> | undefined;

	/** `memo` can hold answers already when it is one for the exports of the same modules. */
	constructor(scope: IndexScope, memo: ExportMemo = new ExportMemo()) {
		this.scope = { ...scope, memo };
	}

	/** The view of a module that the program has. `work` counts it when nobody had it yet. */
	view(id: string, work?: ProgramWork): ModuleView | undefined {
		const outline = this.scope.outlineOf(id);
		return outline && viewOf(outline, work);
	}

	/**
	 * What a module may change of the constant objects of others. Each caller's `read` is told
	 * of every question that the answer rests on, also when it was found before.
	 */
	changesOf(id: string, read?: ExportScope["read"]): ImportedChanges {
		let changes = this.#changes.get(id);
		if (changes === undefined) {
			const asked: Array<readonly [moduleId: string, key: ReadKey]> = [];
			const outline = this.scope.outlineOf(id);
			const found: ImportedChanges =
				outline === undefined
					? new Map()
					: changesImported(
							{ ...this.scope, read: (module, key) => asked.push([module, key]) },
							outline,
						);
			this.#changes.set(id, (changes = { found, asked }));
		}
		if (read !== undefined) for (const [module, key] of changes.asked) read(module, key);
		return changes.found;
	}

	/** Whether a module that imports it may change a constant object, by the module that has it. */
	isChanged(id: string, name: string): boolean {
		this.#changed ??= this.#joinChanges();
		return namesObject(this.#changed, id, name);
	}

	/** The modules that have a name among their `storedNames`. */
	storing(name: string): ReadonlyArray<string> {
		this.#storing ??= this.#indexMembers();
		return this.#storing.get(name) ?? [];
	}

	#indexMembers(): ReadonlyMap<string, ReadonlyArray<string>> {
		const storing = new Map<string, Array<string>>();
		for (const id of [...this.scope.evaluation.keys()].sort())
			for (const name of this.view(id)?.storedNames ?? []) {
				const known = storing.get(name);
				if (known === undefined) storing.set(name, [id]);
				else known.push(id);
			}
		return storing;
	}

	/** What all modules may change, by the module that has the objects. */
	#joinChanges(): ImportedChanges {
		const joined = new Map<string, Set<string>>();
		for (const importer of this.scope.evaluation.keys())
			for (const [id, names] of this.changesOf(importer)) {
				const known = joined.get(id);
				if (known === undefined) joined.set(id, new Set(names));
				else for (const name of names) known.add(name);
			}
		return joined;
	}
}

/** Names the function of a module that a request most likely reaches, for `privateEntries`. */
export function calleesWithin(
	outline: ModuleOutline,
): (request: CallRequest) => string | undefined {
	const view = viewOf(outline);
	return (request) => view.calleeOf(request);
}

interface CommonJSExportEntry {
	readonly guard: number;
	readonly prediction: CommonJSExportPrediction;
}

const certifiedExports = new WeakMap<
	ModuleView,
	ReadonlyMap<string, CommonJSExportEntry>
>();
const noCertifiedExports = new Map<string, CommonJSExportEntry>();

/** What a bundled wrapper can certify, by export name. */
export function commonJSExportEntries(
	view: ModuleView,
): ReadonlyMap<string, CommonJSExportEntry> {
	const { outline, families } = view;
	const guard = outline.commonJSGuard;
	if (guard === undefined) return noCertifiedExports;
	const known = certifiedExports.get(view);
	if (known !== undefined) return known;
	const entries = new Map<string, CommonJSExportEntry>();
	const symbols = new Map(families.get(COMMONJS_WRAPPER)?.commonJSExports);
	for (const [name, object] of outline.commonJSEnums ?? [])
		if (symbols.has(name)) symbols.set(name, object);
	for (const { name, interface: entry } of outline.exports) {
		const prediction = symbols.get(name);
		if (
			prediction === undefined ||
			entry.kind !== "state" ||
			name === "default" ||
			name === "module.exports" ||
			!moduleDataKey(name)
		)
			continue;
		if (prediction.kind === "constant") {
			if (moduleDataPrimitive(decodeConstant(prediction.value)))
				entries.set(name, { guard, prediction });
		} else {
			const fields = prediction.fields.filter(
				([key, value]) =>
					moduleDataKey(key) && moduleDataPrimitive(decodeConstant(value)),
			);
			if (fields.length !== 0)
				entries.set(name, { guard, prediction: { kind: "object", fields } });
		}
	}
	certifiedExports.set(view, entries);
	return entries;
}

/**
 * How a module answers each question but the one for a constant's fact. Resolution looks
 * nothing up in another module but through these, so a module that answers what was asked
 * of its previous revision the same can take its place. What else resolution uses of one,
 * its role and what its imports load, holds for as long as the module graph does.
 *
 * A subject that is a field names its family first; a family that calls are resolved to
 * has no line break in its name.
 */
const ANSWERS = {
	[Question.commonJSExport]: (view: ModuleView, name: string) =>
		commonJSExportEntries(view).get(name),
	[Question.export]: (view: ModuleView, name: string) => {
		const { outline } = view;
		const found = explicitExport(outline.exports, name);
		if (found === undefined)
			return outline.exports.filter((entry) => entry.interface.kind === "star");
		const entry = found.interface;
		return [
			exportShape(found),
			entry.kind === "function" && view.familyWith(entry.symbol) !== undefined,
		];
	},
	[Question.family]: ({ families }: ModuleView, name: string) => {
		const family = families.get(name);
		return (
			family && {
				needsNew: family.calls?.needsNew === true,
				direct: family.calls?.direct,
				fills: family.calls?.fills === true,
				place: family.calls?.place,
				syncGenerator: family.syncGenerator,
			}
		);
	},
	[Question.slot]: ({ stores }: ModuleView, slot: string) =>
		stores.slots.get(Number(slot)),
	[Question.member]: ({ stores }: ModuleView, place: string) => stores.members.get(place),
	[Question.parent]: ({ stores }: ModuleView, name: string) => stores.parents.get(name),
	[Question.instance]: ({ stores }: ModuleView, name: string) =>
		stores.instances.get(name),
	[Question.method]: ({ stores }: ModuleView, name: string) => stores.methods.get(name),
	[Question.returned]: ({ stores }: ModuleView, name: string) => stores.returns.get(name),
	[Question.gap]: ({ stores }: ModuleView, path: string) => stores.gaps.get(path) ?? 0,
	[Question.entry]: ({ entries }: ModuleView, name: string) => {
		const found = entries.get(name);
		return found && { symbol: found.symbol, ...found.entry! };
	},
	[Question.terms]: (module: ModuleView, name: string) =>
		copyTerms(callsOf(module, name)?.copy),
	[Question.copy]: (module: ModuleView, name: string) => callsOf(module, name)?.copy,
	[Question.runs]: (module: ModuleView, name: string) =>
		callsOf(module, name)?.runner?.runs ?? 0,
	[Question.runner]: (module: ModuleView, name: string) => callsOf(module, name)?.runner,
	[Question.placements]: (module: ModuleView, name: string) => module.placementsOf(name),
	[Question.receives]: (module: ModuleView, name: string) => module.receivedBy(name),
	[Question.origins]: (module: ModuleView, name: string) => {
		const { kinds, calls, constructs, reads }: FamilyResult =
			callsOf(module, name)?.result ?? UNKNOWN_RESULT;
		return { nothing: kinds === 0, calls, constructs, reads };
	},
	[Question.kinds]: (module: ModuleView, name: string) =>
		(callsOf(module, name)?.result ?? UNKNOWN_RESULT).kinds,
	[Question.view]: (module: ModuleView, name: string) =>
		callsOf(module, name)?.result?.view,
	[Question.arrays]: (module: ModuleView, place: string) => module.views.heldAt(place),
	[Question.field]: (module: ModuleView, subject: string) =>
		ofField(subject, (name) => callsOf(module, name)?.result?.fields),
	[Question.hasField]: (module: ModuleView, subject: string) =>
		ofField(subject, (name) => callsOf(module, name)?.result?.fields) !== undefined,
	[Question.property]: ({ outline }: ModuleView, subject: string) => {
		const end = subject.indexOf("\n");
		const object = objectNamed(outline, subject.slice(0, end));
		const value = object && propertyNamed(object, subject.slice(end + 1))?.[1];
		return value && [value, object.early, object.frozen, object.table, object.late];
	},
	[Question.changes]: ({ changed }: ModuleView, name: string) => changed.has(name),
	[Question.changedBy]: () => undefined,
	[Question.made]: (module: ModuleView, subject: string) =>
		ofField(subject, (name) => callsOf(module, name)?.instance),
	[Question.hasMade]: (module: ModuleView, subject: string) =>
		ofField(subject, (name) => callsOf(module, name)?.instance) !== undefined,
};
type Answers = typeof ANSWERS;

function callsOf({ families }: ModuleView, name: string): FamilyCalls | undefined {
	return families.get(name)?.calls;
}

function ofField(
	subject: string,
	fieldsOf: (family: string) => Readonly<Record<string, number>> | undefined,
): number | undefined {
	const end = subject.indexOf("\n");
	const fields = fieldsOf(subject.slice(0, end));
	const name = subject.slice(end + 1);
	return fields && Object.hasOwn(fields, name) ? fields[name] : undefined;
}

/** What names of an edited module other modules may have asked about, and what changed. */
export interface AnswerChanges {
	/** The questions that the module now answers another way. */
	readonly changed: ReadonlyArray<ReadKey>;
	/** How many questions had their answers compared. */
	readonly checked: number;
	/** How many names the module declares, before the edit or after it. */
	readonly names: number;
}

/**
 * Finds which of the `asked` questions a module answers another way after an edit. They
 * are looked up by the names whose declaration changed, so what others asked about the
 * rest of the module takes no work. The fact of a constant isn't told from here, since an
 * edit of another module can change it as well. `work` counts the views this makes.
 */
export function changedAnswers(
	before: ModuleOutline,
	after: ModuleOutline,
	asked: ReadonlyMap<ReadKey, unknown>,
	work?: ProgramWork,
): AnswerChanges {
	const [old, current] = [viewOf(before, work), viewOf(after, work)];
	const edited = new Set<ReadKey>();
	let names = 0;
	/** Calls `ask` for each name that `find` tells something else about after the edit. */
	const compare = <Name, Value>(
		find: (module: ModuleView) => ReadonlyMap<Name, Value>,
		ask: (name: Name, had: Value | undefined, has: Value | undefined) => void,
		shape: (value: Value) => unknown = (value) => value,
	) => {
		const [had, has] = [find(old), find(current)];
		const print = (value: Value | undefined) =>
			value === undefined ? undefined : JSON.stringify(shape(value));
		names += has.size;
		for (const [name, value] of has)
			if (print(had.get(name)) !== print(value)) ask(name, had.get(name), value);
		for (const [name, value] of had) {
			if (has.has(name)) continue;
			names++;
			ask(name, value, undefined);
		}
	};
	const about =
		(...questions: ReadonlyArray<ReadKey>) =>
		(name: string | number) => {
			for (const question of questions) edited.add(question + name);
		};
	const aboutFields =
		(...questions: ReadonlyArray<ReadKey>) =>
		(name: string, ...of: ReadonlyArray<object | undefined>) => {
			for (const fields of of)
				for (const field of Object.keys(fields ?? {}))
					about(...questions)(`${name}\n${field}`);
		};

	if (before.commonJSGuard !== undefined || after.commonJSGuard !== undefined)
		compare(commonJSExportEntries, about(Question.commonJSExport));
	compare(explicitExports, about(Question.export), ({ entry, called }) => [
		exportShape(entry),
		called,
	]);
	compare(
		({ families }) => families,
		(name, had, has) => {
			const { family, terms, copy, runs, runner, origins, kinds, view } = Question;
			about(family, terms, copy, runs, runner, origins, kinds, view)(name);
			const { field, hasField, made, hasMade } = Question;
			const [before, after] = [had?.calls, has?.calls];
			aboutFields(field, hasField)(name, before?.result?.fields, after?.result?.fields);
			aboutFields(made, hasMade)(name, before?.instance, after?.instance);
		},
		({ calls }) => [
			calls?.needsNew,
			calls?.fills,
			calls?.place,
			calls?.direct,
			calls?.copy,
			calls?.runner,
			calls?.result,
			calls?.instance,
		],
	);
	compare(
		({ entries }) => entries,
		about(Question.entry),
		({ symbol, entry }) => [symbol, entry],
	);
	compare(({ stores }) => stores.slots, about(Question.slot));
	compare(({ stores }) => stores.members, about(Question.member));
	compare(({ stores }) => stores.parents, about(Question.parent));
	compare(({ stores }) => stores.instances, about(Question.instance));
	compare(({ stores }) => stores.methods, about(Question.method));
	compare(({ stores }) => stores.returns, about(Question.returned));
	compare(
		({ outline }) => new Map(outline.objects?.map((object) => [object.name, object])),
		(name, had, has) => {
			const fieldsOf = (object: ConstantObject | undefined) =>
				Object.fromEntries(object?.fields ?? []);
			aboutFields(Question.property)(name, fieldsOf(had), fieldsOf(has));
		},
	);
	compare(
		(view) => new Map([...view.changed].map((name) => [name, true])),
		about(Question.changes),
	);

	// Any function of the module can change what the objects of another one keep, and with it
	// what a third one knows of its receiver. The same goes for the arrays in a place.
	for (const key of asked.keys())
		if (
			key.startsWith(Question.placements) ||
			key.startsWith(Question.receives) ||
			key.startsWith(Question.arrays)
		)
			edited.add(key);

	const starsOf = ({ exports }: ModuleOutline) =>
		JSON.stringify(exports.filter((entry) => entry.interface.kind === "star"));
	// A name that isn't exported by itself may come from any `export *`.
	if (starsOf(before) !== starsOf(after))
		for (const key of asked.keys()) if (asksExport(key)) edited.add(key);

	const checked = [...edited].filter((key) => asked.has(key));
	const changed = checked.filter((key) => {
		const answer = ANSWERS[key[0] as keyof Answers];
		const subject = key.slice(1);
		return (
			JSON.stringify(answer(old, subject)) !== JSON.stringify(answer(current, subject))
		);
	});
	return { changed, checked: checked.length, names };
}

/** The exports of a module that name what they export, with whether that is a function it has. */
function explicitExports(view: ModuleView) {
	return new Map(
		view.outline.exports.flatMap((entry) => {
			const { name, interface: exported } = entry;
			if (exported.kind === "star") return [];
			const called =
				exported.kind === "function" && view.familyWith(exported.symbol) !== undefined;
			return [[name, { entry, called }] as const];
		}),
	);
}

/** A place in one module, after every binding on the way to it was followed. */
interface Place {
	readonly module: ModuleView;
	readonly origin: Origin;
}

/** Every place that something may be, or that there are more than are worth following. */
type Places = ReadonlyArray<Place> | typeof SEVERAL;
const NOWHERE: ReadonlyArray<Place> = [];

/** With how many functions a call is compared at most. */
export const MOST_TARGETS = 4;

/** In how many modules a method is looked up by its name. They can pass on one function. */
const MODULES_WITH_METHOD = 8;

/** In how many places of a program something looks for what made a typed array. */
const MOST_VIEW_PLACES = 64;

/** The different places that `follow` finds from each of `starts`. */
function gather<Start>(
	starts: ReadonlyArray<Start>,
	follow: (start: Start) => Places,
): Places {
	if (starts.length === 1) return follow(starts[0]!);
	const found: Array<Place> = [];
	for (const start of starts) {
		const places = follow(start);
		if (places === SEVERAL) return SEVERAL;
		for (const place of places)
			if (
				!found.some((one) => one.module === place.module && one.origin === place.origin)
			)
				found.push(place);
	}
	return found.length > MOST_TARGETS ? SEVERAL : found;
}

function onlyPlace(places: Places): Place | undefined {
	return places !== SEVERAL && places.length === 1 ? places[0] : undefined;
}

/** A family of a module. */
export interface Callee {
	readonly module: ModuleView;
	readonly family: string;
}

/** A module on its own, for what follows from it whatever the program holds. */
export const LOCAL_SCOPE: ExportScope = {
	exportsOf: () => undefined,
	resolve: () => undefined,
};

/**
 * How many bindings and members one resolution may follow. Stores can name each other,
 * and names that lead to the same function on two paths double the paths at every level.
 */
const RESOLUTION_STEPS = 64;

/** Follows origins through the modules of a program, telling its scope what it asks of them. */
export class Resolver {
	readonly #scope: ExportScope;
	/** Set by an answer that rests on what the scope says about other modules. */
	leaves = false;
	/** The stores whose values it is following. */
	readonly #walking: Array<Found> = [];
	#steps = 0;
	/** The `Gap` so far of the value that the steps at hand lead to, when that is asked for. */
	#gap: number | undefined;
	/** Whether a way came back to where it was, which adds nothing to the value. */
	#circled = false;

	constructor(scope: ExportScope) {
		this.#scope = scope;
	}

	/** Asks a module something. */
	ask<Kind extends keyof Answers>(
		module: ModuleView,
		question: Kind,
		subject: string,
	): ReturnType<Answers[Kind]> {
		this.#scope.read?.(module.outline.id, question + subject);
		return ANSWERS[question](module, subject) as ReturnType<Answers[Kind]>;
	}

	/** The object an origin leads to in its own module, by the shortest path to it. */
	placeOf(module: ModuleView, origin: Origin): Origin | undefined {
		return this.objectOf(module, [origin]);
	}

	/** The one object of its own module that all the origins of a value lead to. */
	objectOf(module: ModuleView, origins: ReadonlyArray<Origin>): Origin | undefined {
		this.#steps = 0;
		const place = onlyPlace(this.#walk(module, origins));
		return place?.module === module ? place.origin : undefined;
	}

	/**
	 * The one object of its own module that all stores to `own` and `others` lead to, and whether
	 * some give no object. Undefined when one certainly gives something else, or when that isn't
	 * known of a store to `own`.
	 */
	heldAt(
		module: ModuleView,
		own: Origin,
		others: ReadonlyArray<Origin>,
	): { readonly object: Origin; readonly isOptional: boolean } | undefined {
		const first = this.#heldBy(module, [own]);
		if (first.place?.module !== module || (first.gap & Gap.unknown) !== 0)
			return undefined;
		const { place, gap } = this.#heldBy(module, [own, ...others]);
		return place !== undefined && (gap & Gap.other) === 0
			? { object: place.origin, isOptional: (gap & Gap.unset) !== 0 }
			: undefined;
	}

	#heldBy(
		module: ModuleView,
		paths: ReadonlyArray<Origin>,
	): { readonly place: Place | undefined; readonly gap: number } {
		this.#steps = 0;
		this.#gap = 0;
		const place = onlyPlace(this.#walk(module, paths));
		const gap = this.#gap;
		this.#gap = undefined;
		return { place, gap };
	}

	#addGap(module: ModuleView, path: Origin): void {
		if (this.#gap !== undefined) this.#gap |= this.ask(module, Question.gap, path);
	}

	/** The function a value most likely is: the only one its known origins lead to. */
	functionOf(module: ModuleView, origins: ReadonlyArray<Origin>): Callee | undefined {
		this.#steps = 0;
		const place = onlyPlace(this.#walk(module, origins));
		return place && this.#calleeAt(place.module, place.origin);
	}

	/**
	 * The functions that a value can be, in the order of its origins, or none when those lead to
	 * more than `MOST_TARGETS` places. Nothing tells that it can't be another one.
	 */
	functionsOf(module: ModuleView, origins: ReadonlyArray<Origin>): ReadonlyArray<Callee> {
		this.#steps = 0;
		return this.#calleesAt(this.#walk(module, origins));
	}

	/** The identity that the call candidates agree on, checked against the loaded value. */
	callTargets(
		module: ModuleView,
		origins: ReadonlyArray<Origin>,
	): {
		readonly scripts: ReadonlyArray<Callee>;
		readonly builtin?: string;
	} {
		this.#steps = 0;
		const places = this.#walk(module, origins);
		const path = onlyPlace(places)?.origin;
		return {
			scripts: this.#calleesAt(places),
			...(path?.startsWith(Root.builtin) ? { builtin: path.slice(1) } : {}),
		};
	}

	#calleesAt(places: Places): ReadonlyArray<Callee> {
		if (places === SEVERAL) return [];
		return places.flatMap((place) => this.#calleeAt(place.module, place.origin) ?? []);
	}

	/**
	 * The functions that are stored under the name that a method is read by, whatever object has
	 * them: those of the module itself, or else the only one of the program. Names say less the
	 * more modules use them, and each guess takes code.
	 */
	methodsOf(module: ModuleView, origins: ReadonlyArray<Origin>): ReadonlyArray<Callee> {
		const origin = origins.find((each) => each.startsWith(Root.method));
		if (origin === undefined) return [];
		const name = origin.slice(1);
		const own = this.ask(module, Question.method, name);
		if (own !== undefined) return own === SEVERAL ? [] : this.functionsOf(module, own);
		this.leaves = true;
		this.#scope.read?.(memberId(name), Question.storing);
		const modules = this.#scope.storing?.(name) ?? [];
		if (modules.length > MODULES_WITH_METHOD) return [];
		const found = gather(modules, (id) => {
			const other = this.#module(id);
			if (other === undefined) return NOWHERE;
			this.#steps = 0;
			return this.#walk(other, this.ask(other, Question.method, name) ?? []);
		});
		const only = onlyPlace(found);
		return only === undefined ? [] : this.#calleesAt([only]);
	}

	/**
	 * The `TypedArrayKind` of what a place of a module most likely holds, or `NO_VIEW`, by what
	 * all modules put in the places that its values can come from.
	 */
	viewAt(module: ModuleView, place: string): number {
		let known: number | undefined;
		const seen = new Set<string>();
		const places = [{ module, place }];
		const ofMember = (member: string): ReadonlyArray<ModuleView> => {
			const name = arraysName(member);
			this.#scope.read?.(memberId(name), Question.storing);
			return (this.#scope.storing?.(name) ?? []).flatMap((id) => this.#module(id) ?? []);
		};
		for (const { module: at, place } of places) {
			if (places.length > MOST_VIEW_PLACES) return NO_VIEW;
			const maker = constructorOf(place);
			const { kind, from = [] } = this.ask(at, Question.arrays, maker ?? place);
			const given = maker === undefined || kind === undefined ? kind : kind - CONSTRUCTOR;
			if (given !== undefined && given >= 0 && given < CONSTRUCTOR) {
				if (known !== undefined && known !== given) return NO_VIEW;
				known = given;
			} else if (given === NO_VIEW) return NO_VIEW;
			if (maker !== undefined) continue;
			for (const source of from) {
				if (typeof source !== "string") {
					const callee =
						source.exact || source.certain
							? this.exactFunctionOf(at, source.callee[0]!)
							: this.functionOf(at, source.callee);
					if (callee === undefined) continue;
					const place = returnedBy(callee.family);
					const id = `${callee.module.outline.id}\n${place}`;
					if (!seen.has(id)) places.push({ module: callee.module, place });
					seen.add(id);
				} else if (!seen.has(source)) {
					seen.add(source);
					for (const other of ofMember(constructorOf(source) ?? source))
						if (other !== at) places.push({ module: other, place: source });
				}
			}
		}
		return known ?? NO_VIEW;
	}

	/** The function an exact origin holds, which every store on the way has to guarantee. */
	exactFunctionOf(module: ModuleView, root: Origin): Callee | undefined {
		if (root.startsWith(Root.function)) return this.#calleeAt(module, root);
		if (root.startsWith(Root.slot)) return this.#exactSlot(module, root.slice(1));
		if (!root.startsWith(Root.import)) return undefined;
		const found = this.#export(module, root);
		return found === undefined || "family" in found
			? found
			: this.#exactSlot(found.module, String(found.slot));
	}

	/** The family a path names when it is a function root and nothing more. */
	#calleeAt(module: ModuleView, origin: Origin): Callee | undefined {
		if (!origin.startsWith(Root.function)) return undefined;
		const family = origin.slice(1);
		return this.ask(module, Question.family, family) && { module, family };
	}

	#exactSlot(module: ModuleView, slot: string): Callee | undefined {
		const stored = this.ask(module, Question.slot, slot);
		if (stored?.exact !== true || stored.value === SEVERAL) return undefined;
		const [origin] = stored.value;
		return origin === undefined ? undefined : this.#calleeAt(module, rootOf(origin));
	}

	/** The places that the origins of a value lead to, of those that lead anywhere. */
	#walk(module: ModuleView, origins: Found): Places {
		if (origins === SEVERAL) return SEVERAL;
		// A store can name itself, such as `this.lexer = this.lexer || new Lexer()`.
		if (this.#walking.includes(origins)) {
			this.#circled = true;
			return NOWHERE;
		}
		if (origins.length === 0 || ++this.#steps > RESOLUTION_STEPS) return NOWHERE;
		this.#walking.push(origins);
		const found = gather(origins, (origin) => this.#follow(module, origin));
		this.#walking.pop();
		return found;
	}

	#follow(module: ModuleView, origin: Origin): Places {
		if (origin.startsWith(Root.method)) return NOWHERE;
		// Only the last step gives the value.
		const gap = this.#gap;
		const circled = this.#circled;
		this.#circled = false;
		let end = origin.indexOf("\n");
		if (end >= 0) this.#gap = undefined;
		let places = this.#root(module, end < 0 ? origin : origin.slice(0, end));
		while (end >= 0) {
			const start = end + 1;
			end = origin.indexOf("\n", start);
			if (end < 0) this.#gap = gap;
			const next = origin.slice(start, end < 0 ? undefined : end) as Step;
			places =
				places.length > 0 || next === "()"
					? this.#step(places, next)
					: this.#instanceUnder(module, next);
		}
		if (places.length === 0 && !this.#circled && this.#gap !== undefined)
			this.#gap |= Gap.unknown;
		this.#circled = circled || (places.length === 0 && this.#circled);
		return places;
	}

	#root(module: ModuleView, root: Origin): Places {
		switch (root[0]) {
			case Root.member:
				return this.#instanceUnder(module, `.${root.slice(1)}`);
			case Root.slot:
				this.#addGap(module, root);
				return this.#walk(
					module,
					this.ask(module, Question.slot, root.slice(1))?.value ?? [],
				);
			case Root.require: {
				const target = this.#required(module, root.slice(1));
				return target?.outline.commonJS === true
					? this.#stepFrom({ module: target, origin: Root.module }, ".exports")
					: NOWHERE;
			}
			case Root.import: {
				const found = this.#export(module, root);
				if (found === undefined) return NOWHERE;
				return "family" in found
					? [{ module: found.module, origin: `${Root.function}${found.family}` }]
					: this.#root(found.module, `${Root.slot}${found.slot}`);
			}
			default:
				return [{ module, origin: root }];
		}
	}

	#step(places: Places, next: Step): Places {
		return places === SEVERAL
			? SEVERAL
			: gather(places, (place) => this.#stepFrom(place, next));
	}

	#stepFrom({ module, origin }: Place, next: Step): Places {
		if (++this.#steps > RESOLUTION_STEPS) return NOWHERE;
		if (next === "()") {
			if (!origin.startsWith(Root.function) || rootOf(origin) !== origin) return NOWHERE;
			this.#addGap(module, stepOf(origin, next));
			return this.#walk(
				module,
				this.ask(module, Question.returned, origin.slice(1)) ?? [],
			);
		}
		if (origin.startsWith(Root.namespace))
			return next === "new"
				? NOWHERE
				: this.#root(module, `${Root.import}${next.slice(1)}\t${origin.slice(1)}`);
		const path = stepOf(origin, next);
		if (next === "new") return [{ module, origin: path }];
		this.#addGap(module, path);
		const stored = this.ask(module, Question.member, path);
		if (stored !== undefined) return this.#walk(module, stored);
		if (origin === Root.module && next === ".exports")
			return [{ module, origin: EXPORTS }];
		if (next === ".prototype") return [{ module, origin: path }];
		const root = rootOf(origin);
		const isInstance = origin === stepOf(root, "new");
		if (root.startsWith(Root.function) && (isInstance || origin === root)) {
			const method =
				isInstance &&
				this.ask(module, Question.member, stepOf(stepOf(root, ".prototype"), next));
			if (method) return this.#walk(module, method);
			const parent = this.ask(module, Question.parent, root.slice(1));
			const bases = parent === undefined ? NOWHERE : this.#walk(module, [parent]);
			if (bases.length > 0)
				return this.#step(isInstance ? this.#step(bases, "new") : bases, next);
		}
		return this.#instanceUnder(module, next);
	}

	/** The instances a module stores under a member name, whatever object has the member. */
	#instanceUnder(module: ModuleView, next: Step): Places {
		// Other objects can have anything under that name.
		if (this.#gap !== undefined) this.#gap |= Gap.unknown;
		return this.#walk(module, this.ask(module, Question.instance, next.slice(1)) ?? []);
	}

	#required(module: ModuleView, specifier: string): ModuleView | undefined {
		const record = module.outline.imports.find(
			(entry) =>
				(entry.written ?? entry.require) === specifier &&
				!entry.resolveOnly &&
				entry.createdRequireBase === undefined,
		);
		if (record === undefined) return undefined;
		this.leaves = true;
		const id = this.#scope.resolve(module.outline.id, record.specifier);
		return id === undefined ? undefined : this.#module(id);
	}

	#export(
		module: ModuleView,
		root: Origin,
	): Callee | { readonly module: ModuleView; readonly slot: number } | undefined {
		this.leaves = true;
		const [name, specifier] = importOf(root);
		const id = this.#scope.resolve(module.outline.id, specifier);
		const found = id === undefined ? undefined : resolveExport(this.#scope, id, name);
		if (found === undefined || found === "ambiguous") return undefined;
		const entry = found.interface;
		if (entry.kind !== "function" && entry.kind !== "state") return undefined;
		const target = this.#module(found.module);
		if (target === undefined) return undefined;
		if (entry.kind === "state") return { module: target, slot: cellSlot(entry.slot) };
		const family = target.familyWith(entry.symbol);
		return family && { module: target, family: family.name };
	}

	#module(id: string): ModuleView | undefined {
		const outline = this.#scope.outlineOf?.(id);
		return outline && viewOf(outline, this.#scope.work);
	}
}
