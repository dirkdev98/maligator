import { ffiModuleName } from "../../ffi/module-contract.ts";
import { CompileError } from "../diagnostics.ts";
import type { Diagnostic } from "../diagnostics.ts";
import { EMBED_MODULE_PREFIX } from "../embed-declarations.ts";
import { runGrammar } from "../frontend-grammar.ts";
import type { FrontendProfile } from "../frontend-profile.ts";
import {
	emitCommonJSBody,
	emitCommonJSJson,
	emitHoistedModuleFunction,
	emitLoadedModule,
	emitModuleLauncher,
	moduleExportSlot,
} from "../module-body-emission.ts";
import {
	COMMONJS_WRAPPER,
	CommonJSParameter,
	ENTRY_LAUNCHER,
	familySymbol,
	isEntryRole,
	isTypeScript,
	MODULE_BODY,
	MODULE_INSTANTIATE,
} from "../graph.ts";
import type { ExportInterface, ModuleRole } from "../graph.ts";
import { moduleCell, NO_SOURCE, Op } from "../ir.ts";
import { jsonErrorOffset } from "../json-diagnostics.ts";
import { LIMITS } from "../limits.ts";
import { locate, optimizeDeclaration, relativePosition } from "../lowered-declaration.ts";
import type {
	LoweredDeclaration,
	LoweredFamily,
	OptimizeDeclarationInputs,
} from "../lowered-declaration.ts";
import {
	GLOBAL_MODULE_TARGET,
	projectModuleTarget,
} from "../module-names.ts";
import type { ModuleBinding, ModuleCell, ModuleTarget } from "../module-names.ts";
import {
	describesCallsIn,
	finalizeModuleOutline,
	selectPendingDeclarations,
} from "../module-outline.ts";
import type { ModuleOutlineUnit, OptimizedDeclaration } from "../module-outline.ts";
import { HOST_IMPORTS } from "../node-host.ts";
import { stageTimer } from "../profile.ts";
import { moduleFile, requestKey, sourceFile } from "../source.ts";
import { lineStarts } from "../source-locations.ts";
import type {
	AnalyzeOptions,
	lowerModuleDeclarations,
	ModuleConstant,
	ModuleShape,
} from "../source.ts";
import { SsaBuilder } from "../ssa.ts";
import { ANY } from "../value-types.ts";
import { BodyFlag, BodyReader, Header, HirOp, LocalKind, outerNames } from "./hir.ts";
import type { FunctionHir } from "./hir.ts";
import { lowerFunction } from "./lower.ts";
import type { LoweredFunction } from "./lower.ts";
import type {
	GeneratedModule,
	ModuleBodyPlacement,
	ModulePlacement,
} from "./module-emission.ts";
import {
	moduleConstant,
	moduleFirstReads,
	moduleMentions,
	valueKinds,
} from "./module-facts.ts";
import type { FirstReadsItem } from "./module-facts.ts";
import { bindModuleLinks } from "./module-links.ts";
import { evalContext, scriptBody } from "./entries-script.ts";
import type { RejectModule } from "./module-links.ts";
import { moduleLoaders } from "./module-loaders.ts";
import { DEFAULT_LOCAL } from "./module-syntax.ts";
import type { ModuleStatement } from "./module-syntax.ts";
import { NameTable } from "./names.ts";
import { parseProgram } from "./parser.ts";
import type { ParsedFunction, ParsedProgram } from "./parser.ts";
import { Rejection } from "./rejection.ts";

interface Unit extends ModuleOutlineUnit {
	readonly start: number;
	readonly end: number;
	readonly run: () => LoweredFunction;
}

interface SourceSpan {
	readonly start: number;
	readonly end: number;
}

interface Declarator {
	readonly name: string;
	readonly slot: number;
	readonly start: number;
	readonly from: number;
	readonly to: number;
	readonly statement: ModuleStatement;
	readonly kind: number;
	readonly initialized: boolean;
	readonly end: number;
	readonly resource?: true;
}

interface CandidateOptions {
	readonly names?: NameTable;
	readonly parsed?: ParsedProgram;
	readonly frontend?: FrontendProfile;
}

const encoder = new TextEncoder();
const NO_NAMES: ReadonlyMap<number, string> = new Map();

/** Lowers a complete candidate module without borrowing the control frontend's binding answers. */
export function lowerCandidateModule(
	id: string,
	role: ModuleRole,
	input: string,
	options: AnalyzeOptions,
	candidate: CandidateOptions = {},
): ReturnType<typeof lowerModuleDeclarations> {
	let erased: string | undefined;
	const names = candidate.parsed?.names ?? candidate.names ?? new NameTable(0);
	const script = options.script !== undefined;
	const json = options.commonJS !== undefined && id.endsWith(".json");
	const runtimeSource =
		options.loaded === true ||
		options.runtimeScript === true ||
		options.evalCode !== undefined;
	const profile = options.profile ?? candidate.frontend;
	const lap = profile && stageTimer(profile);
	const parsed =
		candidate.parsed ??
		runGrammar(
			candidate.frontend,
			"candidate-module",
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
				completes: options.runtimeScript === true || options.evalCode !== undefined,
				isDynamicFunction: options.dynamicFunction,
			},
		);
	if (parsed instanceof Rejection) throw parsed;
	lap?.("parse");
	const { program, typeEdits } = parsed;
	const commonJS =
		options.commonJS === undefined
			? undefined
			: ["default", "module.exports", ...options.commonJS];
	const written = script
		? scriptBody(parsed, options.evalCode !== undefined)
		: undefined;
	const functions: ReadonlyArray<ParsedFunction> =
		commonJS === undefined
			? (written?.functions ?? parsed.functions)
			: [
					{
						body: program.body,
						functions: program.functions,
						start: 0,
						end: input.length,
					},
				];
	const statements =
		commonJS === undefined ? (written?.statements ?? program.statements) : [];
	if (typeof options.evalCode === "object")
		throw new Rejection("unsupported", "The environment of a direct eval", 0, 0);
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
	const links = bindModuleLinks(program, names, scope, role, options, reject);
	if (diagnostics.length) throw new CompileError(diagnostics);
	const { imports: linkedImports, exports, hostInitializers, requestCells } = links;
	const limits = LIMITS[options.limits ?? "standard"];
	const facts = functions.map((written) => {
		const child = new BodyReader(written.body, names);
		const name = child.name(child.header(Header.name));
		if (!script)
			scope.set(name, { kind: "function", family: name, early: true, immutable: false });
		return { written, name, ...moduleMentions(written, names) };
	});
	const declarations = commonJS === undefined && !script ? declarators() : [];
	for (const { name } of declarations) scope.set(name, { kind: "module-lexical" });
	const loaders = moduleLoaders(program, parsed.functions, names, scope, lines, {
		commonJS: options.commonJS !== undefined,
		runtimeSource,
		possibleLoaders:
			program.loaderSyntax === true ||
			program.dynamicImports?.some(
				({ specifier }) => specifier === "node:module" || specifier === "module",
			) === true,
		meta: program.importMeta !== undefined,
		workers: program.importMeta !== undefined || commonJS !== undefined || options.aliases !== undefined || hostInitializers.has("node:worker_threads"),
		aliases: options.aliases,
		computed: options.evalPolicy === true ? () => {} : links.recordBuiltins,
		onHost: (specifier) => hostInitializers.add(specifier),
	});
	const requires: typeof linkedImports = [];
	for (const record of loaders.imports)
		if (commonJS === undefined || (record.require === undefined && !record.resolveOnly)) linkedImports.push(record);
		else requires.push(record);
	const imports = requires.length === 0 ? linkedImports : requires.concat(linkedImports);
	const commonJSExports = options.loaded ? undefined : commonJS;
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
	const exportPositions: Array<{ exported: string; local: string; start: number }> = [];
	for (const { written, name } of facts)
		if (written.exportedAs !== undefined)
			exportPositions.push({
				exported: names.text(written.exportedAs),
				local: name,
				start: written.start,
			});
	for (const { name, statement, start } of declarations)
		if (statement.exported)
			exportPositions.push({
				exported: statement.kind === "default" ? "default" : name,
				local: name,
				start,
			});
	for (const link of program.links)
		if (link.kind === "named" && link.request === undefined)
			for (const { local, exported } of link.bindings)
				exportPositions.push({
					exported: names.text(exported.name),
					local: names.text(local.name),
					start: exported.start,
				});
	for (const { exported, local } of exportPositions.sort(
		(left, right) => left.start - right.start,
	))
		localExports.set(exported, local);

	const bodyFacts = moduleMentions(program, names);
	const writes = bodyFacts.writes;
	const nestedWrites = bodyFacts.nestedWrites;
	const mentioned = new Set(localExports.values());
	for (const fact of facts) {
		for (const name of fact.names) mentioned.add(name);
		for (const name of fact.writes) writes.add(name);
		for (const name of fact.nestedWrites) nestedWrites.add(name);
	}
	const single = new Set<string>();
	const repeated = new Set<string>();
	for (const declaration of declarations) {
		const { name, initialized } = declaration;
		if (single.has(name) || !initialized) repeated.add(name);
		single.add(name);
	}
	for (const name of single)
		if (repeated.has(name) || writes.has(name) || nestedWrites.has(name))
			single.delete(name);
	const maybeEarly =
		options.reachedEarly === true ||
		imports.some((record) => !record.dynamicOnly && !record.resolveOnly);
	const isAlone = !options.loaded && !maybeEarly;
	const declaratorsByStatement = Map.groupBy(declarations, ({ statement }) => statement);
	const readLater = isAlone ? firstReads() : new Set<string>();
	const filled = (name: string) => isAlone && single.has(name) && readLater.has(name);
	const effectiveKind = (item: Declarator) =>
		filled(item.name) ? LocalKind.const : item.kind;
	const constantNames = new Set<string>();
	const lifted = new Map<
		Declarator,
		{
			readonly written: FunctionHir;
			readonly origin: number;
			readonly mentions: Set<string>;
		}
	>();
	for (const item of declarations) {
		if (!item.initialized || item.resource || effectiveKind(item) !== LocalKind.const)
			continue;
		reader.seek(item.to - 1);
		if (reader.op !== HirOp.Function) continue;
		const written = program.functions[reader.operand]!;
		if (item.to - item.from !== written.body[Header.outers]! + 1) continue;
		const mentions = moduleMentions(written, names).names;
		for (const name of mentions) mentioned.add(name);
		mentions.add(item.name);
		lifted.set(item, { written, origin: reader.position, mentions });
	}
	const constantData = new Map<
		Declarator,
		NonNullable<ReturnType<typeof moduleConstant>>
	>();
	if (!options.loaded)
		for (const item of declarations) {
			if (
				effectiveKind(item) !== LocalKind.const ||
				!item.initialized ||
				item.resource ||
				item.name === DEFAULT_LOCAL
			)
				continue;
			const expression = moduleConstant(reader, item.from, item.to, scope, constantNames);
			if (expression === undefined) continue;
			constantNames.add(item.name);
			constantData.set(item, expression);
		}
	const staticStatements = new Set<ModuleStatement>();
	for (const [statement, items] of declaratorsByStatement) {
		if (items.every((item) => constantData.has(item) || lifted.has(item)))
			staticStatements.add(statement);
		else if (items.some((item) => constantData.has(item) || lifted.has(item)))
			throw new Rejection(
				"unsupported",
				"Mixed static and runtime declarators",
				statement.start,
				statement.end,
			);
	}
	const firstEffect =
		statements.find((statement) => !staticStatements.has(statement))?.start ?? Infinity;
	const early = (item: Declarator) =>
		item.start < firstEffect ||
		(staticStatements.has(item.statement) && filled(item.name));
	for (const item of constantData.keys())
		scope.set(item.name, { kind: "constant", early: early(item) });
	for (const item of lifted.keys())
		scope.set(item.name, {
			kind: "function",
			family: item.name,
			early: early(item),
			immutable: true,
		});

	const skip = new Map<number, number>();
	const bodyStatements = statements.filter((statement) => {
		if (
			!staticStatements.has(statement) ||
			role === "entry" ||
			maybeEarly ||
			statement.start >= firstEffect
		)
			return true;
		if (statement.from !== statement.to) skip.set(statement.from, statement.to);
		return false;
	});
	const bodySet = new Set(bodyStatements);
	let moduleCells = commonJSExports?.length ?? (options.loaded ? requestCells?.size ?? 0 : 0);
	const cells = new Map<number, ModuleCell>();
	const targets = new Map<number, ModuleTarget>();
	const kinds = new Map<string, number>();
	for (const item of declarations) {
		if (!item.initialized || !single.has(item.name)) continue;
		kinds.set(item.name, valueKinds(reader, item.to - 1, kinds));
	}
	for (const item of declarations) {
		if (!bodySet.has(item.statement) || cells.has(item.slot)) continue;
		const { name, slot } = item;
		const kind = effectiveKind(item);
		const binding = scope.get(name)!;
		const late =
			binding.kind === "module-lexical" ||
			((binding.kind === "constant" || binding.kind === "function") && !binding.early);
		if (
			kind !== LocalKind.variable &&
			!(maybeEarly && (constantNames.has(name) || lifted.has(item))) &&
			!(late && mentioned.has(name))
		)
			continue;
		const known = kinds.get(name) ?? ANY;
		const cell: ModuleCell = {
			kind: "state",
			slot: moduleCells++,
			hoisted: kind === LocalKind.variable,
			mutable: kind !== LocalKind.const,
			settled:
				kind === LocalKind.const ||
				(!nestedWrites.has(name) && (kind === LocalKind.variable || !writes.has(name))),
			...(filled(name) ? { filled: true } : {}),
			...(known === ANY ? {} : { kinds: known }),
			...(binding.kind === "function" ? { family: binding.family } : {}),
		};
		scope.set(name, cell);
		cells.set(slot, cell);
	}
	const scriptDeclarations = written?.declare((slot, name, cell) => {
		scope.set(name, cell);
		cells.set(slot, cell);
	}, () => moduleCells++);
	const hoisted = script
		? []
		: facts.filter(({ name }) => writes.has(name) || nestedWrites.has(name));
	for (const { name } of hoisted)
		scope.set(name, { kind: "state", slot: moduleCells++, hoisted: true, mutable: true });
	const nextSite = (): ModuleCell => ({
		kind: "state",
		slot: moduleCells++,
		hoisted: true,
		mutable: true,
	});
	let meta: ModuleCell | undefined;
	const templates = new Map<number, ModuleCell>();
	for (const position of program.templates ?? []) {
		if (!meta && program.importMeta !== undefined && program.importMeta < position)
			meta = nextSite();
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
	const placement: ModulePlacement = {
		source: sourceFile(id),
		runtimeImports: runtimeSource,
		entry: isEntryRole(role) && !options.loaded,
		meta,
		templates,
		generated,
		requestLiterals: loaders.literals.size > 0 ? loaders.literals : undefined,
		validateJson: generated?.kind === "data" ? (text) => {
			const error = jsonErrorOffset(text, candidate.frontend);
			if (error === undefined) return;
			const { line, column } = locate(lineStarts(text), error);
			diagnostics.push({
				file: id, line, column: column + 1, earlyError: { phase: "parse", name: "SyntaxError" },
				message: "syntax error: invalid JSON",
			});
		} : undefined,
	};
	const siteLayout =
		meta === undefined && templates.size === 0
			? undefined
			: [
					meta?.slot,
					Array.from(templates, ([position, binding]) => [position, binding.slot]),
				];
	const moduleTarget = (name: string): ModuleTarget => {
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
		return projectModuleTarget(name, binding, slot);
	};
	for (let slot = 0; slot < reader.header(Header.locals); slot++) {
		if (reader.localScope(slot) !== 0) continue;
		const name = reader.bindingName(slot);
		const binding = scope.get(name);
		if (binding === undefined || binding.kind === "module-lexical") continue;
		if (
			(binding.kind === "constant" ||
				(binding.kind === "function" && binding.immutable)) &&
			declarations.some((item) => item.slot === slot && bodySet.has(item.statement))
		)
			continue;
		targets.set(slot, moduleTarget(name));
	}

	const constants: Array<ModuleConstant> = [];
	for (const [item, expression] of constantData) {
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
	const definitions = [...localExports.values()].some((name) => constantNames.has(name))
		? digest(() =>
				constants.map(({ line: _line, column: _column, ...definition }) => definition),
			)
		: "";
	const loadedExports: Array<{ family: string; slot?: number }> = [];
	for (const [exported, name] of localExports) {
		const binding = scope.get(name);
		let entry: ExportInterface;
		switch (binding?.kind) {
			case "constant":
				entry = { kind: "constant", definitions, local: name };
				break;
			case "function":
				entry = { kind: "function", symbol: familySymbol(id, role, binding.family) };
				if (options.loaded) loadedExports.push({ family: binding.family });
				break;
			case "state":
				entry = {
					kind: "state",
					symbol: familySymbol(id, role, MODULE_BODY),
					local: name,
					slot: moduleExportSlot(binding),
					...(constantNames.has(name) ? { definitions } : {}),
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
	const optionalInitializer =
		role === "dependency" &&
		options.sourceBuiltin === undefined &&
		bodyStatements.length > 0 &&
		hostInitializers.size === 0 &&
		moduleCells === constants.length &&
		constants.every(({ cell }) => cell === true) &&
		lifted.size === 0 &&
		bodyStatements.every((statement) => staticStatements.has(statement)) &&
		facts.every(({ names }) => !constants.some((constant) => names.has(constant.name)));
	const initializesImports =
		options.sourceBuiltin !== undefined || imports.some(
			(record) => !record.resolveOnly && record.createdRequireBase === undefined,
		) ||
		hoisted.length > 0 ||
		program.topLevelAwait === true ||
		hostInitializers.has("node:worker_threads");
	const units: Array<Unit> = [];
	const sourceBuiltinName = options.sourceBuiltin === undefined ? undefined : localExports.get("default");
	if (options.sourceBuiltin !== undefined && sourceBuiltinName === undefined)
		throw new Error(`${options.sourceBuiltin} must export its CommonJS value as default`);
	if (
		(role !== "dependency" && !(options.loaded && commonJS)) ||
		bodyStatements.length > 0 ||
		moduleCells > 0 ||
		hostInitializers.size > 0 ||
		(scriptDeclarations?.functions.length ?? 0) > 0
	) {
		const plan: ModuleBodyPlacement = {
			script: script ? {
				entry: bodyStatements[0]?.start ?? 0,
				isEval: options.evalCode !== undefined,
				completes: options.runtimeScript === true || options.evalCode !== undefined,
				declarations: scriptDeclarations,
			} : undefined,
			entry: bodyStatements[0]?.start ?? 0,
			targets,
			cells,
			skip,
			lifted: new Map(
				[...lifted.keys()].map((item) => [
					item.to - 1,
					{ family: item.name, position: item.start },
				]),
			),
			publication: options.sourceBuiltin !== undefined && sourceBuiltinName !== undefined ? {
				id: options.sourceBuiltin,
				name: sourceBuiltinName,
				target: moduleTarget(sourceBuiltinName),
				local: declarations.find((item) => item.name === sourceBuiltinName && bodySet.has(item.statement) && !targets.has(item.slot))?.slot,
			} : undefined,
		};
		const mentions = new Set<string>();
		for (const statement of bodyStatements)
			for (const name of moduleMentions(program, names, statement).names)
				mentions.add(name);
		for (const item of declarations)
			if (bodySet.has(item.statement)) mentions.add(item.name);
		units.push(
			unit(
				MODULE_BODY,
				"module",
				false,
				bodyStatements,
				mentions,
				() => commonJSExports === undefined ? lower(program, MODULE_BODY, 0, false, plan)
					: synthetic(MODULE_BODY, 0, (builder) => emitCommonJSBody(builder, moduleFile(id), isEntryRole(role), commonJSExports)),
				[[...hostInitializers].sort(), optionalInitializer,
					...(options.sourceBuiltin === undefined ? [] : [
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
				new Set(),
				() =>
					synthetic(
						ENTRY_LAUNCHER,
						NO_SOURCE,
						(builder) => {
							if (options.loaded) emitLoadedModule(builder, commonJS !== undefined, hoisted.length > 0, loadedExports);
							else emitModuleLauncher(builder, false, options.runtimeScript === true || options.evalCode !== undefined);
						},
						moduleEntry,
					),
				[
					initializesImports,
					moduleEntry,
					...(runtimeSource ? [options.evalCode !== undefined, null, options.loaded === true] : []),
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
				new Set(hoisted.flatMap(({ names }) => [...names])),
				() =>
					synthetic(MODULE_INSTANTIATE, hoisted[0]!.written.start, (builder) => {
						for (const { name, written } of hoisted) {
							const binding = scope.get(name) as ModuleCell;
							emitHoistedModuleFunction(builder, name, binding, written.start);
						}
					}),
			),
		);
	for (const { written, name, names: mentioned } of facts) {
		const exported = written.exportedAs !== undefined;
		units.push(
			unit(name, "function", exported, [written], mentioned, () =>
				json
					? synthetic(name, NO_SOURCE, (builder) => emitCommonJSJson(builder, input, 0, candidate.frontend))
					: lower(written, name, written.start, exported),
			),
		);
	}
	for (const [item, { written, origin, mentions }] of lifted) {
		const exported = item.statement.exported;
		const functionName = item.name === DEFAULT_LOCAL ? "default" : item.name;
		units.push(
			unit(item.name, "function", exported, [item], mentions, () =>
				lower(written, item.name, origin, exported, undefined, functionName),
			),
		);
	}
	const shape: ModuleShape = {
		id,
		role,
		imports,
		exports,
		constants,
		moduleCells,
		...(options.sourceBuiltin === undefined ? {} : { sourceBuiltin: options.sourceBuiltin }),
		...(commonJS !== undefined ? { commonJS: true } : {}),
		...(meta !== undefined ? { importMetaSpecifiers: loaders.metaSpecifiers } : {}),
		...(hostInitializers.has("node:worker_threads") ? { nodeWorkers: true } : {}),
		...(loaders.workerRequests.length === 0 ? {} : { workerRequests: loaders.workerRequests }),
		...(links.computedImports ? { computedImports: true } : {}),
		...(links.computedDefer ? { computedDefer: true } : {}),
		...(program.topLevelAwait ? { topLevelAwait: true } : {}),
	};
	const inputs: OptimizeDeclarationInputs = {
		id,
		role,
		lineStarts: lines,
		limits,
		runtimeSource,
		loaded: options.loaded === true,
		mutablePrimordials: options.mutablePrimordials === true,
		digest: options.digest,
		hostInitializers,
		imports,
		lateTables: new Set(),
		optionalInitializer,
		initializesImports,
		moduleCells,
	};
	options.onShape?.(shape);
	const pending = selectPendingDeclarations(units, options.previous);
	lap?.("identify");
	const work = { declarations: 0, families: 0 };
	const lowered = pending.map(lowerUnit);
	lap?.("ssa");
	return {
		declarations: lowered,
		moduleTarget,
		createdRequireSites: loaders.createdRequires,
		inputs,
		describesCalls: describesCallsIn(runtimeSource, lowered),
		lap,
		outline(optimized) {
			candidate.frontend?.retainSource(input, erased ?? input);
			return finalizeModuleOutline(
				{
					shape,
					text: input,
					units,
					inputs,
					work,
					requestCells,
					contradicted: options.contradicted,
					lap,
					reproduce: (unit): OptimizedDeclaration => {
						const declaration = lowerUnit(unit);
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
		},
	};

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
				statement,
				name: reader.bindingName(item.slot),
				kind: reader.localKind(item.slot),
				initialized: item.from < item.to,
			});
		}
		const ordered: Array<number> = [];
		for (let slot = 0; slot < reader.header(Header.locals); slot++) {
			if (
				reader.localScope(slot) === 0 &&
				!recorded.has(slot) &&
				!scope.has(reader.bindingName(slot))
			)
				ordered.push(slot);
		}
		if (ordered.length === 0) return result;
		let next = 0;
		for (const statement of statements) {
			if (statement.kind === "statement") continue;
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
			for (let pc = statement.from; pc < statement.to; pc++) {
				reader.seek(pc);
				if (
					reader.op !== HirOp.InitializeBinding ||
					reader.localScope(reader.operand) !== 0
				)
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
					"Module variable declaration inside a statement",
					reader.localPosition(slot),
					reader.localPosition(slot),
				);
		return result.sort((left, right) => left.start - right.start);
	}

	function firstReads(): Set<string> {
		const items: Array<FirstReadsItem> = facts.map(({ name, names }) => ({
			names,
			binds: [name],
			hoisted: true,
		}));
		for (const statement of program.statements) {
			const bindings = declaratorsByStatement.get(statement);
			if (!bindings) {
				items.push({ names: moduleMentions(program, names, statement).names, binds: [] });
				continue;
			}
			for (const binding of bindings) {
				if (!binding.initialized) continue;
				const mentions = moduleMentions(program, names, binding).names;
				reader.seek(binding.to - 1);
				const op = reader.op;
				const inert =
					(binding.to === binding.from + 1 &&
						(op === HirOp.ReadBinding ||
							op === HirOp.SmallInt ||
							op === HirOp.Number ||
							op === HirOp.String ||
							op === HirOp.BigInt ||
							op === HirOp.Boolean ||
							op === HirOp.Null)) ||
					op === HirOp.Function;
				items.push({
					names: mentions,
					binds: [binding.name],
					inert,
					...(op === HirOp.ReadBinding ? { taken: mentions } : {}),
				});
			}
		}
		return moduleFirstReads(items);
	}

	function unit(
		name: string,
		kind: "module" | "function",
		exported: boolean,
		spans: ReadonlyArray<SourceSpan>,
		mentions: ReadonlySet<string>,
		run: Unit["run"],
		extra: ReadonlyArray<unknown> = [],
	): Unit {
		const start = spans[0]?.start ?? 0;
		const origin = locate(lines, start);
		const identity = digest(() => [
			id,
			role,
			kind,
			name,
			exported,
			strict,
			spans.map(({ start, end }) => text().slice(start, end)),
			spans.slice(1).map(({ start }) => relativePosition(lines, origin, start)),
			[...mentions].sort().map((name) => [name, scope.get(name) ?? null]),
			...(siteLayout === undefined ? [] : [siteLayout]),
			...(kind === "module"
				? [moduleCells, ...(commonJS === undefined ? [] : [commonJS])]
				: []),
			...extra,
		]);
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

	function lower(
		written: FunctionHir,
		name: string,
		origin: number,
		exported: boolean,
		moduleBody?: ModuleBodyPlacement,
		functionName?: string,
	): LoweredFunction {
		return lowerFunction(written, names, {
			family: name,
			origin,
			exported,
			fixedBuiltins: !options.mutablePrimordials,
			script,
			answers: outerNames(written.body, names).map(moduleTarget),
			createdRequires: loaders.createdRequires,
			reject,
			module: placement,
			moduleBody,
			functionName,
		});
	}

	function synthetic(
		name: string,
		entry: number,
		run: (builder: SsaBuilder) => void,
		moduleEntry = false,
	): LoweredFunction {
		const builder = new SsaBuilder({
			name,
			kind: name === COMMONJS_WRAPPER ? "function" : "module",
			params: name === COMMONJS_WRAPPER ? CommonJSParameter.__dirname + 1 : 0,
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
		});
		return { families, names: [NO_NAMES, NO_NAMES, NO_NAMES] };
	}

	function lowerUnit(unit: Unit): LoweredDeclaration {
		const { name, identity, origin, start, end } = unit;
		const record = unit.run();
		if (diagnostics.length > 0) throw new CompileError(diagnostics);
		work.declarations++;
		work.families += record.families.size;
		return {
			name,
			identity,
			origin,
			start,
			end,
			families: record.families,
			names: { ...record.names },
		};
	}

	function digest(value: () => unknown): string {
		return options.digest?.(encoder.encode(JSON.stringify(value()))) ?? "";
	}

	function text(): string {
		return (erased ??= typeEdits?.render(input) ?? input);
	}
}

function operationAt(reader: BodyReader, pc: number): number {
	reader.seek(pc);
	return reader.op;
}
