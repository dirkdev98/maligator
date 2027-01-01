import { ffiModuleName } from "../../ffi/module-contract.ts";
import { PositionName } from "../abi.ts";
import type {
	AnalyzeOptions,
	LoweredModule,
	ModuleConstant,
	ModuleShape,
} from "../analyzed-module.ts";
import type { ConstantObject } from "../constant-objects.ts";
import { publishesContracts } from "../contracts.ts";
import { CompileError } from "../diagnostics.ts";
import type { Diagnostic } from "../diagnostics.ts";
import { EMBED_MODULE_PREFIX } from "../embed-requests.ts";
import { evalImportReader } from "../eval-call-emission.ts";
import { readsOf } from "../facts.ts";
import { fingerprint } from "../fingerprint.ts";
import { runGrammar } from "../frontend-grammar.ts";
import type { FrontendProfile } from "../frontend-profile.ts";
import { gettersIn } from "../getter-reads.ts";
import {
	COMMONJS_WHOLE,
	COMMONJS_WRAPPER,
	CommonJSParameter,
	ENTRY_LAUNCHER,
	familySymbol,
	isEntryRole,
	isProjectModule,
	isTypeScript,
	MODULE_BODY,
	MODULE_INSTANTIATE,
} from "../graph.ts";
import type { ExportInterface, ModuleRole } from "../graph.ts";
import { GlobalRead, moduleCell, NO_SOURCE, Op } from "../ir.ts";
import { jsonErrorOffset } from "../json-diagnostics.ts";
import { LIMITS } from "../limits.ts";
import { mayWriteLocked } from "../locked-write-policy.ts";
import {
	locate,
	optimizeDeclaration,
	reconstructFamily,
	reconstructionInputs,
	relativePosition,
} from "../lowered-declaration.ts";
import type {
	LoweredDeclaration,
	LoweredFamily,
	OptimizeDeclarationInputs,
	OptimizedFamily,
} from "../lowered-declaration.ts";
import {
	emitCommonJSBody,
	emitCommonJSJson,
	emitHoistedModuleFunction,
	emitLoadedModule,
	emitModuleLauncher,
	moduleExportSlot,
} from "../module-body-emission.ts";
import { linkExport } from "../module-graph.ts";
import type { LinkExport, ModuleGraphFacts, ModuleLinks } from "../module-graph.ts";
import {
	emitModuleNameRead,
	GLOBAL_MODULE_TARGET,
	isImmutableGlobal,
	projectModuleTarget,
} from "../module-names.ts";
import type { ModuleBinding, ModuleCell, ModuleTarget } from "../module-names.ts";
import {
	declarationSites,
	describesCallsIn,
	finalizeModuleOutline,
	selectPendingDeclarations,
} from "../module-outline.ts";
import type { ModuleOutlineUnit, OptimizedDeclaration } from "../module-outline.ts";
import {
	canonicalHostSpecifier,
	HOST_IMPORTS,
	hostImportSlot,
	NODE_HOST_NAMESPACE,
} from "../node-host.ts";
import { stageTimer } from "../profile.ts";
import { moduleFile, requestKey, sourceFile } from "../request-names.ts";
import { lineStarts, spelledIn } from "../source-locations.ts";
import { SsaBuilder } from "../ssa.ts";
import { ANY, Type } from "../value-types.ts";
import { VerificationError } from "../verify-ssa.ts";
import { VIEW_NAMES } from "../views.ts";
import { rejectDynamicCode } from "./dynamic-code-audit.ts";
import { callerAnswer, lexicalConflicts } from "./eval-context.ts";
import { familyKey } from "./family-identity.ts";
import {
	declarationSummaryInputs,
	optimizationKey,
	openFinalFamily,
	pendingFamilies,
	runFamilyBatches,
	runPendingFamilies,
} from "./family-store.ts";
import type {
	FamilyBatches,
	FamilyWalk,
	FamilyStore,
	FamilyWalkOptions,
	PreparedFamily,
	StoredDeclaration,
	StoredFamily,
} from "./family-store.ts";
import type { FamilyReuseWork } from "./family-work.ts";
import type { ModuleContext } from "./family.ts";
import { BodyFlag, BodyReader, Header, HirOp, LocalKind, outerNames } from "./hir.ts";
import type { FunctionHir, SealedBody } from "./hir.ts";
import { declaredFamily, joinFamilies, moduleContext } from "./lower.ts";
import type { LoweredFunction, Placement } from "./lower.ts";
import { bindModuleEmbeds } from "./module-embed.ts";
import type {
	GeneratedModule,
	ModuleBodyPlacement,
	ModulePlacement,
	PlacedEmbed,
} from "./module-emission.ts";
import {
	enumFields,
	foldPrivateModuleEnums,
	isEnumTable,
	mayExportConstants,
	moduleEnums,
} from "./module-enums.ts";
import type { ModuleEnum } from "./module-enums.ts";
import {
	moduleConstant,
	moduleFirstReads,
	functionMentions,
	moduleMentions,
	moduleReach,
	initialView,
	valueKinds,
} from "./module-facts.ts";
import type { FirstReadsItem, InertReads, Mentions } from "./module-facts.ts";
import { bindModuleLinks } from "./module-links.ts";
import type { RejectModule } from "./module-links.ts";
import { moduleLoaders } from "./module-loaders.ts";
import type { LoaderWork } from "./module-loaders.ts";
import { moduleLockedWrites } from "./module-locked-writes.ts";
import {
	initializerRunsNoCode,
	moduleObject,
	moduleObjectFields,
	modulePrimitive,
} from "./module-object.ts";
import type { ModuleObject } from "./module-object.ts";
import { moduleRequires, projectRequires } from "./module-require.ts";
import { DEFAULT_LOCAL, NO_SLOT } from "./module-syntax.ts";
import type { ModuleStatement } from "./module-syntax.ts";
import { NameTable } from "./names.ts";
import { bindNamespaceMembers } from "./namespace-members.ts";
import { reboundAmong } from "./parse-work.ts";
import { parseProgram } from "./parser.ts";
import type { ParsedFunction, ParsedProgram } from "./parser.ts";
import { rejectionDiagnostic } from "./rejection-diagnostics.ts";
import { Rejection } from "./rejection.ts";
import { Context } from "./resident.ts";
import type { ResidentModule } from "./resident.ts";
import { evalContext, scriptBody } from "./script.ts";
import { ErasedText } from "./type-syntax-edits.ts";
import { verifyFunction } from "./verify-hir.ts";

type LoweredUnit = LoweredFunction & Pick<LoweredDeclaration, "local">;

interface PendingDeclaration {
	readonly walk: FamilyWalk;
	/** Joins its families, or reports what is wrong with them. */
	finish(): LoweredUnit | undefined;
}

interface Unit extends ModuleOutlineUnit {
	readonly start: number;
	readonly end: number;
	readonly run: (only?: FamilyWalkOptions["only"]) => LoweredUnit | PendingDeclaration;
}

interface SourceSpan {
	readonly start: number;
	readonly end: number;
}

interface Declarator {
	readonly name: string;
	readonly slot: number;
	readonly start: number;
	readonly first?: number;
	readonly from: number;
	readonly to: number;
	readonly statement: ModuleStatement;
	readonly kind: number;
	readonly initialized: boolean;
	readonly end: number;
	readonly resource?: true;
	readonly pattern?: ReadonlyArray<readonly [from: number, to: number]>;
	readonly enum?: ModuleEnum;
}

interface Initializer {
	readonly read?: string;
	readonly closure?: { readonly written: FunctionHir; readonly origin: number };
	readonly object?: ModuleObject;
	effectiveKind?: number;
	inertReads?: ReadonlyArray<number>;
}

export interface LowerModuleOptions {
	readonly names?: NameTable;
	readonly parsed?: ParsedProgram | Rejection;
	readonly frontend?: FrontendProfile;
	readonly loaderWork?: LoaderWork;
	/** The version that the parse could take functions from. */
	readonly before?: ResidentModule;
	/** Whether functions of `before` come from storage, where nothing checked what is in them. */
	readonly isRestored?: boolean;
	readonly familyStore?: FamilyStore;
	readonly familyWork?: () => FamilyReuseWork;
	/** Test-only: a declaration counts as unchanged if its text is, whatever its names stand for. */
	readonly ignoresBindings?: boolean;
}

const encoder = new TextEncoder();
/** What a module has that gives a worker a file without `import.meta`. */
const WORKER_BASES = ["worker_threads", "__dirname", "__filename"];
const NO_NAMES: ReadonlyMap<number, string> = new Map();
const NO_SPELLINGS: LoweredFamily["names"] = {
	[PositionName.called]: NO_NAMES,
	[PositionName.iterated]: NO_NAMES,
	[PositionName.private]: NO_NAMES,
};
const NO_MENTIONS: Mentions = { names: [], directEval: false };

/**
 * The program without the sites in functions that a script has no use for: of those with one name
 * it only has the last.
 */
function withoutReplaced(
	{ program, functions }: ParsedProgram,
	kept: ReadonlyArray<ParsedFunction>,
): ParsedProgram["program"] {
	const { dynamicImports, templates } = program;
	if (kept.length === functions.length) return program;
	const needed = new Set(kept);
	const replaced = functions.filter((each) => !needed.has(each));
	const isKept = (at: number) => {
		let low = 0;
		let high = replaced.length;
		while (low < high) {
			const middle = (low + high) >>> 1;
			if (replaced[middle]!.end <= at) low = middle + 1;
			else high = middle;
		}
		return low === replaced.length || at < replaced[low]!.start;
	};
	return {
		...program,
		dynamicImports: dynamicImports?.filter(({ start }) => isKept(start)),
		templates: templates?.filter(isKept),
	};
}

/** Lowers declarations with the imports and binding facts of the complete module. */
export function lowerModule(
	id: string,
	role: ModuleRole,
	input: string,
	options: AnalyzeOptions,
	context?: LowerModuleOptions,
): LoweredModule;
export function lowerModule(
	id: string,
	role: ModuleRole,
	input: string,
	options: AnalyzeOptions,
	context: LowerModuleOptions,
	batches: FamilyBatches,
): Promise<LoweredModule>;
export function lowerModule(
	id: string,
	role: ModuleRole,
	input: string,
	options: AnalyzeOptions,
	context?: LowerModuleOptions,
	batches?: FamilyBatches,
): LoweredModule | Promise<LoweredModule> {
	const steps = lowerModuleSteps(id, role, input, options, context);
	let step = steps.next();
	while (!step.done) step = steps.next({ batches });
	return step.value;
}

/** What a module that waits for its placement goes on with. */
export interface GraphPlacement {
	readonly facts?: ModuleGraphFacts;
	/** Shares the families of the job that places the module, which may not have opened it. */
	readonly batches?: FamilyBatches;
}

/**
 * `lowerModule` in two steps. It stops once where the module is parsed and bound, with what
 * the module tells of the graph, and goes on with what the graph says of the module: where
 * its bindings live follows from that. Without an answer it assumes what any graph could
 * make of the module.
 */
export function* lowerModuleSteps(
	id: string,
	role: ModuleRole,
	input: string,
	options: AnalyzeOptions,
	context: LowerModuleOptions = {},
): Generator<ModuleLinks, LoweredModule | Promise<LoweredModule>, GraphPlacement> {
	if (context.parsed instanceof Rejection) throw context.parsed;
	let erased: ErasedText | undefined;
	const names = context.parsed?.names ?? context.names ?? new NameTable(0);
	const script = options.script !== undefined;
	const json = options.commonJS !== undefined && id.endsWith(".json");
	const runtimeSource =
		options.loaded === true ||
		options.runtimeScript === true ||
		options.evalCode !== undefined;
	const profile = options.profile ?? context.frontend;
	const lap = profile && stageTimer(profile);
	const parsed =
		context.parsed ??
		runGrammar(
			context.frontend,
			"module",
			script ? "script" : options.commonJS ? "commonjs" : "module",
			json ? "" : input,
			parseProgram,
			{
				goal: script || options.commonJS ? "script" : "module",
				strict: options.script === "strict",
				dialect:
					!options.runtimeScript && options.evalCode === undefined && isTypeScript(id)
						? "typescript"
						: "javascript",
				commonJS: options.commonJS !== undefined,
				runtimeImports: runtimeSource,
				aliases: options.aliases,
				names,
				eval: evalContext(options.evalCode),
				directEval: options.evalPolicy === true || runtimeSource,
				completes: options.runtimeScript === true || options.evalCode !== undefined,
				isDynamicFunction: options.dynamicFunction,
				work: context.frontend?.bodies(),
			},
		);
	if (context.parsed === undefined) lap?.("parse");
	if (parsed instanceof Rejection) throw parsed;
	const { typeEdits } = parsed;
	const commonJS =
		options.commonJS === undefined ? undefined : [...COMMONJS_WHOLE, ...options.commonJS];
	const layout = typeof options.evalCode === "object" ? options.evalCode : undefined;
	const written = script
		? scriptBody(parsed, options.evalCode !== undefined, layout)
		: undefined;
	const writtenFunctions = written?.functions ?? parsed.functions;
	const program = withoutReplaced(parsed, writtenFunctions);
	const functions: ReadonlyArray<ParsedFunction> =
		commonJS === undefined
			? writtenFunctions
			: [
					{
						body: program.body,
						functions: program.functions,
						start: 0,
						end: input.length,
					},
				];
	let statements =
		commonJS === undefined ? (written?.statements ?? program.statements) : [];
	const lines = json ? lineStarts(input) : program.lineStarts;
	const reader = new BodyReader(program.body, names);
	const strict =
		commonJS !== undefined || (reader.header(Header.flags) & BodyFlag.strict) !== 0;
	const diagnostics: Array<Diagnostic> = [];
	const reject: RejectModule = (offset, message, earlyError) => {
		const { line, column } =
			offset === NO_SOURCE ? { line: 0, column: 0 } : locate(lines, offset);
		diagnostics.push({
			file: id,
			line,
			column: column + 1,
			message,
			...(earlyError ? { earlyError } : {}),
		});
	};
	const scope = new Map<string, ModuleBinding>();
	const embeds = bindModuleEmbeds(id, text, program, parsed.functions, names);
	const bodyEmbeds = embeds.reads.get(program.body);
	const links = bindModuleLinks(
		program,
		names,
		scope,
		role,
		options,
		reject,
		embeds.requests,
	);
	if (diagnostics.length) throw new CompileError(diagnostics);
	const { imports: linkedImports, exports, hostInitializers, requestCells } = links;
	const limits = LIMITS[options.limits ?? "standard"];
	const facts = functions.map((written) => {
		const child = new BodyReader(written.body, names);
		const number = child.tableName(child.header(Header.name));
		const name = names.text(number);
		if (!script)
			scope.set(name, { kind: "function", family: name, early: true, immutable: false });
		return {
			written,
			name,
			number,
			mentions: functionMentions(written, names, embeds.reads),
		};
	});
	let writtenDeclarators = commonJS === undefined ? declarators() : [];
	const moduleEval =
		(script
			? program.inlineEval
			: (reader.header(Header.flags) & BodyFlag.containsDirectEval) !== 0) ||
		facts.some(({ mentions }) => mentions.directEval);
	const nestedWrites = new Set<string>();
	for (const { mentions } of facts)
		for (const name of mentions.writes ?? []) nestedWrites.add(names.text(name));
	const named = () =>
		script ? [] : writtenDeclarators.filter(({ slot }) => slot !== NO_SLOT);
	let declarations = named();
	const repeatedSlots = new Set(program.repeatedVariables?.map(({ slot }) => slot));
	const possibleEnums =
		!moduleEval && declarations.length > 0
			? moduleEnums(program, names, options.mutablePrimordials !== true, parsed.functions)
			: [];
	// Candidate assignments are absent during the uniqueness check. Rejected candidates keep their writes.
	const enumAssignments = new Map<number, string | undefined>();
	for (const { assignment } of possibleEnums)
		if (assignment !== undefined) enumAssignments.set(assignment, undefined);
	const writes = new Set<string>();
	for (const { name, pc, kind } of program.bindingWrites) {
		const text = names.text(name);
		if (kind !== "root") nestedWrites.add(text);
		else if (enumAssignments.has(pc)) enumAssignments.set(pc, text);
		else writes.add(text);
	}
	const enumLiterals = new Map<number, ModuleEnum>();
	let enumSkips: ReadonlyMap<number, number> | undefined;
	if (possibleEnums.length > 0) {
		const bySlot = Map.groupBy(declarations, ({ slot }) => slot);
		const byDeclaration = new Map<number, ModuleEnum>();
		const byStatement = new Map<ModuleStatement, ModuleStatement>();
		const consumed = new Set<ModuleStatement>();
		const accepted = new Map<number, number>();
		for (const literal of possibleEnums) {
			const { slot } = literal.declaration;
			const name = reader.bindingName(slot);
			if (
				bySlot.get(slot)?.length !== 1 ||
				repeatedSlots.has(slot) ||
				writes.has(name) ||
				nestedWrites.has(name)
			)
				continue;
			enumLiterals.set(literal.from, literal);
			byDeclaration.set(slot, literal);
			accepted.set(literal.from, literal.to);
			if (literal.assignment !== undefined) enumAssignments.delete(literal.assignment);
			const following = literal.following;
			if (following !== undefined) {
				consumed.add(following);
				byStatement.set(literal.statement, {
					...literal.statement,
					end: following.end,
					to: following.to,
				});
			}
		}
		if (enumLiterals.size > 0) {
			enumSkips = accepted;
			statements = statements
				.filter((statement) => !consumed.has(statement))
				.map((statement) => byStatement.get(statement) ?? statement);
			writtenDeclarators = writtenDeclarators.map((item) => {
				const literal = byDeclaration.get(item.slot);
				const statement = byStatement.get(item.statement) ?? item.statement;
				return literal === undefined
					? statement === item.statement
						? item
						: { ...item, statement }
					: { ...item, statement, initialized: true, enum: literal };
			});
			declarations = named();
		}
	}
	for (const name of enumAssignments.values()) if (name !== undefined) writes.add(name);
	for (const { name } of declarations) scope.set(name, { kind: "module-lexical" });
	const requireSites =
		commonJS === undefined || runtimeSource || program.moduleRequire === undefined
			? undefined
			: moduleRequires(
					input,
					program,
					names,
					program.moduleRequire === "spelled",
					context.frontend,
				);
	const exportPositions: Array<{
		readonly exported: string;
		readonly local: string;
		readonly start: number;
		/** Where a list of exports names the variable. */
		readonly read: number;
		/** Whether the declaration of the variable exports it. */
		readonly isDeclared: boolean;
	}> = [];
	for (const { written, name } of facts)
		if (written.exportedAs !== undefined)
			exportPositions.push({
				exported: names.text(written.exportedAs),
				local: name,
				start: written.start,
				read: written.start,
				isDeclared: false,
			});
	for (const { name, slot, statement, start } of declarations)
		if (statement.exported)
			exportPositions.push({
				exported: statement.kind === "default" ? "default" : name,
				local: name,
				start,
				// A `var` counts as one of the whole file.
				read: reader.localKind(slot) === LocalKind.variable ? 0 : start,
				isDeclared: statement.kind === "declaration",
			});
	for (const link of program.links)
		if (link.kind === "named" && link.request === undefined)
			for (const { local, exported } of link.bindings)
				exportPositions.push({
					exported: names.text(exported.name),
					local: names.text(local.name),
					start: exported.start,
					read: local.start,
					isDeclared: false,
				});
	const reexported: Array<{ readonly slot: number; readonly read: number }> = [];
	for (const link of program.links) {
		if (link.kind === "import" || link.request === undefined) continue;
		const { request, start } = link;
		if (!canLoad(request.specifier)) continue;
		const specifier = canonicalHostSpecifier(request.specifier);
		const reexport = (name: string, read: number) =>
			reexported.push({ slot: hostImportSlot(specifier, name), read });
		if (link.kind === "named")
			for (const { local } of link.bindings)
				reexport(names.text(local.name), local.start);
		else if (link.exported !== undefined) reexport(NODE_HOST_NAMESPACE, start);
		// It passes on every export with a name, and so the one that loads.
		else
			reexport(specifier === "node:module" ? "createRequire" : "getBuiltinModule", start);
	}
	let escapedSpellings: ReadonlySet<string> | undefined;
	let hasEscapes: boolean | undefined;
	const needsWorkerHints =
		options.aliases === undefined && program.importMeta === undefined;
	/** Whether code of the module has `word`, which an escape can hide in a name or a string. */
	const spells = (word: string) =>
		(input.includes(word) && (typeEdits === undefined || text().includes(word))) ||
		(names.has(word) &&
			(hasEscapes ??= input.includes("\\")) &&
			(escapedSpellings ??= spelledIn(
				text(),
				["getBuiltinModule", ...(needsWorkerHints ? WORKER_BASES : [])].filter((name) =>
					names.has(name),
				),
				context.frontend,
				"loader-name-screen",
			)).has(word));
	let lookup: boolean | undefined;
	const spellsLookup = () => (lookup ??= spells("getBuiltinModule"));
	const loaders = moduleLoaders(program, writtenFunctions, names, scope, lines, {
		commonJS: options.commonJS !== undefined,
		runtimeSource,
		script,
		requireSites,
		exported: exportPositions,
		reexported,
		possibleLoaders:
			program.loaderSyntax === true ||
			program.links.some(
				({ request }) => request !== undefined && canLoad(request.specifier),
			) ||
			program.dynamicImports?.some(
				({ specifier }) => specifier !== undefined && canLoad(specifier),
			) === true ||
			// The name can come from a variable, and then no property has it.
			spellsLookup(),
		meta: program.importMeta !== undefined,
		workers:
			options.aliases !== undefined ||
			program.importMeta !== undefined ||
			WORKER_BASES.some(spells),
		aliases: options.aliases,
		computedImports:
			program.dynamicImports?.some(({ specifier }) => specifier === undefined) === true,
		source: text,
		spellsLookup,
		computed: options.evalPolicy === true ? () => {} : links.recordBuiltins,
		onImport: links.recordImport,
		onHost: (specifier) => hostInitializers.add(specifier),
		linkedImports,
		work: context.loaderWork,
	});
	const imports =
		loaders.imports.length === 0 ? linkedImports : [...loaders.imports, ...linkedImports];
	const commonJSExports = options.loaded ? undefined : commonJS;
	const commonJSEnums: Array<NonNullable<ModuleShape["commonJSEnums"]>[number]> = [];
	const predictable =
		commonJSExports !== undefined &&
		commonJSExports.length > COMMONJS_WHOLE.length &&
		!json &&
		!runtimeSource &&
		!moduleEval &&
		!options.mutablePrimordials;
	if (predictable)
		for (const literal of moduleEnums(program, names, true, [], true)) {
			const name = literal.commonJSExport;
			if (name === undefined) continue;
			const fields = (enumFields(literal, names) ?? []).flatMap(([key, value]) =>
				value.kind === "literal" ? [[key, value.value] as const] : [],
			);
			if (fields.length !== 0) commonJSEnums.push([name, { kind: "object", fields }]);
		}
	const commonJSGuard =
		predictable &&
		(commonJSEnums.length > 0 || mayExportConstants(program, names, commonJSExports))
			? commonJSExports.length
			: undefined;

	for (const [slot, name] of (commonJSExports ?? []).entries())
		exports.push({
			name,
			interface: {
				kind: "state",
				symbol: familySymbol(id, role, MODULE_BODY),
				slot: moduleCell(slot, { hoisted: false, settled: true }),
				local: name,
			},
		});
	const localExports = new Map<string, string>();
	for (const { exported, local } of exportPositions.sort(
		(left, right) => left.start - right.start,
	))
		localExports.set(exported, local);

	const namespaceReads =
		runtimeSource || moduleEval
			? undefined
			: bindNamespaceMembers(
					program,
					writtenFunctions,
					names,
					scope,
					imports,
					localExports,
					exports,
				);
	const receiverFree = new Set<string>();
	if (!runtimeSource && !moduleEval && localExports.size > 0) {
		const exportedLocals = new Set(localExports.values());
		for (const { name, written } of facts)
			if (
				exportedLocals.has(name) &&
				!writes.has(name) &&
				!nestedWrites.has(name) &&
				ignoresReceiver(written)
			)
				receiverFree.add(name);
		for (const item of declarations) {
			if (
				!exportedLocals.has(item.name) ||
				item.kind !== LocalKind.const ||
				!item.initialized ||
				item.pattern !== undefined ||
				item.resource
			)
				continue;
			reader.seek(item.to - 1);
			const closure =
				reader.op === HirOp.Function ? program.functions[reader.operand] : undefined;
			if (
				closure !== undefined &&
				item.to - item.from === closure.body[Header.outers]! + 1 &&
				ignoresReceiver(closure)
			)
				receiverFree.add(item.name);
		}
	}
	const hoisted = script
		? []
		: facts.filter(
				({ name }) => moduleEval || writes.has(name) || nestedWrites.has(name),
			);
	let reach: ModuleShape["reach"];
	if (
		commonJSExports !== undefined &&
		role === "dependency" &&
		!moduleEval &&
		// Both live in the state of the module body: the guard that the wrapper sets for its
		// constant exports, and the arrays of tagged templates.
		commonJSGuard === undefined &&
		(program.templates?.length ?? 0) === 0
	) {
		reach = {
			root: {
				imports: imports.flatMap(({ resolveOnly, names }, request) =>
					resolveOnly ? [] : names.map((name) => [request, name] as const),
				),
			},
			units: [{ name: MODULE_BODY }],
			exports: [],
			evaluation: 0,
		};
	} else if (
		!script &&
		commonJS === undefined &&
		!runtimeSource &&
		!options.dynamicFunction &&
		options.sourceBuiltin === undefined &&
		!options.ffiModule &&
		!moduleEval
	) {
		const inCells = new Set(hoisted);
		// A function initializer can still create a closure in the evaluation body,
		// including when evaluation can reach the module early.
		reach = moduleReach(
			names,
			scope,
			imports,
			localExports,
			facts.filter((fact) => !inCells.has(fact)),
			[
				{
					...moduleMentions(program, names, statements, embeds.reads),
					body: program.body,
				},
				...hoisted.map(({ mentions, written }) => ({ ...mentions, body: written.body })),
			],
			namespaceReads,
		);
	}
	const mentioned = new Set(localExports.values());
	const single = new Set<string>();
	if (!moduleEval) {
		const repeated = new Set<string>();
		for (const { name, slot, initialized } of declarations) {
			if (single.has(name) || !initialized || repeatedSlots.has(slot)) repeated.add(name);
			single.add(name);
		}
		for (const name of single)
			if (repeated.has(name) || writes.has(name) || nestedWrites.has(name))
				single.delete(name);
	}
	const { facts: graphFacts, batches }: GraphPlacement = yield {
		role,
		imports,
		exports: [
			...exports.map(({ name, interface: entry }) => ({
				name,
				interface: linkExport(entry),
			})),
			...[...localExports].map(([exported, name]) => {
				const binding = scope.get(name);
				const entry: LinkExport =
					binding?.kind === "import"
						? { kind: "reexport", specifier: binding.specifier, name: binding.imported }
						: binding?.kind === "host" || binding?.kind === "namespace"
							? binding
							: {
									kind: "local",
									...(receiverFree.has(name) ? { ignoresReceiver: true as const } : {}),
								};
				return { name: exported, interface: entry };
			}),
		],
		...(commonJS !== undefined ? { commonJS: true as const } : {}),
		...(options.sourceBuiltin === undefined
			? {}
			: { sourceBuiltin: options.sourceBuiltin }),
		...(reach === undefined ? {} : { reach }),
		...(program.topLevelAwait ? { topLevelAwait: true as const } : {}),
		...(links.computedImports ? { computedImports: true as const } : {}),
		...(links.computedDefer ? { computedDefer: true as const } : {}),
		...(loaders.workerRequests.length === 0
			? {}
			: { workerRequests: loaders.workerRequests }),
		...(hostInitializers.has("node:worker_threads") ||
		[...localExports.values()].some((name) => {
			const binding = scope.get(name);
			return (
				binding?.kind === "host" &&
				HOST_IMPORTS[binding.slot]!.specifier === "node:worker_threads"
			);
		})
			? { nodeWorkers: true as const }
			: {}),
	};
	const unreached =
		reach !== undefined && graphFacts?.unreached?.length
			? graphFacts.unreached
			: undefined;
	const droppedNames =
		unreached === undefined
			? undefined
			: new Set(unreached.map((index) => reach!.units[index]!.name));
	const placedFacts =
		droppedNames === undefined
			? facts
			: facts.filter(({ name }) => !droppedNames.has(name));
	const placedFunctions =
		droppedNames === undefined
			? parsed.functions
			: placedFacts.map(({ written }) => written);
	/** By number: whether a function uses the name. */
	const inFunctions = new Uint8Array(names.size);
	for (const slot of program.capturedSlots) inFunctions[reader.bindingNumber(slot)] = 1;
	for (const { mentions } of placedFacts)
		for (const name of mentions.names) inFunctions[name] = 1;
	// Without a sealed graph, a load from this module may lead back to it before evaluation.
	const maybeEarly =
		graphFacts?.reachedEarly ??
		imports.some((record) => !record.dynamicOnly && !record.resolveOnly);
	const isAlone = !options.loaded && !maybeEarly;
	const declaratorsByStatement = Map.groupBy(
		writtenDeclarators,
		({ statement }) => statement,
	);
	const patternBindings = Map.groupBy(
		declarations.filter(({ pattern }) => pattern !== undefined),
		({ start }) => start,
	);
	let readLater: ReadonlySet<string> | undefined;
	/** Whether a name has its one value before anything reads it. Few modules have to know. */
	const filled = (name: string) =>
		isAlone && single.has(name) && (readLater ??= firstReads()).has(name);
	const isFilled = ({ slot, name }: Declarator) =>
		slot === NO_SLOT ? isAlone : filled(name);
	const filledGroups = new Map<ReadonlyArray<Declarator>, boolean>();
	const initializerFacts = new Map<Declarator, Initializer>();
	const hasObjectBinding = scope.has("Object");
	const initializerOf = (item: Declarator): Initializer => {
		let found = initializerFacts.get(item);
		if (found !== undefined) return found;
		found = {};
		if (
			item.initialized &&
			!item.resource &&
			item.pattern === undefined &&
			item.enum === undefined
		) {
			reader.seek(item.to - 1);
			const { op, operand, position } = reader;
			const written = op === HirOp.Function ? program.functions[operand] : undefined;
			found = {
				read:
					item.to === item.from + 1 && op === HirOp.ReadBinding
						? reader.bindingName(operand)
						: undefined,
				closure:
					written !== undefined &&
					item.to - item.from === written.body[Header.outers]! + 1
						? { written, origin: position }
						: undefined,
				object:
					!script && (op === HirOp.EndObject || op === HirOp.CallMethod)
						? moduleObject(reader, item.from, item.to, input, hasObjectBinding)
						: undefined,
			};
		}
		initializerFacts.set(item, found);
		return found;
	};
	const upgrade = (item: Declarator) => {
		if (
			item.kind === LocalKind.const ||
			item.statement.classDeclaration ||
			!isFilled(item)
		)
			return item.kind;
		// What an `export` holds stays one declaration, so its names change together.
		const group = item.statement.exported
			? declaratorsByStatement.get(item.statement)
			: patternBindings.get(item.start);
		if (group === undefined) return LocalKind.const;
		let isWhole = filledGroups.get(group);
		if (isWhole === undefined) filledGroups.set(group, (isWhole = group.every(isFilled)));
		return isWhole ? LocalKind.const : item.kind;
	};
	const effectiveKind = (item: Declarator) =>
		(initializerOf(item).effectiveKind ??= upgrade(item));
	const tableOf = new Map<string, string>();
	const lateTables = new Set<string>();
	const constantNames = new Set<string>();
	const lifted = new Map<
		Declarator,
		NonNullable<Initializer["closure"]> & { readonly mentions: Mentions }
	>();
	const constantData = new Map<
		Declarator,
		NonNullable<ReturnType<typeof moduleConstant>>
	>();
	/** Constants that only the solve can tell a value of, because they read another module. */
	const openConstants = new Set<string>();
	let hasObjectInitializers = false;
	for (const item of declarations) {
		const { object, read, closure } = initializerOf(item);
		hasObjectInitializers ||= object !== undefined && item.name !== DEFAULT_LOCAL;
		const kind = effectiveKind(item);
		if (
			item.initialized &&
			item.pattern === undefined &&
			!item.resource &&
			single.has(item.name)
		) {
			const table = (
				item.enum !== undefined ? isEnumTable(item.enum) : object?.table && !object.frozen
			)
				? item.name
				: read === undefined
					? undefined
					: tableOf.get(read);
			if (table !== undefined && (kind === LocalKind.variable || filled(item.name))) {
				tableOf.set(item.name, table);
				if (item.name !== table) mentioned.add(table);
				if (kind === LocalKind.variable) lateTables.add(table);
			}
		}
		if (kind !== LocalKind.const) continue;
		if (closure !== undefined)
			lifted.set(item, {
				...closure,
				mentions: functionMentions(closure.written, names, embeds.reads),
			});
		if (
			options.loaded ||
			!item.initialized ||
			item.resource ||
			item.enum !== undefined ||
			item.pattern !== undefined ||
			item.name === DEFAULT_LOCAL
		)
			continue;
		const expression = moduleConstant(
			reader,
			item.from,
			item.to,
			scope,
			constantNames,
			bodyEmbeds,
		);
		if (expression === undefined) continue;
		constantNames.add(item.name);
		constantData.set(item, expression);
		if (
			readsOf(expression).some(
				({ specifier, name }) => specifier !== null || openConstants.has(name),
			)
		)
			openConstants.add(item.name);
	}
	const sameAs = new Map<string, string>();
	const secondNames = new Set<Declarator>();
	const secondNameSkips = new Map<number, number>();
	if (isAlone)
		for (const item of declarations) {
			const { read: name } = initializerOf(item);
			if (name === undefined || effectiveKind(item) !== LocalKind.const) continue;
			if (constantNames.has(name) || !filled(name) || !filled(item.name)) continue;
			const original = sameAs.get(name) ?? name;
			sameAs.set(item.name, original);
			secondNames.add(item);
			secondNameSkips.set(item.from, item.to + 1);
			mentioned.add(original);
		}
	const declaredExports = sameAs.size === 0 ? localExports : new Map(localExports);
	if (sameAs.size > 0)
		for (const [exported, local] of localExports)
			localExports.set(exported, sameAs.get(local) ?? local);
	const staticStatements = new Set<ModuleStatement>();
	const parts: Array<ModuleStatement> = [];
	const partOf = new Map<Declarator, ModuleStatement>();
	const isStatic = (item: Declarator) => constantData.has(item) || lifted.has(item);
	/** Takes a declaration apart where the next name is known in another way. */
	const split = (
		statement: ModuleStatement,
		items: ReadonlyArray<Declarator>,
		isStatic: (item: Declarator) => boolean,
	) => {
		const known = (item: Declarator) => (isStatic(item) ? -1 : effectiveKind(item));
		for (let first = 0; first < items.length;) {
			const head = items[first]!;
			let next = first + 1;
			while (items[next] !== undefined && known(items[next]!) === known(head)) next++;
			const part: ModuleStatement =
				first === 0 && next === items.length
					? statement
					: {
							...statement,
							start: first === 0 ? statement.start : head.start,
							end: items[next - 1]!.end,
							from: first === 0 ? statement.from : (head.first ?? head.from),
							to: items[next]?.first ?? items[next]?.from ?? statement.to,
						};
			parts.push(part);
			if (!script && isStatic(head)) staticStatements.add(part);
			for (; first < next; first++) partOf.set(items[first]!, part);
		}
	};
	const isScriptFunction = (item: Declarator) =>
		item.kind === LocalKind.const && initializerOf(item).closure !== undefined;
	for (const statement of statements) {
		const items = declaratorsByStatement.get(statement);
		if (items === undefined) parts.push(statement);
		else if (isAlone && !statement.exported)
			split(statement, items, script ? isScriptFunction : isStatic);
		else {
			// Second names are gone by the time that the others are data.
			const own = items.filter((item) => !secondNames.has(item));
			if (own.length > 0 && own.every(isStatic)) staticStatements.add(statement);
			else for (const item of items) lifted.delete(item);
			parts.push(statement);
		}
	}
	for (const { mentions } of lifted.values())
		for (const name of mentions.names) inFunctions[name] = 1;
	const statementOf = (item: Declarator) => partOf.get(item) ?? item.statement;
	let remaining = parts;
	if (sameAs.size > 0) {
		const omitted = new Set([...secondNames].map(statementOf));
		for (const item of writtenDeclarators)
			if (!secondNames.has(item)) omitted.delete(statementOf(item));
		remaining = parts.filter((statement) => !omitted.has(statement));
	}
	const firstEffect =
		remaining.find((statement) => !staticStatements.has(statement))?.start ?? Infinity;
	const early = (item: Declarator) =>
		item.start < firstEffect ||
		(staticStatements.has(statementOf(item)) && filled(item.name));
	for (const item of constantData.keys())
		scope.set(item.name, { kind: "constant", early: early(item) });
	for (const item of lifted.keys())
		scope.set(item.name, {
			kind: "function",
			family: item.name,
			early: early(item),
			immutable: true,
		});

	const openStatements = new Set(
		[...constantData.keys()]
			.filter(({ name }) => openConstants.has(name))
			.map(statementOf),
	);
	const skip = new Map(secondNameSkips);
	const bodyStatements = remaining.filter((statement) => {
		if (
			!staticStatements.has(statement) ||
			role === "entry" ||
			maybeEarly ||
			openStatements.has(statement) ||
			statement.start >= firstEffect
		)
			return true;
		if (statement.from !== statement.to) skip.set(statement.from, statement.to);
		return false;
	});
	const bodySet = new Set(bodyStatements);
	let moduleCells =
		commonJSGuard !== undefined
			? commonJSGuard + 1
			: (commonJSExports?.length ?? (options.loaded ? (requestCells?.size ?? 0) : 0));
	const cells = new Map<number, ModuleCell>();
	const targets = new Map<number, ModuleTarget>();
	const kinds = new Map<string, number>();
	const views = new Map<string, number>();
	for (const item of declarations) {
		if (!item.initialized || item.pattern !== undefined || !single.has(item.name))
			continue;
		if (item.enum !== undefined) {
			kinds.set(item.name, Type.object);
			continue;
		}
		kinds.set(
			item.name,
			valueKinds(
				reader,
				item.from,
				item.to,
				kinds,
				(name) => !options.mutablePrimordials && !scope.has(name),
				(name) => scope.has(name),
				input,
			),
		);
		const view = initialView(reader, item.from, item.to, (name) => !scope.has(name));
		if (view >= 0) views.set(item.name, view);
	}
	// A `var` gets its cell where it is declared first, which can be in a block or a loop.
	const cellItems =
		repeatedSlots.size === 0
			? declarations
			: declarations.toSorted(
					(left, right) =>
						reader.localPosition(left.slot) - reader.localPosition(right.slot),
				);
	const bindingCells = new Map<
		number,
		{ name: string; cell: Omit<ModuleCell, "slot"> }
	>();
	for (const item of cellItems) {
		if (
			secondNames.has(item) ||
			!bodySet.has(statementOf(item)) ||
			bindingCells.has(item.slot)
		)
			continue;
		const { name, slot } = item;
		const kind = effectiveKind(item);
		const binding = scope.get(name)!;
		const late =
			binding.kind === "module-lexical" ||
			((binding.kind === "constant" || binding.kind === "function") && !binding.early);
		if (
			kind !== LocalKind.variable &&
			!(maybeEarly && (constantNames.has(name) || lifted.has(item))) &&
			!openConstants.has(name) &&
			!(
				late &&
				(moduleEval ||
					inFunctions[reader.bindingNumber(slot)] === 1 ||
					mentioned.has(name))
			)
		)
			continue;
		const known = kinds.get(name) ?? ANY;
		const cell: Omit<ModuleCell, "slot"> = {
			kind: "state",
			hoisted: kind === LocalKind.variable,
			mutable: kind !== LocalKind.const,
			settled:
				kind === LocalKind.const ||
				(!moduleEval &&
					!nestedWrites.has(name) &&
					(kind === LocalKind.variable || !writes.has(name))),
			...(filled(name) ? { filled: true } : {}),
			...(known === ANY ? {} : { kinds: known }),
			...(views.has(name) ? { view: views.get(name) } : {}),
			...(tableOf.has(name) ? { name: tableOf.get(name) } : {}),
			...(binding.kind === "function" ? { family: binding.family } : {}),
		};
		bindingCells.set(slot, { name, cell });
	}
	// Importers embed the exported slot. Keep private cells from shifting those addresses.
	const publishedNames = new Set(localExports.values());
	const published: Array<{ name: string; start: number }> = [];
	for (const [slot, { name }] of bindingCells)
		if (publishedNames.has(name))
			published.push({ name, start: reader.localPosition(slot) });
	for (const { name, written } of hoisted)
		if (publishedNames.has(name)) published.push({ name, start: written.start });
	const publishedSlots = new Map(
		published
			.sort((left, right) => left.start - right.start)
			.map(({ name }) => [name, moduleCells++] as const),
	);
	for (const [slot, { name, cell }] of bindingCells) {
		const placed = { ...cell, slot: publishedSlots.get(name) ?? moduleCells++ };
		scope.set(name, placed);
		cells.set(slot, placed);
	}
	const scriptDeclarations = written?.declare(
		(slot, name, cell) => {
			scope.set(name, cell);
			cells.set(slot, cell);
		},
		() => moduleCells++,
	);
	if (layout !== undefined && scriptDeclarations !== undefined) {
		const taken = lexicalConflicts(layout);
		const { functions, vars } = scriptDeclarations;
		for (const name of [...functions, ...vars])
			if (taken.has(name))
				reject(0, `Identifier '${name}' has already been declared`, {
					phase: "parse",
					name: "SyntaxError",
				});
		if (diagnostics.length > 0) throw new CompileError(diagnostics);
	}
	if (options.evalPolicy === "compile-check") {
		const { functions = [], vars = [], blockVars = [] } = scriptDeclarations ?? {};
		const shared = new Set([...functions, ...vars, ...blockVars.map(({ name }) => name)]);
		// A script runs only the last function of a name, but none may make code.
		rejectDynamicCode(
			program,
			placedFunctions,
			names,
			(name) => scope.has(name) || shared.has(name),
			reject,
		);
		if (diagnostics.length > 0) throw new CompileError(diagnostics);
	}
	for (const { name } of hoisted)
		scope.set(name, {
			kind: "state",
			slot: publishedSlots.get(name) ?? moduleCells++,
			hoisted: true,
			mutable: true,
		});
	for (const [name, original] of sameAs) {
		const binding = scope.get(original)!;
		scope.set(name, binding.kind === "state" ? { ...binding, name: original } : binding);
	}
	const nextSite = (): ModuleCell => ({
		kind: "state",
		slot: moduleCells++,
		hoisted: true,
		mutable: true,
	});
	let meta: ModuleCell | undefined;
	const templates = new Map<number, ModuleCell>();
	for (const [index, position] of (program.templates ?? []).entries()) {
		if (index === program.importMetaSiteIndex) meta = nextSite();
		templates.set(position, nextSite());
	}
	if (!meta && program.importMeta !== undefined) meta = nextSite();
	const library = options.ffiModule ? ffiModuleName(id) : undefined;
	const generated: GeneratedModule | undefined = id.startsWith("maligator:data:")
		? { kind: "data" }
		: id.startsWith(EMBED_MODULE_PREFIX)
			? { kind: "asset" }
			: library !== undefined
				? { kind: "ffi", library }
				: undefined;
	const { createdRequires, literals } = loaders;
	const sitesIn = declarationSites({
		templates,
		createdRequires,
		requests: new Map([
			...literals,
			...(program.dynamicImports ?? [])
				.filter(({ isAliased }) => isAliased)
				.map(({ sourceStart, specifier }) => [sourceStart, specifier!] as const),
		]),
		meta,
	});
	/** One answer per name: each function that uses the name asks for it. */
	const moduleTargets = new Map<string, ModuleTarget>();
	function moduleTarget(name: string): ModuleTarget {
		const known = moduleTargets.get(name);
		if (known !== undefined) return known;
		const binding = scope.get(name);
		if (binding === undefined) return GLOBAL_MODULE_TARGET;
		const slot =
			binding.kind === "import" || binding.kind === "namespace"
				? requestCells?.get(
						requestKey(
							binding.specifier,
							binding.kind === "namespace" && binding.deferred === true,
						),
					)
				: undefined;
		const target = projectModuleTarget(name, binding, slot);
		moduleTargets.set(name, target);
		return target;
	}
	const bodySlots = new Set<number>();
	let lexicalVariables: Set<number> | undefined;
	for (const item of declarations) {
		if (item.kind === LocalKind.variable && effectiveKind(item) === LocalKind.const)
			(lexicalVariables ??= new Set()).add(item.slot);
		if (!secondNames.has(item) && bodySet.has(statementOf(item)))
			bodySlots.add(item.slot);
	}
	for (let slot = 0; slot < reader.header(Header.locals); slot++) {
		if (!reader.isOwnLocal(slot)) continue;
		const name = reader.bindingName(slot);
		const binding = scope.get(name);
		if (binding === undefined || binding.kind === "module-lexical") continue;
		if (
			(binding.kind === "constant" ||
				(binding.kind === "function" && binding.immutable)) &&
			bodySlots.has(slot)
		)
			continue;
		targets.set(slot, moduleTarget(name));
	}
	const placedEmbeds = new Map<number, PlacedEmbed>();
	for (const reads of embeds.reads.values())
		for (const { end, use, request } of reads.values())
			placedEmbeds.set(use, {
				end,
				name: request.local,
				target: moduleTarget(request.local),
				at: request.origin.start,
			});
	const placement: ModulePlacement = {
		source: sourceFile(id),
		runtimeImports: runtimeSource,
		entry: isEntryRole(role) && !options.loaded,
		meta,
		templates,
		generated,
		requestLiterals: loaders.literals.size > 0 ? loaders.literals : undefined,
		embeds: placedEmbeds.size > 0 ? placedEmbeds : undefined,
	};

	const constants: Array<ModuleConstant> = [];
	for (const [item, expression] of constantData) {
		// A declaration that runs code keeps its values in the evaluation family.
		if (!staticStatements.has(statementOf(item))) continue;
		const { line, column } = locate(lines, item.start);
		constants.push({
			name: item.name,
			exported: item.statement.exported,
			line,
			column: column + 1,
			ordinal: constants.length,
			early: early(item),
			...(cells.has(item.slot) ? { cell: true } : {}),
			expression,
		});
	}
	const exportedNames =
		constants.length === 0 ? undefined : new Set(localExports.values());
	const definitions = constants.some(({ name }) => exportedNames?.has(name))
		? digest(() =>
				constants.map(({ line: _line, column: _column, ...definition }) => definition),
			)
		: "";
	const objects: Array<ConstantObject> = [];
	if (
		(enumLiterals.size > 0 || hasObjectInitializers) &&
		!runtimeSource &&
		!script &&
		!moduleEval &&
		!commonJS &&
		!options.mutablePrimordials &&
		options.sourceBuiltin === undefined
	) {
		const primitiveNames = new Set<string>();
		for (const [item, expression] of constantData)
			if (modulePrimitive(expression, primitiveNames)) primitiveNames.add(item.name);
		const partBindings = Map.groupBy(
			writtenDeclarators.filter((item) => !secondNames.has(item)),
			statementOf,
		);
		const firstCode =
			remaining.find((statement) => {
				const items = partBindings.get(statement);
				if (
					items === undefined ||
					statement.kind === "statement" ||
					statement.classDeclaration
				)
					return true;
				return items.some((item) => {
					if (!item.initialized || item.enum !== undefined) return false;
					// Its declaration asks a resource for the method that disposes of it.
					if (item.pattern !== undefined || item.resource) return true;
					if (primitiveNames.has(item.name)) return false;
					const { inertReads } = initializerOf(item);
					if (inertReads !== undefined)
						return inertReads.some((operand) => {
							const name = reader.bindingName(operand);
							return !scope.has(name) && !isImmutableGlobal(name);
						});
					return !initializerRunsNoCode(
						reader,
						item.from,
						item.to,
						input,
						scope,
						constantNames,
						primitiveNames,
						bodyEmbeds,
					);
				});
			})?.start ?? Infinity;
		const lateObjects: Array<ConstantObject> = [];
		for (const item of declarations) {
			const literal =
				item.name === DEFAULT_LOCAL ? undefined : initializerOf(item).object;
			if (item.enum === undefined && literal === undefined) continue;
			const binding = scope.get(item.name);
			if (binding?.kind !== "state") continue;
			const table = literal?.table ?? (item.enum !== undefined && isEnumTable(item.enum));
			const kind = effectiveKind(item);
			if (
				kind !== LocalKind.const &&
				!(
					kind === LocalKind.variable &&
					table &&
					!literal?.frozen &&
					single.has(item.name)
				)
			)
				continue;
			const fields =
				item.enum === undefined && literal !== undefined
					? moduleObjectFields(reader, literal, input, scope, constantNames, bodyEmbeds)
					: item.enum && enumFields(item.enum, names);
			if (fields === undefined) continue;
			(kind === LocalKind.const ? objects : lateObjects).push({
				name: item.name,
				slot: binding.slot,
				early: item.start < firstCode,
				...(table ? { table: true } : {}),
				...(literal?.frozen ? { frozen: true } : {}),
				...(lateTables.has(item.name) ? { late: true } : {}),
				fields,
			});
		}
		for (const object of lateObjects) objects.push(object);
	}
	const objectNames = new Set(objects.map(({ name }) => name));
	const loadedExports: Array<{ family: string; slot?: number }> = [];
	for (const [exported, name] of localExports) {
		const binding = scope.get(name);
		const declared = declaredExports.get(exported)!;
		const secondName = declared === name ? {} : { binding: declared };
		const receiver = receiverFree.has(name) ? { ignoresReceiver: true as const } : {};
		let entry: ExportInterface;
		switch (binding?.kind) {
			case "constant":
				entry = { kind: "constant", definitions, local: name };
				break;
			case "function":
				entry = {
					kind: "function",
					symbol: familySymbol(id, role, binding.family),
					...secondName,
					...receiver,
				};
				if (options.loaded) loadedExports.push({ family: binding.family });
				break;
			case "state":
				entry = {
					kind: "state",
					symbol: familySymbol(id, role, MODULE_BODY),
					local: name,
					slot: moduleExportSlot(binding),
					...secondName,
					...receiver,
					...(constantNames.has(name) ? { definitions } : {}),
					...(objectNames.has(name) ? { object: true } : {}),
				};
				if (options.loaded)
					loadedExports.push({
						family: MODULE_BODY,
						slot: binding.hoisted ? ~binding.slot : binding.slot,
					});
				break;
			case "import":
				entry = {
					kind: "reexport",
					specifier: binding.specifier,
					name: binding.imported,
				};
				break;
			case "host":
				hostInitializers.add(HOST_IMPORTS[binding.slot]!.specifier);
				entry = binding;
				break;
			case "namespace":
				entry = binding;
				break;
			default:
				throw new Rejection("unsupported", `Module export binding '${name}'`, 0, 0);
		}
		exports.push({ name: exported, interface: entry });
	}
	const placedNames = new Set(constants.map(({ name }) => name));
	const optionalInitializer =
		role === "dependency" &&
		options.sourceBuiltin === undefined &&
		bodyStatements.length > 0 &&
		hostInitializers.size === 0 &&
		moduleCells === constants.length &&
		constants.every(({ cell }) => cell === true) &&
		lifted.size === 0 &&
		bodyStatements.every((statement) => staticStatements.has(statement)) &&
		placedFacts.every(({ mentions }) =>
			mentions.names.every((name) => !placedNames.has(names.text(name))),
		);
	const initializesImports =
		options.sourceBuiltin !== undefined ||
		imports.some(
			(record) => !record.resolveOnly && record.createdRequireBase === undefined,
		) ||
		hoisted.length > 0 ||
		program.topLevelAwait === true ||
		loaders.workerRequests.length > 0 ||
		hostInitializers.has("node:worker_threads");
	const inputs: OptimizeDeclarationInputs = {
		id,
		role,
		lineStarts: lines,
		limits,
		runtimeSource,
		contracts: publishesContracts(),
		loaded: options.loaded === true,
		commonJS: commonJS !== undefined,
		mutablePrimordials: options.mutablePrimordials === true,
		makesViews: makesViews(),
		getters: runtimeSource ? [] : gettersIn(input),
		digest: options.digest,
		hostInitializers,
		imports,
		lateTables,
		optionalInitializer,
		initializesImports,
		moduleCells,
	};
	const prior = context.before?.families;
	const capture = context.familyStore;
	const tracksFamilies = prior !== undefined || capture !== undefined;
	const optimizationKeys = new Map<string, string>();
	const units: Array<Unit> = [];
	const verified = new Set<SealedBody>();
	const evalScope = moduleEval ? (script ? scope : orderedEvalScope()) : undefined;
	const sourceBuiltinName =
		options.sourceBuiltin === undefined ? undefined : localExports.get("default");
	if (options.sourceBuiltin !== undefined && sourceBuiltinName === undefined)
		throw new Error(`${options.sourceBuiltin} must export its CommonJS value as default`);
	if (
		droppedNames?.has(MODULE_BODY) !== true &&
		((role !== "dependency" && !(options.loaded && commonJS)) ||
			bodyStatements.length > 0 ||
			moduleCells > 0 ||
			hostInitializers.size > 0 ||
			(scriptDeclarations?.functions.length ?? 0) > 0)
	) {
		const plan: ModuleBodyPlacement = {
			script: script
				? {
						entry: bodyStatements[0]?.start ?? 0,
						isEval: options.evalCode !== undefined,
						completes: options.runtimeScript === true || options.evalCode !== undefined,
						declarations: scriptDeclarations,
						layout,
					}
				: undefined,
			entry: bodyStatements[0]?.start ?? 0,
			// `require.cache` can have a file of CommonJS run again, and so can a later load or realm.
			runsOnceAs:
				script || commonJS !== undefined || options.loaded || options.sourceBuiltin
					? undefined
					: fingerprint(new TextEncoder().encode(id)),
			targets,
			cells,
			lexicalVariables,
			repeatedVariables: program.repeatedVariables,
			skip,
			enums: enumLiterals.size > 0 ? enumLiterals : undefined,
			lifted: new Map(
				[...lifted.keys()].map((item) => [
					item.to - 1,
					{ family: item.name, position: item.start },
				]),
			),
			publication:
				options.sourceBuiltin !== undefined && sourceBuiltinName !== undefined
					? {
							id: options.sourceBuiltin,
							name: sourceBuiltinName,
							target: moduleTarget(sourceBuiltinName),
							local: declarations.find(
								(item) =>
									item.name === sourceBuiltinName &&
									bodySet.has(statementOf(item)) &&
									!targets.has(item.slot),
							)?.slot,
						}
					: undefined,
		};
		const mentions = moduleMentions(
			program,
			names,
			bodyStatements,
			embeds.reads,
			sameAs.size === 0 ? enumSkips : new Map([...(enumSkips ?? []), ...secondNameSkips]),
		);
		const declared = writtenDeclarators
			.filter(
				(item) =>
					item.slot !== NO_SLOT &&
					!secondNames.has(item) &&
					bodySet.has(statementOf(item)),
			)
			.map(({ slot }) => reader.bindingNumber(slot));
		units.push(
			unit(
				MODULE_BODY,
				"module",
				false,
				bodyStatements,
				{
					names: [...mentions.names, ...declared, ...(program.shared?.repeated ?? [])],
					// No operation names a `var` of a script that nothing gives a value.
					added: [...(mentions.added ?? []), ...(scriptDeclarations?.vars ?? [])],
					directEval: mentions.directEval,
				},
				(only) =>
					commonJS === undefined
						? lower(program, MODULE_BODY, 0, false, plan, undefined, only)
						: synthetic(MODULE_BODY, 0, (builder) => {
								// The program that loads a file runs its wrapper itself.
								if (commonJSExports !== undefined)
									emitCommonJSBody(
										builder,
										moduleFile(id),
										isEntryRole(role),
										commonJSExports,
									);
							}),
				[
					// A top-level var that becomes lexical can stay local to the body.
					lexicalVariables === undefined
						? undefined
						: [...lexicalVariables]
								.filter((slot) => bodySlots.has(slot))
								.map((slot) => reader.bindingName(slot)),
					...(options.sourceBuiltin === undefined
						? []
						: [
								{ id: options.sourceBuiltin, commonJSExport: sourceBuiltinName },
								scope.get(sourceBuiltinName!) ?? null,
							]),
					...(scriptDeclarations === undefined ? [] : [scriptDeclarations.functions]),
				],
			),
		);
	}
	if (isEntryRole(role)) {
		const moduleEntry = !script && !options.loaded && commonJS === undefined;
		units.push(
			unit(
				ENTRY_LAUNCHER,
				"module",
				false,
				[],
				NO_MENTIONS,
				() =>
					synthetic(
						ENTRY_LAUNCHER,
						NO_SOURCE,
						(builder) => {
							if (options.loaded)
								emitLoadedModule(
									builder,
									commonJS !== undefined,
									hoisted.length > 0,
									loadedExports,
								);
							else
								emitModuleLauncher(
									builder,
									layout !== undefined,
									options.runtimeScript === true || options.evalCode !== undefined,
								);
						},
						moduleEntry,
					),
				[
					moduleEntry,
					...(options.loaded && commonJS === undefined
						? [hoisted.length > 0, loadedExports]
						: []),
					...(runtimeSource
						? [options.evalCode !== undefined, layout ?? null, options.loaded === true]
						: []),
				],
			),
		);
	}
	if (hoisted.length > 0)
		units.push(
			unit(
				MODULE_INSTANTIATE,
				"module",
				false,
				hoisted.map(({ written }) => written),
				{ names: hoisted.map(({ number }) => number), directEval: false },
				() =>
					synthetic(MODULE_INSTANTIATE, hoisted[0]!.written.start, (builder) => {
						for (const { name, written } of hoisted) {
							const binding = scope.get(name) as ModuleCell;
							emitHoistedModuleFunction(builder, name, binding, written.start);
						}
					}),
			),
		);
	for (const { written, name, mentions } of placedFacts) {
		const exported = written.exportedAs !== undefined;
		units.push(
			unit(
				name,
				"function",
				exported,
				[written],
				mentions,
				(only) =>
					json
						? synthetic(name, NO_SOURCE, (builder) =>
								emitCommonJSJson(builder, input, 0, context.frontend),
							)
						: lower(written, name, written.start, exported, undefined, undefined, only),
				name === COMMONJS_WRAPPER ? aliasedRequires() : [],
				hasMeta(written),
			),
		);
	}
	for (const [item, { written, origin, mentions }] of lifted) {
		const exported = item.statement.exported;
		const functionName = item.name === DEFAULT_LOCAL ? "default" : item.name;
		units.push(
			unit(
				item.name,
				"function",
				exported,
				[item],
				mentions,
				(only) =>
					lower(written, item.name, origin, exported, undefined, functionName, only),
				[],
				hasMeta(written),
			),
		);
	}
	if (evalScope !== undefined && !script) {
		for (const [local, binding] of evalScope) {
			if (binding.kind !== "import" && binding.kind !== "namespace") continue;
			const name = evalImportReader(local);
			const read = (builder: SsaBuilder) => {
				const value = emitModuleNameRead(
					builder,
					moduleTarget(local),
					local,
					NO_SOURCE,
					GlobalRead.strict,
					reject,
				);
				builder.emit(Op.Return, NO_SOURCE, value);
			};
			units.push(
				unit(
					name,
					"function",
					false,
					[],
					NO_MENTIONS,
					() => synthetic(name, NO_SOURCE, read, false, "function"),
					[moduleTarget(local)],
				),
			);
		}
	}
	const refused =
		runtimeSource || script || options.mutablePrimordials || !isProjectModule(id)
			? []
			: moduleLockedWrites(input, program, placedFunctions, names, scope, () => {
					context.frontend?.screen("locked-write-screen", input);
					if (!mayWriteLocked(input)) return false;
					if (typeEdits === undefined) return true;
					// With its type, `let found: Found | undefined = first()` looks like it assigns `undefined`.
					const erased = text();
					context.frontend?.screen("locked-write-screen", erased);
					return mayWriteLocked(erased);
				});
	const shape: ModuleShape = {
		id,
		role,
		imports,
		exports,
		constants,
		moduleCells,
		...(objects.length > 0 ? { objects } : {}),
		...(options.sourceBuiltin === undefined
			? {}
			: { sourceBuiltin: options.sourceBuiltin }),
		...(commonJS !== undefined ? { commonJS: true } : {}),
		...(commonJSGuard === undefined ? {} : { commonJSGuard }),
		...(commonJSEnums.length === 0 ? {} : { commonJSEnums }),
		...(meta !== undefined ? { importMetaSpecifiers: loaders.metaSpecifiers } : {}),
		...(hostInitializers.has("node:worker_threads") ? { nodeWorkers: true } : {}),
		...(loaders.workerRequests.length === 0
			? {}
			: { workerRequests: loaders.workerRequests }),
		...(refused.length === 0 ? {} : { lockedWrites: refused }),
		...(links.computedImports ? { computedImports: true } : {}),
		...(links.computedDefer ? { computedDefer: true } : {}),
		...(program.topLevelAwait ? { topLevelAwait: true } : {}),
		...(reach === undefined ? {} : { reach }),
		...(unreached === undefined ? {} : { unreached }),
	};
	const familyWork = context.familyWork?.();
	const records = new Map<string, ReadonlyMap<string, StoredFamily>>();
	const reopened = new Map<string, Map<string, PreparedFamily>>();
	const exact = new Map<Unit, StoredDeclaration | undefined>();
	const savedSummaries = new Map<
		Unit,
		ReadonlyMap<string, OptimizedDeclaration["summaries"][number]>
	>();
	let acceptingFamilies = capture !== undefined;
	const localKey =
		tracksFamilies && options.digest !== undefined
			? familyKey(options.digest, [limits, options.mutablePrimordials === true])
			: "";
	const pending = selectPendingDeclarations(units, options.previous);
	if (familyWork !== undefined)
		for (const unit of units) familyWork.summaryHits += unit.reused?.length ?? 0;
	if (context.before !== undefined) {
		const lowered = new Set(pending.map(({ name }) => name));
		const written = [
			...placedFacts
				.filter(({ name }) => lowered.has(name))
				.map(({ written }) => written),
			...[...lifted]
				.filter(([{ name }]) => lowered.has(name))
				.map(([, { written }]) => written),
		];
		// Nothing can take a shape back, so what gives the module up has to come before it.
		if (!json) for (const stored of written) verifyRestored(stored);
		if (lowered.has(MODULE_BODY) && commonJS === undefined)
			for (const stored of program.functions) verifyRestored(stored);
		if (context.frontend !== undefined)
			context.frontend.bodies().reboundBodies += reboundAmong(context.before, written);
	}
	lap?.("identify");
	const work = { declarations: 0, families: 0 };
	const verification: Array<{
		readonly origin: number;
		readonly family: string;
		readonly error: VerificationError;
	}> = [];
	let sharedContext: ModuleContext | undefined;
	if (batches === undefined) {
		const lowered: Array<LoweredDeclaration> = [];
		for (const unit of pending) {
			const prepared = unit.run();
			if ("walk" in prepared) runPendingFamilies(prepared.walk);
			join(unit, prepared, lowered);
		}
		return finishModule(lowered);
	}
	return lowerTogether(batches);

	/** Adds a declaration to `lowered`, unless something is wrong with it. */
	function join(
		unit: Unit,
		prepared: LoweredUnit | PendingDeclaration,
		lowered: Array<LoweredDeclaration>,
	): void {
		const result = "walk" in prepared ? prepared.finish() : prepared;
		if (result !== undefined) lowered.push(describe(unit, result));
	}

	async function lowerTogether(batches: FamilyBatches): Promise<LoweredModule> {
		const prepared: Array<LoweredUnit | PendingDeclaration> = [];
		const walks: Array<FamilyWalk> = [];
		for (const unit of pending) {
			const declaration = unit.run();
			prepared.push(declaration);
			if ("walk" in declaration) walks.push(declaration.walk);
			await batches.pause();
		}
		await runFamilyBatches(walks, batches);
		batches.check();
		const lowered: Array<LoweredDeclaration> = [];
		for (const [index, declaration] of prepared.entries())
			join(pending[index]!, declaration, lowered);
		return finishModule(lowered);
	}

	function finishModule(lowered: ReadonlyArray<LoweredDeclaration>): LoweredModule {
		checkLowering();
		lap?.("ssa");
		return {
			declarations: lowered,
			moduleTarget,
			createdRequireSites: loaders.createdRequires,
			inputs,
			describesCalls: describesCallsIn(runtimeSource, lowered),
			lap,
			reuseOptimized(declaration) {
				const previous = prior?.declarations.get(declaration.name);
				if (
					previous?.result === undefined ||
					previous.optimization !== optimizationKeys.get(declaration.name) ||
					previous.start !== declaration.start ||
					previous.end !== declaration.end ||
					previous.lines !== declarationLines(declaration) ||
					previous.families.size !== declaration.families.size ||
					previous.result.summaries.some(
						({ name, exported }) => declaration.families.get(name)?.exported !== exported,
					)
				)
					return undefined;
				declaration.local?.();
				const current = records.get(declaration.name);
				if (current?.size !== declaration.families.size) return undefined;
				for (const [name, { product, optimized }] of current) {
					const before = previous.families.get(name);
					if (
						before === undefined ||
						before.optimized.ir !== optimized.ir ||
						before.product.names !== product.names ||
						before.product.initializers !== product.initializers
					)
						return undefined;
				}
				if (familyWork !== undefined) familyWork.declarationsReused++;
				return {
					...previous.result,
					summaries: previous.result.summaries.map((summary) => ({
						...summary,
						declaration: declaration.identity,
					})),
				};
			},
			outline(optimized) {
				context.frontend?.retainSource(input, erased?.text ?? input);
				const analyzed = finalizeModuleOutline(
					{
						shape,
						text: input,
						units,
						inputs,
						work,
						requestCells,
						contradicted: options.contradicted,
						lap,
						reopen: (unit, name, expected, summaries) => {
							const familyWork = context.familyWork?.();
							const earlier = exactResult(unit);
							if (earlier?.result !== undefined) {
								let saved = savedSummaries.get(unit);
								if (saved === undefined) {
									saved = new Map(
										earlier.result.summaries.map((item) => [item.name, item]),
									);
									savedSummaries.set(unit, saved);
								}
								const summary = saved.get(name);
								if (JSON.stringify(summary) === JSON.stringify(expected)) {
									if (familyWork !== undefined) {
										familyWork.ssaReused++;
										if (earlier.start !== unit.start) familyWork.positionRebases++;
									}
									return openFinalFamily(
										earlier.result,
										name,
										unit.start - earlier.start,
									);
								}
							}
							if (expected.reconstruction === undefined || unit.reused === undefined)
								return undefined;
							const path = reconstructionInputs(name, summaries);
							if (!path.walk.has(unit.name)) return undefined;
							const declaration = lowerUnit(unit, path);
							const result = reconstructFamily(
								declaration,
								inputs,
								expected,
								summaries,
								lap,
							);
							if (result !== undefined && familyWork !== undefined)
								familyWork.reconstructed++;
							return result;
						},
						reproduce: (unit): OptimizedDeclaration => {
							const familyWork = context.familyWork?.();
							const declaration = lowerUnit(unit);
							reopened.delete(unit.name);
							if (familyWork !== undefined)
								familyWork.reconstructed += declaration.families.size;
							return optimizeDeclaration(
								declaration,
								inputs,
								describesCallsIn(runtimeSource, [declaration]),
								lap,
							);
						},
					},
					optimized,
				);
				if (capture !== undefined) {
					for (const unit of units) {
						if (unit.optimized !== undefined)
							capture.put(unit.name, {
								start: unit.start,
								end: unit.end,
								lines: declarationLines(unit),
								identity: unit.identity,
								optimization: optimizationKeys.get(unit.name) ?? "",
								families: records.get(unit.name) ?? new Map(),
								result: unit.optimized,
							});
						else {
							const earlier = exactResult(unit);
							if (earlier !== undefined) capture.put(unit.name, earlier);
						}
					}
				}
				acceptingFamilies = false;
				records.clear();
				return analyzed;
			},
		};
	}

	function declarationLines({
		start,
		end,
		origin,
	}: Pick<Unit, "start" | "end" | "origin">): string {
		const last = locate(lines, end).line;
		return digest(() => [
			origin.column,
			lines.subarray(origin.line, last).map((offset) => offset - start),
		]);
	}

	function exactResult(unit: Unit) {
		if (exact.has(unit)) return exact.get(unit);
		const previous = prior?.declarations.get(unit.name);
		const result =
			previous?.identity === unit.identity &&
			previous.optimization === optimizationKeys.get(unit.name) &&
			(unit.name !== MODULE_BODY || previous.start === unit.start) &&
			previous.lines === declarationLines(unit)
				? previous
				: undefined;
		exact.set(unit, result);
		return result;
	}

	function declarators(): Array<Declarator> {
		const result: Array<Declarator> = [];
		const recorded = new Set<number>();
		let nextStatement = 0;
		for (const item of program.declarators ?? []) {
			while (statements[nextStatement] && statements[nextStatement]!.end <= item.start)
				nextStatement++;
			const statement = statements[nextStatement];
			if (statement === undefined || statement.kind === "statement") continue;
			recorded.add(item.slot);
			result.push({
				...item,
				end: statement.kind === "default" ? statement.end : item.end,
				statement,
				name: item.slot === NO_SLOT ? "" : reader.bindingName(item.slot),
				kind: item.slot === NO_SLOT ? LocalKind.const : reader.localKind(item.slot),
				initialized: item.from < item.to,
			});
		}
		const ordered: Array<number> = [];
		for (let slot = 0; slot < reader.header(Header.locals); slot++) {
			if (
				reader.isOwnLocal(slot) &&
				!recorded.has(slot) &&
				!scope.has(reader.bindingName(slot))
			)
				ordered.push(slot);
		}
		if (script || ordered.length === 0) return result;
		let next = 0;
		for (const statement of statements) {
			while (
				ordered[next] !== undefined &&
				reader.localPosition(ordered[next]!) < statement.start
			)
				next++;
			let from = statement.from;
			const initializers = new Map<
				number,
				{ from: number; to: number; initialized: boolean }
			>();
			for (
				let pc = statement.from;
				statement.kind !== "statement" && pc < statement.to;
				pc++
			) {
				reader.seek(pc);
				if (reader.op !== HirOp.InitializeBinding || !reader.isOwnLocal(reader.operand))
					continue;
				const slot = reader.operand;
				const value = operationAt(reader, pc - 1);
				initializers.set(slot, {
					from,
					to: pc,
					initialized: value !== HirOp.Undefined,
				});
				from = pc + 1;
			}
			while (
				ordered[next] !== undefined &&
				reader.localPosition(ordered[next]!) < statement.end
			) {
				const slot = ordered[next++]!;
				result.push({
					name: reader.bindingName(slot),
					slot,
					start: reader.localPosition(slot),
					end: statement.end,
					kind: reader.localKind(slot),
					statement,
					...(initializers.get(slot) ?? { from, to: from, initialized: false }),
				});
			}
		}
		const accounted = new Set(result.map(({ slot }) => slot));
		for (const slot of ordered)
			if (!accounted.has(slot))
				throw new Rejection(
					"unsupported",
					"Module binding outside a recorded statement",
					reader.localPosition(slot),
					reader.localPosition(slot),
				);
		return result.sort((left, right) => left.start - right.start);
	}

	/** The value of a declarator and the code in its pattern. */
	function codeOf({
		from,
		to,
		pattern = [],
	}: Declarator): Array<Pick<Declarator, "from" | "to">> {
		return [{ from, to }, ...pattern.map(([from, to]) => ({ from, to }))];
	}

	function firstReads(): ReadonlySet<string> {
		const numberOf = (operand: number) => reader.bindingNumber(operand);
		const items: Array<FirstReadsItem> = placedFacts.map(({ number, mentions }) => ({
			names: mentions.names,
			binds: [number],
			hoisted: true,
		}));
		const mentionsOf = (ranges: Parameters<typeof moduleMentions>[2]) =>
			moduleMentions(program, names, ranges, embeds.reads, enumSkips).names;
		for (const statement of statements) {
			const bindings = declaratorsByStatement.get(statement);
			if (statement.kind === "statement" || !bindings) {
				items.push({ names: mentionsOf([statement]), binds: [] });
				continue;
			}
			for (const binding of bindings) {
				if (!binding.initialized) continue;
				if (binding.enum !== undefined) {
					items.push({ names: [], binds: [numberOf(binding.slot)], inert: true });
					continue;
				}
				const group = patternBindings.get(binding.start) ?? [];
				if (
					binding.pattern !== undefined &&
					binding.slot !== NO_SLOT &&
					group[0] !== binding
				)
					continue;
				const ranges = codeOf(binding);
				if (binding.pattern !== undefined) {
					items.push({
						names: mentionsOf(ranges),
						binds: group.map(({ slot }) => numberOf(slot)),
					});
					continue;
				}
				// A resource is asked for its method right away, and a getter can answer that.
				const reads: InertReads | undefined = binding.resource
					? undefined
					: {
							next: binding.from,
							taken: new Array<number>(),
							extended: new Array<number>(),
						};
				const { names: mentions } = moduleMentions(
					program,
					names,
					ranges,
					embeds.reads,
					enumSkips,
					reads,
				);
				const inert = reads !== undefined && reads.next >= 0;
				if (inert && !reads.hasClass) initializerOf(binding).inertReads = reads.taken;
				items.push({
					names: mentions,
					binds: binding.slot === NO_SLOT ? [] : [numberOf(binding.slot)],
					inert,
					taken: reads?.taken.map(numberOf),
					extended: reads?.extended.map(numberOf),
				});
			}
		}
		return new Set(
			Array.from(moduleFirstReads(items, names.size), (name) => names.text(name)),
		);
	}

	/** The table keeps names of earlier versions of the module, so what it has can be too much. */
	function makesViews(): boolean {
		const constructors = new Set(
			VIEW_NAMES.filter((name) => names.has(name)).map((name) => names.intern(name)),
		);
		if (constructors.size === 0) return false;
		const isMade = (mentioned: ReadonlyArray<number>) =>
			mentioned.some((name) => constructors.has(name));
		return (
			facts.some(({ mentions }) => isMade(mentions.names)) ||
			isMade(moduleMentions(program, names, program.statements).names)
		);
	}

	function orderedEvalScope(): ReadonlyMap<string, ModuleBinding> {
		const positions = new Map<string, number>();
		for (const link of program.links)
			if (link.kind === "import")
				for (const { local } of link.bindings)
					positions.set(names.text(local.name), local.start);
		for (const { local } of embeds.requests) positions.set(local, input.length);
		for (const { name, written } of facts) positions.set(name, written.start);
		for (const { name, start, statement } of declarations)
			if (statement.kind !== "statement" && !positions.has(name))
				positions.set(name, start);
		return new Map(
			[...scope].sort(
				([left], [right]) =>
					(positions.get(left) ?? Infinity) - (positions.get(right) ?? Infinity),
			),
		);
	}

	/** Each name once with what it stands for, in the order of their texts. */
	function mentionedNames({ names: numbers, added }: Mentions): Array<string> {
		return [
			...new Set([...numbers.map((name) => names.text(name)), ...(added ?? [])]),
		].sort();
	}

	function bindingIdentity(name: string) {
		const binding = scope.get(name);
		// A dynamically loaded module reads the namespace cell for this particular request.
		return options.loaded && (binding?.kind === "import" || binding?.kind === "namespace")
			? moduleTarget(name)
			: (binding ?? null);
	}

	function unit(
		name: string,
		kind: "module" | "function",
		exported: boolean,
		spans: ReadonlyArray<SourceSpan>,
		mentions: Mentions,
		run: Unit["run"],
		extra: ReadonlyArray<unknown> = [],
		readsMeta = kind === "module",
	): Unit {
		const start = spans[0]?.start ?? 0;
		const origin = locate(lines, start);
		let identity = "";
		// Without a digest nothing is compared, and what a declaration reads isn't gathered.
		if (options.digest !== undefined) {
			const read = mentionedNames(mentions);
			const lateTableReads = new Set<string>();
			for (const name of read) {
				const binding = scope.get(name);
				const table = binding?.kind === "state" ? (binding.name ?? name) : name;
				if (lateTables.has(table)) lateTableReads.add(table);
			}
			const summary = declarationSummaryInputs(inputs, name, [...lateTableReads].sort());
			if (tracksFamilies)
				optimizationKeys.set(name, optimizationKey(options.digest, inputs, summary));
			identity = digest(() => [
				"module-unit-v4",
				id,
				role,
				kind,
				name,
				exported,
				strict,
				options.limits ?? "standard",
				inputs.mutablePrimordials,
				inputs.makesViews,
				inputs.getters,
				runtimeSource,
				inputs.contracts,
				inputs.loaded,
				spans.map(({ start, end }) => identitySlice(start, end)),
				spans.map(({ start: begin, end }) => [begin - start, end - begin]),
				spans.slice(1).map(({ start }) => relativePosition(lines, origin, start)),
				mentions.directEval && !context.ignoresBindings && evalScope !== undefined
					? [...evalScope.keys()].map((name) => [name, bindingIdentity(name)])
					: read.map((name) => [
							name,
							context.ignoresBindings ? null : bindingIdentity(name),
						]),
				...sitesIn(spans, readsMeta),
				summary,
				...(kind === "module" && commonJS !== undefined ? [commonJS] : []),
				...extra,
			]);
		}
		return {
			name,
			identity,
			origin,
			start,
			end: spans.at(-1)?.end ?? start,
			reused: undefined,
			optimized: undefined,
			run,
		};
	}

	/** Checks a function that can have come from storage, once before anything lowers it. */
	function verifyRestored(written: FunctionHir): void {
		if (!context.isRestored || verified.has(written.body)) return;
		verifyFunction(written, names);
		verified.add(written.body);
	}

	function lower(
		written: FunctionHir,
		name: string,
		origin: number,
		exported: boolean,
		moduleBody?: ModuleBodyPlacement,
		functionName?: string,
		only?: FamilyWalkOptions["only"],
	): PendingDeclaration {
		for (const stored of moduleBody === undefined ? [written] : written.functions)
			verifyRestored(stored);
		const required =
			requireSites === undefined
				? written
				: projectRequires(written, names, requireSites);
		const projected =
			name === COMMONJS_WRAPPER && !moduleEval && !options.mutablePrimordials
				? foldPrivateModuleEnums(program, required, names)
				: required;
		const where: Placement = {
			family: name,
			origin,
			exported,
			fixedBuiltins: !options.mutablePrimordials,
			script,
			answers: outerNames(written.body, names).map((name) =>
				layout === undefined
					? moduleTarget(name)
					: callerAnswer(layout, name, moduleTarget(name)),
			),
			createdRequires: loaders.createdRequires,
			reject,
			validateJson,
			module: placement,
			evalModuleScope: evalScope,
			moduleBody,
			functionName,
			work: context.frontend?.families?.(),
		};
		let opened = reopened.get(name);
		if (only !== undefined && opened === undefined)
			reopened.set(name, (opened = new Map<string, PreparedFamily>()));
		const contextOfFamily =
			moduleBody?.script === undefined
				? (sharedContext ??= moduleContext(where))
				: moduleContext(where);
		const walk = pendingFamilies(
			declaredFamily(projected, names, where),
			contextOfFamily,
			names,
			{
				prior,
				capture: only === undefined && acceptingFamilies ? capture : undefined,
				digest: options.digest,
				optimization: localKey,
				limits,
				work: context.familyWork?.(),
				lap,
				only,
				opened,
			},
		);
		return {
			walk,
			finish() {
				const { products } = walk;
				const failures = walk.failures();
				if (failures !== undefined) {
					for (const [family, { origin, error }] of failures) {
						if (error instanceof VerificationError)
							verification.push({ origin, family, error });
						else
							diagnostics.push(
								rejectionDiagnostic(error, {
									file: id,
									text: input,
									commonJS: commonJS !== undefined,
								}),
							);
					}
					// A rejected maker cannot supply inputs for its children. The rest of the
					// declaration can still report positions before those of the rejected family.
					for (const product of products.values()) {
						for (const { offset, message } of product.rejections) reject(offset, message);
						for (const text of product.jsonTexts) validateJson(text);
					}
					return undefined;
				}
				for (const {
					work: { families },
				} of products.values())
					work.families += families;
				const { families } = joinFamilies(products, where);
				walk.forget();
				let optimized: ReadonlyMap<string, OptimizedFamily> | undefined;
				return {
					families,
					local() {
						if (optimized !== undefined) return optimized;
						const result = walk.result();
						for (const [family, { origin, error }] of walk.failures() ?? [])
							if (error instanceof VerificationError)
								verification.push({ origin, family, error });
						checkLowering();
						if (result.records.size > 0) records.set(name, result.records);
						return (optimized = result.optimized);
					},
				};
			},
		};
	}

	/** Reports what is wrong with a text that a module with data has. */
	function validateJson(text: string): void {
		const error = jsonErrorOffset(text, context.frontend);
		if (error === undefined) return;
		const { line, column } = locate(lineStarts(text), error);
		diagnostics.push({
			file: id,
			line,
			column: column + 1,
			earlyError: { phase: "parse", name: "SyntaxError" },
			message: "syntax error: invalid JSON",
		});
	}

	/**
	 * What the aliases make of the requests that keep their text, as it can be for a loader that has
	 * another name. The wrapper installs the built-ins among them, and its own text doesn't say it.
	 */
	function aliasedRequires(): Array<unknown> {
		return imports
			.filter(({ written, require }) => written !== undefined && require !== undefined)
			.map(({ written, require }) => [written, require]);
	}

	function synthetic(
		name: string,
		entry: number,
		run: (builder: SsaBuilder) => void,
		moduleEntry = false,
		kind: "module" | "function" = name === COMMONJS_WRAPPER ? "function" : "module",
	): LoweredFunction {
		const builder = new SsaBuilder({
			name,
			kind,
			params:
				name === COMMONJS_WRAPPER
					? CommonJSParameter.__dirname + 1
					: name === ENTRY_LAUNCHER && layout !== undefined
						? 1
						: 0,
			functionName: "",
			functionLength: name === COMMONJS_WRAPPER ? CommonJSParameter.__dirname + 1 : 0,
			constructible: false,
			fixedBuiltins: !options.mutablePrimordials,
			entry,
			...(moduleEntry ? { moduleEntry: true } : {}),
		});
		run(builder);
		if (!builder.terminated)
			builder.emit(Op.Return, NO_SOURCE, builder.emit(Op.Undefined, NO_SOURCE));
		const families = new Map<string, LoweredFamily>();
		families.set(name, {
			ir: builder.finish(strict),
			owner: null,
			exported: false,
			initializers: [],
			names: NO_SPELLINGS,
		});
		return { families };
	}

	/** What the source does wrong comes before a failed check of the compiler, which can follow from it. */
	function checkLowering(): void {
		if (diagnostics.length > 0) {
			diagnostics.sort(
				(left, right) =>
					left.line - right.line ||
					left.column - right.column ||
					(left.message < right.message ? -1 : Number(left.message !== right.message)),
			);
			throw new CompileError(diagnostics);
		}
		if (verification.length > 0) {
			verification.sort(
				(left, right) =>
					left.origin - right.origin ||
					(left.family < right.family ? -1 : Number(left.family !== right.family)),
			);
			throw verification[0]!.error;
		}
	}

	function lowerUnit(unit: Unit, only?: FamilyWalkOptions["only"]): LoweredDeclaration {
		const prepared = unit.run(only);
		let record: LoweredUnit | undefined;
		if ("walk" in prepared) {
			runPendingFamilies(prepared.walk);
			record = prepared.finish();
		} else record = prepared;
		checkLowering();
		return describe(unit, record!);
	}

	function describe(unit: Unit, record: LoweredUnit): LoweredDeclaration {
		const { name, identity, origin, start, end } = unit;
		work.declarations++;
		if (record.local === undefined) {
			work.families += record.families.size;
			const reuse = context.familyWork?.();
			if (reuse !== undefined) {
				reuse.ssaBuilds += record.families.size;
				reuse.misses.missing += record.families.size;
			}
		}
		return {
			name,
			identity,
			origin,
			start,
			end,
			families: record.families,
			...(record.local === undefined ? {} : { local: record.local }),
		};
	}

	function digest(value: () => unknown): string {
		return options.digest?.(encoder.encode(JSON.stringify(value()))) ?? "";
	}

	function text(): string {
		return withoutTypes().text;
	}

	function withoutTypes(): ErasedText {
		return (erased ??= typeEdits?.erase(input) ?? new ErasedText(input));
	}

	function identitySlice(start: number, end: number): string {
		const source = withoutTypes();
		const { requests } = embeds;
		let first = 0;
		let after = requests.length;
		while (first < after) {
			const mid = (first + after) >>> 1;
			if (requests[mid]!.origin.start < start) first = mid + 1;
			else after = mid;
		}
		let at = start;
		let slice = "";
		for (let index = first; index < requests.length; index++) {
			const { local, origin } = requests[index]!;
			if (origin.end > end) break;
			const blank = source
				.slice(origin.start, origin.end)
				.replace(/[^\r\n\u2028\u2029]/g, " ");
			const line = blank.search(/[\r\n\u2028\u2029]/);
			slice +=
				source.slice(at, origin.start) +
				local +
				blank.slice(line < 0 ? local.length : Math.min(line, local.length));
			at = origin.end;
		}
		return slice + source.slice(at, end);
	}
}

/** Whether a function or one in it reads `import.meta`. */
function hasMeta({ context = 0 }: FunctionHir): boolean {
	return (context & Context.importMeta) !== 0;
}

function operationAt(reader: BodyReader, pc: number): number {
	reader.seek(pc);
	return reader.op;
}

/** Whether a module that code can load modules with is in `specifier`. */
function canLoad(specifier: string): boolean {
	const host = canonicalHostSpecifier(specifier);
	return host === "node:module" || host === "node:process";
}

/** An arrow has lexical `this`; receiver flags include reads of one by a nested arrow or eval. */
function ignoresReceiver(written: FunctionHir): boolean {
	const flags = written.body[Header.flags]!;
	return (
		(flags & BodyFlag.arrow) !== 0 ||
		(flags & (BodyFlag.readsReceiver | BodyFlag.superProperty | BodyFlag.superCall)) === 0
	);
}
