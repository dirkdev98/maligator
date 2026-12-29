import {
	COPIED_ROW_SIZE,
	DEFINITION_ALIGNMENT,
	DEFINITION_HEADER_SIZE,
	DefinitionField,
	DefinitionFlag,
} from "./abi.ts";
import type { SourceOrigin } from "./abi.ts";
import { FamilyAnalysis, OptionalRevisits } from "./analysis.ts";
import type { InPlaceReason } from "./analysis.ts";
import type { AnalyzedModule, ModuleOutline } from "./analyzed-module.ts";
import type { CallSites, ResultFact } from "./calls.ts";
import { growthLeft, GUARDED_READ_BYTES } from "./code-size.ts";
import {
	chooseCopies,
	copiedRecords,
	copyBodies,
	sourcePosition,
	withCopiedPositions,
} from "./copies.ts";
import type { RecordUse } from "./demand.ts";
import { isConstruct } from "./effects.ts";
import { EntryContradiction, fieldOrder } from "./entries.ts";
import type { PrivateEntry, TakenRecord } from "./entries.ts";
import { byName } from "./exports.ts";
import { decodeConstant } from "./facts.ts";
import type { FamilyInputs, ObjectInput, ResolvedCall } from "./facts.ts";
import { gatherFirstStores } from "./first-stores.ts";
import { makeConstant } from "./folding.ts";
import type { ConstantValue } from "./folding.ts";
import {
	CommonJSParameter,
	COMMONJS_WRAPPER,
	familySymbol,
	isLibraryModule,
	MODULE_BODY,
	scriptFile,
} from "./graph.ts";
import type { ModuleRole } from "./graph.ts";
import {
	calledSignature,
	compact,
	FamilyFlag,
	familyIr,
	Forwarding,
	guardedPrefix,
	isGuardedCall,
	lacksFamilyFlag,
	mayThrow,
	namedKind,
	Op,
	positionRow,
	readsRegistersAlone,
	recounted,
	symbolCallee,
	toGraph,
} from "./ir.ts";
import type { FamilyIr, PositionTable, Signature } from "./ir.ts";
import { makeBirthsLate } from "./late-births.ts";
import { makeObjectsLate } from "./late-objects.ts";
import { versionLoops } from "./loop-versions.ts";
import { guessNumbers } from "./number-guesses.ts";
import { optimize } from "./optimize.ts";
import { stageTimer } from "./profile.ts";
import type { StageProfile } from "./profile.ts";
import { calleesWithin, viewOf } from "./program-index.ts";
import { separableCalls, takeApart, withTakenRecords } from "./records.ts";
import type {
	PlannedRecords,
	RecordEdit,
	RecordPlan,
	SplitResult,
	SplitResults,
} from "./records.ts";
import { moduleFile, sourceFile } from "./request-names.ts";
import { runtime } from "./runtime-operations.ts";
import type { RuntimeName } from "./runtime-operations.ts";
import { namedFieldsOf } from "./sites.ts";
import { lowerSuspensions, releasesReceiver } from "./suspend.ts";
import { narrowSwitches } from "./switches.ts";
import { ANY, Type } from "./value-types.ts";

/**
 * A family's verified plan, which every output lowers: its SSA with the program's
 * constants folded in, its symbol, and the symbol each of its direct calls reaches.
 * Machine code and the portable image both start here, so neither output can see a
 * fact the other did not.
 */
export interface FamilyPlan {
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
	 * Leaves every loop as it is. The runner of a portable image reads an address from no
	 * operation, and a copy of a loop gains nothing where each operation is dispatched.
	 */
	readonly keepLoops?: boolean;
}

/** The symbol native code calls for an entry of a plan's `ir.callees`. */
export function calledSymbol({ ir, callees }: FamilyPlan, index: number): string {
	const callee = ir.callees[index]!;
	return (callee.kind === "symbol" ? callee.entry?.symbol : undefined) ?? callees[index]!;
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
	{ profile, keepCalls = false, keepLoops = false }: PlanOptions = {},
): FamilyPlan {
	const { id, role } = module.outline;
	const lap = stageTimer(profile);
	const symbol = familySymbol(id, role, name);
	const entry = module.entry(name);
	const { body, sites } =
		entry?.takes === undefined
			? { body: module.family(name), sites: module.callSites(name) }
			: withTakenRecords(module.family(name), entry.takes, module.callSites(name));
	const symbolOf = (callee: FamilyIr["callees"][number]): string => {
		if (callee.kind === "local") return familySymbol(id, role, callee.family);
		if (callee.kind === "symbol") return callee.symbol;
		const input = callNamed(inputs.calls, readName(callee.specifier, callee.imported));
		if (!input) throw new Error(`${id}#${name}: no input for call of ${callee.imported}`);
		return input.symbol;
	};
	checkTargets(module.outline, inputs);
	const revisits = new OptionalRevisits(module.revisits(name));
	const copies = keepCalls
		? new Map()
		: chooseCopies(
				body,
				sites,
				inputs.targets ?? [],
				{
					// A copy doesn't use the function that a certain call loads.
					isGuarded: (target, at) =>
						target.certain !== true && isGuarded(module, body, inputs, target, at),
					calleeOf: (index) => symbolOf(body.callees[index]!),
					callbacks: () => passedCallbacks(module, name, sites),
					largest: module.largestCopy,
					growth: module.growth(name),
				},
				revisits,
			);
	const returned =
		entry !== undefined && entry.fields.length > 0 ? entry.fields : undefined;
	const { copied: bodies, passed } = copiedRecords(body, copies);
	const calls = separateCalls(module, name, inputs, body, sites, copies, bodies);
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
		module,
		analyzed,
		sites,
		inputs,
		records?.entered ?? new Set(),
		copies,
	);
	// The edit of the records still reads the analysis of `body`, and renumbers what it answers.
	if (records === undefined) {
		// What its callers pass is in the signature, where its parameters get their kinds.
		if (analyzed !== body)
			for (let index = 0; index < body.length; index++)
				if (body.op[index] === Op.Param) changed.push(index);
		FamilyAnalysis.revise(body, linked, reason, changed);
	}
	const { ir: called, positions: copied } =
		copies.size > 0
			? copyBodies(linked, copies, records?.edit, revisits)
			: { ir: edited(linked, records?.edit), positions: [] };
	let ir = linkInputs(called, inputs, revisits);
	// The kinds of its parameters let an entry drop the conversions its body has, and those
	// of fields that entries return do the same in their caller.
	const shortens =
		entry?.takes !== undefined ||
		(ir === called && (calls.size > 0 || returned !== undefined || analyzed !== body));
	if (ir.constantRefs.length === 0 && (shortens || copies.size > 0)) {
		if (shortens) {
			ir = optimize(ir, { revisits });
			lap("optimize");
		}
		FamilyAnalysis.verify(ir);
		lap("verify");
	}
	if (ir.constantRefs.length > 0) {
		const constants: Array<ConstantValue> = ir.constantRefs.map((ref) => {
			const input = constantNamed(inputs.constants, readName(ref.specifier, ref.name));
			if (!input) throw new Error(`${id}#${name}: no input for constant ${ref.name}`);
			return decodeConstant(input.value);
		});
		ir = optimize(ir, { constants, revisits });
		lap("optimize");
		FamilyAnalysis.verify(ir);
		lap("verify");
	}
	const together = ir;
	if (!keepLoops) {
		const growth = growthLeft(module.growth(name), [[linked, called]]);
		ir = versionLoops(guessNumbers(ir, growth), growth);
	}
	ir = makeObjectsLate(ir, {
		revisits,
		growth: growthLeft(module.growth(name), [
			[linked, called],
			[together, ir],
		]),
	});
	const late = ir;
	ir = gatherFirstStores(makeBirthsLate(ir));
	if (ir !== together) {
		lap("optimize");
		FamilyAnalysis.verify(ir);
		lap("verify");
	}
	const resumable = lowerSuspensions(ir);
	const narrowed = narrowSwitches(resumable);
	if (narrowed !== ir) {
		ir = narrowed;
		lap("suspend");
		FamilyAnalysis.verify(ir);
		lap("verify");
	}
	return {
		ir,
		symbol,
		reported: familySymbol(id, role, entry?.family ?? name),
		callees: ir.callees.map(symbolOf),
		numbers: inputs.numbers,
		...(entry === undefined ? {} : { returns: resultsOf(entry) }),
		positions: withCopiedPositions(
			shownNames(module.positions(name), module.family(name), ir),
			copied,
		),
		sourceOffset: (position) => sourcePosition(position, copied, module.positions(name)),
		guards: () => {
			const left = growthLeft(module.growth(name), [
				[linked, called],
				[together, late],
			]);
			return Math.min(left.operations, Math.floor(left.bytes / GUARDED_READ_BYTES));
		},
		revisits: revisits.left,
	};
}

/**
 * The table without the names that only linking took from the body. One that no operation of
 * the body had is for the functions that it runs in.
 */
function shownNames(table: PositionTable, before: FamilyIr, ir: FamilyIr): PositionTable {
	if (table.names.length === 0) return table;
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
	const shown = new Map<number, Set<number>>();
	for (let index = 0; index < ir.length; index++) {
		const kind = namedKind(ir, index);
		if (kind === undefined) continue;
		const rows = shown.get(kind) ?? new Set();
		shown.set(kind, rows.add(positionRow(table, ir.position[index]!)));
	}
	return ({ row, kind }: PositionTable["names"][number]): boolean =>
		shown.get(kind)?.has(row) === true;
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
	for (const { entry } of targets) {
		if (entry === undefined || (entry.fields.length === 0 && entry.takes === undefined))
			continue;
		const { symbol, fields, takes } = entry;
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

/** Whether a plan reads another module's facts, or evaluates other modules first. */
function resolvesReads(inputs: FamilyInputs): boolean {
	return (
		inputs.calls.length > 0 ||
		!!inputs.objects?.length ||
		!!inputs.moduleReads?.length ||
		!!inputs.namespaceReads?.length ||
		!!inputs.hostReads?.length ||
		!!inputs.namespaces?.length ||
		!!inputs.dynamicImports?.length ||
		inputs.importMeta !== undefined ||
		!!inputs.trackedEvaluation?.length ||
		inputs.requires !== undefined ||
		!!inputs.initializers?.length ||
		inputs.moduleGraph !== undefined
	);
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
	{ outline }: AnalyzedModule,
	name: string,
	{ targets }: FamilyInputs,
	ir: FamilyIr,
	sites: CallSites,
	copies: ReadonlyMap<number, unknown>,
	copied: ReadonlyMap<number, RecordUse>,
): SplitResults {
	const calls = new Map<number, SplitResult>();
	const { requests } = viewOf(outline).families.get(name)?.calls ?? {};
	for (const { request, entry } of targets ?? [])
		if (entry !== undefined && entry.fields.length > 0) {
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
	{ targets }: FamilyInputs,
	copies: ReadonlyMap<number, unknown>,
	separable: SplitResults,
): Map<number, ReadonlyArray<TakenRecord>> {
	const calls = new Map<number, ReadonlyArray<TakenRecord>>();
	for (const { request, entry } of targets ?? [])
		if (entry?.takes !== undefined)
			for (const at of sites[request]!)
				if (
					ir.op[at] === Op.Call &&
					!copies.has(at) &&
					(entry.fields.length === 0 || separable.has(at))
				)
					calls.set(at, entry.takes);
	return calls;
}

/** The functions of its module that a family passes to builtins, by the call that does. */
function passedCallbacks(
	{ outline }: AnalyzedModule,
	name: string,
	sites: CallSites,
): Array<readonly [symbol: string, at: number]> {
	const { calls } = viewOf(outline).families.get(name)!;
	const calleeOf = calleesWithin(outline);
	const first = calls?.requests?.length ?? 0;
	return (calls?.callbacks ?? []).flatMap((request, index) => {
		const family = calleeOf(request);
		return family === undefined
			? []
			: sites[first + index]!.map(
					(at) => [familySymbol(outline.id, outline.role, family), at] as const,
				);
	});
}

/**
 * Whether a call has to compare the function it loaded with its target. The value can
 * only be the target when it is that function by name, or an import that is linked.
 */
function isGuarded(
	{ outline: { id, role } }: AnalyzedModule,
	ir: FamilyIr,
	{ calls }: FamilyInputs,
	target: ResolvedCall,
	at: number,
): boolean {
	const loaded = ir.a[at]!;
	if (!target.guarded || ir.op[at] !== Op.CallValue) return target.guarded;
	if (ir.op[loaded] === Op.FunctionValue) {
		const callee = ir.callees[ir.a[loaded]!]!;
		return (
			callee.kind !== "local" || familySymbol(id, role, callee.family) !== target.symbol
		);
	}
	if (ir.op[loaded] !== Op.ConstantRead) return true;
	const { specifier, name: imported } = ir.constantRefs[ir.a[loaded]!]!;
	return callNamed(calls, readName(specifier, imported)) === undefined;
}

/** What a read of a module's name is called. A name of the module itself has no specifier. */
function readName(specifier: string | null, name: string): string {
	return specifier === null ? name : `${specifier}\0${name}`;
}

const callNamed = byName(
	(calls: FamilyInputs["calls"]) => calls,
	({ specifier, imported }) => readName(specifier, imported),
);
const constantNamed = byName(
	(constants: FamilyInputs["constants"]) => constants,
	({ specifier, name }) => readName(specifier, name),
);
const moduleReadNamed = byName(
	(reads: NonNullable<FamilyInputs["moduleReads"]>) => reads,
	({ specifier, name }) => readName(specifier, name),
);
const objectNamed = byName(
	(objects: NonNullable<FamilyInputs["objects"]>) => objects,
	({ specifier, name }) => readName(specifier, name),
);
const propertyNamed = byName(
	({ fields }: ObjectInput) => fields,
	([name]) => name,
);
const hostReadNamed = byName(
	(reads: NonNullable<FamilyInputs["hostReads"]>) => reads,
	({ specifier, name }) => readName(specifier, name),
);

/**
 * Makes each resolved call of a family direct, and writes down what it returns where the
 * types of the family are read from. A guard compares the function the call already
 * loaded, so the read before it, and everything that read can run, stays. No value moves,
 * so only the columns that change are copied, and `reason` and `changed` say which answers
 * about the family that leaves. A call in `copies` keeps its form, which is what it does when its
 * guard fails.
 */
function linkTargets(
	module: AnalyzedModule,
	ir: FamilyIr,
	sites: CallSites,
	inputs: FamilyInputs,
	entered: ReadonlySet<number>,
	copies: ReadonlyMap<number, unknown>,
): {
	readonly linked: FamilyIr;
	readonly reason: InPlaceReason;
	readonly changed: Array<number>;
} {
	const { targets } = inputs;
	// An exact call already names its callee, so a body it may copy links nothing.
	if (
		targets === undefined ||
		targets.every(
			({ guarded, entry, result }) =>
				!guarded && entry === undefined && result === undefined,
		)
	)
		return { linked: ir, reason: "values", changed: [] };
	const op = ir.op.slice();
	const a = ir.a.slice();
	const b = ir.b.slice();
	const c = ir.c.slice();
	const callees = [...ir.callees];
	const added: Array<number> = [];
	/** The calls that name another callee now, and then the reads that learned of a field. */
	const changed: Array<number> = [];
	const fields = new Map<number, Readonly<Record<string, number>>>();
	let changedOperands = false;
	for (const target of targets) {
		const { request, symbol, result, entry, alternatives } = target;
		if (alternatives !== undefined) continue;
		const entries = new Map<boolean, number>();
		let separated: number | undefined;
		const numeric =
			entry?.signature !== undefined &&
			entry.fields.length === 0 &&
			entry.takes === undefined
				? { symbol: entry.symbol, signature: entry.signature }
				: undefined;
		// With these arguments the result is a Number, whatever other calls return.
		const returned =
			numeric?.signature.returns === Type.number ? { kinds: Type.number } : result;
		for (const at of sites[request]!) {
			if (copies.has(at) || isConstruct(ir, at)) continue;
			const readsCallee = op[at] === Op.CallMethod || op[at] === Op.CallValue;
			// Both backends have to call the entry, so it stands in for the function itself.
			if (entry !== undefined && entered.has(at)) {
				const kinds = entry.fields.map(([, known]) => known);
				const returns =
					kinds[0] ??
					(entry.signature?.returns === Type.number ? Type.number : result?.kinds);
				separated ??=
					callees.push({
						kind: "symbol",
						symbol: entry.symbol,
						...(returns === undefined ? {} : { returns }),
						...(kinds.length === 0 ? {} : { fields: kinds }),
						...(entry.signature === undefined
							? {}
							: { entry: { symbol: entry.symbol, signature: entry.signature } }),
					}) - 1;
				changedOperands ||= readsCallee && a[at] !== separated;
				a[at] = separated;
				changed.push(at);
				if (kinds.length === 0 && result?.fields !== undefined)
					fields.set(at, result.fields);
				continue;
			}
			const loaded = a[at]!;
			const isMethod = op[at] === Op.CallMethod;
			const guarded = isGuarded(module, ir, inputs, target, at);
			const known =
				returned !== undefined &&
				(!guarded ||
					target.certain ||
					(result !== undefined && isWorthGuessing(returned, ir.length)));
			let callee = entries.get(known);
			if (callee === undefined) {
				callee =
					callees.push({
						kind: "symbol",
						symbol,
						...(known ? { returns: returned.kinds } : {}),
						...(target.certain ? { certain: true } : {}),
						...(numeric === undefined ? {} : { entry: numeric }),
					}) - 1;
				entries.set(known, callee);
			}
			a[at] = callee;
			changed.push(at);
			if (known && returned.fields !== undefined) fields.set(at, returned.fields);
			if (!guarded) {
				changedOperands ||= readsCallee;
				op[at] = Op.Call;
				continue;
			}
			// A guarded value call keeps its read of the callee as the list's first operand.
			changedOperands ||= !readsCallee;
			op[at] = isMethod ? Op.GuardedCallMethod : Op.GuardedCallValue;
			const start = b[at]!;
			b[at] = ir.operands.length + added.length;
			added.push(loaded);
			for (let entry = 0; entry < c[at]!; entry++)
				added.push(ir.operands[start + entry]!);
			c[at]!++;
		}
	}
	if (changed.length === 0) return { linked: ir, reason: "values", changed };
	// Two targets can be about one call.
	const facts = recounted(ir, op, a, new Set(changed));
	if (fields.size > 0 && !lacksFamilyFlag(ir, FamilyFlag.namedReads))
		for (let index = 0; index < ir.length; index++) {
			if (op[index] !== Op.GetNamed) continue;
			const known = fields.get(a[index]!);
			const member = ir.names[b[index]!]!;
			if (known === undefined || !Object.hasOwn(known, member)) continue;
			c[index] = known[member]!;
			changed.push(index);
		}
	const operands = new Int32Array(ir.operands.length + added.length);
	operands.set(ir.operands);
	operands.set(added, ir.operands.length);
	return {
		linked: familyIr(ir, { ...ir, op, a, b, c, operands, callees }, facts),
		reason: changedOperands ? "operands" : "values",
		changed,
	};
}

/** Resolves reads and inserts the dependency bodies ahead of the entry's own evaluation. */
function linkInputs(
	ir: FamilyIr,
	inputs: FamilyInputs,
	revisits: OptionalRevisits,
): FamilyIr {
	if (!resolvesReads(inputs)) return ir;
	const graph = toGraph(ir);
	const operation = (op: number, position: number, a: number, b = 0, c = 0) => {
		const index = graph.op.push(op) - 1;
		graph.a.push(a);
		graph.b.push(b);
		graph.c.push(c);
		graph.position.push(position);
		return index;
	};
	// A handler reads the values a block held when its one throwing operation ran.
	// Rewrites put operations ahead of the one they replace, and some of those throw,
	// so a checked block ends at each throwing operation, with the block's handler.
	const endAtThrows = (block: number) => {
		const body = graph.blocks[block]!;
		const end = body[body.length - 1]!;
		if (graph.op[end] !== Op.Check) return;
		let last = body.length - 2;
		while (last >= 0 && !mayThrow(graph.op[body[last]!]!)) last--;
		let current = block;
		let start = 0;
		for (let at = 0; at < last; at++) {
			const index = body[at]!;
			if (!mayThrow(graph.op[index]!)) continue;
			const next = graph.blocks.push([]) - 1;
			graph.edges.push([]);
			const check = operation(Op.Check, graph.position[index]!, 0, next, graph.c[end]);
			graph.blocks[current] = [...body.slice(start, at + 1), check];
			current = next;
			start = at + 1;
		}
		if (current !== block) graph.blocks[current] = body.slice(start);
	};
	const direct = new Map<number, number>();
	// Reads of one cell have to name its module alike to be found equal.
	const bodies = new Map<string, number>();
	const bodyOf = (symbol: string): number => {
		let body = bodies.get(symbol);
		if (body === undefined) bodies.set(symbol, (body = symbolCallee(graph, symbol)));
		return body;
	};
	/** The values that are a constant object, each with what is known of it. */
	const objects = new Map<number, ObjectInput>();
	/** Those of them that something may have changed. */
	const guarded = new Set<number>();
	const readObject = (index: number, specifier: string | null, name: string) => {
		const object =
			inputs.objects && objectNamed(inputs.objects, readName(specifier, name));
		if (object === undefined) return;
		objects.set(index, object);
		if (object.guarded) guarded.add(index);
		// Like that of a `var`, such a read can't fail, so it goes once nothing uses it.
		if (object.made && graph.c[index]! >= 0) graph.c[index] = ~graph.c[index]!;
	};
	const blocks = graph.blocks.length;
	for (let block = 0; block < blocks; block++) {
		const body: Array<number> = [];
		const requireFields = (position: number, base?: string): number => {
			const fields: Array<number> = [];
			for (const { specifier, ...target } of inputs.requires ?? []) {
				if (target.base !== base) continue;
				const name = operation(Op.String, position, graph.names.push(specifier) - 1);
				body.push(name);
				let value: number;
				if (target.kind === "commonjs") {
					value = operation(
						Op.FunctionValue,
						position,
						graph.callees.push({ kind: "symbol", symbol: target.symbol }) - 1,
					);
				} else if (target.kind === "esm") {
					const key = operation(
						Op.String,
						position,
						graph.names.push(moduleFile(target.module)) - 1,
					);
					body.push(key);
					value = operation(
						Op.Runtime,
						position,
						runtime("moduleNamespace"),
						graph.operands.push(key) - 1,
						1,
					);
				} else if (target.kind === "resolve") {
					value = operation(Op.Undefined, position, 0);
				} else if (target.kind === "builtin") {
					value = operation(Op.String, position, graph.names.push(target.name) - 1);
				} else {
					const slot = operation(
						Op.Number,
						position,
						graph.constants.push(target.slot) - 1,
					);
					body.push(slot);
					value = operation(
						Op.Runtime,
						position,
						runtime("hostRead"),
						graph.operands.push(slot) - 1,
						1,
					);
				}
				body.push(value);
				const file =
					target.kind === "esm" || target.kind === "resolve"
						? operation(
								Op.String,
								position,
								graph.names.push(moduleFile(target.module)) - 1,
							)
						: operation(Op.Undefined, position, 0);
				body.push(file);
				fields.push(name, value, file);
			}
			const start = graph.operands.length;
			for (const field of fields) graph.operands.push(field);
			const array = operation(Op.Array, position, 0, start, fields.length);
			body.push(array);
			return array;
		};
		for (const index of graph.blocks[block]!) {
			const position = graph.position[index]!;
			const meta = inputs.importMeta;
			if (
				meta &&
				graph.op[index] === Op.Runtime &&
				graph.a[index] === runtime("importMeta")
			) {
				const string = (value: string | undefined) => {
					const item =
						value === undefined
							? operation(Op.Undefined, position, 0)
							: operation(Op.String, position, graph.names.push(value) - 1);
					body.push(item);
					return item;
				};
				const table = (entries: ReadonlyArray<readonly [string, string | undefined]>) => {
					const values = entries.flatMap(([key, value]) => [string(key), string(value)]);
					const operands = graph.operands.length;
					for (const value of values) graph.operands.push(value);
					const array = operation(Op.Array, position, 0, operands, values.length);
					body.push(array);
					return array;
				};
				const fields = meta.table.map(([, value]) => string(value));
				const names = meta.table.map(([name]) => ({ kind: "data" as const, name }));
				const mapStart = graph.operands.length;
				for (const field of fields) graph.operands.push(field);
				const map = operation(
					Op.Object,
					position,
					graph.literals.push(names) - 1,
					mapStart,
					fields.length,
				);
				body.push(map);
				const start = graph.b[index]!;
				const values = graph.operands.slice(start, start + graph.c[index]!);
				values.push(map, string(meta.scope), table(meta.patterns));
				graph.b[index] = graph.operands.push(...values) - values.length;
				graph.c[index] = values.length;
			}
			if (graph.op[index] === Op.ConstantRead) {
				const ref = graph.constantRefs[graph.a[index]!]!;
				const named = readName(ref.specifier, ref.name);
				const call = callNamed(inputs.calls, named);
				const live = inputs.moduleReads && moduleReadNamed(inputs.moduleReads, named);
				const namespace = inputs.namespaceReads?.find(
					(entry) =>
						entry.specifier === ref.specifier &&
						entry.name === ref.name &&
						entry.namespace === ref.namespace &&
						(!ref.namespace || entry.deferred === ref.deferred),
				);
				const host = inputs.hostReads && hostReadNamed(inputs.hostReads, named);
				if (ref.dynamic) {
					const imported = inputs.dynamicImports!.find(
						(entry) => entry.specifier === ref.specifier,
					)!;
					const specifier = operation(
						Op.String,
						position,
						graph.names.push(imported.specifier) - 1,
					);
					body.push(specifier);
					if (imported.importer !== undefined) {
						const importer = operation(
							Op.String,
							position,
							graph.names.push(sourceFile(imported.importer)) - 1,
						);
						body.push(importer);
						graph.op[index] = Op.Runtime;
						graph.a[index] = runtime("importRegisteredModule");
						graph.b[index] = graph.operands.push(specifier, importer) - 2;
						graph.c[index] = 2;
					} else {
						let module = operation(Op.Undefined, position, 0);
						body.push(module);
						if (imported.error !== undefined) {
							module = operation(
								Op.String,
								position,
								graph.names.push(imported.error) - 1,
							);
							body.push(module);
						} else if (imported.module !== undefined) {
							const key = operation(
								Op.String,
								position,
								graph.names.push(moduleFile(imported.module)) - 1,
							);
							module = operation(
								Op.Runtime,
								position,
								runtime("moduleNamespace"),
								graph.operands.push(key) - 1,
								1,
							);
							body.push(key, module);
						}
						const functions = imported.initializers.map((symbol) =>
							operation(
								Op.FunctionValue,
								position,
								graph.callees.push({ kind: "symbol", symbol }) - 1,
							),
						);
						body.push(...functions);
						const start = graph.operands.length;
						for (const initializer of functions) graph.operands.push(initializer);
						const array = operation(Op.Array, position, 0, start, functions.length);
						body.push(array);
						graph.op[index] = Op.Runtime;
						graph.a[index] = runtime("importModule");
						graph.b[index] = graph.operands.push(specifier, module, array) - 3;
						graph.c[index] = 3;
					}
				} else if (namespace !== undefined) {
					const key = operation(
						Op.String,
						position,
						graph.names.push(moduleFile(namespace.module)) - 1,
					);
					body.push(key);
					graph.op[index] = Op.Runtime;
					graph.a[index] = runtime(
						namespace.deferred ? "deferredNamespace" : "moduleNamespace",
					);
					graph.b[index] = graph.operands.push(key) - 1;
					graph.c[index] = 1;
				} else if (call !== undefined) {
					graph.op[index] = Op.FunctionValue;
					graph.a[index] =
						graph.callees.push({ kind: "symbol", symbol: call.symbol }) - 1;
					direct.set(index, graph.a[index]);
				} else if (host !== undefined) {
					const slot = operation(
						Op.Number,
						position,
						graph.constants.push(host.slot) - 1,
					);
					body.push(slot);
					graph.op[index] = Op.Runtime;
					graph.a[index] = runtime("hostRead");
					graph.b[index] = graph.operands.push(slot) - 1;
					graph.c[index] = 1;
				} else if (live !== undefined) {
					graph.op[index] = Op.ModuleRead;
					graph.a[index] = bodyOf(live.symbol);
					graph.b[index] = graph.names.push(ref.local ?? ref.name) - 1;
					graph.c[index] = live.slot;
					readObject(index, ref.specifier, ref.name);
				}
			} else if (graph.op[index] === Op.ModuleRead) {
				readObject(index, null, graph.names[graph.b[index]!]!);
			} else if (graph.op[index] === Op.GetNamed && objects.has(graph.a[index]!)) {
				const object = objects.get(graph.a[index]!)!;
				const value = propertyNamed(object, graph.names[graph.b[index]!]!)?.[1];
				const constant = value && decodeConstant(value);
				if (value !== undefined && !guarded.has(graph.a[index]!))
					makeConstant(graph, index, constant);
				else if (
					typeof constant === "number" &&
					Object.is(constant, constant & 0x7fff_ffff)
				)
					graph.c[index] = ~constant;
			} else if (
				graph.op[index] === Op.Param &&
				graph.a[index] === CommonJSParameter.require &&
				ir.name === COMMONJS_WRAPPER &&
				inputs.requires !== undefined
			) {
				const array = requireFields(position);
				const module = operation(Op.Param, position, CommonJSParameter.module);
				body.push(module);
				graph.op[index] = Op.Runtime;
				graph.a[index] = runtime("requireFunction");
				graph.b[index] = graph.operands.push(array, module) - 2;
				graph.c[index] = 2;
			} else if (
				graph.op[index] === Op.Runtime &&
				graph.a[index] === runtime("attachCreatedRequire")
			) {
				const require = graph.operands[graph.b[index]!]!;
				const base = graph.operands[graph.b[index]! + 1]!;
				const fields = requireFields(position, graph.names[graph.a[base]!]);
				graph.b[index] = graph.operands.push(require, fields) - 2;
			} else if (graph.op[index] === Op.CallValue) {
				const callee = direct.get(graph.a[index]!);
				if (callee !== undefined) {
					graph.op[index] = Op.Call;
					graph.a[index] = callee;
				}
			} else if (inputs.moduleGraph !== undefined && graph.op[index] === Op.Call) {
				const callee = graph.callees[graph.a[index]!]!;
				if (callee.kind === "local" && callee.family === MODULE_BODY) {
					const value = (op: number, a = 0, b = 0, c = 0) => {
						const item = operation(op, position, a, b, c);
						body.push(item);
						return item;
					};
					const array = (values: ReadonlyArray<number>) => {
						const start = graph.operands.length;
						for (const item of values) graph.operands.push(item);
						return value(Op.Array, 0, start, values.length);
					};
					const numbers = new Map<number, number>();
					const number = (constant: number) => {
						let item = numbers.get(constant);
						if (item === undefined)
							numbers.set(
								constant,
								(item = value(Op.Number, graph.constants.push(constant) - 1)),
							);
						return item;
					};
					const modules = array(
						inputs.moduleGraph.flatMap(({ symbol, requests }) => [
							symbol === undefined
								? value(Op.Undefined)
								: value(
										Op.FunctionValue,
										graph.callees.push({ kind: "symbol", symbol }) - 1,
									),
							array(requests.map(number)),
						]),
					);
					const namespaceOf = (id: string, name: RuntimeName) => {
						const key = value(Op.String, graph.names.push(moduleFile(id)) - 1);
						return value(Op.Runtime, runtime(name), graph.operands.push(key) - 1, 1);
					};
					const files: Array<number> = [];
					const aliases: Array<number> = [];
					const string = (text: string) => value(Op.String, graph.names.push(text) - 1);
					const importErrors = new Map(
						inputs.moduleGraph.flatMap(({ filename, importError }) =>
							filename !== undefined && importError !== undefined
								? [[filename, importError] as const]
								: [],
						),
					);
					const loaded = array(
						inputs.moduleGraph.flatMap(
							(
								{
									namespace,
									deferredNamespace,
									builtinNames,
									filename,
									importAliases,
									importError,
								},
								module,
							) => {
								const exports =
									namespace === undefined || importError !== undefined
										? undefined
										: namespaceOf(namespace, "moduleNamespace");
								if (filename !== undefined) {
									// A Script is never in the module map: a computed import of its file
									// loads the Module record, and the Script's path only keys its aliases.
									const path = string(sourceFile(filename));
									const registered =
										importError === undefined ? exports : string(importError);
									if (
										registered !== undefined &&
										!filename.startsWith("maligator:data:") &&
										!isLibraryModule(filename) &&
										scriptFile(filename) === undefined
									)
										files.push(path, registered);
									for (const [specifier, target] of importAliases ?? []) {
										const error = importErrors.get(target);
										aliases.push(
											path,
											string(specifier),
											error === undefined
												? namespaceOf(target, "moduleNamespace")
												: string(error),
										);
									}
								}
								return [
									...(exports === undefined
										? []
										: [
												exports,
												number(module),
												...(builtinNames ?? []).flatMap((name) => [
													value(Op.String, graph.names.push(name) - 1),
													exports,
												]),
											]),
									...(deferredNamespace === undefined || importError !== undefined
										? []
										: [
												namespaceOf(deferredNamespace, "deferredNamespace"),
												number(module),
											]),
								];
							},
						),
					);
					graph.op[index] = Op.Runtime;
					graph.a[index] = runtime("evaluateModuleGraph");
					const indexEntries =
						files.length === 0
							? value(Op.Undefined)
							: array([
									array(files),
									array(aliases),
									array((inputs.importConditions ?? ["node"]).map(string)),
									...(inputs.programPackages === undefined
										? []
										: [
												array(
													inputs.programPackages.map((text) =>
														text === undefined ? value(Op.Undefined) : string(text),
													),
												),
											]),
								]);
					graph.b[index] = graph.operands.push(modules, loaded, indexEntries) - 3;
					graph.c[index] = 3;
				}
			}
			body.push(index);
		}
		const inserted = body.length !== graph.blocks[block]!.length;
		graph.blocks[block] = body;
		if (inserted) endAtThrows(block);
	}
	if (
		inputs.initializers?.length ||
		inputs.namespaces?.length ||
		inputs.trackedEvaluation?.length
	) {
		const prefix: Array<number> = [];
		const append = (op: number, a = 0, b = 0, c = 0) => {
			const index = operation(op, ir.entry, a, b, c);
			prefix.push(index);
			return index;
		};
		const string = (value: string) => append(Op.String, graph.names.push(value) - 1);
		const number = (value: number) => append(Op.Number, graph.constants.push(value) - 1);
		const runtimeCall = (
			name:
				| "moduleNamespace"
				| "deferredNamespace"
				| "populateNamespace"
				| "evaluateModule"
				| "hostRead",
			operands: Array<number>,
		) =>
			append(
				Op.Runtime,
				runtime(name),
				graph.operands.push(...operands) - operands.length,
				operands.length,
			);
		const namespace = (id: string, deferred?: true) =>
			runtimeCall(deferred ? "deferredNamespace" : "moduleNamespace", [
				string(moduleFile(id)),
			]);
		const fn = (symbol: string) =>
			append(Op.FunctionValue, graph.callees.push({ kind: "symbol", symbol }) - 1);
		for (const definition of inputs.namespaces ?? []) {
			const object = namespace(definition.module, definition.deferred);
			const descriptors: Array<number> = [];
			for (const { name, binding } of definition.exports) {
				descriptors.push(string(name));
				if (binding.kind === "state") {
					descriptors.push(fn(binding.symbol), number(binding.slot));
					continue;
				}
				let value: number;
				if (binding.kind === "namespace")
					value = namespace(binding.module, binding.deferred);
				else if (binding.kind === "function") value = fn(binding.symbol);
				else if (binding.kind === "host")
					value = runtimeCall("hostRead", [number(binding.slot)]);
				else {
					const constant = decodeConstant(binding.value);
					if (typeof constant === "string") value = string(constant);
					else if (typeof constant === "number") value = number(constant);
					else if (typeof constant === "boolean")
						value = append(Op.Boolean, Number(constant));
					else value = append(constant === null ? Op.Null : Op.Undefined);
				}
				descriptors.push(value, append(Op.Undefined));
			}
			const start = graph.operands.length;
			for (const operand of descriptors) graph.operands.push(operand);
			const array = append(Op.Array, 0, start, descriptors.length);
			runtimeCall("populateNamespace", [object, array]);
		}
		prefix.push(
			...(inputs.initializers ?? []).map((symbol) =>
				operation(Op.Call, ir.entry, graph.callees.push({ kind: "symbol", symbol }) - 1),
			),
		);
		for (const symbol of inputs.trackedEvaluation ?? [])
			runtimeCall("evaluateModule", [fn(symbol)]);
		graph.blocks[0] = [...prefix, ...graph.blocks[0]!];
		endAtThrows(0);
	}
	const analysis = FamilyAnalysis.begin(ir, "optimize", revisits);
	const linked = analysis.layOut(graph);
	analysis.replace(linked).handOver();
	return optimize(linked, { revisits });
}

/** What a definition row says about the family's source besides its function. */
export interface RowSource {
	/** The module's source file, as `sourceFile` writes it. */
	readonly file: string;
	readonly origin: SourceOrigin;
	readonly positionCount: number;
	/** Where the position table starts, in bytes from the entry or, at launch, the row. */
	readonly positions: number;
	/** What the last rows of the position table say about copied bodies. */
	readonly copied?: PositionTable["copied"];
	/** The binding cells a module body owns. */
	readonly moduleCells?: number;
	/**
	 * In a launcher that evaluates the program through module records: how many, one
	 * per module of its graph.
	 */
	readonly moduleRecords?: number;
	readonly role?: ModuleRole;
	readonly workerAliases?: ReadonlyArray<string> | undefined;
	readonly preciseRoots?: true;
	readonly siteCount: number;
	readonly keyCount: number;
}

/**
 * A family's `MalPocDefinition` row with a zero entry, which a relocation fills in
 * an object and a runner fills in when it loads the portable record.
 */
export function definitionRow(ir: FamilyIr, source: RowSource): Uint8Array {
	const name = ir.functionName;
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
	const file = encoder.encode(source.file);
	const aliases = encoder.encode(
		source.workerAliases?.map((alias) => `${alias}\0`).join("") ?? "",
	);
	const padded = (bytes: number) =>
		Math.ceil(bytes / DEFINITION_ALIGNMENT) * DEFINITION_ALIGNMENT;
	const fileAt = DEFINITION_HEADER_SIZE + padded(nameBytes);
	const aliasesAt = fileAt + padded(file.length);
	const copied = source.copied ?? [];
	const copiedAt = aliasesAt + padded(aliases.length);
	const row = new Uint8Array(copiedAt + copied.length * COPIED_ROW_SIZE);
	const view = new DataView(row.buffer);
	const count = ir.constructible
		? namedFieldsOf(ir)
		: (source.moduleRecords ?? source.moduleCells ?? 0);
	if (count >= 2 ** (32 - DefinitionFlag.countShift))
		throw new Error(`unsupported module graph or module of ${count} records or bindings`);
	view.setInt32(DefinitionField.length, ir.functionLength, true);
	view.setInt32(DefinitionField.parameterCount, ir.params, true);
	view.setInt32(DefinitionField.nameLength, name.length, true);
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
	view.setInt32(DefinitionField.fileLength, file.length, true);
	view.setInt32(DefinitionField.workerAliasBytes, aliases.length, true);
	view.setInt32(DefinitionField.line, source.origin.line, true);
	view.setInt32(DefinitionField.column, source.origin.column, true);
	view.setInt32(DefinitionField.siteCount, source.siteCount, true);
	view.setInt32(DefinitionField.keyCount, source.keyCount, true);
	for (let index = 0; index < name.length; index++) {
		if (wide)
			view.setUint16(DEFINITION_HEADER_SIZE + 2 * index, name.charCodeAt(index), true);
		else row[DEFINITION_HEADER_SIZE + index] = name.charCodeAt(index);
	}
	row.set(file, fileAt);
	row.set(aliases, aliasesAt);
	view.setInt32(DefinitionField.copiedCount, copied.length, true);
	for (const [index, { caller, constructs }] of copied.entries()) {
		const at = copiedAt + index * COPIED_ROW_SIZE;
		view.setInt32(at + 8, caller, true);
		view.setInt32(at + 12, Number(constructs), true);
	}
	return row;
}
