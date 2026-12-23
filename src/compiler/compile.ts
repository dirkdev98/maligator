import {
	COPIED_ROW_SIZE,
	DEFINITION_ALIGNMENT,
	DEFINITION_HEADER_SIZE,
	DEFINITION_SECTION,
	DEFINITION_SEGMENT,
	DefinitionField,
	DefinitionFlag,
	definitionSymbol,
	SITE_SECTION,
	SITE_SEGMENT,
	SITE_SYMBOL,
} from "./abi.ts";
import type { SourceOrigin } from "./abi.ts";
import { FamilyAnalysis, OptionalRevisits } from "./analysis.ts";
import { verifyArm64ElfObject, writeArm64FamilyObject } from "./arm64-elf.ts";
import type { CallSites, ResultFact } from "./calls.ts";
import { familyBytes, growthLimit } from "./code-size.ts";
import { CodegenLimit, generate, GUARDED_READ_BYTES } from "./codegen.ts";
import {
	chooseCopies,
	copyBodies,
	sourcePosition,
	withCopiedPositions,
} from "./copies.ts";
import { CompileError } from "./diagnostics.ts";
import { EntryContradiction } from "./entries.ts";
import type { PrivateEntry } from "./entries.ts";
import { calleesWithin, decodeConstant } from "./facts.ts";
import type { FamilyInputs, ResolvedCall } from "./facts.ts";
import type { ModuleRole } from "./graph.ts";
import {
	CommonJSParameter,
	COMMONJS_WRAPPER,
	familySymbol,
	MODULE_BODY,
	scriptFile,
} from "./graph.ts";
import {
	calledSignature,
	compact,
	familyIr,
	guardedPrefix,
	isGuardedCall,
	mayThrow,
	Op,
	readsRegistersAlone,
	runtime,
	toGraph,
} from "./ir.ts";
import type { FamilyIr, PositionTable, RuntimeName, Signature } from "./ir.ts";
import { writeObject } from "./macho.ts";
import { optimize } from "./optimize.ts";
import type { ConstantValue } from "./optimize.ts";
import { stageTimer } from "./profile.ts";
import type { StageProfile } from "./profile.ts";
import { separableCalls, takeApart } from "./records.ts";
import type { SplitResult, SplitResults } from "./records.ts";
import type { AllocationMode } from "./regalloc.ts";
import { moduleFile, sourceFile } from "./source.ts";
import type { AnalyzedModule } from "./source.ts";
import { lowerSuspensions, releasesReceiver } from "./suspend.ts";
import { ANY, Type } from "./types.ts";
import { rowPointers, verifyObject, verifySsa } from "./verify.ts";
import type { RowTargets } from "./verify.ts";
import type { X64Features } from "./x64/codegen.ts";
import { emitFamilyX64 } from "./x64/compile.ts";
import { elfSymbol } from "./x64/elf.ts";

/**
 * The portable compile entry points a worker runs. They take bytes, ids and facts
 * and return bytes; file access, hashing, threads and storage stay with the host.
 */

export { analyzeModule, detectsModuleSyntax, moduleFile, sourceFile } from "./source.ts";
export type {
	AnalyzedModule,
	AnalyzeOptions,
	FamilySummary,
	ModuleConstant,
	ModuleOutline,
	ModuleShape,
} from "./source.ts";
export { familyInputs, localInputs, needsProgramFacts, solveProgram } from "./facts.ts";
export type { FamilyInputs, ProgramFacts } from "./facts.ts";
export type { StageProfile } from "./profile.ts";
export type { AllocationMode } from "./regalloc.ts";

/** The machine code, calling convention and object format a native family is emitted for. */
export type TargetOptions = (Arm64Target | Arm64ElfTarget | X64Target) & {
	readonly realms?: true;
};

/** AAPCS64 Mach-O objects for macOS `minimumOs` and later, linked against SDK `sdk`. */
export interface Arm64Target {
	readonly arch: "arm64";
	readonly format?: "macho";
	/** Emit only the baseline Armv8-A instruction set. */
	readonly baseline?: boolean;
	readonly minimumOs: string;
	readonly sdk: string;
	/** How code places values between operations; `linear-scan` unless set. */
	readonly allocation?: AllocationMode;
	readonly preciseRoots?: true;
}

/** Baseline AAPCS64 ELF objects for the Linux arm64 runtime pack. */
export interface Arm64ElfTarget {
	readonly arch: "arm64";
	readonly format: "elf";
	readonly allocation?: AllocationMode;
	readonly preciseRoots?: true;
}

/** System V ELF objects for x86-64, with the CPU features beyond the baseline they may use. */
export interface X64Target extends X64Features {
	readonly arch: "x86-64";
}

export interface EmittedFamily {
	readonly name: string;
	readonly symbol: string;
	/** A complete relocatable object in the target's format, holding only this family. */
	readonly object: Uint8Array;
	/** The unplaced text bytes; relocated fields are still zero. */
	readonly text: Uint8Array;
	/**
	 * Where `object` holds its definition row's origin. A build that reuses the object
	 * for a declaration that moved writes the new origin there with `stampOrigin`.
	 */
	readonly origin: number;
	readonly relocations: number;
	readonly frameSize: number;
	/** Symbols the object defines. */
	readonly defines: ReadonlyArray<string>;
	/** Symbols the object needs besides the pack's helpers, as `neededSymbols` lists them. */
	readonly references: ReadonlyArray<string>;
}

/**
 * What must be defined for an object's references. One object defines a function and
 * its definition row, so a function stands for both; every guarded call refers to both,
 * and a build's records hold these names for each family.
 */
export function neededSymbols(references: ReadonlySet<string>): Array<string> {
	const row = definitionSymbol("");
	return [...references]
		.filter(
			(symbol) => !(symbol.endsWith(row) && references.has(symbol.slice(0, -row.length))),
		)
		.sort();
}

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
	{ profile, keepCalls = false }: PlanOptions = {},
): FamilyPlan {
	const { id, role } = module.outline;
	const lap = stageTimer(profile);
	const symbol = familySymbol(id, role, name);
	const entry = module.entry(name);
	const body = module.family(name);
	const analyzed =
		entry?.signature === undefined
			? body
			: familyIr({ ...body, signature: entry.signature }, body);
	const sites = module.callSites(name);
	const symbolOf = (callee: FamilyIr["callees"][number]): string => {
		if (callee.kind === "local") return familySymbol(id, role, callee.family);
		if (callee.kind === "symbol") return callee.symbol;
		const input = inputs.calls.find(
			(entry) =>
				entry.specifier === callee.specifier && entry.imported === callee.imported,
		);
		if (!input) throw new Error(`${id}#${name}: no input for call of ${callee.imported}`);
		return input.symbol;
	};
	const separable = separateCalls(body, sites, inputs);
	const revisits = new OptionalRevisits(module.revisits(name));
	const copies = keepCalls
		? new Map()
		: chooseCopies(
				body,
				sites,
				inputs.targets ?? [],
				{
					isGuarded: (target, at) => isGuarded(module, body, inputs, target, at),
					calleeOf: (index) => symbolOf(body.callees[index]!),
					callbacks: () => passedCallbacks(module, name, sites),
					limits: module.limits,
				},
				revisits,
			);
	const linked = linkTargets(module, analyzed, sites, inputs, separable, copies);
	const {
		ir: called,
		positions: copied,
		separate,
	} = copies.size === 0
		? { ir: linked, positions: [], separate: separable }
		: copyBodies(linked, copies, separable, revisits);
	const returned =
		entry !== undefined && entry.fields.length > 0 ? entry.fields : undefined;
	const apart =
		separate.size === 0 && returned === undefined
			? called
			: takeRecordsApart(called, symbol, separate, returned);
	let ir = linkInputs(apart, inputs, revisits);
	if (ir === linked && analyzed === body && ir !== body) FamilyAnalysis.relink(body, ir);
	// The kinds of its parameters let an entry drop the conversions its body has.
	const shortens = ir === apart && (apart !== called || analyzed !== body);
	if (ir.constantRefs.length === 0 && (shortens || copies.size > 0)) {
		if (shortens) {
			ir = optimize(ir, { revisits });
			lap("optimize");
		}
		verifySsa(ir);
		lap("verify");
	}
	if (ir.constantRefs.length > 0) {
		const constants: Array<ConstantValue> = ir.constantRefs.map((ref) => {
			const input = inputs.constants.find(
				(entry) => entry.specifier === ref.specifier && entry.name === ref.name,
			);
			if (!input) throw new Error(`${id}#${name}: no input for constant ${ref.name}`);
			return decodeConstant(input.value);
		});
		ir = optimize(ir, { constants, revisits });
		lap("optimize");
		verifySsa(ir);
		lap("verify");
	}
	const resumable = lowerSuspensions(ir);
	if (resumable !== ir) {
		ir = resumable;
		lap("suspend");
		verifySsa(ir);
		lap("verify");
	}
	return {
		ir,
		symbol,
		reported: familySymbol(id, role, entry?.family ?? name),
		callees: ir.callees.map(symbolOf),
		numbers: inputs.numbers,
		...(entry === undefined ? {} : { returns: resultsOf(module, entry) }),
		positions: withCopiedPositions(module.positions(name), copied),
		sourceOffset: (position) => sourcePosition(position, copied),
		guards: () => guardsLeft(growthLimit(body, module.limits), linked, called),
		revisits: revisits.left,
	};
}

/** What the callers of a private entry read from the summaries about its results. */
function resultsOf(
	{ outline }: AnalyzedModule,
	{ family, fields, signature }: PrivateEntry,
): ReadonlyArray<number> {
	if (fields.length === 0) return [signature?.returns ?? ANY];
	const known = outline.families.find(({ name }) => name === family)?.calls?.result;
	return fields.map((name) => known?.fields?.[name] ?? ANY);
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
	if (ir.callees.some((callee) => callee.kind === "symbol" && callee.entry !== undefined))
		for (let index = 0; index < ir.length; index++) {
			const op = ir.op[index]!;
			if (op !== Op.Call && !isGuardedCall(op)) continue;
			const signature = calledSignature(ir, index);
			if (signature !== undefined) calls.push([index, signature]);
		}
	if (!promises && calls.length === 0) return;
	const analysis = FamilyAnalysis.begin(ir, "entries");
	// A Number travels unboxed, so a value that may be nothing at all doesn't stand for one.
	const keeps = (value: number | undefined, kinds: number) =>
		kinds === Type.number
			? value !== undefined && analysis.types[value] === kinds
			: ((value === undefined ? Type.undefined : analysis.types[value]!) & ~kinds) === 0;
	for (let index = 0; promises && index < ir.length; index++) {
		if (ir.op[index] !== Op.Return) continue;
		const others = ir.operands.subarray(ir.b[index], ir.b[index]! + ir.c[index]!);
		const wrong = [ir.a[index]!, ...others].findIndex(
			(value, at) => !keeps(value, returns[at]!),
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
		const wrong = parameters.findIndex((kinds, at) => !keeps(passed[at], kinds));
		if (wrong < 0) continue;
		const callee = ir.callees[ir.a[call]!]!;
		throw new EntryContradiction(
			callee.kind === "symbol" ? (callee.entry?.symbol ?? symbol) : symbol,
			`${ir.name}: v${call} passes something else as argument ${wrong}`,
		);
	}
	analysis.handOver();
}

/**
 * How many guards a family's code may get after copies of other functions made `linked`
 * into `called`, which count against the same limit.
 */
function guardsLeft(
	limit: ReturnType<typeof growthLimit>,
	linked: FamilyIr,
	called: FamilyIr,
): number {
	const copied = called === linked ? 0 : familyBytes(called) - familyBytes(linked);
	return Math.min(
		limit.operations - (called.length - linked.length),
		Math.floor((limit.bytes - copied) / GUARDED_READ_BYTES),
	);
}

function takeRecordsApart(
	ir: FamilyIr,
	symbol: string,
	calls: SplitResults,
	returned: ReadonlyArray<string> | undefined,
): FamilyIr {
	const analysis = FamilyAnalysis.begin(ir, "calls");
	const apart = takeApart(analysis, symbol, calls, returned);
	analysis.finish();
	return apart;
}

/** Whether a plan reads another module's facts, or evaluates other modules first. */
function resolvesReads(inputs: FamilyInputs): boolean {
	return (
		inputs.calls.length > 0 ||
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
	ir: FamilyIr,
	sites: CallSites,
	{ targets }: FamilyInputs,
): SplitResults {
	const calls = new Map<number, SplitResult>();
	for (const { request, entry } of targets ?? [])
		if (entry !== undefined && entry.fields.length > 0) {
			const result = { entry: entry.symbol, fields: entry.fields.map(([name]) => name) };
			for (const at of sites[request]!) calls.set(at, result);
		}
	if (calls.size === 0) return calls;
	const analysis = FamilyAnalysis.begin(ir, "calls");
	const separable = separableCalls(analysis, calls);
	analysis.handOver();
	return separable;
}

/** The functions of its module that a family passes to builtins, by the call that does. */
function passedCallbacks(
	{ outline }: AnalyzedModule,
	name: string,
	sites: CallSites,
): Array<readonly [symbol: string, at: number]> {
	const { calls } = outline.families.find((family) => family.name === name)!;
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
	if (!target.guarded || ir.op[at] === Op.CallMethod) return target.guarded;
	if (ir.op[loaded] === Op.FunctionValue) {
		const callee = ir.callees[ir.a[loaded]!]!;
		return (
			callee.kind !== "local" || familySymbol(id, role, callee.family) !== target.symbol
		);
	}
	if (ir.op[loaded] !== Op.ConstantRead) return true;
	const { specifier, name: imported } = ir.constantRefs[ir.a[loaded]!]!;
	return !calls.some(
		(call) => call.specifier === specifier && call.imported === imported,
	);
}

/**
 * Makes each resolved call of a family direct, and writes down what it returns where the
 * types of the family are read from. A guard compares the function the call already
 * loaded, so the read before it, and everything that read can run, stays. No value moves,
 * so only the columns that change are copied. A call in `copies` keeps its form, which is
 * what it does when its guard fails.
 */
function linkTargets(
	module: AnalyzedModule,
	ir: FamilyIr,
	sites: CallSites,
	inputs: FamilyInputs,
	separate: SplitResults,
	copies: ReadonlyMap<number, unknown>,
): FamilyIr {
	const { targets } = inputs;
	// An exact call already names its callee, so a body it may copy links nothing.
	if (
		targets === undefined ||
		targets.every(
			({ guarded, entry, result }) =>
				!guarded && entry === undefined && result === undefined,
		)
	)
		return ir;
	const op = ir.op.slice();
	const a = ir.a.slice();
	const b = ir.b.slice();
	const c = ir.c.slice();
	const callees = [...ir.callees];
	const added: Array<number> = [];
	const fields = new Map<number, Readonly<Record<string, number>>>();
	for (const target of targets) {
		const { request, symbol, result, entry } = target;
		const entries = new Map<boolean, number>();
		let separated: number | undefined;
		const numeric =
			entry?.signature !== undefined && entry.fields.length === 0
				? { symbol: entry.symbol, signature: entry.signature }
				: undefined;
		// With these arguments the result is a Number, whatever other calls return.
		const returned =
			numeric?.signature.returns === Type.number ? { kinds: Type.number } : result;
		for (const at of sites[request]!) {
			if (copies.has(at)) continue;
			if (entry !== undefined && separate.has(at)) {
				const kinds = entry.fields.map(([, known]) => known);
				separated ??=
					callees.push({
						kind: "symbol",
						symbol: entry.symbol,
						returns: kinds[0]!,
						fields: kinds,
						...(entry.signature === undefined
							? {}
							: { entry: { symbol: entry.symbol, signature: entry.signature } }),
					}) - 1;
				a[at] = separated;
				continue;
			}
			const loaded = a[at]!;
			const isMethod = op[at] === Op.CallMethod;
			const guarded = isGuarded(module, ir, inputs, target, at);
			const known =
				returned !== undefined &&
				(!guarded || (result !== undefined && isWorthGuessing(returned, ir.length)));
			let callee = entries.get(known);
			if (callee === undefined) {
				callee =
					callees.push({
						kind: "symbol",
						symbol,
						...(known ? { returns: returned.kinds } : {}),
						...(numeric === undefined ? {} : { entry: numeric }),
					}) - 1;
				entries.set(known, callee);
			}
			a[at] = callee;
			if (known && returned.fields !== undefined) fields.set(at, returned.fields);
			if (!guarded) {
				op[at] = Op.Call;
				continue;
			}
			op[at] = isMethod ? Op.GuardedCallMethod : Op.GuardedCallValue;
			const start = b[at]!;
			b[at] = ir.operands.length + added.length;
			added.push(loaded);
			for (let entry = 0; entry < c[at]!; entry++)
				added.push(ir.operands[start + entry]!);
			c[at]!++;
		}
	}
	if (fields.size > 0)
		for (let index = 0; index < ir.length; index++) {
			if (op[index] !== Op.GetNamed) continue;
			const known = fields.get(a[index]!);
			const member = ir.names[b[index]!]!;
			if (known !== undefined && Object.hasOwn(known, member)) c[index] = known[member]!;
		}
	const operands = new Int32Array(ir.operands.length + added.length);
	operands.set(ir.operands);
	operands.set(added, ir.operands.length);
	return familyIr(ir, { ...ir, op, a, b, c, operands, callees });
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
				values.push(map, string(meta.manifest), string(meta.scope), table(meta.patterns));
				graph.b[index] = graph.operands.push(...values) - values.length;
				graph.c[index] = values.length;
			}
			if (graph.op[index] === Op.ConstantRead) {
				const ref = graph.constantRefs[graph.a[index]!]!;
				const call = inputs.calls.find(
					(entry) => entry.specifier === ref.specifier && entry.imported === ref.name,
				);
				const live = inputs.moduleReads?.find(
					(entry) => entry.specifier === ref.specifier && entry.name === ref.name,
				);
				const namespace = inputs.namespaceReads?.find(
					(entry) =>
						entry.specifier === ref.specifier &&
						entry.name === ref.name &&
						entry.namespace === ref.namespace &&
						(!ref.namespace || entry.deferred === ref.deferred),
				);
				const host = inputs.hostReads?.find(
					(entry) => entry.specifier === ref.specifier && entry.name === ref.name,
				);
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
					let module = operation(Op.Undefined, position, 0);
					body.push(module);
					if (imported.error !== undefined) {
						module = operation(Op.String, position, graph.names.push(imported.error) - 1);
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
					graph.a[index] =
						graph.callees.push({ kind: "symbol", symbol: live.symbol }) - 1;
					graph.b[index] = graph.names.push(ref.local ?? ref.name) - 1;
					graph.c[index] = live.slot;
				}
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
	return optimize(compact(graph), { revisits });
}

/** A diagnostic at a source offset of the module. */
export function sourceDiagnostic(
	module: AnalyzedModule,
	position: number,
	message: string,
): CompileError {
	const before = module.text.slice(0, position).split("\n");
	return new CompileError([
		{
			file: module.outline.id,
			line: before.length,
			column: before[before.length - 1]!.length + 1,
			message,
		},
	]);
}

/**
 * Emits one family as machine code: its plan, with the capture layout or slots from
 * `inputs`, lowered for `target` into a complete object, which is verified before it
 * is returned.
 */
export function emitFamily(
	module: AnalyzedModule,
	name: string,
	inputs: FamilyInputs,
	target: TargetOptions,
	profile?: StageProfile,
): EmittedFamily {
	if (target.arch === "x86-64")
		return emitFamilyX64(module, name, inputs, target, profile);
	const plan = planFamily(module, name, inputs, {
		profile,
		keepCalls: target.realms === true,
	});
	checkEntries(plan);
	const { ir, symbol, callees, positions } = plan;
	const { id, role } = module.outline;
	const lap = stageTimer(profile);
	const references = new Set<string>();
	const definitions = ir.closures.map((closure) =>
		definitionSymbol(familySymbol(id, role, closure)),
	);
	const definition = definitionSymbol(symbol);
	const reported = definitionSymbol(plan.reported);
	references.add(reported);
	let machine;
	try {
		machine = generate(
			ir,
			{
				row: definition,
				reported,
				positions,
				callee: (index) => {
					const called = calledSymbol(plan, index);
					references.add(called);
					return called;
				},
				definition: (index) => {
					references.add(definitions[index]!);
					return definitions[index]!;
				},
				calleeRow: (index) => {
					const row = definitionSymbol(callees[index]!);
					references.add(row);
					return row;
				},
				guards: plan.guards,
				revisits: plan.revisits,
				layout: inputs.layout,
				slots: new Map(inputs.slots),
			},
			{
				...(target.allocation ? { allocation: target.allocation } : {}),
				...(target.realms ? { realms: true } : {}),
				baseline: target.format === "elf" || target.baseline === true,
				...(target.preciseRoots ? { preciseRoots: true } : {}),
			},
		);
	} catch (error) {
		if (error instanceof CodegenLimit)
			throw sourceDiagnostic(module, plan.sourceOffset(error.position), error.message);
		throw error;
	}
	const targets = rowTargets(plan, references);
	references.delete(symbol);
	references.delete(definition);
	lap("encode");

	// Every family carries its definition row, which the pack turns into a runtime
	// function before the program starts, to create its closures and name its frames.
	const sites = machine.sites.length > 0;
	const row = definitionRow(ir, {
		file: sourceFile(id),
		origin: module.origin(name),
		positionCount: machine.positionCount,
		positions: machine.codeSize,
		copied: positions.copied,
		moduleCells: name === MODULE_BODY ? (module.outline.moduleCells ?? 0) : 0,
		...(inputs.moduleGraph ? { moduleRecords: inputs.moduleGraph.length } : {}),
		role,
		workerAliases: inputs.workerAliases,
		...(target.preciseRoots ? { preciseRoots: true } : {}),
		siteCount: machine.siteCount,
		keyCount: machine.keyCount,
	});
	const names =
		target.format === "elf"
			? {
					symbol: elfSymbol(symbol),
					definition: elfSymbol(definition),
					references: new Set([...references].map(elfSymbol)),
				}
			: { symbol, definition, references };
	const written =
		target.format === "elf"
			? writeArm64FamilyObject(machine, row, names, elfTargets(targets))
			: writeObject({
					text: {
						segment: "__TEXT",
						name: "__text",
						bytes: machine.code,
						relocations: machine.relocations,
					},
					data: {
						segment: DEFINITION_SEGMENT,
						name: DEFINITION_SECTION,
						bytes: row,
						relocations: rowPointers(row.length, symbol, targets).map((pointer) => ({
							...pointer,
							kind: "pointer64",
						})),
					},
					...(sites
						? {
								sites: {
									segment: SITE_SEGMENT,
									name: SITE_SECTION,
									bytes: machine.sites,
									relocations: [],
								},
							}
						: {}),
					symbols: [
						{ name: symbol, section: "text", offset: 0 },
						{ name: definition, section: "data", offset: 0 },
						...(sites
							? [{ name: SITE_SYMBOL, section: "sites" as const, offset: 0, local: true }]
							: []),
					],
					minimumOs: target.minimumOs,
					sdk: target.sdk,
				});
	lap("object");
	if (target.format === "elf")
		verifyArm64ElfObject(written.bytes, names, machine, elfTargets(targets));
	else
		verifyObject(written.bytes, {
			symbol,
			definition,
			rows: targets,
			...(sites ? { sites: machine.sites.length } : {}),
			references: new Set([...references, symbol]),
			frameSize: machine.frameSize,
		});
	lap("verify");
	return {
		name,
		symbol: names.symbol,
		object: written.bytes,
		text: written.bytes.subarray(
			written.textOffset,
			written.textOffset + written.textSize,
		),
		origin: written.dataOffset! + DefinitionField.line,
		relocations: machine.relocations.length + 1 + targets.copied.length,
		frameSize: machine.frameSize,
		defines: [names.symbol, names.definition],
		references: neededSymbols(names.references),
	};
}

/**
 * The definition rows a family's own names. An object that names one needs that function,
 * like a guarded call.
 */
export function rowTargets(
	{ positions: { copied = [] }, numbers }: FamilyPlan,
	references: Set<string>,
): RowTargets {
	const rowOf = (symbol: string) => {
		const row = definitionSymbol(symbol);
		references.add(symbol).add(row);
		return row;
	};
	return {
		copied: copied.map(({ symbol }) => rowOf(symbol)),
		numbers: numbers === undefined ? undefined : rowOf(numbers),
	};
}

export function elfTargets({ copied, numbers }: RowTargets): RowTargets {
	return {
		copied: copied.map(elfSymbol),
		numbers: numbers === undefined ? undefined : elfSymbol(numbers),
	};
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
	const cells = source.moduleRecords ?? source.moduleCells ?? 0;
	if (cells >= 2 ** (32 - DefinitionFlag.moduleCellShift))
		throw new Error(`unsupported module graph or module of ${cells} records or bindings`);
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
			(cells << DefinitionFlag.moduleCellShift),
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
	copied.forEach(({ caller }, index) =>
		view.setInt32(copiedAt + index * COPIED_ROW_SIZE + 8, caller, true),
	);
	return row;
}
