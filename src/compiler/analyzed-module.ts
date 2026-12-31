import type { EvalPolicy } from "../build-config-values.ts";
import type { SourceOrigin } from "./abi.ts";
import type { CallSites, FamilyCalls } from "./calls.ts";
import type { Growth } from "./code-size.ts";
import type { ConstantObject, MemberReads } from "./constant-objects.ts";
import type { FamilyContract } from "./contracts.ts";
import type { CopySizes } from "./copies.ts";
import type { PrivateEntry } from "./entries.ts";
import type { EvalScopeLayout } from "./eval-scope.ts";
import type { ConstantExpression, EncodedConstant } from "./facts.ts";
import type { FrontendProfile } from "./frontend-profile.ts";
import type { FamilyBatches } from "./frontend/family-store.ts";
import { lowerModuleSteps } from "./frontend/module.ts";
import type { LowerModuleOptions } from "./frontend/module.ts";
import { rejectionError } from "./frontend/rejection-diagnostics.ts";
import { Rejection } from "./frontend/rejection.ts";
import type { ExportInterface, ModuleRole } from "./graph.ts";
import type { FamilyIr, PositionTable } from "./ir.ts";
import type { LimitsName, Share } from "./limits.ts";
import type { LockedWrite } from "./locked-write-policy.ts";
import { optimizeDeclaration } from "./lowered-declaration.ts";
import type {
	LoweredDeclaration,
	OptimizeDeclarationInputs,
} from "./lowered-declaration.ts";
import type { LanguageMember } from "./member-installers.ts";
import type { ModuleLinks, ModuleGraphFacts, ModuleReach } from "./module-graph.ts";
import type { ModuleTarget } from "./module-names.ts";
import type { OptimizedDeclaration } from "./module-outline.ts";
import type { NodeSurfacePlatform } from "./node-host.ts";
import type { StageProfile } from "./profile.ts";
import type { RequestAliases } from "./request-names.ts";
import type { NamedUse, ValueFlow } from "./value-flow.ts";

export interface AnalyzeOptions {
	readonly nodeSurfacePlatform?: NodeSurfacePlatform;
	/** Authorizes the private calls in a driver-generated FFI module. */
	readonly ffiModule?: true;
	/** The registry name of a linked source built-in. */
	readonly sourceBuiltin?: string;
	/** The aliased requests that the text may spell. */
	readonly aliases?: RequestAliases;
	/**
	 * Digests what later builds recognize parts of the module by; the host owns hashing.
	 * Source compiled while a program runs goes without, since nothing looks it up again.
	 */
	readonly digest?: (bytes: Uint8Array) => string;
	readonly profile?: StageProfile;
	readonly mutablePrimordials?: boolean;
	readonly evalPolicy?: Exclude<EvalPolicy, false>;
	readonly commonJS?: ReadonlyArray<string>;
	readonly script?: "sloppy" | "strict";
	/**
	 * Compiles Script text supplied at runtime, with a launcher that returns its
	 * completion value. A direct eval carries the caller's static layout.
	 */
	readonly evalCode?: true | EvalScopeLayout;
	/**
	 * A global Script compiled while the program runs. It declares lexical bindings in
	 * the global environment, which eval code cannot, and returns its completion value.
	 */
	readonly runtimeScript?: true;
	readonly dynamicFunction?: true;
	/**
	 * A module or CommonJS file read from the disk while the program runs. It names what
	 * it requests as the source spells it, since its loader decides which module that is,
	 * and reads imports through the namespaces the loader puts in cells of its body.
	 */
	readonly loaded?: true;
	/**
	 * Family summaries of an earlier revision of the module. A declaration whose
	 * identity matches one of theirs takes its summaries from there, and its body is
	 * lowered only when one of its families is emitted.
	 */
	readonly previous?: ReadonlyArray<FamilySummary>;
	/** The profile of what optional work may take; `standard` unless set. */
	readonly limits?: LimitsName;
	/** The symbols of private entries to do without, which an `EntryContradiction` named. */
	readonly contradicted?: ReadonlyArray<string>;
}

export interface ImportRecord {
	readonly specifier: string;
	readonly line: number;
	readonly column: number;
	readonly names: ReadonlyArray<string>;
	/** Static reads through a namespace can name an absent or ambiguous export. */
	readonly members?: ReadonlyArray<string>;
	/** Static method calls, whose callees can require the namespace as their receiver. */
	readonly methods?: ReadonlyArray<string>;
	readonly namespace?: true;
	readonly require?: string;
	/**
	 * The text that the code asks for `require` with, where that isn't the same: `require` is what
	 * an alias stands for, and a call that can also be that of another function keeps its text.
	 */
	readonly written?: string;
	/** A CommonJS filename lookup with no module evaluation edge. */
	readonly resolveOnly?: true;
	/**
	 * The file that a created `require` finds others from: the module's own if it's empty, and
	 * one that starts with a `.` is a path from that file as if it were a directory.
	 */
	readonly createdRequireBase?: string;
	/** The function called may be the program's own, so only a file that holds a module counts. */
	readonly guessed?: true;
	readonly dynamic?: true;
	/**
	 * Only dynamic imports request the module: it adds no evaluation edge, and a
	 * specifier that resolves to nothing rejects the import instead of the build.
	 */
	readonly dynamicOnly?: true;
	/**
	 * Apart from any evaluation-phase request of the same specifier. `import defer` loads
	 * and links the module without evaluating it. `import source` loads it, and then fails
	 * to link, since only a WebAssembly module has a source object.
	 */
	readonly phase?: "defer" | "source";
}

/** A static file URL which may declare a worker entry after import resolution. */
export interface WorkerRequest {
	readonly specifier: string;
	readonly line: number;
	readonly column: number;
	readonly factory?: { readonly specifier: string; readonly name: string };
	readonly explicit?: true;
	/** What `specifier` is a file path from. Without it, it is a URL reference. */
	readonly from?: "module" | "project";
}

/** A module-level `const` with a constant initializer: a fact other families read. */
export interface ModuleConstant {
	readonly name: string;
	readonly exported: boolean;
	readonly line: number;
	readonly column: number;
	/** Declaration order within the module; an initializer may only read earlier constants. */
	readonly ordinal: number;
	/**
	 * Whether the constant is initialized before any function of the program can run.
	 * Only the entry body calls functions, so this is false only for an entry constant
	 * declared after the body's first statement that is not a declaration.
	 */
	readonly early: boolean;
	readonly cell?: boolean;
	readonly expression: ConstantExpression;
}

/**
 * The first use in a family that needs a global or a member: line and column from the
 * family's origin, and what kind of use it is unless it spells the name.
 */
export type UseAt = readonly [line: number, column: number, why?: string];

/** A function and the bindings that it reads from the vector it is made with. */
export type CapturedReads = readonly [family: string, bindings: ReadonlyArray<string>];

/** Declaration answers needed to open one family from a summary hit. */
export interface FamilyReconstruction {
	readonly ownedText?:
		| {
				readonly appends: ReadonlyArray<number>;
				readonly seals: ReadonlyArray<number>;
		  }
		| undefined;
	readonly revisits: number;
	readonly sites?: CallSites | undefined;
	/** The calls that gave way to the body of their function. */
	readonly placed?: ReadonlyArray<readonly [call: number, family: string]> | undefined;
	/** What placing them left of its growth. */
	readonly growth?: Growth | undefined;
	/** Whether it runs in others alone, so that its own body is gone. */
	readonly inlined?: true | undefined;
	/** Whether a call gets it where the declaration makes it. */
	readonly passed?: true | undefined;
	/** By function that it makes: what that reads from its vector. */
	readonly reads?: ReadonlyArray<CapturedReads> | undefined;
	/** Changed capture reads as triples of operation, final slot and excluded kinds. */
	readonly captures?: ReadonlyArray<number> | undefined;
	/** Closure births whose body can receive the environment alone. */
	readonly closureCalls?: ReadonlyArray<number> | undefined;
	/** Successful context reads and their proven kind sets. */
	readonly contextKinds?: ReadonlyArray<readonly [number, number]> | undefined;
	/** Vector layouts whose surviving bindings differ from local optimization. */
	readonly vectors?: ReadonlyArray<readonly [number, ReadonlyArray<number>]> | undefined;
	readonly global?: ReadonlyArray<NamedUse> | undefined;
	readonly intl?: ReadonlyArray<NamedUse> | undefined;
	readonly methods?: ReadonlyArray<NamedUse> | undefined;
}

/** What a wrapper may leave in its original exports object. */
export type CommonJSExportPrediction =
	| { readonly kind: "constant"; readonly value: EncodedConstant }
	| {
			readonly kind: "object";
			readonly fields: ReadonlyArray<readonly [string, EncodedConstant]>;
	  };

export interface RequiredMemberRead {
	readonly request: string;
	readonly site: number;
	readonly name: string;
	/** The outer read for a direct chain such as `require("x").Enum.Member`. */
	readonly outer?: { readonly site: number; readonly name: string };
}

export interface FamilySummary {
	readonly name: string;
	readonly symbol: string;
	readonly kind: FamilyIr["kind"];
	readonly syncGenerator?: true;
	/** The family that creates this closure, or null. */
	readonly owner: string | null;
	readonly exported: boolean;
	readonly params: number;
	readonly initializesImports?: boolean;
	readonly optionalInitializer?: boolean;
	readonly requires?: true;
	readonly createdRequires?: true;
	readonly requiredMembers?: ReadonlyArray<RequiredMemberRead>;
	readonly commonJSExports?: ReadonlyArray<readonly [string, CommonJSExportPrediction]>;
	/**
	 * The digest of what the family's code is generated from: the optimized body's
	 * operations, constants and the names it refers to, and the positions it reports,
	 * counted from its family's origin. Positions in the file stay out, so an
	 * edit to a sibling or a declaration inserted before it leaves it unchanged.
	 */
	readonly body: string;
	/**
	 * Identity of the top-level declaration whose lowering produces this family: its
	 * source text, export and the module bindings its names resolve to. An equal
	 * identity lowers to equal summaries, so a later revision reuses them unlowered.
	 */
	readonly declaration: string;
	/** Where the family's positions count from in this revision of the file. */
	readonly origin: SourceOrigin;
	/** The body's terms for the program solve. An absent contract makes no guarantees. */
	readonly contract?: FamilyContract;
	/** Module constants this family reads; `specifier` is null for its own module's. */
	readonly reads: ReadonlyArray<{
		readonly specifier: string | null;
		readonly name: string;
		readonly namespace?: true;
		/** With `namespace`: the deferred namespace an `import defer` binds. */
		readonly deferred?: true;
		readonly dynamic?: true;
		readonly optional?: true;
		readonly receiver?: true;
	}>;
	/** The properties it reads by name of what an import or a cell of its module holds. */
	readonly members?: ReadonlyArray<MemberReads>;
	/** Closure families this family creates. */
	readonly closures: ReadonlyArray<string>;
	/** Local callbacks a module initializer can offer to the ordered evaluator. */
	readonly initializerCallbacks?: ReadonlyArray<string>;
	/**
	 * The free globals its optimized body reads or assigns, by name; `optional` when
	 * every use is a `typeof` probe. They select the runtime installers a program links.
	 */
	readonly globals: ReadonlyArray<{
		readonly name: string;
		readonly optional: boolean;
		readonly at?: UseAt;
	}>;
	readonly languageMembers: ReadonlyArray<{
		readonly name: LanguageMember;
		readonly at?: UseAt;
	}>;
	/**
	 * What its declaration does with the global object and `Intl`, and with values that
	 * other declarations pass it, in the family that stands for the declaration.
	 */
	readonly flow?: ValueFlow;
	/** Its calls, what it returns and what its declaration stores, for `facts.ts`. */
	readonly calls?: FamilyCalls;
	readonly importMeta?: true;
	readonly operations: number;
	readonly reconstruction?: FamilyReconstruction;
	readonly blocks: number;
	/**
	 * In a private entry: the function whose body it shares, and how its calls differ
	 * from those of that function.
	 */
	readonly entry?: PrivateEntry;
}

export interface ModuleOutline {
	readonly sourceBuiltin?: string;
	readonly id: string;
	readonly role: ModuleRole;
	readonly imports: ReadonlyArray<ImportRecord>;
	readonly exports: ReadonlyArray<{
		readonly name: string;
		readonly interface: ExportInterface;
	}>;
	readonly constants: ReadonlyArray<ModuleConstant>;
	readonly objects?: ReadonlyArray<ConstantObject>;
	readonly moduleCells?: number;
	readonly importMetaSpecifiers?: ReadonlyArray<string>;
	readonly workerRequests?: ReadonlyArray<WorkerRequest>;
	/** Of the project's own modules. A package often only tries what the runtime allows. */
	readonly lockedWrites?: ReadonlyArray<LockedWrite>;
	readonly nodeWorkers?: true;
	readonly commonJS?: true;
	readonly commonJSGuard?: number;
	readonly commonJSEnums?: ReadonlyArray<
		readonly [string, CommonJSExportPrediction & { readonly kind: "object" }]
	>;
	/** The body awaits outside any function, so evaluating it returns a promise. */
	readonly topLevelAwait?: true;
	readonly computedImports?: true;
	readonly computedDefer?: true;
	readonly reach?: ModuleReach;
	/** Which units of `reach` were left out when placing the module. */
	readonly unreached?: ModuleGraphFacts["unreached"];
	readonly families: ReadonlyArray<FamilySummary>;
}

/** What a module offers and needs, known before its declarations are lowered. */
export type ModuleShape = Omit<ModuleOutline, "families">;

export interface AnalyzedModule {
	readonly outline: ModuleOutline;
	/** Of a module read at run time: the body's cell for the namespace of each request. */
	readonly requestCells?: ReadonlyMap<string, number>;
	readonly text: string;
	/** What its `LimitsProfile` lets a copy take. */
	readonly largestCopy: CopySizes;
	/** What the versions of loops may add to a family. */
	readonly versionGrowth: Share;
	/**
	 * The optimized SSA of a family, before facts specialize it. A declaration whose
	 * summaries were reused opens the requested body on demand and checks its summary. A private
	 * entry has the SSA of the function it belongs to, until `planFamily`.
	 */
	family(name: string): FamilyIr;
	/** The position table of a family, which its code reports source positions from. */
	positions(name: string): PositionTable;
	/** The operations of `family(name)` that make each call its summary describes. */
	callSites(name: string): CallSites;
	/** How many `OptionalRevisits` of a family are left for its plan. */
	revisits(name: string): number;
	/** What the plan of a family and its machine code may add to it. */
	growth(name: string): Growth;
	/** The same for a family without a loop that a copied body gives one. */
	growthWithLoop(name: string): Growth;
	/** What a family returns when it is the private entry of another one. */
	entry(name: string): PrivateEntry | undefined;
	/** The source origin of a family in this revision. */
	origin(name: string): SourceOrigin;
	/** Declarations visited for SSA and the families lowered so far. */
	readonly work: { readonly declarations: number; readonly families: number };
}

export interface LoweredModule {
	/** Returns the same module answer for a spelling after local and enclosing scopes miss. */
	readonly moduleTarget: (name: string) => ModuleTarget;
	/** Known bases keyed by the call's absolute UTF-16 emission position. */
	readonly createdRequireSites: ReadonlyMap<number, string>;
	readonly declarations: ReadonlyArray<LoweredDeclaration>;
	readonly inputs: OptimizeDeclarationInputs;
	readonly describesCalls: boolean;
	readonly reuseOptimized?: (
		declaration: LoweredDeclaration,
	) => OptimizedDeclaration | undefined;
	readonly lap: ((stage: string) => void) | undefined;
	/** Consumes results in declaration order, filling in reused summaries and private entries. */
	readonly outline: (optimized: ReadonlyArray<OptimizedDeclaration>) => AnalyzedModule;
}

type AnalyzeContext = Omit<LowerModuleOptions, "frontend"> & {
	readonly commonJSGoal?: boolean;
};

/**
 * A module that is parsed and bound, and waits for what the graph says of it. `place` goes
 * on once, with that; without it the module assumes what any graph could make of it.
 */
export interface OpenedModule {
	readonly links: ModuleLinks;
	place(facts?: ModuleGraphFacts): AnalyzedModule;
	/** Shares its families through `batches`, which belong to the job that places it. */
	place(
		facts: ModuleGraphFacts | undefined,
		batches: FamilyBatches,
	): Promise<AnalyzedModule>;
	place(
		facts?: ModuleGraphFacts,
		batches?: FamilyBatches,
	): AnalyzedModule | Promise<AnalyzedModule>;
}

/**
 * Parses and binds a module up to its placement. A host that builds a graph reads the links
 * of every module first, and places each one with what the whole graph says of it.
 */
export function openModule(
	id: string,
	role: ModuleRole,
	text: string,
	options: AnalyzeOptions,
	frontend?: FrontendProfile,
	context?: AnalyzeContext,
): OpenedModule {
	function failed(error: unknown): never {
		if (error instanceof Rejection)
			throw rejectionError(error, {
				file: id,
				text,
				commonJS: context?.commonJSGoal ?? options.commonJS !== undefined,
			});
		throw error;
	}
	try {
		const steps = lowerModuleSteps(id, role, text, options, { ...context, frontend });
		const opened = steps.next();
		if (opened.done) throw new Error(`${id} was lowered before it was placed`);
		function place(facts?: ModuleGraphFacts): AnalyzedModule;
		function place(
			facts: ModuleGraphFacts | undefined,
			batches: FamilyBatches,
		): Promise<AnalyzedModule>;
		function place(
			facts?: ModuleGraphFacts,
			batches?: FamilyBatches,
		): AnalyzedModule | Promise<AnalyzedModule>;
		function place(
			facts?: ModuleGraphFacts,
			batches?: FamilyBatches,
		): AnalyzedModule | Promise<AnalyzedModule> {
			try {
				const placed = steps.next({ facts, batches });
				if (!placed.done) throw new Error(`${id} waits for a second placement`);
				const lowered = placed.value;
				return lowered instanceof Promise
					? lowered.then((module) => analyzeInSlices(module, batches!)).catch(failed)
					: analyzeLoweredModule(lowered);
			} catch (error) {
				return failed(error);
			}
		}
		return { links: opened.value, place };
	} catch (error) {
		return failed(error);
	}
}

/** Analyzes a module, reusing summaries of unchanged declarations when supplied. */
export function analyzeModule(
	id: string,
	role: ModuleRole,
	text: string,
	options: AnalyzeOptions,
	frontend?: FrontendProfile,
	context?: AnalyzeContext,
): AnalyzedModule;
export function analyzeModule(
	id: string,
	role: ModuleRole,
	text: string,
	options: AnalyzeOptions,
	frontend: FrontendProfile | undefined,
	context: AnalyzeContext,
	batches: FamilyBatches,
): Promise<AnalyzedModule>;
export function analyzeModule(
	id: string,
	role: ModuleRole,
	text: string,
	options: AnalyzeOptions,
	frontend?: FrontendProfile,
	context?: AnalyzeContext,
	batches?: FamilyBatches,
): AnalyzedModule | Promise<AnalyzedModule> {
	return openModule(id, role, text, options, frontend, context).place(undefined, batches);
}

/** The module outline expects one record per pending lowering unit, in lowering order. */
export function analyzeLoweredModule(module: LoweredModule): AnalyzedModule {
	return module.outline(
		module.declarations.map((declaration) => optimizeUnit(module, declaration)),
	);
}

function optimizeUnit(
	{ inputs, describesCalls, reuseOptimized, lap }: LoweredModule,
	declaration: LoweredDeclaration,
): OptimizedDeclaration {
	const result =
		reuseOptimized?.(declaration) ??
		optimizeDeclaration(declaration, inputs, describesCalls, lap);
	lap?.("summarize");
	return result;
}

async function analyzeInSlices(
	module: LoweredModule,
	batches: FamilyBatches,
): Promise<AnalyzedModule> {
	const optimized: Array<OptimizedDeclaration> = [];
	for (const declaration of module.declarations) {
		optimized.push(optimizeUnit(module, declaration));
		await batches.pause();
	}
	batches.check();
	return module.outline(optimized);
}
