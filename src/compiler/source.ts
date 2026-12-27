import { isParseError, parseModule, parseScript } from "meriyah";
import type { ESTree, ParseError } from "meriyah";
import type { EvalPolicy } from "../build-config-values.ts";
import { ffiExportSymbol, ffiModuleName } from "../ffi/module-contract.ts";
import { publicPlatformModuleIds } from "../platform/catalog.ts";
import {
	POSITION_LIMIT,
	PositionInitializer,
	PositionName,
	PrivateRefusal,
	ScriptDeclaration,
} from "./abi.ts";
import type { SourceOrigin } from "./abi.ts";
import { OptionalRevisits } from "./analysis.ts";
import { GLOBAL_FUNCTIONS, builtinOf } from "./builtins.ts";
import { inlineCallbacks } from "./callback-loops.ts";
import type { CallbackPositions } from "./callback-loops.ts";
import { describeCalls } from "./calls.ts";
import type { CallSites, DeclaredFamily, FamilyCalls } from "./calls.ts";
import { layOutVectors, shareVectors } from "./capture-vectors.ts";
import type { CellNames, LateFunctions } from "./captured-bindings.ts";
import {
	declaredFunction,
	findCells,
	hasBindingInitializer,
	isFunctionValue,
	lexicalNames,
} from "./captured-bindings.ts";
import { growthLimit } from "./code-size.ts";
import type { Growth } from "./code-size.ts";
import { stripCompactTypes, TypeScriptStripError } from "./compact-type-strip.ts";
import { CALLED_WITH_OBJECT } from "./constant-objects.ts";
import type { ConstantObject, MemberReads } from "./constant-objects.ts";
import { copyableBody } from "./copies.ts";
import { CompileError, NO_SOURCE_OBJECT } from "./diagnostics.ts";
import type { Diagnostic, EarlyError } from "./diagnostics.ts";
import {
	EMBED_MODULE_PREFIX,
	EMBED_REQUEST_PREFIX,
	transformEmbedDeclarations,
} from "./embed-declarations.ts";
import { privateEntries, requestsWithin } from "./entries.ts";
import type { PrivateEntry } from "./entries.ts";
import { writeEnums } from "./enums.ts";
import { traverseEstree } from "./estree-traversal.ts";
import type {
	EvalScopeBinding,
	EvalScopeEnvironment,
	EvalScopeLayout,
} from "./eval-scope.ts";
import { addEntry, calleesWithin, encodeConstant } from "./facts.ts";
import type { ConstantExpression } from "./facts.ts";
import { kindsGiven, namesReadLater } from "./first-reads.ts";
import { runGrammar } from "./frontend-grammar.ts";
import type { FrontendProfile } from "./frontend-profile.ts";
import {
	CommonJSParameter,
	COMMONJS_WRAPPER,
	DATA_TYPES,
	ENTRY_LAUNCHER,
	isEntryRole,
	isProjectModule,
	familySymbol,
	loadedFile,
	MODULE_BODY,
	MODULE_INSTANTIATE,
	importsSource,
	isTypeScript,
	scriptFile,
} from "./graph.ts";
import type { DataType, ExportInterface, ModuleRole } from "./graph.ts";
import {
	BINARY_OPERATORS,
	canonicalBytes,
	GlobalRead,
	GlobalWrite,
	isDeclaredCell,
	mayThrow,
	moduleCell,
	namedKind,
	NO_SOURCE,
	Op,
	positionRow,
	ResumeMode,
	sourceOffsetOf,
	Suspension,
} from "./ir.ts";
import type {
	FamilyHeader,
	FamilyIr,
	FamilyKind,
	LiteralProperty,
	OpCode,
	PositionTable,
} from "./ir.ts";
import { languageMembers } from "./language-members.ts";
import { bindingAt, boundNames, isReference, variableAt } from "./lexical-binding.ts";
import { LIMITS } from "./limits.ts";
import type { LimitsName } from "./limits.ts";
import { lockedWrites } from "./locked-writes.ts";
import type { LockedWrite } from "./locked-writes.ts";
import { GLOBAL_OBJECT } from "./member-installers.ts";
import type { LanguageMember } from "./member-installers.ts";
import { replaceModuleRequire } from "./module-require.ts";
import {
	canonicalHostSpecifier,
	HOST_IMPORTS,
	hostImportKey,
	hostImportSlot,
	hostImportForPlatform,
	NODE_HOST_MODULES,
	INTERNAL_WORKERS_MODULE,
	isPlatformSourceModule,
	NODE_HOST_NAMESPACE,
	PLATFORM_FILE_PREFIX,
	platformExportRequest,
	sourceNodeModule,
	sourceNodeModuleIds,
} from "./node-host.ts";
import type { NodeSurfacePlatform } from "./node-host.ts";
import { optimize } from "./optimize.ts";
import type { ConstantValue } from "./optimize.ts";
import { joinPath } from "./posix-path.ts";
import { stageTimer } from "./profile.ts";
import type { StageProfile } from "./profile.ts";
import {
	ALIAS_REQUEST_PREFIX,
	aliasedRequest,
	replaceAliasedRequests,
} from "./request-aliases.ts";
import type { RequestAliases } from "./request-aliases.ts";
import { MAX_STRING_CONCAT_INPUTS, RUNTIME, runtime } from "./runtime-operations.ts";
import type { RuntimeName } from "./runtime-operations.ts";
import { SsaBuilder } from "./ssa.ts";
import { childFields } from "./syntax-children.ts";
import { observeSyntax, syntaxProfile } from "./syntax-observation.ts";
import { describeFlow, positionOf } from "./value-flow.ts";
import type { DescribedFlow, NamedUse, ValueFlow } from "./value-flow.ts";
import { ANY, Type } from "./value-types.ts";
import { verifySsa } from "./verify-ssa.ts";

/**
 * Parses one module and lowers its top-level declarations to SSA, optimizes each
 * family on its own and summarizes it. A declaration whose summaries an earlier
 * revision supplies is lowered only once one of its families is emitted; parsing
 * always covers the whole module, so every early error is still reported.
 *
 * The accepted subset: relative imports of functions and constants, function
 * declarations, module constants with constant initializers, `const`/`let` locals
 * with assignment and update, `if`, `?:`, `&&`, `||`, `while`, `do`/`while`, `for`,
 * `break`, `continue`, `throw`, `try` with `catch`, `finally` or both, arithmetic,
 * bitwise, shift and comparison operators, `typeof`, direct calls, calls of function
 * values, arrow functions over the bindings of the function that creates them, array
 * literals, array destructuring in declarations, `Number(x)` and
 * `console.log`. Free identifiers read and assign the global object's properties.
 * Properties go through the runtime's object model: object literals with static
 * keys, getters, setters, methods and `__proto__`, `this` in their bodies, reads,
 * writes, compound assignment and updates of `o.name` and `o[key]`, and method calls
 * with their receiver. Anything else is rejected with a diagnostic naming the
 * construct, never compiled into something else.
 *
 * TypeScript types are blanked in place so stack traces use the positions in the
 * original source.
 */

export interface AnalyzeOptions {
	readonly nodeSurfacePlatform?: NodeSurfacePlatform;
	/** Erasure already performed while discovering this exact source revision. */
	readonly erasedSource?: string;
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
	/** An import cycle can call its functions before it runs, although it imports nothing. */
	readonly reachedEarly?: boolean;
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
	/**
	 * Called once the module is parsed and its imports, exports and constants are
	 * known, before any declaration is lowered, so a host can act on them while the
	 * bulk of the work runs.
	 */
	readonly onShape?: (shape: ModuleShape) => void;
}

export interface ImportRecord {
	readonly specifier: string;
	readonly line: number;
	readonly column: number;
	readonly names: ReadonlyArray<string>;
	readonly namespace?: true;
	readonly require?: string;
	/** A CommonJS filename lookup with no module evaluation edge. */
	readonly resolveOnly?: true;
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
 * origin of its declaration, and what kind of use it is unless it spells the name.
 */
export type UseAt = readonly [line: number, column: number, why?: string];

export interface FamilySummary {
	readonly name: string;
	readonly symbol: string;
	readonly kind: FamilyKind;
	/** The family that creates this closure, or null. */
	readonly owner: string | null;
	readonly exported: boolean;
	readonly params: number;
	readonly initializesImports?: boolean;
	readonly optionalInitializer?: boolean;
	readonly requires?: true;
	readonly createdRequires?: true;
	/**
	 * The digest of what the family's code is generated from: the optimized body's
	 * operations, constants and the names it refers to, and the positions it reports,
	 * counted from its declaration's origin. Positions in the file stay out, so an
	 * edit to a sibling or a declaration inserted before it leaves it unchanged.
	 */
	readonly body: string;
	/**
	 * Identity of the top-level declaration whose lowering produces this family: its
	 * source text, export and the module bindings its names resolve to. An equal
	 * identity lowers to equal summaries, so a later revision reuses them unlowered.
	 */
	readonly declaration: string;
	/** Where the declaration starts in this revision of the file. */
	readonly origin: SourceOrigin;
	/** Import bindings this family calls. */
	readonly consumes: ReadonlyArray<{
		readonly specifier: string;
		readonly imported: string;
	}>;
	/** Module constants this family reads; `specifier` is null for its own module's. */
	readonly reads: ReadonlyArray<{
		readonly specifier: string | null;
		readonly name: string;
		readonly namespace?: true;
		/** With `namespace`: the deferred namespace an `import defer` binds. */
		readonly deferred?: true;
		readonly dynamic?: true;
	}>;
	/** The properties it reads by name of what an import or a cell of its module holds. */
	readonly members?: ReadonlyArray<MemberReads>;
	/** Closure families this family creates. */
	readonly closures: ReadonlyArray<string>;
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
	/** The body awaits outside any function, so evaluating it returns a promise. */
	readonly topLevelAwait?: true;
	readonly computedImports?: true;
	readonly computedDefer?: true;
	readonly families: ReadonlyArray<FamilySummary>;
}

/** What a module offers and needs, known before its declarations are lowered. */
export type ModuleShape = Omit<ModuleOutline, "families">;

export interface AnalyzedModule {
	readonly outline: ModuleOutline;
	/** Of a module read at run time: the body's cell for the namespace of each request. */
	readonly requestCells?: ReadonlyMap<string, number>;
	readonly text: string;
	/** The `copy` of its `LimitsProfile`. */
	readonly largestCopy: number;
	/**
	 * The optimized SSA of a family, before facts specialize it. A declaration whose
	 * summaries were reused is lowered on first use and must reproduce them. A private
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
	/** What a family returns when it is the private entry of another one. */
	entry(name: string): PrivateEntry | undefined;
	/** Where the declaration that lowers a family starts in this revision. */
	origin(name: string): SourceOrigin;
	/** Declarations lowered so far, and the families their lowering produced. */
	readonly work: { readonly declarations: number; readonly families: number };
}

type ModuleBinding =
	| { readonly kind: "host"; readonly slot: number }
	| { readonly kind: "import"; readonly specifier: string; readonly imported: string }
	| { readonly kind: "namespace"; readonly specifier: string; readonly deferred?: true }
	/**
	 * A function declaration, or a module `const` initialized with a function or
	 * arrow expression. `early` is false for such a `const` that the entry body may
	 * call a function before initializing.
	 */
	| {
			readonly kind: "function";
			readonly family: string;
			readonly early: boolean;
			readonly immutable: boolean;
	  }
	| { readonly kind: "constant"; readonly early: boolean }
	| { readonly kind: "module-lexical" }
	/** A binding that can be observed through more than one module or family. */
	| {
			readonly kind: "state";
			/** What its declaration calls it, for a binding with a second name. */
			readonly name?: string;
			readonly slot: number;
			readonly hoisted: boolean;
			readonly mutable: boolean;
			/** What is known of its value; see `CellFacts`. */
			readonly settled?: boolean;
			readonly filled?: boolean;
			readonly kinds?: number;
			readonly family?: string;
	  };

type ModuleCell = Extract<ModuleBinding, { kind: "state" }>;

/** How the loader of a module read at run time links it; see `AnalyzeOptions.loaded`. */
interface LoadedLinks {
	/** The body's cell with the namespace of each requested module, by `requestKey`. */
	readonly namespaces: Map<string, number>;
	readonly instantiates: () => boolean;
	/** What holds each export the module defines itself, in the order of its outline. */
	readonly exports: Array<{ readonly family: string; readonly slot?: number }>;
}

/** Names a request apart from an `import defer` of the same module. */
export function requestKey(specifier: string, deferred: boolean): string {
	return deferred ? `\0defer:${specifier}` : specifier;
}

interface ModuleContext {
	readonly id: string;
	readonly ffiLibrary: string | undefined;
	readonly assetModule: boolean;
	readonly dataModule: boolean;
	readonly mutablePrimordials: boolean;
	readonly script: boolean;
	readonly evalCode: boolean;
	readonly runtimeScript: boolean;
	readonly loaded: LoadedLinks | undefined;
	readonly dynamicFunction: ESTree.FunctionExpression | undefined;
	readonly evalSites: WeakSet<ESTree.CallExpression> | undefined;
	readonly containsEval: WeakSet<ESTree.Node> | undefined;
	readonly evalOwners: WeakSet<ESTree.Node> | undefined;
	readonly evalBindings: ReadonlyMap<string, EvalScopeBinding> | undefined;
	readonly evalLayout: EvalScopeLayout | undefined;
	readonly strict: boolean;
	readonly text: string;
	readonly json: boolean;
	readonly entry: boolean;
	/** By the offset of the template literal: chained tags start at the same offset. */
	readonly templates: ReadonlyMap<number, ModuleCell>;
	readonly meta: ModuleCell | undefined;
	readonly closureFree: WeakSet<ESTree.Node>;
	readonly cells: CellNames;
	readonly late: LateFunctions;
	readonly createdRequireSites: ReadonlyMap<ESTree.CallExpression, string>;
	readonly scope: ReadonlyMap<string, ModuleBinding>;
	readonly reject: (node: ESTree._Node, message: string, earlyError?: EarlyError) => void;
	/**
	 * How V8 names what an operation uses, by `PositionName` and the operation's position,
	 * or undefined for a position with two such operations.
	 */
	readonly names: ReadonlyArray<Map<number, string | undefined>>;
	readonly lowered: Map<
		string,
		{ ir: FamilyIr; lowering: FamilyLowering; exported: boolean }
	>;
}

/**
 * What GlobalDeclarationInstantiation declares for a script, each list in the order
 * the specification creates its bindings. Lexical bindings and the Annex B flags of
 * block functions live in cells of the body; the rest are global object properties.
 */
interface ScriptDeclarations {
	readonly lexical: ReadonlyArray<{
		readonly name: string;
		readonly slot: number;
		readonly constant: boolean;
	}>;
	readonly functions: ReadonlyArray<string>;
	readonly vars: ReadonlyArray<string>;
	/**
	 * The names of block functions Annex B may also bind as global vars, where the
	 * script declares no var or function of that name, with the cell that tells
	 * whether instantiation bound it.
	 */
	readonly blockVars: ReadonlyArray<{ readonly name: string; readonly slot: number }>;
	/**
	 * The block functions whose evaluation assigns the global var, with the cell of
	 * their name in `blockVars`, or undefined where a var or function declaration
	 * guarantees the binding.
	 */
	readonly blockFunctions: ReadonlyMap<ESTree.FunctionDeclaration, number | undefined>;
}

/** A family summary as lowering produces it, before the outline places it in the file. */
type LoweredSummary = Omit<FamilySummary, "origin">;

const NO_CALLS: ReturnType<typeof describeCalls> = new Map();
const NO_FLOW: DescribedFlow = { flow: undefined, global: [], intl: [], methods: [] };

/** A top-level declaration and everything its lowering produces. */
interface LoweringUnit {
	readonly name: string;
	readonly identity: string;
	/** Where the declaration starts, which its families' positions count from. */
	readonly origin: SourceOrigin;
	/** The source offsets its statements span. */
	readonly start: number;
	readonly end: number;
	readonly run: (context: ModuleContext) => void;
	summaries: ReadonlyArray<LoweredSummary> | undefined;
	lowered: ReadonlyMap<string, FamilyIr> | undefined;
	positions: ReadonlyMap<string, PositionTable> | undefined;
	callSites: ReadonlyMap<string, CallSites> | undefined;
	revisits: ReadonlyMap<string, number> | undefined;
	growth: ReadonlyMap<string, Growth> | undefined;
}

/** A property reference whose object, and computed key, are already evaluated. */
type Member =
	| { readonly kind: "named"; readonly object: number; readonly name: number }
	| { readonly kind: "element"; readonly object: number; readonly key: number }
	| {
			readonly kind: "private";
			readonly name: string;
			readonly object: number;
			/** The name of a field, or the brand of an object that has the methods. */
			readonly key: number;
			readonly methods?: PrivateReads;
			/** Whether nothing but an object with the brand can be here. */
			readonly branded?: boolean;
	  }
	| {
			readonly kind: "super";
			readonly object: number;
			readonly receiver: number;
			readonly key: number;
	  };

/** The functions that a private method or accessor stands for. */
type PrivateFunctions<Value> = Partial<Record<"method" | "get" | "set", Value>>;

/** What reads each of those functions. */
type PrivateReads = PrivateFunctions<() => number>;

/**
 * A private method or accessor. Its functions are the same for every object that one
 * evaluation of the class made, so they stay with the class. An object only gets the brand,
 * a private name that stands for all methods of the class.
 */
interface PrivateMethod {
	readonly brand: Binding;
	readonly functions: PrivateFunctions<Binding>;
}

/** The `this` of a call through the member. */
function receiverOf(member: Member): number {
	return member.kind === "super" ? member.receiver : member.object;
}

type ClassKey =
	| { readonly type: "name"; readonly value: string }
	| { readonly type: "binding" | "private"; readonly value: string };

interface ClassField {
	readonly node: ESTree.PropertyDefinition;
	readonly key: ClassKey;
}

interface ClassFunction {
	readonly name?: string;
	readonly home?: string;
	readonly constructorKind?: "base" | "derived";
	readonly fields?: ReadonlyArray<ClassField>;
	/** In a constructor: the brand that its instances get before their fields. */
	readonly brand?: { readonly binding: Binding; readonly position: number } | undefined;
	/** The brand of every `this` it runs with, as only a call through a checked object gets at it. */
	readonly receiver?: Binding | undefined;
	readonly defaultDerived?: boolean;
}

/** What a destructuring pattern binds from. */
interface PatternSource {
	readonly assignment?: true;
	/**
	 * How V8 names the value in its TypeError for destructuring null or undefined:
	 * the source text of a declaration's initializer, or undefined for none.
	 */
	readonly text: string | undefined;
	/** A pattern inside another reads its value's properties without that check. */
	readonly nested: boolean;
	/** Where an array pattern gets its iterator. */
	readonly at: number;
	/** The expression that just made the value, which nothing but the pattern can reach yet. */
	readonly literal?: ESTree.Expression | undefined;
}

/**
 * The source of a pattern within another. It shares how that one binds names, and nothing that
 * is known about the value, since it binds from another one.
 */
function nestedSource({ assignment }: PatternSource, at: number): PatternSource {
	return { text: undefined, nested: true, at, ...(assignment ? { assignment } : {}) };
}

/** An element of an array literal: its value, and the expression that made it. */
interface LiteralElement {
	readonly value: number;
	readonly literal: ESTree.Expression;
}

/** The longest array literal whose elements a method call on it reads one by one. */
const READ_ELEMENTS = 8;

/** Whether the kind of an expression says already that it gives neither null nor undefined. */
function isNeverNullish(node: ESTree.Expression): boolean {
	return (
		(node.type === "Literal" && node.value !== null) ||
		node.type === "TemplateLiteral" ||
		node.type === "BinaryExpression"
	);
}

/** Meriyah's internal phase bits avoid enabling unrelated syntax via `next`. */
const IMPORT_PHASE_FEATURES = 2 | 4;

/**
 * How control reaches a `finally` block, which it resumes once the block completes
 * normally: a break or continue target `k` has code `jump + k`.
 */
const Completion = { normal: 0, return: 1, throw: 2, jump: 3 } as const;

interface JumpScope {
	readonly break: JumpTarget;
	readonly continue: JumpTarget | undefined;
}

/** A break or continue target, and the protections in force where its loop starts. */
interface JumpTarget {
	readonly block: number;
	readonly depth: number;
}

/**
 * A handler of the code a `try` statement protects. Operations that may throw
 * there enter `landing` through exceptional edges, and it takes the pending
 * exception; a `throw` statement jumps to `entry` with its value directly.
 */
type Protection = CatchProtection | FinallyProtection;

interface CatchProtection {
	readonly kind: "catch";
	/** Whether a `try` statement wrote it, so the function goes on with its locals. */
	readonly written?: true;
	readonly landing: number;
	/** The catch clause, entered with the thrown value in variable `thrown`. */
	readonly entry: number;
	readonly thrown: number;
}

interface FinallyProtection {
	readonly kind: "finally";
	/** Whether a `try` statement wrote it, so the function goes on with its locals. */
	readonly written?: true;
	readonly landing: number;
	/** The finally block, entered with a `Completion` code and, for a return or throw, its value. */
	readonly entry: number;
	readonly completion: number;
	readonly value: number;
	/** The codes that enter it. */
	readonly codes: Set<number>;
	readonly targets: Array<JumpTarget>;
}

interface EnvironmentReference {
	readonly base: number;
	readonly name: number;
	readonly receiver: number | undefined;
}

/** A strict function that repeats itself for its own tail calls. */
interface TailLoop {
	readonly header: number;
	/** Per parameter, the variable that holds its argument for the next round. */
	readonly args: ReadonlyArray<number>;
	/** Returned expressions that are, or may end in, a call by the function's own name. */
	readonly tails: ReadonlySet<ESTree.Node>;
	/** The enclosing function's `const` that holds this function, if any. */
	readonly constant: Binding | undefined;
}

/** What a plain assignment resolves before it evaluates its value. */
interface TargetReference {
	readonly environment: EnvironmentReference | undefined;
	/** Whether the global environment has the binding, where strict code must ask. */
	readonly exists: number | undefined;
}

const WITH_OBJECT = "<with object>";
const EVAL_VARIABLES = "<eval variables>";

interface BindingContext {
	readonly binding: Binding;
	readonly count: number;
	slots: number;
}

interface Binding {
	functionName?: boolean;
	readonly name: string;
	readonly variable: number;
	/** Unique within the declaring family; names its capture slot. */
	readonly key: string;
	readonly owner: string;
	readonly kind: "const" | "let" | "param";
	storage: { readonly context: BindingContext; readonly slot: number } | undefined;
	/** The position from which a closure can hold its cell. */
	readonly captured?: number | undefined;
	initialized: boolean;
	/**
	 * While it waits for a function that uses it: the capture vectors to fill once it has
	 * its value. None of those closures can run before.
	 */
	awaited?: Array<{ readonly key: string; readonly vector: number }> | undefined;
	/** Whether a closure took its value, so that a later one would escape that closure. */
	taken?: boolean;
	/** Of the name of a private method, which has no value itself. */
	privateMethod?: PrivateMethod;
}

/**
 * Global value properties that are neither writable nor configurable, so reading
 * one always yields its initial value.
 */
const IMMUTABLE_GLOBALS: Readonly<Record<string, number | undefined>> = {
	undefined: undefined,
	NaN: Number.NaN,
	Infinity: Number.POSITIVE_INFINITY,
};

const UNARY: Readonly<Record<string, OpCode>> = {
	"-": Op.Neg,
	"+": Op.ToNumber,
	"!": Op.Not,
	"~": Op.BitNot,
	typeof: Op.TypeOf,
};

const COMPOUND: Readonly<Record<string, OpCode>> = Object.fromEntries(
	Object.entries(BINARY_OPERATORS)
		.filter(([, op]) => op <= Op.ShiftRightUnsigned)
		.map(([operator, op]) => [`${operator}=`, op]),
);

type LogicalOperator = ESTree.LogicalExpression["operator"];

function logicalAssignmentOperator(
	operator: ESTree.AssignmentOperator,
): LogicalOperator | undefined {
	switch (operator) {
		case "&&=":
			return "&&";
		case "||=":
			return "||";
		case "??=":
			return "??";
	}
	return undefined;
}

type ConstantDeclarator = ESTree.VariableDeclarator & {
	readonly id: ESTree.Identifier;
	readonly init: ESTree.Expression;
};

const DEFAULT_LOCAL = "<default>";

function mapFunctions<From, To>(
	{ method, get, set }: PrivateFunctions<From>,
	to: (value: From) => To,
): PrivateFunctions<To> {
	return {
		...(method === undefined ? {} : { method: to(method) }),
		...(get === undefined ? {} : { get: to(get) }),
		...(set === undefined ? {} : { set: to(set) }),
	};
}

/** The `name` of a function that a class has under a private name. */
function privateFunctionName({ key, kind }: ESTree.MethodDefinition): string {
	const name = `#${(key as ESTree.PrivateIdentifier).name}`;
	return kind === "get" || kind === "set" ? `${kind} ${name}` : name;
}

function namesPrivate(node: unknown): boolean {
	let found = false;
	walkSyntax(node, ({ type }) => {
		found ||= type === "PrivateIdentifier";
	});
	return found;
}

/**
 * The private names in a class that something reads without calling what it gets. The
 * function of any other method never leaves the class, so it only runs with an object that
 * the call checked.
 */
function escapingMethods(node: ESTree.Node): ReadonlySet<string> {
	const names = new Set<string>();
	const called = new Set<ESTree.Node>();
	walkSyntax(node, (each) => {
		if (each.type === "CallExpression") called.add(each.callee);
		else if (
			each.type === "MemberExpression" &&
			each.property.type === "PrivateIdentifier" &&
			!called.has(each)
		)
			names.add(each.property.name);
	});
	return names;
}

function evalImportReader(name: string): string {
	return `<eval import ${name}>`;
}

type FunctionDeclarator = ESTree.VariableDeclarator & {
	readonly id: ESTree.Identifier;
	readonly init: ESTree.ArrowFunctionExpression | ESTree.FunctionExpression;
};

/** A module `const` whose initializer is a function or arrow expression. */
function isFunctionDeclarator(
	declaration: ESTree.VariableDeclaration,
	declarator: ESTree.VariableDeclarator,
): declarator is FunctionDeclarator {
	const { id, init } = declarator;
	return (
		declaration.kind === "const" &&
		id.type === "Identifier" &&
		(init?.type === "ArrowFunctionExpression" || init?.type === "FunctionExpression")
	);
}

export function analyzeModule(
	id: string,
	role: ModuleRole,
	input: string,
	options: AnalyzeOptions,
	frontend?: FrontendProfile,
): AnalyzedModule {
	return frontend === syntaxProfile
		? analyze(id, role, input, options, frontend)
		: observeSyntax(frontend, analyze, id, role, input, options, frontend);
}

function analyze(
	id: string,
	role: ModuleRole,
	input: string,
	options: AnalyzeOptions,
	frontend: FrontendProfile | undefined,
): AnalyzedModule {
	const limits = LIMITS[options.limits ?? "standard"];
	const evalCode = options.evalCode !== undefined;
	const runtimeScript = options.runtimeScript === true;
	// Its text is all it brings: imports and built-in modules are found when it runs.
	const loaded: LoadedLinks | undefined = options.loaded && {
		namespaces: new Map(),
		instantiates: () => hoistedFunctions.length > 0,
		exports: [],
	};
	const runtimeSource = runtimeScript || evalCode || loaded !== undefined;
	const evalLayout = options.evalCode === true ? undefined : options.evalCode;
	if (evalCode && !options.script) throw new Error(`${id}: eval code is a Script`);
	const evalBindings = evalLayout && new Map<string, EvalScopeBinding>();
	if (evalLayout)
		for (const environment of evalLayout.environments)
			for (const binding of environment.bindings)
				if (!evalBindings!.has(binding.name)) evalBindings!.set(binding.name, binding);
	const { aliases } = options;
	let text =
		options.erasedSource ??
		(!runtimeScript && !evalCode && isTypeScript(id)
			? stripTypes(id, input, frontend)
			: input);
	const json = options.commonJS !== undefined && id.endsWith(".json");
	const diagnostics: Array<Diagnostic> = [];
	const reject = (node: ESTree._Node, message: string, earlyError?: EarlyError): void => {
		diagnostics.push({
			file: id,
			line: node.loc?.start.line ?? 0,
			column: (node.loc?.start.column ?? 0) + 1,
			message,
			...(earlyError ? { earlyError } : {}),
		});
	};

	const stageProfile = options.profile ?? frontend;
	const lap = stageProfile && stageTimer(stageProfile);
	let program: ESTree.Program;
	try {
		// `lexical` reports the redeclaration early errors, which Node raises as well.
		const parseOptions = {
			loc: true,
			ranges: true,
			lexical: true,
			features: IMPORT_PHASE_FEATURES,
		};
		if (json)
			program = {
				type: "Program",
				sourceType: "script",
				body: [],
				start: 0,
				end: text.length,
			};
		else if (options.commonJS) {
			program = runGrammar(frontend, "parse", "commonjs", text, parseScript, {
				...parseOptions,
				globalReturn: true,
				webcompat: true,
			});
			// A module that a program loads at run time has Node's `Module.prototype.require`.
			if (!options.loaded) replaceModuleRequire(program, text, frontend);
			if (aliases) replaceAliasedRequests(program, aliases, true);
		} else if (options.script) {
			const scriptOptions = {
				...parseOptions,
				webcompat: true,
				impliedStrict: options.script === "strict",
			};
			program = runGrammar(frontend, "parse", "script", text, parseScript, {
				...scriptOptions,
				...(evalLayout
					? {
							evalContext: {
								newTarget: evalLayout.newTarget !== undefined,
								superProperty: evalLayout.superHome !== undefined,
								superCall: evalLayout.superCall !== undefined,
								privateNames: evalLayout.privateNames?.map(({ name }) => name) ?? [],
							},
						}
					: {}),
			});
		} else {
			const parse = (cause: string) => {
				const parsed = runGrammar(
					frontend,
					cause,
					"module",
					text,
					parseModule,
					parseOptions,
				);
				if (aliases) replaceAliasedRequests(parsed, aliases, false);
				return parsed;
			};
			program = parse("parse");
			const transformed = transformEmbedDeclarations(text, id, program, frontend);
			if (transformed !== text) {
				text = transformed;
				program = parse("embed-reparse");
			}
		}
	} catch (error) {
		if (isParseError(error)) {
			throw new CompileError([
				{
					file: id,
					line: error.loc.start.line,
					column: error.loc.start.column + 1,
					earlyError: { phase: "parse", name: "SyntaxError" },
					message: `${options.commonJS ? "unsupported CommonJS module syntax" : "syntax error"}: ${nodeSyntaxMessage(error, text)}`,
				},
			]);
		}
		throw error;
	}

	lap?.("parse");
	let dynamicFunction: ESTree.FunctionExpression | undefined;
	if (options.dynamicFunction) {
		const [statement] = program.body;
		if (
			program.body.length !== 1 ||
			statement?.type !== "ExpressionStatement" ||
			statement.expression.type !== "FunctionExpression"
		)
			throw new Error("expected a single dynamic function expression");
		dynamicFunction = statement.expression;
	}
	const refusedWrites =
		runtimeSource ||
		options.script !== undefined ||
		options.mutablePrimordials ||
		!isProjectModule(id)
			? []
			: lockedWrites(program, text, frontend);
	const commonJS = options.commonJS
		? commonJSDeclarations(program, options.commonJS)
		: undefined;
	const script = options.script !== undefined;
	const strict = options.script !== "sloppy" || hasStrictDirective(program.body);
	const strictEval = evalCode && strict;
	const programBody = script ? effectiveScriptBody(program.body) : program.body;
	let statements = (commonJS?.statements ?? programBody).map((statement) =>
		statement.type === "ExportDefaultDeclaration"
			? defaultDeclaration(statement)
			: statement,
	);
	frontend?.screen("line-starts", text);
	const lines = lineStarts(text);
	const scope = new Map<string, ModuleBinding>();
	const imports: Array<ImportRecord> = [];
	const hostInitializers = new Set<string>();
	for (const { source, guessed } of loaded ? [] : (commonJS?.requires ?? [])) {
		const request = String(source.value);
		if (canonicalHostSpecifier(request) === "node:worker_threads")
			hostInitializers.add("node:worker_threads");
		imports.push({
			specifier: `\0require:${request}`,
			line: source.loc?.start.line ?? 0,
			column: (source.loc?.start.column ?? 0) + 1,
			names: [],
			require: request,
			...(guessed ? { guessed } : {}),
		});
	}
	for (const source of loaded ? [] : (commonJS?.resolves ?? [])) {
		imports.push({
			specifier: source.value,
			line: source.loc?.start.line ?? 0,
			column: (source.loc?.start.column ?? 0) + 1,
			names: [],
			resolveOnly: true,
		});
	}
	const functions: Array<{ node: ESTree.FunctionDeclaration; exported: boolean }> = [];
	const hoistedFunctions: Array<ESTree.FunctionDeclaration> = [];
	const functionDeclarators: Array<{ node: FunctionDeclarator; exported: boolean }> = [];
	const constantDeclarators: Array<{ node: ConstantDeclarator; exported: boolean }> = [];
	const body: Array<ESTree.Statement> = [];
	const exportedLocals = new Map<string, string>();
	const exports: Array<ModuleOutline["exports"][number]> = [];
	let moduleCells = 0;
	for (const name of loaded ? [] : (commonJS?.exports ?? [])) {
		exports.push({
			name,
			interface: {
				kind: "state",
				symbol: familySymbol(id, role, MODULE_BODY),
				// The wrapper gives it a value once, at its end.
				slot: moduleCell(moduleCells++, { hoisted: false, settled: true }),
				local: name,
			},
		});
	}

	for (const statement of statements) {
		if (statement.type === "ImportDeclaration") collectImport(statement);
		else if (statement.type === "ExportNamedDeclaration" && statement.source) {
			const specifier = importSpecifier(statement);
			if (specifier === undefined) continue;
			const names = statement.specifiers.map((clause) => exportName(clause.local));
			const host = recordHostExport(statement, specifier, names);
			if (!host) recordNamedImports(statement, specifier, names);
			for (const [index, clause] of statement.specifiers.entries()) {
				const name = names[index]!;
				const slot = host ? hostImportSlot(specifier, name) : -1;
				if (host && slot < 0) continue;
				exports.push({
					name: exportName(clause.exported),
					interface: host
						? { kind: "host", slot }
						: { kind: "reexport", specifier: providerOf(specifier, name), name },
				});
			}
		} else if (statement.type === "ExportAllDeclaration") {
			const specifier = importSpecifier(statement);
			if (specifier === undefined) continue;
			const host = recordHostExport(
				statement,
				specifier,
				statement.exported ? [NODE_HOST_NAMESPACE] : [],
			);
			if (!host)
				recordImport(statement, specifier, [], statement.exported ? true : undefined);
			const slot = hostImportSlot(specifier, NODE_HOST_NAMESPACE);
			if (host && statement.exported && slot < 0) continue;
			exports.push(
				statement.exported
					? {
							name: exportName(statement.exported),
							interface: host ? { kind: "host", slot } : { kind: "namespace", specifier },
						}
					: { name: "", interface: { kind: "star", specifier } },
			);
		}
		if (statement.type === "ExportNamedDeclaration" && !statement.source) {
			for (const clause of statement.specifiers)
				exportedLocals.set(exportName(clause.exported), exportName(clause.local));
			const declaration = statement.declaration;
			if (
				statement.specifiers.length === 0 &&
				(declaration?.type === "FunctionDeclaration" ||
					declaration?.type === "ClassDeclaration") &&
				declaration.id
			)
				exportedLocals.set(declaration.id.name, declaration.id.name);
			if (
				statement.specifiers.length === 0 &&
				declaration?.type === "VariableDeclaration"
			)
				for (const declarator of declaration.declarations)
					for (const name of boundNames(declarator.id)) exportedLocals.set(name, name);
		}
		const declaration = declarationOf(statement);
		// A script's declarations bind in the global environment instead; see
		// `scriptBindings`.
		if (script) continue;
		if (declaration?.type === "FunctionDeclaration" && declaration.id) {
			scope.set(declaration.id.name, {
				kind: "function",
				family: declaration.id.name,
				early: true,
				immutable: false,
			});
		} else if (declaration?.type === "ClassDeclaration" && declaration.id) {
			scope.set(declaration.id.name, { kind: "module-lexical" });
		} else if (declaration?.type === "VariableDeclaration") {
			for (const declarator of declaration.declarations)
				for (const name of boundNames(declarator.id))
					scope.set(name, { kind: "module-lexical" });
		}
	}
	// Code compiled at run time may import any module the program holds.
	let computedImports = options.evalPolicy === true && isEntryRole(role);
	let computedDefer = false;
	let requestsNodeModule = (commonJS?.requires ?? []).some(
		({ source }) => canonicalHostSpecifier(source.value) === "node:module",
	);
	frontend?.screen("dynamic-import-screen", text);
	if (/\bimport(?:\s|\/\*[^]*?\*\/|\/\/[^\r\n\u2028\u2029]*)*[.(]/u.test(text))
		walkSyntax(statements, (node) => {
			if (node.type !== "ImportExpression" || runtimeSource) return;
			const literal =
				node.source.type === "Literal" && typeof node.source.value === "string"
					? node.source.value
					: undefined;
			const phase = node.phase === "defer" ? "defer" : undefined;
			if (
				literal === undefined ||
				node.options ||
				node.phase ||
				literal.endsWith(".json")
			)
				computedImports = true;
			if (literal === undefined) {
				computedDefer ||= phase !== undefined;
				recordSourceBuiltins(node);
				return;
			}
			const specifier = canonicalHostSpecifier(literal);
			requestsNodeModule ||= specifier === "node:module";
			if (hostImportSlot(specifier, NODE_HOST_NAMESPACE) < 0) {
				recordImport(node, specifier, [], true, true, phase);
				for (const type of dynamicDataTypes(node, literal))
					recordImport(node, `\0data:${type}:${specifier}`, [], true, true, phase);
			} else if (
				specifier === "node:worker_threads" ||
				specifier.startsWith("maligator:")
			) {
				hostInitializers.add(specifier);
			}
		});
	const workerRequests: Array<WorkerRequest> = [];
	if (
		!runtimeSource &&
		(screenIncludes(frontend, "worker-screen", text, "worker_threads") ||
			aliases !== undefined ||
			screenIncludes(frontend, "worker-screen", text, "__dirname") ||
			screenIncludes(frontend, "worker-screen", text, "__filename") ||
			(screenIncludes(frontend, "worker-screen", text, "import") &&
				screenIncludes(frontend, "worker-screen", text, "meta")))
	) {
		// The wrapper's parameters name the file, so the search starts inside it.
		const body = commonJS === undefined ? statements : program.body;
		const constantsOf = (
			statements: ReadonlyArray<ESTree.Statement | ESTree.ModuleDeclaration>,
		) => {
			const constants = new Map<string, ESTree.Expression>();
			for (const statement of statements) {
				const declaration = declarationOf(statement);
				if (declaration?.type !== "VariableDeclaration" || declaration.kind !== "const")
					continue;
				for (const { id, init } of declaration.declarations)
					if (id.type === "Identifier" && init !== null) constants.set(id.name, init);
			}
			return constants;
		};
		const initializers = constantsOf(body);
		const shadowed = new WeakMap<ESTree.Node, ReadonlySet<string>>();
		function localBindings(node: ESTree.Node): ReadonlySet<string> {
			const cached = shadowed.get(node);
			if (cached !== undefined) return cached;
			const names = new Set<string>();
			const add = (pattern: Parameters<typeof boundNames>[0]) => {
				for (const name of boundNames(pattern)) names.add(name);
			};
			const declarations = (body: ReadonlyArray<ESTree.Statement>) => {
				for (const statement of body) {
					for (const name of lexicalNames(statement)) names.add(name);
					if (statement.type === "FunctionDeclaration" && statement.id) add(statement.id);
				}
			};
			switch (node.type) {
				case "FunctionDeclaration":
				case "FunctionExpression":
				case "ArrowFunctionExpression":
					for (const parameter of node.params) add(parameter);
					if (node.type !== "ArrowFunctionExpression" && node.id) add(node.id);
					walkSyntax(
						node.body,
						(statement) => {
							if (statement.type === "VariableDeclaration" && statement.kind === "var")
								for (const { id } of statement.declarations) add(id);
						},
						true,
					);
					break;
				case "BlockStatement":
				case "StaticBlock":
					declarations(node.body);
					break;
				case "SwitchStatement":
					for (const branch of node.cases) declarations(branch.consequent);
					break;
				case "CatchClause":
					if (node.param) add(node.param);
					break;
				case "ForStatement":
				case "ForOfStatement":
				case "ForInStatement": {
					const binding = node.type === "ForStatement" ? node.init : node.left;
					if (binding?.type === "VariableDeclaration") declarations([binding]);
					break;
				}
				case "ClassDeclaration":
				case "ClassExpression":
					if (node.id) add(node.id);
					break;
			}
			shadowed.set(node, names);
			return names;
		}
		const ancestors: Array<ESTree.Node> = [];
		const unshadowed = (node: ESTree.Node | undefined): node is ESTree.Identifier =>
			node?.type === "Identifier" &&
			!ancestors.some((parent) => localBindings(parent).has(node.name));
		const reading = new Set<ESTree.Node>();
		/** Reads `node`, or the initializer of the constant it names in the scope of that constant. */
		const throughConstant = <T>(
			node: ESTree.Node | undefined,
			read: (value: ESTree.Node | undefined) => T,
		): T => {
			if (node?.type !== "Identifier") return read(node);
			const depth = ancestors.findLastIndex((parent) =>
				localBindings(parent).has(node.name),
			);
			const owner = ancestors[depth];
			const constants =
				owner === undefined
					? initializers
					: owner.type === "BlockStatement"
						? constantsOf(owner.body)
						: undefined;
			const value = constants?.get(node.name);
			// Two constants can name each other, which only fails once they are evaluated.
			if (value === undefined || reading.has(value)) return read(node);
			const inner = ancestors.splice(depth + 1);
			reading.add(value);
			try {
				return throughConstant(value, read);
			} finally {
				reading.delete(value);
				ancestors.push(...inner);
			}
		};
		const literalText = (node: ESTree.Node | undefined): string | undefined =>
			node?.type === "Literal" && typeof node.value === "string" ? node.value : undefined;
		const factory = (node: ESTree.Node): WorkerRequest["factory"] =>
			throughConstant(node, factoryOf);
		const factoryOf = (callee: ESTree.Node | undefined): WorkerRequest["factory"] => {
			const receiver = callee?.type === "MemberExpression" ? callee.object : callee;
			if (!unshadowed(receiver)) return;
			const binding = scope.get(receiver.name);
			if (callee?.type !== "MemberExpression" && binding?.kind === "import")
				return { specifier: binding.specifier, name: binding.imported };
			if (
				callee?.type === "MemberExpression" &&
				binding?.kind === "namespace" &&
				!callee.computed &&
				callee.property.type === "Identifier"
			)
				return { specifier: binding.specifier, name: callee.property.name };
		};
		const importMeta = (node: ESTree.Node | undefined): string | undefined =>
			node?.type === "MemberExpression" &&
			!node.computed &&
			node.property.type === "Identifier" &&
			node.object.type === "MetaProperty" &&
			node.object.meta.name === "import" &&
			node.object.property.name === "meta"
				? node.property.name
				: undefined;
		const calledName = (node: ESTree.Node): string | undefined => {
			// Transpilers call an import as `(0, path.join)()` to drop its receiver.
			const callee = node.type === "SequenceExpression" ? node.expressions.at(-1) : node;
			if (callee?.type === "Identifier") return callee.name;
			if (
				callee?.type === "MemberExpression" &&
				!callee.computed &&
				callee.property.type === "Identifier"
			)
				return callee.property.name;
		};
		/**
		 * The file an expression names, as a path from the module's own file: `.` is the
		 * file and `..` its directory. A function counts by its name, since a file that is
		 * registered without need only costs its size.
		 */
		const filePath = (node: ESTree.Node | undefined): string | undefined =>
			throughConstant(node, filePathOf);
		const filePathOf = (node: ESTree.Node | undefined): string | undefined => {
			switch (node?.type) {
				case "Identifier":
					if (commonJS === undefined || scope.has(node.name) || !unshadowed(node)) return;
					return node.name === "__filename"
						? "."
						: node.name === "__dirname"
							? ".."
							: undefined;
				case "MemberExpression": {
					const property = importMeta(node);
					return property === "filename" || property === "url"
						? "."
						: property === "dirname"
							? ".."
							: undefined;
				}
				case "BinaryExpression":
					return node.operator === "+" ? child(node.left, node.right) : undefined;
				case "TemplateLiteral":
					return node.expressions.length === 1 && node.quasis[0]!.value.raw === ""
						? child(node.expressions[0]!, node.quasis[1]!)
						: undefined;
				case "NewExpression":
					return calledName(node.callee) === "URL" && node.arguments.length === 1
						? filePath(node.arguments[0])
						: undefined;
				case "CallExpression":
					switch (calledName(node.callee)) {
						case "fileURLToPath":
						case "pathToFileURL":
							return filePath(node.arguments[0]);
						case "dirname": {
							const file = filePath(node.arguments[0]);
							return file === undefined ? undefined : joinPath(file, "..");
						}
						case "join":
						case "resolve": {
							const module =
								node.callee.type === "MemberExpression" &&
								(node.callee.object.type === "MetaProperty" ||
									(node.callee.object.type === "Identifier" &&
										node.callee.object.name === "require"));
							const base = module ? ".." : filePath(node.arguments[0]);
							if (base === undefined) return;
							const names: Array<string> = [];
							for (const argument of node.arguments.slice(module ? 0 : 1)) {
								const name = throughConstant(argument, literalText);
								if (name === undefined) return;
								names.push(name);
							}
							return joinPath(base, ...names);
						}
					}
			}
		};
		const child = (directory: ESTree.Node, name: ESTree.Node): string | undefined => {
			const text =
				name.type === "TemplateElement"
					? name.value.cooked
					: name.type === "Literal"
						? name.value
						: undefined;
			if (typeof text !== "string" || !text.startsWith("/")) return;
			const base = filePath(directory);
			return base === undefined ? undefined : joinPath(base, text);
		};
		const hostBinding = (node: ESTree.Node, specifier: string, name: string): boolean => {
			if (unshadowed(node)) {
				const binding = scope.get(node.name);
				return (
					binding?.kind === "host" && binding.slot === hostImportSlot(specifier, name)
				);
			}
			if (
				node.type !== "MemberExpression" ||
				node.computed ||
				!unshadowed(node.object) ||
				node.property.type !== "Identifier" ||
				node.property.name !== name
			)
				return false;
			const binding = scope.get(node.object.name);
			return (
				binding?.kind === "host" &&
				binding.slot === hostImportSlot(specifier, NODE_HOST_NAMESPACE)
			);
		};
		const request = (
			source: ESTree.Node | undefined,
			base: ESTree.Node | undefined,
			origin?: WorkerRequest["factory"],
			explicit = false,
		): void => {
			const specifier = throughConstant(source, literalText);
			if (specifier === undefined || filePath(base) !== ".") return;
			if (
				!explicit &&
				origin === undefined &&
				!/\.[cm]?[jt]s(?:[?#]|$)/.test(specifier) &&
				!(aliases !== undefined && Object.hasOwn(aliases, specifier))
			)
				return;
			workerRequests.push({
				specifier,
				line: source?.loc?.start.line ?? 1,
				column: (source?.loc?.start.column ?? 0) + 1,
				...(origin === undefined ? {} : { factory: origin }),
				...(explicit ? { explicit: true } : {}),
			});
		};
		const requestFile = (
			node: ESTree.Node,
			specifier: string,
			from: "module" | "project",
		): void => {
			workerRequests.push({
				specifier,
				line: node.loc?.start.line ?? 1,
				column: (node.loc?.start.column ?? 0) + 1,
				from,
			});
		};
		walkSyntax(
			body,
			(node) => {
				if (node.type === "NewExpression") {
					const callee = node.callee;
					if (
						(unshadowed(callee) && callee.name === "URL" && !scope.has("URL")) ||
						hostBinding(callee, "node:url", "URL")
					)
						request(node.arguments[0], node.arguments[1]);
					else if (calledName(callee) === "Worker") {
						const entry = throughConstant(node.arguments[0], literalText);
						// A module names its own file all the time, so only a worker's counts.
						if (filePath(node.arguments[0]) === ".") requestFile(node, ".", "module");
						// Node reads a relative path from the working directory, where a program
						// that is started from its project finds it.
						else if (entry !== undefined && /^\.\.?\//.test(entry))
							requestFile(node, entry, "project");
					}
					return;
				}
				if (
					node.type === "CallExpression" ||
					node.type === "BinaryExpression" ||
					node.type === "TemplateLiteral"
				) {
					const file = filePath(node);
					if (file !== undefined && /\.[cm]?[jt]s$/.test(file)) {
						requestFile(node, file, "module");
						return;
					}
				}
				if (node.type !== "CallExpression") return;
				const callee = node.callee;
				const origin = factory(callee);
				const binding = unshadowed(callee) ? scope.get(callee.name) : undefined;
				request(
					node.arguments[0],
					node.arguments[1],
					origin,
					binding?.kind === "host" &&
						binding.slot === hostImportSlot(INTERNAL_WORKERS_MODULE, "createWorkerUrl"),
				);
			},
			false,
			ancestors,
		);
	}
	const createdRequireSites = new Map<ESTree.CallExpression, string>();
	collectLoaders({
		program,
		scope,
		imports,
		aliases,
		// A module loaded at run time finds its files on the disk.
		sites: script || loaded ? undefined : createdRequireSites,
		commonJS: commonJS !== undefined,
		followModules: !runtimeSource && requestsNodeModule,
		names: runtimeSource
			? new Set()
			: spelledIn(text, LOADER_NAMES.keys(), frontend, "loader-name-screen"),
		onHostLoad: (specifier) => hostInitializers.add(specifier),
		onComputedLoad: recordSourceBuiltins,
	});
	const namesOf = new Map<ESTree.Node, Set<string>>();
	const valueNames = new Map<ESTree.VariableDeclarator, Set<string>>();
	const closureFree = new WeakSet<ESTree.Node>();
	const nestedWrites = new Set<string>();
	const writes = { names: new Set<string>(), nested: { names: nestedWrites } };
	const isWritten = (name: string) => writes.names.has(name) || nestedWrites.has(name);
	const declarations: Array<ESTree.Node> = [];
	/** Collects the names of the statements, and what the module writes. */
	const collectStatements = () => {
		declarations.length = 0;
		for (const statement of statements) {
			const declaration = declarationOf(statement);
			if (
				declaration === null ||
				statement.type === "ImportDeclaration" ||
				statement.type === "ExportAllDeclaration"
			)
				continue;
			declarations.push(declaration);
			if (declaration.type === "VariableDeclaration") {
				collectDeclarators(declaration);
				continue;
			}
			const names = new Set<string>();
			if (!collectNames(declaration, names, writes, closureFree, true))
				closureFree.add(declaration);
			namesOf.set(declaration, names);
		}
	};
	const asWritten = statements;
	let enums: Array<string> = [];
	const useEnums = (hadNone: (name: string) => boolean) => {
		if (!script && !options.mutablePrimordials)
			({ statements, names: enums } = writeEnums(asWritten, hadNone));
		collectStatements();
	};
	useEnums(() => true);
	const dynamicSites =
		options.evalPolicy === true || runtimeSource
			? findDirectEvalSites(statements)
			: undefined;
	const moduleEval =
		dynamicSites !== undefined &&
		statements.some((node) => dynamicSites.contains.has(node));
	/** The names whose value is the one their only declaration gives them. */
	let single = script || moduleEval ? new Set<string>() : singleNames();
	// Others can have had a value before, so those stay the calls that they are.
	if (!enums.every((name) => single.has(name))) {
		const known = single;
		useEnums((name) => known.has(name));
		if (!moduleEval) single = singleNames();
	}
	const readLater =
		single.size === 0
			? new Set<string>()
			: namesReadLater(declarations, namesOf, valueNames);
	/** Whether another module may call in before it runs, as in an import cycle. */
	const maybeEarly =
		options.reachedEarly === true ||
		imports.some((record) => !record.dynamicOnly && !record.resolveOnly);
	const isAlone = !loaded && !maybeEarly;
	const isFilled = (name: string) => isAlone && single.has(name) && readLater.has(name);
	if (isAlone) statements = statements.flatMap(withConstants);
	// Only earlier bindings can supply a same-module constant during initialization.
	// Forward references stay in the body so evaluation observes their TDZ.
	const candidates: Array<ConstantDeclarator> = [];
	// Another script can read a script's constants before they are initialized.
	for (const statement of script || loaded ? [] : statements) {
		const declaration = declarationOf(statement);
		if (declaration?.type !== "VariableDeclaration" || declaration.kind !== "const")
			continue;
		for (const declarator of declaration.declarations) {
			if (
				declarator.id.type === "Identifier" &&
				declarator.id.name !== DEFAULT_LOCAL &&
				declarator.init !== null
			)
				candidates.push(declarator as ConstantDeclarator);
		}
	}
	/**
	 * The names that only ever stand for an object that is a table, each with that one's own
	 * name (see `ConstantObject.table`), and the objects that one of them is a `var` for.
	 */
	const tableOf = new Map<string, string>();
	const lateTables = new Set<string>();
	const tables: Array<ConstantDeclarator> = [];
	for (const statement of statements) {
		const declaration = declarationOf(statement);
		if (declaration?.type !== "VariableDeclaration") continue;
		for (const { id, init, ...rest } of declaration.declarations) {
			if (id.type !== "Identifier" || !single.has(id.name) || init === null) continue;
			// Any other read too early says the name of its own declaration.
			if (declaration.kind !== "var" && !isFilled(id.name)) continue;
			const isTable = init.type === "ObjectExpression" && init.properties.some(isIndexed);
			const own = isTable
				? id.name
				: init.type === "Identifier"
					? tableOf.get(init.name)
					: undefined;
			if (own === undefined) continue;
			tableOf.set(id.name, own);
			if (declaration.kind !== "var") continue;
			lateTables.add(own);
			if (isTable) tables.push({ ...rest, id, init });
		}
	}
	const constantNames = new Set<string>();
	const isConstantName = (name: string) => constantNames.has(name);
	let primitives: Set<string> | undefined;
	for (const declarator of candidates)
		if (constantExpression(declarator.init, isConstantName))
			constantNames.add(declarator.id.name);
	const isConstantDeclarator = (declarator: ESTree.VariableDeclarator) =>
		declarator.id.type === "Identifier" && constantNames.has(declarator.id.name);
	/** A `const` of constants and functions, which runs no code when evaluated. */
	const isStaticDeclaration = (statement: ESTree.Node | null) =>
		!script &&
		statement?.type === "VariableDeclaration" &&
		statement.kind === "const" &&
		statement.declarations.every(
			(declarator) =>
				isConstantDeclarator(declarator) || isFunctionDeclarator(statement, declarator),
		);
	// Constants next to other values would be values of the body, which functions read there.
	if (isAlone)
		statements = statements.flatMap((statement) =>
			splitDeclaration(
				statement,
				(declarator) =>
					isConstantDeclarator(declarator) ||
					isFunctionDeclarator(statement as ESTree.VariableDeclaration, declarator),
			),
		);
	/** Names that stand for the value of another one, each with that name. */
	const sameAs = new Map<string, string>();
	const exportedBindings = new Map(exportedLocals);
	if (isAlone) statements = statements.filter(withoutSecondNames);
	if (sameAs.size > 0)
		for (const [exported, local] of exportedLocals)
			exportedLocals.set(exported, sameAs.get(local) ?? local);
	const staticNames = new Set<string>();
	for (const statement of statements) {
		const declaration = declarationOf(statement);
		if (isStaticDeclaration(declaration))
			for (const { id } of (declaration as ESTree.VariableDeclaration).declarations)
				staticNames.add((id as ESTree.Identifier).name);
	}
	const firstEffect =
		statements.find((statement) => {
			const declaration = declarationOf(statement);
			return (
				statement.type !== "ImportDeclaration" &&
				statement.type !== "ExportAllDeclaration" &&
				declaration !== null &&
				declaration.type !== "FunctionDeclaration" &&
				!isStaticDeclaration(declaration)
			);
		})?.start ?? Number.POSITIVE_INFINITY;
	const isEarly = ({ id, start = 0 }: ConstantDeclarator | FunctionDeclarator) =>
		start < firstEffect || (staticNames.has(id.name) && isFilled(id.name));
	for (const declarator of candidates) {
		if (constantNames.has(declarator.id.name)) {
			scope.set(declarator.id.name, {
				kind: "constant",
				early: isEarly(declarator),
			});
		}
	}
	for (const statement of statements) {
		const declaration = declarationOf(statement);
		if (!isStaticDeclaration(declaration)) continue;
		for (const declarator of (declaration as ESTree.VariableDeclaration).declarations) {
			if (!isFunctionDeclarator(declaration as ESTree.VariableDeclaration, declarator))
				continue;
			scope.set(declarator.id.name, {
				kind: "function",
				family: declarator.id.name,
				early: isEarly(declarator),
				immutable: true,
			});
		}
	}

	for (const statement of statements) {
		switch (statement.type) {
			case "ImportDeclaration":
				break;
			case "ExportNamedDeclaration": {
				const declaration = statement.declaration;
				if (declaration?.type === "FunctionDeclaration")
					collectFunction(declaration, true);
				else if (declaration?.type === "VariableDeclaration")
					collectDeclaration(declaration, true);
				else if (declaration?.type === "ClassDeclaration") body.push(declaration);
				else if (declaration !== null)
					reject(declaration, `unsupported exported ${declaration.type}`);
				break;
			}
			case "FunctionDeclaration":
				collectFunction(statement, false);
				break;
			case "VariableDeclaration":
				collectDeclaration(statement, false);
				break;
			case "ExportAllDeclaration":
				break;
			default:
				body.push(statement);
		}
	}
	if (diagnostics.length > 0) throw new CompileError(diagnostics);
	const scriptDeclarations = script && !strictEval ? scriptBindings() : undefined;
	if (evalCode) {
		rejectEvalEarlyErrors(scriptDeclarations);
		if (diagnostics.length > 0) throw new CompileError(diagnostics);
	}
	const cells: CellNames = new WeakMap();
	const late: LateFunctions = new WeakMap();
	const capturedInBody = body.some(
		(statement) =>
			statement.type === "FunctionDeclaration" || !closureFree.has(statement),
	)
		? findCells(body, cells, late)
		: [];
	if (!script) shareModuleState();
	for (const [name, original] of sameAs) {
		const binding = scope.get(original)!;
		scope.set(name, binding.kind === "state" ? { ...binding, name: original } : binding);
	}
	// Such a name stands for that object as soon as it stands for any.
	for (const [name, original] of tableOf) {
		const binding = scope.get(name);
		if (binding?.kind === "state") scope.set(name, { ...binding, name: original });
	}
	if (options.evalPolicy === "compile-check") {
		const declared = new Set(scope.keys());
		for (const name of scriptDeclarations?.vars ?? []) declared.add(name);
		for (const name of scriptDeclarations?.functions ?? []) declared.add(name);
		for (const { name } of scriptDeclarations?.blockVars ?? []) declared.add(name);
		// Script instantiation keeps only the last declaration, but the audit covers
		// discarded bodies too. The CommonJS wrapper gets strictness from its own body.
		const auditBody = script && !commonJS ? program.body : statements;
		checkDynamicCompilation(auditBody, declared, !commonJS && strict, reject);
		if (diagnostics.length > 0) throw new CompileError(diagnostics);
	}
	for (const { node } of script ? [] : functions) {
		const name = node.id!.name;
		const binding = scope.get(name);
		if (binding?.kind !== "state") {
			if (!moduleEval && !isWritten(name)) continue;
			scope.set(name, {
				kind: "state",
				slot: moduleCells++,
				hoisted: true,
				mutable: true,
			});
		}
		hoistedFunctions.push(node);
	}

	const templates = new Map<number, ModuleCell>();
	let meta: ModuleCell | undefined;
	const siteCell = (): ModuleCell => ({
		kind: "state",
		slot: moduleCells++,
		hoisted: true,
		mutable: true,
	});
	if (
		screenIncludes(frontend, "template-screen", text, "`") ||
		(!commonJS &&
			screenIncludes(frontend, "import-meta-screen", text, "meta") &&
			screenIncludes(frontend, "import-meta-screen", text, "import"))
	)
		walkSyntax(statements, (node) => {
			if (node.type === "TaggedTemplateExpression")
				templates.set(node.quasi.start ?? 0, siteCell());
			else if (node.type === "MetaProperty" && node.meta.name === "import")
				meta ??= siteCell();
		});
	const metaSpecifiers = new Set<string>();
	if (meta)
		walkSyntax(statements, (node) => {
			if (
				node.type !== "CallExpression" ||
				node.callee.type !== "MemberExpression" ||
				node.callee.computed ||
				node.callee.property.type !== "Identifier" ||
				node.callee.property.name !== "resolve"
			)
				return;
			const first = node.arguments[0];
			if (
				first?.type === "Literal" &&
				typeof first.value === "string" &&
				(first.value.startsWith(ALIAS_REQUEST_PREFIX) ||
					/^(?:#|@|[A-Za-z0-9_])[^\s:]*$/u.test(first.value))
			)
				metaSpecifiers.add(first.value);
		});

	const siteLayout =
		templates.size || meta
			? [
					meta?.slot,
					Array.from(templates, ([position, binding]) => [position, binding.slot]),
				]
			: undefined;

	const constants: Array<ModuleConstant> = constantDeclarators.map(
		({ node, exported }, ordinal) => ({
			name: node.id.name,
			exported,
			line: node.loc?.start.line ?? 0,
			column: (node.loc?.start.column ?? 0) + 1,
			ordinal,
			early: isEarly(node),
			...(scope.get(node.id.name)?.kind === "state" ? { cell: true } : {}),
			expression: constantExpression(node.init, isConstantName)!,
		}),
	);
	const objects = constantObjects();
	const objectNames = new Set(objects.map(({ name }) => name));
	const exportedNames = new Set(exportedLocals.values());
	const definitions = constants.some(({ name }) => exportedNames.has(name))
		? digestOf(() =>
				constants.map(({ line: _line, column: _column, ...definition }) => definition),
			)
		: "";
	for (const [exported, local] of exportedLocals) {
		const binding = scope.get(local);
		const declared = exportedBindings.get(exported)!;
		const secondName = declared === local ? {} : { binding: declared };
		let entry: ExportInterface;
		switch (binding?.kind) {
			case "function":
				entry = {
					kind: "function",
					symbol: familySymbol(id, role, binding.family),
					...secondName,
				};
				loaded?.exports.push({ family: binding.family });
				break;
			case "constant":
				entry = { kind: "constant", definitions, local };
				break;
			case "import":
				entry = {
					kind: "reexport",
					specifier: binding.specifier,
					name: binding.imported,
				};
				break;
			case "namespace":
				entry = binding;
				break;
			case "host":
				hostInitializers.add(HOST_IMPORTS[binding.slot]!.specifier);
				entry = binding;
				break;
			case "state":
				loaded?.exports.push({
					family: MODULE_BODY,
					slot: binding.hoisted ? ~binding.slot : binding.slot,
				});
				entry = {
					kind: "state",
					symbol: familySymbol(id, role, MODULE_BODY),
					// A function of another module can have a deferred one evaluated.
					slot: moduleCell(
						binding.slot,
						binding.hoisted && binding.filled !== true
							? { ...binding, settled: false }
							: binding,
					),
					local,
					...secondName,
					...(constantNames.has(local) ? { definitions } : {}),
					...(objectNames.has(local) ? { object: true as const } : {}),
				};
				break;
			default:
				throw new Error(`${id}: export ${exported} has no binding for ${local}`);
		}
		exports.push({ name: exported, interface: entry });
	}
	// The driver may omit a body when every initialization has an immutable fact
	// and no function in the module reads any of its cells.
	const optionalInitializer =
		role === "dependency" &&
		options.sourceBuiltin === undefined &&
		body.length > 0 &&
		hostInitializers.size === 0 &&
		moduleCells === constants.length &&
		constants.every((constant) => constant.cell) &&
		hasPureInitializer();

	function hasPureInitializer(): boolean {
		if (!body.every(isStaticDeclaration)) return false;
		const state = new Set(constants.map((constant) => constant.name));
		return (
			functions.every(
				({ node }) => ![...namesOf.get(node)!].some((name) => state.has(name)),
			) && functionDeclarators.length === 0
		);
	}

	let sourceBuiltin: { id: string; commonJSExport: string } | undefined;
	if (options.sourceBuiltin !== undefined) {
		const commonJSExport = exportedLocals.get("default");
		if (commonJSExport === undefined)
			throw new Error(
				`${options.sourceBuiltin} must export its CommonJS value as default`,
			);
		sourceBuiltin = { id: options.sourceBuiltin, commonJSExport };
	}
	// A keyword can't be spelled with an escape.
	const topLevelAwait =
		screenIncludes(frontend, "top-level-await-screen", text, "await") &&
		body.some(awaitsOutsideFunctions);
	// One unit per top-level declaration, its closures included, listed in the order
	// a complete lowering lists their families: the entry body first, then functions.
	const units: Array<LoweringUnit> = [];
	if (
		// The loader of a CommonJS file runs its wrapper itself.
		(role !== "dependency" && !(loaded && commonJS)) ||
		body.length > 0 ||
		moduleCells > 0 ||
		hostInitializers.size > 0 ||
		(scriptDeclarations?.functions.length ?? 0) > 0
	) {
		units.push(
			loweringUnit(
				MODULE_BODY,
				"module",
				false,
				body,
				(context) =>
					new FamilyLowering(
						context,
						{
							name: MODULE_BODY,
							kind: "module",
							params: evalLayout ? 1 : 0,
							functionName: "",
							functionLength: 0,
							constructible: false,
							...(topLevelAwait ? { async: true } : {}),
							entry: body[0]?.start ?? 0,
						},
						null,
					).lowerModuleBody(
						body,
						loaded ? undefined : commonJS?.exports,
						topLevelAwait,
						sourceBuiltin,
						scriptDeclarations,
					),
				[
					// Any declaration can load a built-in or read a cell that this body initializes.
					[...hostInitializers].sort(),
					optionalInitializer,
					// The body publishes this export, which its own text needn't name.
					...(sourceBuiltin === undefined
						? []
						: [sourceBuiltin, scope.get(sourceBuiltin.commonJSExport) ?? null]),
					// The instantiation names the script's functions, which the body omits.
					...(scriptDeclarations ? [scriptDeclarations.functions] : []),
				],
			),
		);
	}
	// Loaders read a source built-in through its namespace, which the entry launcher
	// creates, so one that is itself the entry, as when it is prepared alone, needs it.
	const initializesImports =
		options.sourceBuiltin !== undefined ||
		imports.some(
			(record) => !record.resolveOnly && record.createdRequireBase === undefined,
		) ||
		hoistedFunctions.length > 0 ||
		hostInitializers.has("node:worker_threads") ||
		workerRequests.length > 0 ||
		topLevelAwait;
	const moduleEntry = !options.commonJS && options.script === undefined && !loaded;
	if (isEntryRole(role))
		units.push(
			loweringUnit(
				ENTRY_LAUNCHER,
				"module",
				false,
				[],
				(context) =>
					new FamilyLowering(
						context,
						{
							name: ENTRY_LAUNCHER,
							kind: "module",
							params: evalLayout ? 1 : 0,
							functionName: "",
							functionLength: 0,
							constructible: false,
							...(moduleEntry ? { moduleEntry: true } : {}),
							entry: NO_SOURCE,
						},
						null,
					).lowerLauncher(),
				[
					initializesImports,
					moduleEntry,
					...(runtimeSource ? [evalCode, evalLayout ?? null, loaded !== undefined] : []),
				],
			),
		);
	if (hoistedFunctions.length > 0)
		units.push(
			loweringUnit(MODULE_INSTANTIATE, "module", false, hoistedFunctions, (context) =>
				new FamilyLowering(
					context,
					{
						name: MODULE_INSTANTIATE,
						kind: "module",
						params: 0,
						functionName: "",
						functionLength: 0,
						constructible: false,
						entry: hoistedFunctions[0]!.start ?? 0,
					},
					null,
				).lowerInstantiation(hoistedFunctions),
			),
		);
	for (const { node, exported } of functions) {
		const name = node.id!.name;
		units.push(
			loweringUnit(name, "function", exported, [node], (context) =>
				new FamilyLowering(
					context,
					{
						name,
						kind: "function",
						params: node.params.length,
						functionName:
							name === DEFAULT_LOCAL ? "default" : name === COMMONJS_WRAPPER ? "" : name,
						functionLength: expectedArgumentCount(node.params),
						constructible: name !== COMMONJS_WRAPPER && !node.async && !node.generator,
						...(node.async ? { async: true } : {}),
						...(node.generator ? { generator: true } : {}),
						entry:
							node.id?.name === COMMONJS_WRAPPER ? NO_SOURCE : entryPosition(text, node),
					},
					null,
					true,
				).lowerFunction(node, exported),
			),
		);
	}
	for (const { node, exported } of functionDeclarators) {
		const name = node.id.name;
		const { init } = node;
		// An arrow keeps the module receiver. A function expression has its own.
		const ordinary = init.type === "FunctionExpression";
		units.push(
			loweringUnit(name, "function", exported, [node], (context) =>
				new FamilyLowering(
					context,
					{
						name,
						kind: "function",
						params: init.params.length,
						functionName:
							init.type === "FunctionExpression" && init.id
								? init.id.name
								: name === DEFAULT_LOCAL
									? "default"
									: name,
						functionLength: expectedArgumentCount(init.params),
						constructible: ordinary && !init.async && !init.generator,
						...(init.async ? { async: true } : {}),
						...(init.generator ? { generator: true } : {}),
						entry: entryPosition(text, init),
					},
					null,
					ordinary,
				).lowerFunction(init, exported),
			),
		);
	}
	// Eval resolves imports at each read, including through re-exports. A
	// module-local reader shares that resolution with ordinary source code.
	if (moduleEval && !script) {
		for (const [local, binding] of scope) {
			if (binding.kind !== "import" && binding.kind !== "namespace") continue;
			const name = evalImportReader(local);
			units.push(
				loweringUnit(
					name,
					"function",
					false,
					[],
					(context) =>
						new FamilyLowering(
							context,
							{
								name,
								kind: "function",
								params: 0,
								functionName: "",
								functionLength: 0,
								constructible: false,
								entry: NO_SOURCE,
							},
							null,
						).lowerImportReader(local, binding),
					[binding],
				),
			);
		}
	}
	const shape = {
		id,
		role,
		...(options.sourceBuiltin === undefined
			? {}
			: { sourceBuiltin: options.sourceBuiltin }),
		imports,
		exports,
		constants,
		...(objects.length > 0 ? { objects } : {}),
		moduleCells,
		...(meta ? { importMetaSpecifiers: [...metaSpecifiers] } : {}),
		...(workerRequests.length > 0 ? { workerRequests } : {}),
		...(refusedWrites.length > 0 ? { lockedWrites: refusedWrites } : {}),
		...(hostInitializers.has("node:worker_threads")
			? { nodeWorkers: true as const }
			: {}),
		...(options.commonJS ? { commonJS: true as const } : {}),
		...(computedImports ? { computedImports: true as const } : {}),
		...(computedDefer ? { computedDefer: true as const } : {}),
		...(topLevelAwait ? { topLevelAwait: true as const } : {}),
	};
	options.onShape?.(shape);

	// Origins are where this revision places the declarations, never reused.
	const previous = new Map<string, Array<LoweredSummary>>();
	for (const { origin: _origin, ...summary } of options.previous ?? []) {
		// Whether a function has a private entry is up to its callers in this revision.
		if (summary.entry !== undefined) continue;
		const group = previous.get(summary.declaration);
		if (group) group.push(summary);
		else previous.set(summary.declaration, [summary]);
	}
	const work = { declarations: 0, families: 0 };
	const unitOf = new Map<string, LoweringUnit>();
	const entries = new Map<string, PrivateEntry>();
	/** The family that a family's own operations and positions are kept under. */
	const bodyOf = (name: string) => entries.get(name)?.family ?? name;
	for (const unit of units) {
		const reused = previous.get(unit.identity);
		if (reused) unit.summaries = reused;
	}
	const pending = units.filter((unit) => unit.summaries === undefined);
	lap?.("identify");
	lower(pending, lap);
	for (const unit of units)
		for (const summary of unit.summaries!) unitOf.set(summary.name, unit);

	const families: Array<FamilySummary> = units.flatMap((unit) =>
		unit.summaries!.map((summary) => ({ ...summary, origin: unit.origin })),
	);
	const outline = { ...shape, families };
	const entryName = ({ family, fields, takes }: PrivateEntry) =>
		`${family}:${fields.length > 0 || takes !== undefined ? "fields" : "numbers"}`;
	const added = privateEntries(
		families,
		calleesWithin(outline),
		limits,
		(entry) =>
			options.contradicted?.includes(familySymbol(id, role, entryName(entry))) === true,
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
			body: digestOf(() => [
				base.body,
				entry.fields,
				entry.signature,
				entry.takes,
				entry.kinds,
				entry.whole,
				entry.iterated,
			]),
			...(calls?.requests === undefined
				? {}
				: { calls: { requests: requestsWithin(calls, entry) } }),
			entry,
		});
		unitOf.set(name, unitOf.get(base.name)!);
		entries.set(name, entry);
	}

	lap?.("summarize");
	frontend?.retainSource(input, text);
	return {
		outline,
		...(loaded ? { requestCells: loaded.namespaces } : {}),
		text: input,
		largestCopy: limits.copy,
		work,
		family,
		positions(name: string): PositionTable {
			family(name);
			return unitOf.get(name)!.positions!.get(bodyOf(name))!;
		},
		callSites(name: string): CallSites {
			family(name);
			return unitOf.get(name)!.callSites!.get(bodyOf(name)) ?? [];
		},
		revisits(name: string): number {
			family(name);
			return unitOf.get(name)!.revisits!.get(bodyOf(name))!;
		},
		growth(name: string): Growth {
			family(name);
			return unitOf.get(name)!.growth!.get(bodyOf(name))!;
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
		if (unit.lowered === undefined) {
			const reused = unit.summaries;
			const batch = [unit];
			const lap = stageProfile && stageTimer(stageProfile);
			if (frontend === syntaxProfile) lower(batch, lap);
			else observeSyntax(frontend, lower, batch, lap);
			// The reused summaries chose this family's record key, so the body about to
			// be emitted must be the one they describe.
			if (JSON.stringify(unit.summaries) !== JSON.stringify(reused))
				throw new Error(
					`${id}: declaration ${unit.name} no longer lowers to the summaries recorded for it`,
				);
		}
		return unit.lowered!.get(bodyOf(name))!;
	}

	function digestOf(value: () => unknown): string {
		return options.digest?.(encoder.encode(JSON.stringify(value()))) ?? "";
	}

	/**
	 * What lowering a declaration reads: its source text and export, and the module
	 * binding of every name it mentions, a name with no module binding included, since
	 * declaring that name later changes what the body refers to.
	 */
	function loweringUnit(
		name: string,
		kind: FamilyKind,
		exported: boolean,
		nodes: ReadonlyArray<ESTree.Node>,
		run: (context: ModuleContext) => void,
		/** What the unit's summaries depend on beyond its syntax and bindings. */
		facts: ReadonlyArray<unknown> = [],
	): LoweringUnit {
		const start = nodes[0]?.start ?? 0;
		const origin = locate(lines, start);
		const identity = digestOf(() => {
			const names = new Set<string>();
			const slices = nodes.map((node) => {
				if (node.start === undefined || node.end === undefined)
					throw new Error(`${id}: ${node.type} has no source range`);
				const scanned = namesOf.get(node);
				if (scanned) for (const bound of scanned) names.add(bound);
				else collectNames(node, names);
				return text.slice(node.start, node.end);
			});
			const seesModule =
				dynamicSites !== undefined &&
				nodes.some((node) => dynamicSites.contains.has(node));
			const bindings = seesModule
				? [...scope]
				: [...names].sort().map((bound) => [bound, scope.get(bound) ?? null]);
			// Positions count from the first statement, so where the later statements of a
			// unit start relative to it is part of what its lowering reads.
			const layout = nodes.slice(1).map((node) => relativePosition(origin, node.start!));
			return [
				id,
				role,
				kind,
				name,
				exported,
				strict,
				slices,
				layout,
				bindings,
				...(siteLayout === undefined ? [] : [siteLayout]),
				...(kind === "module"
					? [moduleCells, ...(commonJS ? [commonJS.exports] : [])]
					: []),
				...facts,
			];
		});
		return {
			name,
			identity,
			origin,
			start,
			end: nodes[nodes.length - 1]?.end ?? start,
			run,
			summaries: undefined,
			lowered: undefined,
			positions: undefined,
			callSites: undefined,
			revisits: undefined,
			growth: undefined,
		};
	}

	/**
	 * A source offset as a position table row: the lines after `origin`, then the
	 * 1-based column, counted from the origin's column on the origin's own line.
	 */
	function relativePosition(origin: SourceOrigin, offset: number): [number, number] {
		const { line, column } = locate(lines, offset);
		const delta = line - origin.line;
		return [delta, (delta === 0 ? column - origin.column : column) + 1];
	}

	/**
	 * The positions a family's code can report: where each operation that may throw
	 * sits in its declaration. A position beyond what a table row holds is left out,
	 * so the code reports none there.
	 */
	function positionTable(
		ir: FamilyIr,
		unit: LoweringUnit,
		initializers: FamilyLowering["initializers"],
		texts: ModuleContext["names"],
		callbacks: CallbackPositions | undefined,
	): PositionTable {
		const offsets: Array<number> = [];
		const named: Array<Set<number> | undefined> = [];
		if (ir.entry >= unit.start && ir.entry < unit.end) offsets.push(ir.entry);
		for (let index = 0; index < ir.length; index++) {
			const offset = ir.position[index]!;
			const source = sourceOffsetOf(offset);
			if (mayThrow(ir.op[index]!) && source >= unit.start && source < unit.end)
				offsets.push(offset);
			const kind = namedKind(ir, index);
			if (kind !== undefined) (named[kind] ??= new Set()).add(offset);
		}
		const kept: Array<number> = [];
		const rows: Array<number> = [];
		const names: Array<PositionTable["names"][number]> = [];
		const copied: Array<{ symbol: string; call: number }> = [];
		let previous = -1;
		for (const position of Int32Array.from(offsets).sort()) {
			if (position === previous) continue;
			previous = position;
			const offset = sourceOffsetOf(position);
			const [line, column] = relativePosition(unit.origin, offset);
			if (line > POSITION_LIMIT || column > POSITION_LIMIT) continue;
			const initializer = initializers.findLast(
				({ start, end }) => offset >= start && offset < end,
			);
			const callback = callbacks?.get(position);
			// The runtime looks up what a callback calls in the callback's own table.
			texts.forEach((byOffset, kind) => {
				if (callback !== undefined) return;
				const text = named[kind]?.has(position) ? byOffset.get(offset) : undefined;
				if (text !== undefined) names.push({ row: kept.length, kind, text });
			});
			if (callback !== undefined)
				copied.push({
					symbol: familySymbol(id, role, callback.family),
					call: callback.call,
				});
			kept.push(position);
			rows.push(line, column | (initializer?.kind ?? 0));
		}
		const table = { offsets: Int32Array.from(kept), rows: Int32Array.from(rows), names };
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

	/**
	 * Lowers declarations to optimized SSA and summarizes their families. Every
	 * declaration is lowered before diagnostics are thrown, so one pass reports them all.
	 */
	function lower(
		batch: ReadonlyArray<LoweringUnit>,
		lap: ((stage: string) => void) | undefined,
	): void {
		if (batch.length === 0) return;
		const previous = activeLoweringLap;
		let contexts: Array<ModuleContext>;
		if (previous !== lap) activeLoweringLap = lap;
		try {
			contexts = batch.map((unit) => {
				const context: ModuleContext = {
					id,
					assetModule: id.startsWith(EMBED_MODULE_PREFIX),
					dataModule: id.startsWith("maligator:data:"),
					ffiLibrary: options.ffiModule ? ffiModuleName(id) : undefined,
					mutablePrimordials: options.mutablePrimordials === true,
					script,
					evalCode,
					runtimeScript,
					loaded,
					dynamicFunction,
					evalSites: dynamicSites?.sites,
					containsEval: dynamicSites?.contains,
					evalOwners: dynamicSites?.owners,
					evalBindings,
					evalLayout,
					strict,
					text,
					json,
					entry: isEntryRole(role) && !loaded,
					templates,
					meta,
					scope,
					closureFree,
					cells,
					late,
					createdRequireSites,
					reject,
					names: Object.values(PositionName).map(() => new Map()),
					lowered: new Map(),
				};
				unit.run(context);
				work.declarations++;
				work.families += context.lowered.size;
				return context;
			});
		} finally {
			if (previous !== lap) activeLoweringLap = previous;
		}
		if (diagnostics.length > 0) throw new CompileError(diagnostics);
		lap?.("ssa");
		// A script without functions calls none whose description could change its code.
		const describesCalls =
			!runtimeSource ||
			contexts.some(({ lowered }) =>
				[...lowered.values()].some(({ ir }) => ir.kind !== "module"),
			);
		batch.forEach((unit, index) => {
			const optimized = optimizeUnit(contexts[index]!, unit, describesCalls, lap);
			unit.summaries = optimized.summaries;
			unit.lowered = optimized.lowered;
			unit.positions = optimized.positions;
			unit.callSites = optimized.callSites;
			unit.revisits = optimized.revisits;
			unit.growth = optimized.growth;
			lap?.("summarize");
		});
	}

	/**
	 * Optimizes each family of one declaration on its own. The capture vectors of an owner
	 * then hold what its surviving closures still read.
	 */
	function optimizeUnit(
		context: ModuleContext,
		unit: LoweringUnit,
		describesCalls: boolean,
		lap: ((stage: string) => void) | undefined,
	): {
		summaries: Array<LoweredSummary>;
		lowered: Map<string, FamilyIr>;
		positions: Map<string, PositionTable>;
		callSites: Map<string, CallSites>;
		revisits: Map<string, number>;
		growth: Map<string, Growth>;
	} {
		const optimized = new Map<string, FamilyIr>();
		const optional = new Map<string, OptionalRevisits>();
		const growth = new Map<string, Growth>();
		for (const [name, { ir }] of context.lowered) {
			lap?.("optimize");
			verifySsa(ir);
			lap?.("verify");
			const revisits = OptionalRevisits.of(ir, limits);
			optional.set(name, revisits);
			growth.set(name, growthLimit(ir, limits));
			const result = shareVectors(optimize(ir, { revisits }));
			lap?.("optimize");
			if (result !== ir) {
				verifySsa(result);
				lap?.("verify");
			}
			optimized.set(name, result);
		}
		const created = new Set<string>();
		const reachable = [unit.name];
		for (const family of reachable) {
			const ir = optimized.get(family)!;
			for (let index = 0; index < ir.length; index++) {
				if (ir.op[index] !== Op.Closure) continue;
				const child = ir.closures[ir.a[index]!]!;
				if (created.has(child)) continue;
				created.add(child);
				reachable.push(child);
			}
		}

		// A closure comes after the function that makes it, and may itself take the body of a
		// callback before it goes into that function.
		const callbacks = new Map<string, CallbackPositions>();
		for (const name of [...reachable].reverse()) {
			const inlined = inlineCallbacks(
				optimized.get(name)!,
				(family) => {
					const ir = optimized.get(family);
					return ir && { ir, callbacks: callbacks.get(family) ?? new Map() };
				},
				{
					callback: limits.callback,
					// A function that runs a callback itself has the loop of the method.
					growth: growthLimit(context.lowered.get(name)!.ir, limits, true),
					revisits: optional.get(name)!,
				},
			);
			if (inlined === undefined) continue;
			callbacks.set(name, inlined.callbacks);
			growth.set(name, inlined.growth);
			lap?.("optimize");
			verifySsa(inlined.ir);
			lap?.("verify");
			optimized.set(name, inlined.ir);
		}
		for (const name of reachable) layOutVectors(name, optimized);
		lap?.("optimize");

		const kept = new Map<string, DeclaredFamily>();
		for (const [name, { lowering }] of context.lowered) {
			const ir = optimized.get(name)!;
			if (ir.kind === "closure" && !created.has(name)) continue;
			kept.set(name, { ir, owner: lowering.owner, revisits: optional.get(name)! });
		}
		const described = describesCalls ? describeCalls(kept) : NO_CALLS;
		const place = (position: number) =>
			relativePosition(unit.origin, sourceOffsetOf(position));
		// What a program does with the global object and `Intl` selects its installers. A
		// running program has them already.
		const objects = runtimeSource
			? NO_FLOW
			: describeFlow(kept, place, options.mutablePrimordials === true);
		const [standing] = kept.keys();

		const summaries: Array<LoweredSummary> = [];
		const positions = new Map<string, PositionTable>();
		const callSites = new Map<string, CallSites>();
		for (const [name, { lowering, exported }] of context.lowered) {
			const ir = optimized.get(name)!;
			if (!kept.has(name)) {
				// Optimization removed every creation site, so the family has nothing to emit.
				optimized.delete(name);
				continue;
			}
			const table = positionTable(
				ir,
				unit,
				lowering.initializers,
				context.names,
				callbacks.get(name),
			);
			positions.set(name, table);
			const calls = described.get(name);
			if (calls !== undefined) callSites.set(name, calls.sites);
			const copy = copyableBody(
				ir,
				table,
				(family) => familySymbol(id, role, family),
				limits.copy,
			);
			summaries.push(
				summarize(
					ir,
					exported,
					lowering.owner,
					unit.identity,
					table,
					copy === undefined ? calls?.calls : { ...calls?.calls, copy },
					calls?.sites ?? [],
					{ revisits: optional.get(name)!.left, growth: growth.get(name)! },
					{
						global: objects.global.filter(({ family }) => family === name),
						intl: objects.intl.filter(({ family }) => family === name),
						methods: objects.methods.filter(({ family }) => family === name),
						place,
						flow: name === standing ? objects.flow : undefined,
					},
				),
			);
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

	function collectImport(statement: ESTree.ImportDeclaration): void {
		const specifier = importSpecifier(statement);
		if (specifier === undefined) return;
		const deferred = statement.phase === "defer";
		if (!loaded && hostImportSlot(specifier, NODE_HOST_NAMESPACE) >= 0) {
			if (statement.phase === "source") {
				reject(statement, NO_SOURCE_OBJECT, { phase: "resolution", name: "SyntaxError" });
				return;
			}
			if (deferred) {
				reject(
					statement,
					`unsupported \`import defer\` of built-in module ${JSON.stringify(specifier)}`,
				);
				return;
			}
			if (
				specifier.startsWith("maligator:") ||
				NODE_HOST_MODULES.some((module) => module.specifier === specifier)
			)
				hostInitializers.add(specifier);
			for (const clause of statement.specifiers) {
				const name =
					clause.type === "ImportDefaultSpecifier"
						? "default"
						: clause.type === "ImportSpecifier"
							? exportName(clause.imported)
							: NODE_HOST_NAMESPACE;
				const slot = hostImportForPlatform(specifier, name, options.nodeSurfacePlatform);
				if (slot < 0)
					reject(
						clause,
						`unsupported host export ${JSON.stringify(name)} from ${JSON.stringify(specifier)}`,
					);
				else scope.set(clause.local.name, { kind: "host", slot });
			}
			return;
		}
		if (statement.phase === "source") {
			for (const { local } of statement.specifiers)
				scope.set(local.name, { kind: "import", specifier, imported: "default" });
			recordImport(statement, specifier, [], undefined, undefined, "source");
			return;
		}
		const names: Array<string> = [];
		let namespace: true | undefined;
		for (const clause of statement.specifiers) {
			if (clause.type === "ImportNamespaceSpecifier") {
				namespace = true;
				scope.set(clause.local.name, {
					kind: "namespace",
					specifier,
					...(deferred ? { deferred } : {}),
				});
				continue;
			}
			const imported =
				clause.type === "ImportDefaultSpecifier"
					? "default"
					: exportName(clause.imported);
			names.push(imported);
			scope.set(clause.local.name, {
				kind: "import",
				specifier: providerOf(specifier, imported),
				imported,
			});
		}
		if (namespace)
			recordImport(
				statement,
				specifier,
				names,
				namespace,
				undefined,
				deferred ? "defer" : undefined,
			);
		else recordNamedImports(statement, specifier, names);
	}

	/** The request that provides `name` of `specifier`. A loaded module links by namespace. */
	function providerOf(specifier: string, name: string): string {
		return loaded ? specifier : platformExportRequest(specifier, name);
	}

	function recordNamedImports(
		statement: ESTree.ImportDeclaration | ESTree.ExportNamedDeclaration,
		specifier: string,
		names: ReadonlyArray<string>,
	): void {
		const requests = new Map<string, Array<string>>();
		for (const name of names) {
			const request = providerOf(specifier, name);
			const requested = requests.get(request);
			if (requested === undefined) requests.set(request, [name]);
			else requested.push(name);
		}
		if (requests.size === 0) recordImport(statement, specifier, names);
		for (const [request, requested] of requests)
			recordImport(statement, request, requested);
	}

	function recordHostExport(
		statement: ESTree.ExportNamedDeclaration | ESTree.ExportAllDeclaration,
		specifier: string,
		names: ReadonlyArray<string>,
	): boolean {
		if (loaded || hostImportSlot(specifier, NODE_HOST_NAMESPACE) < 0) return false;
		hostInitializers.add(specifier);
		for (const name of names)
			if (hostImportForPlatform(specifier, name, options.nodeSurfacePlatform) < 0)
				reject(
					statement,
					`unsupported host export ${JSON.stringify(name)} from ${JSON.stringify(specifier)}`,
				);
		return true;
	}

	/**
	 * Links every source built-in for a request that may name any of them. An
	 * eval-enabled program needs none of them linked: the runtime compiler component
	 * it links carries them prepared, and loads one when a request names it.
	 */
	function recordSourceBuiltins(node: ESTree.Node): void {
		if (options.evalPolicy === true) return;
		for (const specifier of sourceNodeModuleIds) {
			const existing = imports.findIndex(
				(record) => !record.resolveOnly && record.specifier === specifier,
			);
			if (existing >= 0) {
				imports[existing] = { ...imports[existing]!, namespace: true, dynamic: true };
				continue;
			}
			imports.push({
				specifier,
				line: node.loc?.start.line ?? 0,
				column: (node.loc?.start.column ?? 0) + 1,
				names: [],
				namespace: true,
				dynamic: true,
				dynamicOnly: true,
			});
		}
	}

	/**
	 * The module a statement requests, or undefined when its attributes fail the load of
	 * this module. `type` is the only key HostGetSupportedImportAttributes lists, so any
	 * other one is a SyntaxError; a type no loader provides is the host's TypeError.
	 */
	function importSpecifier(
		statement:
			| ESTree.ImportDeclaration
			| ESTree.ExportNamedDeclaration
			| ESTree.ExportAllDeclaration,
	): string | undefined {
		const specifier = canonicalHostSpecifier(String(statement.source!.value));
		const unknown = statement.attributes?.find(({ key }) => exportName(key) !== "type");
		if (unknown !== undefined) {
			reject(
				statement,
				`unsupported import attribute ${JSON.stringify(exportName(unknown.key))}`,
				{ phase: "resolution", name: "SyntaxError" },
			);
			return undefined;
		}
		const requested = statement.attributes?.[0]?.value.value;
		if (requested === undefined) return specifier;
		const type = DATA_TYPES.find((supported) => supported === requested);
		if (type === undefined) {
			reject(statement, `unsupported import type ${JSON.stringify(requested)}`, {
				phase: "resolution",
				name: "TypeError",
				code: "ERR_IMPORT_ATTRIBUTE_UNSUPPORTED",
			});
			return undefined;
		}
		if (
			hostImportSlot(specifier, NODE_HOST_NAMESPACE) >= 0 ||
			sourceNodeModule(specifier) !== undefined
		) {
			reject(
				statement,
				`built-in module ${JSON.stringify(specifier)} is not of type ${JSON.stringify(type)}`,
				{
					phase: "resolution",
					name: "TypeError",
					code: "ERR_IMPORT_ATTRIBUTE_TYPE_INCOMPATIBLE",
				},
			);
			return undefined;
		}
		return `\0data:${type}:${specifier}`;
	}

	/**
	 * The data modules an `import()` of a literal specifier may load, so the program has
	 * to hold them: the one its options name, or each of them when the options have to run
	 * first. A JSON file without options needs its module for the error that asks for the
	 * attribute.
	 */
	function dynamicDataTypes(
		{ options: argument }: ESTree.ImportExpression,
		literal: string,
	): ReadonlyArray<DataType> {
		if (!argument) return literal.endsWith(".json") ? ["json"] : [];
		const type = onlyProperty(onlyProperty(argument, "with"), "type");
		const requested =
			type?.type === "Literal"
				? DATA_TYPES.find((supported) => supported === type.value)
				: undefined;
		return requested === undefined ? DATA_TYPES : [requested];
	}

	function recordImport(
		statement:
			| ESTree.ImportDeclaration
			| ESTree.ImportExpression
			| ESTree.ExportNamedDeclaration
			| ESTree.ExportAllDeclaration,
		specifier: string,
		names: ReadonlyArray<string>,
		namespace?: true,
		dynamic?: true,
		phase?: ImportRecord["phase"],
	): void {
		const requested =
			statement.source?.type === "Literal" ? String(statement.source.value) : specifier;
		const relative = /^\.\.?\//u.test(requested);
		const absolute = /^(?:\/|file:)/u.test(requested);
		if (
			dynamic ||
			loaded ||
			specifier.startsWith("\0data:") ||
			sourceNodeModule(specifier) !== undefined ||
			isPlatformSourceModule(specifier) ||
			specifier.startsWith(PLATFORM_FILE_PREFIX) ||
			specifier.startsWith(EMBED_REQUEST_PREFIX) ||
			specifier.startsWith(ALIAS_REQUEST_PREFIX)
				? false
				: relative || absolute
					? !importsSource(specifier)
					: ffiModuleName(specifier) === undefined &&
						(!specifier || /^[/.]|:/.test(specifier))
		) {
			const name = JSON.stringify(specifier);
			reject(
				statement.source!,
				specifier.startsWith("maligator:")
					? `unknown Maligator module ${name}; the modules are ${publicPlatformModuleIds().join(", ")}`
					: specifier.startsWith("node:")
						? `no such built-in module ${name}`
						: specifier.endsWith(".node")
							? addonImport(specifier)
							: (relative || absolute) && specifier.endsWith(".json")
								? `importing ${name} needs the attribute with { type: "json" }`
								: `unsupported import specifier ${name}`,
			);
			return;
		}
		const existing = imports.findIndex(
			(record) =>
				!record.resolveOnly && record.specifier === specifier && record.phase === phase,
		);
		if (existing === -1) {
			loaded?.namespaces.set(requestKey(specifier, phase === "defer"), moduleCells++);
			imports.push({
				specifier,
				line: statement.source?.loc?.start.line ?? 0,
				column: (statement.source?.loc?.start.column ?? 0) + 1,
				names,
				...(namespace ? { namespace } : {}),
				...(dynamic ? { dynamic, dynamicOnly: true } : {}),
				...(phase === undefined ? {} : { phase }),
			});
		} else {
			const { dynamicOnly, ...record } = imports[existing]!;
			imports[existing] = {
				...record,
				...(namespace ? { namespace } : {}),
				...(dynamic ? { dynamic, dynamicOnly } : {}),
				names: [...record.names, ...names],
			};
		}
	}

	/**
	 * A script's top-level lexical declarations get cells, which the global
	 * declarative record refers to once the body instantiates them. Its var and
	 * function declarations bind nothing here: they are global object properties,
	 * which every reference reaches as a free identifier.
	 */
	function scriptBindings(): ScriptDeclarations {
		const lexical: Array<ScriptDeclarations["lexical"][number]> = [];
		for (const statement of evalCode ? [] : body)
			for (const name of lexicalNames(statement)) {
				const constant =
					statement.type === "VariableDeclaration" && statement.kind !== "let";
				const slot = moduleCells++;
				scope.set(name, {
					kind: "state",
					slot,
					hoisted: false,
					mutable: !constant,
					settled: constant,
				});
				lexical.push({ name, slot, constant });
			}
		const functionNames = evalCode
			? body.flatMap((statement) => declaredFunction(statement)?.id?.name ?? [])
			: functions.map(({ node }) => node.id!.name);
		const declared = new Set(functionNames);
		const vars: Array<string> = [];
		walkSyntax(
			body,
			(node) => {
				if (node.type !== "VariableDeclaration" || node.kind !== "var") return;
				for (const declarator of node.declarations)
					for (const name of boundNames(declarator.id))
						if (!declared.has(name)) {
							declared.add(name);
							vars.push(name);
						}
			},
			true,
		);
		const blockVars = new Map<string, number>();
		const blockFunctions = new Map<ESTree.FunctionDeclaration, number | undefined>();
		if (!strict)
			for (const node of annexBFunctions(body, new Set())) {
				const name = node.id!.name;
				let slot = blockVars.get(name);
				if (slot === undefined && !declared.has(name))
					blockVars.set(name, (slot = evalCode ? blockVars.size : moduleCells++));
				blockFunctions.set(node, slot);
			}
		return {
			lexical,
			functions: functionNames,
			vars,
			blockVars: Array.from(blockVars, ([name, slot]) => ({ name, slot })),
			blockFunctions,
		};
	}

	function rejectEvalEarlyErrors(declarations: ScriptDeclarations | undefined): void {
		if (evalLayout?.classInitializer)
			traverseEstree(program, (node, { parent }) => {
				if (node.type === "FunctionDeclaration" || node.type === "FunctionExpression")
					return false;
				if (node.type !== "Identifier" || node.name !== "arguments") return;
				if (
					parent?.type === "MemberExpression" &&
					!parent.computed &&
					parent.property === node
				)
					return;
				if (
					(parent?.type === "Property" ||
						parent?.type === "MethodDefinition" ||
						parent?.type === "PropertyDefinition") &&
					!parent.computed &&
					parent.key === node &&
					!(parent.type === "Property" && parent.shorthand)
				)
					return;
				if (parent?.type === "LabeledStatement" && parent.label === node) return;
				if (parent?.type === "BreakStatement" || parent?.type === "ContinueStatement")
					return;
				reject(node, "'arguments' is not allowed in a class initializer", {
					phase: "parse",
					name: "SyntaxError",
				});
			});
		if (evalLayout && declarations) {
			const blocked = evalLexicalConflicts(evalLayout);
			for (const name of [...declarations.functions, ...declarations.vars])
				if (blocked.has(name))
					reject(program, `Identifier '${name}' has already been declared`, {
						phase: "parse",
						name: "SyntaxError",
					});
		}
	}

	/**
	 * Collects the names of a declaration, and apart from those of its other declarators the
	 * ones that code runs for or keeps in the value of each.
	 */
	function collectDeclarators(declaration: ESTree.VariableDeclaration): void {
		const all = new Set<string>();
		const { declarations: declarators } = declaration;
		for (const declarator of declarators) {
			const names = new Set<string>();
			const { id, init } = declarator;
			const inValue = collectNames(init, names, writes, closureFree);
			for (const name of names) all.add(name);
			const inPattern = collectNames(id, all, writes, closureFree);
			if (!inValue && !inPattern) closureFree.add(declarator);
			if (id.type !== "Identifier") collectNames(codeInPattern(id), names);
			valueNames.set(declarator, names);
		}
		if (declarators.every((declarator) => closureFree.has(declarator)))
			closureFree.add(declaration);
		namesOf.set(declaration, all);
	}

	function singleNames(): Set<string> {
		const names = new Set<string>();
		const others = new Set<string>();
		const declare = (name: string) => (names.has(name) ? others : names).add(name);
		for (const declaration of declarations) {
			if (
				(declaration.type === "FunctionDeclaration" ||
					declaration.type === "ClassDeclaration") &&
				declaration.id
			)
				declare(declaration.id.name);
			else if (declaration.type === "VariableDeclaration")
				for (const { id, init } of declaration.declarations)
					for (const name of boundNames(id)) {
						declare(name);
						if (init === null) others.add(name);
					}
			else if (declaration.type !== "ExpressionStatement")
				walkSyntax(
					declaration,
					(node) => {
						if (node.type !== "VariableDeclaration" || node.kind !== "var") return;
						for (const { id } of node.declarations)
							for (const name of boundNames(id)) others.add(name);
					},
					true,
				);
		}
		for (const name of names) if (others.has(name) || isWritten(name)) names.delete(name);
		return names;
	}

	/** Turns the declarators of a `var` or `let` that nothing can tell from a `const` into one. */
	function withConstants(statement: (typeof statements)[number]): typeof statements {
		const declared = declarationOf(statement);
		if (
			declared?.type !== "VariableDeclaration" ||
			(declared.kind !== "var" && declared.kind !== "let")
		)
			return [statement];
		const isConstant = ({ id }: ESTree.VariableDeclarator) =>
			boundNames(id).every(isFilled);
		const parts = splitDeclaration(statement, isConstant);
		for (const part of parts) {
			const declaration = declarationOf(part) as ESTree.VariableDeclaration;
			if (declaration.declarations.every(isConstant)) declaration.kind = "const";
		}
		return parts;
	}

	/** Splits a declaration at each declarator for which the answer isn't that of the one before. */
	function splitDeclaration(
		statement: (typeof statements)[number],
		holds: (declarator: ESTree.VariableDeclarator) => boolean,
	): typeof statements {
		// What an `export` holds is a single declaration.
		if (statement.type !== "VariableDeclaration" || statement.declarations.length === 1)
			return [statement];
		const parts: Array<Array<ESTree.VariableDeclarator>> = [];
		let last: boolean | undefined;
		for (const declarator of statement.declarations) {
			const answer = holds(declarator);
			if (answer === last) parts.at(-1)!.push(declarator);
			else parts.push([declarator]);
			last = answer;
		}
		if (parts.length === 1) return [statement];
		return parts.map((declarations, index) => {
			const [first] = declarations;
			const part: ESTree.VariableDeclaration = {
				...statement,
				declarations,
				...(index === 0 ? {} : { start: first!.start, loc: first!.loc }),
				end: declarations.at(-1)!.end,
			};
			const names = new Set<string>();
			for (const declarator of declarations) {
				for (const name of valueNames.get(declarator)!) names.add(name);
				for (const name of boundNames(declarator.id)) names.add(name);
			}
			namesOf.set(part, names);
			if (declarations.every((declarator) => closureFree.has(declarator)))
				closureFree.add(part);
			return part;
		});
	}

	/**
	 * Takes out the declarators that only give a second name to a value that never changes,
	 * as in `const Kind = SyntaxKind`. Whether any part of the statement is left.
	 */
	function withoutSecondNames(statement: (typeof statements)[number]): boolean {
		const declaration = declarationOf(statement);
		if (declaration?.type !== "VariableDeclaration" || declaration.kind !== "const")
			return true;
		const own = declaration.declarations.filter(({ id, init }) => {
			if (id.type !== "Identifier" || init?.type !== "Identifier") return true;
			if (!isFilled(id.name) || !isFilled(init.name)) return true;
			// A constant is known by its own name, and its readers take the value of either.
			if (isConstantName(init.name)) return true;
			sameAs.set(id.name, sameAs.get(init.name) ?? init.name);
			return false;
		});
		if (own.length === declaration.declarations.length) return true;
		if (own.length === 0) return false;
		declaration.declarations = own;
		collectDeclarators(declaration);
		return true;
	}

	/** The `Type` bits of the values of the names that have one, from how each is written. */
	function kindsOfNames(): Map<string, number> {
		const kinds = new Map<string, number>();
		const kindsOf = (name: string) =>
			kinds.get(name) ??
			(scope.has(name) || !Object.hasOwn(IMMUTABLE_GLOBALS, name)
				? ANY
				: name === "undefined"
					? Type.undefined
					: Type.number);
		const isBuiltin = (name: string) => !options.mutablePrimordials && !scope.has(name);
		for (const declaration of declarations)
			if (declaration.type === "ClassDeclaration" && declaration.id)
				kinds.set(declaration.id.name, Type.object);
			else if (declaration.type === "VariableDeclaration")
				for (const { id, init } of declaration.declarations)
					if (id.type === "Identifier" && init !== null && single.has(id.name))
						kinds.set(id.name, kindsGiven(init, kindsOf, isBuiltin));
		return kinds;
	}

	function shareModuleState(): void {
		const kinds = kindsOfNames();
		const cell = (
			name: string,
			facts: Pick<ModuleCell, "hoisted" | "mutable"> & { readonly settled: boolean },
		): ModuleCell => {
			const known = kinds.get(name) ?? ANY;
			return {
				kind: "state",
				slot: moduleCells++,
				...facts,
				...(isFilled(name) ? { filled: true } : {}),
				...(known === ANY || !single.has(name) ? {} : { kinds: known }),
			};
		};
		const settled = (name: string) => !moduleEval && !isWritten(name);
		const mentioned = new Set(exportedLocals.values());
		for (const { node } of functions)
			for (const name of namesOf.get(node)!) mentioned.add(name);
		for (const { node } of functionDeclarators) collectNames(node.init, mentioned);
		for (const name of capturedInBody) mentioned.add(name);
		for (const original of sameAs.values()) mentioned.add(original);
		for (const [name, original] of tableOf)
			if (name !== original) mentioned.add(original);
		for (const statement of body) {
			walkSyntax(
				statement,
				(node) => {
					if (node.type !== "VariableDeclaration" || node.kind !== "var") return;
					for (const declarator of node.declarations)
						for (const name of boundNames(declarator.id)) {
							if (scope.get(name)?.kind !== "state")
								scope.set(
									name,
									cell(name, {
										hoisted: true,
										mutable: true,
										settled: !moduleEval && !nestedWrites.has(name),
									}),
								);
						}
				},
				true,
			);
			if (
				statement.type === "ClassDeclaration" &&
				statement.id &&
				(mentioned.has(statement.id.name) || moduleEval)
			)
				scope.set(
					statement.id.name,
					cell(statement.id.name, {
						hoisted: false,
						mutable: true,
						settled: settled(statement.id.name),
					}),
				);
			if (statement.type !== "VariableDeclaration" || statement.kind === "var") continue;
			for (const declarator of statement.declarations) {
				for (const name of boundNames(declarator.id)) {
					const binding = scope.get(name);
					const late =
						binding?.kind === "module-lexical" ||
						((binding?.kind === "constant" || binding?.kind === "function") &&
							!binding.early);
					const optionalFact =
						maybeEarly && (binding?.kind === "constant" || binding?.kind === "function");
					if (!optionalFact && !(late && (mentioned.has(name) || moduleEval))) continue;
					scope.set(name, {
						...cell(name, {
							hoisted: false,
							mutable: statement.kind === "let",
							settled: statement.kind !== "let" || settled(name),
						}),
						...(binding?.kind === "function" ? { family: binding.family } : {}),
					});
				}
			}
		}
	}

	function collectFunction(node: ESTree.FunctionDeclaration, exported: boolean): void {
		if (evalCode) body.push(node);
		else functions.push({ node, exported });
	}

	function collectDeclaration(
		declaration: ESTree.VariableDeclaration,
		exported: boolean,
	): void {
		if (isStaticDeclaration(declaration)) {
			for (const declarator of declaration.declarations) {
				if (isFunctionDeclarator(declaration, declarator))
					functionDeclarators.push({ node: declarator, exported });
				else
					constantDeclarators.push({ node: declarator as ConstantDeclarator, exported });
			}
			// The entry body still evaluates them, so its own reads stay local.
			if (role === "entry" || maybeEarly || (declaration.start ?? 0) >= firstEffect)
				body.push(declaration);
			return;
		}
		body.push(declaration);
	}

	/**
	 * The constant expression of an initializer, or undefined when it is not one.
	 * `isConstant` says which same-module names are constants so far.
	 */
	function constantExpression(
		node: ESTree.Expression,
		isConstant: (name: string) => boolean,
	): ConstantExpression | undefined {
		switch (node.type) {
			case "Literal":
				if (
					typeof node.value === "number" ||
					typeof node.value === "boolean" ||
					isNullLiteral(node) ||
					(typeof node.value === "string" && node.value.isWellFormed())
				)
					return { kind: "literal", value: encodeConstant(node.value as ConstantValue) };
				return undefined;
			case "TemplateLiteral": {
				const text = node.quasis[0]?.value.cooked;
				return node.expressions.length === 0 &&
					typeof text === "string" &&
					text.isWellFormed()
					? { kind: "literal", value: encodeConstant(text) }
					: undefined;
			}
			case "Identifier": {
				const binding = scope.get(node.name);
				if (binding?.kind === "import")
					return { kind: "read", specifier: binding.specifier, name: binding.imported };
				if (isConstant(node.name))
					return { kind: "read", specifier: null, name: node.name };
				if (binding === undefined && Object.hasOwn(IMMUTABLE_GLOBALS, node.name))
					return { kind: "literal", value: encodeConstant(IMMUTABLE_GLOBALS[node.name]) };
				return undefined;
			}
			case "UnaryExpression": {
				if (
					node.operator !== "-" &&
					node.operator !== "+" &&
					node.operator !== "!" &&
					node.operator !== "~"
				)
					return undefined;
				const argument = constantExpression(node.argument, isConstant);
				return argument && { kind: "unary", operator: node.operator, argument };
			}
			case "BinaryExpression": {
				if (
					!Object.hasOwn(BINARY_OPERATORS, node.operator) ||
					node.left.type === "PrivateIdentifier"
				)
					return undefined;
				const left = constantExpression(node.left, isConstant);
				const right = constantExpression(node.right, isConstant);
				return left && right && { kind: "binary", operator: node.operator, left, right };
			}
			case "ConditionalExpression": {
				const test = constantExpression(node.test, isConstant);
				const then = constantExpression(node.consequent, isConstant);
				const otherwise = constantExpression(node.alternate, isConstant);
				return (
					test && then && otherwise && { kind: "conditional", test, then, otherwise }
				);
			}
			default:
				return undefined;
		}
	}

	/**
	 * The constant objects of a module whose code is all known. The built-ins are locked in
	 * such a program, so what an object inherits runs no code that could change it.
	 */
	function constantObjects(): Array<ConstantObject> {
		const objects: Array<ConstantObject> = [];
		if (
			script ||
			runtimeSource ||
			moduleEval ||
			commonJS ||
			options.mutablePrimordials ||
			options.sourceBuiltin !== undefined
		)
			return objects;
		let firstRun: number | undefined;
		for (const { id: pattern, init, start = 0 } of [...candidates, ...tables]) {
			const binding = scope.get(pattern.name);
			if (binding?.kind !== "state" || constantNames.has(pattern.name)) continue;
			const isFrozen = freezes(init);
			const literal = isFrozen ? init.arguments[0] : init;
			if (literal?.type !== "ObjectExpression") continue;
			const fields = constantFields(literal);
			if (fields === undefined || fields.size === 0) continue;
			firstRun ??=
				statements.find((statement) => {
					const declaration = declarationOf(statement);
					return (
						statement.type !== "ImportDeclaration" &&
						statement.type !== "ExportAllDeclaration" &&
						declaration !== null &&
						declaration.type !== "FunctionDeclaration" &&
						!(
							declaration.type === "VariableDeclaration" &&
							declaration.declarations.every(
								({ id: target, init: value }) =>
									target.type === "Identifier" && (value === null || runsNoCode(value)),
							)
						)
					);
				})?.start ?? Number.POSITIVE_INFINITY;
			objects.push({
				name: pattern.name,
				slot: binding.slot,
				early: start < firstRun,
				...(isFrozen ? { frozen: true } : {}),
				...(literal.properties.some(isIndexed) ? { table: true } : {}),
				...(lateTables.has(pattern.name) ? { late: true } : {}),
				fields: [...fields],
			});
		}
		return objects;
	}

	function freezes(node: ESTree.Expression): node is ESTree.CallExpression {
		return (
			node.type === "CallExpression" &&
			node.arguments.length === 1 &&
			node.callee.type === "MemberExpression" &&
			staticKey(node.callee) === "freeze" &&
			node.callee.object.type === "Identifier" &&
			node.callee.object.name === "Object" &&
			!scope.has("Object")
		);
	}

	/** The properties of a literal that can be constants, unless it has any but plain ones. */
	function constantFields(
		literal: ESTree.ObjectExpression,
	): Map<string, ConstantExpression> | undefined {
		const fields = new Map<string, ConstantExpression>();
		for (const property of literal.properties) {
			if (property.type !== "Property" || property.kind !== "init") return undefined;
			if (property.computed) return undefined;
			const name = staticKey(property);
			// A number, which only a computed read names.
			if (name === undefined) continue;
			if (name === "__proto__" || CALLED_WITH_OBJECT.has(name)) return undefined;
			const value = constantExpression(
				property.value as ESTree.Expression,
				isConstantName,
			);
			// Of two properties with one name, the last one counts.
			if (value === undefined) fields.delete(name);
			else fields.set(name, value);
		}
		return fields;
	}

	/** Whether evaluating an initializer gives a value or throws, but calls nothing. */
	function runsNoCode(node: ESTree.Node): boolean {
		switch (node.type) {
			case "ArrowFunctionExpression":
			case "FunctionExpression":
			case "Literal":
				return true;
			case "Identifier":
				return scope.has(node.name) || Object.hasOwn(IMMUTABLE_GLOBALS, node.name);
			case "ArrayExpression":
				return node.elements.every(
					(element) =>
						element === null || (element.type !== "SpreadElement" && runsNoCode(element)),
				);
			case "ObjectExpression":
				return node.properties.every(
					(property) =>
						property.type === "Property" &&
						!property.computed &&
						runsNoCode(property.value),
				);
			case "CallExpression":
				return freezes(node) && runsNoCode(node.arguments[0]!);
			default: {
				const value = constantExpression(node as ESTree.Expression, isConstantName);
				return value !== undefined && isPrimitive(value);
			}
		}
	}

	/** Whether nothing in an expression can be an object of another module, which converts itself. */
	function isPrimitive(value: ConstantExpression): boolean {
		switch (value.kind) {
			case "literal":
				return true;
			case "read":
				return value.specifier === null && primitiveNames().has(value.name);
			case "unary":
				return isPrimitive(value.argument);
			case "binary":
				return isPrimitive(value.left) && isPrimitive(value.right);
			case "conditional":
				return [value.test, value.then, value.otherwise].every(isPrimitive);
		}
	}

	/** The constants of the module that follow from its own literals. */
	function primitiveNames(): ReadonlySet<string> {
		if (primitives !== undefined) return primitives;
		primitives = new Set();
		// A constant only reads those before it.
		for (const { id: target, init } of candidates) {
			const value = constantNames.has(target.name)
				? constantExpression(init, isConstantName)
				: undefined;
			if (value !== undefined && isPrimitive(value)) primitives.add(target.name);
		}
		return primitives;
	}

	function summarize(
		ir: FamilyIr,
		exported: boolean,
		owner: string | null,
		declaration: string,
		positions: PositionTable,
		calls: FamilyCalls | undefined,
		callSites: CallSites,
		left: OptionalWork,
		objects: ObjectUses,
	): LoweredSummary {
		const consumes: Array<{ specifier: string; imported: string }> = [];
		const reads: Array<FamilySummary["reads"][number]> = [];
		const closures: Array<string> = [];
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
			if (op === Op.Call) {
				const callee = ir.callees[a]!;
				if (callee.kind === "import" && first(`call ${a}`))
					consumes.push({ specifier: callee.specifier, imported: callee.imported });
			} else if (op === Op.CallValue && ir.op[a] === Op.ConstantRead) {
				const ref = ir.constantRefs[ir.a[a]!]!;
				if (
					ref.specifier !== null &&
					!ref.namespace &&
					!ref.dynamic &&
					first(`call-read ${ir.a[a]}`)
				)
					consumes.push({ specifier: ref.specifier, imported: ref.name });
			} else if (op === Op.ConstantRead && first(`read ${a}`)) {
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
				options.digest?.(
					codeInputs(
						ir,
						positions,
						callSites,
						left,
						ir.kind === "module" ? moduleCells : 0,
					),
				) ?? "",
			declaration,
			consumes,
			reads,
			...memberReads(ir, lateTables),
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
}

/** `FamilySummary.members` of a body, with `late` the other cells that can hold a constant object. */
function memberReads(
	ir: FamilyIr,
	late: ReadonlySet<string>,
): Pick<FamilySummary, "members"> {
	const found = new Map<
		string,
		{
			readonly specifier: string | null;
			readonly name: string;
			readonly fields: Set<string>;
		}
	>();
	for (let index = 0; index < ir.length; index++) {
		if (ir.op[index] !== Op.GetNamed) continue;
		const object = ir.a[index]!;
		let specifier: string | null = null;
		let name: string;
		if (ir.op[object] === Op.ConstantRead) {
			const ref = ir.constantRefs[ir.a[object]!]!;
			if (ref.specifier === null || ref.namespace || ref.dynamic) continue;
			({ specifier, name } = ref);
		} else if (ir.op[object] === Op.ModuleRead) {
			name = ir.names[ir.b[object]!]!;
			if (!isDeclaredCell(ir.c[object]!) && !late.has(name)) continue;
		} else continue;
		const key = `${specifier ?? ""}\t${name}`;
		let reads = found.get(key);
		if (reads === undefined)
			found.set(key, (reads = { specifier, name, fields: new Set() }));
		reads.fields.add(ir.names[ir.b[index]!]!);
	}
	if (found.size === 0) return {};
	return {
		members: [...found.values()].map(({ specifier, name, fields }) => ({
			specifier,
			name,
			fields: [...fields].sort(),
		})),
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

/** The parameters of Node's CommonJS wrapper, which a top-level lexical declaration cannot repeat. */
const COMMONJS_WRAPPER_PARAMETERS = new Set(Object.keys(CommonJSParameter));

/**
 * Whether Node's syntax detection runs a module whose package sets no `type` as an
 * ES module: compiling it as CommonJS fails on syntax that only a module accepts,
 * and it parses as a module. That syntax is an import or export declaration,
 * `import.meta`, top-level `await`, or a top-level lexical declaration of a
 * CommonJS wrapper parameter. A file that fails both ways but has a module's own syntax
 * is reported as the module it was meant to be, as Node reports it.
 */
export function detectsModuleSyntax(
	input: string,
	erase?: () => string,
	frontend?: FrontendProfile,
): boolean {
	// Every module-only form spells one of these words, so most CommonJS skips both parses.
	frontend?.screen("goal-keyword-screen", input);
	if (!/\b(?:import|export|await)\b/.test(input)) {
		frontend?.screen("goal-wrapper-binding-screen", input);
		if (
			!/\b(?:let|const|class)\b[^;=]*?\b(?:exports|require|module|__filename|__dirname)\b/.test(
				input,
			)
		)
			return false;
	}
	let text: string;
	try {
		text = erase?.() ?? input;
	} catch {
		// Compiling the module reports the TypeScript it cannot strip.
		return false;
	}
	const moduleOptions = { lexical: true, features: IMPORT_PHASE_FEATURES };
	const scriptOptions = { ...moduleOptions, webcompat: true, globalReturn: true };
	let moduleOnly = false;
	try {
		const script = runGrammar(
			frontend,
			"goal-detection-script",
			"commonjs",
			text,
			parseScript,
			scriptOptions,
		);
		if (!script.body.some(redeclaresWrapperParameter)) return false;
	} catch (error) {
		if (!isParseError(error)) throw error;
		moduleOnly = /with the module goal$|outside a module$/.test(error.description);
	}
	try {
		runGrammar(
			frontend,
			"goal-detection-module",
			"module",
			text,
			parseModule,
			moduleOptions,
		);
		return true;
	} catch (error) {
		if (!isParseError(error)) throw error;
		return moduleOnly;
	}
}

function redeclaresWrapperParameter(statement: ESTree.Program["body"][number]): boolean {
	if (statement.type === "ClassDeclaration")
		return COMMONJS_WRAPPER_PARAMETERS.has(statement.id?.name ?? "");
	return (
		statement.type === "VariableDeclaration" &&
		statement.kind !== "var" &&
		statement.declarations.some((declarator) =>
			boundNames(declarator.id).some((name) => COMMONJS_WRAPPER_PARAMETERS.has(name)),
		)
	);
}

function stripTypes(id: string, text: string, frontend?: FrontendProfile): string {
	try {
		return stripCompactTypes(text, id, frontend);
	} catch (error) {
		if (!(error instanceof TypeScriptStripError)) throw error;
		const { line, column } = locate(lineStarts(text), error.offset);
		throw new CompileError([
			{
				file: id,
				line,
				column: column + 1,
				message: error.unsupported
					? `unsupported TypeScript syntax: ${error.message}`
					: `syntax error: ${error.message}`,
			},
		]);
	}
}

/** Meriyah's description of an early error in `text` in the words V8 uses, where they differ. */
export function nodeSyntaxMessage(
	{ description, start, end }: ParseError,
	text: string,
): string {
	if (description === "Unterminated regular expression") {
		// Meriyah also says this of a complete literal that the host's `RegExp` refuses,
		// whose own words have the reason.
		const [, pattern, flags] = /^\/(.*)\/(\w*)$/s.exec(text.slice(start, end)) ?? [];
		if (pattern === undefined) return "Invalid regular expression: missing /";
		try {
			new RegExp(pattern, flags);
		} catch (error) {
			return (error as Error).message;
		}
	}
	const redeclared =
		/^Duplicate binding '(.*)'$/.exec(description) ??
		/^'(.*)' shadowed a catch clause binding$/.exec(description) ??
		/^'(.*)' has already been declared$/.exec(description);
	if (redeclared) return `Identifier '${redeclared[1]}' has already been declared`;
	const exported = /^Cannot export a duplicate name '(.*)'$/.exec(description);
	if (exported) return `Duplicate export of '${exported[1]}'`;
	return description;
}

/**
 * The offset of the next token at or after `from`, past whitespace, comments and,
 * when `parens` is set, the closing parentheses of a parenthesized operand. It must
 * be `token`, unless that is empty. Lowering places operators, element accesses and
 * calls there, where V8 does.
 */
function tokenAt(text: string, from: number, token: string, parens: boolean): number {
	let at = from;
	while (at < text.length) {
		const code = text.charCodeAt(at);
		if (code === 0x2f && text.charCodeAt(at + 1) === 0x2f) {
			at += 2;
			while (at < text.length && !isLineTerminator(text.charCodeAt(at))) at++;
		} else if (code === 0x2f && text.charCodeAt(at + 1) === 0x2a) {
			const end = text.indexOf("*/", at + 2);
			at = end < 0 ? text.length : end + 2;
		} else if ((parens && code === 0x29) || /\s/.test(text[at]!)) at++;
		else break;
	}
	if (!text.startsWith(token, at))
		throw new Error(
			`expected \`${token}\` at offset ${at}, found ${JSON.stringify(text.slice(at, at + 8))}`,
		);
	return at;
}

function isLineTerminator(code: number): boolean {
	return code === 0x0a || code === 0x0d || code === 0x2028 || code === 0x2029;
}

/** Where each line of `text` starts, by ECMAScript's line terminators, as V8 counts lines. */
function lineStarts(text: string): Int32Array {
	const starts = [0];
	const { length } = text;
	for (let at = 0; at < length; at++) {
		const code = text.charCodeAt(at);
		if ((code > 0x0d && code < 0x2028) || !isLineTerminator(code)) continue;
		if (code === 0x0d && text.charCodeAt(at + 1) === 0x0a) at++;
		starts.push(at + 1);
	}
	return Int32Array.from(starts);
}

/** The 1-based line and 0-based UTF-16 column of a source offset. */
function locate(starts: Int32Array, offset: number): SourceOrigin {
	let low = 0;
	let high = starts.length;
	while (high - low > 1) {
		const middle = (low + high) >>> 1;
		if (starts[middle]! <= offset) low = middle;
		else high = middle;
	}
	return { line: low + 1, column: offset - starts[low]! };
}

function exportName(node: ESTree.Identifier | ESTree.Literal): string {
	return node.type === "Identifier" ? node.name : String(node.value);
}

/** The value of `name` in an object literal that has no other property. */
function onlyProperty(
	node: ESTree.Expression | undefined,
	name: string,
): ESTree.Expression | undefined {
	if (node?.type !== "ObjectExpression" || node.properties.length !== 1) return undefined;
	const property = node.properties[0]!;
	return property.type === "Property" &&
		property.kind === "init" &&
		!property.computed &&
		exportName(property.key as ESTree.PropertyName) === name
		? (property.value as ESTree.Expression)
		: undefined;
}

const JSON_SPACE = /[\t\n\r ]*/y;
const JSON_TOKEN =
	/([{}[\],:])|("[ !#-[\]-\uFFFF]*(?:\\(?:["\\/bfnrt]|u[\dA-Fa-f]{4})[ !#-[\]-\uFFFF]*)*")|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[Ee][+-]?\d+)?|true|false|null/y;

/**
 * Where the first token starts that keeps `text` from being JSON, if any. `JSON.parse`
 * decides whether it is, but engines word its error differently and only some of them
 * give a position.
 */
function jsonErrorOffset(text: string): number | undefined {
	try {
		runGrammar(syntaxProfile, "json-validation", "json", text, JSON.parse, undefined);
		return undefined;
	} catch {
		return runGrammar(
			syntaxProfile,
			"json-diagnostic",
			"json",
			text,
			invalidJsonOffset,
			undefined,
		);
	}
}

function invalidJsonOffset(text: string): number {
	const closers: Array<string> = [];
	let expected: "value" | "element" | "key" | "member" | "colon" | "separator" = "value";
	for (let offset = 0; ;) {
		JSON_SPACE.lastIndex = offset;
		JSON_SPACE.test(text);
		offset = JSON_TOKEN.lastIndex = JSON_SPACE.lastIndex;
		const [token, mark, string] = JSON_TOKEN.exec(text) ?? [];
		if (token === undefined) return offset;
		const closes =
			mark !== undefined &&
			mark === closers.at(-1) &&
			(expected === "separator" || expected === "element" || expected === "member");
		if (closes) {
			closers.pop();
			expected = "separator";
		} else if (expected === "value" || expected === "element") {
			if (mark === "{" || mark === "[") {
				closers.push(mark === "{" ? "}" : "]");
				expected = mark === "{" ? "member" : "element";
			} else if (mark === undefined) expected = "separator";
			else return offset;
		} else if (expected === "key" || expected === "member") {
			if (string === undefined) return offset;
			expected = "colon";
		} else if (expected === "colon") {
			if (mark !== ":") return offset;
			expected = "value";
		} else {
			if (mark !== "," || closers.length === 0) return offset;
			expected = closers.at(-1) === "}" ? "key" : "value";
		}
		offset += token.length;
	}
}

/**
 * Script declaration instantiation chooses the last declaration of each function. A
 * labelled one declares as a plain one does, and no `break` can target its label.
 */
function effectiveScriptBody(body: ESTree.Program["body"]): ESTree.Program["body"] {
	const functions = new Map<string, ESTree.FunctionDeclaration>();
	for (const statement of body) {
		const declared = declaredFunction(statement);
		if (declared) functions.set(declared.id!.name, declared);
	}
	return body.flatMap((statement) => {
		const declared = declaredFunction(statement);
		if (declared === undefined) return [statement];
		return functions.get(declared.id!.name) === declared ? [declared] : [];
	});
}

// A loader can run inside a lazy CommonJS wrapper, so its builtin needs a
// module record that can evaluate independently of the importer's own startup.
function recordSourceBuiltinLoad(
	node: ESTree.StringLiteral,
	specifier: string,
	imports: Array<ImportRecord>,
): boolean {
	if (sourceNodeModule(specifier) === undefined) return false;
	const canonical = canonicalHostSpecifier(specifier);
	const index = imports.findIndex(
		(record) =>
			!record.resolveOnly && record.specifier === canonical && record.phase === undefined,
	);
	if (index < 0)
		imports.push({
			specifier: canonical,
			line: node.loc?.start.line ?? 0,
			column: (node.loc?.start.column ?? 0) + 1,
			names: [],
			dynamic: true,
			dynamicOnly: true,
		});
	else imports[index] = { ...imports[index]!, dynamic: true };
	return true;
}

const ESCAPE =
	/\\(?:u\{([\da-f]+)\}|u([\da-f]{4})|x([\da-f]{2})|([0-3]?[0-7]{1,2})|(\r\n|[^]))/giu;

function screenIncludes(
	frontend: FrontendProfile | undefined,
	cause: string,
	text: string,
	needle: string,
): boolean {
	frontend?.screen(cause, text);
	return text.includes(needle);
}

/** The `words` that names or string literals in `text` may spell, also through escapes. */
export function spelledIn(
	text: string,
	words: Iterable<string>,
	frontend: FrontendProfile | undefined,
	cause: string,
): ReadonlySet<string> {
	const found = new Set<string>();
	const missing = [...words].filter((word) => {
		frontend?.screen(cause, text);
		if (!text.includes(word)) return true;
		found.add(word);
		return false;
	});
	if (missing.length === 0) return found;
	frontend?.screen(cause, text);
	if (!text.includes("\\")) return found;
	frontend?.screen("escape-decode", text);
	const decoded = text.replace(
		ESCAPE,
		(
			_,
			braced: string | undefined,
			unicode: string | undefined,
			hex: string | undefined,
			octal: string | undefined,
			other: string,
		) => {
			const digits = braced ?? unicode ?? hex;
			if (digits === undefined && octal === undefined)
				return isLineTerminator(other.charCodeAt(0)) ? "" : other;
			const code = digits === undefined ? parseInt(octal!, 8) : parseInt(digits, 16);
			// A tagged template may hold an escape that is no code point.
			return code <= 0x10ffff ? String.fromCodePoint(code) : "";
		},
	);
	for (const word of missing) {
		frontend?.screen(cause, decoded);
		if (decoded.includes(word)) found.add(word);
	}
	return found;
}

/** A value that loads modules at run time, or an object or promise that leads to one. */
type LoaderValue =
	| { readonly kind: "factory" }
	| { readonly kind: "holder" }
	/** `Module.prototype`, whose `constructor` is `Module`. */
	| { readonly kind: "prototype" }
	/** `base` is known only for the calls in `createdRequireSites`. */
	| { readonly kind: "require"; readonly base: string | undefined }
	/** A function that passes its parameter at index `request` to a loader of that base. */
	| { readonly kind: "forwarder"; readonly base: string; readonly request: number }
	| { readonly kind: "lookup" }
	| { readonly kind: "process" }
	| { readonly kind: "global" }
	| { readonly kind: "promise"; readonly value: LoaderValue };

const FACTORY: LoaderValue = { kind: "factory" };
const HOLDER: LoaderValue = { kind: "holder" };
const PROTOTYPE: LoaderValue = { kind: "prototype" };
const LOOKUP: LoaderValue = { kind: "lookup" };
const PROCESS: LoaderValue = { kind: "process" };
const GLOBAL: LoaderValue = { kind: "global" };
/** Properties that hold a loader on whatever object they are read from. */
const LOADER_NAMES = new Map<string, LoaderValue>([
	["createRequire", FACTORY],
	["getBuiltinModule", LOOKUP],
]);
/** Host exports that load modules or hold a loader, by slot. */
const HOST_LOADERS = new Map<number, LoaderValue>(
	(
		[
			["node:module", "createRequire", FACTORY],
			["node:module", "Module", HOLDER],
			["node:module", "default", HOLDER],
			["node:module", NODE_HOST_NAMESPACE, HOLDER],
			["node:process", "getBuiltinModule", LOOKUP],
			["node:process", "default", PROCESS],
			["node:process", NODE_HOST_NAMESPACE, PROCESS],
		] as const
	).map(([specifier, name, value]) => [hostImportSlot(specifier, name), value]),
);
/** The values that lead to a loader through a property. */
const OBJECTS: ReadonlySet<LoaderValue["kind"]> = new Set([
	"holder",
	"prototype",
	"process",
	"global",
]);
/** Properties of a `createRequire` loader that hold data rather than another loader. */
const REQUIRE_DATA = new Set(["cache", "extensions", "main"]);

/** The key a member read names, or undefined when it is computed at run time. */
function staticKey(node: ESTree.MemberExpression | ESTree.Property): string | undefined {
	const key = node.type === "MemberExpression" ? node.property : node.key;
	if (!node.computed && key.type === "Identifier") return key.name;
	return key.type === "Literal" && typeof key.value === "string" ? key.value : undefined;
}

/**
 * Whether `parent` discards or only tests its operand `node`: it calls no code with
 * the value and passes it nowhere, so `typeof process.getBuiltinModule` links nothing.
 */
function testsOnly(parent: ESTree.Node, node: ESTree.Node): boolean {
	switch (parent.type) {
		case "ExpressionStatement":
			return true;
		case "SequenceExpression":
			return parent.expressions.at(-1) !== node;
		case "UnaryExpression":
			return ["typeof", "!", "void", "delete"].includes(parent.operator);
		case "BinaryExpression":
			return ["===", "!==", "==", "!="].includes(parent.operator);
		case "LogicalExpression":
			return parent.operator === "&&" && parent.left === node;
		case "IfStatement":
		case "ConditionalExpression":
		case "WhileStatement":
		case "DoWhileStatement":
		case "ForStatement":
			return parent.test === node;
		default:
			return false;
	}
}

/** Whether `parent` evaluates to its operand `node`, always or for some values. */
function yieldsOperand(parent: ESTree.Node, node: ESTree.Node): boolean {
	switch (parent.type) {
		case "ChainExpression":
			return true;
		case "SequenceExpression":
			return parent.expressions.at(-1) === node;
		case "ConditionalExpression":
			return parent.test !== node;
		case "LogicalExpression":
			return parent.right === node || parent.operator !== "&&";
		default:
			return false;
	}
}

/** Declarations whose names get values from calls, throws or imports, not only writes. */
const BOUND_BY_CODE: ReadonlySet<string> = new Set([
	"FunctionDeclaration",
	"FunctionExpression",
	"ArrowFunctionExpression",
	"ClassDeclaration",
	"ClassExpression",
	"CatchClause",
	"ImportSpecifier",
	"ImportDefaultSpecifier",
	"ImportNamespaceSpecifier",
]);

/** The loader that reading `key` from `value` gives, if it gives one. */
function loaderProperty(value: LoaderValue, key: string): LoaderValue | undefined {
	switch (value.kind) {
		case "holder":
			if (key === "createRequire") return FACTORY;
			if (key === "prototype") return PROTOTYPE;
			return key === "Module" || key === "default" ? HOLDER : undefined;
		case "prototype":
			return key === "constructor" ? HOLDER : undefined;
		case "process":
			return key === "getBuiltinModule"
				? LOOKUP
				: key === "default"
					? PROCESS
					: undefined;
		case "global":
			if (key === "process") return PROCESS;
			return key === "globalThis" || key === "global" ? GLOBAL : undefined;
		default:
			return undefined;
	}
}

interface LoaderAnalysis {
	readonly program: ESTree.Program;
	readonly scope: ReadonlyMap<string, ModuleBinding>;
	readonly imports: Array<ImportRecord>;
	readonly aliases: RequestAliases | undefined;
	/** Takes the `createRequire` calls whose base is known, with that base. */
	readonly sites: Map<ESTree.CallExpression, string> | undefined;
	/** A CommonJS module's free `require` returns the modules it names. */
	readonly commonJS: boolean;
	/** Whether the module requests `node:module` other than through a static import. */
	readonly followModules: boolean;
	/** The `LOADER_NAMES` that the module spells. */
	readonly names: ReadonlySet<string>;
	readonly onHostLoad: (specifier: string) => void;
	readonly onComputedLoad: (node: ESTree.Node) => void;
}

/**
 * Collects what the module loaders a module holds can request: the loaders
 * `createRequire` makes, and `process.getBuiltinModule`. A loader enters the module
 * through a static or dynamic import, a re-export, a lookup of `node:module` or, in
 * CommonJS, a `require` of it. From there it is followed through property reads,
 * calls, `await` and variables, and every use is classified alike. A direct call
 * with a literal links what the literal names, and a use that only tests the value
 * links nothing. Any other use hands the loader to code the compiler does not follow,
 * so like a computed request it links every source builtin: a loader passed to other
 * code, stored in anything but a variable, exported by any spelling, or called through
 * `call`, `apply` or `bind`. `valueOf` returns its receiver, so its result is followed.
 *
 * A property named `createRequire` or `getBuiltinModule` counts as the loader on any
 * object, since interop helpers, classes and other modules pass `node:module` and
 * `process` around. Following those objects themselves adds reads by a computed key.
 * That happens for `process` and the global object only in a module that names
 * `getBuiltinModule`, and handing them on links nothing.
 */
function collectLoaders({
	program,
	scope,
	imports,
	sites,
	aliases,
	commonJS,
	followModules,
	names,
	onHostLoad,
	onComputedLoad,
}: LoaderAnalysis): void {
	const followLookups = names.has("getBuiltinModule");
	const isFollowed = (value: LoaderValue | undefined): value is LoaderValue =>
		value !== undefined && (followLookups || (value !== LOOKUP && value !== PROCESS));
	/** What a load of the host module `specifier` returns, when it leads to a loader. */
	const hostModule = (specifier: string): LoaderValue | undefined => {
		const value = HOST_LOADERS.get(
			hostImportSlot(canonicalHostSpecifier(specifier), NODE_HOST_NAMESPACE),
		);
		return isFollowed(value) ? value : undefined;
	};
	const imported: Array<{ clause: ESTree.Node; name: string; value: LoaderValue }> = [];
	// A re-export hands a host loader on without naming a local binding.
	const reexported: Array<{ node: ESTree.Node; value: LoaderValue }> = [];
	const exported: Array<ESTree.VariableDeclarator> = [];
	for (const statement of program.body) {
		if (statement.type === "ImportDeclaration") {
			for (const clause of statement.specifiers) {
				const binding = scope.get(clause.local.name);
				const value =
					binding?.kind === "host" ? HOST_LOADERS.get(binding.slot) : undefined;
				if (isFollowed(value)) imported.push({ clause, name: clause.local.name, value });
			}
			continue;
		}
		if (
			statement.type === "ExportNamedDeclaration" &&
			statement.declaration?.type === "VariableDeclaration"
		)
			exported.push(...statement.declaration.declarations);
		if (
			(statement.type !== "ExportNamedDeclaration" &&
				statement.type !== "ExportAllDeclaration") ||
			!statement.source
		)
			continue;
		const specifier = canonicalHostSpecifier(String(statement.source.value));
		const reexport = (node: ESTree.Node, name: string) => {
			const value = HOST_LOADERS.get(hostImportSlot(specifier, name));
			if (value !== undefined) reexported.push({ node, value });
		};
		if (statement.type === "ExportNamedDeclaration")
			for (const clause of statement.specifiers)
				reexport(clause, exportName(clause.local));
		else if (statement.exported) reexport(statement, NODE_HOST_NAMESPACE);
		else
			for (const [slot, value] of HOST_LOADERS) {
				const { specifier: module, imported: name } = HOST_IMPORTS[slot]!;
				// `export *` passes on every named export, which leaves out the default.
				if (module === specifier && name !== "default" && name !== NODE_HOST_NAMESPACE) {
					reexported.push({ node: statement, value });
					break;
				}
			}
	}
	if (
		imported.length === 0 &&
		reexported.length === 0 &&
		names.size === 0 &&
		!followModules
	)
		return;
	const parents = new Map<ESTree.Node, ESTree.Node>();
	const references = new Map<string, Array<ESTree.Identifier>>();
	const dynamicImports: Array<ESTree.ImportExpression> = [];
	const named: Array<ESTree.MemberExpression | ESTree.Property> = [];
	traverseEstree(program, (node, { parent, key }) => {
		if (parent === null) return;
		parents.set(node, parent);
		// A pattern's property value is the name it binds, not a read of one.
		const binds =
			key === "value" &&
			parent.type === "Property" &&
			parents.get(parent)?.type === "ObjectPattern";
		if (node.type === "Identifier" && isReference(parent, key) && !binds) {
			const known = references.get(node.name);
			if (known === undefined) references.set(node.name, [node]);
			else known.push(node);
		} else if (node.type === "ImportExpression") dynamicImports.push(node);
		else if (
			names.size > 0 &&
			(node.type === "MemberExpression" ||
				(node.type === "Property" && parent.type === "ObjectPattern")) &&
			LOADER_NAMES.has(staticKey(node) ?? "")
		)
			named.push(node);
	});
	// Bundled code reuses a few short names in every function, so the references to a
	// name are resolved once and kept by the variable they belong to.
	const resolved = new Map<
		string,
		Map<ESTree.Node | undefined, Array<ESTree.Identifier>>
	>();
	const referencesTo = (name: string, declaration: ESTree.Node | undefined) => {
		let uses = resolved.get(name);
		if (uses === undefined) {
			uses = new Map();
			for (const node of references.get(name) ?? []) {
				const variable = variableAt(parents, node, name);
				const known = uses.get(variable);
				if (known === undefined) uses.set(variable, [node]);
				else known.push(node);
			}
			resolved.set(name, uses);
		}
		return uses.get(declaration) ?? [];
	};
	const exportedVariables = new Map<string, ESTree.Node | undefined>();
	for (const { id } of exported)
		for (const name of boundNames(id))
			exportedVariables.set(name, variableAt(parents, id, name));

	const literalRequest = (call: ESTree.CallExpression, at = 0) => {
		const request = call.arguments[at];
		return request?.type === "Literal" && typeof request.value === "string"
			? request
			: undefined;
	};
	const replaced = new Set<ESTree.Node>();
	/** The request of a call to a `require`. Several flows can reach one call, and an alias applies once. */
	const resolvedRequest = (call: ESTree.CallExpression, at?: number) => {
		const request = literalRequest(call, at);
		if (request !== undefined && !replaced.has(request)) {
			replaced.add(request);
			request.value = aliasedRequest(aliases, request.value, "require");
		}
		return request;
	};
	const seen = new Map<string, number>();
	/** Records a loader's request and gives the loader its result leads to, if any. */
	const load = (
		call: ESTree.CallExpression,
		value: Extract<LoaderValue, { readonly base: string | undefined }>,
	): LoaderValue | undefined => {
		const { base } = value;
		const at = value.kind === "forwarder" ? value.request : 0;
		const request = resolvedRequest(call, at);
		if (request === undefined) {
			onComputedLoad(call);
			if (base !== undefined) forwardParameter(call.arguments[at], base);
			return undefined;
		}
		if (hostImportSlot(canonicalHostSpecifier(request.value), "default") >= 0)
			return hostModule(request.value);
		// Without a known base, only the program's builtins can answer the request.
		if (recordSourceBuiltinLoad(request, request.value, imports) || base === undefined)
			return undefined;
		const specifier = `\0createRequire:${JSON.stringify([base, request.value])}`;
		const known = seen.get(specifier);
		const guessed = value.kind === "forwarder";
		if (known !== undefined && (guessed || !imports[known]!.guessed)) return undefined;
		seen.set(specifier, known ?? imports.length);
		imports[known ?? imports.length] = {
			specifier,
			line: request.loc?.start.line ?? 0,
			column: (request.loc?.start.column ?? 0) + 1,
			names: [],
			require: request.value,
			createdRequireBase: base,
			...(guessed ? { guessed } : {}),
		};
		return undefined;
	};
	// The runtime answers only with modules whose installers the program links, so a
	// literal request links its module like an import would.
	const lookup = (call: ESTree.CallExpression): LoaderValue | undefined => {
		const request = literalRequest(call);
		if (request === undefined) {
			onComputedLoad(call);
			return undefined;
		}
		const specifier = canonicalHostSpecifier(request.value);
		if (hostImportSlot(specifier, "default") >= 0) {
			onHostLoad(specifier);
			return hostModule(specifier);
		}
		recordSourceBuiltinLoad(request, specifier, imports);
		return undefined;
	};

	/**
	 * The file a `createRequire` call loads for where the build knows it, "" for the module
	 * itself. Literal requests for it can also name files of the program.
	 */
	const requireBase = (argument: ESTree.Node | undefined): string | undefined => {
		if (argument?.type === "Literal" && typeof argument.value === "string")
			return argument.value;
		const own =
			argument?.type === "Identifier"
				? commonJS &&
					argument.name === "__filename" &&
					variableAt(parents, argument, "__filename") === undefined
				: argument?.type === "MemberExpression" &&
					argument.object.type === "MetaProperty" &&
					argument.object.meta.name === "import" &&
					["url", "filename"].includes(staticKey(argument) ?? "");
		return own ? "" : undefined;
	};
	const followed = new Map<ESTree.Node, Set<string>>();
	const pending: Array<{ node: ESTree.Node; value: LoaderValue }> = [];
	/**
	 * Queues every use of the variable `name` that `declaration` makes. The order of
	 * writes and uses doesn't matter, so a variable that is written again only counts uses
	 * that may see another value.
	 */
	const follow = (declaration: ESTree.Node, name: string, value: LoaderValue) => {
		let flows = followed.get(declaration);
		if (flows === undefined) followed.set(declaration, (flows = new Set()));
		const flow = JSON.stringify([name, value]);
		if (flows.has(flow)) return;
		flows.add(flow);
		if (exportedVariables.get(name) === declaration) handOn(declaration, value);
		for (const node of referencesTo(name, declaration)) pending.push({ node, value });
	};
	const handOn = (node: ESTree.Node, value: LoaderValue) => {
		if (!["process", "global", "forwarder"].includes(value.kind)) onComputedLoad(node);
	};
	/**
	 * The function around `node`, which hands on a loader, can load what its callers name
	 * first, such as the `__require` of a bundler.
	 */
	const forward = (node: ESTree.Node, value: LoaderValue) => {
		let inside = false;
		for (let at: ESTree.Node | undefined = node; at !== undefined; at = parents.get(at)) {
			if (at.type === "FunctionDeclaration" && at.id)
				return follow(at, at.id.name, value);
			inside ||=
				at.type === "FunctionExpression" || at.type === "ArrowFunctionExpression";
			if (inside && at.type === "VariableDeclarator") return assign(at.id, value);
			if (inside && at.type === "AssignmentExpression") return assign(at.left, value);
		}
	};
	/** A function that calls a loader with a parameter of its own loads what callers pass there. */
	const forwardParameter = (argument: ESTree.Node | undefined, base: string) => {
		if (argument?.type !== "Identifier") return;
		const owner = variableAt(parents, argument, argument.name);
		if (owner === undefined || !("params" in owner)) return;
		const request = owner.params.findIndex(
			(parameter) => parameter.type === "Identifier" && parameter.name === argument.name,
		);
		if (request < 0) return;
		const value: LoaderValue = { kind: "forwarder", base, request };
		const call = parents.get(owner);
		if (call?.type === "CallExpression" && call.callee === owner) classify(owner, value);
		else forward(owner, value);
	};
	// A computed key rarely means `process` among everything the global object holds.
	const computedKey = (node: ESTree.Node, value: LoaderValue) => {
		if (value.kind !== "global") onComputedLoad(node);
	};
	/** Gives `value` to `target` of a declaration or an assignment. */
	const assign = (target: ESTree.Node, value: LoaderValue): void => {
		if (target.type === "Identifier") {
			const variable = variableAt(parents, target, target.name);
			if (variable !== undefined && !BOUND_BY_CODE.has(variable.type))
				return follow(variable, target.name, value);
		}
		if (target.type === "AssignmentPattern") return assign(target.left, value);
		if (target.type !== "ObjectPattern" || !OBJECTS.has(value.kind))
			return handOn(target, value);
		for (const property of target.properties) {
			const key = property.type === "Property" ? staticKey(property) : undefined;
			if (property.type !== "Property" || key === undefined) computedKey(property, value);
			else {
				const read = loaderProperty(value, key);
				if (read !== undefined) assign(property.value, read);
			}
		}
	};
	const classify = (occurrence: ESTree.Node, value: LoaderValue): void => {
		let node = occurrence;
		let parent = parents.get(node);
		while (parent !== undefined && yieldsOperand(parent, node)) {
			node = parent;
			parent = parents.get(node);
		}
		if (parent === undefined || testsOnly(parent, node)) return;
		if (parent.type === "VariableDeclarator" && parent.init === node)
			return assign(parent.id, value);
		if (parent.type === "AssignmentExpression" && parent.operator === "=") {
			// Writing a variable that held a loader doesn't use the loader.
			if (parent.left === node) return;
			assign(parent.left, value);
			return classify(parent, value);
		}
		if (value.kind === "promise") {
			if (parent.type === "AwaitExpression") return classify(parent, value.value);
			return onComputedLoad(node);
		}
		if (parent.type === "CallExpression" && parent.callee === node) {
			if (value.kind === "factory") {
				const base = sites && requireBase(parent.arguments[0]);
				if (base !== undefined) sites!.set(parent, base);
				return classify(parent, { kind: "require", base });
			}
			if ("base" in value || value.kind === "lookup") {
				const result = value.kind === "lookup" ? lookup(parent) : load(parent, value);
				if (result !== undefined) classify(parent, result);
				return;
			}
		}
		if (parent.type === "MemberExpression" && parent.object === node) {
			const key = staticKey(parent);
			if (key === "valueOf") {
				let method: ESTree.Node = parent;
				while (parents.get(method)?.type === "ChainExpression")
					method = parents.get(method)!;
				const call = parents.get(method);
				// Only a call with this receiver returns it. The function alone gives nothing.
				if (
					(call?.type === "CallExpression" && call.callee === method) ||
					(call?.type === "TaggedTemplateExpression" && call.tag === method)
				)
					classify(call, value);
				return;
			}
			if (OBJECTS.has(value.kind)) {
				if (key === undefined) return computedKey(parent, value);
				const read = loaderProperty(value, key);
				if (read !== undefined) classify(parent, read);
				return;
			}
			if (value.kind === "require" && key !== undefined) {
				if (REQUIRE_DATA.has(key)) return;
				if (key === "resolve") {
					// Resolving a builtin doesn't load it, so only a file request counts.
					const call = parents.get(parent);
					if (call?.type !== "CallExpression" || call.callee !== parent) return;
					const request = resolvedRequest(call);
					if (request && sourceNodeModule(request.value) === undefined) load(call, value);
					return;
				}
			}
		}
		handOn(node, value);
		if (value.kind === "require" && value.base !== undefined)
			forward(node, { kind: "forwarder", base: value.base, request: 0 });
	};

	for (const { clause, name, value } of imported) follow(clause, name, value);
	for (const { node, value } of reexported) handOn(node, value);
	// The object may come from code that is not followed, such as an interop helper.
	for (const node of named) {
		const value = LOADER_NAMES.get(staticKey(node)!)!;
		if (node.type === "Property") assign(node.value, value);
		else classify(node, value);
	}
	if (followLookups) {
		for (const node of referencesTo("process", undefined)) classify(node, PROCESS);
		for (const name of ["globalThis", "global"])
			for (const node of referencesTo(name, undefined)) classify(node, GLOBAL);
	}
	for (const node of dynamicImports) {
		const { source } = node;
		if (source.type !== "Literal" || typeof source.value !== "string") continue;
		const value = hostModule(source.value);
		if (value !== undefined) classify(node, { kind: "promise", value });
	}
	if (commonJS)
		// A top-level `var require` is the wrapper's parameter, which holds it at first.
		for (const node of [undefined, program].flatMap((declaration) =>
			referencesTo("require", declaration),
		)) {
			const call = parents.get(node)!;
			if (call.type !== "CallExpression" || call.callee !== node) continue;
			const request = literalRequest(call);
			const value = request && hostModule(request.value);
			if (value !== undefined) classify(call, value);
		}
	// Following a variable queues more uses while this runs.
	for (const { node, value } of pending) classify(node, value);
}

/** A literal request of a CommonJS module, `guessed` when it goes through a parameter. */
interface RequiredFile {
	readonly source: ESTree.StringLiteral;
	readonly guessed?: true;
}

function commonJSDeclarations(
	program: ESTree.Program,
	exportNames: ReadonlyArray<string>,
): {
	statements: Array<ESTree.FunctionDeclaration>;
	requires: Array<RequiredFile>;
	resolves: Array<ESTree.StringLiteral>;
	exports: Array<string>;
} {
	const requires = new Map<string, RequiredFile>();
	const resolves = new Map<string, ESTree.StringLiteral>();
	const ancestors: Array<ESTree.Node> = [];
	// Whether a parameter can be the module's own loader, as in a UMD module. A bundle only
	// keeps that one, if there is one, and asks it for what the bundle lacks.
	let passed = false;
	let kept = false;
	/**
	 * What code inside the module binds `require` or `module` to. At its top level that is
	 * the wrapper's, and a parameter can receive it, as in the factory of a UMD module.
	 */
	const loaderAt = (node: ESTree.Identifier): "module" | "parameter" | "other" => {
		const parents = new Map<ESTree.Node, ESTree.Node>();
		let child: ESTree.Node = node;
		for (const parent of ancestors.toReversed()) {
			if (parent === program) break;
			parents.set(child, parent);
			child = parent;
		}
		const binding = bindingAt(parents, node, node.name);
		if (binding === undefined) return "module";
		return "params" in binding &&
			binding.params.some((parameter) => boundNames(parameter).includes(node.name))
			? "parameter"
			: "other";
	};
	/** Note where the module's own `require` or `module`, read at `node`, goes. */
	const followLoader = (node: ESTree.Identifier) => {
		let depth = ancestors.length - 1;
		let value: ESTree.Node = node;
		while (depth >= 0 && yieldsOperand(ancestors[depth]!, value))
			value = ancestors[depth--]!;
		const holder = ancestors[depth];
		if (
			holder === undefined ||
			testsOnly(holder, value) ||
			holder.type === "MemberExpression" ||
			(holder.type === "AssignmentExpression" && holder.left === value)
		)
			return;
		const key = Object.entries(holder).find(([, child]) => child === value)?.[0] ?? null;
		if (!isReference(holder, key) || loaderAt(node) !== "module") return;
		// A function that requires the name it gets is a loader as well.
		if (holder.type === "CallExpression" && holder.callee === value)
			passed ||= holder.arguments[0]?.type === "Identifier";
		// `const outer = typeof require === "function" && require`, as bundlers write it.
		else if (holder.type === "VariableDeclarator" && value !== node) kept = true;
		else passed = true;
	};
	const visit = (node: ESTree.Node) => {
		if (node.type === "Identifier") {
			if (node.name === "require" || node.name === "module") followLoader(node);
		} else if (node.type === "CallExpression") {
			const { callee } = node;
			const name = node.arguments[0];
			if (name?.type === "Literal" && typeof name.value === "string") {
				if (callee.type === "Identifier" && callee.name === "require") {
					const from = loaderAt(callee);
					if (from === "module") requires.set(name.value, { source: name });
					else if (from === "parameter" && !requires.has(name.value))
						requires.set(name.value, { source: name, guessed: true });
				} else if (
					callee.type === "MemberExpression" &&
					callee.object.type === "Identifier" &&
					callee.object.name === "require" &&
					(callee.computed
						? callee.property.type === "Literal" && callee.property.value === "resolve"
						: callee.property.type === "Identifier" &&
							callee.property.name === "resolve") &&
					loaderAt(callee.object) !== "other"
				) {
					resolves.set(name.value, name);
				}
			}
		}
	};
	walkSyntax(program, visit, false, ancestors);
	// The modules in a bundle name each other by paths that can also be files beside it.
	for (const [name, { guessed }] of requires)
		if (guessed && !passed && !(kept && !/^(\.{0,2}\/|\.{1,2}$)/.test(name)))
			requires.delete(name);
	const identifier = (name: string): ESTree.Identifier => ({
		type: "Identifier",
		name,
		start: 0,
		end: 0,
	});
	return {
		statements: [
			{
				type: "FunctionDeclaration",
				id: identifier(COMMONJS_WRAPPER),
				params: [...COMMONJS_WRAPPER_PARAMETERS].map(identifier),
				start: 0,
				end: program.end ?? 0,
				generator: false,
				async: false,
				body: { type: "BlockStatement", body: program.body as Array<ESTree.Statement> },
			},
		],
		requires: [...requires.values()],
		resolves: [...resolves.values()].filter((name) => !requires.has(name.value)),
		exports: ["default", "module.exports", ...exportNames],
	};
}

function defaultDeclaration(
	statement: ESTree.ExportDefaultDeclaration,
): ESTree.ExportNamedDeclaration {
	const declaration = statement.declaration;
	const local: ESTree.Identifier = {
		type: "Identifier",
		name: DEFAULT_LOCAL,
		start: declaration.start,
		end: declaration.start,
	};
	let binding: ESTree.ExportDeclaration;
	if (declaration.type === "FunctionDeclaration") {
		binding = declaration.id ? declaration : { ...declaration, id: local };
	} else if (declaration.type === "ClassDeclaration" && declaration.id) {
		binding = declaration;
	} else {
		// Only a declaration exports a named binding. An expression takes its value
		// when execution reaches the export, including an anonymous class body.
		const init =
			declaration.type === "ClassDeclaration"
				? { ...declaration, type: "ClassExpression" as const }
				: (declaration as ESTree.Expression);
		binding = {
			...statement,
			type: "VariableDeclaration",
			kind: "const",
			declarations: [
				{
					...statement,
					type: "VariableDeclarator",
					id: local,
					init,
				},
			],
		};
	}
	return {
		...statement,
		type: "ExportNamedDeclaration",
		declaration: binding,
		attributes: [],
		source: null,
		specifiers: [
			{
				type: "ExportSpecifier",
				local:
					binding.type === "FunctionDeclaration" || binding.type === "ClassDeclaration"
						? binding.id!
						: local,
				exported: { type: "Identifier", name: "default" },
			},
		],
	};
}

function declarationOf(
	statement: ESTree.Statement | ESTree.ModuleDeclaration,
): ESTree.Node | null {
	return statement.type === "ExportNamedDeclaration" ? statement.declaration : statement;
}

const encoder = new TextEncoder();

function walkSyntax(
	node: unknown,
	visit: (node: ESTree.Node) => void,
	moduleOnly = false,
	ancestors?: Array<ESTree.Node>,
): void {
	walkSyntaxNodes(
		node,
		syntaxProfile?.visit("syntax-analysis", visit) ?? visit,
		moduleOnly,
		ancestors,
	);
}

function walkSyntaxNodes(
	node: unknown,
	visit: (node: ESTree.Node) => void,
	moduleOnly: boolean,
	ancestors: Array<ESTree.Node> | undefined,
): void {
	if (node === null || typeof node !== "object") return;
	if (Array.isArray(node)) {
		for (let index = 0; index < node.length; index++)
			walkSyntaxNodes(node[index], visit, moduleOnly, ancestors);
		return;
	}
	const syntax = node as ESTree.Node;
	if (
		moduleOnly &&
		(syntax.type === "FunctionDeclaration" ||
			syntax.type === "FunctionExpression" ||
			syntax.type === "ArrowFunctionExpression" ||
			syntax.type === "ClassDeclaration" ||
			syntax.type === "ClassExpression")
	)
		return;
	visit(syntax);
	ancestors?.push(syntax);
	const fields = syntax as unknown as Record<string, unknown>;
	for (const key of childFields(syntax)) {
		const child = fields[key];
		if (child) walkSyntaxNodes(child, visit, moduleOnly, ancestors);
	}
	ancestors?.pop();
}

/**
 * The option audits calls through the named global bindings. A value obtained
 * through an alias, a property or a constructor prototype still reaches the
 * disabled runtime gate.
 */
function checkDynamicCompilation(
	statements: Readonly<ESTree.Program["body"]>,
	moduleBindings: ReadonlySet<string>,
	strict: boolean,
	reject: (node: ESTree._Node, message: string) => void,
): void {
	const ancestors: Array<ESTree.Node> = [];
	const locals = new WeakMap<ESTree.Node, ReadonlySet<string>>();
	const functionVars = new WeakMap<ESTree.Node, ReadonlySet<string>>();
	const strictFunction = new WeakMap<ESTree.Node, boolean>();
	const isFunction = (
		node: ESTree.Node,
	): node is
		| ESTree.FunctionDeclaration
		| ESTree.FunctionExpression
		| ESTree.ArrowFunctionExpression =>
		node.type === "FunctionDeclaration" ||
		node.type === "FunctionExpression" ||
		node.type === "ArrowFunctionExpression";
	const lexical = (body: ReadonlyArray<ESTree.Statement>) =>
		body.flatMap((statement) => {
			const declaration = declaredFunction(statement);
			return declaration?.id ? [declaration.id.name] : lexicalNames(statement);
		});
	function localBindings(node: ESTree.Node): ReadonlySet<string> {
		const cached = locals.get(node);
		if (cached !== undefined) return cached;
		const names = new Set<string>();
		const add = (bindings: Iterable<string>) => {
			for (const name of bindings) names.add(name);
		};
		switch (node.type) {
			case "FunctionDeclaration":
			case "FunctionExpression":
			case "ArrowFunctionExpression":
				add(node.params.flatMap(boundNames));
				if (node.type !== "ArrowFunctionExpression" && node.id) names.add(node.id.name);
				break;
			case "ClassDeclaration":
			case "ClassExpression":
				if (node.id) names.add(node.id.name);
				break;
			case "BlockStatement":
			case "StaticBlock":
				add(lexical(node.body));
				if (node.type === "StaticBlock") add(varNames(node.body));
				break;
			case "SwitchStatement":
				for (const branch of node.cases) add(lexical(branch.consequent));
				break;
			case "CatchClause":
				if (node.param) add(boundNames(node.param));
				break;
			case "ForStatement":
			case "ForOfStatement":
			case "ForInStatement": {
				const binding = node.type === "ForStatement" ? node.init : node.left;
				if (binding?.type === "VariableDeclaration") add(lexicalNames(binding));
				break;
			}
		}
		locals.set(node, names);
		return names;
	}
	function varNames(body: ReadonlyArray<ESTree.Statement>): Set<string> {
		const names = new Set<string>();
		walkSyntax(
			body,
			(node) => {
				if (node.type === "VariableDeclaration" && node.kind === "var")
					for (const { id } of node.declarations)
						for (const name of boundNames(id)) names.add(name);
			},
			true,
		);
		return names;
	}
	walkSyntax(
		statements,
		(node) => {
			if (!strict && isFunction(node)) {
				const inherited = ancestors.some(
					(parent) => parent.type === "ClassBody" || strictFunction.get(parent) === true,
				);
				strictFunction.set(
					node,
					inherited ||
						(node.body?.type === "BlockStatement" && hasStrictDirective(node.body.body)),
				);
			}
			if (node.type !== "CallExpression" && node.type !== "NewExpression") return;
			const { callee } = node;
			if (callee.type !== "Identifier") return;
			const { name } = callee;
			if (name !== "Function" && (name !== "eval" || node.type !== "CallExpression"))
				return;
			if (moduleBindings.has(name)) return;
			for (const [index, parent] of ancestors.entries()) {
				const child = ancestors[index + 1] ?? node;
				if (parent.type === "WithStatement" && child === parent.body) return;
				if (parent.type === "SwitchStatement" && child === parent.discriminant) continue;
				if (localBindings(parent).has(name)) return;
				if (
					isFunction(parent) &&
					child === parent.body &&
					parent.body.type === "BlockStatement"
				) {
					let names = functionVars.get(parent);
					if (names === undefined) {
						const vars = varNames(parent.body.body);
						if (!strict && strictFunction.get(parent) !== true) {
							for (const declaration of annexBFunctions(
								parent.body.body,
								localBindings(parent),
							))
								vars.add(declaration.id!.name);
						}
						functionVars.set(parent, (names = vars));
					}
					if (names.has(name)) return;
				}
			}
			reject(
				callee,
				`dynamic code is rejected by your build config (engine.eval is "compile-check": ${name})`,
			);
		},
		false,
		ancestors,
	);
}

function evalLexicalConflicts(layout: EvalScopeLayout): Set<string> {
	const conflicts = new Set<string>();
	for (let index = 0; index < layout.environments.length; index++) {
		if (index === layout.variableEnvironment) break;
		const environment = layout.environments[index]!;
		if (environment.simpleCatch) continue;
		for (const { name } of environment.bindings) conflicts.add(name);
	}
	return conflicts;
}

function findDirectEvalSites(statements: ReadonlyArray<ESTree.Node>) {
	const sites = new WeakSet<ESTree.CallExpression>();
	const owners = new WeakSet<ESTree.Node>();
	const contains = new WeakSet<ESTree.Node>();
	const parents = new Map<ESTree.Node, ESTree.Node>();
	const ordinary = new WeakSet<ESTree.Node>();
	const candidates: Array<ESTree.CallExpression> = [];
	const ancestors: Array<ESTree.Node> = [];
	walkSyntax(
		statements,
		(node) => {
			const parent = ancestors.at(-1);
			if (parent) parents.set(node, parent);
			if (node.type === "VariableDeclaration" && node.kind === "const") {
				for (const declaration of node.declarations)
					if (
						declaration.id.type === "Identifier" &&
						declaration.id.name === "eval" &&
						(declaration.init?.type === "ArrowFunctionExpression" ||
							declaration.init?.type === "FunctionExpression")
					)
						ordinary.add(declaration);
			}
			if (
				node.type === "CallExpression" &&
				!node.optional &&
				node.callee.type === "Identifier" &&
				node.callee.name === "eval"
			)
				candidates.push(node);
		},
		false,
		ancestors,
	);
	for (const node of candidates) {
		const binding = bindingAt(parents, node, "eval");
		if (binding && ordinary.has(binding)) {
			const declaration = parents.get(binding);
			const scope = declaration && parents.get(declaration);
			// A function boundary can introduce a binding through Annex B, and an
			// object environment can supply its own value even for a visible const.
			let parent = parents.get(node);
			while (
				parent &&
				parent !== scope &&
				parent.type !== "WithStatement" &&
				parent.type !== "FunctionDeclaration" &&
				parent.type !== "FunctionExpression" &&
				parent.type !== "ArrowFunctionExpression"
			)
				parent = parents.get(parent);
			if (parent === scope && scope !== undefined) continue;
		}
		sites.add(node);
		for (
			let child: ESTree.Node = node, parent = parents.get(child);
			parent;
			child = parent, parent = parents.get(child)
		) {
			switch (parent.type) {
				case "FunctionDeclaration":
				case "FunctionExpression":
				case "ArrowFunctionExpression":
					owners.add(child);
					break;
				case "ClassDeclaration":
				case "ClassExpression":
					break;
				default:
					continue;
			}
			break;
		}
		for (
			let syntax: ESTree.Node | undefined = node;
			syntax;
			syntax = parents.get(syntax)
		) {
			if (contains.has(syntax)) break;
			contains.add(syntax);
		}
	}
	return { sites, contains, owners };
}

/** Whether a statement awaits outside any function, as top-level await does. */
function awaitsOutsideFunctions(node: unknown): boolean {
	if (Array.isArray(node)) return node.some(awaitsOutsideFunctions);
	if (node === null || typeof node !== "object" || !("type" in node)) return false;
	const syntax = node as ESTree.Node;
	switch (syntax.type) {
		case "AwaitExpression":
			return true;
		case "VariableDeclaration":
			if (syntax.kind === "await using") return true;
			break;
		case "ForOfStatement":
			if (syntax.await) return true;
			break;
		case "FunctionDeclaration":
		case "FunctionExpression":
		case "ArrowFunctionExpression":
			return false;
	}
	for (const key in syntax) {
		if (key === "loc") continue;
		if (awaitsOutsideFunctions((syntax as unknown as Record<string, unknown>)[key]))
			return true;
	}
	return false;
}

interface Writes {
	readonly names: Set<string>;
	/** Those of the functions and classes in the code, where they are apart. */
	readonly nested?: Writes;
}

/**
 * Collects identifier names regardless of their syntactic role. The same walk can certify in
 * which functions no name needs a cell.
 */
function collectNames(
	node: unknown,
	names: Set<string>,
	writes?: Writes,
	closureFree?: WeakSet<ESTree.Node>,
	declarationRoot = false,
): boolean {
	if (Array.isArray(node)) {
		let hasClosure = false;
		for (const child of node)
			if (collectNames(child, names, writes, closureFree)) hasClosure = true;
		return hasClosure;
	}
	if (node === null || typeof node !== "object") return false;
	const fields = node as Record<string, unknown>;
	const type = fields.type;
	if (type === "Identifier" && typeof fields.name === "string") {
		names.add(fields.name);
		return false;
	}
	if (type === "Literal") return false;
	if (writes !== undefined) {
		const target =
			type === "AssignmentExpression" ||
			type === "ForOfStatement" ||
			type === "ForInStatement"
				? fields.left
				: type === "UpdateExpression"
					? fields.argument
					: undefined;
		if (target !== undefined) {
			const pattern = target as ESTree.Node;
			if (pattern.type === "Identifier") writes.names.add(pattern.name);
			else if (pattern.type === "ArrayPattern" || pattern.type === "ObjectPattern")
				for (const name of boundNames(pattern)) writes.names.add(name);
		}
	}
	const isFunction =
		type === "ArrowFunctionExpression" ||
		type === "FunctionExpression" ||
		type === "FunctionDeclaration";
	const inner = isFunction || type === "ClassBody" ? (writes?.nested ?? writes) : writes;
	let hasNestedClosure = false;
	for (const key in fields) {
		if (key === "loc" || key === "range") continue;
		const value = fields[key];
		if (
			value !== null &&
			typeof value === "object" &&
			collectNames(value, names, inner, closureFree)
		)
			hasNestedClosure = true;
	}
	if (closureFree === undefined) return false;
	// Lowering a function scans its parameters and body for closures. The name
	// walk already visited those subtrees, including parameter defaults.
	if (isFunction && !hasNestedClosure) closureFree.add(node as ESTree.Node);
	return (
		hasNestedClosure ||
		(isFunction && (type !== "FunctionDeclaration" || !declarationRoot)) ||
		(type === "PropertyDefinition" && fields.static === false && fields.value !== null) ||
		// A clause can read what another one declares.
		(type === "SwitchStatement" &&
			(node as ESTree.SwitchStatement).cases.some(({ consequent }) =>
				consequent.some((statement) => lexicalNames(statement).length > 0),
			))
	);
}

/** The parts of a pattern that run code: its computed keys and its defaults. */
function codeInPattern(pattern: ESTree.Node | null): Array<ESTree.Node> {
	switch (pattern?.type) {
		case "AssignmentPattern":
			return [pattern.right!, ...codeInPattern(pattern.left)];
		case "RestElement":
			return codeInPattern(pattern.argument);
		case "ArrayPattern":
			return pattern.elements.flatMap(codeInPattern);
		case "ObjectPattern":
			return pattern.properties.flatMap((property) =>
				property.type === "Property"
					? [
							...(property.computed ? [property.key] : []),
							...codeInPattern(property.value),
						]
					: codeInPattern(property),
			);
		default:
			return [];
	}
}

/** The names that code writes to, also where they stand for another variable. */
function parameterWrites(body: ESTree.Node | null | undefined): Set<string> {
	const writes = new Set<string>();
	const add = (target: ESTree.Node): void => {
		if (target.type === "VariableDeclaration") {
			if (target.kind === "var")
				for (const { id } of target.declarations)
					for (const name of boundNames(id)) writes.add(name);
		} else if (
			target.type === "Identifier" ||
			target.type === "ArrayPattern" ||
			target.type === "ObjectPattern"
		) {
			for (const name of boundNames(target)) writes.add(name);
		}
	};
	walkSyntax(body, (node) => {
		switch (node.type) {
			case "FunctionDeclaration":
				if (node.id) writes.add(node.id.name);
				break;
			case "VariableDeclaration":
				add(node);
				break;
			case "AssignmentExpression":
				add(node.left);
				break;
			case "ForInStatement":
			case "ForOfStatement":
				if (node.left.type !== "VariableDeclaration") add(node.left);
				break;
			case "UpdateExpression":
				add(node.argument);
				break;
		}
	});
	return writes;
}

/** Whether `node` is the name of a property and reads no binding. */
function namesProperty(
	node: ESTree.Node,
	parent: ESTree.Node | null | undefined,
): boolean {
	return (
		(parent?.type === "MemberExpression" &&
			!parent.computed &&
			parent.property === node) ||
		(parent?.type === "Property" &&
			!parent.computed &&
			!parent.shorthand &&
			parent.key === node)
	);
}

/** Whether code of a function reads its own `arguments`, which its arrow functions share. */
function readsArguments(root: ESTree.Node): boolean {
	let reads = false;
	traverseEstree(root, (node, { parent }) => {
		if (
			reads ||
			node.type === "FunctionDeclaration" ||
			node.type === "FunctionExpression"
		)
			return false;
		reads =
			node.type === "Identifier" &&
			node.name === "arguments" &&
			!namesProperty(node, parent);
		return undefined;
	});
	return reads;
}

/**
 * Whether a write to a parameter of a sloppy function can be seen in its `arguments`, or
 * one to an element of that object in a parameter. If neither can, the parameters need no
 * cells for the object to point to, and it holds nothing but the incoming values.
 *
 * Names stand for bindings here, so shadowing only makes the answer more careful:
 * - The only thing read of `arguments`, or of a variable that starts out as it, is the
 *   length, which no write to a parameter changes.
 * - Otherwise no parameter is written, and it is only read by element or name. With mutable
 *   built-ins, an inherited getter can get hold of the object that way.
 * - Or it goes to `Array.prototype.slice.call`, which locked built-ins keep the original.
 * - Or it goes to another method through `call` or `apply`. That code can write to it, but
 *   no parameter is read any more by then.
 */
function sharesParameters(
	parameters: ReadonlyArray<string>,
	body: ESTree.Node | null | undefined,
	builtins: { readonly lockedPrototypes: boolean; readonly lockedArray: boolean },
): boolean {
	if (parameters.length === 0) return false;
	const names = new Set(parameters);
	const written = [...parameterWrites(body)].some((name) => names.has(name));
	const aliases = new Set(["arguments"]);
	let bindsArray = names.has("Array");
	const bind = (
		patterns: ReadonlyArray<Parameters<typeof boundNames>[0] | null | undefined>,
	) => {
		bindsArray ||= patterns.some(
			(pattern) => pattern && boundNames(pattern).includes("Array"),
		);
	};
	walkSyntax(body, (node) => {
		switch (node.type) {
			case "VariableDeclarator":
				bind([node.id]);
				if (
					node.id.type === "Identifier" &&
					node.init?.type === "Identifier" &&
					node.init.name === "arguments"
				)
					aliases.add(node.id.name);
				break;
			case "FunctionDeclaration":
			case "FunctionExpression":
				bind([node.id, ...node.params]);
				break;
			case "ArrowFunctionExpression":
				bind(node.params);
				break;
			case "ClassDeclaration":
			case "ClassExpression":
				bind([node.id]);
				break;
			case "CatchClause":
				bind([node.param]);
				break;
		}
	});
	let shares = false;
	let captured = false;
	let lastRead = -1;
	let firstHandedOver = Infinity;
	const ancestors: Array<ESTree.Node> = [];
	const visit = (node: ESTree.Node): void => {
		if (node.type === "WithStatement") shares = true;
		if (shares || node.type !== "Identifier") return;
		const parent = ancestors.at(-1);
		if (namesProperty(node, parent)) return;
		if (names.has(node.name)) {
			captured ||= ancestors.some(isFunctionNode);
			lastRead = Math.max(lastRead, node.start ?? Infinity);
			return;
		}
		if (!aliases.has(node.name)) return;
		if (
			node.name === "arguments" &&
			ancestors.some(
				({ type }) => type === "FunctionDeclaration" || type === "FunctionExpression",
			)
		)
			return;
		if (parent?.type === "VariableDeclarator") {
			const { id, init } = parent;
			shares = id.type !== "Identifier" || (node === init && node.name !== "arguments");
			return;
		}
		if (parent?.type === "MemberExpression") {
			const isLength =
				!parent.computed &&
				parent.property.type === "Identifier" &&
				parent.property.name === "length";
			shares =
				(!isLength && (written || !builtins.lockedPrototypes)) ||
				!isValueRead(parent, ancestors);
			return;
		}
		if (
			written ||
			parent?.type !== "CallExpression" ||
			parent.callee.type !== "MemberExpression" ||
			parent.callee.computed ||
			parent.callee.property.type !== "Identifier"
		) {
			shares = true;
			return;
		}
		const method = parent.callee.property.name;
		const position = parent.arguments.indexOf(node);
		if (method === "call" && position === 0 && builtins.lockedArray && !bindsArray)
			if (isArraySlice(parent.callee.object)) return;
		const handsOver =
			(method === "call" && position === 0) || (method === "apply" && position === 1);
		if (!handsOver || ancestors.some((node) => isFunctionNode(node) || isLoop(node)))
			shares = true;
		firstHandedOver = Math.min(firstHandedOver, parent.end ?? -1);
	};
	walkSyntax(body, visit, false, ancestors);
	return (
		shares || (firstHandedOver < Infinity && (captured || lastRead >= firstHandedOver))
	);
}

function isFunctionNode({ type }: ESTree.Node): boolean {
	return (
		type === "FunctionDeclaration" ||
		type === "FunctionExpression" ||
		type === "ArrowFunctionExpression"
	);
}

function isLoop({ type }: ESTree.Node): boolean {
	return (
		type === "ForStatement" ||
		type === "ForInStatement" ||
		type === "ForOfStatement" ||
		type === "WhileStatement" ||
		type === "DoWhileStatement"
	);
}

/** `Array.prototype.slice` or `[].slice`, by its spelling. */
function isArraySlice(node: ESTree.Node): boolean {
	const memberOf = (member: ESTree.Node, name: string): ESTree.Node | undefined =>
		member.type === "MemberExpression" &&
		!member.computed &&
		member.property.type === "Identifier" &&
		member.property.name === name
			? member.object
			: undefined;
	const owner = memberOf(node, "slice");
	if (owner === undefined) return false;
	if (owner.type === "ArrayExpression") return owner.elements.length === 0;
	const constructor = memberOf(owner, "prototype");
	return constructor?.type === "Identifier" && constructor.name === "Array";
}

/**
 * Whether the member expression that `ancestors` ends with is read for its value alone: it
 * is no target of a write and no callee, which would get the object as its receiver.
 */
function isValueRead(
	member: ESTree.Node,
	ancestors: ReadonlyArray<ESTree.Node>,
): boolean {
	const parent = ancestors.at(-2);
	switch (parent?.type) {
		case "AssignmentExpression":
		case "AssignmentPattern":
		case "ForInStatement":
		case "ForOfStatement":
			return parent.left !== member;
		case "UpdateExpression":
		case "ArrayPattern":
		case "RestElement":
			return false;
		case "UnaryExpression":
			return parent.operator !== "delete";
		case "CallExpression":
			return parent.callee !== member;
		case "TaggedTemplateExpression":
			return parent.tag !== member;
		case "Property":
			return ancestors.at(-3)?.type !== "ObjectPattern" || parent.value !== member;
		// `arguments?.[0]()` calls through it as well.
		case "ChainExpression":
			return ancestors.at(-3)?.type !== "CallExpression";
		default:
			return true;
	}
}

function hasStrictDirective(statements: ReadonlyArray<ESTree.Node>): boolean {
	for (const statement of statements) {
		if (statement.type !== "ExpressionStatement" || !("directive" in statement))
			return false;
		if (statement.directive === "use strict") return true;
	}
	return false;
}

type DeclarationKind = ESTree.VariableDeclaration["kind"];

function lexicalKind(kind: DeclarationKind): "let" | "const" | undefined {
	if (kind === "var") return undefined;
	return kind === "let" ? "let" : "const";
}

function disposalKind(kind: DeclarationKind): "using" | "await using" | undefined {
	return kind === "using" || kind === "await using" ? kind : undefined;
}

function scopeDisposal(
	statements: ReadonlyArray<ESTree.Statement>,
): DeclarationKind | undefined {
	let kind: DeclarationKind | undefined;
	for (const statement of statements) {
		if (statement.type !== "VariableDeclaration") continue;
		if (statement.kind === "await using") return statement.kind;
		if (statement.kind === "using") kind = statement.kind;
	}
	return kind;
}

/** Annex B adds a body var only where its declaration would pass the early-error checks. */
type DeclaredFunctions = ReadonlyMap<string, ESTree.FunctionDeclaration>;

/** The functions that a statement list declares, of which the last one with a name counts. */
function functionsOf(statements: ReadonlyArray<ESTree.Statement>): DeclaredFunctions {
	const functions = new Map<string, ESTree.FunctionDeclaration>();
	for (const statement of statements) {
		const declared = declaredFunction(statement);
		if (declared) functions.set(declared.id!.name, declared);
	}
	return functions;
}

function annexBFunctions(
	statements: ReadonlyArray<ESTree.Statement>,
	parameters: ReadonlySet<string>,
): Array<ESTree.FunctionDeclaration> {
	const eligible: Array<ESTree.FunctionDeclaration> = [];
	const visitList = (
		body: ReadonlyArray<ESTree.Statement>,
		outer: ReadonlySet<string>,
		block: boolean,
	) => {
		const blocked = new Set(outer);
		for (const statement of body)
			for (const name of lexicalNames(statement)) blocked.add(name);
		// V8 hoists a labelled function in a block as it hoists a plain one.
		const functions = body.flatMap((statement) => declaredFunction(statement) ?? []);
		if (block)
			for (const node of functions)
				if (!node.async && !node.generator && !blocked.has(node.id!.name))
					eligible.push(node);
		if (block) for (const node of functions) blocked.add(node.id!.name);
		for (const statement of body)
			if (declaredFunction(statement) === undefined) visit(statement, blocked);
	};
	const visit = (statement: ESTree.Statement, blocked: ReadonlySet<string>): void => {
		switch (statement.type) {
			case "BlockStatement":
				visitList(statement.body, blocked, true);
				break;
			case "FunctionDeclaration":
				visitList([statement], blocked, true);
				break;
			case "IfStatement":
				visit(statement.consequent, blocked);
				if (statement.alternate) visit(statement.alternate, blocked);
				break;
			case "SwitchStatement":
				visitList(
					statement.cases.flatMap(({ consequent }) => consequent),
					blocked,
					true,
				);
				break;
			case "TryStatement":
				visit(statement.block, blocked);
				if (statement.handler) {
					const { body, param } = statement.handler;
					if (param && param.type !== "Identifier")
						visit(body, new Set([...blocked, ...boundNames(param)]));
					else visit(body, blocked);
				}
				if (statement.finalizer) visit(statement.finalizer, blocked);
				break;
			case "ForStatement":
			case "ForOfStatement":
			case "ForInStatement": {
				const declaration =
					statement.type === "ForStatement" ? statement.init : statement.left;
				const names =
					declaration?.type === "VariableDeclaration" ? lexicalNames(declaration) : [];
				visit(
					statement.body,
					names.length > 0 ? new Set([...blocked, ...names]) : blocked,
				);
				break;
			}
			case "WhileStatement":
			case "DoWhileStatement":
			case "LabeledStatement":
			case "WithStatement":
				visit(statement.body, blocked);
				break;
		}
	};
	visitList(statements, parameters, false);
	return eligible;
}

// Nested families share the batch clock so finishing their graphs is measured once.
let activeLoweringLap: ((stage: string) => void) | undefined;

/** Lowers one family: the entry body, a function declaration or an arrow function. */
class FamilyLowering {
	readonly initializers: Array<{ start: number; end: number; kind: number }> = [];
	readonly builder: SsaBuilder;
	readonly name: string;
	readonly kind: FamilyKind;
	readonly owner: string | null;
	/** Closure families this family creates, in creation order. */
	readonly closures = new Set<string>();
	/** In a closure: the owner bindings it reads. */
	readonly captures = new Set<Binding>();
	readonly #context: ModuleContext;
	readonly #outer: FamilyLowering | undefined;
	readonly #scopes: Array<Map<string, Binding>> = [];
	readonly #scopeContexts = new WeakMap<Map<string, Binding>, BindingContext>();
	readonly #scopeCells = new WeakMap<Map<string, Binding>, ReadonlyMap<string, number>>();
	/**
	 * The statements `break` and `continue` may leave, innermost last: loops, and
	 * `switch` statements, which only `break` targets.
	 */
	readonly #loops: Array<JumpScope> = [];
	#labels: Map<string, JumpScope> | undefined;
	/**
	 * The `try` statements protecting the code being lowered, innermost last. An
	 * async function's body sits inside one more, which rejects its result promise.
	 */
	readonly #protections: Array<Protection> = [];
	#disposeCapability: number | undefined;
	/** In an async function: its result promise and the handler that rejects it. */
	#async: { readonly promise: number; readonly rescue: CatchProtection } | undefined;
	#generator: { readonly async: boolean } | undefined;
	/** Declarations per source name; a shadowing declaration gets a numbered key. */
	readonly #declarations = new Map<string, number>();
	/**
	 * Whether `this` is the call's receiver: true in function declarations, methods,
	 * getters and setters. A direct call passes undefined, as a strict call without
	 * a receiver does. An arrow's `this` is its owner's, and the module body's is
	 * undefined.
	 */
	readonly #receiver: boolean;
	/** The receiver as a binding the family's arrows capture, declared on first use. */
	#receiverBinding: Binding | undefined;
	#targetBinding: Binding | undefined;
	#calleeBinding: Binding | undefined;
	#classFunction: ClassFunction | undefined;
	#staticReceiver: number | undefined;
	#staticReceiverBinding: Binding | undefined;
	#initializingField = false;
	#classes = 0;
	/** Inside an optional chain: the block a nullish optional link continues at. */
	#chainExit: number | undefined;
	#arrows = 0;
	#strict = true;
	#withDepth: number;
	/** The RegExp literal evaluated next, if program code never gets hold of its object. */
	#hidden: { literal: ESTree.Node; receiver?: number } | undefined;
	/**
	 * Eval code's completion value: what the last expression statement produced.
	 * Statements whose result UpdateEmpty completes with undefined reset it first, so
	 * one that produces no value leaves undefined behind.
	 */
	#completion: number | undefined;
	#variables: ReadonlyMap<string, Binding> | undefined;
	readonly #evalScopes = new WeakSet<ReadonlyMap<string, Binding>>();
	readonly #simpleCatchScopes = new WeakSet<ReadonlyMap<string, Binding>>();
	#variableScope: ReadonlyMap<string, Binding> | undefined;
	#observesEvalVariables: boolean;
	#evalBlockFunctions: ReadonlySet<ESTree.FunctionDeclaration> | undefined;
	#evalBlockFlags: number | undefined;
	#evalEnvironment: Binding | undefined;
	readonly #annexB = new Map<ESTree.FunctionDeclaration, Binding>();
	#scriptBlockFunctions: ScriptDeclarations["blockFunctions"] | undefined;
	/** Functions that initialize a `const` of this family. */
	readonly #constantFunctions = new Map<ESTree.Expression, Binding>();
	#tailLoop: TailLoop | undefined;

	constructor(
		context: ModuleContext,
		header: FamilyHeader,
		outer: FamilyLowering | null,
		receiver = false,
	) {
		this.#context = context;
		this.name = header.name;
		this.kind = header.kind;
		this.owner = outer?.name ?? null;
		this.#outer = outer ?? undefined;
		this.#receiver = receiver;
		this.#strict = context.strict;
		this.#withDepth = outer === null ? 0 : outer.#withDepth;
		this.#observesEvalVariables = outer
			? outer.#observesEvalVariables
			: (context.evalLayout?.environments.some(
					({ object, variables }) => object !== undefined || variables !== undefined,
				) ?? false);
		this.builder = new SsaBuilder({
			...header,
			fixedBuiltins: !context.mutablePrimordials,
		});
	}

	lowerModuleBody(
		statements: ReadonlyArray<ESTree.Statement>,
		commonJSExports: ReadonlyArray<string> | undefined,
		topLevelAwait: boolean,
		sourceBuiltin: { id: string; commonJSExport: string } | undefined,
		script?: ScriptDeclarations,
	): void {
		this.#enterScope(statements);
		if (this.#context.evalBindings) {
			this.#evalEnvironment = this.#declare("<eval environment>", "const", false);
			this.#initialize("<eval environment>", this.builder.emit(Op.Param, NO_SOURCE, 0));
		}
		if (topLevelAwait) this.#startAsync(statements[0]?.start ?? 0);
		if (script && !this.#context.evalCode)
			this.#instantiateScript(script, statements[0]?.start ?? 0);
		if (commonJSExports) {
			const builder = this.builder;
			const wrapper = builder.emit(
				Op.FunctionValue,
				NO_SOURCE,
				builder.callee({ kind: "local", family: COMMONJS_WRAPPER }),
			);
			const value = this.#runtime("requireCommonJS", NO_SOURCE, [wrapper]);
			let done: number | undefined;
			if (this.#context.entry) {
				// Running a CommonJS entry by itself does not read its own exported properties.
				const path = builder.emit(
					Op.String,
					NO_SOURCE,
					builder.propertyName(moduleFile(this.#context.id)),
				);
				const requested = this.#runtime("hasModuleNamespace", NO_SOURCE, [path]);
				const snapshot = builder.newBlock();
				done = builder.newBlock();
				builder.branch(requested, snapshot, done, NO_SOURCE);
				builder.seal(snapshot);
				builder.switchTo(snapshot);
			}
			for (const [slot, name] of commonJSExports.entries()) {
				const result =
					name === "default" || name === "module.exports"
						? value
						: this.#runtime("snapshotCommonJSExport", NO_SOURCE, [
								value,
								builder.emit(Op.String, NO_SOURCE, builder.propertyName(name)),
							]);
				this.#stateOperation(
					Op.ModuleInitialize,
					{
						kind: "state",
						slot,
						hoisted: false,
						mutable: false,
					},
					NO_SOURCE,
					[result],
				);
			}
			if (done !== undefined) {
				builder.jump(done, NO_SOURCE);
				builder.seal(done);
				builder.switchTo(done);
			}
		}
		if (this.#context.evalCode || this.#context.runtimeScript) {
			this.#completion = this.builder.newVariable();
			this.#completeWith(undefined, statements[0]?.start ?? 0);
		}
		// Strict eval has its own declarative variable environment. Its function
		// declarations close over the lexical scope before any statement runs. Like a
		// function's own scope, that environment is visible to a direct eval nested in
		// the code, so its bindings need live cells.
		if (this.#context.evalCode && this.#strict) {
			this.#markEvalScope(statements);
			this.#functionBody(statements, []);
		} else if (this.#context.evalCode && script) {
			this.#declareLexical(statements);
			this.#instantiateEval(script, statements, statements[0]?.start ?? 0);
			this.#run(statements);
		} else this.#statements(statements);
		if (this.#completion !== undefined && !this.builder.terminated)
			this.builder.emit(
				Op.Return,
				NO_SOURCE,
				this.builder.read(this.#completion, NO_SOURCE),
			);
		if (sourceBuiltin !== undefined && !this.builder.terminated) {
			const name = this.builder.emit(
				Op.String,
				NO_SOURCE,
				this.builder.propertyName(sourceBuiltin.id),
			);
			const value = this.#staticIdentifier(
				{ type: "Identifier", name: sourceBuiltin.commonJSExport },
				GlobalRead.strict,
			);
			this.#runtime("publishSourceBuiltin", NO_SOURCE, [name, value]);
		}
		if (this.#async) this.#settle();
		this.#finish(false);
	}

	/**
	 * GlobalDeclarationInstantiation, which the runtime performs, since what a script
	 * may declare depends on the global object and on the scripts that ran before it.
	 */
	#instantiateScript(script: ScriptDeclarations, position: number): void {
		const builder = this.builder;
		const callee = (family: string) =>
			builder.emit(Op.FunctionValue, position, builder.callee({ kind: "local", family }));
		const operands: Array<number> = [];
		const declare = (kind: number, name: string, value: number) =>
			operands.push(
				builder.number(kind, position),
				builder.emit(Op.String, position, builder.propertyName(name)),
				value,
			);
		operands.push(callee(MODULE_BODY));
		for (const { name, slot, constant } of script.lexical)
			declare(
				constant ? ScriptDeclaration.const : ScriptDeclaration.let,
				name,
				builder.number(slot, position),
			);
		for (const name of script.functions)
			declare(ScriptDeclaration.function, name, callee(name));
		for (const name of script.vars)
			declare(ScriptDeclaration.var, name, builder.emit(Op.Undefined, position));
		for (const { name, slot } of script.blockVars)
			declare(ScriptDeclaration.blockFunction, name, builder.number(slot, position));
		this.#runtime("scriptDeclarations", position, operands);
		this.#scriptBlockFunctions = script.blockFunctions;
	}

	#nullPrototypeObject(position: number): number {
		const builder = this.builder;
		return builder.emit(
			Op.Object,
			position,
			builder.literal([{ kind: "prototype", name: "" }]),
			builder.operandList([builder.emit(Op.Null, position)]),
			1,
		);
	}

	#instantiateEval(
		declarations: ScriptDeclarations,
		statements: ReadonlyArray<ESTree.Statement>,
		position: number,
	): void {
		const layout = this.#context.evalLayout;
		const variable = layout?.variableEnvironment;
		const blocked = layout ? evalLexicalConflicts(layout) : new Set<string>();
		const annexB = [...declarations.blockFunctions.keys()].filter(
			(node) => !blocked.has(node.id!.name),
		);
		this.#evalBlockFunctions = new Set(annexB);
		if (variable !== undefined) {
			const environment = layout!.environments[variable]!;
			if (environment.variables === undefined)
				throw new Error("sloppy eval has no variable record");
			const record = this.#evalLocation(environment.variables, position);
			const existing = new Set(environment.bindings.map(({ name }) => name));
			for (const name of new Set([
				...declarations.vars,
				...annexB.map(({ id }) => id!.name),
			])) {
				if (existing.has(name)) continue;
				const builder = this.builder;
				const key = builder.emit(Op.String, position, builder.propertyName(name));
				const found = this.#runtime("hasProperty", position, [key, record]);
				const create = builder.newBlock();
				const done = builder.newBlock();
				builder.branch(found, done, create, position);
				builder.seal(create);
				builder.switchTo(create);
				this.#runtime("defineField", position, [
					record,
					key,
					builder.emit(Op.Undefined, position),
				]);
				builder.jump(done, position);
				builder.seal(done);
				builder.switchTo(done);
			}
			for (const statement of statements) {
				const fn = declaredFunction(statement);
				if (fn)
					this.#assignEvalVariable(
						fn.id!,
						this.#ordinaryFunction(fn, fn.id!.name),
						position,
					);
			}
			return;
		}
		const builder = this.builder;
		const operands: Array<number> = [];
		const declare = (kind: number, name: string, value: number) =>
			operands.push(
				builder.number(kind, position),
				builder.emit(Op.String, position, builder.propertyName(name)),
				value,
			);
		for (const statement of statements) {
			const fn = declaredFunction(statement);
			if (fn)
				declare(
					ScriptDeclaration.function,
					fn.id!.name,
					this.#ordinaryFunction(fn, fn.id!.name),
				);
		}
		const absent = builder.emit(Op.Undefined, position);
		for (const name of declarations.vars) declare(ScriptDeclaration.var, name, absent);
		for (const name of new Set(annexB.map(({ id }) => id!.name)))
			declare(ScriptDeclaration.blockFunction, name, absent);
		if (annexB.length > 0) this.#evalBlockFlags = this.#nullPrototypeObject(position);
		if (operands.length > 0)
			this.#runtime("evalDeclarations", position, [
				this.#evalBlockFlags ?? absent,
				...operands,
			]);
	}

	#assignEvalVariable(name: ESTree.Identifier, value: number, position: number): void {
		const layout = this.#context.evalLayout;
		const variable = layout?.variableEnvironment;
		if (variable === undefined) {
			this.#assignGlobal(name, value, position);
			return;
		}
		const environment = layout!.environments[variable]!;
		const existing = environment.bindings.find((binding) => binding.name === name.name);
		if (existing) this.#writeEvalBinding(name, existing, value, position);
		else
			this.#runtime("withSetBinding", position, [
				this.#evalLocation(environment.variables!, position),
				this.#string(name, name.name),
				value,
				this.builder.emit(Op.Boolean, position, 0),
			]);
	}

	#bindEvalBlockFunction(node: ESTree.FunctionDeclaration, position: number): void {
		const name = node.id!;
		if (this.#evalBlockFlags === undefined) {
			this.#assignEvalVariable(
				name,
				this.#readBinding(this.#lookup(name.name)!, position),
				position,
			);
			return;
		}
		const builder = this.builder;
		const allowed = this.#runtime("hasProperty", position, [
			this.#string(name, name.name),
			this.#evalBlockFlags,
		]);
		const assign = builder.newBlock();
		const join = builder.newBlock();
		builder.branch(allowed, assign, join, position);
		builder.seal(assign);
		builder.switchTo(assign);
		this.#assignEvalVariable(
			name,
			this.#readBinding(this.#lookup(name.name)!, position),
			position,
		);
		builder.jump(join, position);
		builder.seal(join);
		builder.switchTo(join);
	}

	/**
	 * What the loader of a module read at run time links and evaluates: the wrapper of a
	 * CommonJS file. Of an ES module, an array of its body, its instantiation if it has
	 * one, and a value with a cell slot for each export it defines itself, in order.
	 */
	#returnLoaded({ exports, instantiates }: LoadedLinks): void {
		const builder = this.builder;
		const family = (name: string) =>
			builder.emit(
				Op.FunctionValue,
				NO_SOURCE,
				builder.callee({ kind: "local", family: name }),
			);
		const values: Array<number> = [];
		if (this.#context.scope.has(COMMONJS_WRAPPER)) {
			builder.emit(Op.Return, NO_SOURCE, family(COMMONJS_WRAPPER));
			return;
		}
		values.push(
			family(MODULE_BODY),
			instantiates() ? family(MODULE_INSTANTIATE) : builder.emit(Op.Undefined, NO_SOURCE),
		);
		for (const { family: name, slot } of exports)
			values.push(
				family(name),
				slot === undefined
					? builder.emit(Op.Undefined, NO_SOURCE)
					: builder.number(slot, NO_SOURCE),
			);
		builder.emit(
			Op.Return,
			NO_SOURCE,
			builder.emit(Op.Array, NO_SOURCE, 0, builder.operandList(values), values.length),
		);
	}

	/**
	 * The entry launcher: it evaluates the entry body, after the module initialization
	 * linking puts ahead of it. Eval code's launcher returns the body's completion value.
	 */
	lowerLauncher(): void {
		const builder = this.builder;
		if (this.#context.loaded) {
			this.#returnLoaded(this.#context.loaded);
			this.#finish(false);
			return;
		}
		const values = this.#context.evalBindings
			? [builder.emit(Op.Param, NO_SOURCE, 0)]
			: [];
		const value = builder.emit(
			Op.Call,
			NO_SOURCE,
			builder.callee({ kind: "local", family: MODULE_BODY }),
			builder.operandList(values),
			values.length,
		);
		if (this.#context.evalCode || this.#context.runtimeScript)
			builder.emit(Op.Return, NO_SOURCE, value);
		this.#finish(false);
	}

	lowerImportReader(
		name: string,
		binding: Extract<ModuleBinding, { kind: "import" | "namespace" }>,
	): void {
		this.builder.emit(Op.Return, NO_SOURCE, this.#readImport(name, binding, NO_SOURCE));
		this.#finish(false);
	}

	lowerFunction(
		node:
			| ESTree.FunctionDeclaration
			| ESTree.FunctionExpression
			| ESTree.ArrowFunctionExpression,
		exported: boolean,
	): void {
		if (this.#context.json && this.name === COMMONJS_WRAPPER) {
			const builder = this.builder;
			const module = builder.emit(Op.Param, NO_SOURCE, CommonJSParameter.module);
			const text = this.#context.text.replace(/^\uFEFF/u, "");
			const broken = jsonErrorOffset(text);
			if (broken !== undefined) {
				const { line, column } = locate(lineStarts(text), broken);
				this.#runtime("syntaxError", NO_SOURCE, [
					builder.emit(
						Op.Add,
						NO_SOURCE,
						builder.emit(
							Op.GetNamed,
							NO_SOURCE,
							module,
							builder.propertyName("filename"),
						),
						this.#string(node, `: invalid JSON at line ${line}, column ${column + 1}`),
					),
				]);
			}
			const value = this.#runtime("jsonModule", NO_SOURCE, [this.#string(node, text)]);
			builder.emit(
				Op.SetNamed,
				NO_SOURCE,
				module,
				builder.propertyName("exports"),
				value,
			);
			this.#finish(exported);
			return;
		}
		if (this.#outer === undefined && !this.#context.closureFree.has(node))
			findCells(node, this.#context.cells, this.#context.late);
		this.#enterScope(node);
		const constructor = this.#classFunction;
		this.#markEvalScope([node]);
		this.#strict =
			((this.#outer && this.#outer.#strict) ??
				(this.#context.strict && this.name !== COMMONJS_WRAPPER)) ||
			(node.body?.type === "BlockStatement" && hasStrictDirective(node.body.body));
		// CreateDynamicFunction sets a display name without a named expression's self binding.
		if (
			node.type === "FunctionExpression" &&
			node.id &&
			node !== this.#context.dynamicFunction
		) {
			this.#declare(node.id.name, "const", false).functionName = true;
			const position = node.start ?? 0;
			const self = this.owner
				? this.builder.emit(Op.Invocation, position, 1)
				: this.builder.emit(
						Op.FunctionValue,
						position,
						this.builder.callee({ kind: "local", family: this.name }),
					);
			this.#initialize(node.id.name, self);
			this.#enterScope(node);
			this.#markEvalScope([node]);
		}
		if (constructor?.constructorKind === "derived") {
			const receiver = this.#declare("this", "let");
			this.#receiverBinding = receiver;
			this.#initialize("this", this.builder.emit(Op.This, node.start ?? 0));
		}
		if (constructor?.constructorKind === "base")
			this.#initializeInstance(constructor, this.#this(node.start ?? 0));
		// Boxing happens once even when the receiver escapes through an arrow.
		const source = this.#context.text.slice(node.start, node.end);
		if (
			this.#receiver &&
			!this.#strict &&
			(source.length === 0 ||
				screenIncludes(syntaxProfile, "sloppy-receiver-screen", source, "this") ||
				screenIncludes(syntaxProfile, "sloppy-receiver-screen", source, "super") ||
				this.#context.containsEval?.has(node) === true)
		) {
			this.#declare("<receiver>", "const", false);
			this.#initialize(
				"<receiver>",
				this.#runtime("sloppyThis", node.start ?? 0, [
					this.builder.emit(Op.This, node.start ?? 0),
				]),
			);
			this.#receiverBinding = this.#lookup("<receiver>");
		}
		if ("generator" in node && node.generator) this.#generator = { async: node.async };
		// Before the parameters, whose `require` reads the main module when it is created.
		if (this.name === COMMONJS_WRAPPER && this.#context.entry)
			this.#runtime("setMainModule", NO_SOURCE, [
				this.builder.emit(Op.Param, NO_SOURCE, CommonJSParameter.module),
			]);
		const evalOwners = this.#context.evalOwners;
		const parameterEval =
			!this.#strict && node.params.some((param) => evalOwners?.has(param));
		const bodyEval =
			!this.#strict &&
			node.body !== null &&
			node.body !== undefined &&
			evalOwners?.has(node.body);
		const separate = node.params.some(hasBindingInitializer);
		if (parameterEval || (bodyEval && !separate)) this.#createEvalVariables();
		if (parameterEval && separate) {
			// Parameter bindings are lexical to their initializers. An eval var
			// must traverse this record before it reaches the function record.
			this.#enterScope(node);
			this.#markEvalScope([node]);
		}
		this.#tailLoop = this.#startTailLoop(node);
		this.#parameters(node);
		if (this.#generator) {
			const position = node.body?.start ?? 0;
			this.#suspend(
				this.builder.emit(Op.Undefined, position),
				position,
				Suspension.start,
			);
		}
		if (constructor?.defaultDerived) this.#constructSuper(node, [], true);
		if (node.body?.type === "BlockStatement") {
			this.#functionBody(node.body.body, node.params, bodyEval === true && separate);
		} else if (node.body) {
			if (bodyEval && separate) {
				this.#enterScope();
				this.#createEvalVariables();
			}
			this.#returnExpression(node.body, node.body.start ?? 0);
		}
		if (this.#async) this.#settle();
		this.#finish(exported);
	}

	/**
	 * Strict code has to reuse the frame of a tail call. A function's calls to itself
	 * do so by jumping back to where its parameters are bound, which gives every round
	 * its own bindings for closures to capture. `this`, `arguments` and `new.target`
	 * describe the first call only, so a function that reads its own keeps calling.
	 */
	#startTailLoop(
		node:
			| ESTree.FunctionDeclaration
			| ESTree.FunctionExpression
			| ESTree.ArrowFunctionExpression,
	): TailLoop | undefined {
		const { body } = node;
		if (
			!body ||
			!this.#strict ||
			node.async ||
			this.#generator ||
			this.#classFunction ||
			this.#context.containsEval?.has(node) ||
			node.params.some(({ type }) => type === "RestElement")
		)
			return undefined;
		const constant =
			node.type === "FunctionDeclaration"
				? undefined
				: this.#outer && this.#outer.#constantFunctions.get(node);
		const source = this.#context.text.slice(body.start, body.end);
		const names = [
			node.type === "FunctionExpression" ? node.id?.name : undefined,
			constant?.name,
			this.#isModuleConstant() ? this.name : undefined,
		].filter((name) => name !== undefined && source.includes(name));
		if (names.length === 0) return undefined;
		const tails = new Set<ESTree.Node>();
		const collect = (expression: ESTree.Expression): boolean => {
			let found = false;
			switch (expression.type) {
				case "CallExpression":
					found =
						!expression.optional &&
						expression.callee.type === "Identifier" &&
						names.includes(expression.callee.name) &&
						!expression.arguments.some(({ type }) => type === "SpreadElement");
					break;
				case "ConditionalExpression":
					found = collect(expression.consequent);
					found = collect(expression.alternate) || found;
					break;
				case "LogicalExpression":
					found = collect(expression.right);
					break;
				case "SequenceExpression":
					found = collect(expression.expressions.at(-1)!);
			}
			if (found) tails.add(expression);
			return found;
		};
		if (body.type === "BlockStatement")
			walkSyntax(
				body,
				(statement) => {
					if (statement.type === "ReturnStatement" && statement.argument)
						collect(statement.argument);
				},
				true,
			);
		else collect(body);
		if (tails.size === 0 || (this.#receiver && readsInvocation(node))) return undefined;
		const builder = this.builder;
		const args = node.params.map((param, index) => {
			const variable = builder.newVariable();
			builder.write(variable, builder.emit(Op.Param, param.start ?? 0, index));
			return variable;
		});
		const header = builder.enterLoop(node.start ?? 0);
		return { header, args, tails, constant };
	}

	/** Whether this family is the function a module's `const` always holds. */
	#isModuleConstant(): boolean {
		const binding = this.#context.scope.get(this.name);
		return (
			this.owner === null &&
			((binding?.kind === "function" && binding.immutable) ||
				(binding?.kind === "state" && !binding.mutable)) &&
			binding.family === this.name
		);
	}

	/** Whether `name` always holds the function being lowered. */
	#isSelf(name: string): boolean {
		const own = this.#lookup(name);
		if (own) return own.functionName === true;
		const outer = this.#outerBinding(name);
		if (outer) return outer === this.#tailLoop?.constant;
		return name === this.name && this.#isModuleConstant();
	}

	#returnExpression(node: ESTree.Expression, position: number): void {
		if (!this.#returnTail(node, position)) this.#return(this.#expression(node), position);
	}

	/**
	 * Returns `node` through the tail loop when it may end in the function's call to
	 * itself. A `try` or iterator still has work to do after such a call, so inside one
	 * it is no tail call.
	 */
	#returnTail(node: ESTree.Expression, position: number): boolean {
		const loop = this.#tailLoop;
		if (!loop?.tails.has(node) || this.#protections.length > 0) return false;
		const builder = this.builder;
		const arm = (block: number, expression: ESTree.Expression) => {
			builder.seal(block);
			builder.switchTo(block);
			this.#returnExpression(expression, position);
		};
		switch (node.type) {
			case "CallExpression": {
				if (node.callee.type !== "Identifier" || !this.#isSelf(node.callee.name))
					return false;
				const at = this.#positionOf(node);
				const values = this.#values(node.arguments);
				for (const [index, variable] of loop.args.entries())
					builder.write(variable, values[index] ?? builder.emit(Op.Undefined, at));
				builder.jump(loop.header, at);
				return true;
			}
			case "ConditionalExpression": {
				const then = builder.newBlock();
				const otherwise = builder.newBlock();
				const at = node.start ?? 0;
				this.#condition(node.test, then, otherwise, at);
				arm(then, node.consequent);
				arm(otherwise, node.alternate);
				return true;
			}
			case "LogicalExpression": {
				const left = this.#expression(node.left);
				const right = builder.newBlock();
				const done = builder.newBlock();
				this.#logicalBranch(node.operator, left, right, done, node.start ?? 0);
				builder.seal(done);
				builder.switchTo(done);
				this.#return(left, position);
				arm(right, node.right);
				return true;
			}
			case "SequenceExpression":
				for (const expression of node.expressions.slice(0, -1))
					this.#expression(expression);
				this.#returnExpression(node.expressions.at(-1)!, position);
				return true;
			default:
				return false;
		}
	}

	/**
	 * Creates an async function's result promise and protects the rest of the body,
	 * so that an exception rejects the promise instead of leaving the call.
	 */
	#startAsync(position: number): void {
		const builder = this.builder;
		const start = builder.newBlock();
		builder.jump(start, position);
		builder.seal(start);
		builder.switchTo(start);
		const promise = this.#runtime("asyncStart", position, []);
		const rescue: CatchProtection = {
			kind: "catch",
			landing: builder.newBlock(),
			entry: builder.newBlock(),
			thrown: builder.newVariable(),
		};
		this.#protections.push(rescue);
		// A checked block throws only at its end, so the protected body starts its own.
		const body = builder.newBlock();
		builder.jump(body, position);
		builder.seal(body);
		builder.switchTo(body);
		builder.protect(rescue.landing);
		this.#async = { promise, rescue };
	}

	/** Ends an async function's body: completing resolves its promise with undefined, throwing rejects it. */
	#settle(): void {
		const builder = this.builder;
		const { promise, rescue } = this.#async!;
		if (!builder.terminated)
			this.#return(builder.emit(Op.Undefined, NO_SOURCE), NO_SOURCE);
		this.#protections.pop();
		builder.protect(undefined);
		this.#land(rescue, NO_SOURCE);
		builder.seal(rescue.entry);
		if (!builder.entered(rescue.entry)) return;
		builder.switchTo(rescue.entry);
		this.#runtime("asyncReject", NO_SOURCE, [
			promise,
			builder.read(rescue.thrown, NO_SOURCE),
		]);
		builder.emit(Op.Return, NO_SOURCE, promise);
	}

	#functionBody(
		statements: ReadonlyArray<ESTree.Statement>,
		params: ReadonlyArray<ESTree.Parameter>,
		separateEvalVariables = false,
	): void {
		const first = statements[0]?.start ?? 0;
		const end = statements.at(-1)?.end ?? first;
		const source = this.#context.text.slice(first, end);
		const hasVar = screenIncludes(
			syntaxProfile,
			"function-hoisting-screen",
			source,
			"var",
		);
		const hasFunction = screenIncludes(
			syntaxProfile,
			"function-hoisting-screen",
			source,
			"function",
		);
		if (!hasVar && !hasFunction && !separateEvalVariables) {
			this.#block(statements);
			return;
		}
		const functions = functionsOf(statements);
		const parameters = this.#scopes.at(-1)!;
		const separate = params.some(hasBindingInitializer);
		if (separate) {
			this.#enterScope(statements);
			this.#markEvalScope(statements);
			this.#variableScope = undefined;
			if (separateEvalVariables) this.#createEvalVariables();
		}
		const variables = this.#scopes.at(-1)!;
		const declare = (name: string, copy = true) => {
			const prior = variables.get(name);
			if (prior) return prior;
			const parameter = copy ? parameters.get(name) : undefined;
			const value = parameter
				? this.#readBinding(parameter, NO_SOURCE)
				: this.builder.emit(Op.Undefined, NO_SOURCE);
			const binding = this.#declare(name, "let");
			this.#initialize(name, value);
			return binding;
		};
		if (hasVar)
			walkSyntax(
				statements,
				(node) => {
					if (node.type === "VariableDeclaration" && node.kind === "var")
						for (const declaration of node.declarations)
							for (const name of boundNames(declaration.id))
								declare(name, !functions.has(name));
				},
				true,
			);
		for (const name of functions.keys()) declare(name, false);
		if (!this.#strict && hasFunction) {
			const parameterNames = new Set(params.flatMap(boundNames));
			for (const node of annexBFunctions(statements, parameterNames)) {
				const name = node.id!.name;
				// Its var is the arguments object until the declaration runs.
				this.#annexB.set(node, declare(name, name === "arguments"));
			}
		}
		this.#variables = variables;
		this.#enterScope(statements);
		this.#declareLexical(statements);
		this.#runWith(functions, statements);
	}

	#reject(node: ESTree._Node, message: string): number {
		this.#context.reject(node, message);
		// Lowering continues so one pass reports every diagnostic; the module is
		// rejected before any of this code is emitted.
		return this.builder.emit(Op.Undefined, node.start ?? 0);
	}

	#finish(exported: boolean): void {
		if (!this.builder.terminated) {
			// A derived constructor returns `this` raw, empty before super(), for the
			// construct seam to check in the caller's realm.
			const value =
				this.#classFunction?.constructorKind === "derived"
					? this.#thisRaw(NO_SOURCE)
					: this.builder.emit(Op.Undefined, NO_SOURCE);
			this.builder.emit(Op.Return, NO_SOURCE, value);
		}
		const lap = activeLoweringLap;
		lap?.("ssa");
		const ir = this.builder.finish(this.#strict);
		lap?.("finish");
		this.#context.lowered.set(this.name, {
			ir,
			lowering: this,
			exported,
		});
	}

	/**
	 * Every parameter is in scope, uninitialized, before the first default runs, and
	 * each is initialized in order. Arguments are read up front, in the entry block;
	 * an async function creates its result promise after them, so that initializing a
	 * parameter rejects it instead of throwing.
	 */
	#parameters(
		node:
			| ESTree.FunctionDeclaration
			| ESTree.FunctionExpression
			| ESTree.ArrowFunctionExpression,
	): void {
		const { params } = node;
		const needsArguments =
			this.#receiver &&
			(this.#usesArguments(node) ||
				(this.#context.containsEval?.has(node) === true &&
					!params.some((param) => boundNames(param).includes("arguments"))));
		const simple = params.every((param) => param.type === "Identifier");
		const sloppyArguments = needsArguments && !this.#strict && simple;
		const mapped =
			sloppyArguments &&
			(this.#context.containsEval?.has(node) === true ||
				sharesParameters(params.flatMap(boundNames), node.body, {
					lockedArray: !this.#context.mutablePrimordials && this.#isGlobal("Array"),
					lockedPrototypes: !this.#context.mutablePrimordials,
				}));
		const bindings = this.#scopes.at(-1)!;
		const formals = params.map((param, index) => {
			const position = param.start ?? 0;
			const rest = param.type === "RestElement";
			const target =
				param.type === "AssignmentPattern"
					? param.left
					: param.type === "RestElement"
						? param.argument
						: param;
			for (const name of boundNames(target))
				if (!bindings.has(name))
					this.#declare(name, "param", mapped || undefined, mapped);
			return {
				target,
				argument: this.#tailLoop
					? this.builder.read(this.#tailLoop.args[index]!, position)
					: rest
						? this.builder.emit(Op.Rest, position, index)
						: this.builder.current === 0
							? // In order, since a CommonJS wrapper has set the main module by now.
								this.builder.emit(Op.Param, position, index)
							: // Field initializers run first and may have left the entry block.
								this.builder.atEntry(Op.Param, position, index),
				initializer: param.type === "AssignmentPattern" ? param.right : undefined,
				position,
			};
		});
		if (needsArguments) {
			const position = node.start ?? 0;
			const builder = this.builder;
			let args: number;
			if (this.name === COMMONJS_WRAPPER) {
				// The wrapper's require comes from the prepared module graph. Its
				// unmapped arguments object must expose that same function.
				const operands = formals.map(({ argument }) => argument);
				args = builder.emit(
					Op.Array,
					position,
					0,
					builder.operandList(operands),
					operands.length,
				);
			} else args = builder.emit(Op.Rest, position, 0);
			const values = [
				args,
				builder.emit(Op.Boolean, position, Number(sloppyArguments)),
				sloppyArguments
					? this.builder.emit(Op.Invocation, position, 1)
					: this.builder.emit(Op.Undefined, position),
			];
			if (mapped) {
				const names = params.flatMap(boundNames);
				const last = new Map(names.map((name, index) => [name, index]));
				for (const [index, name] of names.entries())
					values.push(
						index === last.get(name)
							? this.#rawBinding(bindings.get(name)!, position)
							: this.builder.emit(Op.Undefined, position),
					);
			}
			this.#declare("arguments", "let");
			this.#initialize("arguments", this.#runtime("argumentsObject", position, values));
		}
		if (node.async && !this.#generator) this.#startAsync(node.start ?? 0);
		for (const { target, argument, initializer, position } of formals) {
			const value = initializer
				? this.#withDefault(
						argument,
						initializer,
						target.type === "Identifier" ? target.name : "",
						position,
					)
				: argument;
			this.#bind(target, value, { text: undefined, nested: false, at: position });
		}
	}

	#usesArguments(
		node:
			| ESTree.FunctionDeclaration
			| ESTree.FunctionExpression
			| ESTree.ArrowFunctionExpression,
	): boolean {
		const source = this.#context.text.slice(node.start, node.end);
		if (
			!screenIncludes(syntaxProfile, "arguments-screen", source, "arguments") &&
			!screenIncludes(syntaxProfile, "arguments-screen", source, "\\")
		)
			return false;
		const { params, body } = node;
		if (params.some((param) => boundNames(param).includes("arguments"))) return false;
		if (
			body?.type === "BlockStatement" &&
			!params.some(hasBindingInitializer) &&
			body.body.some(
				(statement) =>
					(statement.type === "FunctionDeclaration" &&
						statement.id?.name === "arguments") ||
					lexicalNames(statement).includes("arguments"),
			)
		)
			return false;
		return [...params, body].some((part) => part && readsArguments(part));
	}

	/**
	 * `value`, or the default `initializer` when `value` is undefined. An anonymous
	 * function as the default takes `name`, the binding it initializes.
	 */
	#withDefault(
		value: number,
		initializer: ESTree.Expression,
		name: string | undefined,
		position: number,
	): number {
		const builder = this.builder;
		const result = builder.newVariable();
		builder.write(result, value);
		const missing = builder.emit(
			Op.StrictEq,
			position,
			value,
			builder.emit(Op.Undefined, position),
		);
		const fill = builder.newBlock();
		const join = builder.newBlock();
		builder.branch(missing, fill, join, position);
		builder.seal(fill);
		builder.switchTo(fill);
		builder.write(result, this.#expression(initializer, name));
		builder.jump(join, position);
		builder.seal(join);
		builder.switchTo(join);
		return builder.read(result, position);
	}

	#declare(
		name: string,
		kind: Binding["kind"],
		cell?: boolean,
		indirectArgument = false,
	): Binding {
		const declared = (this.#declarations.get(name) ?? 0) + 1;
		this.#declarations.set(name, declared);
		const key = declared === 1 ? name : `${name}#${declared}`;
		const scope = this.#scopes.at(-1)!;
		const captured = this.#scopeCells.get(scope)?.get(name);
		const binding: Binding = {
			name,
			variable: this.builder.newVariable(),
			key,
			owner: this.name,
			kind,
			storage: undefined,
			captured,
			initialized: false,
		};
		scope.set(name, binding);
		if (
			(cell ?? captured !== undefined) ||
			(!name.startsWith("<") && this.#evalScopes.has(scope))
		) {
			// Mapped arguments refer to slot zero of each parameter's environment.
			let context = indirectArgument ? undefined : this.#scopeContexts.get(scope);
			if (!context) {
				const count = this.builder.number(1, NO_SOURCE);
				context = { binding, count, slots: 0 };
				this.builder.write(
					binding.variable,
					this.#runtime("newContext", NO_SOURCE, [count]),
				);
				if (!indirectArgument) this.#scopeContexts.set(scope, context);
			}
			binding.storage = { context, slot: context.slots++ };
			this.builder.setNumber(context.count, context.slots);
		}
		return binding;
	}

	/** `syntax` is what `findCells` keeps the cells of the scope under. */
	#enterScope(syntax?: object): void {
		const scope = new Map<string, Binding>();
		this.#scopes.push(scope);
		const cells = syntax && this.#context.cells.get(syntax);
		if (cells) this.#scopeCells.set(scope, cells);
	}

	#createEvalVariables(): void {
		const scope = this.#scopes.at(-1)!;
		this.#variableScope = scope;
		this.#observesEvalVariables = true;
		this.#declare(EVAL_VARIABLES, "const", false);
		this.#initialize(EVAL_VARIABLES, this.#nullPrototypeObject(NO_SOURCE));
	}

	#markEvalScope(nodes: ReadonlyArray<ESTree.Node>): void {
		const contains = this.#context.containsEval;
		if (contains && nodes.some((node) => contains.has(node)))
			this.#evalScopes.add(this.#scopes.at(-1)!);
	}

	#lookup(name: string): Binding | undefined {
		for (let index = this.#scopes.length - 1; index >= 0; index--) {
			const binding = this.#scopes[index]!.get(name);
			if (binding) return binding;
		}
		return undefined;
	}

	/** A binding of the family that creates this closure. */
	#outerBinding(name: string): Binding | undefined {
		const outer = this.#outer;
		return outer === undefined
			? undefined
			: (outer.#lookup(name) ?? outer.#outerBinding(name));
	}

	/** Whether `name` resolves to no local, captured or module binding. */
	#isGlobal(name: string): boolean {
		return (
			this.#lookup(name) === undefined &&
			this.#outerBinding(name) === undefined &&
			!this.#context.scope.has(name) &&
			!this.#context.evalBindings?.has(name)
		);
	}

	#block(statements: ReadonlyArray<ESTree.Statement>, syntax: object = statements): void {
		this.#enterScope(syntax);
		this.#statements(statements);
		this.#scopes.pop();
	}

	lowerInstantiation(functions: ReadonlyArray<ESTree.FunctionDeclaration>): void {
		for (const declaration of functions) {
			const name = declaration.id!.name;
			const value = this.builder.emit(
				Op.FunctionValue,
				declaration.start ?? 0,
				this.builder.callee({ kind: "local", family: name }),
			);
			this.#initialize(name, value);
		}
		this.#finish(false);
	}

	#statements(statements: ReadonlyArray<ESTree.Statement>): void {
		this.#declareLexical(statements);
		// The functions of a module have cells in its state or need none.
		const functions = this.#isTopLevel() ? new Map() : this.#declareFunctions(statements);
		this.#runWith(functions, statements);
	}

	#isTopLevel(): boolean {
		return this.kind === "module" && this.#scopes.length === 1;
	}

	/**
	 * Lexical declarations are in scope, but uninitialized, from the start of their block. The
	 * module's shared bindings live in its state instead.
	 */
	#declareLexical(statements: ReadonlyArray<ESTree.Statement>): void {
		this.#markEvalScope(statements);
		const declare = (name: string, kind: Binding["kind"]) => {
			if (!this.#isTopLevel() || this.#context.scope.get(name)?.kind !== "state")
				this.#declare(name, kind);
		};
		for (const statement of statements) {
			if (statement.type === "ClassDeclaration" && statement.id)
				declare(statement.id.name, "let");
			if (statement.type !== "VariableDeclaration") continue;
			const kind = lexicalKind(statement.kind);
			if (!kind) continue;
			for (const { id } of statement.declarations)
				for (const name of boundNames(id)) declare(name, kind);
		}
	}

	/** Has the names of the functions in a block without a value until those are made. */
	#declareFunctions(statements: ReadonlyArray<ESTree.Statement>): DeclaredFunctions {
		const functions = functionsOf(statements);
		for (const name of functions.keys()) this.#declare(name, "let");
		return functions;
	}

	/** Runs `statements`, making each of their `functions` before it can be used. */
	#runWith(
		functions: DeclaredFunctions,
		statements: ReadonlyArray<ESTree.Statement>,
	): void {
		// A direct eval can use any name, so there every function is made at the start.
		const late = this.#evalScopes.has(this.#scopes.at(-1)!)
			? undefined
			: this.#context.late.get(statements);
		if (late === undefined) this.#makeFunctions(functions, functions.keys());
		else this.#makeFunctions(functions, late.get(undefined) ?? []);
		this.#run(statements, (statement) => {
			const names = late?.get(statement);
			if (names) this.#makeFunctions(functions, names);
		});
	}

	/** Makes the functions called `names`, which can all use each other. */
	#makeFunctions(functions: DeclaredFunctions, names: Iterable<string>): void {
		const bindings = [...names].map((name) => this.#lookup(name)!);
		const settle = this.#tie(bindings);
		for (const binding of bindings) {
			const value = this.#ordinaryFunction(functions.get(binding.name)!, binding.name);
			if (binding.initialized) this.#assign(binding, value);
			else this.#initialize(binding.name, value);
		}
		settle();
	}

	#run(
		statements: ReadonlyArray<ESTree.Statement>,
		prepare?: (statement: ESTree.Statement) => void,
	): void {
		this.#resourceScope(scopeDisposal(statements), statements[0]?.start ?? 0, () => {
			for (const statement of statements) {
				prepare?.(statement);
				this.#statement(statement);
			}
		});
	}

	#completeWith(value: number | undefined, position: number): void {
		if (this.#completion === undefined || this.builder.terminated) return;
		this.builder.write(
			this.#completion,
			value ?? this.builder.emit(Op.Undefined, position),
		);
	}

	#statement(statement: ESTree.Statement, labels?: ReadonlyArray<string>): void {
		const builder = this.builder;
		const position = statement.start ?? 0;
		switch (statement.type) {
			case "IfStatement":
			case "WhileStatement":
			case "DoWhileStatement":
			case "ForStatement":
			case "ForInStatement":
			case "ForOfStatement":
			case "SwitchStatement":
			case "WithStatement":
				this.#completeWith(undefined, position);
		}
		switch (statement.type) {
			case "EmptyStatement":
				return;
			case "ExpressionStatement":
				this.#completeWith(this.#expression(statement.expression), position);
				return;
			case "BlockStatement":
				this.#block(statement.body);
				return;
			case "ReturnStatement": {
				if (this.kind === "module") {
					this.#reject(statement, "unsupported `return` at module level");
					return;
				}
				if (statement.argument && this.#returnTail(statement.argument, position)) return;
				const value = statement.argument
					? this.#expression(statement.argument)
					: builder.emit(Op.Undefined, position);
				this.#return(
					statement.argument && this.#generator?.async
						? this.#suspend(value, position)
						: value,
					position,
				);
				return;
			}
			case "ThrowStatement":
				this.#throw(this.#expression(statement.argument), position);
				return;
			case "WithStatement": {
				const object = this.#runtime("withObject", position, [
					this.#expression(statement.object),
				]);
				this.#enterScope();
				this.#declare(WITH_OBJECT, "const", false);
				this.#initialize(WITH_OBJECT, object);
				this.#withDepth++;
				this.#nested(statement.body);
				this.#withDepth--;
				this.#scopes.pop();
				return;
			}
			case "TryStatement":
				this.#try(statement);
				return;
			case "ClassDeclaration":
				if (statement.id) this.#initialize(statement.id.name, this.#class(statement));
				else this.#reject(statement, "unsupported anonymous class declaration");
				return;
			case "VariableDeclaration":
				this.#declaration(statement);
				return;
			case "IfStatement": {
				const then = builder.newBlock();
				const otherwise = builder.newBlock();
				const join = statement.alternate ? builder.newBlock() : otherwise;
				this.#condition(statement.test, then, otherwise, position);
				builder.seal(then);
				builder.switchTo(then);
				this.#nested(statement.consequent);
				builder.jump(join, position);
				if (statement.alternate) {
					builder.seal(otherwise);
					builder.switchTo(otherwise);
					this.#nested(statement.alternate);
					builder.jump(join, position);
				}
				builder.seal(join);
				builder.switchTo(join);
				return;
			}
			case "WhileStatement": {
				const header = builder.enterLoop(position);
				const body = builder.newBlock();
				const exit = builder.newBlock();
				this.#condition(statement.test, body, exit, position);
				builder.seal(body);
				builder.switchTo(body);
				this.#loopBody(statement.body, exit, header, labels);
				builder.jump(header, position);
				builder.seal(header);
				builder.seal(exit);
				builder.switchTo(exit);
				return;
			}
			case "DoWhileStatement": {
				const body = builder.enterLoop(position);
				const test = builder.newBlock();
				const exit = builder.newBlock();
				this.#loopBody(statement.body, exit, test, labels);
				builder.jump(test, position);
				builder.seal(test);
				builder.switchTo(test);
				this.#condition(statement.test, body, exit, position);
				builder.seal(body);
				builder.seal(exit);
				builder.switchTo(exit);
				return;
			}
			case "ForStatement": {
				this.#enterScope(statement);
				this.#markEvalScope([statement]);
				const { init, test, update: step } = statement;
				const kind =
					init?.type === "VariableDeclaration" ? lexicalKind(init.kind) : undefined;
				if (init?.type === "VariableDeclaration" && kind) {
					for (const declarator of init.declarations)
						for (const name of boundNames(declarator.id)) this.#declare(name, kind);
				}
				const context =
					kind === "let" ? this.#scopeContexts.get(this.#scopes.at(-1)!) : undefined;
				const variables = this.#scopes.at(-1)!;
				const nextIteration = () => {
					for (const binding of variables.values()) binding.taken = false;
					if (!context) return;
					const variable = context.binding.variable;
					const prior = builder.read(variable, position);
					builder.write(variable, this.#runtime("copyContext", position, [prior]));
				};
				this.#resourceScope(
					init?.type === "VariableDeclaration" ? init.kind : undefined,
					position,
					() => {
						if (init?.type === "VariableDeclaration") this.#declaration(init);
						else if (init) this.#expression(init);
						nextIteration();
						const header = builder.enterLoop(position);
						const body = builder.newBlock();
						const update = builder.newBlock();
						const exit = builder.newBlock();
						if (test) this.#condition(test, body, exit, position);
						else builder.jump(body, position);
						builder.seal(body);
						builder.switchTo(body);
						this.#loopBody(statement.body, exit, update, labels);
						builder.jump(update, position);
						builder.seal(update);
						builder.switchTo(update);
						nextIteration();
						if (step) this.#expression(step);
						builder.jump(header, position);
						builder.seal(header);
						builder.seal(exit);
						builder.switchTo(exit);
					},
				);
				this.#scopes.pop();
				return;
			}
			case "BreakStatement":
			case "ContinueStatement": {
				const loop = statement.label
					? this.#labels?.get(statement.label.name)
					: this.#loops.at(-1);
				const target = statement.type === "BreakStatement" ? loop?.break : loop?.continue;
				if (!target) {
					this.#reject(statement, `unsupported ${statement.type} without a target`);
					return;
				}
				this.#jumpTo(target, position);
				return;
			}
			case "SwitchStatement":
				this.#switch(statement);
				return;
			case "ForInStatement":
				this.#forIn(statement, labels);
				return;
			case "ForOfStatement":
				this.#forOf(statement, labels);
				return;
			case "LabeledStatement":
				this.#labeled(statement);
				return;
			case "FunctionDeclaration":
				if (this.#annexB.has(statement)) {
					const binding = this.#annexB.get(statement)!;
					this.#assign(
						binding,
						this.#readBinding(this.#lookup(binding.name)!, position),
						position,
					);
				} else if (this.#evalBlockFunctions?.has(statement))
					this.#bindEvalBlockFunction(statement, position);
				else if (this.#scriptBlockFunctions?.has(statement))
					this.#bindGlobalBlockFunction(
						statement,
						this.#scriptBlockFunctions.get(statement),
						position,
					);
				return;
			// No debugger attaches to a native executable, so the statement has no effect.
			case "DebuggerStatement":
				return;
			default: {
				// Every statement type the parser declares is handled; one a newer parser
				// adds still stops the build rather than lowering to nothing.
				const unknown = statement as ESTree.Node;
				this.#reject(unknown, `unsupported statement ${unknown.type}`);
			}
		}
	}

	/**
	 * Annex B's evaluation of a block function in a script: the global var takes the
	 * function, where instantiation bound it; `flag` is the cell that says so.
	 */
	#bindGlobalBlockFunction(
		node: ESTree.FunctionDeclaration,
		flag: number | undefined,
		position: number,
	): void {
		const builder = this.builder;
		const name = node.id!;
		const assign = () =>
			this.#assignGlobal(
				name,
				this.#readBinding(this.#lookup(name.name)!, position),
				position,
			);
		if (flag === undefined) {
			assign();
			return;
		}
		const bound = this.#readCell(
			{ kind: "state", slot: flag, hoisted: true, mutable: true },
			position,
		);
		const then = builder.newBlock();
		const join = builder.newBlock();
		builder.branch(bound, then, join, position);
		builder.seal(then);
		builder.switchTo(then);
		assign();
		builder.jump(join, position);
		builder.seal(join);
		builder.switchTo(join);
	}

	#labeled(statement: ESTree.LabeledStatement): void {
		const labels: Array<string> = [];
		let body: ESTree.Statement = statement;
		while (body.type === "LabeledStatement") {
			labels.push(body.label.name);
			body = body.body;
		}
		switch (body.type) {
			case "WhileStatement":
			case "DoWhileStatement":
			case "ForStatement":
			case "ForInStatement":
			case "ForOfStatement":
				this.#statement(body, labels);
				return;
			case "FunctionDeclaration":
				// Its enclosing block or body instantiated it.
				this.#statement(body);
				return;
		}
		const builder = this.builder;
		const exit = builder.newBlock();
		const scopes = (this.#labels ??= new Map());
		const scope = {
			break: { block: exit, depth: this.#protections.length },
			continue: undefined,
		};
		for (const label of labels) scopes.set(label, scope);
		this.#statement(body);
		for (const label of labels) scopes.delete(label);
		builder.jump(exit, statement.start ?? 0);
		builder.seal(exit);
		builder.switchTo(exit);
	}

	/** The discriminant is outside the single lexical scope all cases share. */
	#switch(node: ESTree.SwitchStatement): void {
		const builder = this.builder;
		const position = node.start ?? 0;
		const discriminant = this.#expression(node.discriminant);
		this.#enterScope(node);
		this.#markEvalScope(node.cases);
		const statements = node.cases.flatMap(({ consequent }) => consequent);
		this.#declareLexical(statements);
		const functions = this.#declareFunctions(statements);
		this.#makeFunctions(functions, functions.keys());
		this.#resourceScope(scopeDisposal(statements), position, () => {
			const exit = builder.newBlock();
			const bodies = node.cases.map(() => builder.newBlock());
			node.cases.forEach((switchCase, index) => {
				if (switchCase.test === null) return;
				const at = switchCase.test.start ?? position;
				const matches = builder.emit(
					Op.StrictEq,
					at,
					discriminant,
					this.#expression(switchCase.test),
				);
				const next = builder.newBlock();
				builder.branch(matches, bodies[index]!, next, at);
				builder.seal(next);
				builder.switchTo(next);
			});
			const fallback = node.cases.findIndex((switchCase) => switchCase.test === null);
			builder.jump(fallback < 0 ? exit : bodies[fallback]!, position);
			this.#loops.push({
				break: { block: exit, depth: this.#protections.length },
				continue: this.#loops.at(-1)?.continue,
			});
			node.cases.forEach((switchCase, index) => {
				builder.seal(bodies[index]!);
				builder.switchTo(bodies[index]!);
				for (const statement of switchCase.consequent) this.#statement(statement);
				builder.jump(bodies[index + 1] ?? exit, position);
			});
			this.#loops.pop();
			builder.seal(exit);
			builder.switchTo(exit);
		});
		this.#scopes.pop();
	}

	#forIn(node: ESTree.ForInStatement, labels?: ReadonlyArray<string>): void {
		const builder = this.builder;
		const position = node.start ?? 0;
		const { left } = node;
		const declaration =
			left.type === "VariableDeclaration" ? left.declarations[0] : undefined;
		const target = declaration?.id ?? left;
		const kind = left.type === "VariableDeclaration" ? left.kind : undefined;
		if (kind !== undefined && kind !== "var" && kind !== "let" && kind !== "const") {
			this.#reject(left, `unsupported \`${kind}\` declaration`);
			return;
		}
		const lexical = kind === "let" || kind === "const";
		const names = declaration ? boundNames(declaration.id) : [];
		if (kind === "var" && declaration?.init)
			this.#declaration(left as ESTree.VariableDeclaration);
		this.#enterScope();
		this.#markEvalScope([node.right]);
		if (lexical) for (const name of names) this.#declare(name, kind);
		const object = this.#expression(node.right);
		this.#scopes.pop();
		const keys = this.#runtime("forInKeys", position, [object]);
		const length = builder.emit(
			Op.GetNamed,
			position,
			keys,
			builder.propertyName("length"),
		);
		const index = builder.newVariable();
		builder.write(index, builder.number(0, position));
		const header = builder.enterLoop(position);
		const test = builder.newBlock();
		const body = builder.newBlock();
		const exit = builder.newBlock();
		const current = builder.read(index, position);
		builder.branch(builder.emit(Op.Lt, position, current, length), test, exit, position);
		builder.seal(test);
		builder.switchTo(test);
		const key = builder.emit(Op.GetElement, position, keys, current);
		builder.write(
			index,
			builder.emit(Op.Add, position, current, builder.number(1, position)),
		);
		const present = this.#runtime("forInHas", position, [object, keys, key]);
		builder.branch(present, body, header, position);
		builder.seal(body);
		builder.switchTo(body);
		this.#enterScope(node);
		this.#markEvalScope([node.left, node.body]);
		this.#bindLoopValue(target as ESTree.Pattern, kind, key, left.start ?? position);
		this.#loopBody(node.body, exit, header, labels);
		this.#scopes.pop();
		builder.jump(header, position);
		builder.seal(header);
		builder.seal(exit);
		builder.switchTo(exit);
	}

	#bindLoopValue(
		target: ESTree.Pattern | ESTree.Expression,
		kind: DeclarationKind | undefined,
		value: number,
		position: number,
	): void {
		const lexical = kind && lexicalKind(kind);
		if (kind && lexical) {
			for (const name of boundNames(target)) this.#declare(name, lexical);
			this.#registerResource(kind, value, position);
			this.#bind(target, value, { text: ".for", nested: false, at: position });
			return;
		}
		this.#assignPatternTarget(target, value, position);
	}

	#assignPatternTarget(
		target: ESTree.BindingPattern | ESTree.Pattern | ESTree.Expression,
		value: number,
		position: number,
	): void {
		if (target.type === "Identifier")
			this.#writeIdentifier(target, value, position, this.#resolveEnvironment(target));
		else if (target.type === "MemberExpression") {
			const member = this.#member(target);
			if (member) this.#set(member, value, position);
		} else if (target.type === "CallExpression")
			this.#callTarget(target, "Invalid left-hand side in for-loop");
		else
			this.#bind(target, value, {
				text: ".for",
				nested: false,
				at: position,
				assignment: true,
			});
	}

	/**
	 * `for (... of iterable)` through the iterator protocol; the runtime steps a
	 * builtin array iterator without calling `next` while nothing could observe it.
	 * Leaving the body by `break`, `return` or a throw closes the iterator; a throw
	 * from the protocol itself does not.
	 */
	#forOf(node: ESTree.ForOfStatement, labels?: ReadonlyArray<string>): void {
		const builder = this.builder;
		const position = node.start ?? 0;
		if (node.await && !this.#async && !this.#generator?.async) {
			this.#reject(node, "unsupported top-level `for await`");
			return;
		}
		const { left } = node;
		const kind = left.type === "VariableDeclaration" ? left.kind : undefined;
		const target = left.type === "VariableDeclaration" ? left.declarations[0]!.id : left;
		// The iterable is evaluated with the loop's bindings in scope, uninitialized.
		this.#enterScope();
		this.#markEvalScope([node.right]);
		const lexical = kind && lexicalKind(kind);
		if (lexical) for (const name of boundNames(target)) this.#declare(name, lexical);
		const listed = node.await ? undefined : this.#entriesOf(node.right);
		const iterable = this.#expression(listed ?? node.right);
		this.#scopes.pop();
		const at = node.right.start ?? position;
		let record: number;
		if (listed)
			record = this.#runtime("entriesIterator", this.#positionOf(node.right), [iterable]);
		else {
			this.#nameValue("iterated", at, printedValue(node.right));
			record = this.#runtime(node.await ? "getAsyncIterator" : "getIterator", at, [
				iterable,
			]);
		}
		const header = builder.enterLoop(position);
		const body = builder.newBlock();
		const closing = builder.newBlock();
		const exit = builder.newBlock();
		const result = node.await
			? this.#runtime("iteratorResult", at, [
					this.#suspend(
						this.#iteratorInvoke(
							record,
							builder.number(ResumeMode.next, at),
							builder.emit(Op.Undefined, at),
							false,
							at,
						),
						at,
					),
				])
			: this.#runtime("iteratorStep", at, [record]);
		builder.branch(
			node.await
				? this.#iteratorField(result, "done", at)
				: builder.emit(Op.IsEmpty, at, result),
			exit,
			body,
			position,
		);
		builder.seal(body);
		builder.switchTo(body);
		const next = node.await ? this.#iteratorField(result, "value", at) : result;
		const cleanup = this.#enterFinally();
		this.#enterScope(node);
		this.#markEvalScope([node.left, node.body]);
		const depth = this.#protections.length;
		this.#resourceScope(kind, position, () => {
			this.#bindLoopValue(target, kind, next, left.start ?? position);
			this.#loopBody(node.body, closing, header, labels, depth);
		});
		this.#scopes.pop();
		builder.jump(header, position);
		this.#leaveFinally();
		this.#land(cleanup, position);
		builder.seal(header);
		this.#closeOnExit(cleanup, record, position, undefined, node.await);
		builder.seal(closing);
		if (builder.entered(closing)) {
			builder.switchTo(closing);
			this.#iteratorClose(record, position, node.await);
			builder.jump(exit, position);
		}
		builder.seal(exit);
		builder.switchTo(exit);
	}

	/** The body of `if` or a loop: a statement in its own block scope. */
	#nested(statement: ESTree.Statement): void {
		if (statement.type === "BlockStatement") this.#block(statement.body);
		else if (statement.type === "FunctionDeclaration")
			this.#block([statement], statement.id!);
		else this.#statement(statement);
	}

	#loopBody(
		statement: ESTree.Statement,
		breakTarget: number,
		continueTarget: number,
		labels?: ReadonlyArray<string>,
		depth = this.#protections.length,
	): void {
		const scope = {
			break: { block: breakTarget, depth },
			continue: { block: continueTarget, depth },
		};
		this.#loops.push(scope);
		const scopes = labels && (this.#labels ??= new Map());
		if (labels && scopes) for (const label of labels) scopes.set(label, scope);
		this.#nested(statement);
		if (labels && scopes) for (const label of labels) scopes.delete(label);
		this.#loops.pop();
	}

	/**
	 * `try` with its catch clause, finally block or both. The finally block is
	 * lowered once: every way into it sets a completion code, and after the block
	 * completes normally a dispatch on that code resumes the return, throw, break or
	 * continue it interrupted, from the finally's own position, so further finally
	 * blocks on the way run in turn. An abrupt finally block never reaches the
	 * dispatch, so its own completion replaces the one it interrupted.
	 */
	#try(node: ESTree.TryStatement): void {
		const builder = this.builder;
		const position = node.start ?? 0;
		const { handler, finalizer } = node;
		const param = handler?.param ?? null;
		const cleanup: FinallyProtection | undefined = finalizer
			? {
					kind: "finally",
					written: true,
					landing: builder.newBlock(),
					entry: builder.newBlock(),
					completion: builder.newVariable(),
					value: builder.newVariable(),
					codes: new Set(),
					targets: [],
				}
			: undefined;
		const rescue: CatchProtection | undefined = handler
			? {
					kind: "catch",
					written: true,
					landing: builder.newBlock(),
					entry: builder.newBlock(),
					thrown: builder.newVariable(),
				}
			: undefined;
		const after = builder.newBlock();
		if (cleanup) this.#protections.push(cleanup);
		if (rescue) this.#protections.push(rescue);
		// The entry block takes operations placed at the function's start, so protected
		// code starts a block of its own.
		const body = builder.newBlock();
		builder.jump(body, position);
		builder.seal(body);
		builder.switchTo(body);
		builder.protect(this.#protections.at(-1)!.landing);
		this.#completeWith(undefined, position);
		this.#block(node.block.body);
		this.#leave(cleanup, after, position);
		if (handler && rescue) {
			this.#protections.pop();
			builder.protect(this.#protections.at(-1)?.landing);
			this.#land(rescue, position);
			builder.seal(rescue.entry);
			builder.switchTo(rescue.entry);
			this.#completeWith(undefined, position);
			this.#enterScope(handler);
			this.#markEvalScope([handler]);
			if (param?.type === "Identifier") this.#simpleCatchScopes.add(this.#scopes.at(-1)!);
			if (param !== null) {
				const thrown = builder.read(rescue.thrown, position);
				for (const name of boundNames(param)) this.#declare(name, "let");
				// Binding runs under the outer protection, so a throw from a default
				// value or a non-object thrown value leaves this try statement. V8 reads
				// the thrown value's properties as a nested pattern would, and names it
				// `.catch` when an empty pattern requires an object.
				this.#bind(param, thrown, {
					text: ".catch",
					nested: true,
					at: param.start ?? position,
				});
			}
			this.#block(handler.body.body);
			this.#scopes.pop();
			this.#leave(cleanup, after, position);
		}
		if (finalizer && cleanup) {
			this.#protections.pop();
			builder.protect(this.#protections.at(-1)?.landing);
			this.#land(cleanup, position);
			builder.seal(cleanup.entry);
			builder.switchTo(cleanup.entry);
			// A finally block that completes normally keeps the completion it interrupted.
			const interrupted =
				this.#completion === undefined
					? undefined
					: builder.read(this.#completion, position);
			this.#completeWith(undefined, position);
			this.#block(finalizer.body);
			if (interrupted !== undefined) this.#completeWith(interrupted, position);
			this.#dispatch(cleanup, after, position);
		}
		builder.seal(after);
		builder.switchTo(after);
	}

	/** Completes a protected block or catch clause normally. */
	#leave(cleanup: FinallyProtection | undefined, after: number, position: number): void {
		if (cleanup) this.#complete(cleanup, Completion.normal, undefined, position);
		else this.builder.jump(after, position);
	}

	/** Lowers a handler's landing, once every exceptional edge into it exists. */
	#land(protection: Protection, position: number): void {
		const builder = this.builder;
		builder.seal(protection.landing);
		if (!builder.entered(protection.landing)) return;
		builder.switchTo(protection.landing);
		this.#complete(
			protection,
			Completion.throw,
			builder.emit(Op.Exception, position),
			position,
		);
	}

	/** Enters a handler with a completion, from the current block. */
	#complete(
		protection: Protection,
		code: number,
		value: number | undefined,
		position: number,
	): void {
		const builder = this.builder;
		if (builder.terminated) return;
		if (protection.kind === "catch") {
			if (code !== Completion.throw || value === undefined)
				throw new Error(`${this.name}: a catch clause entered without an exception`);
			builder.write(protection.thrown, value);
		} else {
			builder.write(protection.completion, builder.number(code, position));
			if (value !== undefined) builder.write(protection.value, value);
			protection.codes.add(code);
		}
		builder.jump(protection.entry, position);
	}

	/**
	 * After a finally block that completed normally: resumes what entered it, or
	 * continues at `after` for a normal completion.
	 */
	#dispatch(
		cleanup: FinallyProtection,
		after: number | undefined,
		position: number,
	): void {
		const builder = this.builder;
		if (builder.terminated) return;
		const codes = [...cleanup.codes].sort((left, right) => left - right);
		const normal = codes[0] === Completion.normal;
		const arms = normal ? codes.slice(1) : codes;
		const completion = arms.length > 0 ? builder.read(cleanup.completion, position) : -1;
		arms.forEach((code, at) => {
			if (!normal && at === arms.length - 1) {
				this.#resume(cleanup, code, position);
				return;
			}
			const taken = builder.newBlock();
			const rest = builder.newBlock();
			const matches = builder.emit(
				Op.StrictEq,
				position,
				completion,
				builder.number(code, position),
			);
			builder.branch(matches, taken, rest, position);
			builder.seal(taken);
			builder.switchTo(taken);
			this.#resume(cleanup, code, position);
			builder.seal(rest);
			builder.switchTo(rest);
		});
		if (!normal) return;
		if (after === undefined)
			throw new Error(`${this.name}: a normal completion entered an iterator cleanup`);
		builder.jump(after, position);
	}

	#resume(cleanup: FinallyProtection, code: number, position: number): void {
		const builder = this.builder;
		if (code === Completion.return)
			this.#return(builder.read(cleanup.value, position), position);
		else if (code === Completion.throw)
			this.#throw(builder.read(cleanup.value, position), position);
		else this.#jumpTo(cleanup.targets[code - Completion.jump]!, position);
	}

	/** `return value`, through every finally block on the way out. */
	#return(value: number, position: number): void {
		for (let at = this.#protections.length - 1; at >= 0; at--) {
			const protection = this.#protections[at]!;
			if (protection.kind === "finally") {
				this.#complete(protection, Completion.return, value, position);
				return;
			}
		}
		if (this.#async) {
			// Resolving never throws: a thenable's `then` that throws rejects the promise.
			const builder = this.builder;
			builder.protect(undefined);
			this.#runtime("asyncResolve", position, [this.#async.promise, value]);
			builder.emit(Op.Return, position, this.#async.promise);
			builder.protect(this.#protections.at(-1)?.landing);
			return;
		}
		// [[Construct]] checks a derived constructor's result only once the caller's
		// context runs again, so its errors belong to the caller's realm. The body
		// returns the raw result, with `this` (empty before super()) for undefined, and
		// the construct seam that restored the caller's realm checks it.
		if (this.#classFunction?.constructorKind === "derived")
			value = this.#runtime("derivedReturn", position, [value, this.#thisRaw(position)]);
		this.builder.emit(Op.Return, position, value);
	}

	/** `throw value`: to the innermost handler, or out of the function. */
	#throw(value: number, position: number): void {
		const protection = this.#protections.at(-1);
		if (protection) this.#complete(protection, Completion.throw, value, position);
		else this.builder.emit(Op.Throw, position, value);
	}

	/** A break or continue, through every finally block between it and its loop. */
	#jumpTo(target: JumpTarget, position: number): void {
		for (let at = this.#protections.length - 1; at >= target.depth; at--) {
			const protection = this.#protections[at]!;
			if (protection.kind !== "finally") continue;
			let index = protection.targets.findIndex((entry) => entry.block === target.block);
			if (index < 0) index = protection.targets.push(target) - 1;
			this.#complete(protection, Completion.jump + index, undefined, position);
			return;
		}
		this.builder.jump(target.block, position);
	}

	#resourceScope(
		kind: DeclarationKind | undefined,
		position: number,
		body: () => void,
	): void {
		const disposal = kind && disposalKind(kind);
		if (!disposal) {
			body();
			return;
		}
		const builder = this.builder;
		const capability = this.#runtime("newDisposeCapability", position, []);
		const outer = this.#disposeCapability;
		this.#disposeCapability = capability;
		const cleanup = this.#enterFinally();
		const after = builder.newBlock();
		body();
		this.#leave(cleanup, after, position);
		this.#disposeCapability = outer;
		this.#leaveFinally();
		this.#land(cleanup, position);
		builder.seal(cleanup.entry);
		if (builder.entered(cleanup.entry)) {
			builder.switchTo(cleanup.entry);
			const thrown = cleanup.codes.has(Completion.throw);
			const hasError = thrown
				? builder.emit(
						Op.StrictEq,
						position,
						builder.read(cleanup.completion, position),
						builder.number(Completion.throw, position),
					)
				: builder.emit(Op.Boolean, position, 0);
			const error = thrown
				? builder.read(cleanup.value, position)
				: builder.emit(Op.Undefined, position);
			if (disposal === "await using")
				this.#disposeAsync(capability, hasError, error, position);
			else this.#runtime("disposeScope", position, [capability, hasError, error]);
			this.#dispatch(cleanup, after, position);
		}
		builder.seal(after);
		builder.switchTo(after);
	}

	#registerResource(kind: DeclarationKind, value: number, position: number): void {
		const disposal = disposalKind(kind);
		if (!disposal) return;
		this.#runtime("addDisposableResource", position, [
			this.#disposeCapability!,
			value,
			this.builder.emit(Op.Boolean, position, Number(disposal === "await using")),
		]);
	}

	/** The runtime runs until the next required Await, or finishes with the accumulated completion. */
	#disposeAsync(
		capability: number,
		hasError: number,
		error: number,
		position: number,
	): void {
		const builder = this.builder;
		const rejected = builder.newVariable();
		const reason = builder.newVariable();
		builder.write(rejected, hasError);
		builder.write(reason, error);
		const header = builder.enterLoop(position);
		const pending = builder.newBlock();
		const done = builder.newBlock();
		const rescue: CatchProtection = {
			kind: "catch",
			landing: builder.newBlock(),
			entry: builder.newBlock(),
			thrown: builder.newVariable(),
		};
		const next = this.#runtime("disposeScopeStep", position, [
			capability,
			builder.read(rejected, position),
			builder.read(reason, position),
		]);
		builder.branch(builder.emit(Op.IsEmpty, position, next), done, pending, position);
		builder.seal(pending);
		builder.switchTo(pending);
		this.#protections.push(rescue);
		builder.protect(rescue.landing);
		this.#suspend(next, position);
		this.#leaveFinally();
		builder.write(rejected, builder.emit(Op.Boolean, position, 0));
		builder.write(reason, builder.emit(Op.Undefined, position));
		builder.jump(header, position);
		this.#land(rescue, position);
		builder.seal(rescue.entry);
		builder.switchTo(rescue.entry);
		builder.write(rejected, builder.emit(Op.Boolean, position, 1));
		builder.write(reason, builder.read(rescue.thrown, position));
		builder.jump(header, position);
		builder.seal(header);
		builder.seal(done);
		builder.switchTo(done);
	}

	#declaration(statement: ESTree.VariableDeclaration): void {
		const moduleVar = statement.kind === "var" && this.kind === "module";
		const functionVar = statement.kind === "var" && this.#variables !== undefined;
		// A script's var is a global object property, which its initializer assigns as
		// any other reference to the name would.
		const scriptVar = moduleVar && this.#context.script;
		if (!lexicalKind(statement.kind) && !moduleVar && !functionVar) {
			this.#reject(statement, `unsupported \`${statement.kind}\` declaration`);
			return;
		}
		const dynamicVar =
			((moduleVar || functionVar) && this.#withDepth > 0) ||
			(scriptVar && this.#context.evalCode);
		for (const declarator of statement.declarations) {
			const { id: target, init } = declarator;
			if ((moduleVar || functionVar) && init === null) continue;
			if (target.type === "Identifier") {
				const self = isFunctionValue(init) ? this.#lookup(target.name) : undefined;
				const settle = this.#tie(self ? [self] : []);
				if (dynamicVar || scriptVar) {
					const reference = this.#targetReference(target, init!);
					const value = this.#expression(init!, target.name);
					this.#writeTarget(target, value, declarator.start ?? 0, reference);
					settle();
					continue;
				}
				const module =
					this.kind === "module" ? this.#context.scope.get(target.name) : undefined;
				const family =
					module?.kind === "function" || module?.kind === "state"
						? module.family
						: undefined;
				if (statement.kind === "const" && init && self)
					this.#constantFunctions.set(init, self);
				const value =
					family !== undefined && isFunctionDeclarator(statement, declarator)
						? this.builder.emit(
								Op.FunctionValue,
								declarator.start ?? 0,
								this.builder.callee({ kind: "local", family }),
							)
						: init
							? this.#expression(
									init,
									target.name === DEFAULT_LOCAL ? "default" : target.name,
								)
							: this.builder.emit(Op.Undefined, declarator.start ?? 0);
				this.#registerResource(statement.kind, value, declarator.start ?? 0);
				// Annex B lets a catch parameter shadow a hoisted var during initialization.
				if (functionVar) this.#assignIdentifier(target, value, declarator.start ?? 0);
				else this.#initialize(target.name, value);
				settle();
			} else if (init) {
				const value = this.#expression(init);
				// V8 iterates at the token after `=`, a parenthesis included.
				const equals = tokenAt(this.#context.text, target.end ?? 0, "=", false);
				const at = tokenAt(this.#context.text, equals + 1, "", false);
				// It names a literal only where it iterates one, outside of parentheses.
				const literal = target.type === "ArrayPattern" && at === init.start;
				this.#bind(target, value, {
					text: renderedValue(init) ?? (literal ? printedLiteral(init) : undefined),
					nested: false,
					at,
					literal: init,
					...(dynamicVar || scriptVar || functionVar ? { assignment: true } : {}),
				});
			} else {
				this.#reject(
					target,
					`unsupported binding pattern ${target.type} without an initializer`,
				);
			}
		}
	}

	/** Initializes the declared names of `target`, a name or a pattern, from `value`. */
	#bind(
		target: ESTree.BindingPattern | ESTree.Pattern | ESTree.Expression,
		value: number,
		source: PatternSource,
	): void {
		switch (target.type) {
			case "Identifier":
				if (source.assignment) this.#assignPatternTarget(target, value, source.at);
				else this.#initialize(target.name, value);
				return;
			case "MemberExpression":
				if (source.assignment) this.#assignPatternTarget(target, value, source.at);
				else this.#reject(target, `unsupported binding pattern ${target.type}`);
				return;
			case "ObjectPattern":
				this.#objectPattern(target, value, source);
				return;
			case "ArrayPattern": {
				const elements = this.#literalElements(value, source.literal);
				if (elements) this.#bindElements(target, elements, source);
				else if (this.#simpleArrayPattern(target, source))
					this.#destructure(target, value, source);
				else this.#arrayPattern(target, value, source);
				return;
			}
			default:
				this.#reject(target, `unsupported binding pattern ${target.type}`);
		}
	}

	/**
	 * A default, if any, then the binding of one pattern element. `literal` is the expression
	 * that just made what `load` gives, if that is known.
	 */
	#bindElement(
		element: ESTree.BindingPattern | ESTree.Pattern | ESTree.Expression,
		load: () => number,
		source: PatternSource,
		literal?: ESTree.Expression,
	): void {
		const position = element.start ?? 0;
		const target = element.type === "AssignmentPattern" ? element.left : element;
		const initializer = element.type === "AssignmentPattern" ? element.right : undefined;
		const member =
			source.assignment && target.type === "MemberExpression"
				? this.#member(target)
				: undefined;
		const reference =
			source.assignment && target.type === "Identifier"
				? this.#targetReference(target)
				: undefined;
		const value = load();
		const bound = initializer
			? this.#withDefault(
					value,
					initializer,
					target.type === "Identifier" ? this.#nameFor(initializer, target) : undefined,
					position,
				)
			: value;
		if (member) this.#set(member, bound, position);
		else if (target.type === "Identifier" && reference)
			this.#writeTarget(target, bound, position, reference);
		else
			this.#bind(target, bound, {
				...nestedSource(source, position),
				literal: initializer ? undefined : literal,
			});
	}

	/**
	 * The values and expressions of the elements a pattern gets from `value`, when
	 * `literal` just made that array and iterating it runs no code of the program.
	 */
	#literalElements(
		value: number,
		literal: ESTree.Expression | undefined,
	): Array<LiteralElement> | undefined {
		if (this.#context.mutablePrimordials || literal?.type !== "ArrayExpression")
			return undefined;
		const elements = this.#withoutLiteralSpreads(literal.elements);
		if (elements.some((element) => element === null || element.type === "SpreadElement"))
			return undefined;
		return this.builder.operands(value).map((element, index) => ({
			value: element,
			literal: elements[index] as ESTree.Expression,
		}));
	}

	/** Binds an array pattern to the elements of a new array, without the array. */
	#bindElements(
		pattern: ESTree.ArrayPattern,
		elements: ReadonlyArray<LiteralElement>,
		source: PatternSource,
	): void {
		const { builder } = this;
		pattern.elements.forEach((element, index) => {
			if (element === null) return;
			const position = element.start ?? pattern.start ?? 0;
			if (element.type !== "RestElement") {
				const { value, literal } = elements[index] ?? {};
				const load = () => value ?? builder.emit(Op.Undefined, position);
				this.#bindElement(element, load, source, literal);
				return;
			}
			const rest = elements.slice(index).map(({ value }) => value);
			this.#bindElement(
				element.argument,
				() => builder.emit(Op.Array, position, 0, builder.operandList(rest), rest.length),
				source,
			);
		});
	}

	/**
	 * An object pattern reads each property in order, with GetV, and a rest
	 * property copies the own enumerable properties it did not name. The pattern
	 * a declaration or parameter binds first requires an object-coercible value,
	 * failing with V8's message for it; a nested pattern's property reads fail
	 * instead, as V8 lowers them.
	 */
	#objectPattern(
		pattern: ESTree.ObjectPattern,
		value: number,
		source: PatternSource,
	): void {
		const builder = this.builder;
		const [first] = pattern.properties;
		if (!source.nested || first === undefined) {
			const name =
				first?.type === "Property" && !first.computed
					? this.#staticKey(first.key)
					: undefined;
			const position =
				first === undefined
					? (pattern.start ?? 0)
					: ((first.type === "Property" ? first.key : first).start ?? 0);
			const text = (string: string | undefined) =>
				string === undefined
					? builder.emit(Op.Undefined, position)
					: this.#string(pattern, string);
			builder.emit(
				Op.Runtime,
				position,
				runtime("requireDestructurable"),
				builder.operandList([value, text(name?.text), text(source.text)]),
				3,
			);
		}
		const excluded: Array<number> = [];
		for (const property of pattern.properties) {
			if (property.type === "RestElement") {
				this.#bindElement(
					property.argument,
					() =>
						builder.emit(
							Op.Runtime,
							property.start ?? 0,
							runtime("objectRest"),
							builder.operandList([value, ...excluded]),
							excluded.length + 1,
						),
					source,
				);
				continue;
			}
			const position = property.key.start ?? 0;
			let member: Member;
			if (property.computed) {
				const key = builder.emit(
					Op.PropertyKey,
					position,
					value,
					this.#expression(property.key),
				);
				member = { kind: "element", object: value, key };
				excluded.push(key);
			} else {
				const key = this.#staticKey(property.key);
				if (key === undefined) return;
				if (key.index) {
					const index = builder.number(Number(key.text), position);
					member = { kind: "element", object: value, key: index };
					excluded.push(this.#string(property.key, key.text));
				} else {
					const text = this.#string(property.key, key.text);
					member = key.text.isWellFormed()
						? { kind: "named", object: value, name: builder.propertyName(key.text) }
						: { kind: "element", object: value, key: text };
					excluded.push(text);
				}
			}
			this.#bindElement(property.value, () => this.#get(member, position), source);
		}
	}

	/**
	 * A pattern key that is not computed: its property name, and whether the name is
	 * an array index, which the runtime keys as an element.
	 */
	#staticKey(
		key: ESTree.Expression | ESTree.PrivateIdentifier,
	): { text: string; index: boolean } | undefined {
		let text: string;
		if (key.type === "Identifier") text = key.name;
		else if (key.type === "Literal" && typeof key.value === "string") text = key.value;
		else if (
			key.type === "Literal" &&
			(typeof key.value === "number" || typeof key.value === "bigint")
		)
			text = String(key.value);
		else {
			this.#reject(key, `unsupported property key ${key.type}`);
			return undefined;
		}
		const number = Number(text);
		return {
			text,
			index:
				String(number) === text &&
				Number.isInteger(number) &&
				number >= 0 &&
				number < 2 ** 32 - 1,
		};
	}

	/**
	 * Whether `Destructure` binds it, which steps and closes the iterator before it binds
	 * any name or runs any default, and holds its elisions in the bits of a positive
	 * int32. The specification binds each name between two steps, so nothing the
	 * iterator's code does may depend on a name or change a default. An assignment also
	 * leaves the names before a step that throws written, for a `try` around it to read.
	 */
	#simpleArrayPattern(
		pattern: ESTree.ArrayPattern,
		{ assignment }: PatternSource,
	): boolean {
		if (assignment && this.#protections.some(({ written }) => written)) return false;
		const position = pattern.start ?? 0;
		const isPrivate = (target: ESTree.Node) =>
			target.type === "Identifier" &&
			(assignment
				? this.#isPrivateLocal(target)
				: !this.#reachableBefore(target.name, position));
		return pattern.elements.every((element, index) => {
			if (element === null) return index < 31;
			if (element.type !== "AssignmentPattern") return isPrivate(element);
			return (
				isPrivate(element.left) &&
				element.right !== undefined &&
				this.#iterationBlind(element.right)
			);
		});
	}

	/** Whether writing `node` cannot fail and no other code can ever read what it holds. */
	#isPrivateLocal(node: ESTree.Identifier): boolean {
		const binding = this.#lookup(node.name);
		return (
			binding?.initialized === true &&
			binding.storage === undefined &&
			binding.kind !== "const" &&
			!binding.functionName &&
			!this.#scopes.some((scope) => this.#evalScopes.has(scope)) &&
			!this.#hasEnvironmentObject(node.name)
		);
	}

	/**
	 * Whether other code can reach `name` before the pattern at `position` declares it:
	 * through the shared module state, a direct eval, or a closure that already exists, such
	 * as one that makes what the pattern reads. That one counts from where the pattern starts.
	 * A binding of a loop's body is a new one in each iteration, so a closure written
	 * after the pattern never holds the one the pattern declares.
	 */
	#reachableBefore(name: string, position: number): boolean {
		const binding = this.#lookup(name);
		if (binding === undefined) return true;
		if (binding.storage === undefined) return false;
		return (
			this.#scopes.some((scope) => this.#evalScopes.has(scope)) ||
			(binding.captured ?? 0) <= position
		);
	}

	/**
	 * An array pattern through the iterator protocol, as the specification orders
	 * it: each element steps the iterator, then runs its default and binds. When a
	 * default or a nested pattern throws, the iterator is closed unless it is done;
	 * when stepping throws, it is not.
	 */
	#arrayPattern(
		pattern: ESTree.ArrayPattern,
		value: number,
		source: PatternSource,
	): void {
		const { at, text: name } = source;
		const builder = this.builder;
		const position = pattern.start ?? 0;
		if (name !== undefined) this.#nameValue("iterated", at, name);
		const record = this.#runtime("getIterator", at, [value]);
		const done = builder.newVariable();
		builder.write(done, builder.emit(Op.Boolean, position, 0));
		const cleanup = this.#enterFinally();
		const step = (
			where: number,
			operation: "iteratorStep" | "iteratorSkip" = "iteratorStep",
		): number => {
			const result = builder.newVariable();
			builder.write(result, builder.emit(Op.Undefined, where));
			const live = builder.newBlock();
			const after = builder.newBlock();
			builder.branch(builder.read(done, where), after, live, where);
			builder.seal(live);
			builder.switchTo(live);
			const next = this.#unprotected(() =>
				builder.emit(
					Op.Runtime,
					where,
					runtime(operation),
					builder.operandList([record]),
					1,
				),
			);
			const finished = builder.newBlock();
			const yielded = builder.newBlock();
			builder.branch(builder.emit(Op.IsEmpty, where, next), finished, yielded, where);
			builder.seal(finished);
			builder.switchTo(finished);
			builder.write(done, builder.emit(Op.Boolean, where, 1));
			builder.jump(after, where);
			builder.seal(yielded);
			builder.switchTo(yielded);
			builder.write(result, next);
			builder.jump(after, where);
			builder.seal(after);
			builder.switchTo(after);
			return builder.read(result, where);
		};
		for (const element of pattern.elements) {
			if (element === null) {
				step(position, "iteratorSkip");
				continue;
			}
			const where = element.start ?? position;
			if (element.type !== "RestElement") {
				this.#bindElement(element, () => step(where), source);
				continue;
			}
			// Rest takes its assignment reference before it drains the iterator.
			const member =
				source.assignment && element.argument.type === "MemberExpression"
					? this.#member(element.argument)
					: undefined;
			const reference =
				source.assignment && element.argument.type === "Identifier"
					? this.#targetReference(element.argument)
					: undefined;
			const collected = builder.newVariable();
			const live = builder.newBlock();
			const empty = builder.newBlock();
			const after = builder.newBlock();
			builder.branch(builder.read(done, where), empty, live, where);
			builder.seal(live);
			builder.switchTo(live);
			builder.write(
				collected,
				this.#unprotected(() => this.#runtime("iteratorRest", where, [record])),
			);
			builder.write(done, builder.emit(Op.Boolean, where, 1));
			builder.jump(after, where);
			builder.seal(empty);
			builder.switchTo(empty);
			builder.write(
				collected,
				builder.emit(Op.Array, where, 0, builder.operandList([]), 0),
			);
			builder.jump(after, where);
			builder.seal(after);
			builder.switchTo(after);
			const rest = builder.read(collected, where);
			if (member) this.#set(member, rest, where);
			else if (element.argument.type === "Identifier" && reference)
				this.#writeTarget(element.argument, rest, where, reference);
			else this.#bind(element.argument, rest, nestedSource(source, where));
		}
		this.#leaveFinally();
		const open = builder.newBlock();
		const after = builder.newBlock();
		builder.branch(builder.read(done, position), after, open, position);
		builder.seal(open);
		builder.switchTo(open);
		builder.emit(
			Op.Runtime,
			position,
			runtime("iteratorClose"),
			builder.operandList([record]),
			1,
		);
		builder.jump(after, position);
		this.#land(cleanup, position);
		this.#closeOnExit(cleanup, record, position, done);
		builder.seal(after);
		builder.switchTo(after);
	}

	/**
	 * Starts a protected region whose cleanup runs before control leaves it abruptly.
	 */
	#enterFinally(): FinallyProtection {
		const builder = this.builder;
		const cleanup: FinallyProtection = {
			kind: "finally",
			landing: builder.newBlock(),
			entry: builder.newBlock(),
			completion: builder.newVariable(),
			value: builder.newVariable(),
			codes: new Set(),
			targets: [],
		};
		this.#protections.push(cleanup);
		// The entry block takes operations placed at the function's start, so protected
		// code starts a block of its own.
		const body = builder.newBlock();
		builder.jump(body, NO_SOURCE);
		builder.seal(body);
		builder.switchTo(body);
		builder.protect(cleanup.landing);
		return cleanup;
	}

	/** Ends the protected code; the normal completion continues outside it. */
	#leaveFinally(): void {
		this.#protections.pop();
		this.builder.protect(this.#protections.at(-1)?.landing);
	}

	/** Runs `emit` under the handler outside the innermost protection. */
	#unprotected<T>(emit: () => T): T {
		const builder = this.builder;
		builder.protect(this.#protections.at(-2)?.landing);
		const result = emit();
		builder.protect(this.#protections.at(-1)?.landing);
		return result;
	}

	#iteratorClose(
		record: number,
		position: number,
		async: boolean,
		quietly = false,
	): void {
		if (!async) {
			this.#runtime(quietly ? "iteratorCloseQuietly" : "iteratorClose", position, [
				record,
			]);
			return;
		}

		const builder = this.builder;
		const done = builder.newBlock();
		const close = builder.newBlock();
		const rescue: CatchProtection | undefined = quietly
			? {
					kind: "catch",
					landing: builder.newBlock(),
					entry: done,
					thrown: builder.newVariable(),
				}
			: undefined;
		if (rescue) {
			const attempt = builder.newBlock();
			builder.jump(attempt, position);
			builder.seal(attempt);
			builder.switchTo(attempt);
			this.#protections.push(rescue);
			builder.protect(rescue.landing);
		}
		const result = this.#iteratorInvoke(
			record,
			builder.number(ResumeMode.return, position),
			builder.emit(Op.Undefined, position),
			false,
			position,
		);
		builder.branch(builder.emit(Op.IsEmpty, position, result), done, close, position);
		builder.seal(close);
		builder.switchTo(close);
		this.#runtime("iteratorResult", position, [this.#suspend(result, position)]);
		builder.jump(done, position);
		if (rescue) {
			this.#protections.pop();
			builder.protect(this.#protections.at(-1)?.landing);
			this.#land(rescue, position);
		}
		builder.seal(done);
		builder.switchTo(done);
	}

	/**
	 * Lowers what an abrupt completion out of an iteration does: a throw closes the
	 * iterator quietly and rethrows, a return or a jump closes it and resumes, each
	 * unless `done` says the iterator finished. No completion continues after it.
	 */
	#closeOnExit(
		cleanup: FinallyProtection,
		record: number,
		position: number,
		done?: number,
		async = false,
	): void {
		const builder = this.builder;
		builder.seal(cleanup.entry);
		if (!builder.entered(cleanup.entry)) return;
		builder.switchTo(cleanup.entry);
		const completion = builder.read(cleanup.completion, position);
		const thrown = cleanup.codes.delete(Completion.throw);
		const close = (quietly: boolean) => {
			const emitClose = () => this.#iteratorClose(record, position, async, quietly);
			if (done === undefined) {
				emitClose();
				return;
			}
			const open = builder.newBlock();
			const after = builder.newBlock();
			builder.branch(builder.read(done, position), after, open, position);
			builder.seal(open);
			builder.switchTo(open);
			emitClose();
			builder.jump(after, position);
			builder.seal(after);
			builder.switchTo(after);
		};
		if (thrown) {
			const rest = cleanup.codes.size > 0 ? builder.newBlock() : undefined;
			if (rest !== undefined) {
				const quiet = builder.newBlock();
				const isThrow = builder.emit(
					Op.StrictEq,
					position,
					completion,
					builder.number(Completion.throw, position),
				);
				builder.branch(isThrow, quiet, rest, position);
				builder.seal(quiet);
				builder.switchTo(quiet);
			}
			close(true);
			this.#throw(builder.read(cleanup.value, position), position);
			if (rest !== undefined) {
				builder.seal(rest);
				builder.switchTo(rest);
			}
		}
		if (cleanup.codes.size > 0) {
			close(false);
			this.#dispatch(cleanup, undefined, position);
		}
	}

	#destructure(
		pattern: ESTree.ArrayPattern,
		value: number,
		{ at, text, assignment }: PatternSource,
	): void {
		const names: Array<{
			target: ESTree.Identifier;
			index: number;
			initializer: ESTree.Expression | undefined;
		}> = [];
		let elisions = 0;
		pattern.elements.forEach((element, index) => {
			if (element === null) {
				elisions |= 1 << index;
				return;
			}
			const target = element.type === "AssignmentPattern" ? element.left : element;
			if (target.type !== "Identifier") {
				this.#reject(target, `unsupported destructuring element ${target.type}`);
				return;
			}
			const initializer =
				element.type === "AssignmentPattern" ? element.right : undefined;
			if (initializer && !this.#iterationBlind(initializer)) {
				this.#reject(
					initializer,
					"unsupported destructuring default: only number and boolean literals, bindings and arrow functions",
				);
				return;
			}
			names.push({ target, index, initializer });
		});
		const position = pattern.start ?? 0;
		if (text !== undefined) this.#nameValue("iterated", at, text);
		const result = this.builder.emit(
			Op.Destructure,
			at,
			value,
			elisions,
			pattern.elements.length,
		);
		for (const { target, index, initializer } of names) {
			const element = this.builder.emit(Op.Element, position, result, index);
			const bound = initializer
				? this.#withDefault(
						element,
						initializer,
						this.#nameFor(initializer, target),
						position,
					)
				: element;
			if (assignment) this.#assignIdentifier(target, bound, position);
			else this.#initialize(target.name, bound);
		}
	}

	/**
	 * Whether a destructuring default may run after the whole iteration: it runs no code,
	 * cannot throw, and reads nothing the iterator's code can change.
	 */
	#iterationBlind(node: ESTree.Expression): boolean {
		switch (node.type) {
			case "Literal":
			case "ArrowFunctionExpression":
				return true;
			case "UnaryExpression":
				// `+1n` throws, and `+/x/` calls the methods that convert an object.
				return (
					node.argument.type === "Literal" &&
					typeof node.argument.value !== "bigint" &&
					!("regex" in node.argument)
				);
			case "Identifier": {
				if (this.#hasEnvironmentObject(node.name)) return false;
				const binding = this.#lookup(node.name);
				return binding === undefined
					? node.name === "undefined" && this.#isGlobal(node.name)
					: binding.initialized && binding.storage === undefined;
			}
			default:
				return false;
		}
	}

	#initialize(name: string, value: number): void {
		const binding = this.#lookup(name);
		const shared = this.#context.scope.get(name);
		if (!binding && shared?.kind === "state") {
			this.#stateOperation(Op.ModuleInitialize, shared, NO_SOURCE, [value]);
			return;
		}
		if (!binding) throw new Error(`${this.name}: \`${name}\` was not declared`);
		binding.initialized = true;
		if (binding.storage)
			this.#runtime(
				"initializeContext",
				NO_SOURCE,
				this.#contextOperands(binding, NO_SOURCE, value),
			);
		else this.#write(binding, value);
	}

	#assign(binding: Binding, value: number, position = 0): void {
		if (binding.functionName) {
			if (this.#strict) this.#runtime("assignConstant", position, []);
			return;
		}
		if (!binding.storage && !binding.initialized) {
			this.#runtime("uninitialized", position, [this.#bindingName(binding, position)]);
			return;
		}
		if (binding.kind === "const") {
			if (binding.storage) this.#readBinding(binding, position);
			this.#runtime("assignConstant", position, []);
			return;
		}
		if (binding.storage) {
			const operands = this.#contextOperands(binding, position, value);
			if (binding.name === "this") this.#runtime("initializeContext", position, operands);
			else {
				operands.push(this.#bindingName(binding, position));
				this.#runtime("assignContext", position, operands);
			}
		} else this.#write(binding, value);
	}

	#contextOperands(
		binding: Binding,
		position: number,
		...values: Array<number>
	): Array<number> {
		if (!binding.storage) throw new Error(`${binding.name} has no context slot`);
		return [
			this.#rawBinding(binding, position),
			this.builder.number(binding.storage.slot, position),
			...values,
		];
	}

	#bindingName(binding: Binding, position: number): number {
		return this.builder.emit(
			Op.String,
			position,
			this.builder.propertyName(binding.name),
		);
	}

	#captureKey(binding: Binding): string {
		return this.#outer?.name === binding.owner
			? binding.key
			: `\0${binding.owner}\0${binding.key}`;
	}

	#rawBinding(binding: Binding, position: number): number {
		binding = binding.storage?.context.binding ?? binding;
		if (binding.owner === this.name) return this.builder.read(binding.variable, position);
		// One that isn't awaited has the value now that this closure is going to take.
		if (binding.awaited === undefined) {
			let owner = this.#outer!;
			while (owner.name !== binding.owner) owner = owner.#outer!;
			const value = owner.builder.read(binding.variable, position);
			const constant = this.builder.constantOf(owner.builder, value, position);
			if (constant !== undefined) return constant;
		}
		this.captures.add(binding);
		return this.builder.emit(
			Op.CaptureRead,
			position,
			this.builder.binding(this.#captureKey(binding)),
		);
	}

	/** Whether `binding`, which is in no cell, has its value by the time this code runs. */
	#hasValue(binding: Binding): boolean {
		return (
			binding.initialized ||
			(binding.awaited !== undefined && binding.owner !== this.name)
		);
	}

	#write(binding: Binding, value: number): void {
		if (binding.taken || binding.owner !== this.name)
			throw new Error(
				`${this.name}: \`${binding.name}\` changes after a closure took it`,
			);
		this.builder.write(binding.variable, value);
	}

	#readBinding(binding: Binding, position: number): number {
		if (!binding.storage && !this.#hasValue(binding))
			return this.#runtime("uninitialized", position, [
				this.#bindingName(binding, position),
			]);
		return binding.storage
			? this.#runtime(
					"readContext",
					position,
					this.#contextOperands(binding, position, this.#bindingName(binding, position)),
				)
			: this.#rawBinding(binding, position);
	}

	#expression(
		node: ESTree.Expression | ESTree.SpreadElement | ESTree.PrivateIdentifier,
		bindingName?: string,
	): number {
		const builder = this.builder;
		const position = node.start ?? 0;
		switch (node.type) {
			case "Literal":
				if ("regex" in node) {
					const pattern = this.#string(node, node.regex.pattern);
					const flags = this.#string(node, node.regex.flags);
					// The pattern is a string itself, which makes the operation share.
					const receiver =
						node === this.#hidden?.literal && (this.#hidden.receiver ?? pattern);
					this.#hidden = undefined;
					return typeof receiver === "number"
						? this.#runtime("regexpShared", position, [pattern, flags, receiver])
						: this.#runtime("regexpLiteral", position, [pattern, flags]);
				}
				if (typeof node.value === "bigint")
					return this.#runtime("bigintLiteral", position, [
						this.#string(node, node.value.toString()),
					]);
				if (typeof node.value === "number") return builder.number(node.value, position);
				if (typeof node.value === "boolean")
					return builder.emit(Op.Boolean, position, node.value ? 1 : 0);
				if (typeof node.value === "string") return this.#string(node, node.value);
				if (isNullLiteral(node)) return builder.emit(Op.Null, position);
				return this.#reject(node, `unsupported ${literalKind(node)} literal`);
			case "TemplateLiteral":
				return this.#template(node);
			case "TaggedTemplateExpression":
				return this.#taggedTemplate(node);
			case "Identifier":
				return this.#identifier(node);
			case "UnaryExpression": {
				if (node.operator === "delete") return this.#delete(node.argument, position);
				if (node.operator === "void") {
					this.#expression(node.argument);
					return builder.emit(Op.Undefined, position);
				}
				const op = UNARY[node.operator];
				if (op === undefined)
					return this.#reject(node, `unsupported unary operator \`${node.operator}\``);
				// `typeof` of an unresolvable reference reads undefined instead of throwing.
				const operand =
					op === Op.TypeOf &&
					node.argument.type === "Identifier" &&
					this.#isGlobal(node.argument.name)
						? this.#identifier(node.argument, GlobalRead.typeof)
						: this.#expression(node.argument);
				return builder.emit(op, position, operand);
			}
			case "BinaryExpression": {
				if (node.operator === "in" && node.left.type === "PrivateIdentifier") {
					const key = this.#privateKey(node.left);
					this.#nameValue("private", position, `#${node.left.name}`);
					return this.#runtime("hasPrivate", position, [
						this.#expression(node.right),
						key,
					]);
				}
				if (node.operator === "in")
					return this.#runtime("hasProperty", this.#token(node.left.end, node.operator), [
						this.#expression(node.left),
						this.#expression(node.right),
					]);
				if (node.operator === "instanceof")
					return this.#runtime("instanceOf", this.#token(node.left.end, node.operator), [
						this.#expression(node.left),
						this.#expression(node.right),
					]);
				const op = BINARY_OPERATORS[node.operator];
				if (op === undefined)
					return this.#reject(node, `unsupported binary operator \`${node.operator}\``);
				const left = this.#expression(node.left);
				const right = this.#expression(node.right);
				return builder.emit(op, this.#token(node.left.end, node.operator), left, right);
			}
			case "LogicalExpression":
				return this.#logical(node.operator, this.#expression(node.left), position, () =>
					this.#expression(node.right),
				);
			case "SequenceExpression": {
				let value = this.#expression(node.expressions[0]!);
				for (let index = 1; index < node.expressions.length; index++)
					value = this.#expression(node.expressions[index]!);
				return value;
			}
			case "ConditionalExpression": {
				const result = builder.newVariable();
				const then = builder.newBlock();
				const otherwise = builder.newBlock();
				const join = builder.newBlock();
				this.#condition(node.test, then, otherwise, position);
				builder.seal(then);
				builder.seal(otherwise);
				builder.switchTo(then);
				builder.write(result, this.#expression(node.consequent));
				builder.jump(join, position);
				builder.switchTo(otherwise);
				builder.write(result, this.#expression(node.alternate));
				builder.jump(join, position);
				builder.seal(join);
				builder.switchTo(join);
				return builder.read(result, position);
			}
			case "AssignmentExpression":
				return this.#assignment(node);
			case "UpdateExpression":
				return this.#update(node);
			case "CallExpression":
				return this.#call(node);
			case "ImportExpression": {
				const literal =
					node.source.type === "Literal" && typeof node.source.value === "string"
						? node.source.value
						: undefined;
				const dynamic =
					this.#context.evalCode ||
					this.#context.runtimeScript ||
					this.#context.loaded !== undefined;
				if (dynamic || node.options || node.phase || literal?.endsWith(".json"))
					return this.#runtime("importModuleRequest", position, [
						this.#expression(node.source),
						node.options
							? this.#expression(node.options)
							: builder.emit(Op.Undefined, position),
						// The runtime takes the importer of the script that is running.
						dynamic
							? builder.emit(Op.Undefined, position)
							: this.#string(node, sourceFile(this.#context.id)),
						builder.number(
							node.phase === "source" ? 1 : node.phase === "defer" ? 2 : 0,
							position,
						),
					]);
				if (literal === undefined)
					return this.#runtime("importRegisteredModule", position, [
						this.#expression(node.source),
						this.#string(node, sourceFile(this.#context.id)),
					]);
				const slot = hostImportSlot(canonicalHostSpecifier(literal), NODE_HOST_NAMESPACE);
				if (slot >= 0) {
					const specifier = this.#string(node, literal);
					const namespace = this.#runtime("hostRead", position, [
						builder.number(slot, position),
					]);
					return this.#runtime("importModule", position, [
						specifier,
						namespace,
						builder.emit(Op.Undefined, position),
					]);
				}
				return builder.emit(
					Op.ConstantRead,
					position,
					builder.constantRef({
						specifier: canonicalHostSpecifier(literal),
						name: "",
						dynamic: true,
					}),
				);
			}
			case "NewExpression":
				return this.#new(node);
			case "ChainExpression":
				return this.#chain(node);
			case "MemberExpression": {
				const member = this.#member(node);
				return member
					? this.#get(member, this.#positionOf(node))
					: builder.emit(Op.Undefined, position);
			}
			case "ObjectExpression":
				return this.#object(node);
			case "ClassExpression":
				return this.#class(node, bindingName);
			case "MetaProperty":
				if (node.meta.name === "new" && node.property.name === "target")
					return this.#newTarget(position);
				if (node.meta.name === "import" && node.property.name === "meta")
					return this.#cachedSite(this.#context.meta!, position, () =>
						this.#runtime("importMeta", position, [
							builder.emit(
								Op.FunctionValue,
								position,
								builder.callee({ kind: "local", family: MODULE_BODY }),
							),
							builder.emit(Op.Boolean, position, Number(this.#context.entry)),
						]),
					);
				return this.#reject(node, `unsupported ${node.meta.name}.${node.property.name}`);
			case "ThisExpression":
				return this.#this(position);
			case "ArrayExpression":
				return this.#array(this.#withoutLiteralSpreads(node.elements), position);
			case "ArrowFunctionExpression":
				return this.#arrow(node, bindingName);
			case "FunctionExpression":
				return this.#ordinaryFunction(node, node.id?.name ?? bindingName ?? "");
			case "AwaitExpression":
				if (!this.#async && !this.#generator?.async)
					return this.#reject(node, "unsupported top-level await");
				return this.#suspend(this.#expression(node.argument), position);
			case "YieldExpression":
				return this.#yield(node, position);
			default:
				return this.#reject(node, `unsupported expression ${node.type}`);
		}
	}

	#suspend(value: number, position: number, kind: number = Suspension.await): number {
		const builder = this.builder;
		const resumed = builder.emit(Op.Await, position, value, kind);
		if (this.#protections.length === 0) {
			const next = builder.newBlock();
			builder.jump(next, position);
			builder.seal(next);
			builder.switchTo(next);
		}
		return resumed;
	}

	#iteratorInvoke(
		record: number,
		mode: number,
		value: number,
		passValue: boolean,
		position: number,
	): number {
		return this.#runtime("iteratorInvoke", position, [
			record,
			mode,
			value,
			this.builder.emit(Op.Boolean, position, Number(passValue)),
		]);
	}

	#iteratorField(result: number, field: "done" | "value", position: number): number {
		return this.builder.emit(
			Op.GetNamed,
			position,
			result,
			this.builder.propertyName(field),
		);
	}

	#yield(node: ESTree.YieldExpression, position: number): number {
		const builder = this.builder;
		const value = node.argument
			? this.#expression(node.argument)
			: builder.emit(Op.Undefined, position);
		if (node.delegate) return this.#yieldDelegate(value, position);
		const async = this.#generator?.async;
		const sent = this.#suspend(
			async ? this.#suspend(value, position) : value,
			position,
			Suspension.yield,
		);
		const mode = builder.emit(Op.ResumeMode, position);
		const returned = builder.newBlock();
		const checkThrow = builder.newBlock();
		builder.branch(
			builder.emit(
				Op.StrictEq,
				position,
				mode,
				builder.number(ResumeMode.return, position),
			),
			returned,
			checkThrow,
			position,
		);
		builder.seal(returned);
		builder.switchTo(returned);
		this.#return(async ? this.#suspend(sent, position) : sent, position);
		builder.seal(checkThrow);
		builder.switchTo(checkThrow);
		const thrown = builder.newBlock();
		const next = builder.newBlock();
		builder.branch(
			builder.emit(
				Op.StrictEq,
				position,
				mode,
				builder.number(ResumeMode.throw, position),
			),
			thrown,
			next,
			position,
		);
		builder.seal(thrown);
		builder.switchTo(thrown);
		this.#throw(sent, position);
		builder.seal(next);
		builder.switchTo(next);
		return sent;
	}

	#yieldDelegate(iterable: number, position: number): number {
		const builder = this.builder;
		const async = this.#generator?.async;
		const undefinedValue = builder.emit(Op.Undefined, position);
		const record = this.#runtime(async ? "getAsyncIterator" : "getIterator", position, [
			iterable,
		]);
		const sent = builder.newVariable();
		const mode = builder.newVariable();
		builder.write(sent, undefinedValue);
		builder.write(mode, builder.number(ResumeMode.next, position));

		const header = builder.enterLoop(position);
		const missing = builder.newBlock();
		const resultBlock = builder.newBlock();
		const receivedMode = builder.read(mode, position);
		const receivedValue = builder.read(sent, position);
		const isReturn = builder.emit(
			Op.StrictEq,
			position,
			receivedMode,
			builder.number(ResumeMode.return, position),
		);
		const invocation = this.#iteratorInvoke(
			record,
			receivedMode,
			receivedValue,
			true,
			position,
		);
		builder.branch(
			builder.emit(Op.IsEmpty, position, invocation),
			missing,
			resultBlock,
			position,
		);

		builder.seal(missing);
		builder.switchTo(missing);
		const returnValue = builder.newBlock();
		const missingThrow = builder.newBlock();
		builder.branch(isReturn, returnValue, missingThrow, position);
		builder.seal(returnValue);
		builder.switchTo(returnValue);
		this.#return(
			async ? this.#suspend(receivedValue, position) : receivedValue,
			position,
		);
		builder.seal(missingThrow);
		builder.switchTo(missingThrow);
		this.#iteratorClose(record, position, !!async);
		this.#runtime("missingIteratorThrow", position, []);
		this.#throw(undefinedValue, position);

		builder.seal(resultBlock);
		builder.switchTo(resultBlock);
		const result = this.#runtime("iteratorResult", position, [
			async ? this.#suspend(invocation, position) : invocation,
		]);
		const done = builder.newBlock();
		const yielding = builder.newBlock();
		builder.branch(
			this.#iteratorField(result, "done", position),
			done,
			yielding,
			position,
		);
		builder.seal(yielding);
		builder.switchTo(yielding);
		// A synchronous delegation hands the inner result object to the caller.
		const outbound = async ? this.#iteratorField(result, "value", position) : result;
		const resumed = this.#suspend(
			outbound,
			position,
			async ? Suspension.yield : Suspension.delegate,
		);
		const resumedMode = builder.emit(Op.ResumeMode, position);
		if (async) {
			const unwrap = builder.newBlock();
			const proceed = builder.newBlock();
			builder.branch(
				builder.emit(
					Op.StrictEq,
					position,
					resumedMode,
					builder.number(ResumeMode.return, position),
				),
				unwrap,
				proceed,
				position,
			);
			builder.seal(unwrap);
			builder.switchTo(unwrap);
			this.#delegateAwaitReturn(resumed, sent, mode, header, position);
			builder.seal(proceed);
			builder.switchTo(proceed);
		}
		builder.write(sent, resumed);
		builder.write(mode, resumedMode);
		builder.jump(header, position);
		builder.seal(header);

		builder.seal(done);
		builder.switchTo(done);
		const value = this.#iteratorField(result, "value", position);
		const returned = builder.newBlock();
		const next = builder.newBlock();
		builder.branch(isReturn, returned, next, position);
		builder.seal(returned);
		builder.switchTo(returned);
		this.#return(value, position);
		builder.seal(next);
		builder.switchTo(next);
		return value;
	}

	/** Rejection of the return's operand becomes a throw sent to the delegate. */
	#delegateAwaitReturn(
		value: number,
		sent: number,
		mode: number,
		header: number,
		position: number,
	): void {
		const builder = this.builder;
		const rescue: CatchProtection = {
			kind: "catch",
			landing: builder.newBlock(),
			entry: builder.newBlock(),
			thrown: builder.newVariable(),
		};
		this.#protections.push(rescue);
		builder.protect(rescue.landing);
		builder.write(sent, this.#suspend(value, position));
		builder.write(mode, builder.number(ResumeMode.return, position));
		builder.jump(header, position);
		this.#protections.pop();
		builder.protect(this.#protections.at(-1)?.landing);
		this.#land(rescue, position);
		builder.seal(rescue.entry);
		builder.switchTo(rescue.entry);
		builder.write(sent, builder.read(rescue.thrown, position));
		builder.write(mode, builder.number(ResumeMode.throw, position));
		builder.jump(header, position);
	}

	/**
	 * Continues at `then` when `test` is truthy and at `otherwise` when it isn't. The parts
	 * of a condition branch on their own: a value for the whole would be tested once more.
	 */
	#condition(
		test: ESTree.Expression,
		then: number,
		otherwise: number,
		position: number,
	): void {
		const { builder } = this;
		if (test.type === "UnaryExpression" && test.operator === "!")
			this.#condition(test.argument, otherwise, then, position);
		else if (test.type === "LogicalExpression" && test.operator !== "??") {
			const right = builder.newBlock();
			if (test.operator === "&&") this.#condition(test.left, right, otherwise, position);
			else this.#condition(test.left, then, right, position);
			builder.seal(right);
			builder.switchTo(right);
			this.#condition(test.right, then, otherwise, position);
		} else builder.branch(this.#expression(test), then, otherwise, position);
	}

	#logical(
		operator: LogicalOperator,
		left: number,
		position: number,
		evaluateRight: () => number,
	): number {
		const builder = this.builder;
		const result = builder.newVariable();
		builder.write(result, left);
		const right = builder.newBlock();
		const join = builder.newBlock();
		this.#logicalBranch(operator, left, right, join, position);
		builder.seal(right);
		builder.switchTo(right);
		builder.write(result, evaluateRight());
		builder.jump(join, position);
		builder.seal(join);
		builder.switchTo(join);
		return builder.read(result, position);
	}

	/** Continues at `right` when `left` doesn't decide the result, and at `done` when it does. */
	#logicalBranch(
		operator: LogicalOperator,
		left: number,
		right: number,
		done: number,
		position: number,
	): void {
		const { builder } = this;
		if (operator === "&&") builder.branch(left, right, done, position);
		else if (operator === "||") builder.branch(left, done, right, position);
		else
			builder.branch(builder.emit(Op.IsNullish, position, left), right, done, position);
	}

	#delete(argument: ESTree.Expression, position: number): number {
		if (argument.type === "MemberExpression")
			return this.#deleteMember(argument, position);
		if (
			argument.type === "ChainExpression" &&
			argument.expression.type === "MemberExpression"
		) {
			const member = argument.expression;
			return this.#chain(
				argument,
				() => this.#deleteMember(member, position),
				() => this.builder.emit(Op.Boolean, position, 1),
			);
		}
		if (argument.type === "Identifier") {
			const reference = this.#resolveEnvironment(argument);
			return this.#environmentBranch(
				reference,
				position,
				({ base, name }) =>
					this.#runtime("deleteProperty", position, [
						base,
						name,
						this.builder.emit(Op.Boolean, position, 0),
					]),
				() => this.#deleteIdentifier(argument, position),
			);
		}
		this.#expression(argument);
		return this.builder.emit(Op.Boolean, position, 1);
	}

	#deleteIdentifier(argument: ESTree.Identifier, position: number): number {
		if (!this.#isGlobal(argument.name)) return this.builder.emit(Op.Boolean, position, 0);
		if (this.#context.script)
			return this.#runtime("deleteGlobal", position, [
				this.#string(argument, argument.name),
			]);
		return this.#runtime("deleteProperty", position, [
			this.#runtime("globalObject", position, []),
			this.#string(argument, argument.name),
			this.builder.emit(Op.Boolean, position, 0),
		]);
	}

	#deleteMember(node: ESTree.MemberExpression, position: number): number {
		const { object, property } = node;
		if (object.type === "Super") {
			// The reference takes `this` before its key, though deleting it always fails.
			this.#this(position);
			if (node.computed) this.#expression(property);
			return this.#runtime("deleteSuper", position, []);
		}
		const base = this.#expression(object);
		if (node.optional) this.#skipNullish(base, object.end ?? 0);
		const key = node.computed
			? this.#expression(property)
			: this.#string(property, (property as ESTree.Identifier).name);
		return this.#runtime("deleteProperty", position, [
			base,
			key,
			this.builder.emit(Op.Boolean, position, Number(this.#strict)),
		]);
	}

	#string(node: ESTree._Node, text: string): number {
		const position = node.start ?? 0;
		const builder = this.builder;
		if (text.isWellFormed())
			return builder.emit(Op.String, position, builder.propertyName(text));
		// The site name table is UTF-8. Encode each UTF-16 unit separately so an
		// unpaired surrogate survives the trip through a native or portable image.
		let hex = "";
		for (let index = 0; index < text.length; index++)
			hex += text.charCodeAt(index).toString(16).padStart(4, "0");
		return this.#runtime("stringCodeUnits", position, [
			builder.emit(Op.String, position, builder.propertyName(hex)),
		]);
	}

	/**
	 * A template literal concatenates its strings and the ToString of each
	 * substitution, converted as soon as it is evaluated, before the next one runs.
	 */
	#template(node: ESTree.TemplateLiteral): number {
		const builder = this.builder;
		const position = node.start ?? 0;
		const [head, ...spans] = node.quasis;
		const headText = head!.value.cooked ?? "";
		if (node.expressions.length === 0) return this.#string(head!, headText);
		if (
			node.expressions.length === 1 &&
			headText === "" &&
			spans[0]!.value.cooked === ""
		) {
			const expression = node.expressions[0]!;
			return builder.emit(
				Op.ToString,
				expression.start ?? position,
				this.#expression(expression),
			);
		}

		const parts = headText === "" ? [] : [this.#string(head!, headText)];
		let prefixLength = builder.number(headText.length, position);
		node.expressions.forEach((expression, index) => {
			const part = this.#runtime("templatePart", expression.start ?? position, [
				this.#expression(expression),
			]);
			const quasi = spans[index]!;
			const text = quasi.value.cooked ?? "";
			// A prefix can overflow before evaluation reaches the next substitution.
			if (index + 1 < node.expressions.length)
				prefixLength = this.#runtime("templateLength", position, [
					prefixLength,
					part,
					builder.number(text.length, position),
				]);
			parts.push(part);
			if (text !== "") parts.push(this.#string(quasi, text));
			// Only unusually large templates need to collapse a group early.
			if (
				parts.length >= MAX_STRING_CONCAT_INPUTS - 1 &&
				index + 1 < node.expressions.length
			) {
				const prefix = this.#runtime("templateConcat", position, parts);
				parts.length = 0;
				parts.push(prefix);
			}
		});
		return this.#runtime("templateConcat", position, parts);
	}

	#cachedSite(binding: ModuleCell, position: number, create: () => number): number {
		const existing = this.#readCell(binding, position);
		return this.#logical("??", existing, position, () => {
			const value = create();
			this.#stateOperation(Op.ModuleInitialize, binding, position, [value]);
			return value;
		});
	}

	#taggedTemplate(node: ESTree.TaggedTemplateExpression): number {
		const builder = this.builder;
		const position = node.start ?? 0;
		const { tag, quasi } = node;
		let callee: number;
		let receiver: number | undefined;
		if (tag.type === "MemberExpression") {
			const member = this.#member(tag);
			if (!member) return builder.emit(Op.Undefined, position);
			receiver = receiverOf(member);
			callee = this.#get(member, this.#positionOf(tag));
		} else if (
			tag.type === "ChainExpression" &&
			tag.expression.type === "MemberExpression"
		)
			({ callee, receiver } = this.#chainedMethod(tag, tag.expression));
		else if (tag.type === "Identifier") {
			const reference = this.#resolveEnvironment(tag);
			receiver = reference?.receiver;
			callee = this.#readIdentifier(tag, reference);
		} else callee = this.#expression(tag);
		const template = this.#cachedSite(
			this.#context.templates.get(quasi.start ?? 0)!,
			position,
			() => {
				const strings = (kind: "cooked" | "raw") => {
					const values = quasi.quasis.map((part) => {
						const value = part.value[kind];
						return value === null || value === undefined
							? builder.emit(Op.Undefined, position)
							: this.#string(part, value);
					});
					return builder.emit(
						Op.Array,
						position,
						0,
						builder.operandList(values),
						values.length,
					);
				};
				return this.#runtime("templateObject", position, [
					strings("cooked"),
					strings("raw"),
				]);
			},
		);
		return this.#invokeValues(
			callee,
			receiver,
			[template, ...this.#values(quasi.expressions)],
			position,
			tag,
		);
	}

	/**
	 * The function and receiver of a parenthesized chain in callee position, as in
	 * `(a?.b)()`. The parentheses end the chain, so a skipped link gives an undefined
	 * function, but the reference the chain evaluates to keeps its base.
	 */
	#chainedMethod(
		chain: ESTree.ChainExpression,
		target: ESTree.MemberExpression,
	): { callee: number; receiver: number } {
		const builder = this.builder;
		const position = chain.start ?? 0;
		const receiver = builder.newVariable();
		builder.write(receiver, builder.emit(Op.Undefined, position));
		const callee = this.#chain(chain, () => {
			const member = this.#member(target);
			if (!member) return builder.emit(Op.Undefined, position);
			builder.write(receiver, receiverOf(member));
			return this.#get(member, this.#positionOf(target));
		});
		return { callee, receiver: builder.read(receiver, position) };
	}

	#sourceName(node: ESTree.Expression): number {
		return this.#string(node, printedValue(node));
	}

	/** Keeps how V8 names what the operation at `position` uses, for the position table. */
	#nameValue(kind: keyof typeof PositionName, position: number, name: string): void {
		const names = this.#context.names[PositionName[kind]]!;
		// A tagged template has the position of a call that gives its tag.
		const same = !names.has(position) || names.get(position) === name;
		names.set(position, same ? name : undefined);
	}

	#runtime(name: RuntimeName, position: number, values: ReadonlyArray<number>): number {
		return this.builder.emit(
			Op.Runtime,
			position,
			runtime(name),
			this.builder.operandList(values),
			values.length,
		);
	}

	#thisRaw(position: number, binding = this.#capturedReceiver()): number {
		return binding.storage
			? this.#runtime("rawContext", position, this.#contextOperands(binding, position))
			: this.#rawBinding(binding, position);
	}

	#this(position: number): number {
		const builder = this.builder;
		if (this.#staticReceiver !== undefined) return this.#staticReceiver;
		if (this.#receiver) {
			if (this.#classFunction?.constructorKind === "derived")
				return this.#runtime("requireThis", position, [this.#thisRaw(position)]);
			if (this.#receiverBinding)
				return this.#readBinding(this.#receiverBinding, position);
			return builder.emit(Op.This, position);
		}
		const outer = this.#lexicalReceiver();
		if (outer === undefined) {
			const receiver = this.#context.evalLayout?.receiver;
			if (receiver) {
				const value = this.#evalLocation(receiver.index, position);
				if (receiver.slot === undefined) return value;
				return this.#runtime("requireThis", position, [
					this.#runtime("rawContext", position, [
						value,
						builder.number(receiver.slot, position),
					]),
				]);
			}
			const absent = builder.emit(Op.Undefined, position);
			return this.#context.script
				? this.#runtime("sloppyThis", position, [absent])
				: absent;
		}
		const binding = outer.#staticReceiverBinding ?? outer.#capturedReceiver();
		const value = this.#thisRaw(position, binding);
		// Only `super()` gives a derived constructor its receiver.
		return binding === outer.#receiverBinding &&
			outer.#classFunction?.constructorKind === "derived"
			? this.#runtime("requireThis", position, [value])
			: value;
	}

	/** The brand that `this` has wherever this code runs, if any. */
	#receiverBrand(): Binding | undefined {
		if (this.#staticReceiver !== undefined) return undefined;
		const owner = this.#receiver ? this : this.#lexicalReceiver();
		return owner && !owner.#staticReceiverBinding
			? owner.#classFunction?.receiver
			: undefined;
	}

	#lexicalReceiver(): FamilyLowering | undefined {
		const outer = this.#outer;
		if (outer === undefined) return undefined;
		return outer.#receiver || outer.#staticReceiverBinding
			? outer
			: outer.#lexicalReceiver();
	}

	#newTarget(position: number): number {
		const builder = this.builder;
		if (this.#staticReceiver !== undefined || this.#initializingField)
			return builder.emit(Op.Undefined, position);
		// A resumption passes the sent value in the slot of new.target.
		if (this.#receiver)
			return this.#async || this.#generator
				? this.#rawBinding(this.#capturedTarget(), position)
				: builder.emit(Op.Invocation, position, 0);
		for (let outer = this.#outer; outer !== undefined; outer = outer.#outer) {
			if (outer.#initializingField || outer.#staticReceiverBinding)
				return builder.emit(Op.Undefined, position);
			if (outer.#receiver) return this.#rawBinding(outer.#capturedTarget(), position);
		}
		const target = this.#context.evalLayout?.newTarget;
		return target === undefined
			? builder.emit(Op.Undefined, position)
			: this.#evalLocation(target, position);
	}

	#capturedTarget(): Binding {
		return (this.#targetBinding ??= this.#captureInvocation("<new.target>", 0));
	}

	#invocationCallee(owner: FamilyLowering, position: number): number {
		return owner === this
			? this.builder.emit(Op.Invocation, position, 1)
			: this.#rawBinding(
					(owner.#calleeBinding ??= owner.#captureInvocation("<callee>", 1)),
					position,
				);
	}

	#captureInvocation(name: string, field: number): Binding {
		const binding: Binding = {
			name,
			key: name,
			owner: this.name,
			variable: this.builder.newVariable(),
			kind: "const",
			storage: undefined,
			initialized: true,
		};
		this.builder.writeAtEntry(
			binding.variable,
			this.builder.atEntry(Op.Invocation, NO_SOURCE, field),
		);
		return binding;
	}

	/**
	 * The binding starts at entry even if its first read appears after a branch.
	 * A derived constructor updates it only when its super call binds the receiver.
	 */
	#capturedReceiver(): Binding {
		if (this.#receiverBinding) return this.#receiverBinding;
		const builder = this.builder;
		const binding: Binding = {
			name: "this",
			variable: builder.newVariable(),
			key: "this",
			owner: this.name,
			kind: "const",
			storage: undefined,
			initialized: true,
		};
		builder.writeAtEntry(binding.variable, builder.atEntry(Op.This, NO_SOURCE));
		this.#receiverBinding = binding;
		return binding;
	}

	#collectEnvironmentObjects(
		name: string,
		bindings: Array<{ binding: Binding | number; object: boolean }>,
	): void {
		for (let index = this.#scopes.length - 1; index >= 0; index--) {
			const scope = this.#scopes[index]!;
			if (scope.has(name)) return;
			const object = scope.get(WITH_OBJECT);
			const variables = scope.get(EVAL_VARIABLES);
			if (object) bindings.push({ binding: object, object: true });
			if (variables) bindings.push({ binding: variables, object: false });
		}
		if (this.#classFunction?.constructorKind && this.#classFunction.name === name) return;
		if (this.#outer) this.#outer.#collectEnvironmentObjects(name, bindings);
		else
			for (const { bindings: declared, object, variables } of this.#context.evalLayout
				?.environments ?? []) {
				if (declared.some((binding) => binding.name === name)) return;
				if (object !== undefined) bindings.push({ binding: object, object: true });
				if (variables !== undefined) bindings.push({ binding: variables, object: false });
			}
	}

	/** Whether an object of a `with` or a direct eval may hold `name`. */
	#hasEnvironmentObject(name: string): boolean {
		if (this.#withDepth === 0 && !this.#observesEvalVariables) return false;
		const objects: Array<{ binding: Binding | number; object: boolean }> = [];
		this.#collectEnvironmentObjects(name, objects);
		return objects.length > 0;
	}

	// Save the winning record before evaluating the rest of the expression.
	#resolveEnvironment(node: ESTree.Identifier): EnvironmentReference | undefined {
		if (this.#withDepth === 0 && !this.#observesEvalVariables) return undefined;
		const bindings: Array<{ binding: Binding | number; object: boolean }> = [];
		this.#collectEnvironmentObjects(node.name, bindings);
		if (bindings.length === 0) return undefined;
		const builder = this.builder;
		const position = node.start ?? 0;
		const name = this.#string(node, node.name);
		const base = builder.newVariable();
		const hasObject = bindings.some(({ object }) => object);
		const mixed = hasObject && bindings.some(({ object }) => !object);
		const receiver = mixed ? builder.newVariable() : undefined;
		const join = builder.newBlock();
		const absent = mixed ? builder.emit(Op.Undefined, position) : undefined;
		for (const { binding, object } of bindings) {
			const record =
				typeof binding === "number"
					? this.#evalLocation(binding, position)
					: this.#rawBinding(binding, position);
			const found = object
				? this.#runtime("withHasBinding", position, [record, name])
				: this.#runtime("hasProperty", position, [name, record]);
			builder.write(base, record);
			if (receiver !== undefined) builder.write(receiver, object ? record : absent!);
			const next = builder.newBlock();
			builder.branch(found, join, next, position);
			builder.seal(next);
			builder.switchTo(next);
		}
		const missing = absent ?? builder.emit(Op.Undefined, position);
		builder.write(base, missing);
		if (receiver !== undefined) builder.write(receiver, missing);
		builder.jump(join, position);
		builder.seal(join);
		builder.switchTo(join);
		const selected = builder.read(base, position);
		return {
			base: selected,
			name,
			receiver:
				receiver !== undefined
					? builder.read(receiver, position)
					: hasObject
						? selected
						: undefined,
		};
	}

	#environmentBranch(
		reference: EnvironmentReference | undefined,
		position: number,
		hit: (binding: EnvironmentReference) => number,
		miss: () => number,
	): number;
	#environmentBranch(
		reference: EnvironmentReference | undefined,
		position: number,
		hit: (binding: EnvironmentReference) => void,
		miss: () => void,
	): void;
	#environmentBranch(
		reference: EnvironmentReference | undefined,
		position: number,
		hit: (binding: EnvironmentReference) => number | void,
		miss: () => number | void,
	): number | void {
		if (!reference) return miss();
		const builder = this.builder;
		const found = builder.newBlock();
		const fallback = builder.newBlock();
		const join = builder.newBlock();
		builder.branch(
			builder.emit(Op.IsNullish, position, reference.base),
			fallback,
			found,
			position,
		);
		builder.seal(found);
		builder.seal(fallback);
		builder.switchTo(found);
		const bound = hit(reference);
		const result = bound === undefined ? undefined : builder.newVariable();
		if (result !== undefined) builder.write(result, bound!);
		builder.jump(join, position);
		builder.switchTo(fallback);
		const outer = miss();
		if (result !== undefined) builder.write(result, outer!);
		builder.jump(join, position);
		builder.seal(join);
		builder.switchTo(join);
		if (result !== undefined) return builder.read(result, position);
	}

	#identifier(node: ESTree.Identifier, mode: number = GlobalRead.strict): number {
		return this.#readIdentifier(node, this.#resolveEnvironment(node), mode);
	}

	#readIdentifier(
		node: ESTree.Identifier,
		reference: EnvironmentReference | undefined,
		mode: number = GlobalRead.strict,
	): number {
		const position = node.start ?? 0;
		return this.#environmentBranch(
			reference,
			position,
			({ base, name }) =>
				this.#runtime("withGetBinding", position, [
					base,
					name,
					this.builder.emit(Op.Boolean, position, Number(this.#strict)),
				]),
			() => this.#staticIdentifier(node, mode),
		);
	}

	#callerEnvironment(): Binding | undefined {
		return this.#evalEnvironment ?? (this.#outer && this.#outer.#callerEnvironment());
	}

	#evalLocation(index: number, position: number): number {
		const environment = this.#callerEnvironment();
		if (!environment) throw new Error("eval code has no caller environment");
		return this.#runtime("rawContext", position, [
			this.#rawBinding(environment, position),
			this.builder.number(index, position),
		]);
	}

	#readEvalBinding(node: ESTree.Identifier, binding: EvalScopeBinding): number {
		const { location } = binding;
		const position = node.start ?? 0;
		if (location.kind === "unsupported")
			return this.#reject(node, `unsupported direct eval binding \`${node.name}\``);
		const value = this.#evalLocation(location.index, position);
		if (location.kind === "value") return value;
		if (location.kind === "import")
			return this.#invokeValues(value, undefined, [], position);
		return this.#runtime(
			location.kind === "cell" ? "readContext" : "evalModuleRead",
			position,
			[
				value,
				this.builder.number(location.slot, position),
				this.#string(node, node.name),
			],
		);
	}

	#writeEvalBinding(
		node: ESTree.Identifier,
		binding: EvalScopeBinding,
		value: number,
		position: number,
	): void {
		const { location } = binding;
		if (location.kind === "unsupported") {
			this.#reject(node, `unsupported direct eval binding \`${node.name}\``);
			return;
		}
		if (binding.kind !== "mutable") {
			// Indirect bindings are initialized even while the target is in its TDZ.
			if (location.kind !== "import") this.#readEvalBinding(node, binding);
			if (binding.kind !== "function-name" || this.#strict)
				this.#runtime("assignConstant", position, []);
			return;
		}
		if (location.kind === "value" || location.kind === "import")
			throw new Error("a mutable eval binding must have a cell");
		const context = this.#evalLocation(location.index, position);
		const slot = this.builder.number(location.slot, position);
		const name = this.#string(node, node.name);
		if (location.kind === "cell")
			this.#runtime("assignContext", position, [context, slot, value, name]);
		else this.#runtime("evalModuleAssign", position, [context, slot, name, value]);
	}

	#staticIdentifier(node: ESTree.Identifier, mode: number): number {
		const builder = this.builder;
		const position = node.start ?? 0;
		const local = this.#lookup(node.name);
		if (local) return this.#readBinding(local, position);
		if (this.#classFunction?.constructorKind && this.#classFunction.name === node.name)
			return builder.emit(Op.Invocation, position, 1);
		const outer = this.#outerBinding(node.name);
		if (outer) return this.#readBinding(outer, position);
		const binding = this.#context.scope.get(node.name);
		switch (binding?.kind) {
			case "host":
				return this.#runtime("hostRead", position, [
					builder.number(binding.slot, position),
				]);
			case "import":
			case "namespace":
				return this.#readImport(node.name, binding, position);
			case "constant":
				if (!binding.early) return this.#rejectLate(node);
				return builder.emit(
					Op.ConstantRead,
					position,
					builder.constantRef({ specifier: null, name: node.name }),
				);
			case "state":
				return this.#readCell(binding, position, node.name);
			case "module-lexical":
				return this.#reject(
					node,
					`unsupported read of module binding \`${node.name}\` in a function`,
				);
			case "function":
				if (!binding.early) return this.#rejectLate(node);
				return builder.emit(
					Op.FunctionValue,
					position,
					builder.callee({ kind: "local", family: binding.family }),
				);
			default: {
				const external = this.#context.evalBindings?.get(node.name);
				return external
					? this.#readEvalBinding(node, external)
					: this.#global(node, mode);
			}
		}
	}

	#readImport(
		local: string,
		binding: Extract<ModuleBinding, { kind: "import" | "namespace" }>,
		position: number,
	): number {
		const builder = this.builder;
		const { loaded } = this.#context;
		if (loaded !== undefined) {
			const deferred = binding.kind === "namespace" && binding.deferred === true;
			const slot = loaded.namespaces.get(requestKey(binding.specifier, deferred))!;
			const namespace = this.#readCell(
				{ kind: "state", slot, hoisted: true, mutable: false },
				position,
			);
			return binding.kind === "namespace"
				? namespace
				: builder.emit(
						Op.GetNamed,
						position,
						namespace,
						builder.propertyName(binding.imported),
					);
		}
		return builder.emit(
			Op.ConstantRead,
			position,
			builder.constantRef(
				binding.kind === "import"
					? { specifier: binding.specifier, name: binding.imported, local }
					: {
							specifier: binding.specifier,
							name: "",
							namespace: true,
							...(binding.deferred ? { deferred: true } : {}),
						},
			),
		);
	}

	/** Reads a cell of the module, whose `name` an error gives if it is still empty. */
	#readCell(binding: ModuleCell, position: number, name?: string): number {
		const { builder } = this;
		const declared = binding.name ?? name;
		return builder.emit(
			Op.ModuleRead,
			position,
			builder.callee({ kind: "local", family: MODULE_BODY }),
			declared === undefined ? -1 : builder.propertyName(declared),
			moduleCell(binding.slot, binding),
		);
	}

	#stateOperation(
		op: typeof Op.ModuleInitialize | typeof Op.ModuleAssign,
		binding: Extract<ModuleBinding, { kind: "state" }>,
		position: number,
		rest: ReadonlyArray<number>,
	): number {
		const builder = this.builder;
		const operands = [
			builder.number(binding.hoisted ? ~binding.slot : binding.slot, position),
			...rest,
		];
		return builder.emit(
			op,
			position,
			builder.callee({ kind: "local", family: MODULE_BODY }),
			builder.operandList(operands),
			operands.length,
		);
	}

	/** Assigns a shared module binding, which throws while it is uninitialized. */
	#assignShared(
		node: ESTree.Identifier,
		binding: Extract<ModuleBinding, { kind: "state" }>,
		value: number,
		position: number,
	): void {
		this.#stateOperation(Op.ModuleAssign, binding, position, [
			this.#string(node, node.name),
			value,
		]);
	}

	#rejectLate(node: ESTree.Identifier): number {
		return this.#reject(
			node,
			`unsupported read of \`${node.name}\` in a function: the module body may call it before \`${node.name}\` is initialized`,
		);
	}

	/** A free identifier: a property of the global object. */
	#global(node: ESTree.Identifier, mode: number): number {
		const position = node.start ?? 0;
		if (Object.hasOwn(IMMUTABLE_GLOBALS, node.name)) {
			const value = IMMUTABLE_GLOBALS[node.name];
			return value === undefined
				? this.builder.emit(Op.Undefined, position)
				: this.builder.number(value, position);
		}
		return this.builder.emit(
			Op.Global,
			position,
			this.builder.propertyName(node.name),
			mode,
		);
	}

	/** Assigns a free identifier, which only sloppy code may create. */
	#assignGlobal(node: ESTree.Identifier, value: number, position: number): void {
		this.builder.emit(
			Op.SetGlobal,
			position,
			this.builder.propertyName(node.name),
			this.#strict ? GlobalWrite.strict : GlobalWrite.sloppy,
			value,
		);
	}

	#assignment(node: ESTree.AssignmentExpression): number {
		const position = node.start ?? 0;
		if (
			node.operator === "=" &&
			(node.left.type === "ArrayPattern" || node.left.type === "ObjectPattern")
		) {
			const value = this.#expression(node.right);
			const equals = this.#token(node.left.end, "=");
			this.#bind(node.left, value, {
				text: renderedValue(node.right),
				nested: false,
				at: tokenAt(this.#context.text, equals + 1, "", false),
				literal: node.right,
				assignment: true,
			});
			return value;
		}
		const logical = logicalAssignmentOperator(node.operator);
		if (node.left.type === "MemberExpression")
			return this.#memberAssignment(node, node.left, logical);
		if (node.left.type === "CallExpression" && !logical)
			return this.#callTarget(node.left, "Invalid left-hand side in assignment");
		if (node.left.type !== "Identifier")
			return this.#reject(node.left, `unsupported assignment target ${node.left.type}`);
		if (node.operator === "=") {
			const target = this.#targetReference(node.left, node.right);
			const value = this.#expression(node.right, this.#nameFor(node.right, node.left));
			this.#writeTarget(node.left, value, position, target);
			return value;
		}
		const reference = this.#resolveEnvironment(node.left);
		if (logical)
			return this.#logicalAssignment(node.left, node.right, logical, position, reference);
		const op = COMPOUND[node.operator];
		if (op === undefined)
			return this.#reject(node, `unsupported assignment operator \`${node.operator}\``);
		const value = this.builder.emit(
			op,
			position,
			this.#readIdentifier(node.left, reference),
			this.#expression(node.right),
		);
		this.#writeIdentifier(node.left, value, position, reference);
		return value;
	}

	/**
	 * Resolves the identifier a plain assignment writes, before its value is evaluated.
	 * Strict code may not write a global that did not exist then, even when evaluating
	 * `right` creates it; without `right` the value comes from code the caller runs.
	 */
	#targetReference(node: ESTree.Identifier, right?: ESTree.Expression): TargetReference {
		const environment = this.#resolveEnvironment(node);
		const { name } = node;
		if (
			!this.#strict ||
			!this.#isGlobal(name) ||
			Object.hasOwn(IMMUTABLE_GLOBALS, name) ||
			(right !== undefined && this.#beforeCreating(name, right) !== "unknown")
		)
			return { environment, exists: undefined };
		const position = node.start ?? 0;
		return {
			environment,
			exists: this.#environmentBranch(
				environment,
				position,
				() => this.builder.emit(Op.Boolean, position, 1),
				() => this.#runtime("hasGlobal", position, [this.#string(node, name)]),
			),
		};
	}

	#writeTarget(
		node: ESTree.Identifier,
		value: number,
		position: number,
		{ environment, exists }: TargetReference,
	): void {
		if (exists !== undefined) {
			const builder = this.builder;
			const missing = builder.newBlock();
			const join = builder.newBlock();
			builder.branch(exists, join, missing, position);
			builder.seal(missing);
			builder.switchTo(missing);
			this.#referenceError(`${node.name} is not defined`, position);
			builder.jump(join, position);
			builder.seal(join);
			builder.switchTo(join);
		}
		this.#writeIdentifier(node, value, position, environment);
	}

	#referenceError(message: string, position: number): void {
		const builder = this.builder;
		this.#runtime("referenceError", position, [
			builder.emit(Op.String, position, builder.propertyName(message)),
		]);
	}

	/**
	 * Web compatibility lets sloppy code assign to a call. It runs the call and then
	 * throws, before it evaluates the value to assign.
	 */
	#callTarget(node: ESTree.CallExpression, message: string): number {
		this.#expression(node);
		const position = node.start ?? 0;
		this.#referenceError(message, position);
		return this.builder.emit(Op.Undefined, position);
	}

	/**
	 * What evaluating `node` does before it could create the global `name`, which does
	 * not exist yet: it runs no code at all ("none"), it reads `name` first and throws
	 * a ReferenceError ("throws"), or it runs code that may create it ("unknown").
	 */
	#beforeCreating(name: string, node: ESTree.Expression): "none" | "throws" | "unknown" {
		const inOrder = (...nodes: ReadonlyArray<ESTree.Expression>) => {
			for (const each of nodes) {
				const effect = this.#beforeCreating(name, each);
				if (effect !== "none") return effect;
			}
			return "none";
		};
		const beforeCode = (...nodes: ReadonlyArray<ESTree.Expression>) =>
			inOrder(...nodes) === "throws" ? "throws" : "unknown";
		switch (node.type) {
			case "Literal":
			case "ThisExpression":
			case "ArrowFunctionExpression":
			case "FunctionExpression":
				return "none";
			case "MetaProperty":
				return node.meta.name === "new" ? "none" : "unknown";
			case "Identifier": {
				// A `with` object or an accessor on the global object runs code when read.
				if (this.#withDepth > 0 || this.#observesEvalVariables) return "unknown";
				if (this.#isGlobal(node.name))
					return node.name === name
						? "throws"
						: Object.hasOwn(IMMUTABLE_GLOBALS, node.name)
							? "none"
							: "unknown";
				if (this.#lookup(node.name) || this.#outerBinding(node.name)) return "none";
				const kind = this.#context.scope.get(node.name)?.kind;
				return kind === "state" || kind === "constant" || kind === "function"
					? "none"
					: "unknown";
			}
			case "UnaryExpression":
				switch (node.operator) {
					case "delete":
						return "unknown";
					case "typeof":
						// Reading a missing global throws, except under `typeof`.
						return node.argument.type === "Identifier" &&
							this.#isGlobal(node.argument.name)
							? "unknown"
							: inOrder(node.argument);
					case "!":
					case "void":
						return inOrder(node.argument);
					default:
						return isPrimitive(node.argument)
							? inOrder(node.argument)
							: beforeCode(node.argument);
				}
			case "BinaryExpression":
				if (node.left.type === "PrivateIdentifier") return "unknown";
				return node.operator === "===" ||
					node.operator === "!==" ||
					(isPrimitive(node.left) &&
						isPrimitive(node.right) &&
						node.operator !== "in" &&
						node.operator !== "instanceof")
					? inOrder(node.left, node.right)
					: beforeCode(node.left, node.right);
			case "TemplateLiteral":
				return node.expressions.every(isPrimitive)
					? inOrder(...node.expressions)
					: beforeCode(...node.expressions.slice(0, 1));
			case "SequenceExpression":
				return inOrder(...node.expressions);
			case "LogicalExpression":
			case "ConditionalExpression": {
				const [first, ...rest] =
					node.type === "LogicalExpression"
						? [node.left, node.right]
						: [node.test, node.consequent, node.alternate];
				const effect = inOrder(first);
				return effect === "none" && inOrder(...rest) !== "none" ? "unknown" : effect;
			}
			case "ArrayExpression":
				for (const element of node.elements) {
					if (element === null) continue;
					if (element.type === "SpreadElement") return beforeCode(element.argument);
					const effect = inOrder(element);
					if (effect !== "none") return effect;
				}
				return "none";
			case "ObjectExpression":
				for (const property of node.properties) {
					if (property.type !== "Property" || property.computed) return "unknown";
					const effect = inOrder(property.value as ESTree.Expression);
					if (effect !== "none") return effect;
				}
				return "none";
			case "MemberExpression":
				return node.object.type === "Super" ? "unknown" : beforeCode(node.object);
			case "CallExpression":
			case "NewExpression":
				return node.callee.type === "Super" ? "unknown" : beforeCode(node.callee);
			default:
				return "unknown";
		}
	}

	/**
	 * The name an anonymous function or class takes from the `target` it is assigned
	 * to. A parenthesized target is no IdentifierRef and names nothing.
	 */
	#nameFor(value: ESTree.Expression, target: ESTree.Identifier): string | undefined {
		if (!isAnonymousFunction(value)) return undefined;
		const { text } = this.#context;
		return text[tokenAt(text, target.end ?? 0, "", false)] === ")"
			? undefined
			: target.name;
	}

	#logicalAssignment(
		target: ESTree.Identifier,
		right: ESTree.Expression,
		operator: LogicalOperator,
		position: number,
		reference: EnvironmentReference | undefined,
	): number {
		const current = this.#readIdentifier(target, reference);
		return this.#logical(operator, current, position, () => {
			const value = this.#expression(right, this.#nameFor(right, target));
			this.#writeIdentifier(target, value, position, reference);
			return value;
		});
	}

	#writeIdentifier(
		node: ESTree.Identifier,
		value: number,
		position: number,
		reference: EnvironmentReference | undefined,
	): void {
		this.#environmentBranch(
			reference,
			position,
			({ base, name }) => {
				this.#runtime("withSetBinding", position, [
					base,
					name,
					value,
					this.builder.emit(Op.Boolean, position, Number(this.#strict)),
				]);
			},
			() => this.#assignIdentifier(node, value, position),
		);
	}

	#assignIdentifier(node: ESTree.Identifier, value: number, position: number): void {
		const binding = this.#lookup(node.name) ?? this.#outerBinding(node.name);
		if (binding) {
			this.#assign(binding, value, position);
			return;
		}
		const module = this.#context.scope.get(node.name);
		if (module === undefined) {
			const external = this.#context.evalBindings?.get(node.name);
			if (external) this.#writeEvalBinding(node, external, value, position);
			else this.#assignGlobal(node, value, position);
		} else if (module.kind === "state") {
			if (module.mutable) this.#assignShared(node, module, value, position);
			else {
				this.#staticIdentifier(node, GlobalRead.strict);
				this.#runtime("assignConstant", position, []);
			}
		} else if (
			module.kind === "constant" ||
			(module.kind === "function" && module.immutable) ||
			module.kind === "import" ||
			module.kind === "namespace" ||
			module.kind === "host"
		)
			this.#runtime("assignConstant", position, []);
		else this.#reject(node, `unsupported assignment to module binding \`${node.name}\``);
	}

	#update(node: ESTree.UpdateExpression): number {
		const position = node.start ?? 0;
		if (node.argument.type === "MemberExpression")
			return this.#memberUpdate(node, node.argument);
		if (node.argument.type === "CallExpression")
			return this.#callTarget(
				node.argument,
				`Invalid left-hand side expression in ${node.prefix ? "prefix" : "postfix"} operation`,
			);
		if (node.argument.type !== "Identifier")
			return this.#reject(
				node.argument,
				`unsupported update target ${node.argument.type}`,
			);
		const reference = this.#resolveEnvironment(node.argument);
		const current = this.#readIdentifier(node.argument, reference);
		const { old, value } = this.#numericUpdate(node.operator, position, current);
		this.#writeIdentifier(node.argument, value, position, reference);
		return node.prefix ? value : old;
	}

	#numericUpdate(operator: ESTree.UpdateOperator, position: number, current: number) {
		const old = this.#runtime("toNumeric", position, [current]);
		const value = this.#runtime("numericUpdate", position, [
			old,
			this.builder.number(operator === "++" ? 1 : -1, position),
		]);
		return { old, value };
	}

	#ordinaryFunction(
		node: ESTree.FunctionExpression | ESTree.FunctionDeclaration,
		name: string,
	): number {
		return this.#closure(
			node,
			name || `<function ${++this.#arrows}>`,
			name,
			true,
			undefined,
			!node.async && !node.generator,
		);
	}

	/** `name` is the name NamedEvaluation gives the arrow, if any. */
	#arrow(node: ESTree.ArrowFunctionExpression, name: string | undefined): number {
		return this.#closure(node, name ?? `<arrow ${++this.#arrows}>`, name ?? "", false);
	}

	/** A method, getter or setter of an object literal: a closure whose `this` is its receiver. */
	#method(node: ESTree.FunctionExpression, name: string, home?: string): number {
		return this.#closure(
			node,
			`<${name}>`,
			name,
			true,
			home === undefined ? undefined : { home },
		);
	}

	/** `label` names the family; `functionName` is the function object's `name`. */
	#closure(
		node:
			| ESTree.ArrowFunctionExpression
			| ESTree.FunctionExpression
			| ESTree.FunctionDeclaration,
		label: string,
		functionName: string,
		receiver: boolean,
		classFunction?: ClassFunction,
		constructible = classFunction?.constructorKind !== undefined,
	): number {
		const base = `${this.name}/${label}`;
		let name = base;
		for (let suffix = 2; this.closures.has(name); suffix++) name = `${base}#${suffix}`;
		this.closures.add(name);
		const child = new FamilyLowering(
			this.#context,
			{
				name,
				kind: "closure",
				params: node.params.length,
				functionName,
				functionLength: expectedArgumentCount(node.params),
				constructible,
				...(node.async ? { async: true } : {}),
				...("generator" in node && node.generator ? { generator: true } : {}),
				...(classFunction?.constructorKind
					? { classConstructor: classFunction.constructorKind }
					: {}),
				entry:
					node.start === node.end
						? (node.start ?? 0)
						: entryPosition(this.#context.text, node),
			},
			this,
			receiver,
		);
		child.#classFunction = classFunction;
		child.lowerFunction(node, false);
		return this.#closureValue(child, node.start ?? 0);
	}

	#closureValue(child: FamilyLowering, position: number): number {
		const captures = [...child.captures];
		const vector = this.builder.emit(
			Op.Captures,
			position,
			this.builder.vector(captures.map((binding) => child.#captureKey(binding))),
		);
		for (const binding of captures) {
			const key = child.#captureKey(binding);
			if (binding.awaited && binding.owner === this.name) {
				binding.awaited.push({ key, vector });
				continue;
			}
			this.#capture(key, binding, vector, position);
		}
		return this.builder.emit(
			Op.Closure,
			position,
			this.builder.closure(child.name),
			vector,
		);
	}

	/**
	 * Lets closures use `bindings` before those have a value, as none of them runs until
	 * then. The function that this returns hands them the values.
	 */
	#tie(bindings: ReadonlyArray<Binding>): () => void {
		const tied = bindings.filter(({ storage }) => storage === undefined);
		for (const binding of tied) binding.awaited = [];
		return () => {
			for (const binding of tied) {
				const vectors = binding.awaited ?? [];
				binding.awaited = undefined;
				for (const { key, vector } of vectors)
					this.#capture(key, binding, vector, NO_SOURCE);
			}
		};
	}

	/** Puts the value of `binding` in the vector of a closure, which keeps that one. */
	#capture(key: string, binding: Binding, vector: number, position: number): void {
		const value = this.#rawBinding(binding, position);
		if (binding.owner === this.name) binding.taken = true;
		this.builder.emit(
			Op.CaptureStore,
			position,
			this.builder.binding(key),
			value,
			vector,
		);
	}

	/** An anonymous class is named `inferred`, or by the property key `key` at run time. */
	#class(
		node: ESTree.ClassDeclaration | ESTree.ClassExpression,
		inferred?: string,
		key?: number,
	): number {
		// Classes are strict even when their definition is evaluated by sloppy code.
		const strict = this.#strict;
		this.#strict = true;
		const builder = this.builder;
		const position = node.start ?? 0;
		const name = node.id?.name;
		const label = name ?? inferred ?? "";
		const index = ++this.#classes;
		const home = `<class ${index} prototype>`;
		const staticHome = `<class ${index} constructor>`;
		this.#enterScope(node);
		this.#markEvalScope([node]);
		const tied = name === undefined ? [] : [this.#declare(name, "const")];
		const parent = node.superClass ? this.#expression(node.superClass) : undefined;
		const brands = this.#declarePrivate(node, index);
		const { functions: privateFunctions } = brands;
		for (const { binding } of privateFunctions.values())
			if (binding.storage === undefined) tied.push(binding);

		const heritage =
			parent === undefined
				? undefined
				: this.#runtime("classHeritage", position, [parent]);
		let constructor: ESTree.FunctionExpression | undefined;
		const methods: Array<{ node: ESTree.MethodDefinition; key: ClassKey }> = [];
		const fields: Array<ClassField> = [];
		const statics: Array<ClassField | ESTree.StaticBlock> = [];
		for (const element of node.body.body) {
			if (element.type === "StaticBlock") {
				statics.push(element);
				continue;
			}
			if (element.type === "MethodDefinition" && element.kind === "constructor") {
				constructor = element.value;
				continue;
			}
			if (
				(element.type !== "MethodDefinition" && element.type !== "PropertyDefinition") ||
				!element.key
			) {
				this.#reject(element, "unsupported class element");
				continue;
			}
			const key: ClassKey =
				element.key.type === "PrivateIdentifier"
					? { type: "private", value: `<private ${element.key.name}>` }
					: this.#classKey(
							element.key,
							element.computed,
							index,
							methods.length + fields.length + statics.length,
						);
			if (element.type === "MethodDefinition" && key.type === "private") continue;
			if (element.type === "MethodDefinition") methods.push({ node: element, key });
			else if (element.static) statics.push({ node: element, key });
			else fields.push({ node: element, key });
		}
		const defaultDerived = constructor === undefined && parent !== undefined;
		const empty: ESTree.FunctionExpression = {
			type: "FunctionExpression",
			id: null,
			async: false,
			generator: false,
			params: [],
			body: { type: "BlockStatement", body: [], start: position, end: position },
			start: position,
			end: position,
		};
		const settle = this.#tie(tied);
		const ctor = this.#closure(
			constructor ?? empty,
			`<class ${label || index}>`,
			label,
			true,
			{
				...(name === undefined ? {} : { name }),
				constructorKind: parent === undefined ? "base" : "derived",
				fields,
				brand: brands.instance && { binding: brands.instance, position },
				defaultDerived,
			},
		);
		// Static elements see the name and may redefine it, so it cannot wait for the
		// definition under `key`. The property on the scratch object goes unused.
		if (key !== undefined)
			this.#runtime("defineMethod", position, [
				this.#nullPrototypeObject(position),
				key,
				ctor,
			]);
		const prototype = builder.emit(
			Op.GetNamed,
			position,
			ctor,
			builder.propertyName("prototype"),
		);
		if (parent !== undefined && heritage !== undefined)
			this.#runtime("classLink", position, [ctor, prototype, parent, heritage]);
		if (name !== undefined) this.#initialize(name, ctor);
		this.#declare(home, "const");
		this.#initialize(home, prototype);
		const staticBinding = this.#declare(staticHome, "const");
		this.#initialize(staticHome, ctor);
		for (const [method, { binding, receiver }] of privateFunctions) {
			const methodName = privateFunctionName(method);
			this.#initialize(
				binding.name,
				this.#closure(method.value, `<${methodName}>`, methodName, true, {
					home: method.static ? staticHome : home,
					receiver,
				}),
			);
		}
		if (brands.static) this.#brand(ctor, brands.static, position);
		settle();
		for (const { node: method, key } of methods) {
			const prefix =
				method.kind === "get" || method.kind === "set" ? `${method.kind} ` : "";
			const methodName = key.type === "name" ? prefix + key.value : "";
			const value = this.#closure(
				method.value,
				`<${methodName || key.value}>`,
				methodName,
				true,
				{ home: method.static ? staticHome : home },
			);
			const operation =
				method.kind === "get"
					? "defineGetter"
					: method.kind === "set"
						? "defineSetter"
						: "defineMethod";
			this.#runtime(operation, method.start ?? position, [
				method.static ? ctor : prototype,
				this.#readClassKey(key, method),
				value,
			]);
		}
		const previousReceiver = this.#staticReceiver;
		const previousBinding = this.#staticReceiverBinding;
		this.#staticReceiver = ctor;
		this.#staticReceiverBinding = staticBinding;
		for (const element of statics) {
			if ("type" in element) this.#staticBlock(element);
			else this.#fields([element], ctor);
		}
		this.#staticReceiver = previousReceiver;
		this.#staticReceiverBinding = previousBinding;
		this.#scopes.pop();
		this.#strict = strict;
		return ctor;
	}

	/**
	 * Declares the private names of a class. Its methods get a brand per kind of object that
	 * has them, and a binding per function.
	 */
	#declarePrivate(node: ESTree.ClassDeclaration | ESTree.ClassExpression, index: number) {
		const { body } = node.body;
		const functions = new Map<
			ESTree.MethodDefinition,
			{ readonly binding: Binding; readonly receiver: Binding | undefined }
		>();
		const brands: { instance?: Binding; static?: Binding } = {};
		let escaping: ReadonlySet<string> | undefined;
		let isShared: boolean | undefined;
		for (const element of body) {
			if (
				(element.type !== "PropertyDefinition" && element.type !== "MethodDefinition") ||
				element.key?.type !== "PrivateIdentifier"
			)
				continue;
			const { name } = element.key;
			const label = `<private ${name}>`;
			if (element.type === "PropertyDefinition") {
				this.#declarePrivateName(label, element.start ?? 0);
				continue;
			}
			const owner = element.static ? "static" : "instance";
			const brand = (brands[owner] ??= this.#declarePrivateName(
				`<class ${index} ${owner} brand>`,
				node.start ?? 0,
			));
			const existing = this.#scopes.at(-1)!.get(label)?.privateMethod;
			const { functions: parts } =
				existing ??
				(this.#declare(label, "const").privateMethod = { brand, functions: {} });
			const kind =
				element.kind === "get" || element.kind === "set" ? element.kind : "method";
			// Code in a key can hand out a closure before the class has made its functions, and
			// the text of an eval finds them where the scope keeps them.
			isShared ??=
				this.#evalScopes.has(this.#scopes.at(-1)!) ||
				body.some(
					(each) => "computed" in each && each.computed && namesPrivate(each.key),
				);
			const binding = this.#declare(
				`<class ${index} ${privateFunctionName(element)}>`,
				"const",
				isShared,
			);
			parts[kind] = binding;
			escaping ??= this.#context.containsEval?.has(node)
				? undefined
				: escapingMethods(node);
			functions.set(element, {
				binding,
				receiver: kind !== "method" || escaping?.has(name) === false ? brand : undefined,
			});
		}
		return { ...brands, functions };
	}

	#declarePrivateName(name: string, position: number): Binding {
		const binding = this.#declare(name, "const");
		this.#initialize(name, this.#runtime("privateName", position, []));
		return binding;
	}

	/** Gives `object` the methods that `brand` stands for, which it can't have already. */
	#brand(object: number, brand: Binding, position: number): void {
		this.#runtime("definePrivate", position, [
			object,
			this.#readBinding(brand, position),
			this.builder.emit(Op.Undefined, position),
		]);
	}

	/** A class static block has a variable scope and completion of its own. */
	#staticBlock(block: ESTree.StaticBlock): void {
		this.initializers.push({
			start: block.start ?? 0,
			end: block.end ?? 0,
			kind: PositionInitializer.static,
		});
		const outer = this.#variables;
		this.#enterScope(block);
		const variables = this.#scopes.at(-1)!;
		this.#markEvalScope([block]);
		walkSyntax(
			block.body,
			(node) => {
				if (node.type !== "VariableDeclaration" || node.kind !== "var") return;
				for (const declaration of node.declarations)
					for (const name of boundNames(declaration.id)) {
						if (variables.has(name)) continue;
						this.#declare(name, "let");
						this.#initialize(name, this.builder.emit(Op.Undefined, block.start ?? 0));
					}
			},
			true,
		);
		this.#variables = variables;
		const completion = this.#completion;
		this.#completion = undefined;
		this.#block(block.body);
		this.#completion = completion;
		this.#variables = outer;
		this.#scopes.pop();
	}

	#classKey(
		key: ESTree.Expression,
		computed: boolean,
		owner: number,
		ordinal: number,
	): ClassKey {
		if (!computed) {
			if (key.type === "Identifier") return { type: "name", value: key.name };
			if (key.type === "Literal") return { type: "name", value: String(key.value) };
			this.#reject(key, `unsupported class key ${key.type}`);
			return { type: "name", value: "" };
		}
		const binding = `<class ${owner} key ${ordinal}>`;
		this.#declare(binding, "const");
		this.#initialize(
			binding,
			this.#runtime("key", key.start ?? 0, [this.#expression(key)]),
		);
		return { type: "binding", value: binding };
	}

	#readClassKey(key: ClassKey, node: ESTree._Node): number {
		return key.type === "name"
			? this.#string(node, key.value)
			: this.#identifier({
					type: "Identifier",
					name: key.value,
					...(node.start === undefined ? {} : { start: node.start }),
				});
	}

	#privateBinding({ name }: ESTree.PrivateIdentifier): Binding | undefined {
		const label = `<private ${name}>`;
		return this.#lookup(label) ?? this.#outerBinding(label);
	}

	/** The name of a private field, or the brand that stands for a private method. */
	#privateKey(node: ESTree.PrivateIdentifier): number {
		const local = this.#privateBinding(node);
		const position = node.start ?? 0;
		if (local) return this.#readBinding(local.privateMethod?.brand ?? local, position);
		const inherited = this.#context.evalLayout?.privateNames?.find(
			({ name }) => name === node.name,
		);
		return inherited
			? this.#evalLocation(inherited.index, position)
			: this.#reject(node, `missing lexical binding for private name #${node.name}`);
	}

	#initializeInstance(
		constructor: ClassFunction,
		receiver: number,
		owner: FamilyLowering = this,
	): void {
		// Instance elements close over the class environment independently of
		// the constructor's parameters and body declarations.
		this.#withoutScopes(owner, () => {
			const { brand } = constructor;
			if (brand) this.#brand(receiver, brand.binding, brand.position);
			this.#fields(constructor.fields ?? [], receiver);
		});
	}

	#withoutScopes(owner: FamilyLowering, body: () => void): void {
		const saved = this.#scopes.splice(0);
		try {
			if (this === owner) body();
			else this.#outer!.#withoutScopes(owner, body);
		} finally {
			this.#scopes.push(...saved);
		}
	}

	#fields(fields: ReadonlyArray<ClassField>, receiver: number): void {
		const previous = this.#initializingField;
		this.#initializingField = true;
		for (const { node, key } of fields) {
			const position = node.start ?? 0;
			this.initializers.push({
				start: position,
				end: node.end ?? position,
				kind: node.static ? PositionInitializer.static : PositionInitializer.instance,
			});
			const name = this.#readClassKey(key, node);
			if (key.type === "binding" && node.value && isAnonymousFunction(node.value)) {
				this.#defineNamed(receiver, name, node.value, position);
				continue;
			}
			const value = node.value
				? this.#expression(
						node.value,
						node.key.type === "PrivateIdentifier" ? `#${node.key.name}` : key.value,
					)
				: this.builder.emit(Op.Undefined, position);
			this.#runtime(key.type === "private" ? "definePrivate" : "defineField", position, [
				receiver,
				name,
				value,
			]);
		}
		this.#initializingField = previous;
	}

	/** Defines a property whose computed key names `node`, an anonymous function or class. */
	#defineNamed(
		object: number,
		key: number,
		node: ESTree.Expression,
		position: number,
	): void {
		const isClass = node.type === "ClassExpression";
		this.#runtime("literalDefine", position, [
			object,
			key,
			isClass ? this.#class(node, undefined, key) : this.#expression(node),
			this.builder.number(isClass ? 0 : 3, position),
		]);
	}

	#superHome(node: ESTree._Node): number {
		return (
			this.#lexicalSuperHome(node.start ?? 0) ??
			this.#reject(node, "unsupported lexical super property")
		);
	}

	#lexicalSuperHome(position: number): number | undefined {
		if (this.#staticReceiver !== undefined) return this.#staticReceiver;
		const owner = this.#receiver ? this : this.#lexicalReceiver();
		if (owner && owner.#staticReceiverBinding)
			return this.#rawBinding(owner.#staticReceiverBinding, position);
		const home = owner && owner.#classFunction?.home;
		if (owner && home !== undefined)
			return this.#readBinding(owner.#outerBinding(home)!, position);
		if (owner && owner.#classFunction?.constructorKind)
			return this.builder.emit(
				Op.GetNamed,
				position,
				this.#invocationCallee(owner, position),
				this.builder.propertyName("prototype"),
			);
		const inherited = !owner ? this.#context.evalLayout?.superHome : undefined;
		return inherited === undefined ? undefined : this.#evalLocation(inherited, position);
	}

	#constructSuper(
		node: ESTree._Node,
		args: ReadonlyArray<ESTree.Expression | ESTree.SpreadElement>,
		forward = false,
	): number {
		const owner = this.#receiver ? this : this.#lexicalReceiver();
		const constructor = owner && owner.#classFunction;
		const position = node.start ?? 0;
		if (!owner) {
			const inherited = this.#context.evalLayout?.superCall;
			if (inherited) {
				const parent = this.#runtime("getPrototype", position, [
					this.#evalLocation(inherited.constructor, position),
				]);
				return this.#invokeValues(
					this.#evalLocation(inherited.invoke, position),
					undefined,
					[parent, this.#array(args, position, true)],
					position,
				);
			}
		}
		if (!owner || constructor?.constructorKind !== "derived")
			return this.#reject(node, "unsupported lexical super call");
		const builder = this.builder;
		const parent = this.#runtime("getPrototype", position, [
			this.#invocationCallee(owner, position),
		]);
		const target = this.#newTarget(position);
		const last = this.#lastSpread(args, position);
		const spread = forward || args.some((arg) => arg.type === "SpreadElement");
		const [operation, values]: [RuntimeName, Array<number>] =
			last !== undefined
				? ["superConstructIterable", last]
				: spread
					? [
							"superConstructSpread",
							[
								forward
									? builder.emit(Op.Rest, position, 0)
									: this.#array(args, position, true),
							],
						]
					: ["superConstruct", this.#values(args)];
		return this.#finishSuper(
			owner,
			constructor,
			parent,
			target,
			values,
			operation,
			position,
		);
	}

	#finishSuper(
		owner: FamilyLowering,
		constructor: ClassFunction,
		parent: number,
		target: number,
		values: ReadonlyArray<number>,
		operation: RuntimeName,
		position: number,
	): number {
		const receiver = owner.#capturedReceiver();
		const result = this.#runtime(operation, position, [
			parent,
			target,
			this.#thisRaw(position, receiver),
			...values,
		]);
		// An arrow can run super() while the parent constructor runs, so a captured
		// receiver is checked when that constructor returns, not when this call began.
		if (receiver.storage)
			this.#runtime(
				"bindThis",
				position,
				this.#contextOperands(receiver, position, result),
			);
		else this.#assign(receiver, result);
		this.#initializeInstance(constructor, result, owner);
		return result;
	}

	// Only the constructor's compiler can initialize its instance elements.
	#evalSuperInvoker(owner: FamilyLowering, position: number): number {
		const name = `${this.name}/<eval super ${this.closures.size}>`;
		this.closures.add(name);
		const child = new FamilyLowering(
			this.#context,
			{
				name,
				kind: "closure",
				params: 2,
				functionName: "",
				functionLength: 2,
				constructible: false,
				entry: position,
			},
			this,
		);
		child.#strict = true;
		const builder = child.builder;
		const parent = builder.emit(Op.Param, position, 0);
		const args = builder.emit(Op.Param, position, 1);
		const result = child.#finishSuper(
			owner,
			owner.#classFunction!,
			parent,
			child.#newTarget(position),
			[args],
			"superConstructSpread",
			position,
		);
		builder.emit(Op.Return, position, result);
		child.#finish(false);
		return this.#closureValue(child, position);
	}

	#call(node: ESTree.CallExpression): number {
		const result = this.#calledValue(node);
		const base = this.#context.createdRequireSites.get(node);
		if (base === undefined) return result;
		const { builder } = this;
		const position = this.#positionOf(node);
		return this.#runtime("attachCreatedRequire", position, [
			result,
			builder.emit(Op.String, position, builder.propertyName(base)),
		]);
	}

	#calledValue(node: ESTree.CallExpression): number {
		const builder = this.builder;
		const position = this.#positionOf(node);
		const { callee } = node;
		const reference =
			callee.type === "Identifier" ? this.#resolveEnvironment(callee) : undefined;
		if (callee.type === "Identifier" && this.#context.evalSites?.has(node))
			return this.#directEval(node, callee, reference, position);
		if (reference && callee.type === "Identifier") {
			const value = this.#readIdentifier(callee, reference);
			if (node.optional) this.#skipNullish(value, position);
			return this.#invoke(value, reference.receiver, node.arguments, position, callee);
		}
		const args = this.#withoutLiteralSpreads(node.arguments);
		if (args !== node.arguments) node = { ...node, arguments: args };
		const spread = args.some((argument) => argument.type === "SpreadElement");
		const plain = !node.optional && !spread;
		const call = (op: OpCode, a: number) => {
			const values = this.#values(node.arguments);
			return builder.emit(op, position, a, builder.operandList(values), values.length);
		};
		if (
			plain &&
			callee.type === "Identifier" &&
			!this.#lookup(callee.name) &&
			!this.#outerBinding(callee.name)
		) {
			if (this.#context.dataModule && callee.name === "__maligator_bytes")
				return this.#runtime("bytesModule", position, this.#values(node.arguments));
			if (this.#context.dataModule && callee.name === "__maligator_json") {
				const [{ value: text }] = node.arguments as [ESTree.StringLiteral];
				const offset = jsonErrorOffset(text);
				if (offset !== undefined) {
					// The driver generated this call, so its own position says nothing about the file.
					const start = locate(lineStarts(text), offset);
					this.#context.reject(
						{ loc: { start, end: start } },
						"syntax error: invalid JSON",
						{ phase: "parse", name: "SyntaxError" },
					);
				}
				return this.#runtime("jsonModule", position, this.#values(node.arguments));
			}
			if (this.#context.assetModule && callee.name === "__maligator_asset")
				return this.#runtime("assetHandle", position, this.#values(node.arguments));
			const library = this.#context.ffiLibrary;
			const ffiBinding =
				library === undefined ? undefined : /^__ffi_(\d+)$/.exec(callee.name);
			if (ffiBinding && node.arguments.length === 0)
				return call(
					Op.Call,
					builder.callee({
						kind: "symbol",
						symbol: `_${ffiExportSymbol(library!, Number(ffiBinding[1]))}`,
					}),
				);
			const binding = this.#context.scope.get(callee.name);
			if (binding?.kind === "function") {
				if (!binding.early) return this.#rejectLate(callee);
				return call(Op.Call, builder.callee({ kind: "local", family: binding.family }));
			}
			if (binding?.kind === "state" && !binding.mutable && binding.family !== undefined) {
				// The read throws until the `const` holds its function, and it holds no other.
				this.#readCell(binding, callee.start ?? 0, callee.name);
				return call(Op.Call, builder.callee({ kind: "local", family: binding.family }));
			}
			if (
				!this.#context.mutablePrimordials &&
				binding === undefined &&
				this.#isGlobal(callee.name)
			) {
				if (callee.name === "Number") {
					const [first] = this.#values(node.arguments);
					return first === undefined
						? builder.number(0, position)
						: builder.emit(Op.ToNumber, position, first, 1);
				}
				if (callee.name === "Boolean") {
					const [first] = this.#values(node.arguments);
					return first === undefined
						? builder.emit(Op.Boolean, position, 0)
						: builder.emit(Op.Not, position, builder.emit(Op.Not, position, first));
				}
				const builtin = builtinOf(GLOBAL_FUNCTIONS, callee.name, node.arguments.length);
				if (builtin >= 0) return call(Op.BuiltinCall, builtin);
			}
		}
		const searched = plain ? this.#literalMethod(node, position) : undefined;
		if (searched !== undefined) return searched;
		const builtin = plain ? this.#lockedBuiltin(node) : -1;
		if (builtin >= 0) return call(Op.BuiltinCall, builtin);
		if (callee.type === "MemberExpression") {
			// The callee is read from its object before the arguments are evaluated, and
			// the object is the receiver.
			const hidden = this.#context.mutablePrimordials ? undefined : hiddenRegExp(node);
			if (hidden === callee.object) this.#hidden = { literal: hidden };
			const member = this.#member(callee);
			if (!member) return builder.emit(Op.Undefined, position);
			const method = this.#get(member, this.#positionOf(callee));
			if (hidden !== undefined && hidden !== callee.object)
				this.#hidden = { literal: hidden, receiver: member.object };
			if (node.optional) this.#skipNullish(method, position);
			if (
				member.kind === "named" &&
				callee.property.type === "Identifier" &&
				!spread &&
				node.arguments.length === 1
			) {
				const name = callee.property.name;
				const entry =
					name === "exec"
						? "regexpExecCall"
						: name === "test"
							? "regexpTestCall"
							: name === "charCodeAt"
								? "stringCharCodeAtCall"
								: undefined;
				if (entry !== undefined) {
					this.#nameValue("called", position, printedValue(callee));
					return this.#runtime(entry, position, [
						method,
						member.object,
						...this.#values(node.arguments),
					]);
				}
			}
			return this.#invoke(method, receiverOf(member), node.arguments, position, callee);
		}
		if (
			callee.type === "ChainExpression" &&
			callee.expression.type === "MemberExpression"
		) {
			const method = this.#chainedMethod(callee, callee.expression);
			if (node.optional) this.#skipNullish(method.callee, position);
			return this.#invoke(
				method.callee,
				method.receiver,
				node.arguments,
				position,
				callee,
			);
		}
		if (callee.type === "Super") return this.#constructSuper(node, node.arguments);
		const value = this.#expression(callee);
		if (node.optional) this.#skipNullish(value, position);
		return this.#invoke(value, undefined, node.arguments, position, callee);
	}

	/**
	 * `elements` with those of each array literal that is spread among them in its place.
	 * Iterating a new array runs no code that could tell, unless the program can replace how.
	 */
	#withoutLiteralSpreads<Element extends ESTree.Expression | ESTree.SpreadElement | null>(
		elements: Array<Element>,
	): Array<Element> {
		if (this.#context.mutablePrimordials) return elements;
		const spread = (element: Element) =>
			element?.type === "SpreadElement" &&
			element.argument.type === "ArrayExpression" &&
			!element.argument.elements.includes(null)
				? (element.argument.elements as Array<Element>)
				: undefined;
		if (!elements.some(spread)) return elements;
		return elements.flatMap((element) => {
			const inner = spread(element);
			return inner ? this.#withoutLiteralSpreads(inner) : [element];
		});
	}

	/**
	 * A call of a method that only reads the array, on a short array literal: comparisons
	 * with each element, or the text of them all. The array would live for nothing else.
	 */
	#literalMethod(node: ESTree.CallExpression, position: number): number | undefined {
		const { callee, arguments: args } = node;
		if (
			this.#context.mutablePrimordials ||
			callee.type !== "MemberExpression" ||
			callee.computed ||
			callee.optional ||
			callee.property.type !== "Identifier" ||
			callee.object.type !== "ArrayExpression"
		)
			return undefined;
		const { name } = callee.property;
		const elements = this.#withoutLiteralSpreads(callee.object.elements);
		if (
			elements.length === 0 ||
			elements.length > READ_ELEMENTS ||
			elements.some((element) => element === null || element.type === "SpreadElement")
		)
			return undefined;
		const literals = elements as ReadonlyArray<ESTree.Expression>;
		const [argument] = args as ReadonlyArray<ESTree.Expression>;
		if ((name === "includes" || name === "indexOf") && args.length === 1)
			return this.#searchElements(literals, argument!, name, position);
		if (name !== "join" || args.length > 1) return undefined;
		if (argument === undefined) return this.#joinElements(node, literals, ",");
		return argument.type === "Literal" && typeof argument.value === "string"
			? this.#joinElements(node, literals, argument.value)
			: undefined;
	}

	#searchElements(
		elements: ReadonlyArray<ESTree.Expression>,
		argument: ESTree.Expression,
		name: "includes" | "indexOf",
		position: number,
	): number {
		const { builder } = this;
		const values = this.#values(elements);
		const sought = this.#expression(argument);
		const result = builder.newVariable();
		const join = builder.newBlock();
		const isIndex = name === "indexOf";
		const compare = (equal: number, index: number) => {
			const found = builder.newBlock();
			const next = builder.newBlock();
			builder.branch(equal, found, next, position);
			builder.seal(found);
			builder.switchTo(found);
			builder.write(
				result,
				isIndex ? builder.number(index, position) : builder.emit(Op.Boolean, position, 1),
			);
			builder.jump(join, position);
			builder.seal(next);
			builder.switchTo(next);
		};
		for (const [index, value] of values.entries())
			compare(builder.emit(Op.StrictEq, position, value, sought), index);
		// Unlike `===`, `includes` finds NaN.
		const canBeNaN = (node: ESTree.Expression) =>
			node.type !== "Literal" && node.type !== "TemplateLiteral";
		const others = values.filter((_, index) => canBeNaN(elements[index]!));
		const isNaN = (value: number) => builder.emit(Op.StrictNe, position, value, value);
		if (!isIndex && others.length > 0 && canBeNaN(argument)) {
			const nans = builder.newBlock();
			const missing = builder.newBlock();
			builder.branch(isNaN(sought), nans, missing, position);
			builder.seal(nans);
			builder.switchTo(nans);
			for (const value of others) compare(isNaN(value), 0);
			builder.jump(missing, position);
			builder.seal(missing);
			builder.switchTo(missing);
		}
		builder.write(
			result,
			isIndex ? builder.number(-1, position) : builder.emit(Op.Boolean, position, 0),
		);
		builder.jump(join, position);
		builder.seal(join);
		builder.switchTo(join);
		return builder.read(result, position);
	}

	#joinElements(
		node: ESTree.CallExpression,
		elements: ReadonlyArray<ESTree.Expression>,
		separator: string,
	): number {
		const { builder } = this;
		const position = this.#positionOf(node);
		const values = this.#values(elements);
		const parts: Array<number> = [];
		for (const [index, value] of values.entries()) {
			if (index > 0 && separator !== "") parts.push(this.#string(node, separator));
			const text = isNeverNullish(elements[index]!)
				? value
				: this.#logical("??", value, position, () => this.#string(node, ""));
			parts.push(this.#runtime("templatePart", position, [text]));
		}
		if (parts.length === 1) return builder.emit(Op.ToString, position, parts[0]);
		return this.#runtime("templateConcat", position, parts);
	}

	/** The index in `BUILTINS` of what a call names, or -1 when the program could replace that. */
	#lockedBuiltin({ callee, arguments: args }: ESTree.CallExpression): number {
		const named = this.#lockedMember(callee);
		return named ? builtinOf(named.owner, named.name, args.length) : -1;
	}

	/** The object that a loop goes over the original `Object.entries` of. */
	#entriesOf(node: ESTree.Expression): ESTree.Expression | undefined {
		if (node.type !== "CallExpression" || node.optional || node.arguments.length !== 1)
			return undefined;
		const [object] = node.arguments;
		const named = this.#lockedMember(node.callee);
		return named?.owner === "Object" &&
			named.name === "entries" &&
			object!.type !== "SpreadElement"
			? object
			: undefined;
	}

	/** The `owner.name` that a callee reads from a global the program can't replace. */
	#lockedMember(
		callee: ESTree.CallExpression["callee"],
	): { owner: string; name: string } | undefined {
		if (
			this.#context.mutablePrimordials ||
			this.#withDepth > 0 ||
			this.#observesEvalVariables ||
			callee.type !== "MemberExpression" ||
			callee.computed ||
			callee.object.type !== "Identifier" ||
			callee.property.type !== "Identifier" ||
			!this.#isGlobal(callee.object.name)
		)
			return undefined;
		return { owner: callee.object.name, name: callee.property.name };
	}

	#directEval(
		node: ESTree.CallExpression,
		callee: ESTree.Identifier,
		reference: EnvironmentReference | undefined,
		position: number,
	): number {
		const builder = this.builder;
		const value = this.#readIdentifier(callee, reference);
		const direct = this.#runtime("isEvalIntrinsic", position, [value]);
		const spread = node.arguments.some((argument) => argument.type === "SpreadElement");
		const values = spread
			? [this.#array(node.arguments, position, true)]
			: this.#values(node.arguments);
		const evalBlock = builder.newBlock();
		const ordinary = builder.newBlock();
		const join = builder.newBlock();
		const result = builder.newVariable();
		builder.branch(direct, evalBlock, ordinary, position);
		builder.seal(evalBlock);
		builder.switchTo(evalBlock);
		const first = values[0] ?? builder.emit(Op.Undefined, position);
		const [layout, environment] = this.#evalScope(position);
		builder.write(
			result,
			this.#runtime("directEval", position, [
				first,
				builder.emit(Op.Boolean, position, Number(spread)),
				layout,
				environment,
			]),
		);
		builder.jump(join, position);
		builder.seal(ordinary);
		builder.switchTo(ordinary);
		const receiver = reference?.receiver;
		builder.write(
			result,
			spread
				? this.#runtime("callSpread", position, [
						value,
						receiver ?? builder.emit(Op.Undefined, position),
						first,
						this.#sourceName(callee),
					])
				: this.#invokeValues(value, receiver, values, position, callee),
		);
		builder.jump(join, position);
		builder.seal(join);
		builder.switchTo(join);
		return builder.read(result, position);
	}

	#evalScope(position: number): [number, number] {
		const builder = this.builder;
		const environments: Array<EvalScopeEnvironment> = [];
		const values: Array<number> = [];
		const contexts = new Map<Binding, number>();
		const privateNames = new Map<
			string,
			NonNullable<EvalScopeLayout["privateNames"]>[number]
		>();
		let variableEnvironment: number | undefined;
		const add = (value: number) => values.push(value) - 1;
		const capture = (binding: Binding) => {
			let index = contexts.get(binding);
			if (index === undefined) {
				index = add(this.#rawBinding(binding, position));
				contexts.set(binding, index);
			}
			return index;
		};
		const cellOf = ({ name, storage }: Binding) => {
			if (!storage)
				throw new Error(`${this.name}: eval binding ${name} has no live cell`);
			return { index: capture(storage.context.binding), slot: storage.slot };
		};
		const collect = (owner: FamilyLowering) => {
			for (let i = owner.#scopes.length - 1; i >= 0; i--) {
				const scope = owner.#scopes[i]!;
				const bindings: Array<EvalScopeBinding> = [];
				for (const [name, binding] of scope) {
					if (name.startsWith("<private ")) {
						const description = name.slice(9, -1);
						const method = binding.privateMethod;
						if (!privateNames.has(description))
							privateNames.set(description, {
								name: description,
								index: add(this.#readBinding(method?.brand ?? binding, position)),
								...(method ? { methods: mapFunctions(method.functions, cellOf) } : {}),
							});
					}
					if (name.startsWith("<") || name === "this") continue;
					bindings.push({
						name,
						kind: binding.functionName
							? "function-name"
							: binding.kind === "const"
								? "immutable"
								: "mutable",
						location: { kind: "cell", ...cellOf(binding) },
					});
				}
				const object = scope.get(WITH_OBJECT);
				const variables = scope.get(EVAL_VARIABLES);
				if (scope === this.#variableScope) variableEnvironment = environments.length;
				if (object || variables || bindings.length > 0)
					environments.push({
						bindings,
						...(object ? { object: capture(object) } : {}),
						...(variables ? { variables: capture(variables) } : {}),
						...(owner.#simpleCatchScopes.has(scope) ? { simpleCatch: true } : {}),
					});
			}
		};
		collect(this);
		for (let owner = this.#outer; owner; owner = owner.#outer) collect(owner);
		// Script lexicals are already resolved through the global declarative record.
		if (!this.#context.script) {
			const bindings: Array<EvalScopeBinding> = [];
			let module: number | undefined;
			for (const [name, binding] of this.#context.scope) {
				if (name.startsWith("<") || name.startsWith("\0")) continue;
				let location: EvalScopeBinding["location"] = { kind: "unsupported" };
				if (binding.kind === "state") {
					module ??= add(
						builder.emit(
							Op.FunctionValue,
							position,
							builder.callee({ kind: "local", family: MODULE_BODY }),
						),
					);
					location = {
						kind: "module",
						index: module,
						slot: binding.hoisted ? ~binding.slot : binding.slot,
					};
				} else if (binding.kind === "import" || binding.kind === "namespace") {
					location = {
						kind: "import",
						index: add(
							builder.emit(
								Op.FunctionValue,
								position,
								builder.callee({ kind: "local", family: evalImportReader(name) }),
							),
						),
					};
				} else if (
					binding.kind === "host" ||
					((binding.kind === "constant" || binding.kind === "function") && binding.early)
				) {
					const value =
						binding.kind === "host"
							? this.#runtime("hostRead", position, [
									builder.number(binding.slot, position),
								])
							: binding.kind === "constant"
								? builder.emit(
										Op.ConstantRead,
										position,
										builder.constantRef({ specifier: null, name }),
									)
								: builder.emit(
										Op.FunctionValue,
										position,
										builder.callee({ kind: "local", family: binding.family }),
									);
					location = { kind: "value", index: add(value) };
				}
				bindings.push({
					name,
					kind: binding.kind === "state" && binding.mutable ? "mutable" : "immutable",
					location,
				});
			}
			if (bindings.length > 0) environments.push({ bindings });
		}

		const inherited = this.#context.evalLayout;
		const capturedIndices = new Map<number, number>();
		const inherit = (index: number) => {
			let slot = capturedIndices.get(index);
			if (slot === undefined) {
				slot = add(this.#evalLocation(index, position));
				capturedIndices.set(index, slot);
			}
			return slot;
		};
		if (inherited) {
			if (this.kind === "module" && inherited.variableEnvironment !== undefined)
				variableEnvironment = environments.length + inherited.variableEnvironment;
			for (const entry of inherited.privateNames ?? [])
				if (!privateNames.has(entry.name))
					privateNames.set(entry.name, {
						...entry,
						index: inherit(entry.index),
						...(entry.methods
							? {
									methods: mapFunctions(entry.methods, ({ index, slot }) => ({
										index: inherit(index),
										slot,
									})),
								}
							: {}),
					});
			for (const { bindings, object, variables, simpleCatch } of inherited.environments)
				environments.push({
					bindings: bindings.map(({ name, kind, location }) => ({
						name,
						kind,
						location:
							location.kind === "unsupported"
								? location
								: { ...location, index: inherit(location.index) },
					})),
					...(object === undefined ? {} : { object: inherit(object) }),
					...(variables === undefined ? {} : { variables: inherit(variables) }),
					...(simpleCatch ? { simpleCatch } : {}),
				});
		}

		const owner =
			this.#receiver || this.#staticReceiverBinding ? this : this.#lexicalReceiver();
		const storage =
			owner && !owner.#staticReceiverBinding
				? owner.#receiverBinding?.storage
				: undefined;
		const inheritedReceiver = !owner && inherited?.receiver;
		// A derived constructor may still be waiting for super(). The eval text
		// can avoid this or return a closure that reads it after initialization.
		const receiver = inheritedReceiver
			? { ...inheritedReceiver, index: inherit(inheritedReceiver.index) }
			: storage
				? { index: capture(storage.context.binding), slot: storage.slot }
				: { index: add(this.#this(position)) };

		let classInitializer =
			this.#initializingField || this.#staticReceiverBinding !== undefined;
		if (!this.#receiver)
			for (
				let caller = this.#outer;
				caller && !classInitializer;
				caller = caller.#outer
			) {
				classInitializer =
					caller.#initializingField || caller.#staticReceiverBinding !== undefined;
				if (caller.#receiver) break;
			}
		if (!owner && inherited?.classInitializer) classInitializer = true;
		const newTarget =
			classInitializer || (owner && owner.#receiver)
				? add(this.#newTarget(position))
				: inherited?.newTarget !== undefined && !owner
					? inherit(inherited.newTarget)
					: undefined;
		const home = this.#lexicalSuperHome(position);
		const superHome = home === undefined ? undefined : add(home);
		const inheritedSuper = !owner ? inherited?.superCall : undefined;
		const superCall = classInitializer
			? undefined
			: owner && owner.#classFunction?.constructorKind === "derived"
				? {
						constructor: add(this.#invocationCallee(owner, position)),
						invoke: add(this.#evalSuperInvoker(owner, position)),
					}
				: inheritedSuper
					? {
							constructor: inherit(inheritedSuper.constructor),
							invoke: inherit(inheritedSuper.invoke),
						}
					: undefined;
		const layout: EvalScopeLayout = {
			strict: this.#strict,
			context: this.#context.evalCode
				? "dynamic"
				: this.#withDepth > 0
					? "with"
					: this.kind !== "module"
						? "function"
						: this.#context.script
							? "script"
							: "module",
			environments,
			receiver,
			newTarget,
			classInitializer,
			variableEnvironment,
			superHome,
			superCall,
			...(privateNames.size > 0 ? { privateNames: [...privateNames.values()] } : {}),
		};
		const text = builder.emit(
			Op.String,
			position,
			builder.propertyName(JSON.stringify(layout)),
		);
		const live = this.#runtime("newContext", position, [
			builder.number(Math.max(1, values.length), position),
		]);
		for (const [slot, value] of values.entries())
			this.#runtime("initializeContext", position, [
				live,
				builder.number(slot, position),
				value,
			]);
		return [text, live];
	}

	/** Calls a function value, with `receiver` as `this`, or undefined without one. */
	#invoke(
		callee: number,
		receiver: number | undefined,
		args: ReadonlyArray<ESTree.Expression | ESTree.SpreadElement>,
		position: number,
		source: ESTree.Expression,
	): number {
		const builder = this.builder;
		if (args.some((argument) => argument.type === "SpreadElement")) {
			const thisValue = receiver ?? builder.emit(Op.Undefined, position);
			const last = this.#lastSpread(args, position);
			if (last !== undefined)
				return this.#runtime("callIterable", position, [
					callee,
					thisValue,
					this.#sourceName(source),
					...last,
				]);
			const list = this.#array(args, position, true);
			return builder.emit(
				Op.Runtime,
				position,
				runtime("callSpread"),
				builder.operandList([callee, thisValue, list, this.#sourceName(source)]),
				4,
			);
		}
		return this.#invokeValues(callee, receiver, this.#values(args), position, source);
	}

	#invokeValues(
		callee: number,
		receiver: number | undefined,
		values: ReadonlyArray<number>,
		position: number,
		source?: ESTree.Expression,
	): number {
		const builder = this.builder;
		if (source !== undefined) this.#nameValue("called", position, printedValue(source));
		return receiver === undefined
			? builder.emit(
					Op.CallValue,
					position,
					callee,
					builder.operandList(values),
					values.length,
				)
			: builder.emit(
					Op.CallMethod,
					position,
					callee,
					builder.operandList([receiver, ...values]),
					values.length + 1,
				);
	}

	/**
	 * The iterable and then the values before it, for arguments of which only the last is a
	 * spread. V8 has the position of the call for what goes wrong as it is iterated.
	 */
	#lastSpread(
		args: ReadonlyArray<ESTree.Expression | ESTree.SpreadElement>,
		position: number,
	): Array<number> | undefined {
		const at = args.findIndex((argument) => argument.type === "SpreadElement");
		const last = args[at];
		if (last?.type !== "SpreadElement" || at !== args.length - 1) return undefined;
		const leading = this.#values(args.slice(0, at));
		const iterable = this.#expression(last.argument);
		this.#nameValue("iterated", position, printedValue(last.argument));
		return [iterable, ...leading];
	}

	/** Arguments without spread elements, evaluated in order. */
	#values(args: ReadonlyArray<ESTree.Expression | ESTree.SpreadElement>): Array<number> {
		return args.map((argument) => this.#expression(argument));
	}

	/**
	 * A new array of `elements`, spreads iterated in place. Values evaluated before
	 * a spread are appended just before it runs: nothing else can reach the array
	 * while it is built, so when they are stored is unobservable.
	 */
	#array(
		elements: ReadonlyArray<ESTree.Expression | ESTree.SpreadElement | null>,
		position: number,
		argumentsArray = false,
	): number {
		const builder = this.builder;
		let at = 0;
		const leading: Array<number> = [];
		for (
			;
			at < elements.length && elements[at] && elements[at]!.type !== "SpreadElement";
			at++
		)
			leading.push(this.#expression(elements[at]!));
		const opening = elements[at];
		let array: number;
		if (!argumentsArray && opening?.type === "SpreadElement") {
			at++;
			const { argument } = opening;
			const iterable = this.#expression(argument);
			const follow = elements
				.slice(at)
				.filter((element) => element !== null && element.type !== "SpreadElement");
			array = this.#runtime("arrayFrom", argument.start ?? position, [
				iterable,
				this.#sourceName(argument),
				builder.number(follow.length, position),
				...leading,
			]);
		} else
			array = builder.emit(
				Op.Array,
				position,
				0,
				builder.operandList(leading),
				leading.length,
			);
		let pending: Array<number> = [];
		const flush = () => {
			if (pending.length === 0) return;
			builder.emit(
				Op.Runtime,
				position,
				runtime("arrayAppend"),
				builder.operandList([array, ...pending]),
				pending.length + 1,
			);
			pending = [];
		};
		for (; at < elements.length; at++) {
			const element = elements[at]!;
			if (element === null) {
				flush();
				const start = at;
				while (elements[at + 1] === null) at++;
				this.#runtime("arrayAppendHoles", position, [
					array,
					builder.number(at - start + 1, position),
				]);
				continue;
			}
			if (element.type !== "SpreadElement") {
				pending.push(this.#expression(element));
				continue;
			}
			const iterable = this.#expression(element.argument);
			flush();
			const spread = element.argument.start ?? position;
			if (argumentsArray)
				this.#nameValue("iterated", spread, printedValue(element.argument));
			builder.emit(
				Op.Runtime,
				spread,
				runtime("arraySpread"),
				builder.operandList([
					array,
					iterable,
					argumentsArray
						? builder.emit(Op.Undefined, position)
						: this.#sourceName(element.argument),
				]),
				3,
			);
		}
		flush();
		return array;
	}

	/**
	 * `new callee(...args)`. The runtime's [[Construct]] takes the receiver's
	 * prototype from `newTarget.prototype`, which is the callee, and lets a returned
	 * object replace the receiver.
	 */
	#new(node: ESTree.NewExpression): number {
		const builder = this.builder;
		const position = node.start ?? 0;
		const callee = this.#expression(node.callee);
		if (node.arguments.some((argument) => argument.type === "SpreadElement")) {
			const name = this.#sourceName(node.callee);
			const last = this.#lastSpread(node.arguments, position);
			return last === undefined
				? this.#runtime("constructSpread", position, [
						callee,
						name,
						this.#array(node.arguments, position, true),
					])
				: this.#runtime("constructIterable", position, [callee, name, ...last]);
		}
		const values = this.#values(node.arguments);
		return builder.emit(
			Op.Runtime,
			position,
			runtime("construct"),
			builder.operandList([callee, this.#sourceName(node.callee), ...values]),
			values.length + 2,
		);
	}

	/**
	 * An optional chain: every optional link whose base is null or undefined skips
	 * the rest of the chain, which then evaluates to undefined.
	 */
	#chain(
		node: ESTree.ChainExpression,
		evaluate = () => this.#expression(node.expression),
		skip?: () => number,
	): number {
		const builder = this.builder;
		const position = node.start ?? 0;
		const enclosing = this.#chainExit;
		const skipped = builder.newBlock();
		this.#chainExit = skipped;
		const value = evaluate();
		this.#chainExit = enclosing;
		const result = builder.newVariable();
		const join = builder.newBlock();
		builder.write(result, value);
		builder.jump(join, position);
		builder.seal(skipped);
		builder.switchTo(skipped);
		builder.write(result, skip ? skip() : builder.emit(Op.Undefined, position));
		builder.jump(join, position);
		builder.seal(join);
		builder.switchTo(join);
		return builder.read(result, position);
	}

	#skipNullish(value: number, position: number): void {
		const builder = this.builder;
		const exit = this.#chainExit;
		if (exit === undefined)
			throw new Error(`${this.name}: an optional link outside a chain`);
		const next = builder.newBlock();
		builder.branch(builder.emit(Op.IsNullish, position, value), exit, next, position);
		builder.seal(next);
		builder.switchTo(next);
	}

	/** Evaluates a member expression's object, then its computed key. */
	#member(node: ESTree.MemberExpression): Member | undefined {
		const { property } = node;
		if (node.object.type === "Super" && property.type !== "PrivateIdentifier") {
			const position = node.start ?? 0;
			const receiver = this.#this(position);
			const key = node.computed
				? this.#expression(property)
				: this.#string(property, (property as ESTree.Identifier).name);
			const home = this.#superHome(node);
			const object = this.#runtime("getPrototype", position, [home]);
			return { kind: "super", object, key, receiver };
		}
		if (node.object.type === "Super") return undefined;
		const object = this.#expression(node.object);
		if (node.optional) this.#skipNullish(object, node.object.end ?? 0);
		if (property.type === "PrivateIdentifier") {
			const position = property.start ?? 0;
			const method = this.#privateBinding(property)?.privateMethod;
			const inherited = method
				? undefined
				: this.#context.evalLayout?.privateNames?.find(
						({ name }) => name === property.name,
					)?.methods;
			const methods =
				(method &&
					mapFunctions(
						method.functions,
						(binding) => () => this.#readBinding(binding, position),
					)) ??
				(inherited &&
					mapFunctions(
						inherited,
						({ index, slot }) =>
							() =>
								this.#runtime("readContext", position, [
									this.#evalLocation(index, position),
									this.builder.number(slot, position),
									this.#string(property, `#${property.name}`),
								]),
					));
			return {
				kind: "private",
				object,
				key: this.#privateKey(property),
				name: `#${property.name}`,
				...(methods ? { methods } : {}),
				...(method &&
				node.object.type === "ThisExpression" &&
				this.#receiverBrand() === method.brand
					? { branded: true }
					: {}),
			};
		}
		if (node.computed)
			return { kind: "element", object, key: this.#expression(property) };
		const { name } = property as ESTree.Identifier;
		return { kind: "named", object, name: this.builder.propertyName(name) };
	}

	#get(member: Member, position: number): number {
		if (member.kind === "private") {
			const { methods, object } = member;
			if (methods) {
				this.#requirePrivate(member, false, position);
				if (methods.method) return methods.method();
				return methods.get
					? this.#invokeValues(methods.get(), object, [], position)
					: this.#refusePrivate(member, PrivateRefusal.get, position);
			}
			this.#nameValue("private", position, member.name);
			return this.#runtime("loadPrivate", position, [object, member.key]);
		}
		if (member.kind === "super")
			return this.#runtime("superGet", position, [
				member.object,
				member.key,
				member.receiver,
			]);
		return member.kind === "named"
			? this.builder.emit(Op.GetNamed, position, member.object, member.name)
			: this.builder.emit(Op.GetElement, position, member.object, member.key);
	}

	/** Throws unless the object has the methods of the class, before anything of them is used. */
	#requirePrivate(
		{ object, key, name, branded }: Member & { kind: "private" },
		writes: boolean,
		position: number,
	): void {
		if (branded) return;
		this.#nameValue("private", position, name);
		this.#runtime("requirePrivate", position, [
			object,
			key,
			this.builder.emit(Op.Boolean, position, Number(writes)),
		]);
	}

	/** Throws for a use that a private method or accessor has no function for. */
	#refusePrivate(
		{ name }: Member & { kind: "private" },
		refusal: number,
		position: number,
	): number {
		return this.#runtime("refusePrivate", position, [
			this.builder.emit(Op.String, position, this.builder.propertyName(name)),
			this.builder.number(refusal, position),
		]);
	}

	#set(member: Member, value: number, position: number): void {
		if (member.kind === "private") {
			const { methods, object } = member;
			if (methods) {
				this.#requirePrivate(member, true, position);
				if (methods.set) this.#invokeValues(methods.set(), object, [value], position);
				else
					this.#refusePrivate(
						member,
						methods.method ? PrivateRefusal.assign : PrivateRefusal.set,
						position,
					);
				return;
			}
			this.#nameValue("private", position, member.name);
			this.#runtime("storePrivate", position, [object, member.key, value]);
		} else if (member.kind === "super")
			this.#runtime("superSet", position, [
				member.object,
				member.key,
				member.receiver,
				value,
				this.builder.emit(Op.Boolean, position, Number(this.#strict)),
			]);
		else if (member.kind === "named")
			this.builder.emit(
				this.#strict ? Op.SetNamed : Op.SetNamedSloppy,
				position,
				member.object,
				member.name,
				value,
			);
		else
			this.builder.emit(
				this.#strict ? Op.SetElement : Op.SetElementSloppy,
				position,
				member.object,
				member.key,
				value,
			);
	}

	/**
	 * A read-modify-write converts a computed key once, after the object passed the
	 * null check, as GetValue does; the read and the write then share the key.
	 */
	#readModifyWrite(member: Member, position: number): Member {
		if (member.kind === "named" || member.kind === "private") return member;
		// Converting a Number runs no code, and the read makes the null check itself.
		if (this.builder.operation(member.key) === Op.Number) return member;
		const key = this.builder.emit(Op.PropertyKey, position, member.object, member.key);
		return { ...member, key };
	}

	#memberAssignment(
		node: ESTree.AssignmentExpression,
		target: ESTree.MemberExpression,
		logical: LogicalOperator | undefined,
	): number {
		const position = node.start ?? 0;
		if (logical) {
			const read = this.#readPosition(target);
			const reference = this.#member(target);
			if (!reference) return this.builder.emit(Op.Undefined, position);
			const member = this.#readModifyWrite(reference, read);
			const current = this.#get(member, read);
			return this.#logical(logical, current, position, () => {
				const value = this.#expression(node.right);
				const write = this.#token(target.end, node.operator);
				this.#set(member, value, write);
				return value;
			});
		}
		let op: OpCode | undefined;
		if (node.operator !== "=") {
			op = COMPOUND[node.operator];
			if (op === undefined)
				return this.#reject(node, `unsupported assignment operator \`${node.operator}\``);
		}
		let member = this.#member(target);
		if (!member) return this.builder.emit(Op.Undefined, position);
		let value: number;
		if (op === undefined) value = this.#expression(node.right);
		else {
			const read = this.#readPosition(target);
			member = this.#readModifyWrite(member, read);
			const current = this.#get(member, read);
			value = this.builder.emit(op, read, current, this.#expression(node.right));
		}
		this.#set(member, value, this.#token(target.end, node.operator));
		return value;
	}

	#memberUpdate(node: ESTree.UpdateExpression, target: ESTree.MemberExpression): number {
		const position = node.start ?? 0;
		const read = this.#member(target);
		if (!read) return this.builder.emit(Op.Undefined, position);
		// V8 reads a prefix update of a named property at the operator, every other
		// update where it reads a compound assignment's target.
		const at = node.prefix && !target.computed ? position : this.#readPosition(target);
		const member = this.#readModifyWrite(read, at);
		const { old, value } = this.#numericUpdate(node.operator, at, this.#get(member, at));
		const write = !node.prefix
			? this.#token(target.end, node.operator)
			: target.computed
				? this.#token(target.property.end, "]")
				: (target.property.start ?? 0);
		this.#set(member, value, write);
		return node.prefix ? value : old;
	}

	/**
	 * Where V8 places an expression's evaluation in a stack trace: a property access
	 * at its name or its `[`, a call at its callee's name or its `(`, anything else
	 * at its start.
	 */
	#positionOf(node: ESTree.Expression | ESTree.Super): number {
		switch (node.type) {
			case "MemberExpression":
				return node.computed
					? this.#bracket(node.object.end, node.optional, "[")
					: (node.property.start ?? 0);
			case "CallExpression": {
				const { callee } = node;
				if (callee.type === "Identifier") return callee.start ?? 0;
				if (callee.type === "MemberExpression" && !callee.computed)
					return callee.property.start ?? 0;
				return this.#bracket(callee.end, node.optional, "(");
			}
			default:
				return node.start ?? 0;
		}
	}

	/** Where V8 reads the target of a compound assignment or update: its key or object. */
	#readPosition(target: ESTree.MemberExpression): number {
		return target.computed
			? this.#positionOf(target.property as ESTree.Expression)
			: this.#positionOf(target.object);
	}

	/** The offset of `token`, the next token at or after `from` past closing parentheses. */
	#token(from: number | undefined, token: string): number {
		return tokenAt(this.#context.text, from ?? 0, token, true);
	}

	/** The `[` or `(` that follows `from`, past the `?.` of an optional link. */
	#bracket(from: number | undefined, optional: boolean, token: string): number {
		return this.#token(optional ? this.#token(from, "?.") + 2 : from, token);
	}

	/**
	 * An object literal. Its values are evaluated first and the object is built in
	 * one step afterwards, which nothing can observe: no value expression can reach
	 * the object before the literal completes.
	 */
	#object(node: ESTree.ObjectExpression): number {
		const needsHome = node.properties.some((property) => {
			if (
				property.type !== "Property" ||
				(!property.method && property.kind !== "get" && property.kind !== "set")
			)
				return false;
			if (this.#context.containsEval?.has(property.value)) return true;
			let found = false;
			walkSyntax(property.value, (expression) => {
				if (expression.type === "Super") found = true;
			});
			return found;
		});
		if (needsHome) return this.#dynamicObject(node, `<object home ${node.start ?? 0}>`);
		if (
			node.properties.some(
				(property) =>
					property.type === "SpreadElement" ||
					(property.type === "Property" &&
						(property.computed ||
							(property.key.type === "Literal" &&
								typeof property.key.value === "string" &&
								!property.key.value.isWellFormed()))),
			)
		)
			return this.#dynamicObject(node);
		const builder = this.builder;
		const position = node.start ?? 0;
		const properties: Array<LiteralProperty> = [];
		const values: Array<number> = [];
		for (const property of node.properties) {
			if (property.type !== "Property")
				return this.#reject(
					property,
					`unsupported ${property.type} in an object literal`,
				);
			const name = this.#propertyName(property.key);
			if (name === undefined) return builder.emit(Op.Undefined, position);
			const { value } = property;
			if (property.kind === "get" || property.kind === "set" || property.method) {
				const kind =
					property.kind === "get"
						? "getter"
						: property.kind === "set"
							? "setter"
							: "data";
				values.push(
					this.#method(
						value as ESTree.FunctionExpression,
						property.kind === "init" ? name : `${property.kind} ${name}`,
					),
				);
				properties.push({ kind, name });
				continue;
			}
			if (
				value.type === "AssignmentPattern" ||
				value.type === "ArrayPattern" ||
				value.type === "ObjectPattern" ||
				value.type === "RestElement"
			)
				return this.#reject(value, `unsupported ${value.type} in an object literal`);
			if (name === "__proto__" && !property.shorthand) {
				values.push(this.#expression(value));
				properties.push({ kind: "prototype", name: "" });
				continue;
			}
			values.push(this.#expression(value, name));
			properties.push({ kind: "data", name });
		}
		return this.#emitLiteral(properties, values, position);
	}

	/**
	 * An object lists its array indices before its names, whatever came first. With the names
	 * ahead of them, the runtime can make the object from the shape of those.
	 */
	#emitLiteral(
		properties: ReadonlyArray<LiteralProperty>,
		values: ReadonlyArray<number>,
		position: number,
	): number {
		const isIndex = ({ kind, name }: LiteralProperty) =>
			kind === "data" && isArrayIndex(name);
		const order = [...properties.keys()];
		if (properties.some(isIndex) && properties.every(({ kind }) => kind === "data"))
			order.sort(
				(a, b) => Number(isIndex(properties[a]!)) - Number(isIndex(properties[b]!)),
			);
		return this.builder.emit(
			Op.Object,
			position,
			this.builder.literal(order.map((entry) => properties[entry]!)),
			this.builder.operandList(order.map((entry) => values[entry]!)),
			values.length,
		);
	}

	#dynamicObject(node: ESTree.ObjectExpression, home?: string): number {
		const builder = this.builder;
		const position = node.start ?? 0;
		const [first] = node.properties;
		let started: number;
		let object: number;
		if (first?.type === "SpreadElement") {
			started = 1;
			const more = node.properties.filter(({ type }) => type === "Property").length;
			object = this.#runtime("cloneObject", first.start ?? position, [
				this.#expression(first.argument),
				builder.number(Math.min(more, MAX_RESERVED_FIELDS), position),
			]);
		} else {
			const properties: Array<LiteralProperty> = [];
			const values: Array<number> = [];
			for (const property of node.properties) {
				if (property.type !== "Property" || !isPlainProperty(property)) break;
				const name = this.#propertyName(property.key)!;
				values.push(this.#expression(property.value, name));
				properties.push({ kind: "data", name });
			}
			started = values.length;
			object = this.#emitLiteral(properties, values, position);
		}
		if (home !== undefined) {
			this.#enterScope();
			this.#declare(home, "const");
			this.#initialize(home, object);
		}
		for (const property of node.properties.slice(started)) {
			const at = property.start ?? position;
			if (property.type === "SpreadElement") {
				this.#runtime("objectSpread", at, [object, this.#expression(property.argument)]);
				continue;
			}
			if (property.type !== "Property") {
				this.#reject(property, `unsupported ${property.type} in an object literal`);
				continue;
			}
			const name = property.computed ? undefined : this.#propertyName(property.key);
			const key = property.computed
				? this.#runtime("key", at, [this.#expression(property.key)])
				: this.#string(property.key, name ?? "");
			const { value } = property;
			if (
				value.type === "AssignmentPattern" ||
				value.type === "ArrayPattern" ||
				value.type === "ObjectPattern" ||
				value.type === "RestElement"
			) {
				this.#reject(value, `unsupported ${value.type} in an object literal`);
				continue;
			}
			if (property.kind === "get" || property.kind === "set" || property.method) {
				const kind = property.kind === "get" ? 1 : property.kind === "set" ? 2 : 3;
				const prefix = property.kind === "init" ? "" : `${property.kind} `;
				const method = this.#method(
					value as ESTree.FunctionExpression,
					name === undefined ? "" : prefix + name,
					home,
				);
				this.#runtime("literalDefine", at, [
					object,
					key,
					method,
					builder.number(kind, at),
				]);
			} else if (name === "__proto__" && !property.shorthand) {
				this.#runtime("literalProto", at, [object, this.#expression(value)]);
			} else if (property.computed && isAnonymousFunction(value))
				this.#defineNamed(object, key, value, at);
			else
				this.#runtime("literalDefine", at, [
					object,
					key,
					this.#expression(value, name),
					builder.number(0, at),
				]);
		}
		if (home !== undefined) this.#scopes.pop();
		return object;
	}

	/**
	 * The source name shared by the fixed-row and dynamic object literal paths.
	 * The immutable name table uses UTF-8, which cannot carry a lone surrogate.
	 */
	#propertyName(key: ESTree.Expression | ESTree.PrivateIdentifier): string | undefined {
		let name: string;
		if (key.type === "Identifier") name = key.name;
		else if (key.type === "Literal" && typeof key.value === "string") name = key.value;
		else if (
			key.type === "Literal" &&
			(typeof key.value === "number" || typeof key.value === "bigint")
		)
			name = String(key.value);
		else {
			this.#reject(key, `unsupported property key ${key.type}`);
			return undefined;
		}
		return name;
	}
}

/** Whether `node`, not an arrow, reads its own `this`, `arguments`, `new.target` or `super`. */
function readsInvocation(node: ESTree.Node): boolean {
	let reads = false;
	traverseEstree(node, (inner) => {
		if (reads) return false;
		if (inner.type === "FunctionDeclaration" || inner.type === "FunctionExpression")
			return inner === node;
		reads =
			inner.type === "ThisExpression" ||
			inner.type === "Super" ||
			(inner.type === "MetaProperty" && inner.meta.name === "new") ||
			(inner.type === "Identifier" && inner.name === "arguments");
		return undefined;
	});
	return reads;
}

/** The fields that `cloneObject` can leave room for, which it takes as a byte. */
const MAX_RESERVED_FIELDS = 255;

/** Whether an object literal defines a data property under a name that is known here. */
function isPlainProperty(
	property: ESTree.Property,
): property is ESTree.Property & { value: ESTree.Expression } {
	const { key, value } = property;
	if (property.computed || property.method || property.kind !== "init") return false;
	if (
		value.type === "AssignmentPattern" ||
		value.type === "ArrayPattern" ||
		value.type === "ObjectPattern" ||
		value.type === "RestElement"
	)
		return false;
	if (key.type === "Identifier") return property.shorthand || key.name !== "__proto__";
	if (key.type !== "Literal") return false;
	return (
		typeof key.value !== "string" ||
		(key.value !== "__proto__" && key.value.isWellFormed())
	);
}

/** Whether evaluating `node` makes a function or class that takes its name from where it goes. */
function isAnonymousFunction(node: ESTree.Expression): boolean {
	return (
		node.type === "ArrowFunctionExpression" ||
		((node.type === "ClassExpression" || node.type === "FunctionExpression") && !node.id)
	);
}

/** Whether `node` always gives a primitive value, whose conversions run no code. */
function isPrimitive(node: ESTree.Expression): boolean {
	return (
		(node.type === "Literal" && !("regex" in node)) ||
		node.type === "TemplateLiteral" ||
		node.type === "UnaryExpression" ||
		node.type === "BinaryExpression" ||
		node.type === "UpdateExpression"
	);
}

/** Whether a property's key is an array index as it is written. */
function isIndexed(property: ESTree.ObjectExpression["properties"][number]): boolean {
	return (
		property.type === "Property" &&
		!property.computed &&
		property.key.type === "Literal" &&
		isArrayIndex(String(property.key.value))
	);
}

function isArrayIndex(name: string): boolean {
	const index = Number(name);
	return (
		Number.isInteger(index) && index >= 0 && index < 2 ** 32 - 1 && String(index) === name
	);
}

/**
 * How V8 names a value in a destructuring TypeError, for the forms it prints from
 * source: names, `this`, property chains and calls of those. Anything else gets the
 * value's kind, which is what V8 prints for the literals `null` and `undefined`.
 */
function renderedValue(node: ESTree.Expression): string | undefined {
	switch (node.type) {
		case "Identifier":
			return node.name;
		case "ThisExpression":
			return "this";
		case "MemberExpression": {
			if (node.computed || node.optional || node.property.type !== "Identifier")
				return undefined;
			const object =
				node.object.type === "Super" ? undefined : renderedValue(node.object);
			return object === undefined ? undefined : `${object}.${node.property.name}`;
		}
		case "CallExpression": {
			if (node.optional || node.callee.type === "Super") return undefined;
			const callee = renderedValue(node.callee);
			return callee === undefined ? undefined : `${callee}(...)`;
		}
		default:
			return undefined;
	}
}

/** A literal, or an operator on one operand, as V8 prints it. */
function printedLiteral(node: ESTree.Expression): string | undefined {
	return node.type === "Literal" ||
		node.type === "ObjectExpression" ||
		node.type === "UnaryExpression"
		? printedValue(node)
		: undefined;
}

const INTERMEDIATE = "(intermediate value)";
/** Enough to recognize an expression by, and what keeps the texts of a long chain short. */
const PRINTED_LENGTH = 240;

/** How V8's TypeErrors name the value of an expression, such as `a.b(...).c`. */
function printedValue(node: ESTree.Expression | ESTree.Super): string {
	return printed(node).slice(0, PRINTED_LENGTH);
}

function printed(node: ESTree.Expression | ESTree.Super): string {
	const links: Array<string> = [];
	let base = node;
	for (;;) {
		if (base.type === "MemberExpression") {
			links.push(printedKey(base));
			base = base.object;
		} else if (base.type === "CallExpression") {
			links.push("(...)");
			base = base.callee;
		} else if (base.type === "TaggedTemplateExpression") {
			links.push("(...)");
			base = base.tag;
		} else break;
	}
	let text = printedOperand(base);
	while (links.length > 0 && text.length < PRINTED_LENGTH) text += links.pop()!;
	return text;
}

function printedKey({ computed, optional, property }: ESTree.MemberExpression): string {
	if (property.type === "PrivateIdentifier")
		return `${optional ? "?." : ""}[#${property.name}]`;
	const name = computed ? stringValue(property) : (property as ESTree.Identifier).name;
	if (name !== undefined) return `${optional ? "?" : ""}.${name}`;
	return `${optional ? "?." : ""}[${printedValue(property)}]`;
}

/** The value of a string literal, or of a template without expressions. */
function stringValue(node: ESTree.Expression): string | undefined {
	if (node.type === "Literal" && typeof node.value === "string") return node.value;
	if (node.type === "TemplateLiteral" && node.expressions.length === 0)
		return node.quasis[0]?.value.cooked ?? undefined;
	return undefined;
}

function printedOperand(node: ESTree.Expression | ESTree.Super): string {
	const text = stringValue(node as ESTree.Expression);
	if (text !== undefined) return `"${text}"`;
	switch (node.type) {
		case "Identifier":
			return node.name;
		case "ThisExpression":
			return "this";
		case "Literal":
			if ("regex" in node && node.regex)
				return `/${node.regex.pattern}/${node.regex.flags}`;
			return "bigint" in node && node.bigint ? INTERMEDIATE : String(node.value);
		case "TemplateLiteral":
			return node.expressions.map(printedValue).join("");
		case "ArrayExpression": {
			const elements = node.elements.map((element) =>
				element === null
					? ""
					: element.type === "SpreadElement"
						? `(...${printedValue(element.argument)})`
						: printedValue(element),
			);
			return `[${elements.join(",")}]`;
		}
		case "ObjectExpression":
			return `{${INTERMEDIATE.repeat(node.properties.length)}}`;
		case "UnaryExpression": {
			const { operator, argument } = node;
			if (operator === "-" && argument.type === "Literal")
				return `-${printedValue(argument)}`;
			const space = /[a-z]/.test(operator) ? " " : "";
			return `(${operator}${space}${printedValue(argument)})`;
		}
		case "UpdateExpression": {
			const target = printedValue(node.argument);
			return node.prefix ? `(${node.operator}${target})` : `(${target}${node.operator})`;
		}
		case "BinaryExpression":
		case "LogicalExpression": {
			const left: ESTree.Expression | ESTree.PrivateIdentifier = node.left;
			const text =
				left.type === "PrivateIdentifier" ? `#${left.name}` : printedValue(left);
			// V8 merges a chain of one operator into one operation.
			const chained =
				left.type === node.type &&
				(left as ESTree.BinaryExpression).operator === node.operator;
			return `(${chained ? text.slice(1, -1) : text} ${node.operator} ${printedValue(node.right)})`;
		}
		case "SequenceExpression":
			return `(${node.expressions.map(printedValue).join(" , ")})`;
		case "AssignmentExpression":
			return node.left.type === "Identifier" || node.left.type === "MemberExpression"
				? printedValue(node.left)
				: INTERMEDIATE;
		case "ConditionalExpression":
			return INTERMEDIATE.repeat(3);
		case "ImportExpression":
			return `import(${printedValue(node.source)})`;
		case "MetaProperty":
			return node.meta.name === "new" ? ".new.target" : INTERMEDIATE;
		default:
			return INTERMEDIATE;
	}
}

/**
 * Where V8 reports a stack overflow at a function's entry check: at its first
 * statement, a first declaration's initializer or name, or an arrow's expression
 * body. Initializing a parameter with a default or pattern comes first, and an
 * empty body has nothing, so those report the parameter list.
 */
function entryPosition(
	text: string,
	node:
		| ESTree.FunctionDeclaration
		| ESTree.FunctionExpression
		| ESTree.ArrowFunctionExpression,
): number {
	const start = node.start ?? 0;
	let parameters = start;
	if (node.type !== "ArrowFunctionExpression") {
		const keyword =
			node.async && text.startsWith("async", start)
				? tokenAt(text, start + 5, "", false)
				: start;
		const from =
			node.id && node.id.name !== DEFAULT_LOCAL
				? (node.id.end ?? start)
				: text.startsWith("function", keyword)
					? keyword + 8
					: keyword;
		let open = from;
		if (node.generator) {
			const token = tokenAt(text, from, "", false);
			open = text[token] === "*" ? token + 1 : token;
		}
		parameters = tokenAt(text, open, "(", false);
	}
	const { body } = node;
	if (!body || node.params.some((param) => param.type !== "Identifier"))
		return parameters;
	if (body.type !== "BlockStatement") return expressionPosition(text, body);
	const [first] = body.body;
	if (first === undefined) return parameters;
	if (first.type === "VariableDeclaration") {
		const [declarator] = first.declarations;
		return (declarator?.init ?? declarator?.id ?? first).start ?? parameters;
	}
	return first.start ?? parameters;
}

/**
 * Where V8 positions an arrow's expression body: an operation at its operator, except
 * a chain of one operator, which it merges into one operation at the chain's start.
 */
function expressionPosition(text: string, node: ESTree.Expression): number {
	const start = node.start ?? 0;
	switch (node.type) {
		case "BinaryExpression":
		case "LogicalExpression":
			if (node.left.type === node.type && node.left.operator === node.operator)
				return start;
			return tokenAt(text, node.left.end ?? start, node.operator, true);
		case "AssignmentExpression":
			return tokenAt(text, node.left.end ?? start, node.operator, true);
		case "MemberExpression": {
			const after = node.object.end ?? start;
			if (!node.computed) return tokenAt(text, after, node.optional ? "?." : ".", true);
			return tokenAt(
				text,
				node.optional ? tokenAt(text, after, "?.", true) + 2 : after,
				"[",
				true,
			);
		}
		default:
			return start;
	}
}

/** ExpectedArgumentCount: a function's `length`, the parameters before the first default. */
function expectedArgumentCount(params: ReadonlyArray<ESTree.Parameter>): number {
	const first = params.findIndex(
		(param) => param.type === "AssignmentPattern" || param.type === "RestElement",
	);
	return first === -1 ? params.length : first;
}

/** The methods of a string that hand a RegExp to code of the runtime alone. */
const STRING_REGEXP_METHODS: ReadonlySet<string> = new Set([
	"match",
	"replace",
	"replaceAll",
	"search",
	"split",
]);

/**
 * The RegExp literal in a call that only the built-in methods of locked primordials see:
 * as the receiver of `test` or `exec`, or as the first argument of a method that is
 * another one unless the receiver is a string. Those methods leave no trace in the object
 * for a later call, which rules out the flags that make them start at its `lastIndex`.
 */
function hiddenRegExp({ callee, arguments: args }: ESTree.CallExpression) {
	if (
		callee.type !== "MemberExpression" ||
		callee.computed ||
		callee.property.type !== "Identifier"
	)
		return undefined;
	const { name } = callee.property;
	const { object } = callee;
	if (object.type === "Literal" && "regex" in object)
		return (name === "test" || name === "exec") && !/[gy]/.test(object.regex.flags)
			? object
			: undefined;
	const [first] = args;
	return first?.type === "Literal" &&
		"regex" in first &&
		STRING_REGEXP_METHODS.has(name) &&
		!first.regex.flags.includes("y")
		? first
		: undefined;
}

/** `null`: a regular expression the host cannot construct also has a null value. */
function isNullLiteral(node: ESTree.Literal): boolean {
	return node.value === null && !("regex" in node) && !("bigint" in node);
}

function literalKind(node: ESTree.Literal): string {
	if (node.value === null) return "null";
	if (node.value instanceof RegExp) return "regular expression";
	return typeof node.value;
}

/**
 * A module id as the path of a file URL relative to the source root, the way Node
 * spells the module's URL in a stack trace. The leading `..` segments of a module
 * outside the package root stay, for the pack to resolve against the root: a URL
 * path would drop them. A Script and a data module keep their prefix, so they never
 * share a name with another module record of their file.
 */
export function moduleFile(id: string): string {
	if (id !== lastModule.id) lastModule = { id, file: urlPath(id) };
	return lastModule.file;
}

/** The last answer of `moduleFile`, which every family of a module asks for. */
let lastModule = { id: "", file: "" };

function urlPath(id: string): string {
	const file = loadedFile(id);
	if (file !== id) return id.slice(0, id.length - file.length) + moduleFile(file);
	const climb = /^(?:\.\.\/)*/.exec(id)![0];
	const url = new URL("file:///");
	// The pathname setter leaves these alone, though a file name may hold them.
	url.pathname = `/${id.slice(climb.length).replace(/[%\\\n\r\t]/g, (character) => encodeURIComponent(character))}`;
	return climb + url.pathname.slice(1);
}

/** Why a program cannot import the native addon `name`. */
export function addonImport(name: string): string {
	return `cannot import the native addon ${JSON.stringify(name)}: a compiled program has no Node-API. Call native code through maligator:ffi instead.`;
}

/**
 * The file a module's code comes from, spelled as `moduleFile` spells it: what its
 * frames name and what its dynamic imports resolve against. A Script names its file.
 */
export function sourceFile(id: string): string {
	return moduleFile(scriptFile(id) ?? id);
}
