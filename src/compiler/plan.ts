import {
	ATTACHED_GRAPH,
	ATTACHED_EXPORT_GRAPH,
	ATTACHED_EXPORT_REGIONS,
	ATTACHED_VALUE_GRAPH,
	COPIED_ROW_SIZE,
	DEFINITION_ALIGNMENT,
	DEFINITION_HEADER_SIZE,
	DefinitionField,
	DefinitionFlag,
	ENTRY_NAME_LENGTH,
	MODULE_IMAGE_HEADER,
	MODULE_IMAGE_REFERENCE,
	ORDINARY_SHAPED_FIELDS,
} from "./abi.ts";
import type { SourceOrigin } from "./abi.ts";
import { FamilyAnalysis, OptionalRevisits } from "./analysis.ts";
import type { InPlaceReason } from "./analysis.ts";
import type { AnalyzedModule, ModuleOutline } from "./analyzed-module.ts";
import { combineByteRuns } from "./byte-runs.ts";
import { identifyBuiltinCalls } from "./callee-identities.ts";
import type { CallSites, FamilyCalls, ResultFact } from "./calls.ts";
import { openReceivers } from "./cells.ts";
import { moduleImageHeader } from "./closed-commonjs-graph.ts";
import type { PreparedGraph } from "./closed-commonjs-graph.ts";
import {
	familyBytes,
	growthLeft,
	growthLimit,
	growthWithin,
	GUARDED_READ_BYTES,
} from "./code-size.ts";
import type { Growth } from "./code-size.ts";
import { commonJSGetterRecipe } from "./commonjs-getters.ts";
import { readConstantTables } from "./constant-tables.ts";
import {
	canPassEnvironment,
	chooseCopies,
	copiedRecords,
	copyBodies,
	directCallee,
	NO_PLACED_CALLS,
	passesEnvironment,
	returnedBy,
	sourcePosition,
	withCopiedPositions,
} from "./copies.ts";
import type { CopySizes, PlacedCalls } from "./copies.ts";
import { pollCountedLoops } from "./counted-loops.ts";
import type { RecordUse } from "./demand.ts";
import { checkDirectEntry } from "./direct-entry.ts";
import type { DirectEntry } from "./direct-entry.ts";
import { isConstruct } from "./effects.ts";
import { EntryContradiction, fieldOrder, passedTo } from "./entries.ts";
import type { PrivateEntry, TakenRecord } from "./entries.ts";
import { takeEntryValues } from "./entry-values.ts";
import { keepEnumerationPositions } from "./enum-positions.ts";
import { decodeConstant } from "./facts.ts";
import type { CallTarget, FamilyInputs, ResolvedCall } from "./facts.ts";
import { gatherFirstStores } from "./first-stores.ts";
import type { ConstantValue } from "./folding.ts";
import { prepareGeneratorConsumers } from "./generator-consumers.ts";
import { COMMONJS_WRAPPER, familySymbol, MODULE_BODY } from "./graph.ts";
import type { ModuleRole } from "./graph.ts";
import { holdFieldsInLoops } from "./held-fields.ts";
import { prepareFreshEdges } from "./initializers/fresh-edge.ts";
import { keepFieldsInLoops } from "./instance-loops.ts";
import {
	calledSignature,
	compact,
	FamilyFlag,
	hasFamilyFlag,
	familyIr,
	Forwarding,
	guardedPrefix,
	hasLoop,
	isGuardedCall,
	lacksFamilyFlag,
	namePosition,
	nameSites,
	Op,
	positionRow,
	readsRegistersAlone,
	recounted,
	toGraph,
} from "./ir.ts";
import type { FamilyIr, PositionTable, Signature } from "./ir.ts";
import { keepingInInstances, keepingInLiterals } from "./kept-slots.ts";
import { makeBirthsLate } from "./late-births.ts";
import { asksKind, makeObjectsLate, returnParts } from "./late-objects.ts";
import { testsLate } from "./late-tests.ts";
import { makeTextLate } from "./late-text.ts";
import { proveLayouts } from "./layout-proofs.ts";
import type { Share } from "./limits.ts";
import {
	callNamed,
	constantNamed,
	linkCopies,
	linkInputs,
	readName,
} from "./link-inputs.ts";
import { isLockedFunction } from "./locked-paths.ts";
import { versionLoops } from "./loop-versions.ts";
import { prepareModuleInitialization } from "./module-initialization.ts";
import { copyWithin } from "./nested-copies.ts";
import { guessNumbers } from "./number-guesses.ts";
import { updatesAsSums } from "./numeric-updates.ts";
import {
	hasKnownAnswer,
	optimize,
	simplifyConversions,
	simplifyJumps,
} from "./optimize.ts";
import { preparedCommonJS } from "./prepared-commonjs.ts";
import { prepareTypedViews } from "./prepared-views.ts";
import { stageTimer } from "./profile.ts";
import type { StageProfile } from "./profile.ts";
import { calleesWithin, viewOf } from "./program-index.ts";
import type { ModuleView } from "./program-index.ts";
import { separableCalls, takeApart, withTakenRecords } from "./records.ts";
import type {
	PlannedRecords,
	RecordEdit,
	RecordPlan,
	SplitResult,
	SplitResults,
} from "./records.ts";
import { guessRepeatedAsks } from "./repeated-asks.ts";
import { lookOnce, shareViews } from "./shared-views.ts";
import { namedFieldsOf } from "./sites.ts";
import {
	allowsFirstGeneratorRun,
	lowerSuspensions,
	releasesReceiver,
} from "./suspend.ts";
import { narrowSwitches } from "./switches.ts";
import { ANY, Type } from "./value-types.ts";
import { shareBounds } from "./view-bounds.ts";
import { ViewPlace } from "./views.ts";

/**
 * A family's verified plan, which every output lowers: its SSA with the program's
 * constants folded in, its symbol, and the symbol each of its direct calls reaches.
 * Machine code and the portable image both start here, so neither output can see a
 * fact the other did not.
 */
export interface FamilyPlan {
	readonly directEntry?: DirectEntry;
	readonly moduleImage?: PreparedGraph | undefined;
	readonly getterRecipe?: Uint8Array | undefined;
	readonly ir: FamilyIr;
	readonly symbol: string;
	/**
	 * The function its frames report: itself, or in a private entry the public one,
	 * by whose identity `Error.captureStackTrace` finds the frames to leave out.
	 */
	readonly reported: string;
	/** The symbol of each entry of `ir.callees`. */
	readonly callees: ReadonlyArray<string>;
	/** The symbol of its entry that a builtin calls with Numbers. */
	readonly numbers?: string | undefined;
	/** The symbol of its entry that gives an iterator consumer the done and value fields. */
	readonly iteratorNext?: string | undefined;
	/** In a private entry: the `Type` bits its callers count on, per result it gives. */
	readonly returns?: ReadonlyArray<number>;
	/** What the positions of its operations name, those of copied bodies included. */
	readonly positions: PositionTable;
	/** The source offset that a diagnostic about the operation at a position names. */
	readonly sourceOffset: (position: number) => number;
	/** How many runtime calls a backend may put a guarded hit in front of. */
	readonly guards: () => number;
	/** How many `OptionalRevisits` of the family are left for a backend. */
	readonly revisits: number;
}

export interface PlanOptions {
	readonly profile?: StageProfile | undefined;
	/**
	 * Leaves every call a call. A function of another realm runs in that realm, which only
	 * a call enters, and the runner of a portable image finds no function by its code.
	 */
	readonly keepCalls?: boolean;
	/**
	 * Leaves every loop and every access to an element as it is. The runner of a portable image
	 * reads an address from no operation, and a copy of a loop gains nothing where each
	 * operation is dispatched.
	 */
	readonly keepLoops?: boolean;
}

/** The symbol native code calls for an entry of a plan's `ir.callees`. */
export function calledSymbol({ ir, callees }: FamilyPlan, index: number): string {
	const callee = ir.callees[index]!;
	return (callee.kind === "symbol" ? callee.entry?.symbol : undefined) ?? callees[index]!;
}

type Callbacks = ReadonlyArray<readonly [symbol: string, request: number]>;
type Identity = Pick<ModuleOutline, "id" | "role">;

interface FamilyPlanSource extends Identity {
	readonly name: string;
	readonly body: FamilyIr;
	readonly initializerBodies?: ReadonlyArray<readonly [string, FamilyIr]>;
	readonly sites: CallSites;
	readonly entry: PrivateEntry | undefined;
	readonly positions: PositionTable;
	readonly revisits: number;
	readonly growth: Growth;
	readonly largestCopy: CopySizes;
	readonly versionGrowth: Share;
	readonly direct: DirectEntry | undefined;
	readonly requests: FamilyCalls["requests"] | undefined;
	readonly callbacks: () => Callbacks;
	readonly growthWithLoop: () => Growth;
}

export type PackedFamilyPlanSource = Omit<
	FamilyPlanSource,
	"callbacks" | "growthWithLoop"
> & {
	readonly callbacks: Callbacks;
	readonly growthWithLoop: Growth;
};

function planningSource(
	module: AnalyzedModule,
	name: string,
	inputs: FamilyInputs,
): FamilyPlanSource {
	const { id, role } = module.outline;
	const entry = module.entry(name);
	const body = module.family(name);
	const sites = module.callSites(name);
	checkTargets(module.outline, inputs);
	return {
		id,
		role,
		name,
		entry,
		body,
		...(inputs.initializerCallbackRevisions === undefined
			? {}
			: {
					initializerBodies: inputs.initializerCallbackRevisions.map(
						([name]) => [familySymbol(id, role, name), module.family(name)] as const,
					),
				}),
		sites,
		positions: module.positions(name),
		revisits: module.revisits(name),
		growth: module.growth(name),
		largestCopy: module.largestCopy,
		versionGrowth: module.versionGrowth,
		direct: directOf(viewOf(module.outline), name),
		requests: viewOf(module.outline).families.get(name)?.calls?.requests,
		callbacks: () => callbackRequests(module.outline, name),
		growthWithLoop: () => module.growthWithLoop(name),
	};
}

function directOf(view: ModuleView, name: string): DirectEntry | undefined {
	const direct = view.families.get(name)?.calls?.direct;
	const receives = view.receivedBy(name);
	return direct === undefined || receives === undefined
		? direct
		: { ...direct, receives };
}

/** Captures the family facts planning uses, with local call contracts checked by the owner. */
export function packFamilyPlanSource(
	module: AnalyzedModule,
	name: string,
	inputs: FamilyInputs,
): PackedFamilyPlanSource {
	const { callbacks, growthWithLoop, ...source } = planningSource(module, name, inputs);
	return { ...source, callbacks: callbacks(), growthWithLoop: growthWithLoop() };
}

export function planPackedFamily(
	{ callbacks, growthWithLoop, ...source }: PackedFamilyPlanSource,
	inputs: FamilyInputs,
	options: PlanOptions,
): FamilyPlan {
	const { body } = source;
	return planPreparedFamily(
		{
			...source,
			body: familyIr(body, body, body),
			callbacks: () => callbacks,
			growthWithLoop: () => growthWithLoop,
		},
		inputs,
		options,
	);
}

/**
 * Plans one family from its module's resident SSA and its explicit inputs. Nothing
 * else reaches the plan: constants are folded in from `inputs`, and callee symbols
 * come from `inputs` or from the module's own identity.
 */
export function planFamily(
	module: AnalyzedModule,
	name: string,
	inputs: FamilyInputs,
	options: PlanOptions = {},
): FamilyPlan {
	return planPreparedFamily(planningSource(module, name, inputs), inputs, options);
}

function planPreparedFamily(
	source: FamilyPlanSource,
	inputs: FamilyInputs,
	{ profile, keepCalls = false, keepLoops = false }: PlanOptions,
): FamilyPlan {
	const { id, role, name, entry } = source;
	const lap = stageTimer(profile);
	const symbol = familySymbol(id, role, name);
	/** The body that its module described, whose operations the inputs name by their place. */
	const described = source.body;
	const aliases = identifyBuiltinCalls(
		source.body,
		source.sites,
		inputs.builtinCalls,
		inputs.solved,
		familySymbol(id, role, entry?.family ?? name),
		source.growth,
		keepCalls,
	);
	if (aliases !== undefined) {
		const original = source;
		FamilyAnalysis.verify(aliases.body);
		source = {
			...source,
			body: aliases.body,
			sites: aliases.sites,
			growth: growthLeft(source.growth, [[source.body, aliases.body]]),
			growthWithLoop: () =>
				growthLeft(original.growthWithLoop(), [[original.body, aliases.body]]),
		};
	}
	const { body, sites } =
		entry?.takes === undefined
			? source
			: withTakenRecords(source.body, entry.takes, source.sites);
	const symbolOf = (callee: FamilyIr["callees"][number]): string => {
		if (callee.kind === "local") return familySymbol(id, role, callee.family);
		if (callee.kind === "symbol") return callee.symbol;
		const input = callNamed(inputs.calls, readName(callee.specifier, callee.imported));
		if (!input) throw new Error(`${id}#${name}: no input for call of ${callee.imported}`);
		return input.symbol;
	};
	const revisits = new OptionalRevisits(source.revisits);
	const placed: PlacedCalls = keepCalls
		? NO_PLACED_CALLS
		: chooseCopies(
				body,
				sites,
				linkCopies(inputs.targets ?? []),
				{
					// A copy doesn't use the function that a certain call loads. A `new` still asks
					// it for the size of the object.
					isGuarded: (target, at) =>
						target.fills !== undefined ||
						(target.certain !== true && isGuarded(source, body, inputs, target, at)),
					calleeOf: (index) => symbolOf(body.callees[index]!),
					callbacks: () =>
						source
							.callbacks()
							.flatMap(([symbol, request]) =>
								sites[request]!.map((at) => [symbol, at] as const),
							),
					isCallback: inputs.numbers !== undefined || entry?.callback === true,
					largest: source.largestCopy,
					growth: source.growth,
				},
				revisits,
			);
	const { copies, chains, constructions } = placed;
	const steps = [...chains.values()].flatMap((chain) => chain.steps);
	const placesCalls = copies.size + constructions.size + steps.length > 0;
	const returned =
		entry !== undefined && entry.fields.length > 0 && !entry.partial
			? entry.fields
			: undefined;
	const { copied: bodies, passed } = copiedRecords(body, copies);
	const calls = separateCalls(source.requests, inputs, body, sites, copies, bodies);
	const taking = takingCalls(body, sites, inputs, copies, calls);
	for (const [call, takes] of taking)
		for (const { parameter } of takes)
			passed.add(body.operands[body.b[call]! + parameter]!);
	const records = planRecords(
		body,
		{ symbol, calls, returned, copied: bodies, taking, passed },
		revisits,
	);
	const analyzed =
		entry?.signature === undefined
			? body
			: familyIr({ ...body, signature: entry.signature }, body, body);
	const { linked, reason, changed } = linkTargets(
		source,
		analyzed,
		sites,
		inputs,
		records?.entered ?? new Set(),
		placed,
		keepCalls,
	);
	// The edit of the records still reads the analysis of `body`, and renumbers what it answers.
	if (records === undefined) {
		// What its callers pass is in the signature, where its parameters get their kinds.
		if (analyzed !== body)
			for (let index = 0; index < body.length; index++)
				if (body.op[index] === Op.Param) changed.push(index);
		FamilyAnalysis.revise(body, linked, reason, changed);
	}
	const {
		ir: called,
		positions: copied,
		readsOwn,
	} = placesCalls
		? copyWithin(
				linked,
				copyBodies(linked, body, placed, records?.edit, revisits),
				{
					isCallback: inputs.numbers !== undefined || entry?.callback === true,
					largest: source.largestCopy,
					growth: source.growth,
				},
				revisits,
			)
		: {
				ir: edited(linked, records?.edit),
				positions: [],
				readsOwn: false,
			};
	let ir = linkInputs(called, inputs, revisits, body);
	// The kinds of its parameters let an entry drop the conversions its body has, and those
	// of fields that entries return do the same in their caller.
	const shortens =
		aliases?.direct === true ||
		entry?.takes !== undefined ||
		// What a variable of another function holds wasn't known before.
		ir.op.some(
			(op, index) => op === Op.IsBuiltin && isLockedFunction(ir, ir.b[index]!),
		) ||
		(ir === called && (calls.size > 0 || returned !== undefined || analyzed !== body));
	const linksConstants = ir.constantRefs.length > 0;
	if (!linksConstants && (shortens || placesCalls)) {
		const asksOwn =
			placesCalls &&
			hasFamilyFlag(ir, FamilyFlag.closures) &&
			ir.op.some(
				(op, index) =>
					(ir.op[ir.a[index]!] === Op.Closure &&
						(op === Op.ClosureRead || asksKind(ir, index))) ||
					(readsOwn && op === Op.GetNamed && ir.op[ir.a[index]!] === Op.Object),
			);
		const asksAll = shortens || asksOwn || (placesCalls && hasKnownAnswer(ir));
		ir = asksAll ? optimize(ir, { revisits }) : simplifyJumps(ir, revisits);
		lap("optimize");
	}
	if (linksConstants) {
		const constants: Array<ConstantValue> = ir.constantRefs.map((ref) => {
			const input = constantNamed(inputs.constants, readName(ref.specifier, ref.name));
			if (!input) throw new Error(`${id}#${name}: no input for constant ${ref.name}`);
			return decodeConstant(input.value);
		});
		ir = optimize(ir, { constants, revisits });
		lap("optimize");
	}
	if (inputs.views !== undefined) ir = expecting(ir, viewsIn(inputs.views, source));
	ir = keepingInLiterals(ir, described, inputs);
	const together = ir;
	if (inputs.preparedViewCallbacks !== undefined)
		ir = prepareTypedViews(ir, inputs.preparedViewCallbacks);
	ir = prepareModuleInitialization(prepareFreshEdges(ir));
	// A function that runs here now may have got the literal or the key from this one.
	ir = readConstantTables(ir);
	if (!keepLoops) ir = updatesAsSums(ir);
	const share = hasLoop(ir) && !hasLoop(body) ? source.growthWithLoop() : source.growth;
	const growth = {
		operations: share.operations + placed.running.operations,
		bytes: share.bytes + placed.running.bytes,
	};
	const suspends = hasFamilyFlag(ir, FamilyFlag.await);
	const withVersions = (before: FamilyIr, left: Growth): FamilyIr => {
		if (keepLoops) return before;
		const room = growthWithin(left, () =>
			growthLimit(body, { growth: source.versionGrowth }, hasLoop(ir)),
		);
		const guessed = guessNumbers(before, room);
		const versioned = versionLoops(guessed, room);
		// What a guard found to be a Number is one all through the copy of the loop.
		return versioned === before ? before : simplifyConversions(versioned, revisits);
	};
	const afterCalls = growthLeft(growth, [[linked, called]]);
	if (!keepLoops) {
		const copied = keepFieldsInLoops(ir);
		if (copied !== ir) ir = optimize(copied, { revisits });
		const held = holdFieldsInLoops(ir, inputs.layouts ?? []);
		if (held !== ir) ir = optimize(held, { revisits });
	}
	if (!suspends) ir = withVersions(ir, afterCalls);
	const beforeObjects = ir;
	const forObjects = growthLeft(afterCalls, [[together, beforeObjects]]);
	const parts = entry?.partial ? entry.fields : undefined;
	ir = makeObjectsLate(ir, {
		...(parts === undefined ? {} : { returns: parts }),
		revisits: OptionalRevisits.forLate(ir),
		growth: forObjects,
	});
	if (parts !== undefined) ir = returnParts(ir, parts.length);
	ir = makeTextLate(ir, {
		revisits,
		growth: growthLeft(forObjects, [[beforeObjects, ir]]),
	});
	const afterObjects =
		ir === beforeObjects ? forObjects : growthLeft(afterCalls, [[together, ir]]);
	ir = gatherFirstStores(makeBirthsLate(ir, readsOwn || placed.made.size > 0));
	ir = testsLate(ir);
	if (ir !== together) lap("optimize");
	// One check after the last pass covers all of them. Lowering a suspension needs its own first.
	let verified = linksConstants || shortens || placesCalls ? undefined : together;
	if (suspends && ir !== verified) {
		FamilyAnalysis.verify(ir);
		verified = ir;
		lap("verify");
	}
	const generated = keepCalls
		? ir
		: prepareGeneratorConsumers(ir, body, sites, inputs, symbol);
	const resumable = lowerSuspensions(keepEnumerationPositions(generated), !keepCalls);

	// A loop that suspends can be entered where the function resumes, which leaves it out. The
	// others may take a value for a Number that was no such thing before the function suspended.
	const versioned =
		suspends && hasLoop(ir) ? withVersions(resumable, afterObjects) : resumable;
	const switched = narrowSwitches(versioned);
	const direct = entry === undefined && !keepCalls ? source.direct : undefined;
	const narrowed = keepLoops
		? switched
		: openReceivers(
				proveLayouts(
					pollCountedLoops(shareBounds(lookOnce(shareViews(switched)))),
					inputs.layouts ?? [],
					direct?.receives,
				),
			);
	if (narrowed !== ir) lap("suspend");
	ir = keepingInInstances(narrowed, inputs);
	const prepared = preparedCommonJS(
		ir,
		symbol,
		(closure) => familySymbol(id, role, closure),
		symbolOf,
		inputs.targets ?? [],
		source.initializerBodies,
	);
	if (prepared !== undefined) ir = prepared.ir;
	else if (ir.name !== COMMONJS_WRAPPER && ir.name !== MODULE_BODY)
		ir = keepEnumerationPositions(ir, true);
	if (!keepLoops) ir = combineByteRuns(guessRepeatedAsks(takeEntryValues(ir)));
	if (ir !== verified) {
		FamilyAnalysis.verify(ir);
		lap("verify");
	}
	if (
		entry?.iteratorNext &&
		(ir.signature !== undefined ||
			ir.op.subarray(0, ir.length).some((op, at) => op === Op.Return && ir.c[at] !== 1))
	)
		throw new EntryContradiction(
			symbol,
			`${ir.name}: iterator next does not return two boxed results`,
		);
	if (
		entry?.kindVersion &&
		familyBytes(ir) > Math.min(1_536, familyBytes(source.body) * 0.6)
	)
		throw new EntryContradiction(symbol, `${ir.name}: the kind entry is too large`);
	if (direct !== undefined) checkDirectEntry(ir, direct);
	return {
		ir,
		symbol,
		moduleImage: prepared?.image,
		getterRecipe: entry === undefined ? commonJSGetterRecipe(described) : undefined,
		...(direct === undefined ? {} : { directEntry: direct }),
		reported: familySymbol(id, role, entry?.family ?? name),
		callees: ir.callees.map(symbolOf),
		numbers: inputs.numbers,
		iteratorNext: inputs.iteratorNext,
		...(entry === undefined ? {} : { returns: resultsOf(entry) }),
		positions: withCopiedPositions(shownNames(source.positions, source.body, ir), copied),
		sourceOffset: (position) => sourcePosition(position, copied, source.positions),
		guards: () => {
			const left = growthLeft(afterObjects, [[resumable, versioned]]);
			return Math.min(left.operations, Math.floor(left.bytes / GUARDED_READ_BYTES));
		},
		revisits: revisits.left,
	};
}

/** The same family with what its module expects of places, which no answer so far asked about. */
function expecting(ir: FamilyIr, views: NonNullable<FamilyIr["views"]>): FamilyIr {
	const next = familyIr({ ...ir, views }, ir, ir);
	FamilyAnalysis.revise(ir, next, "values", []);
	return next;
}

/** The kinds by place, with the parameters of an entry that takes records where it has them. */
function viewsIn(
	views: NonNullable<FamilyInputs["views"]>,
	{ body, entry }: FamilyPlanSource,
): ReadonlyMap<string, number> {
	if (entry?.takes === undefined) return new Map(views);
	const passed = passedTo(body.params, entry.takes);
	return new Map(
		views.flatMap(([place, kind]) => {
			if (!place.startsWith(ViewPlace.parameter)) return [[place, kind] as const];
			const parameter = Number(place.slice(1));
			const at = passed.findIndex(
				([from, field]) => from === parameter && field === undefined,
			);
			return at < 0 ? [] : [[`${ViewPlace.parameter}${at}`, kind] as const];
		}),
	);
}

/**
 * The table without the names that only linking took from the body. One that no operation of
 * the body had is for the functions that it runs in.
 */
function shownNames(table: PositionTable, before: FamilyIr, ir: FamilyIr): PositionTable {
	if (before === ir || table.names.length === 0) return table;
	const isShown = namedBy(table, ir);
	if (table.names.every(isShown)) return table;
	const wasShown = namedBy(table, before);
	return {
		...table,
		names: table.names.filter((name) => isShown(name) || !wasShown(name)),
	};
}

/** Whether an operation of `ir` can show a name of its table. */
function namedBy(table: PositionTable, ir: FamilyIr) {
	// Row -1 is the result for a position that has no row in this table.
	const shown = new Uint8Array(table.offsets.length + 1);
	for (let index = 0; index < ir.length; index++) {
		const names = nameSites(ir, index);
		for (let which = 0; which < names.length; which++) {
			const name = names[which]!;
			const row = positionRow(table, namePosition(ir, index, name)) + 1;
			shown[row]! |= 1 << name.kind;
		}
	}
	return ({ row, kind }: PositionTable["names"][number]): boolean =>
		(shown[row + 1]! & (1 << kind)) !== 0;
}

/** What the callers of a private entry count on, per result. */
function resultsOf({ kinds, signature }: PrivateEntry): ReadonlyArray<number> {
	return kinds ?? [signature?.returns ?? ANY];
}

/**
 * Refuses inputs that give an entry other fields than its module does, or in another order.
 * Fields travel by their place alone, so each side would read what the other means as
 * something else, and nothing in either body shows it.
 */
function checkTargets(outline: ModuleOutline, { targets = [] }: FamilyInputs): void {
	const own = familySymbol(outline.id, outline.role, "");
	for (const { entry } of targets.flatMap((call) => call.targets)) {
		if (entry === undefined || (entry.fields.length === 0 && entry.takes === undefined))
			continue;
		const { symbol, fields, takes } = entry;
		// What another module declares is only known from these inputs.
		if (!symbol.startsWith(own)) continue;
		const declared = viewOf(outline).familyWith(symbol)?.entry;
		const given = fieldOrder({ fields: fields.map(([name]) => name), takes });
		if (declared === undefined || fieldOrder(declared) !== given)
			throw new EntryContradiction(symbol, `${symbol} has other fields in its module`);
	}
}

/**
 * Refuses a plan whose code couldn't keep what a private entry was chosen for: its own, or
 * one it calls. The summaries that decide on entries follow from the same operations by
 * weaker rules, so this doesn't happen as long as those rules are right. A wrong one then
 * costs the entry instead of the program.
 */
export function checkEntries({ ir, symbol, returns = [] }: FamilyPlan): void {
	const promises = returns.some((kinds) => kinds !== ANY);
	const calls: Array<readonly [call: number, signature: Signature]> = [];
	if (
		!(lacksFamilyFlag(ir, FamilyFlag.calls) && lacksFamilyFlag(ir, FamilyFlag.guards)) &&
		ir.callees.some((callee) => callee.kind === "symbol" && callee.entry !== undefined)
	)
		for (let index = 0; index < ir.length; index++) {
			const op = ir.op[index]!;
			if (op !== Op.Call && !isGuardedCall(op)) continue;
			const signature = calledSignature(ir, index);
			if (signature !== undefined) calls.push([index, signature]);
		}
	if (!promises && calls.length === 0) return;
	const analysis = FamilyAnalysis.begin(ir, "entries");
	// Code generation passes and returns a value by the kinds it has in that block. None are
	// left where the code can't run.
	const keeps = (value: number | undefined, kinds: number, block: number) =>
		((value === undefined ? Type.undefined : analysis.kindsIn(value, block)) & ~kinds) ===
		0;
	for (let block = 0; promises && block < ir.blocks; block++) {
		const index = ir.blockStart[block + 1]! - 1;
		if (ir.op[index] !== Op.Return) continue;
		const others = ir.operands.subarray(ir.b[index], ir.b[index]! + ir.c[index]!);
		const wrong = [ir.a[index]!, ...others].findIndex(
			(value, at) => !keeps(value, returns[at]!, block),
		);
		if (wrong >= 0)
			throw new EntryContradiction(
				symbol,
				`${ir.name}: v${index} returns something else as result ${wrong}`,
			);
	}
	for (const [call, { parameters }] of calls) {
		const op = ir.op[call]!;
		const prefix = op === Op.Call ? 0 : guardedPrefix(op);
		const passed = ir.operands.subarray(ir.b[call]! + prefix, ir.b[call]! + ir.c[call]!);
		const wrong = parameters.findIndex(
			(kinds, at) => !keeps(passed[at], kinds, analysis.blockOf[call]!),
		);
		if (wrong < 0) continue;
		const callee = ir.callees[ir.a[call]!]!;
		throw new EntryContradiction(
			callee.kind === "symbol" ? (callee.entry?.symbol ?? symbol) : symbol,
			`${ir.name}: v${call} passes something else as argument ${wrong}`,
		);
	}
	analysis.handOver();
}

/** The records a family does without. Its edit has to run before anything else is analyzed. */
function planRecords(
	body: FamilyIr,
	records: PlannedRecords & { readonly passed: ReadonlySet<number> },
	revisits: OptionalRevisits,
): RecordPlan | undefined {
	if (
		records.calls.size === 0 &&
		records.returned === undefined &&
		records.passed.size === 0
	)
		return undefined;
	const analysis = FamilyAnalysis.begin(body, "calls", revisits);
	const plan = takeApart(analysis, records, revisits);
	if (plan === undefined) analysis.handOver();
	return (
		plan && {
			...plan,
			edit: (graph, forward) => {
				const copied = plan.edit(graph, forward);
				analysis.handOver();
				return copied;
			},
		}
	);
}

/** A family without the records that `edit` leaves out. */
function edited(ir: FamilyIr, edit: RecordEdit | undefined): FamilyIr {
	if (edit === undefined) return ir;
	const graph = toGraph(ir);
	const forward = new Forwarding();
	edit(graph, forward);
	return compact(graph, forward.find);
}

/**
 * Longer families keep no second version of their code for a guess about a result.
 * Nor does a shorter one, unless the guess leaves a Number that needs no conversion.
 */
const SPECULATED_OPERATIONS = 128;

function isWorthGuessing({ kinds, fields }: ResultFact, operations: number): boolean {
	return (
		operations <= SPECULATED_OPERATIONS &&
		(fields === undefined ? [kinds] : Object.values(fields)).includes(Type.number)
	);
}

/** The calls a private entry answers, each with the fields that entry returns. */
function separateCalls(
	requests: FamilyPlanSource["requests"],
	{ targets = [] }: FamilyInputs,
	ir: FamilyIr,
	sites: CallSites,
	copies: ReadonlyMap<number, unknown>,
	copied: ReadonlyMap<number, RecordUse>,
): SplitResults {
	const calls = new Map<number, SplitResult>();
	for (const { request, targets: reached } of targets) {
		if (reached.length !== 1) continue;
		const { entry } = reached[0]!;
		if (entry === undefined || entry.fields.length === 0 || entry.split) continue;
		const { hands, whole } = requests?.[request]?.consumes ?? {};
		const result = {
			entry: entry.symbol,
			fields: entry.fields.map(([field]) => field),
			isOptional: hands !== undefined || whole === true,
			whole: entry.whole,
		};
		for (const at of sites[request]!) if (!copies.has(at)) calls.set(at, result);
	}
	if (calls.size === 0) return calls;
	const analysis = FamilyAnalysis.begin(ir, "calls");
	const separable = separableCalls(analysis, calls, copied);
	analysis.handOver();
	return separable;
}

/**
 * The calls that can pass an entry the fields of records, with the arguments those are. An
 * entry that returns fields as well only answers calls whose result can be taken apart.
 */
function takingCalls(
	ir: FamilyIr,
	sites: CallSites,
	{ targets = [] }: FamilyInputs,
	copies: ReadonlyMap<number, unknown>,
	separable: SplitResults,
): Map<number, ReadonlyArray<TakenRecord>> {
	const calls = new Map<number, ReadonlyArray<TakenRecord>>();
	for (const { request, targets: reached } of targets) {
		if (reached.length !== 1) continue;
		const { entry } = reached[0]!;
		if (entry?.takes === undefined) continue;
		for (const at of sites[request]!)
			if (
				ir.op[at] === Op.Call &&
				!copies.has(at) &&
				(entry.fields.length === 0 || separable.has(at))
			)
				calls.set(at, entry.takes);
	}
	return calls;
}

/** The local function resolved for each callback request that can name one. */
function callbackRequests(outline: ModuleOutline, name: string): Callbacks {
	const { calls } = viewOf(outline).families.get(name)!;
	const calleeOf = calleesWithin(outline);
	const first = calls?.requests?.length ?? 0;
	return (calls?.callbacks ?? []).flatMap((request, index) => {
		const family = calleeOf(request);
		return family === undefined
			? []
			: [[familySymbol(outline.id, outline.role, family), first + index] as const];
	});
}

/**
 * Whether a call has to compare the function it loaded with its target. The value can
 * only be the target when it is that function by name, or an import that is linked.
 */
function isGuarded(
	{ id, role }: Identity,
	ir: FamilyIr,
	{ calls }: FamilyInputs,
	target: ResolvedCall,
	at: number,
): boolean {
	const loaded = ir.a[at]!;
	const { guarded, targets } = target;
	if (!guarded || targets.length > 1 || ir.op[at] !== Op.CallValue) return guarded;
	if (ir.op[loaded] === Op.FunctionValue) {
		const callee = ir.callees[ir.a[loaded]!]!;
		return (
			callee.kind !== "local" ||
			familySymbol(id, role, callee.family) !== targets[0]!.symbol
		);
	}
	if (ir.op[loaded] !== Op.ConstantRead) return true;
	const { specifier, name: imported } = ir.constantRefs[ir.a[loaded]!]!;
	return callNamed(calls, readName(specifier, imported)) === undefined;
}

/**
 * Makes each resolved call of a family direct, and writes down what it returns where the
 * types of the family are read from. A guard compares the function the call already
 * loaded, so the read before it, and everything that read can run, stays. No value moves,
 * so only the columns that change are copied, and `reason` and `changed` say which answers
 * about the family that leaves. A guarded call with a copy keeps its form, which is what it
 * does when its guard fails, unless some paths of its copy make the call as well. One that is
 * compared with several functions first expects what its `Chain` leaves for it.
 */
function linkTargets(
	module: Identity,
	ir: FamilyIr,
	sites: CallSites,
	inputs: FamilyInputs,
	entered: ReadonlySet<number>,
	{ copies, chains }: PlacedCalls,
	keepCalls: boolean,
): {
	readonly linked: FamilyIr;
	readonly reason: InPlaceReason;
	readonly changed: Array<number>;
} {
	if (inputs.targets === undefined) return { linked: ir, reason: "values", changed: [] };
	let { op, a, b, c } = ir;
	let callees: Array<FamilyIr["callees"][number]> | undefined;
	const added: Array<number> = [];
	/** The calls that name another callee now, and then the reads that learned of a field. */
	const changed: Array<number> = [];
	const fields = new Map<number, Readonly<Record<string, number>>>();
	/** The entries of `callees` for each target, by whether the family counts on its result. */
	const entries = new Map<
		CallTarget,
		{ separated?: number; given?: number; other?: number; environment?: number }
	>();
	const passesEnvironments = !keepCalls && canPassEnvironment(ir);
	let changedOperands = false;
	for (const call of inputs.targets) {
		// An exact call already names its callee. An offer to copy its body changes nothing here.
		if (
			!call.guarded &&
			!call.targets.some(
				({ direct, entry, result, version }) =>
					direct !== undefined ||
					entry !== undefined ||
					result !== undefined ||
					version !== undefined,
			)
		)
			continue;
		for (const at of sites[call.request]!) {
			if (isConstruct(ir, at) || op[at] === Op.GetNamed) continue;
			// The call that a copy leaves for some paths reaches the callee on those. What stays
			// for a guard that fails calls another function.
			const copy = copies.get(at);
			if (copy !== undefined && copy.body.leaves !== true) continue;
			const isOnly = call.targets.length === 1;
			const chain = chains.get(at);
			const target = isOnly && chain === undefined ? call.targets[0] : chain?.rest;
			if (target === undefined) continue;
			callees ??= ir.callees.slice();
			if (a === ir.a) a = a.slice();
			let known = entries.get(target);
			if (known === undefined) entries.set(target, (known = {}));
			const { entry, result } = target;
			const readsCallee = op[at] === Op.CallMethod || op[at] === Op.CallValue;
			// Both backends have to call the entry, so it stands in for the function itself.
			if (entry !== undefined && entered.has(at)) {
				const kinds = entry.fields.map(([, each]) => each);
				const returns =
					kinds[0] ??
					(entry.signature?.returns === Type.number ? Type.number : result?.kinds);
				known.separated ??=
					callees.push({
						kind: "symbol",
						symbol: entry.symbol,
						...(returns === undefined ? {} : { returns }),
						...(result?.view === undefined ? {} : { view: result.view }),
						...(kinds.length === 0 ? {} : { fields: kinds }),
						...(entry.signature === undefined
							? {}
							: { entry: { symbol: entry.symbol, signature: entry.signature } }),
					}) - 1;
				changedOperands ||= readsCallee && a[at] !== known.separated;
				a[at] = known.separated;
				changed.push(at);
				if (kinds.length === 0 && result?.fields !== undefined)
					fields.set(at, result.fields);
				continue;
			}
			const loaded = a[at]!;
			const isMethod = op[at] === Op.CallMethod;
			const guarded = isGuarded(module, ir, inputs, call, at);
			const environment =
				passesEnvironments &&
				readsCallee &&
				passesEnvironment(ir, loaded) &&
				familySymbol(module.id, module.role, ir.closures[ir.a[loaded]!]!) ===
					target.symbol;
			const certain = environment || call.certain === true;
			const returned = returnedBy(target);
			const gives =
				returned !== undefined &&
				(!guarded ||
					certain ||
					(result !== undefined && isWorthGuessing(returned, ir.length)));
			const place = environment ? "environment" : gives ? "given" : "other";
			known[place] ??=
				callees.push({
					...directCallee(target, certain, gives),
					...(environment ? { environment } : {}),
				}) - 1;
			a[at] = known[place];
			changed.push(at);
			if (gives && isOnly && returned.fields !== undefined)
				fields.set(at, returned.fields);
			if (!guarded && !environment) {
				changedOperands ||= readsCallee;
				if (op[at] !== Op.Call) {
					if (op === ir.op) op = op.slice();
					op[at] = Op.Call;
				}
				continue;
			}
			// A guarded value call keeps its read of the callee as the list's first operand, for
			// which a closure that is certain passes its environment.
			changedOperands ||= !readsCallee || environment;
			if (op === ir.op) op = op.slice();
			if (b === ir.b) b = b.slice();
			if (c === ir.c) c = c.slice();
			op[at] = isMethod ? Op.GuardedCallMethod : Op.GuardedCallValue;
			const start = b[at]!;
			b[at] = ir.operands.length + added.length;
			added.push(environment ? ir.b[loaded]! : loaded);
			for (let entry = 0; entry < c[at]!; entry++)
				added.push(ir.operands[start + entry]!);
			c[at]!++;
		}
	}
	if (callees === undefined) return { linked: ir, reason: "values", changed };
	// A new callee index changes no operation class by itself. Two targets can name one call.
	const facts = op === ir.op ? ir : recounted(ir, op, a, new Set(changed));
	if (fields.size > 0 && !lacksFamilyFlag(ir, FamilyFlag.namedReads))
		for (let index = 0; index < ir.length; index++) {
			if (op[index] !== Op.GetNamed) continue;
			const known = fields.get(a[index]!);
			const member = ir.names[b[index]!]!;
			if (known === undefined || !Object.hasOwn(known, member)) continue;
			if (c === ir.c) c = c.slice();
			c[index] = known[member]!;
			changed.push(index);
		}
	let operands = ir.operands;
	if (added.length > 0) {
		operands = new Int32Array(ir.operands.length + added.length);
		operands.set(ir.operands);
		operands.set(added, ir.operands.length);
	}
	return {
		linked: familyIr(ir, { ...ir, op, a, b, c, operands, callees }, facts),
		reason: changedOperands ? "operands" : "values",
		changed,
	};
}

/** What a definition row says about the family's source besides its function. */
export interface RowSource {
	/** The portable record's inline source path. Native paths are placed by the linker. */
	readonly file?: string;
	/** A private entry goes by the name of its function, whose row it points at. */
	readonly isEntry?: boolean;
	readonly origin: SourceOrigin;
	readonly positionCount: number;
	/** Where the position table starts, in bytes from the entry or, at launch, the row. */
	readonly positions: number;
	/** What the last rows of the position table say about copied bodies. */
	readonly copied?: PositionTable["copied"];
	/** The cells of the module that the family counts, as `countedCells` says. */
	readonly moduleCells?: number;
	/**
	 * In a launcher that evaluates the program through module records: how many, one
	 * per module of its graph.
	 */
	readonly moduleRecords?: number;
	readonly role?: ModuleRole;
	readonly workerAliases?: ReadonlyArray<string> | undefined;
	readonly moduleImage?: PreparedGraph | undefined;
	readonly getterRecipe?: Uint8Array | undefined;
	readonly imageReferences?: ReadonlyArray<number> | undefined;
	readonly preciseRoots?: true;
	readonly siteCount: number;
	readonly keyCount: number;
}

/**
 * A family's `MalPocDefinition` row with a zero entry, which a relocation fills in
 * an object and a runner fills in when it loads the portable record.
 */
export function definitionRow(ir: FamilyIr, source: RowSource): Uint8Array {
	const name = source.isEntry === true ? "" : ir.functionName;
	const worker =
		ir.name === MODULE_BODY &&
		(source.role === "worker" ||
			source.role === "entry-worker" ||
			source.role === "pool");
	let wide = false;
	for (let index = 0; index < name.length; index++)
		if (name.charCodeAt(index) > 0xff) wide = true;
	const nameBytes = name.length * (wide ? 2 : 1);
	const encoder = new TextEncoder();
	const file = source.file === undefined ? undefined : encoder.encode(source.file);
	const attachment =
		!worker && source.moduleImage === undefined
			? (source.getterRecipe ?? new Uint8Array())
			: encoder.encode(
					worker
						? (source.workerAliases?.map((alias) => `${alias}\0`).join("") ?? "")
						: source.moduleImage!.data,
				);
	const references = source.moduleImage?.references.length ?? 0;
	const imageHeader = moduleImageHeader(source.moduleImage);
	const attachmentBytes = attachment.length + imageHeader;
	const padded = (bytes: number) =>
		Math.ceil(bytes / DEFINITION_ALIGNMENT) * DEFINITION_ALIGNMENT;
	const fileAt = DEFINITION_HEADER_SIZE + padded(nameBytes);
	const attachmentAt = fileAt + padded(file?.length ?? 0);
	const copied = source.copied ?? [];
	const copiedAt = attachmentAt + padded(attachmentBytes);
	const row = new Uint8Array(copiedAt + copied.length * COPIED_ROW_SIZE);
	const view = new DataView(row.buffer);
	let count = ir.constructible
		? namedFieldsOf(ir)
		: (source.moduleRecords ?? source.moduleCells ?? 0);
	// Room for more would keep the object shaped, and one of that size takes less as a table.
	if (ir.name === COMMONJS_WRAPPER && count > ORDINARY_SHAPED_FIELDS) count = 0;
	if (ir.generator && count !== 0)
		throw new Error("a generator row cannot also carry a count");
	if (count >= 2 ** (32 - DefinitionFlag.countShift))
		throw new Error(`unsupported module graph or module of ${count} records or bindings`);
	view.setInt32(DefinitionField.length, ir.functionLength, true);
	view.setInt32(DefinitionField.parameterCount, ir.params, true);
	view.setInt32(
		DefinitionField.nameLength,
		source.isEntry === true ? ENTRY_NAME_LENGTH : name.length,
		true,
	);
	view.setInt32(
		DefinitionField.flags,
		(wide ? DefinitionFlag.wideName : 0) |
			(ir.constructible ? DefinitionFlag.constructor : 0) |
			(ir.classConstructor ? DefinitionFlag.classConstructor : 0) |
			(ir.classConstructor === "derived" ? DefinitionFlag.derivedConstructor : 0) |
			(ir.name === COMMONJS_WRAPPER ? DefinitionFlag.commonJS : 0) |
			(ir.async ? DefinitionFlag.async : 0) |
			(ir.generator ? DefinitionFlag.generator : 0) |
			(ir.sloppy ? DefinitionFlag.sloppy : 0) |
			(releasesReceiver(ir) ? DefinitionFlag.releasesReceiver : 0) |
			(readsRegistersAlone(ir) ? DefinitionFlag.readsRegistersAlone : 0) |
			(allowsFirstGeneratorRun(ir) ? DefinitionFlag.firstGeneratorRun : 0) |
			(source.moduleRecords !== undefined ? DefinitionFlag.moduleGraph : 0) |
			(ir.moduleEntry ? DefinitionFlag.moduleEntry : 0) |
			(source.preciseRoots ? DefinitionFlag.preciseRoots : 0) |
			(worker ? DefinitionFlag.workerEntry : 0) |
			(worker && source.role === "pool" ? DefinitionFlag.poolEntry : 0) |
			(count << DefinitionFlag.countShift),
		true,
	);
	view.setInt32(DefinitionField.positionCount, source.positionCount, true);
	view.setInt32(DefinitionField.positions, source.positions, true);
	view.setInt32(DefinitionField.file, file?.length ?? 0, true);
	view.setInt32(DefinitionField.attachmentBytes, attachmentBytes, true);
	view.setInt32(DefinitionField.line, source.origin.line, true);
	view.setInt32(DefinitionField.column, source.origin.column, true);
	view.setInt32(DefinitionField.siteCount, source.siteCount, true);
	view.setInt32(DefinitionField.keyCount, source.keyCount, true);
	for (let index = 0; index < name.length; index++) {
		if (wide)
			view.setUint16(DEFINITION_HEADER_SIZE + 2 * index, name.charCodeAt(index), true);
		else row[DEFINITION_HEADER_SIZE + index] = name.charCodeAt(index);
	}
	if (file !== undefined) row.set(file, fileAt);
	if (imageHeader > 0) {
		const kind = source.moduleImage?.kind;
		view.setUint32(
			attachmentAt,
			kind === "exports"
				? ATTACHED_EXPORT_GRAPH
				: kind === "exportRegions"
					? ATTACHED_EXPORT_REGIONS
					: kind === "value"
						? ATTACHED_VALUE_GRAPH
						: ATTACHED_GRAPH,
			true,
		);
		view.setUint32(attachmentAt + 4, references, true);
		for (const [index, reference] of (source.imageReferences ?? []).entries())
			view.setBigUint64(
				attachmentAt + MODULE_IMAGE_HEADER + index * MODULE_IMAGE_REFERENCE,
				BigInt(reference),
				true,
			);
	}
	row.set(attachment, attachmentAt + imageHeader);
	view.setInt32(DefinitionField.copiedCount, copied.length, true);
	for (const [index, { caller, constructs }] of copied.entries()) {
		const at = copiedAt + index * COPIED_ROW_SIZE;
		view.setInt32(at + 8, caller, true);
		view.setInt32(at + 12, Number(constructs), true);
	}
	return row;
}
