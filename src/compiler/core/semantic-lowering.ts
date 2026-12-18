import type { ESTree } from "meriyah";
import type { FfiDirectEntry } from "../../build-config-values.ts";
import type { PlatformData } from "../../platform/catalog.ts";
import { debugEnabled, log } from "../../utils.ts";
import { NODE_EXPORT_GROUPS } from "../frontend/builtin-member-data.ts";
import {
	GET_BUILTIN_MODULE,
	literalBuiltinModuleSpecifier,
	staticMemberKey,
} from "../frontend/builtin-module-loads.ts";
import { isPureDataCjsModule } from "../frontend/cjs-exports.ts";
import { commonJsRequireCalls } from "../frontend/commonjs-require.ts";
import { moduleCreateRequireDeclarators } from "../frontend/create-require.ts";
import {
	DIRECT_EVAL_PRIVATE_FIELD,
	DIRECT_EVAL_PRIVATE_GETTER,
	DIRECT_EVAL_PRIVATE_METHOD,
	DIRECT_EVAL_PRIVATE_SETTER,
	DIRECT_EVAL_PRIVATE_STATIC,
	directEvalHomeScopeKey,
	directEvalInstanceInitializerScopeKey,
	directEvalPrivateScopeKey,
	directEvalPersistentScopeKey,
	directEvalRecordsKey,
	directEvalVariableScopeKey,
	directEvalScopeObjectKey,
	directEvalSuperConstructorScopeKey,
	directEvalSuperNewTargetScopeKey,
	directEvalSuperThisStateScopeKey,
	encodeDirectEvalContext,
} from "../frontend/direct-eval-context.ts";
import type {
	DirectEvalContext,
	DirectEvalPrivateNameContext,
	DirectEvalPrivateSlot,
} from "../frontend/direct-eval-context.ts";
import {
	BIGINT_INSTALLER,
	builtinMemberNames,
	engineComponentInstallers,
} from "../frontend/engine-components.ts";
import {
	ESTREE_SKIP,
	ESTREE_STOP,
	traverseEstree,
} from "../frontend/estree-traversal.ts";
import { importsForeignCallbacks } from "../frontend/foreign-callbacks.ts";
import { cryptoGlobalUses, hostExportUses } from "../frontend/host-export-uses.ts";
import type {
	HostExportReads,
	HostExportSelection,
} from "../frontend/host-export-uses.ts";
import {
	BUFFER_INSTALLER_SYMBOL,
	canonicalNodeHostModuleId,
	CRYPTO_COMMON_DIGESTS_INSTALLER,
	CRYPTO_COMMON_DIGESTS_RANDOM_INSTALLER,
	CRYPTO_DIGESTS_INSTALLER,
	CRYPTO_DIGESTS_RANDOM_INSTALLER,
	CRYPTO_INSTALLER_SYMBOL,
	CRYPTO_RANDOM_EXPORTS,
	CRYPTO_RANDOM_INSTALLER,
	HOST_GLOBAL_INSTALLERS,
	HOST_MODULES,
	HTTP_SERVER_INSTALLER,
	HTTP_WITHOUT_WEBSOCKET_INSTALLER,
	hostInstallerSymbol,
	NODE_BUILTIN_LOADER_INSTALLER,
	NODE_CONSOLE_HOOKS_INSTALLER,
	NODE_ERROR_HOOKS_INSTALLER,
	NODE_FS_INSTALLER,
	NODE_FS_READ_FILE_INSTALLER,
	NODE_FS_READ_STREAM_INSTALLER,
	PROCESS_INSTALLER_SYMBOL,
	REGEXP_INSTALLER,
	UNICODE_NORMALIZATION_INSTALLER,
	unsupportedHostApi,
	ZLIB_DECODERS_INSTALLER,
	ZLIB_WITHOUT_ZSTD_INSTALLER,
	ZLIB_ZSTD_DECODERS_INSTALLER,
} from "../frontend/host-modules.ts";
import { isImportMeta, isImportMetaResolveCall } from "../frontend/import-meta.ts";
import { linkModules } from "../frontend/linker.ts";
import { planModuleEvaluation } from "../frontend/module-evaluation-plan.ts";
import type { ModuleEvaluationPlan } from "../frontend/module-evaluation-plan.ts";
import type { ImportMetaResolution, ModuleGraph } from "../frontend/module-graph.ts";
import { dynamicImportType } from "../frontend/module-import-type.ts";
import { COMMONJS_BINDINGS } from "../frontend/semantic-analysis.ts";
import {
	directEvalVariableScope,
	FUNCTION_UNIT_NODE_TYPES,
	hasParameterExpressions,
} from "../frontend/semantic-analysis.ts";
import type {
	Binding,
	Scope,
	SemanticFile,
	SemanticProgram,
	StaticArgumentsAccess,
} from "../frontend/semantic-analysis.ts";
import { collectSourceFunctionOrigins } from "../frontend/source-function-origins.ts";
import type {
	SourceFunctionOrigin,
	SourceFunctionOriginOptions,
	SourceFunctionOrigins,
	SourceRecordOrigin,
	SourceRecordReferences,
} from "../frontend/source-function-origins.ts";
import { SyntaxDiagnostic } from "../frontend/syntax-diagnostic.ts";
import {
	compilerFactIsWorldInvariant,
	conservativeCompilerProgramFacts,
	unconfinedDynamicCode,
} from "../shared/compiler-facts.ts";
import type { CompilerProgramFacts } from "../shared/compiler-facts.ts";
import {
	MAX_STRING_CONCAT_INPUTS,
	NUMERIC_TYPED_ARRAY_KINDS,
} from "../shared/compiler-instruction.ts";
import type {
	CompilerBinaryOperator,
	CompilerInstruction,
	CompilerIntrinsic,
} from "../shared/compiler-instruction.ts";
import { EMBED_INSTALLER } from "../shared/embedded-asset.ts";
import {
	isWithinDirectory,
	moduleDirname,
	moduleFileUrl,
	moduleFileUrlSuffix,
} from "../shared/module-path-values.ts";
import type { PackageRootLowering } from "../shared/module-path-values.ts";
import {
	NATIVE_STRING_SWITCH_CASE_LIMIT,
	NATIVE_STRING_SWITCH_CODE_UNIT_LIMIT,
} from "../shared/native-string-switch.ts";
import {
	resolvePrimordialProperty,
	wellKnownSymbolDescription,
} from "../shared/primordial-catalog.ts";
import { compilerPropertyKeyIsArrayIndex } from "../shared/property-key.ts";
import { coreProgramDataFromSemantic } from "./core-compilation.ts";
import type {
	CoreCapturedSlotRef,
	CoreInitializedCapturedRead,
	ConstructedCoreCompilation,
	CoreHostInstallCandidate,
	CoreImportedModuleBindings,
	CoreInitializedModuleBindingReads,
	CoreModuleInterface,
	CoreModuleLink,
	CoreModuleLinks,
	CoreSourceBuiltinCell,
} from "./core-compilation.ts";
import { CORE_MAX_SHAPED_OBJECT_SLOTS } from "./core-constructor-layout.ts";
import { CoreEditor } from "./core-editor.ts";
import { formatCoreProgram } from "./core-format.ts";
import {
	directCoreEnvironmentEdits,
	emitCoreEntryInstructions,
	finishDirectCoreFunction,
	initializeDirectCoreFunction,
} from "./core-frontend-construction.ts";
import type {
	CoreConstructionBlock,
	CoreInstructionEmitter,
} from "./core-frontend-construction.ts";
import { coreOpcodeRegistry } from "./core-ir-opcodes.ts";
import { CORE_SUPER_THIS_STATE_KEY } from "./core-ir.ts";
import { CoreProgram } from "./core-store.ts";
import type { CoreSourcePosition } from "./core-store.ts";

interface CoreRecordLowering {
	functions: Map<number, SourceRecordOrigin>;
	generatedBindings: Map<Binding, string>;
	globals: Map<number, string>;
	captureScopes: Map<number, string>;
}

interface CoreFrontendContext {
	recordLowering?: CoreRecordLowering;
	modulePrivateNames: Array<{ slot: number; evaluator: number }>;
	sourceOrigins?: SourceFunctionOrigins;
	/**
	 * The semantic program that we are compiling.
	 */
	semantic: SemanticProgram;
	core: CoreProgram;
	/** Shared immutable analysis seed and program summaries. */
	facts: CompilerProgramFacts;
	intrinsicGlobalReads: boolean;
	nodeImportMeta: boolean;
	entryResultExport?: string;

	/**
	 * Eval-completion mode: compile the entry (Script) so it returns its
	 * completion value instead of undefined. Set only when compiling source for
	 * runtime `eval`; off for ordinary programs and for nested function bodies
	 * (which keep their own `return` semantics).
	 */
	evalCompletion: boolean;

	/**
	 * The eval'd source runs as a Script ($262.evalScript, vm.runInThisContext):
	 * its global declarations are non-configurable and its lexical declarations
	 * go through GlobalDeclarationInstantiation's checks.
	 */
	evalScript: boolean;

	/**
	 * Direct-eval mode: compiling source for a *direct* eval, where free
	 * (undeclared) identifiers may resolve against the caller's scope. Encoded
	 * caller bindings use the `with`-dynamic path (withGet/withSet) before falling
	 * back to the global. Off for indirect eval and ordinary programs.
	 */
	evalDirect: boolean;
	/** Inherited syntax/private shape for a dynamically compiled direct eval. */
	directEvalContext: DirectEvalContext;
	/** Private context captured by dynamically compiled eval and its closures. */
	directEvalContextObjectBinding?: Binding;
	directEvalPersistentScopeBinding?: Binding;
	directEvalVariableScopeBinding?: Binding;
	withEntries: Map<Scope, { functionIndex: number; scopeIndex: number }>;
	persistentScopeOwners: Map<Scope, { functionIndex: number; scopeIndex: number }>;

	nextFunctionIndex: number;
	stringConstants: Array<ReadonlyArray<number>>;
	stringConstantToIndex: Map<string, number>;

	/** Positions resolve files through their owning function; inlining adds a caller chain. */
	sourcePositions: Array<CoreSourcePosition>;
	sourcePositionToIndex: Map<string, number>;

	/**
	 * Immortal bigint constant pool, deduplicated by value. Each entry is baked
	 * into the program image as a static MalBigInt with its value emitted at
	 * compile time, so CREATE_BIGINT never parses or allocates at runtime.
	 */
	bigintConstants: Array<bigint>;
	bigintConstantToIndex: Map<bigint, number>;

	/**
	 * Prefix-encoded immutable data-literal templates. Instructions reference an
	 * offset in this flat u32 stream; evaluation instantiates a fresh mutable graph.
	 */
	literalTemplateData: Array<number>;

	/**
	 * For a `const f = <function/arrow>` declaration, maps f's binding to the
	 * function node it is initialized with. Used to recognize a self-recursive
	 * tail call reached through that binding — the binding's declarationNode is
	 * the Identifier, not the function, so it carries no such link itself.
	 * Populated before the initializer compiles, so the link is visible while
	 * compiling the function's own body.
	 */
	bindingFunctionNode: Map<Binding, ESTree.Node>;

	//////
	// Various caches to prevent duplicate compilation or to look things up.
	//
	// We do things lazily, so only compile things that we has been deemed reachable by static
	// analysis.
	//
	//////

	/**
	 * Compile each module init file only once.
	 */
	/** Module path to its lazy init function, or null when merged/eagerly initialized. */
	compiledModuleInitForPaths: Map<string, number | null>;
	moduleEvaluationBodies: Map<string, number>;
	/** Module path to the function that instantiates it and its dependencies. */
	moduleInstantiations: Map<string, number>;
	filesByPath: ReadonlyMap<string, SemanticFile>;

	/**
	 * Keep track of where the binding is stored.
	 *
	 * A binding can be:
	 *
	 * - local: non-captured variables. We can optimize this out later to keep them in the
	 *   registers, I think.
	 * - captured: captured variables.
	 * - global: top-level declared variables.
	 */
	bindingToStorage: Map<Binding, BindingLocation>;
	/** The owning activation and its arrows share the cells for these lexical arguments accesses. */
	scalarArgumentSites?: Map<ESTree.Node, ScalarArgument>;

	/** Keep track of which function nodes we compiled already. */
	nodeToFunctionCache: Map<ESTree.Node, { fnIndex: number }>;

	/**
	 * Next available global variable index
	 */
	nextGlobalIndex: number;

	/**
	 * Synthetic capture-scope IDs are negative so they cannot collide with
	 * function-owned environments during closure capture resolution.
	 */
	nextCaptureScopeId: number;

	/**
	 * ES module linkage. Synthetic bindings holding each module's anonymous
	 * `export default` value, keyed by module path (see
	 * src/compiler/frontend/linker.ts).
	 */
	moduleDefaultBinding: Map<string, Binding>;
	importBindingTargets: ReadonlyMap<Binding, Binding>;
	directEvalBindingAccessors: Map<Binding, Partial<Record<"get" | "set", number>>>;

	/**
	 * `import * as ns` namespace objects to build per importing module path (see
	 * src/compiler/frontend/linker.ts): the local binding plus the exported names
	 * and the exporter
	 * binding each property reads live.
	 */
	namespaceImports: Map<
		string,
		Array<{
			binding: Binding;
			module: string;
			deferred: boolean;
			exports: Array<{ name: string; exporter: Binding }>;
		}>
	>;
	/**
	 * Eager namespace import bindings, whose static member reads load the exporter's
	 * binding directly, by export name.
	 */
	namespaceMembers: Map<Binding, ReadonlyMap<string, Binding>>;
	moduleNamespaces: Map<string, Array<{ name: string; exporter: Binding }>>;
	/** Modules whose `import()` rejects because they failed to load or link. */
	failedModules: ReadonlyMap<string, SyntaxDiagnostic>;
	failedModuleInitializers: Map<string, number>;
	dynamicModuleStatusSlot: Map<string, number>;
	moduleEvaluationErrorSlot: Map<string, number>;
	moduleEvaluationRecordSlot: Map<string, number>;
	moduleEvaluationContextSlot?: number;
	moduleEvaluationPlan: ModuleEvaluationPlan;
	deferredModuleNamespaceSlot: Map<string, number>;
	/** Synchronous ESM evaluation functions shared by static require and createRequire. */
	requiredEsmThunk: Map<string, number>;
	moduleNamespaceSlot: Map<string, number>;
	cjsDynamicNamespaces: Map<
		string,
		{ initializer: number; exports: Array<{ nameStringIndex: number; slot: number }> }
	>;

	/**
	 * CommonJS modules, keyed by path to their integer module id. The id indexes
	 * the runtime registry; `require("specifier")` is lowered to `__cjs_require(id)`
	 * of the resolved module. Empty for programs with no CommonJS.
	 */
	cjsModuleId: Map<string, number>;

	/**
	 * id -> wrapper function index, filled as each CommonJS module's wrapper
	 * compiles. Emitted as the definition's CJS module table.
	 */
	cjsWrapperFunctionIndex: Array<number>;

	/**
	 * ESM → CJS interop: per importing module path, the local bindings to
	 * initialize from `require(cjsPath)` (see src/compiler/frontend/linker.ts).
	 */
	cjsImports: Map<
		string,
		Array<{
			binding: Binding;
			cjsPath: string;
			kind: "default" | "named" | "namespace";
			name?: string;
			names?: Array<string>;
		}>
	>;

	/**
	 * Pure-data CommonJS modules (no observable side effects): cjs path -> a
	 * global slot holding their `module.exports`, built once at program start.
	 * `require()` of these resolves to a direct slot read instead of a runtime
	 * call. See isPureDataCjsModule.
	 */
	cjsEagerSlot: Map<string, number>;

	/** Stable namespace-object slots for ES modules reached by CommonJS require. */
	cjsEsmNamespaceSlot: Map<string, number>;

	/** Stable exports-object slots for host built-ins reached by CommonJS require. */
	cjsHostSlot: Map<string, number>;

	/**
	 * Host built-in (`node:*`) modules reachable in the graph, each with the
	 * synthetic global bindings backing its exports (see
	 * src/compiler/frontend/linker.ts). After
	 * compilation program-image resolves the bindings that got a global slot to build the
	 * install manifest; an imported-but-unused export never gets a slot and drops
	 * out (dead-code elimination). Empty unless a `node:*` module is imported.
	 */
	hostModules: Array<{
		specifier: string;
		installer: string;
		exports: Array<{
			name: string;
			binding: Binding;
			constant?: PlatformData;
			data?: PlatformData;
			direct?: FfiDirectEntry;
		}>;
	}>;

	/**
	 * Free Node globals installed with `process` (see
	 * src/compiler/frontend/linker.ts).
	 * `retained` becomes true when reachable compilation encounters it; program-image
	 * then emits its slot-free installer manifest. Null otherwise.
	 */
	hostProcess: { installer: string; retained: boolean } | null;

	/** Free global `Buffer`, installed by the same installer as `node:buffer`. */
	hostBuffer: { installer: string; retained: boolean } | null;

	/** Slot-free installers retained by reachable reads of their globals. */
	hostGlobals: Array<(typeof HOST_GLOBAL_INSTALLERS)[number] & { retained: boolean }>;

	globalObjectReads: ReadonlyMap<ESTree.Identifier, string | null>;
	nonRegExpStringCallees: ReadonlySet<ESTree.Node>;
	languageInstallers: Set<string>;

	/** Retain Node's dynamic resolver when a public loader value escapes static lowering. */
	nodeModuleInstaller: string | null;

	linkedBuiltinIds: Set<string>;
	opaqueBuiltinLookup: boolean;
	getBuiltinModuleBindings: ReadonlySet<Binding>;

	/** Modules whose bindings this image publishes to later images of its program. */
	moduleExports?: "all" | ReadonlySet<string>;
	packageRoot?: {
		readonly lowering: PackageRootLowering;
		/** The imported root bindings this image reads, by form. */
		readonly slots: Map<"path" | "url", number>;
	};
	commonJsExportNames: (modulePath: string) => ReadonlyArray<string>;
}

type BindingLocation =
	| {
			type: "local" | "global";
			index: number;
	  }
	| {
			type: "captured";
			functionIndex: number;
			index: number;
	  }
	| {
			// A script top-level `var`/`function`: a property of the global object
			// (read/written by name), so it is observable as `globalThis.x`.
			// Modules keep the fast flat-slot `global` storage.
			type: "globalProperty";
			nameStringIndex: number;
	  };

/**
 * A single private member's resolution, shared by every function of the class
 * through the class context. Exactly one of field/method/get/set is populated:
 * a field carries its own-property key symbol, a method carries the shared
 * function value, an accessor carries its get/set functions. brandBinding is
 * the brand marker of the *declaring* class, so access from a nested class
 * brand-checks against the right class.
 */
interface SemanticPrivateName {
	static: boolean;
	brandBinding: Binding;
	fieldBinding?: Binding;
	methodBinding?: Binding;
	getBinding?: Binding;
	setBinding?: Binding;
}

/**
 * One entry of a constructor's InitializeInstanceElements sequence, in source
 * order. Private fields install through their hidden symbol; public fields
 * install as ordinary own data properties. Computed public keys are evaluated
 * once at class definition and captured.
 */
type SemanticInstanceFieldKey =
	// Non-computed public key, the own-property name.
	| { kind: "name"; name: string }
	// Computed key, converted once at class definition and captured.
	| { kind: "captured"; binding: Binding };

type SemanticInstanceFieldPlanEntry =
	| {
			private: true;
			fieldBinding: Binding;
			valueNode: ESTree.Expression | null;
			nameHint: string;
			initializerNode: ESTree.PropertyDefinition;
	  }
	| {
			private: false;
			key: SemanticInstanceFieldKey;
			valueNode: ESTree.Expression | null;
			initializerNode: ESTree.PropertyDefinition;
	  };

/**
 * A static class element in source order, run once by the static initializer
 * with this = the constructor: a static field install or a static block body.
 */
type SemanticStaticElement =
	| { kind: "field"; entry: SemanticInstanceFieldPlanEntry }
	| { kind: "block"; node: ESTree.StaticBlock; body: Array<ESTree.Statement> };

/**
 * Class body context carried by constructor and method functions so super
 * references can reach the parent class through its captured binding.
 */
interface SemanticClassContext {
	superBinding?: Binding;

	/**
	 * The class constructor supplies the live parent for super() and owns the
	 * home object for static properties.
	 */
	classBinding?: Binding;

	/**
	 * The [[HomeObject]] captured directly for a super-property access. Its
	 * prototype is read at the access so changes to the chain stay observable.
	 */
	homeObjectBinding?: Binding;

	isStatic: boolean;

	/**
	 * The private environment, shared by the constructor and every method:
	 * the per-class-evaluation symbols and brand markers are captured so any
	 * `#x` reference resolves lexically with no dynamic lookup.
	 */
	privateNames?: Map<string, SemanticPrivateName>;
	instanceBrandBinding?: Binding;
	staticBrandBinding?: Binding;

	/**
	 * Constructor-only: drives where InitializeInstanceElements is woven in.
	 * Base constructors install at the body prologue; derived constructors
	 * install right after super() returns.
	 */
	isConstructor?: boolean;
	isDerivedConstructor?: boolean;
	instanceFieldPlan?: Array<SemanticInstanceFieldPlanEntry>;

	/** Shared derived-constructor environment used by lexical arrows and eval. */
	usesSharedSuperState?: boolean;
	superThisStateBinding?: Binding;
	superNewTargetBinding?: Binding;
	instanceInitializerBinding?: Binding;
}

interface CoreFrontendFunction {
	sourceOrigin?: SourceFunctionOrigin;
	semanticFile: SemanticFile;
	functionIndex: number;
	/** A direct eval's accessor for a caller binding (see directEvalBindingAccessor). */
	directEvalBridge?: true;

	/**
	 * Eval-completion variable (see CoreFrontendContext.evalCompletion). When set,
	 * this is the Script entry function: statement evaluation maintains its
	 * completion value here, the function returns it, and it is initialized to
	 * undefined at entry. Undefined on every other function.
	 */
	completionRegister?: number;
	/** Activation-owned object containing sloppy eval-created var bindings. */
	directEvalPersistentScopes?: Map<Scope, number>;
	bodyPrologueCursor?: CoreFrontendCursor;

	/**
	 * Set while compiling this function's parameter expressions (defaults / rest /
	 * destructuring). A sloppy direct eval encountered here cannot hoist a var over
	 * a parameter-environment binding. Non-arrow functions put their implicit
	 * `arguments` binding there too; arrows only have explicit parameter bindings.
	 */
	inParameterExpression?: boolean;

	/**
	 * Set while compiling a public/private field initializer (woven into the
	 * constructor frame). A field initializer runs via [[Call]], so new.target is
	 * undefined even though the constructor's frame carries the class as
	 * new.target — MetaProperty compiles to undefined in this context.
	 */
	inFieldInitializer?: boolean;

	/**
	 * String constant index of the function name, empty string for anonymous
	 * functions.
	 */
	nameStringIndex: number;

	blocks: Array<CoreFrontendBlock>;
	argumentsObjectRegister?: number;
	ownsScalarArguments?: true;
	/** Prologue snapshots for statically classified direct arguments reads. */
	staticArgumentsRegisters?: Map<ESTree.Node, number>;
	/** Live parameter bindings for statically classified mapped index reads. */
	staticMappedArgumentBindings?: Map<ESTree.Node, Binding>;
	/** Register cache for the lazily created missing-index arguments object. */
	staticArgumentsFallbackRegister?: number;
	/** Incoming arguments as a packed rest view for in-range element reads. */
	argumentsElementRegister?: number;
	directArgumentElements?: true;
	/**
	 * Locked primordials pin the builtin slice, so this function's `arguments` copies
	 * read the frame and its reads use `argumentsCopyAccesses`; no object exists.
	 */
	argumentsCopyPlan?: boolean;
	classContext?: SemanticClassContext;

	/**
	 * Whether this function owns a `prototype` property. Constructors (normal
	 * function declarations/expressions, class constructors) and generators /
	 * async generators do; methods, getters, setters, arrows and async
	 * (non-generator) functions do not. Undefined defaults to true; the method /
	 * accessor / arrow sites set it false.
	 */
	hasPrototype?: boolean;
	lexicalThis?: boolean;

	/**
	 * For a derived constructor whose `this` is captured by a nested arrow: the
	 * implicit lexical-`this` binding (a captured cell). super() refreshes the
	 * cell with the bound `this` so the arrow observes it. Undefined otherwise.
	 */
	lexicalThisBinding?: Binding;

	/**
	 * Whether this function runs in strict mode — its own body scope's strictness
	 * (a `"use strict"` directive, or inheritance from strict surrounding code),
	 * NOT the whole file's. A sloppy file can still contain strict functions and
	 * vice versa. Undefined falls back to the file's strictness (correct for the
	 * top-level entry, whose scope strictness equals the file's).
	 */
	strict?: boolean;

	/**
	 * Self-recursive tail-call elimination. When the function is eligible (see
	 * prepareTailCallLoop), `return f(args)` to itself is rewritten into "assign
	 * params, JUMP to bodyEntryBlock" — turning tail recursion into a loop with
	 * constant stack. tailCallNode is the source function (for its parameter
	 * list); bodyEntryBlock is the loop header (the first body block).
	 */
	tcoEligible?: boolean;
	bodyEntryBlock?: number;
	tailCallNode?:
		| ESTree.FunctionDeclaration
		| ESTree.FunctionExpression
		| ESTree.ArrowFunctionExpression;

	/**
	 * Generator functions get a GENERATOR_START prologue instruction (after the
	 * parameter prologue) and may contain yield expressions.
	 */
	isGenerator?: boolean;

	/**
	 * Async calls create their result promise before parameter initialization so
	 * parameter failures reject it. Await resumes through the coroutine machinery.
	 */
	isAsync?: boolean;
	moduleInstantiated?: boolean;

	/**
	 * Number of boxed ABI parameters before evaluating and assigning destructured
	 * arguments.
	 */
	parameterCount: number;

	/** Captured binding slot for each mapped Arguments index, or undefined when unmapped. */
	mappedArgumentSlots?: Array<number>;
	mappedArguments?: boolean;

	/**
	 * The Function.prototype.length value: formal parameters before the first
	 * default or rest parameter. Differs from parameterCount, which keeps the
	 * full formal count for the calling convention.
	 */
	length: number;

	/**
	 * The next function-local variable identity used by direct SSA construction.
	 */
	nextCoreVariable: number;

	/**
	 * Next available local variable index
	 */
	nextLocalIndex: number;

	/**
	 * Next available captured variable index
	 */
	nextCapturedIndex: number;

	/**
	 * Stack of enclosing loops, used to patch break and continue jumps once
	 * the loop exit and continue targets exist.
	 */
	loops?: Array<SemanticControlContext>;

	/**
	 * Labels collected by a LabeledStatement, consumed by the immediately
	 * following loop/switch when it creates its context so labeled break and
	 * continue can target it.
	 */
	pendingLabels?: Array<string>;
}

interface SemanticControlContext {
	/**
	 * break targets the innermost breakable (loop/switch) or, when labeled, the
	 * matching labeled scope; continue the innermost / matching loop. "label"
	 * marks a labeled non-loop statement, a break-only target. "finally" entries
	 * carry no target but sit on the same stack so abrupt completions route
	 * through enclosing finalizers in lexical order. "with" entries likewise carry
	 * no target; they pop the active with-object as control leaves the body.
	 * "iterator" entries track a destructuring iterator across suspension. "try"
	 * entries defer cleanup that must run outside a try/catch's protected range.
	 */
	kind: "loop" | "switch" | "finally" | "label" | "with" | "iterator" | "try";
	breakJumps: Array<Extract<CompilerInstruction, { type: "jump" }>>;
	continueJumps: Array<Extract<CompilerInstruction, { type: "jump" }>>;
	tryExits?: Array<DeferredTryExit>;

	/**
	 * Labels attached to this scope (a single statement may carry several).
	 */
	labels?: Set<string>;

	/**
	 * for-of loops carry their iterator register so break and return can
	 * emit the spec IteratorClose before leaving the loop.
	 */
	iteratorRegister?: number;
	/** Stable IteratorRecord.[[Done]] state for conditional, single-shot cleanup. */
	iteratorDoneRegister?: number;
	/** Non-throw exits propagate return() failures and validate its result. */
	iteratorCloseNormal?: boolean;
	/** Async iterators await return() before completing the enclosing exit. */
	iteratorCloseAsync?: boolean;

	/**
	 * For a loop whose lexical head bindings are captured by a closure: the
	 * synthetic per-iteration env scope id and slot count (CreatePerIterationEnv).
	 * The loop's own exit block emits ENV_POP for its normal exit + direct breaks;
	 * a break/continue that CROSSES this loop to an outer target emits ENV_POP here.
	 * undefined when the loop needs no per-iteration env.
	 */
	perIterationScopeId?: number;
	perIterationSlotCount?: number;

	/**
	 * For kind === "finally": jumps from each exit edge into the finalizer
	 * entry block (patched once it exists), plus the registers carrying the
	 * pending completion kind and value across the finalizer.
	 */
	finallyEntryJumps?: Array<Extract<CompilerInstruction, { type: "jump" }>>;
	completionKindReg?: number;
	completionValueReg?: number;
	disposeCapabilityLocation?: BindingLocation;
	/** A sync `using` region's resources, held in locals instead of a capability. */
	disposeResources?: Array<DisposableResourceSlot>;
	disposeAsync?: boolean;

	/**
	 * For kind === "finally": the abrupt-completion dispatch arms that actually
	 * route through this finalizer. Keyed by routing identity (e.g. "return",
	 * "break", "continue:outer") so each distinct target gets one arm; each
	 * carries a unique kind code and the epilogue re-dispatch for it. NORMAL
	 * needs no arm (it falls through).
	 */
	finalizerArms?: Map<string, { kind: number; fill: (block: CoreFrontendBlock) => void }>;
}

interface DeferredTryExit {
	jump: Extract<CompilerInstruction, { type: "jump" }>;
	resume: (block: CoreFrontendBlock) => void;
}

interface CoreFrontendBlock extends CoreConstructionBlock {
	emitter: CoreInstructionEmitter;
}

/**
 * Mutable handle to the block currently being emitted into.
 *
 * Short-circuit expressions create blocks mid-expression and advance the
 * cursor, so instructions following a sub-expression land in the right block.
 */
interface CoreFrontendCursor {
	block: CoreFrontendBlock;
}

const unboundCoreEmitter: CoreInstructionEmitter = {
	emitLiteralSwitch() {
		throw new Error("Core frontend block is not attached to a function");
	},
	emit() {
		throw new Error("Core frontend block is not attached to a function");
	},
	last() {
		return undefined;
	},
};

const compilerPrivateIntrinsics = new Set<string>([
	"__cjs_require",
	"__attachRequireTable",
	"__createImportMetaResolve",
	"__directEval",
	"__configureDeferredNamespace",
	"__evaluateModuleSync",
	"__newDisposeCapability",
	"__addDisposableResource",
	"__disposeResources",
]);

const compilerIntrinsics = new Set<string>([
	"Object",
	"Array",
	"Function",
	"Error",
	"TypeError",
	"RangeError",
	"ReferenceError",
	"SyntaxError",
	"URIError",
	"EvalError",
	"AggregateError",
	"DisposableStack",
	"AsyncDisposableStack",
	"SuppressedError",
	"String",
	"Number",
	"Boolean",
	"Symbol",
	"BigInt",
	"ArrayBuffer",
	"SharedArrayBuffer",
	...NUMERIC_TYPED_ARRAY_KINDS,
	"BigInt64Array",
	"BigUint64Array",
	"DataView",
	"Map",
	"Set",
	"WeakMap",
	"WeakSet",
	"WeakRef",
	"FinalizationRegistry",
	"Promise",
	"Date",
	"RegExp",
	"Intl",
	"Iterator",
	"AsyncIterator",
	"parseInt",
	"parseFloat",
	"isNaN",
	"isFinite",
	"decodeURI",
	"decodeURIComponent",
	"encodeURI",
	"encodeURIComponent",
	"Math",
	"JSON",
	"Atomics",
	"Reflect",
	"Proxy",
	"console",
	"globalThis",
	"eval",
	"NaN",
	"Infinity",
	...compilerPrivateIntrinsics,
]);

function identifierLoadsIntrinsic(
	program: CoreFrontendContext,
	name: string,
): name is CompilerIntrinsic {
	// NaN and Infinity are non-writable, non-configurable globals in every policy.
	return (
		compilerIntrinsics.has(name) &&
		(program.intrinsicGlobalReads ||
			name === "NaN" ||
			name === "Infinity" ||
			compilerPrivateIntrinsics.has(name) ||
			compilerFactIsWorldInvariant(program.facts.immutableGlobalBindings.get(name)))
	);
}

const compilerBinaryOperators = new Set<string>([
	"+",
	"-",
	"*",
	"/",
	"%",
	"**",
	"&",
	"|",
	"^",
	"<<",
	">>",
	">>>",
	"<",
	"<=",
	">",
	">=",
	"==",
	"!=",
	"===",
	"!==",
	"in",
	"instanceof",
]);

function isCompilerBinaryOperator(operator: string): operator is CompilerBinaryOperator {
	return compilerBinaryOperators.has(operator);
}

/**
 * Construct canonical Core directly from a semantically analyzed program.
 *
 * Choosing a tracing compiler might bite us in the back later, as we might drop things like
 * functions that are used in dynamic `eval`. But for now it has some advantages:
 *
 * - We can easily skip behavior that we don't support yet.
 * - We do some dead code elimination as well.
 *
 * We might never support dynamic eval tho, so in that case we are all setup ;)
 */
export function constructSemanticProgramCore(
	semantic: SemanticProgram,
	options: {
		sourceOrigins?: SourceFunctionOriginOptions;
		evalCompletion?: boolean;
		evalDirect?: boolean;
		evalScript?: boolean;
		directEvalContext?: DirectEvalContext;
		facts?: CompilerProgramFacts;
		intrinsicGlobalReads?: boolean;
		entryResultExport?: string;
		moduleExports?: "all" | ReadonlySet<string>;
		nodeImportMeta?: boolean;
		packageRoot?: PackageRootLowering;
	} = {},
): ConstructedCoreCompilation {
	const program: CoreFrontendContext = {
		...(options.moduleExports === undefined
			? {}
			: { moduleExports: options.moduleExports }),
		...(options.packageRoot === undefined
			? {}
			: { packageRoot: { lowering: options.packageRoot, slots: new Map() } }),
		semantic,
		core: new CoreProgram(coreOpcodeRegistry),
		facts: options.facts ?? conservativeCompilerProgramFacts(),
		intrinsicGlobalReads: options.intrinsicGlobalReads ?? false,
		nodeImportMeta: options.nodeImportMeta ?? true,
		entryResultExport: options.entryResultExport,
		evalCompletion: options.evalCompletion ?? false,
		evalDirect: options.evalDirect ?? false,
		withEntries: new Map(),
		persistentScopeOwners: new Map(),
		evalScript: options.evalScript ?? false,
		directEvalContext: options.directEvalContext ?? {
			allowSuperProperty: false,
			allowSuperCall: false,
			hasInstanceInitializer: false,
			allowNewTarget: false,
			privateNames: [],
			varConflictNames: [],
			varEnvironmentNames: [],
			varEnvironmentIsGlobal: false,
		},

		nextFunctionIndex: 0,
		stringConstants: [],
		stringConstantToIndex: new Map(),

		sourcePositions: [],
		sourcePositionToIndex: new Map(),

		bigintConstants: [],
		bigintConstantToIndex: new Map(),
		literalTemplateData: [],

		bindingFunctionNode: new Map(),

		compiledModuleInitForPaths: new Map(),
		moduleEvaluationBodies: new Map(),
		moduleInstantiations: new Map(),
		filesByPath: new Map(semantic.files.map((file) => [file.path, file])),
		bindingToStorage: new Map(),
		modulePrivateNames: [],
		nextCaptureScopeId: -1,
		nodeToFunctionCache: new Map(),

		nextGlobalIndex: 0,

		moduleDefaultBinding: new Map(),
		importBindingTargets: new Map(),
		directEvalBindingAccessors: new Map(),
		namespaceImports: new Map(),
		namespaceMembers: new Map(),
		moduleNamespaces: new Map(),
		failedModules: new Map(),
		failedModuleInitializers: new Map(),
		dynamicModuleStatusSlot: new Map(),
		moduleEvaluationErrorSlot: new Map(),
		moduleEvaluationRecordSlot: new Map(),
		moduleEvaluationPlan: planModuleEvaluation(
			semantic.files
				.filter((file) => !file.commonjs)
				.map((file) => ({
					path: file.path,
					hasAwait: hasTopLevelAwait(file.ast),
					dependencies: (semantic.graph?.modules.get(file.path)?.dependencies ?? [])
						.filter(
							(dependency) =>
								dependency.kind === "import" || dependency.kind === "export",
						)
						.flatMap((dependency) =>
							dependency.resolvedPath === null ? [] : [dependency.resolvedPath],
						),
				})),
		),
		deferredModuleNamespaceSlot: new Map(),
		requiredEsmThunk: new Map(),
		moduleNamespaceSlot: new Map(),
		cjsDynamicNamespaces: new Map(),

		cjsModuleId: new Map(),
		cjsWrapperFunctionIndex: [],
		cjsImports: new Map(),
		cjsEagerSlot: new Map(),
		cjsEsmNamespaceSlot: new Map(),
		cjsHostSlot: new Map(),

		hostModules: [],
		hostProcess: null,
		hostBuffer: null,
		hostGlobals: [],
		globalObjectReads: new Map(),
		nonRegExpStringCallees: new Set(),
		languageInstallers: new Set(),
		nodeModuleInstaller: null,
		linkedBuiltinIds: new Set(),
		opaqueBuiltinLookup: false,
		getBuiltinModuleBindings: new Set(),
		commonJsExportNames: () => [],
	};

	// Cross-module linking: aliases imported names to their exporter bindings (a
	// no-op for a single-module program). Must run before frontend lowering so
	// identifier resolution sees the aliased bindings.
	const { world, immutableGlobalBindings } = program.facts;
	// The lock freezes the Reflect method table as well as the global aliases.
	const linkage = linkModules(
		semantic,
		world.primordialPolicy === "locked" &&
			world.eval === "disabled" &&
			!world.realms &&
			compilerFactIsWorldInvariant(immutableGlobalBindings.get("globalThis")) &&
			compilerFactIsWorldInvariant(immutableGlobalBindings.get("Reflect")),
	);
	program.importBindingTargets = linkage.importBindingTargets;
	if (options.sourceOrigins !== undefined) {
		program.sourceOrigins = collectSourceFunctionOrigins(semantic, options.sourceOrigins);
		if (options.sourceOrigins.recordReferences !== undefined) {
			program.recordLowering = {
				functions: new Map(),
				generatedBindings: new Map(),
				globals: new Map(),
				captureScopes: new Map(),
			};
		}
	}
	for (const [path, binding] of linkage.moduleDefaultBinding) {
		program.moduleDefaultBinding.set(path, binding);
	}
	for (const [path, imports] of linkage.namespaceImports) {
		program.namespaceImports.set(path, imports);
	}
	for (const [path, exports] of linkage.moduleNamespaces) {
		program.moduleNamespaces.set(path, exports);
	}
	program.failedModules = linkage.failedModules;
	for (const [path, imports] of linkage.cjsImports) {
		program.cjsImports.set(path, imports);
	}
	// Host-module bindings resolve to slots as reachable code compiles. Process
	// instead records reachable compilation without allocating a private slot.
	program.hostModules = linkage.hostModules;
	const graph = semantic.graph;
	if (
		graph !== undefined &&
		program.facts.closure.sourceClosure.kind === "known" &&
		!importsForeignCallbacks(graph)
	)
		program.hostModules = linkage.hostModules.map((host) => {
			const callbacks = graph.modules.get(host.specifier)?.host?.callbacks;
			if (callbacks === undefined) return host;
			return {
				...host,
				exports: host.exports.map((entry) => {
					if (entry.direct === undefined) return entry;
					const direct = callbacks.withoutCallbacks[entry.name];
					if (direct === undefined)
						throw new Error(
							`${host.specifier} has no callback-free entry for ${entry.name}`,
						);
					return { ...entry, direct };
				}),
			};
		});
	// A linked image can serve a declaration another image embeds, so only a whole
	// program folds `watching`; elsewhere the installed `true` keeps forwarding.
	if (
		graph !== undefined &&
		program.facts.closure.sourceClosure.kind === "known" &&
		options.moduleExports === undefined &&
		options.packageRoot === undefined
	) {
		const watching = graphServesWatchedAssets(graph);
		program.hostModules = program.hostModules.map((host) =>
			host.specifier !== ASSET_WATCH_MODULE
				? host
				: {
						...host,
						exports: host.exports.map((entry) =>
							entry.name === "watching" ? { ...entry, constant: watching } : entry,
						),
					},
		);
	}
	for (const imports of linkage.namespaceImports.values()) {
		for (const namespace of imports) {
			if (namespace.deferred) continue;
			program.namespaceMembers.set(
				namespace.binding,
				new Map(namespace.exports.map((entry) => [entry.name, entry.exporter])),
			);
		}
	}
	program.commonJsExportNames = linkage.commonJsExportNames;
	// Eval-generated images use the application's realm without running installers.
	// Install every native host global before executing an eval-enabled application.
	const runtimeEval = nativeRuntimeEval(program);
	const closedGlobals =
		program.facts.closure.sourceClosure.kind === "known" &&
		program.facts.world.primordialPolicy === "locked" &&
		program.facts.world.eval === "disabled" &&
		!program.facts.world.realms &&
		options.moduleExports === undefined &&
		options.packageRoot === undefined;
	program.hostProcess =
		runtimeEval || linkage.hostProcess !== undefined
			? {
					installer:
						(closedGlobals ? linkage.hostProcess?.installer : undefined) ??
						PROCESS_INSTALLER_SYMBOL,
					retained: runtimeEval,
				}
			: null;
	program.hostBuffer =
		runtimeEval || linkage.hostBuffer !== undefined
			? { installer: BUFFER_INSTALLER_SYMBOL, retained: runtimeEval }
			: null;
	program.hostGlobals = HOST_GLOBAL_INSTALLERS.filter(
		(host) => runtimeEval || linkage.hostGlobalInstallers.includes(host.installer),
	).map((host) => ({ ...host, retained: runtimeEval }));
	if (linkage.consoleHooks) {
		program.hostGlobals.push({
			installer: NODE_CONSOLE_HOOKS_INSTALLER,
			globals: ["console"],
			retained: false,
		});
	}
	program.globalObjectReads = linkage.globalObjectReads;
	program.nonRegExpStringCallees = linkage.nonRegExpStringCallees;
	program.getBuiltinModuleBindings = new Set(
		program.hostModules.flatMap((host) =>
			host.specifier === "node:process"
				? host.exports
						.filter(({ name }) => name === GET_BUILTIN_MODULE)
						.map(({ binding }) => binding)
				: [],
		),
	);

	const initFile = program.semantic.files.find(
		(it) => it.path === program.semantic.entrypointPath,
	);

	if (!initFile) {
		throw new Error(`Could not find entrypoint file ${program.semantic.entrypointPath}`);
	}
	if (
		program.entryResultExport !== undefined &&
		(initFile.type !== "module" || initFile.commonjs)
	) {
		throw new Error("An entry result export requires an ECMAScript module");
	}

	const evaluationOrder = semantic.graph?.evaluationOrder ?? [initFile.path];

	if (initFile.commonjs) {
		// A CommonJS program: each module is a wrapper run lazily through require.
		compileCjsProgram(program, initFile);
	} else if (initFile.type === "module") {
		assignCjsModuleIds(program);
		classifyPureDataCjsModules(program);
		classifyCommonJsHostModules(program);
		compileModuleEntry(program, initFile);
		compileCjsWrappers(program);
	} else if (evaluationOrder.length <= 1) {
		assignCjsModuleIds(program);
		classifyPureDataCjsModules(program);
		classifyCommonJsHostModules(program);
		// Single module: the init is the entrypoint (function 0), exactly as a
		// plain script compiles.
		compileFileInit(program, initFile);
		compileCjsWrappers(program);
	} else {
		// An ES module graph, possibly importing CommonJS modules. Assign CJS ids
		// + pure-data slots first so the merged init can lower `import … from "cjs"`;
		// compile the CJS wrappers after.
		assignCjsModuleIds(program);
		classifyPureDataCjsModules(program);
		classifyCommonJsHostModules(program);
		compileMergedModuleInit(program, evaluationOrder);
		compileCjsWrappers(program);
	}

	const compilation = finishCoreProgram(program);
	if (options.sourceOrigins?.recordReferences !== undefined)
		options.sourceOrigins.recordReferences(collectCoreRecordReferences(program));
	if (debugEnabled) log.debug(formatCoreProgram(compilation.program));
	// Optimization verifies every constructed or cached program before its first pass.
	return compilation;
}

function nativeRuntimeEval(program: CoreFrontendContext): boolean {
	return (
		program.semantic.graph?.execution?.target.platform !== "wasi" &&
		program.facts.world.eval === "runtime"
	);
}

/** Whether reachable code can call `process.getBuiltinModule`. */
function processReachable(
	program: CoreFrontendContext,
	candidates: ReadonlyArray<CoreHostInstallCandidate>,
): boolean {
	return (
		program.hostProcess?.retained === true ||
		candidates.some((candidate) => candidate.installer === PROCESS_INSTALLER_SYMBOL)
	);
}

/** The internal module whose `watching` export gates forwarding to asset watchers. */
const ASSET_WATCH_MODULE = "maligator:internal/http";

/** Whether this command serves a declaration `graph` embeds from its watcher. */
function graphServesWatchedAssets(graph: ModuleGraph): boolean {
	for (const record of graph.modules.values()) {
		if (record.host?.installer !== EMBED_INSTALLER) continue;
		const declaration = record.host.installData?.default;
		if (
			typeof declaration === "object" &&
			declaration !== null &&
			"proxy" in declaration &&
			typeof declaration.proxy === "string"
		)
			return true;
	}
	return false;
}

function collectCoreRecordReferences(
	program: CoreFrontendContext,
): SourceRecordReferences {
	const records = program.recordLowering!;
	const origins = program.sourceOrigins!;
	const module = (path: string) => origins.moduleKey(path) ?? path;
	const bindingKey = (role: string, parts: ReadonlyArray<string>) =>
		JSON.stringify(["compiler-binding", role, ...parts]);
	for (const [path, binding] of program.moduleDefaultBinding)
		records.generatedBindings.set(binding, bindingKey("default-export", [module(path)]));
	for (const [path, entries] of program.namespaceImports)
		for (const { binding, module: target } of entries)
			records.generatedBindings.set(
				binding,
				bindingKey("namespace-import", [module(path), binding.name, module(target)]),
			);
	for (const [path, entries] of program.cjsImports)
		for (const { binding, cjsPath, kind } of entries)
			records.generatedBindings.set(
				binding,
				bindingKey("commonjs-import", [
					module(path),
					binding.name,
					module(cjsPath),
					kind,
				]),
			);
	for (const host of program.hostModules)
		for (const { binding, name } of host.exports)
			records.generatedBindings.set(
				binding,
				bindingKey("host-export", [host.specifier, name]),
			);

	const captured = new Map<number, Map<number, string>>();
	for (const [binding, location] of program.bindingToStorage) {
		if (location.type !== "global" && location.type !== "captured") continue;
		const key =
			binding.external === undefined
				? (records.generatedBindings.get(binding) ?? origins.bindingKey(binding))
				: bindingKey("external-export", [binding.external.module, binding.external.name]);
		if (key === undefined) continue;
		if (location.type === "global") {
			records.globals.set(location.index, key);
		} else if (location.type === "captured") {
			let slots = captured.get(location.functionIndex);
			if (slots === undefined)
				captured.set(location.functionIndex, (slots = new Map<number, string>()));
			slots.set(location.index, key);
		}
	}

	const moduleSlots: ReadonlyArray<readonly [string, ReadonlyMap<string, number>]> = [
		["namespace", program.moduleNamespaceSlot],
		["deferred-namespace", program.deferredModuleNamespaceSlot],
		["commonjs-exports", program.cjsEagerSlot],
		["commonjs-host-exports", program.cjsHostSlot],
		["commonjs-esm-namespace", program.cjsEsmNamespaceSlot],
		["module-error", program.moduleEvaluationErrorSlot],
		["module-record", program.moduleEvaluationRecordSlot],
	];
	for (const [role, slots] of moduleSlots)
		for (const [path, slot] of slots)
			records.globals.set(slot, JSON.stringify(["compiler-slot", role, module(path)]));
	for (const [path, slot] of program.dynamicModuleStatusSlot) {
		const prefix = "\0import-meta:";
		const role = path.startsWith(prefix) ? "import-meta" : "module-status";
		const target = path.startsWith(prefix) ? path.slice(prefix.length) : path;
		records.globals.set(slot, JSON.stringify(["compiler-slot", role, module(target)]));
	}
	if (program.moduleEvaluationContextSlot !== undefined)
		records.globals.set(
			program.moduleEvaluationContextSlot,
			JSON.stringify(["compiler-slot", "module-context"]),
		);
	for (const [form, slot] of program.packageRoot?.slots ?? [])
		records.globals.set(slot, JSON.stringify(["compiler-slot", "package-root", form]));

	return {
		functions: records.functions,
		globals: records.globals,
		captured,
		captureScopes: records.captureScopes,
		commonJSModules: new Map(
			[...program.cjsModuleId].map(([path, id]) => [id, module(path)]),
		),
		calls: origins.recordCalls(),
	};
}

function finishCoreProgram(program: CoreFrontendContext): ConstructedCoreCompilation {
	// The compiler and its eval output run in the application's existing realm.
	// Optional reads there cannot request installation into that realm.
	const inheritsHostComponents = program.intrinsicGlobalReads || program.evalCompletion;
	// Re-exports may allocate application host slots before lazy provider dependencies do.
	coreModuleLinks(program);
	// Freeze loader admission before provider bodies add their own host dependencies.
	const initialHostCandidates = coreHostInstallCandidates(program);
	const initialHostSlots = new Set(
		initialHostCandidates.flatMap((candidate) =>
			candidate.exports.map((entry) => entry.slot),
		),
	);
	const runtimeEvalLoader = !inheritsHostComponents && nativeRuntimeEval(program);
	const linkedBuiltinIds = processReachable(program, initialHostCandidates)
		? program.linkedBuiltinIds
		: new Set<string>();
	const providerRoots = new Set(program.semantic.graph?.sourceBuiltinProviderRoots);
	const runtimeBuiltinLoader =
		!inheritsHostComponents &&
		(runtimeEvalLoader ||
			program.nodeModuleInstaller !== null ||
			linkedBuiltinIds.has("node:module") ||
			initialHostCandidates.some(
				(candidate) =>
					candidate.installer === hostInstallerSymbol("node:module") &&
					candidate.exports.length > 0,
			));
	const sourceBuiltinProviders = (program.semantic.graph?.sourceBuiltinProviders ?? [])
		.filter(
			(id) =>
				program.semantic.graph?.modules.get(id)?.external === undefined &&
				(runtimeBuiltinLoader ||
					providerRoots.has(id) ||
					linkedBuiltinIds.has(id) ||
					program.compiledModuleInitForPaths.has(id)),
		)
		.map((id) => {
			const functionIndex = requiredEsmThunk(program, id);
			if (functionIndex === undefined)
				throw new Error(`Source builtin ${id} requires a synchronous module provider`);
			const modules = new Set<string>();
			const pending = [id];
			while (pending.length > 0) {
				const modulePath = pending.pop()!;
				if (modules.has(modulePath)) continue;
				modules.add(modulePath);
				for (const dependency of program.semantic.graph?.modules.get(modulePath)
					?.dependencies ?? [])
					if (dependency.resolvedPath !== null) pending.push(dependency.resolvedPath);
			}
			// Only built-ins the runtime loader can resolve load lazily; a provider's
			// internal bindings install at startup like any other host module.
			const imports = (runtimeBuiltinLoader ? program.hostModules : [])
				.filter((host) => modules.has(host.specifier) && HOST_MODULES.has(host.specifier))
				.flatMap((host) =>
					host.exports.flatMap((entry) => {
						const location = program.bindingToStorage.get(entry.binding);
						return location?.type === "global" && !initialHostSlots.has(location.index)
							? [{ module: host.specifier, name: entry.name, slot: location.index }]
							: [];
					}),
				);
			const state = sourceBuiltinState(program, modules);
			return { id, functionIndex, state, imports };
		});
	// Exports first: publishing a re-exported import or host export allocates its slot.
	const moduleLinks = coreModuleLinks(program);
	const { installers: selectiveInstallers, selections } = selectHostExportInstallers(
		program,
		runtimeBuiltinLoader || inheritsHostComponents,
	);
	const hostInstallCandidates = coreHostInstallCandidates(program).map((candidate) => {
		if (program.opaqueBuiltinLookup && candidate.installer === NODE_FS_INSTALLER)
			return { ...candidate, requiresCompleteModule: true as const };
		const selectiveInstaller = selectiveInstallers.get(candidate.installer);
		return selectiveInstaller === undefined
			? candidate
			: { ...candidate, selectiveInstaller };
	});
	const reachedHostInstallers = inheritsHostComponents
		? []
		: [
				...slotFreeHostInstallers(
					program,
					selectiveInstallers.get(CRYPTO_INSTALLER_SYMBOL),
				),
				...(program.bigintConstants.length > 0 ? [BIGINT_INSTALLER] : []),
				...(runtimeEvalLoader ? [NODE_BUILTIN_LOADER_INSTALLER] : []),
				...[...linkedBuiltinIds].sort().flatMap((id) => {
					const module = HOST_MODULES.get(id);
					return module === undefined ? [] : [module.installer];
				}),
				...program.languageInstallers,
				...engineComponentInstallers(
					program.semantic,
					program.facts,
					moduleLinks !== undefined,
					program.globalObjectReads,
				),
			];
	const builtinMembers = builtinMemberNames(
		program.semantic,
		program.facts,
		moduleLinks !== undefined || inheritsHostComponents,
	);
	const hostExportSelections =
		moduleLinks === undefined
			? selections.filter(
					({ id }) => !reachedHostInstallers.includes(hostInstallerSymbol(id)),
				)
			: [];
	CoreEditor.configureProgram(program.core, {
		stringConstants: program.stringConstants,
		bigintConstants: program.bigintConstants,
		literalTemplateData: program.literalTemplateData,
		sourcePositions: program.sourcePositions,
		globalCount: program.nextGlobalIndex,
	});
	const candidates = coreSingleAssignmentCellCandidates(program);
	const providerStateSlots = new Set(
		sourceBuiltinProviders.flatMap((provider) =>
			provider.state.map((entry) => entry.slot),
		),
	);
	const initializedModuleGlobalSlots = coreInitializedModuleGlobalSlots(program);
	return {
		program: program.core,
		context: {
			facts: program.facts,
			data: coreProgramDataFromSemantic(program.semantic, {
				moduleLexicalSlots:
					moduleLinks === undefined
						? coreModuleLexicalSlots(program).filter(
								(entry) => !providerStateSlots.has(entry.slot),
							)
						: [],
				moduleBindingSlots: coreModuleBindingSlots(program).filter(
					(slot) => !providerStateSlots.has(slot),
				),
				modulePrivateNames: program.modulePrivateNames,
				sourceCallSites: program.sourceOrigins?.callSites(),
				cjsModuleFunctionIndices: [...program.cjsWrapperFunctionIndex],
				esmEvaluationFunctionIndices: [...program.moduleEvaluationBodies.values()],
				sourceBuiltinProviders,
				hostInstallCandidates,
				inheritsHostComponents,
				pureModuleInitializers: [...program.compiledModuleInitForPaths].flatMap(
					([modulePath, functionIndex]) => {
						if (
							functionIndex === null ||
							program.semantic.graph?.modules.get(modulePath)?.platform?.evaluation !==
								"side-effect-free"
						)
							return [];
						const file = program.semantic.files.find(
							(entry) => entry.path === modulePath,
						);
						const defaultBinding = program.moduleDefaultBinding.get(modulePath);
						const bindings = new Set([
							...(
								file?.scopes.find((scope) => scope.node === file.ast)?.bindings ?? []
							).filter((binding) => !binding.imported),
							...(defaultBinding ? [defaultBinding] : []),
							...(program.namespaceImports.get(modulePath) ?? []).map(
								({ binding }) => binding,
							),
							...(program.cjsImports.get(modulePath) ?? []).map(({ binding }) => binding),
						]);
						return [
							{
								functionIndex,
								bindingSlots: [...bindings].flatMap((binding) => {
									const location = program.bindingToStorage.get(binding);
									return location?.type === "global" ? [location.index] : [];
								}),
							},
						];
					},
				),
				singleAssignmentGlobalSlots: candidates.singleAssignmentGlobalSlots.filter(
					(slot) => !providerStateSlots.has(slot),
				),
				sourceImmutableCapturedSlots: candidates.sourceImmutableCapturedSlots,
				initializedModuleGlobalSlots,
				importedModuleBindings: coreImportedModuleBindings(program),
				moduleVarGlobalSlots: coreModuleVarGlobalSlots(
					program,
					initializedModuleGlobalSlots,
				),
				...coreInitializedLexicalReads(program),
				retainedHostInstallers: [...new Set(reachedHostInstallers)],
				...(builtinMembers === undefined ? {} : { builtinMemberNames: builtinMembers }),
				...(hostExportSelections.length === 0 ? {} : { hostExportSelections }),
				...(moduleLinks === undefined ? {} : { moduleLinks }),
			}),
		},
	};
}

const HTTP_WEBSOCKET_EXPORTS = new Set(["WebSocket", "CloseEvent", "MessageEvent"]);
const HTTP_CLIENT_EXPORTS = new Set([
	"request",
	"get",
	"ClientRequest",
	"Agent",
	"globalAgent",
]);
const ZLIB_DECODER_EXPORTS = new Set([
	"BrotliDecompress",
	"Gunzip",
	"Inflate",
	"InflateRaw",
	"Unzip",
	"brotliDecompress",
	"gunzip",
	"inflate",
	"inflateRaw",
	"unzip",
	"brotliDecompressSync",
	"gunzipSync",
	"inflateSync",
	"inflateRawSync",
	"unzipSync",
	"createBrotliDecompress",
	"createGunzip",
	"createInflate",
	"createInflateRaw",
	"createUnzip",
	"constants",
	"crc32",
]);
const ZLIB_ZSTD_DECODER_EXPORTS = new Set([
	"ZstdDecompress",
	"createZstdDecompress",
	"zstdDecompress",
	"zstdDecompressSync",
]);
const ZLIB_ZSTD_EXPORTS = new Set([
	...ZLIB_ZSTD_DECODER_EXPORTS,
	"ZstdCompress",
	"createZstdCompress",
	"zstdCompress",
	"zstdCompressSync",
]);
const CRYPTO_DIGEST_EXPORTS = new Set([
	"createHash",
	"createHmac",
	"hash",
	"Hash",
	"Hmac",
	"timingSafeEqual",
]);
/** The exports whose first argument names a digest. */
const CRYPTO_DIGEST_FACTORIES = new Set([
	"createHash",
	"createHmac",
	"hash",
	"Hash",
	"Hmac",
]);
/** Digest names, compared case-insensitively, that hash without the Rust extra hashers. */
const CRYPTO_COMMON_DIGESTS = new Set([
	"md5",
	"sha1",
	"sha224",
	"sha256",
	"sha384",
	"sha512",
	"sha512-224",
	"sha512-256",
]);
const FS_READ_STREAM_EXPORTS = new Set([
	"ReadStream",
	"FileReadStream",
	"createReadStream",
]);
const FS_OTHER_EXPORTS = new Set([
	"WriteStream",
	"FileWriteStream",
	"createWriteStream",
	"promises",
]);

function selectCryptoInstaller(
	program: CoreFrontendContext,
	names: HostExportReads | null | undefined,
	globalRetained: boolean,
): string | undefined {
	if (names === null || program.linkedBuiltinIds.has("node:crypto")) return undefined;
	const exports = [...(names?.keys() ?? [])];
	if (
		exports.some(
			(name) => !CRYPTO_RANDOM_EXPORTS.has(name) && !CRYPTO_DIGEST_EXPORTS.has(name),
		)
	)
		return undefined;
	const moduleRandom = exports.some((name) => CRYPTO_RANDOM_EXPORTS.has(name));
	const global =
		globalRetained || moduleRandom ? cryptoGlobalUses(program.semantic) : "none";
	if (global === "complete") return undefined;
	const random = global === "random" || moduleRandom;
	if (!exports.some((name) => CRYPTO_DIGEST_EXPORTS.has(name)))
		return random ? CRYPTO_RANDOM_INSTALLER : undefined;
	const common = [...names!].every(
		([name, digests]) =>
			!CRYPTO_DIGEST_FACTORIES.has(name) ||
			(digests !== null &&
				[...digests].every((digest) => CRYPTO_COMMON_DIGESTS.has(digest.toLowerCase()))),
	);
	if (common)
		return random
			? CRYPTO_COMMON_DIGESTS_RANDOM_INSTALLER
			: CRYPTO_COMMON_DIGESTS_INSTALLER;
	return random ? CRYPTO_DIGESTS_RANDOM_INSTALLER : CRYPTO_DIGESTS_INSTALLER;
}

function selectHostExportInstallers(
	program: CoreFrontendContext,
	opaque: boolean,
): {
	installers: ReadonlyMap<string, string>;
	selections: ReadonlyArray<HostExportSelection>;
} {
	const { closure, world } = program.facts;
	const graph = program.semantic.graph;
	const installers = new Map<string, string>();
	const selections: Array<HostExportSelection> = [];
	if (
		opaque ||
		graph === undefined ||
		graph.modules.has("node:module") ||
		program.opaqueBuiltinLookup ||
		closure.sourceClosure.kind !== "known" ||
		world.eval === "runtime" ||
		world.realms ||
		world.primordialPolicy !== "locked"
	)
		return { installers, selections };
	const exportUses = hostExportUses(
		program.semantic,
		new Set([
			"node:http",
			"node:zlib",
			"node:crypto",
			"node:fs",
			...NODE_EXPORT_GROUPS.keys(),
		]),
	);
	const cryptoGlobalRetained = program.hostGlobals.some(
		({ installer, retained }) => installer === CRYPTO_INSTALLER_SYMBOL && retained,
	);
	if (exportUses.has("node:crypto") || cryptoGlobalRetained) {
		const installer = selectCryptoInstaller(
			program,
			exportUses.get("node:crypto"),
			cryptoGlobalRetained,
		);
		if (installer !== undefined) installers.set(CRYPTO_INSTALLER_SYMBOL, installer);
	}
	for (const [id, names] of exportUses) {
		if (names === null || names.size === 0) continue;
		const exports = [...names.keys()];
		const members = NODE_EXPORT_GROUPS.get(id);
		if (
			members !== undefined &&
			exports.every((name) => members.some(([key]) => key === name))
		)
			selections.push({ id, names: exports.sort() });
		if (
			id === "node:http" &&
			exports.every(
				(name) =>
					HOST_MODULES.get(id)!.named.includes(name) && !HTTP_WEBSOCKET_EXPORTS.has(name),
			)
		)
			installers.set(
				hostInstallerSymbol(id),
				exports.some((name) => HTTP_CLIENT_EXPORTS.has(name))
					? HTTP_WITHOUT_WEBSOCKET_INSTALLER
					: HTTP_SERVER_INSTALLER,
			);
		else if (
			id === "node:zlib" &&
			exports.every((name) => ZLIB_DECODER_EXPORTS.has(name))
		)
			installers.set(hostInstallerSymbol(id), ZLIB_DECODERS_INSTALLER);
		else if (
			id === "node:zlib" &&
			exports.every(
				(name) => ZLIB_DECODER_EXPORTS.has(name) || ZLIB_ZSTD_DECODER_EXPORTS.has(name),
			)
		)
			installers.set(hostInstallerSymbol(id), ZLIB_ZSTD_DECODERS_INSTALLER);
		else if (
			id === "node:zlib" &&
			exports.every(
				(name) =>
					HOST_MODULES.get(id)!.named.includes(name) && !ZLIB_ZSTD_EXPORTS.has(name),
			)
		)
			installers.set(hostInstallerSymbol(id), ZLIB_WITHOUT_ZSTD_INSTALLER);
		else if (id === "node:fs" && exports.every((name) => name === "readFileSync"))
			installers.set(hostInstallerSymbol(id), NODE_FS_READ_FILE_INSTALLER);
		else if (
			id === "node:fs" &&
			exports.some((name) => FS_READ_STREAM_EXPORTS.has(name)) &&
			exports.every(
				(name) =>
					HOST_MODULES.get(id)!.named.includes(name) && !FS_OTHER_EXPORTS.has(name),
			)
		)
			installers.set(hostInstallerSymbol(id), NODE_FS_READ_STREAM_INSTALLER);
	}
	return { installers, selections };
}

function slotFreeHostInstallers(
	program: CoreFrontendContext,
	cryptoInstaller: string | undefined,
): Array<string> {
	return [program.hostProcess, program.hostBuffer, ...program.hostGlobals]
		.flatMap((host) =>
			host?.retained === true
				? [
						(host.installer === CRYPTO_INSTALLER_SYMBOL ? cryptoInstaller : undefined) ??
							host.installer,
					]
				: [],
		)
		.concat(program.nodeModuleInstaller ?? []);
}

/** Source-module cells can be supplied by an earlier image, including its private bindings. */
function sourceBuiltinState(
	program: CoreFrontendContext,
	modules: ReadonlySet<string>,
): Array<CoreSourceBuiltinCell> {
	const state = new Map<number, CoreSourceBuiltinCell>();
	const add = (
		module: string,
		kind: CoreSourceBuiltinCell["kind"],
		name: string,
		slot: number,
	) => {
		if (!state.has(slot)) state.set(slot, { module, kind, name, slot });
	};
	for (const file of program.semantic.files) {
		if (!modules.has(file.path) || file.type !== "module" || file.commonjs) continue;
		for (const [scopeIndex, scope] of file.scopes.entries()) {
			for (const binding of scope.bindings) {
				const location = program.bindingToStorage.get(binding);
				if (location?.type === "global")
					add(file.path, "binding", `${scopeIndex}:${binding.name}`, location.index);
			}
		}
		const defaultBinding = program.moduleDefaultBinding.get(file.path);
		const defaultLocation =
			defaultBinding === undefined
				? undefined
				: program.bindingToStorage.get(defaultBinding);
		if (defaultLocation?.type === "global")
			add(file.path, "default", "", defaultLocation.index);
		let namespace = program.moduleNamespaceSlot.get(file.path);
		if (namespace === undefined) {
			namespace = program.nextGlobalIndex++;
			program.moduleNamespaceSlot.set(file.path, namespace);
		}
		add(file.path, "namespace", "", namespace);
		add(
			file.path,
			"instantiated",
			"",
			getDynamicModuleStatusSlot(program, `\0instantiated:${file.path}`),
		);
		add(file.path, "status", "", getDynamicModuleStatusSlot(program, file.path));
		add(file.path, "error", "", getModuleEvaluationErrorSlot(program, file.path));
		add(file.path, "record", "", getModuleEvaluationRecordSlot(program, file.path));
	}
	// Hosts with and without Intl must serialize provider cells in the same order.
	return [...state.values()].sort((left, right) => {
		if (left.module !== right.module) return left.module < right.module ? -1 : 1;
		if (left.kind !== right.kind) return left.kind < right.kind ? -1 : 1;
		return left.name < right.name ? -1 : left.name > right.name ? 1 : 0;
	});
}

// Global names whose global-object properties are non-writable and non-configurable data.
const IMMUTABLE_GLOBAL_VALUES = new Set(["undefined", "NaN", "Infinity"]);

/**
 * Module-scope bindings that a module initializes before it can run user code.
 *
 * Linking a module graph creates the function declarations of all its modules before
 * any of them evaluates, so those read initialized even inside an import cycle.
 * Outside a cycle a module evaluates after its dependencies and before its
 * importers, so before its own body runs no code holds one of its functions. Until
 * that body first runs user code it can neither call nor publish one, so every
 * function except a writer of the binding reads it initialized. A TDZ error in this
 * prefix aborts the module, after which none of its functions run at all.
 */
function coreInitializedModuleGlobalSlots(program: CoreFrontendContext): Array<number> {
	if (program.evalDirect) return [];
	const graph = program.semantic.graph;
	const cyclic = new Set(graph?.cycles.flat());
	const slots = new Set<number>();
	for (const file of program.semantic.files) {
		if (
			file.type !== "module" ||
			file.commonjs ||
			// Pruning an unused platform module also removes its declarations' stores.
			graph?.modules.get(file.path)?.platform?.evaluation === "side-effect-free"
		)
			continue;
		const prefix =
			cyclic.has(file.path) || (program.cjsImports.get(file.path)?.length ?? 0) > 0
				? moduleFunctionDeclarations(file)
				: moduleInitializationPrefix(
						file,
						program.facts.world.primordialPolicy === "locked",
					);
		for (const binding of prefix) {
			const location = program.bindingToStorage.get(binding);
			if (location?.type === "global") slots.add(location.index);
		}
	}
	return [...slots].sort((left, right) => left - right);
}

/**
 * Lexical bindings of each ES module that importers reach only after it evaluated.
 *
 * A function can read another module's binding only through an import, so its
 * module transitively imports the owner. Outside an import cycle the owner finishes
 * evaluating before any such importer starts, and no function of an importer is
 * reachable earlier. Deferred, dynamic and CommonJS edges keep that order out of
 * reach, as do the owners the initialization prefix also leaves out.
 */
function coreImportedModuleBindings(
	program: CoreFrontendContext,
): Array<CoreImportedModuleBindings> {
	const graph = program.semantic.graph;
	if (program.evalDirect || graph === undefined) return [];
	const cyclic = new Set(graph.cycles.flat());
	const directImporters = new Map<string, Array<string>>();
	for (const [path, record] of graph.modules) {
		for (const dependency of record.dependencies) {
			if (
				(dependency.kind !== "import" && dependency.kind !== "export") ||
				dependency.resolvedPath === null
			)
				continue;
			const importers = directImporters.get(dependency.resolvedPath) ?? [];
			importers.push(path);
			directImporters.set(dependency.resolvedPath, importers);
		}
	}
	const entry = program.filesByPath.get(graph.entry);
	const exceptionalOwners = new Set(
		entry === undefined
			? []
			: moduleEvaluationDependencies(program, entry)
					.filter(
						(file) =>
							cyclic.has(file.path) ||
							(program.cjsImports.get(file.path)?.length ?? 0) > 0,
					)
					.map((file) => file.path),
	);
	const entryReaders =
		entry !== undefined && exceptionalOwners.size > 0
			? completedDependencyReaders(program, graph, entry)
			: [];
	const result: Array<CoreImportedModuleBindings> = [];
	for (const file of program.semantic.files) {
		if (
			file.type !== "module" ||
			file.commonjs ||
			graph.modules.get(file.path)?.platform?.evaluation === "side-effect-free"
		)
			continue;
		const importers = new Set<string>();
		const ordered =
			!cyclic.has(file.path) && (program.cjsImports.get(file.path)?.length ?? 0) === 0;
		const work = ordered ? [file.path] : [];
		for (let path = work.pop(); path !== undefined; path = work.pop()) {
			for (const importer of directImporters.get(path) ?? []) {
				if (importer === file.path || importers.has(importer)) continue;
				importers.add(importer);
				work.push(importer);
			}
		}
		const readerFunctions = exceptionalOwners.has(file.path) ? entryReaders : [];
		if (importers.size === 0 && readerFunctions.length === 0) continue;
		const exported = ordered
			? undefined
			: new Set(program.moduleNamespaces.get(file.path)?.map((entry) => entry.exporter));
		const slots = new Set<number>();
		for (const [node, binding] of file.nodeToBinding) {
			if (
				binding.declarationNode !== node ||
				(exported !== undefined && !exported.has(binding)) ||
				binding.imported === true ||
				binding.kind === "var"
			)
				continue;
			const location = program.bindingToStorage.get(binding);
			if (location?.type === "global") slots.add(location.index);
		}
		if (slots.size > 0)
			result.push({
				slots: [...slots].sort((left, right) => left - right),
				importers: [...importers].sort(),
				...(readerFunctions.length > 0 ? { readerFunctions } : {}),
			});
	}
	return result;
}

/** Entry functions reachable only after their eager synchronous dependencies returned. */
function completedDependencyReaders(
	program: CoreFrontendContext,
	graph: ModuleGraph,
	entry: SemanticFile,
): Array<number> {
	const evaluator = program.moduleEvaluationBodies.get(entry.path);
	if (
		evaluator === undefined ||
		program.facts.closure.sourceClosure.kind !== "known" ||
		(program.moduleNamespaces.get(entry.path)?.length ?? 0) > 0 ||
		program.moduleEvaluationPlan.asynchronous.has(entry.path) ||
		graph.dynamicImportCandidates?.includes(entry.path) ||
		[...graph.modules.values()].some((record) =>
			record.dependencies.some((edge) => edge.resolvedPath === entry.path),
		)
	)
		return [];
	// Without an incoming edge the entry cannot reenter an evaluating dependency.
	// Its instantiation wrapper executes earlier and must retain the TDZ checks.
	const readers = [evaluator];
	traverseEstree(entry.ast, (node) => {
		const fn = program.nodeToFunctionCache.get(node);
		if (fn !== undefined) readers.push(fn.fnIndex);
	});
	return readers;
}

/**
 * Top-level `var` bindings of ES modules outside the initialization prefix. Only
 * their module stores them, but anything may read one as `undefined` first.
 */
function coreModuleVarGlobalSlots(
	program: CoreFrontendContext,
	initializedSlots: ReadonlyArray<number>,
): Array<number> {
	if (program.evalDirect) return [];
	const initialized = new Set(initializedSlots);
	const slots = new Set<number>();
	for (const file of program.semantic.files) {
		if (file.type !== "module" || file.commonjs) continue;
		for (const statement of file.ast.body) {
			const declaration =
				statement.type === "ExportNamedDeclaration" ? statement.declaration : statement;
			if (declaration?.type !== "VariableDeclaration" || declaration.kind !== "var")
				continue;
			for (const declarator of declaration.declarations) {
				if (declarator.id.type !== "Identifier") continue;
				const binding = file.nodeToBinding.get(declarator.id);
				const location =
					binding === undefined ? undefined : program.bindingToStorage.get(binding);
				if (location?.type === "global" && !initialized.has(location.index))
					slots.add(location.index);
			}
		}
	}
	return [...slots].sort((left, right) => left - right);
}

/** A module's top-level function declarations, which module instantiation initializes. */
function moduleFunctionDeclarations(file: SemanticFile): Set<Binding> {
	const declarations = new Set<Binding>();
	for (const statement of file.ast.body) {
		const declaration =
			statement.type === "ExportNamedDeclaration" ||
			statement.type === "ExportDefaultDeclaration"
				? statement.declaration
				: statement;
		if (declaration?.type !== "FunctionDeclaration" || declaration.id === null) continue;
		const binding = file.nodeToBinding.get(declaration.id);
		if (binding !== undefined) declarations.add(binding);
	}
	return declarations;
}

/** Bindings initialized by module instantiation or before the first possible user-code call. */
function moduleInitializationPrefix(
	file: SemanticFile,
	lockedPrimordials: boolean,
): ReadonlySet<Binding> {
	const initialized = moduleFunctionDeclarations(file);
	const primitives = new Set<Binding>();
	const classes = new Set<Binding>();
	const readable = (node: ESTree.Identifier): boolean => {
		const binding = file.nodeToBinding.get(node);
		return binding === undefined || binding.undeclared === true
			? IMMUTABLE_GLOBAL_VALUES.has(node.name)
			: true;
	};
	// Primitive operands keep ToPrimitive and ToNumeric from reaching user methods.
	const primitive = (node: ESTree.Node): boolean => {
		switch (node.type) {
			case "Literal":
				return !("regex" in node && node.regex !== undefined);
			case "TemplateLiteral":
				return node.expressions.every(primitive);
			case "Identifier": {
				const binding = file.nodeToBinding.get(node);
				return binding === undefined || binding.undeclared === true
					? IMMUTABLE_GLOBAL_VALUES.has(node.name)
					: primitives.has(binding);
			}
			case "UnaryExpression":
				return node.operator !== "delete" && primitive(node.argument);
			case "BinaryExpression":
				return (
					node.operator !== "in" &&
					node.operator !== "instanceof" &&
					primitive(node.left) &&
					primitive(node.right)
				);
			case "LogicalExpression":
				return primitive(node.left) && primitive(node.right);
			case "ConditionalExpression":
				return safe(node.test) && primitive(node.consequent) && primitive(node.alternate);
			default:
				return false;
		}
	};
	const global = (node: ESTree.Node, name: string): boolean => {
		if (node.type !== "Identifier" || node.name !== name) return false;
		const binding = file.nodeToBinding.get(node);
		return binding === undefined || binding.undeclared === true;
	};
	const safeElements = (node: ESTree.Node, entries: boolean): boolean =>
		node.type === "ArrayExpression" &&
		node.elements.every(
			(element) =>
				element !== null &&
				element.type !== "SpreadElement" &&
				(entries ? safeElements(element, false) : safe(element)),
		);
	// Locked collection constructors iterate an array literal through the intrinsic
	// iterator and read Map entries as own array elements, so they call no user code.
	const intrinsicConstruction = (node: ESTree.NewExpression): boolean => {
		const entries = global(node.callee, "Map") || global(node.callee, "WeakMap");
		return (
			(entries || global(node.callee, "Set") || global(node.callee, "WeakSet")) &&
			(node.arguments.length === 0 ||
				(node.arguments.length === 1 && safeElements(node.arguments[0]!, entries)))
		);
	};
	const intrinsicFreeze = (node: ESTree.CallExpression): boolean => {
		const callee = node.callee as ESTree.Node;
		const [argument] = node.arguments;
		return (
			callee.type === "MemberExpression" &&
			!callee.computed &&
			callee.optional !== true &&
			global(callee.object, "Object") &&
			callee.property.type === "Identifier" &&
			callee.property.name === "freeze" &&
			node.arguments.length === 1 &&
			(argument?.type === "ObjectExpression" || argument?.type === "ArrayExpression") &&
			safe(argument)
		);
	};
	const safe = (node: ESTree.Node): boolean => {
		if (primitive(node)) return true;
		switch (node.type) {
			case "NewExpression":
				return lockedPrimordials && intrinsicConstruction(node);
			case "CallExpression":
				return lockedPrimordials && !node.optional && intrinsicFreeze(node);
			case "Literal":
			case "ArrowFunctionExpression":
			case "FunctionExpression":
				return true;
			case "Identifier":
				return readable(node);
			case "ClassExpression":
				return safeClass(node);
			case "ArrayExpression":
				return node.elements.every(
					(element) =>
						element === null || (element.type !== "SpreadElement" && safe(element)),
				);
			case "ObjectExpression":
				return node.properties.every(
					(property) =>
						property.type === "Property" &&
						(!property.computed || primitive(property.key)) &&
						safe(property.value),
				);
			// ToBoolean, typeof, and strict equality never call user code.
			case "UnaryExpression":
				return (
					(node.operator === "!" ||
						node.operator === "typeof" ||
						node.operator === "void") &&
					safe(node.argument)
				);
			case "BinaryExpression":
				return (
					(node.operator === "===" || node.operator === "!==") &&
					safe(node.left) &&
					safe(node.right)
				);
			case "LogicalExpression":
				return safe(node.left) && safe(node.right);
			case "ConditionalExpression":
				return safe(node.test) && safe(node.consequent) && safe(node.alternate);
			case "SequenceExpression":
				return node.expressions.every(safe);
			default:
				return false;
		}
	};
	const prefixClass = (node: ESTree.Identifier): boolean => {
		const binding = file.nodeToBinding.get(node);
		return binding !== undefined && classes.has(binding);
	};
	// Defining methods and instance fields runs no code; static initializers do.
	const safeClass = (node: ESTree.ClassDeclaration | ESTree.ClassExpression): boolean =>
		(node.decorators?.length ?? 0) === 0 &&
		(node.superClass === null ||
			(node.superClass.type === "Identifier" && prefixClass(node.superClass))) &&
		node.body.body.every((element) => {
			switch (element.type) {
				case "MethodDefinition":
					return (
						(element.decorators?.length ?? 0) === 0 &&
						(!element.computed || element.key === null || primitive(element.key))
					);
				case "PropertyDefinition":
				case "AccessorProperty":
					return (
						(element.decorators?.length ?? 0) === 0 &&
						(!element.computed || primitive(element.key)) &&
						(!element.static ||
							(element.value ?? null) === null ||
							safe(element.value as ESTree.Node))
					);
				default:
					return false;
			}
		});
	for (const statement of file.ast.body) {
		const node =
			statement.type === "ExportNamedDeclaration"
				? (statement.declaration ?? statement)
				: statement;
		switch (node.type) {
			case "ImportDeclaration":
			case "ExportAllDeclaration":
			case "ExportNamedDeclaration":
			case "FunctionDeclaration":
			case "EmptyStatement":
				continue;
			case "ExportDefaultDeclaration":
				if (node.declaration.type === "FunctionDeclaration") continue;
				return initialized;
			case "ExpressionStatement":
				if (node.directive !== undefined) continue;
				return initialized;
			case "VariableDeclaration":
				if (node.kind !== "var" && node.kind !== "let" && node.kind !== "const")
					return initialized;
				for (const declarator of node.declarations) {
					const init = declarator.init ?? null;
					if (declarator.id.type !== "Identifier" || (init !== null && !safe(init)))
						return initialized;
					const binding = file.nodeToBinding.get(declarator.id);
					if (binding === undefined) continue;
					initialized.add(binding);
					if (init === null || primitive(init)) primitives.add(binding);
				}
				continue;
			case "ClassDeclaration": {
				if (!safeClass(node)) return initialized;
				const binding = node.id === null ? undefined : file.nodeToBinding.get(node.id);
				if (binding === undefined) return initialized;
				initialized.add(binding);
				classes.add(binding);
				continue;
			}
			default:
				return initialized;
		}
	}
	return initialized;
}

/**
 * Captured bindings that each function can only read initialized.
 *
 * A closure is created when control reaches it, after every earlier statement of
 * the enclosing statement lists completed, so the lexical bindings those statements
 * declare are initialized in the activation it captures. Hoisted declarations are
 * created at their list's entry, and switch cases can be entered past a
 * declaration, so neither gains the bindings of their own list.
 */
function coreInitializedLexicalReads(program: CoreFrontendContext): {
	initializedCapturedReads: Array<CoreInitializedCapturedRead>;
	initializedModuleBindingReads: Array<CoreInitializedModuleBindingReads>;
} {
	const reads: Array<CoreInitializedCapturedRead> = [];
	const moduleReads: Array<CoreInitializedModuleBindingReads> = [];
	const cyclic = new Set(program.semantic.graph?.cycles.flat());
	for (const file of program.semantic.files) {
		// Only references reach a hoisted declaration of a function body, a CommonJS module
		// or an ES module outside import cycles; a script's are also global properties.
		const reachable =
			!program.evalDirect && (file.strict || !file.scopes.some((scope) => scope.dynamic));
		const programReach =
			reachable &&
			!file.hasDirectEval.has(file.ast) &&
			(file.commonjs === true ||
				(file.type === "module" &&
					!cyclic.has(file.path) &&
					program.semantic.graph?.modules.get(file.path)?.platform?.evaluation !==
						"side-effect-free" &&
					(program.cjsImports.get(file.path)?.length ?? 0) === 0));
		// Top-level lexical bindings stored in global slots, in declaration order.
		const topLevelOrder = new Map<Binding, number>();
		const topLevelSlots: Array<number> = [];
		const functionPrefixes: Array<{ function: number; count: number }> = [];
		const declared = (node: ESTree.Node | null | undefined): Array<Binding> => {
			if (node === null || node === undefined) return [];
			const declaration =
				node.type === "ExportNamedDeclaration" ? (node.declaration ?? undefined) : node;
			if (declaration === undefined) return [];
			if (declaration.type === "ClassDeclaration") return declaredIn(declaration.id);
			if (
				declaration.type === "VariableDeclaration" &&
				(declaration.kind === "let" || declaration.kind === "const")
			)
				return declaration.declarations.flatMap((declarator) =>
					declaredIn(declarator.id),
				);
			return [];
		};
		const declaredIn = (pattern: ESTree.Node | null): Array<Binding> => {
			const bindings: Array<Binding> = [];
			traverseEstree(pattern, (node) => {
				if (FUNCTION_UNIT_NODE_TYPES.has(node.type)) return ESTREE_SKIP;
				if (node.type !== "Identifier") return;
				const binding = file.nodeToBinding.get(node);
				if (binding?.declarationNode === node) bindings.push(binding);
			});
			return bindings;
		};
		const including = (
			initialized: ReadonlySet<Binding>,
			bindings: ReadonlyArray<Binding>,
		): ReadonlySet<Binding> =>
			bindings.length === 0 ? initialized : new Set([...initialized, ...bindings]);
		const hoisted = (statement: ESTree.Node): ESTree.FunctionDeclaration | undefined => {
			const declaration =
				statement.type === "ExportNamedDeclaration" ||
				statement.type === "ExportDefaultDeclaration"
					? statement.declaration
					: statement;
			return declaration?.type === "FunctionDeclaration" ? declaration : undefined;
		};
		const visitFunction = (
			node:
				| ESTree.FunctionDeclaration
				| ESTree.FunctionExpression
				| ESTree.ArrowFunctionExpression,
			initialized: ReadonlySet<Binding>,
		): void => {
			const functionIndex = program.nodeToFunctionCache.get(node)?.fnIndex;
			if (functionIndex !== undefined) {
				let topLevel = 0;
				for (const binding of initialized) {
					if (topLevelOrder.has(binding)) topLevel++;
					const location = program.bindingToStorage.get(binding);
					if (location?.type === "captured")
						reads.push({
							function: functionIndex,
							owner: location.functionIndex,
							index: location.index,
						});
				}
				if (topLevel > 0)
					functionPrefixes.push({ function: functionIndex, count: topLevel });
			}
			visit(node.params, initialized);
			if (node.body?.type === "BlockStatement")
				visitList(
					node.body.body,
					initialized,
					true,
					reachable && !file.hasDirectEval.has(node),
				);
			else visit(node.body, initialized);
		};
		// The top-level statement of a list that holds a node, by source position.
		const statementAt = (
			statements: ReadonlyArray<ESTree.Node>,
			node: ESTree.Node,
		): number | undefined => {
			const at = node.loc?.start;
			if (at === undefined) return undefined;
			const before = (left: ESTree.Position, right: ESTree.Position) =>
				left.line < right.line ||
				(left.line === right.line && left.column < right.column);
			let low = 0;
			let high = statements.length - 1;
			let found = -1;
			while (low <= high) {
				const middle = (low + high) >> 1;
				const start = statements[middle]!.loc?.start;
				if (start === undefined) return undefined;
				if (before(at, start)) high = middle - 1;
				else {
					found = middle;
					low = middle + 1;
				}
			}
			const end = found < 0 ? undefined : statements[found]!.loc?.end;
			return end !== undefined && before(at, end) ? found : undefined;
		};
		// A hoisted declaration exists from its list's entry but runs only once control
		// reaches a reference to it: a later statement that names it, or another hoisted
		// declaration that names it and can run by then.
		const hoistedRunStarts = (
			statements: ReadonlyArray<ESTree.Node>,
		): Map<number, number> => {
			const exportedAfterEvaluation =
				statements === file.ast.body && file.type === "module" && file.commonjs !== true;
			const owners = new Map<Binding, number>();
			const starts = new Map<number, number>();
			for (const [index, statement] of statements.entries()) {
				const id = hoisted(statement)?.id;
				if (id === undefined) continue;
				starts.set(index, statements.length);
				const binding = id === null ? undefined : file.nodeToBinding.get(id);
				if (binding !== undefined) owners.set(binding, index);
			}
			const callers = new Map<number, Array<number>>();
			for (const index of starts.keys()) {
				const id = hoisted(statements[index]!)!.id;
				const binding = id === null ? undefined : file.nodeToBinding.get(id);
				// A replaced duplicate or a nameless declaration keeps the list's entry.
				if (binding === undefined || owners.get(binding) !== index) {
					starts.set(index, 0);
					continue;
				}
				for (const usage of binding.usageNodes) {
					// Positions of another file's nodes say nothing about this list. An importer
					// reaches an ES module's export only after the module evaluated.
					if (file.nodeToBinding.get(usage) !== binding) {
						if (exportedAfterEvaluation) continue;
						starts.set(index, 0);
						break;
					}
					const at = statementAt(statements, usage);
					if (at === undefined) {
						starts.set(index, 0);
						break;
					}
					if (at === index) continue;
					if (starts.has(at)) callers.set(at, [...(callers.get(at) ?? []), index]);
					else starts.set(index, Math.min(starts.get(index)!, at));
				}
			}
			for (let changed = true; changed;) {
				changed = false;
				for (const [caller, callees] of callers)
					for (const callee of callees)
						if (starts.get(caller)! < starts.get(callee)!) {
							starts.set(callee, starts.get(caller)!);
							changed = true;
						}
			}
			return starts;
		};
		const visitList = (
			statements: ReadonlyArray<ESTree.Node>,
			entry: ReadonlySet<Binding>,
			ordered: boolean,
			hoistedReach = false,
		): void => {
			const declaredBy = statements.map((statement) =>
				ordered && hoisted(statement) === undefined ? declared(statement) : [],
			);
			if (statements === file.ast.body)
				for (const binding of declaredBy.flat()) {
					const location = program.bindingToStorage.get(binding);
					if (location?.type !== "global" || topLevelOrder.has(binding)) continue;
					topLevelOrder.set(binding, topLevelSlots.length);
					topLevelSlots.push(location.index);
				}
			const starts = hoistedReach
				? hoistedRunStarts(statements)
				: new Map<number, number>();
			const startingAt = new Map<number, Array<number>>();
			for (const [index, statement] of statements.entries())
				if (hoisted(statement) !== undefined) {
					const start = starts.get(index) ?? 0;
					startingAt.set(start, [...(startingAt.get(start) ?? []), index]);
				}
			const hoistedEntries = new Map<number, ReadonlySet<Binding>>();
			let prefix = entry;
			for (let index = 0; index <= statements.length; index++) {
				for (const declaration of startingAt.get(index) ?? [])
					hoistedEntries.set(declaration, prefix);
				if (index < statements.length) prefix = including(prefix, declaredBy[index]!);
			}
			for (const [index, statement] of statements.entries()) {
				const declaration = hoisted(statement);
				if (declaration !== undefined)
					visitFunction(declaration, hoistedEntries.get(index)!);
			}
			let initialized = entry;
			for (const [index, statement] of statements.entries()) {
				if (hoisted(statement) !== undefined) continue;
				visit(statement, initialized);
				initialized = including(initialized, declaredBy[index]!);
			}
		};
		const visit = (root: unknown, initialized: ReadonlySet<Binding>): void => {
			traverseEstree(root, (node) => {
				switch (node.type) {
					case "FunctionDeclaration":
					case "FunctionExpression":
					case "ArrowFunctionExpression":
						visitFunction(node, initialized);
						return ESTREE_SKIP;
					case "Program":
						visitList(node.body, initialized, true, programReach);
						return ESTREE_SKIP;
					case "BlockStatement":
					case "StaticBlock":
						visitList(node.body, initialized, true);
						return ESTREE_SKIP;
					case "SwitchStatement":
						visit(node.discriminant, initialized);
						for (const switchCase of node.cases) {
							visit(switchCase.test, initialized);
							visitList(switchCase.consequent, initialized, false);
						}
						return ESTREE_SKIP;
					case "ForStatement": {
						visit(node.init, initialized);
						const body = including(initialized, declared(node.init));
						visit(node.test, body);
						visit(node.update, body);
						visit(node.body, body);
						return ESTREE_SKIP;
					}
					case "ForInStatement":
					case "ForOfStatement":
						visit(node.left, initialized);
						visit(node.right, initialized);
						visit(node.body, including(initialized, declared(node.left)));
						return ESTREE_SKIP;
					case "CatchClause":
						visit(node.param, initialized);
						visit(node.body, including(initialized, declaredIn(node.param)));
						return ESTREE_SKIP;
					default:
						return undefined;
				}
			});
		};
		visit(file.ast, new Set());
		if (functionPrefixes.length > 0)
			moduleReads.push({ slots: topLevelSlots, functions: functionPrefixes });
	}
	return { initializedCapturedReads: reads, initializedModuleBindingReads: moduleReads };
}

/** Global slots of the ES module bindings a closed program declares, imports a namespace into, or exports by default. */
function coreModuleBindingSlots(program: CoreFrontendContext): Array<number> {
	if (
		program.evalDirect ||
		unconfinedDynamicCode(program.facts) ||
		program.facts.closure.sourceClosure.kind !== "known"
	)
		return [];
	const slots = new Set<number>();
	const add = (binding: Binding | undefined) => {
		const location =
			binding === undefined ? undefined : program.bindingToStorage.get(binding);
		if (location?.type === "global") slots.add(location.index);
	};
	for (const file of program.semantic.files) {
		if (file.type !== "module" || file.commonjs) continue;
		// Module-level blocks and class names keep their bindings in global slots too.
		for (const scope of file.scopes)
			for (const binding of scope.bindings)
				if (!binding.imported && !binding.external && !binding.undeclared) add(binding);
		add(program.moduleDefaultBinding.get(file.path));
		for (const { binding } of program.namespaceImports.get(file.path) ?? []) add(binding);
		for (const { binding } of program.cjsImports.get(file.path) ?? []) add(binding);
	}
	return [...slots].sort((left, right) => left - right);
}

function coreModuleLexicalSlots(
	program: CoreFrontendContext,
): Array<{ slot: number; evaluator: number }> {
	if (
		program.evalDirect ||
		unconfinedDynamicCode(program.facts) ||
		program.facts.closure.sourceClosure.kind !== "known"
	)
		return [];
	const exported = new Set(
		[...program.moduleNamespaces.values()].flatMap((entries) =>
			entries.map((entry) => entry.exporter),
		),
	);
	return program.semantic.files.flatMap((file) => {
		const evaluator = program.moduleEvaluationBodies.get(file.path);
		if (file.type !== "module" || file.commonjs || evaluator === undefined) return [];
		return (file.scopes.find((scope) => scope.node === file.ast)?.bindings ?? []).flatMap(
			(binding) => {
				if (
					binding.kind === "var" ||
					binding.imported ||
					binding.external ||
					binding.undeclared ||
					exported.has(binding)
				)
					return [];
				const storage = program.bindingToStorage.get(binding);
				return storage?.type === "global" ? [{ slot: storage.index, evaluator }] : [];
			},
		);
	});
}

/**
 * Compiler-owned cells eligible for the whole-Core single-assignment proof.
 *
 * `const` and a named function expression's own-name binding are source-level
 * immutable candidates. Mutable captured lets require a whole-Core writer proof,
 * so they are published only by the later analysis layer rather than becoming a
 * frontend fact. Imported names are already aliased to their exporting binding.
 */
function coreSingleAssignmentCellCandidates(program: CoreFrontendContext): {
	singleAssignmentGlobalSlots: Array<number>;
	sourceImmutableCapturedSlots: Array<CoreCapturedSlotRef>;
} {
	const globals = new Set<number>();
	const captured = new Map<string, CoreCapturedSlotRef>();
	for (const [binding, location] of program.bindingToStorage) {
		const sourceImmutable =
			binding.kind === "const" || binding.immutableSelfReference === true;
		if (sourceImmutable && location.type === "global") globals.add(location.index);
		else if (sourceImmutable && location.type === "captured") {
			captured.set(`${location.functionIndex}:${location.index}`, {
				owner: location.functionIndex,
				index: location.index,
			});
		}
	}
	return {
		singleAssignmentGlobalSlots: [...globals].sort((left, right) => left - right),
		sourceImmutableCapturedSlots: [...captured.values()].sort(
			(left, right) => left.owner - right.owner || left.index - right.index,
		),
	};
}

function moduleBindingSlot(program: CoreFrontendContext, binding: Binding): number {
	const location = program.bindingToStorage.get(binding);
	if (location?.type === "global") return location.index;
	if (location !== undefined || binding.scopedTo !== "global")
		throw new Error(`module binding '${binding.name}' has no global slot to publish`);
	// An export no code of this image reads or writes still needs a slot to alias.
	const index = program.nextGlobalIndex++;
	program.bindingToStorage.set(binding, { type: "global", index });
	return index;
}

function compareModuleLinks(left: CoreModuleLink, right: CoreModuleLink): number {
	return (
		(left.module < right.module ? -1 : left.module > right.module ? 1 : 0) ||
		(left.kind < right.kind ? -1 : left.kind > right.kind ? 1 : 0) ||
		(left.name < right.name ? -1 : left.name > right.name ? 1 : 0)
	);
}

function coreModuleLinks(program: CoreFrontendContext): CoreModuleLinks | undefined {
	const graph = program.semantic.graph;
	if (graph === undefined) return undefined;
	const exported = program.moduleExports;
	const providers = new Set(graph.sourceBuiltinProviders);
	if (graph.linkSourceBuiltinExports)
		for (const file of graph.evaluationOrder) providers.delete(file);
	const exportedFiles =
		exported === undefined
			? []
			: program.semantic.files.filter(
					(file) =>
						graph.modules.get(file.path)?.external === undefined &&
						!providers.has(file.path) &&
						(exported === "all" || exported.has(file.path)),
				);
	const exports: Array<CoreModuleLink> = [];
	const interfaces: Array<CoreModuleInterface> = [];
	for (const file of exportedFiles) {
		if (file.commonjs) {
			const id = program.cjsModuleId.get(file.path);
			if (id === undefined) continue;
			exports.push({ kind: "cjs", module: file.path, name: "", slot: id });
			interfaces.push({
				module: file.path,
				goal: "cjs",
				exports: program.commonJsExportNames(file.path),
			});
			continue;
		}
		if (file.type !== "module") continue;
		const namespace = program.moduleNamespaces.get(file.path) ?? [];
		interfaces.push({
			module: file.path,
			goal: "module",
			exports: namespace.map(({ name }) => name),
		});
		for (const { name, exporter } of namespace) {
			exports.push({
				kind: "binding",
				module: file.path,
				name,
				slot: moduleBindingSlot(program, exporter),
			});
		}
		const namespaceSlot = program.moduleNamespaceSlot.get(file.path);
		if (namespaceSlot !== undefined)
			exports.push({
				kind: "namespace",
				module: file.path,
				name: "",
				slot: namespaceSlot,
			});
	}
	const imports: Array<CoreModuleLink> = [];
	for (const [binding, location] of program.bindingToStorage) {
		if (binding.external === undefined || location.type !== "global") continue;
		imports.push({
			kind: "binding",
			module: binding.external.module,
			name: binding.external.name,
			slot: location.index,
		});
	}
	for (const [modulePath, slot] of program.moduleNamespaceSlot) {
		if (graph.modules.get(modulePath)?.external !== undefined)
			imports.push({ kind: "namespace", module: modulePath, name: "", slot });
	}
	for (const [modulePath, id] of program.cjsModuleId) {
		if (graph.modules.get(modulePath)?.external !== undefined)
			imports.push({ kind: "cjs", module: modulePath, name: "", slot: id });
	}
	if (program.packageRoot !== undefined) {
		const { lowering, slots } = program.packageRoot;
		for (const [name, slot] of slots)
			imports.push({ kind: "binding", module: lowering.module, name, slot });
	}
	// A side-effect import still needs its owning image to publish the module identity.
	if (imports.length === 0 && exports.length === 0 && interfaces.length === 0)
		return undefined;
	return {
		imports: imports.sort(compareModuleLinks),
		exports: exports.sort(compareModuleLinks),
		interfaces: interfaces.sort((left, right) =>
			left.module < right.module ? -1 : left.module > right.module ? 1 : 0,
		),
	};
}

function coreHostInstallCandidates(
	program: CoreFrontendContext,
): Array<CoreHostInstallCandidate> {
	const candidates = new Map<
		string,
		Array<CoreHostInstallCandidate["exports"][number]>
	>();
	for (const hostModule of program.hostModules) {
		const entries = candidates.get(hostModule.installer) ?? [];
		for (const { name, binding, constant, data, direct } of hostModule.exports) {
			const location = program.bindingToStorage.get(binding);
			if (location?.type === "global") {
				entries.push({
					name,
					slot: location.index,
					...(constant === undefined ? {} : { constant }),
					...(data === undefined ? {} : { data }),
					...(direct === undefined ? {} : { direct }),
				});
				if (constant !== undefined) {
					const pending = [constant];
					while (pending.length > 0) {
						const value = pending.pop()!;
						getOrCreateStringConstant(program, typeof value);
						if (typeof value === "string") getOrCreateStringConstant(program, value);
						else if (value !== null && typeof value === "object")
							pending.push(...Object.values(value));
					}
				}
			}
		}
		if (entries.length > 0) candidates.set(hostModule.installer, entries);
	}
	return [...candidates].map(([installer, entries]) => ({
		installer,
		exports: entries,
	}));
}

function registerCoreFunction(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	node?: ESTree.Node,
	role?: string,
): void {
	if (fn.functionIndex !== program.nextFunctionIndex) {
		throw new Error(
			`Core function ${fn.functionIndex} is out of sequence; expected ${program.nextFunctionIndex}`,
		);
	}
	if (node !== undefined && program.recordLowering !== undefined)
		program.recordLowering.functions.set(
			fn.functionIndex,
			program.sourceOrigins!.recordOrigin(fn.semanticFile, node, role),
		);
	initializeDirectCoreFunction(program.core, fn);
	program.nextFunctionIndex++;
}

function compileMergedModuleInit(
	program: CoreFrontendContext,
	evaluationOrder: Array<string>,
) {
	const fileByPath = program.filesByPath;

	// Nested functions are traced lazily and would otherwise try to compile a
	// separate per-file init; mark every module compiled up front since the
	// merged init already covers every module's top-level.
	for (const modulePath of evaluationOrder) {
		if (
			program.semantic.graph?.modules.get(modulePath)?.platform?.evaluation !==
			"side-effect-free"
		)
			program.compiledModuleInitForPaths.set(modulePath, null);
	}

	const fn: CoreFrontendFunction = {
		// Switched to each module in turn so identifier resolution uses the right
		// file's bindings while compiling that module's segment.
		semanticFile: program.semantic.files[0]!,
		functionIndex: program.nextFunctionIndex,
		nameStringIndex: getOrCreateStringConstant(program, ""),
		blocks: [],
		isAsync: evaluationOrder.some((path) => {
			const file = fileByPath.get(path);
			return file !== undefined && !file.commonjs && hasTopLevelAwait(file.ast);
		}),

		parameterCount: 0,
		length: 0,
		nextCoreVariable: 0,
		nextLocalIndex: 0,
		nextCapturedIndex: 0,
	};
	registerCoreFunction(program, fn);

	let tail: CoreFrontendBlock | null = null;

	// Pure-data CommonJS modules are built once up front, before any module body.
	if (program.cjsEagerSlot.size > 0) {
		const eagerBlock: CoreFrontendBlock = { emitter: unboundCoreEmitter };
		fn.blocks.push(eagerBlock);
		emitCjsEagerInits(program, fn, { block: eagerBlock });
		tail = eagerBlock;
	}
	if (program.cjsHostSlot.size > 0) {
		const hostBlock: CoreFrontendBlock = { emitter: unboundCoreEmitter };
		fn.blocks.push(hostBlock);
		if (tail) {
			tail.emitter.emit({ type: "jump", blocks: [fn.blocks.length - 1] });
		}
		emitCommonJsHostInits(program, fn, { block: hostBlock });
		tail = hostBlock;
	}
	if (
		[...program.namespaceImports.values()].some((imports) =>
			imports.some((entry) => entry.deferred),
		)
	) {
		const deferredNamespaceBlock: CoreFrontendBlock = {
			emitter: unboundCoreEmitter,
		};
		const blockIndex = fn.blocks.push(deferredNamespaceBlock) - 1;
		if (tail) tail.emitter.emit({ type: "jump", blocks: [blockIndex] });
		emitDeferredModuleNamespaceInits(program, fn, deferredNamespaceBlock);
		tail = deferredNamespaceBlock;
	}

	for (const modulePath of evaluationOrder) {
		const file = fileByPath.get(modulePath);
		if (!file) {
			continue;
		}
		// CommonJS modules are wrappers run lazily through require, not inlined
		// into the eager ESM init.
		if (file.commonjs) {
			continue;
		}
		fn.semanticFile = file;
		if (
			program.semantic.graph?.modules.get(modulePath)?.platform?.evaluation ===
			"side-effect-free"
		) {
			const evaluationBlock: CoreFrontendBlock = { emitter: unboundCoreEmitter };
			const blockIndex = fn.blocks.push(evaluationBlock) - 1;
			if (tail) tail.emitter.emit({ type: "jump", blocks: [blockIndex] });
			emitModuleSyncEvaluationCall(program, fn, evaluationBlock, file, false);
			tail = evaluationBlock;
			continue;
		}

		const prologue: CoreFrontendBlock = { emitter: unboundCoreEmitter };
		const prologueIndex = fn.blocks.push(prologue) - 1;
		// Chain the previous module's tail into this module's segment.
		if (tail) {
			tail.emitter.emit({ type: "jump", blocks: [prologueIndex] });
		}

		emitModulePrologue(program, fn, prologue, file);
		emitModuleEvaluationState(program, fn, prologue, file.path, 1);
		// Initialize CommonJS imports (require + property reads) before the body.
		emitCjsImportInits(program, fn, { block: prologue }, file);
		const bodyEntry = compileStatementsToBlock(program, fn, file.ast.body, true);
		prologue.emitter.emit({ type: "jump", blocks: [bodyEntry] });

		tail = fn.blocks[fn.blocks.length - 1]!;
		emitModuleEvaluationState(program, fn, tail, file.path, 2);
	}

	if (program.cjsEsmNamespaceSlot.size > 0) {
		const entryBlock: CoreFrontendBlock = { emitter: unboundCoreEmitter };
		const entryBlockIndex = fn.blocks.push(entryBlock) - 1;
		if (tail) {
			tail.emitter.emit({ type: "jump", blocks: [entryBlockIndex] });
		}
		emitRequiredEsmNamespaceInits(program, fn, entryBlock);
	}

	endFunction(program, fn);
	return fn;
}

/** Materialize each synchronously-required ESM namespace after ESM evaluation. */
function emitRequiredEsmNamespaceInits(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	block: CoreFrontendBlock,
) {
	for (const [modulePath, slot] of program.cjsEsmNamespaceSlot) {
		const namespace = emitRequiredEsmValue(program, fn, block, modulePath);
		block.emitter.emit({ type: "storeGlobal", registers: [namespace], index: slot });
	}
}

/**
 * Compile the top-level statements of a single-module program (or the
 * entrypoint when there is only one module) into its own init function.
 */
function compileFileInit(program: CoreFrontendContext, initFile: SemanticFile) {
	if (initFile.type === "module" && !initFile.commonjs && !program.evalDirect)
		return compileModuleGraphInit(program, initFile);
	if (program.compiledModuleInitForPaths.has(initFile.path)) {
		return program.compiledModuleInitForPaths.get(initFile.path) ?? -1;
	}

	const fn: CoreFrontendFunction = {
		semanticFile: initFile,
		functionIndex: program.nextFunctionIndex,
		nameStringIndex: getOrCreateStringConstant(program, ""),
		blocks: [],
		isAsync: program.moduleEvaluationPlan.asynchronous.has(initFile.path),

		parameterCount: program.evalDirect ? 1 : 0,
		length: 0,
		nextCoreVariable: program.evalDirect ? 1 : 0,
		nextLocalIndex: 0,
		nextCapturedIndex: 0,
		completionRegister: undefined,
		moduleInstantiated: undefined,
	};

	registerCoreFunction(program, fn, initFile.ast, "script-initializer");
	program.compiledModuleInitForPaths.set(initFile.path, fn.functionIndex);
	const inheritedContextBindings = program.evalDirect
		? prepareDirectEvalClassContext(program, fn)
		: [];

	// Eval entry: reserve the completion register up front so body
	// ExpressionStatements can move into it; endFunction returns it.
	if (program.evalCompletion) {
		fn.completionRegister = nextCoreVariable(fn);
	}
	const evaluationDependencies = moduleEvaluationDependencies(program, initFile);

	// A prologue block (TDZ inits + namespace objects) only when needed, so a
	// module with only var/function top-levels compiles exactly as before.
	if (
		initFile.type === "module" ||
		moduleNeedsPrologue(program, initFile) ||
		program.evalDirect ||
		evaluationDependencies.length > 0
	) {
		const prologue: CoreFrontendBlock = { emitter: unboundCoreEmitter };
		fn.blocks.push(prologue);
		const prologueCursor = { block: prologue };
		if (program.evalDirect) {
			prologue.emitter.emit({ type: "loadArgument", registers: [0], index: 0 });
		}
		if (initFile.type === "module") {
			emitModuleGraphInstantiation(program, fn, prologueCursor, initFile);
			fn.moduleInstantiated = true;
		} else if (moduleNeedsPrologue(program, initFile))
			emitModulePrologue(program, fn, prologue, initFile);

		emitCjsImportInits(program, fn, prologueCursor, initFile);
		if (program.evalDirect) {
			const prologueCursor = { block: prologue };
			emitDirectEvalContextBindings(
				program,
				fn,
				prologueCursor,
				inheritedContextBindings,
			);
			emitDirectEvalVarDeclarations(program, fn, prologueCursor, initFile);
			emitLexicalProviderCaptures(program, fn, prologueCursor, initFile.ast, false);
			const bodyEntry = compileStatementsToBlock(program, fn, initFile.ast.body, true);
			prologueCursor.block.emitter.emit({ type: "jump", blocks: [bodyEntry] });
		} else {
			const bodyEntry = compileStatementsToBlock(program, fn, initFile.ast.body, true);
			prologueCursor.block.emitter.emit({ type: "jump", blocks: [bodyEntry] });
		}
	} else {
		compileStatementsToBlock(program, fn, initFile.ast.body, true);
	}

	endFunction(program, fn);

	return fn.functionIndex;
}

function compileModuleGraphInit(
	program: CoreFrontendContext,
	file: SemanticFile,
): number {
	const previous = program.compiledModuleInitForPaths.get(file.path);
	if (previous !== undefined) return previous ?? -1;
	const graph: CoreFrontendFunction = {
		semanticFile: file,
		functionIndex: program.nextFunctionIndex,
		nameStringIndex: getOrCreateStringConstant(program, ""),
		blocks: [],
		parameterCount: 0,
		length: 0,
		nextCoreVariable: 0,
		nextLocalIndex: 0,
		nextCapturedIndex: 0,
	};
	registerCoreFunction(program, graph, file.ast, "module-evaluation-driver");
	program.compiledModuleInitForPaths.set(file.path, graph.functionIndex);
	const block: CoreFrontendBlock = { emitter: unboundCoreEmitter };
	graph.blocks.push(block);
	const cursor = { block };
	emitModuleGraphInstantiation(program, graph, cursor, file);
	for (const dependency of moduleEvaluationDependencies(program, file))
		emitModuleEvaluationCall(
			program,
			graph,
			cursor,
			dependency,
			getModuleEvaluationRecordSlot(program, file.path),
		);
	const body: CoreFrontendFunction = {
		semanticFile: file,
		functionIndex: program.nextFunctionIndex,
		nameStringIndex: getOrCreateStringConstant(program, ""),
		blocks: [],
		isAsync: hasTopLevelAwait(file.ast),
		moduleInstantiated: true,
		parameterCount: 0,
		length: 0,
		nextCoreVariable: 0,
		nextLocalIndex: 0,
		nextCapturedIndex: 0,
	};
	registerCoreFunction(program, body, file.ast, "module-evaluation-body");
	program.moduleEvaluationBodies.set(file.path, body.functionIndex);
	const bodyBlock: CoreFrontendBlock = { emitter: unboundCoreEmitter };
	body.blocks.push(bodyBlock);
	const bodyCursor = { block: bodyBlock };
	emitCjsImportInits(program, body, bodyCursor, file);
	const statements = compileStatementsToBlock(program, body, file.ast.body, true);
	bodyCursor.block.emitter.emit({ type: "jump", blocks: [statements] });
	endFunction(program, body);
	const callable = nextCoreVariable(graph);
	cursor.block.emitter.emit({
		type: "createFunction",
		registers: [callable],
		functionIndex: body.functionIndex,
	});
	emitReturn(program, graph, cursor.block, callable);
	endFunction(program, graph);
	return graph.functionIndex;
}

/**
 * Instantiate the ES module graph `file` roots, from that module's init. The program
 * entry's init is the first code to run, so the entry instantiates inline instead of
 * through a function the optimizer would then inline. An import cycle back to the
 * entry still builds that function, which finds the entry's flag already set.
 */
function emitModuleGraphInstantiation(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	cursor: CoreFrontendCursor,
	file: SemanticFile,
): void {
	if (file.path === program.semantic.entrypointPath)
		emitModuleInstantiation(program, fn, cursor, file);
	else emitModuleInstantiationClosure(program, fn, cursor, file);
}

/**
 * Instantiate `entry` and every ES module it imports before any of them evaluates.
 * Each module has its own instantiation function, which runs once and then
 * instantiates its dependencies, so the graph's instantiation code grows with its
 * modules and edges however many entries, dynamic imports and evaluators reach it.
 */
function emitModuleInstantiationClosure(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	cursor: CoreFrontendCursor,
	entry: SemanticFile,
): void {
	if (entry.commonjs || program.compiledModuleInitForPaths.get(entry.path) === null)
		return;
	const instantiate = nextCoreVariable(fn);
	cursor.block.emitter.emit({
		type: "createFunction",
		registers: [instantiate],
		functionIndex: compileModuleInstantiation(program, entry),
	});
	cursor.block.emitter.emit({
		type: "call",
		registers: [nextCoreVariable(fn), instantiate, compileUndefined(fn, cursor)],
	});
}

function compileModuleInstantiation(
	program: CoreFrontendContext,
	file: SemanticFile,
): number {
	const known = program.moduleInstantiations.get(file.path);
	if (known !== undefined) return known;
	const fn: CoreFrontendFunction = {
		semanticFile: file,
		functionIndex: program.nextFunctionIndex,
		nameStringIndex: getOrCreateStringConstant(program, ""),
		blocks: [],
		parameterCount: 0,
		length: 0,
		nextCoreVariable: 0,
		nextLocalIndex: 0,
		nextCapturedIndex: 0,
	};
	registerCoreFunction(program, fn, file.ast, "module-instantiation");
	// Registered first, so an import cycle calls back into this function.
	program.moduleInstantiations.set(file.path, fn.functionIndex);
	const cursor: CoreFrontendCursor = { block: { emitter: unboundCoreEmitter } };
	fn.blocks.push(cursor.block);
	emitModuleInstantiation(program, fn, cursor, file);
	endFunction(program, fn);
	return fn.functionIndex;
}

/**
 * Instantiate `file` once: its flag, TDZ bindings, namespaces and hoisted
 * functions, then the modules it imports.
 */
function emitModuleInstantiation(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	cursor: CoreFrontendCursor,
	file: SemanticFile,
): void {
	if (file.commonjs || program.compiledModuleInitForPaths.get(file.path) === null) return;
	const slot = getDynamicModuleStatusSlot(program, `\0instantiated:${file.path}`);
	const initialized = nextCoreVariable(fn);
	cursor.block.emitter.emit({
		type: "loadGlobal",
		registers: [initialized],
		index: slot,
	});
	const skip: Extract<CompilerInstruction, { type: "jumpIf" }> = {
		type: "jumpIf",
		registers: [initialized],
		blocks: [-1],
	};
	cursor.block.emitter.emit(skip);
	const initialize = fn.blocks.push({ emitter: unboundCoreEmitter }) - 1;
	cursor.block.emitter.emit({ type: "jump", blocks: [initialize] });
	cursor.block = fn.blocks[initialize]!;
	// Set before the dependencies instantiate, so a cycle back here returns at once.
	const yes = nextCoreVariable(fn);
	cursor.block.emitter.emit({ type: "createBoolean", registers: [yes], value: true });
	cursor.block.emitter.emit({ type: "storeGlobal", registers: [yes], index: slot });
	emitModulePrologue(program, fn, cursor.block, file);
	for (const statement of file.ast.body) {
		if (statement.type === "FunctionDeclaration")
			compileFunctionDeclaration(program, fn, cursor.block, statement);
		else if (
			statement.type === "ExportNamedDeclaration" &&
			statement.declaration?.type === "FunctionDeclaration"
		)
			compileFunctionDeclaration(program, fn, cursor.block, statement.declaration);
		else if (
			statement.type === "ExportDefaultDeclaration" &&
			statement.declaration.type === "FunctionDeclaration"
		)
			compileExportDefault(program, fn, cursor.block, statement);
	}
	for (const dependency of moduleEvaluationDependencies(program, file))
		emitModuleInstantiationClosure(program, fn, cursor, dependency);
	const join = fn.blocks.push({ emitter: unboundCoreEmitter }) - 1;
	cursor.block.emitter.emit({ type: "jump", blocks: [join] });
	skip.blocks[0] = join;
	cursor.block = fn.blocks[join]!;
}

function compileModuleEntry(program: CoreFrontendContext, file: SemanticFile): void {
	if (
		program.entryResultExport !== undefined &&
		program.moduleEvaluationPlan.asynchronous.has(file.path)
	) {
		throw new Error("An entry result export requires synchronous module evaluation");
	}
	const fn: CoreFrontendFunction = {
		semanticFile: file,
		functionIndex: program.nextFunctionIndex,
		nameStringIndex: getOrCreateStringConstant(program, ""),
		blocks: [],
		isAsync: program.moduleEvaluationPlan.asynchronous.has(file.path),
		parameterCount: 0,
		length: 0,
		nextCoreVariable: 0,
		nextLocalIndex: 0,
		nextCapturedIndex: 0,
	};
	registerCoreFunction(program, fn, file.ast, "module-entry");
	const block: CoreFrontendBlock = { emitter: unboundCoreEmitter };
	fn.blocks.push(block);
	const cursor = { block };
	emitCommonJsHostInits(program, fn, cursor);
	emitCjsEagerInits(program, fn, cursor);
	emitDeferredModuleNamespaceInits(program, fn, cursor.block);
	const evaluation = emitModuleEvaluationCall(
		program,
		fn,
		cursor,
		file,
		fn.isAsync ? -1 : -2,
	);
	if (fn.isAsync) compileAwaitIfDefined(program, fn, cursor, evaluation);
	if (program.entryResultExport !== undefined) {
		const exported = program.moduleNamespaces
			.get(file.path)
			?.find((entry) => entry.name === program.entryResultExport);
		if (exported === undefined)
			throw new Error(`Missing entry result export: ${program.entryResultExport}`);
		const result = loadRegisterFromLocation(
			fn,
			cursor.block,
			getOrCreateBindingLocation(program, fn, exported.exporter),
		);
		emitReturn(program, fn, cursor.block, result);
	}
	endFunction(program, fn);
}

function compileAwaitIfDefined(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	cursor: CoreFrontendCursor,
	value: number,
): void {
	const defined = nextCoreVariable(fn);
	cursor.block.emitter.emit({
		type: "binary",
		registers: [defined, value, compileUndefined(fn, cursor)],
		operator: "!==",
	});
	const branch: Extract<CompilerInstruction, { type: "jumpIf" }> = {
		type: "jumpIf",
		registers: [defined],
		blocks: [-1],
	};
	const skip: Extract<CompilerInstruction, { type: "jump" }> = {
		type: "jump",
		blocks: [-1],
	};
	cursor.block.emitter.emit(branch, skip);
	const awaiting = fn.blocks.push({ emitter: unboundCoreEmitter }) - 1;
	branch.blocks[0] = awaiting;
	cursor.block = fn.blocks[awaiting]!;
	compileAwaitRegister(program, fn, cursor, value);
	const done: Extract<CompilerInstruction, { type: "jump" }> = {
		type: "jump",
		blocks: [-1],
	};
	cursor.block.emitter.emit(done);
	const join = fn.blocks.push({ emitter: unboundCoreEmitter }) - 1;
	skip.blocks[0] = join;
	done.blocks[0] = join;
	cursor.block = fn.blocks[join]!;
}

function emitModuleEvaluationCall(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	cursor: CoreFrontendCursor,
	target: SemanticFile,
	parentRecord: number,
): number {
	const index = target.commonjs
		? compileCjsDynamicInitializer(program, target)
		: compileFileInit(program, target);
	const init = index < 0 ? compileUndefined(fn, cursor) : nextCoreVariable(fn);
	if (index >= 0)
		cursor.block.emitter.emit({
			type: "createFunction",
			registers: [init],
			functionIndex: index,
		});
	const callee = nextCoreVariable(fn);
	cursor.block.emitter.emit({
		type: "loadIntrinsic",
		registers: [callee],
		intrinsic: "__evaluateModuleSync",
	});
	const destination = nextCoreVariable(fn);
	cursor.block.emitter.emit({
		type: "call",
		registers: [
			destination,
			callee,
			compileUndefined(fn, cursor),
			init,
			compileGlobalIndex(fn, cursor, getDynamicModuleStatusSlot(program, target.path)),
			compileGlobalIndex(fn, cursor, getModuleEvaluationErrorSlot(program, target.path)),
			compileGlobalIndex(fn, cursor, getModuleEvaluationRecordSlot(program, target.path)),
			compileGlobalIndex(fn, cursor, getModuleEvaluationContextSlot(program)),
			parentRecord < 0
				? compileNumberLiteral(fn, cursor, parentRecord)
				: compileGlobalIndex(fn, cursor, parentRecord),
		],
	});
	return destination;
}

function moduleEvaluationDependencies(
	program: CoreFrontendContext,
	file: SemanticFile,
): Array<SemanticFile> {
	const record = program.semantic.graph?.modules.get(file.path);
	const files = program.filesByPath;
	const seen = new Set<string>();
	const dependencies: Array<SemanticFile> = [];
	for (const dependency of record?.dependencies ?? []) {
		if (
			(dependency.kind !== "import" && dependency.kind !== "export") ||
			dependency.resolvedPath === null ||
			dependency.resolvedPath === file.path ||
			seen.has(dependency.resolvedPath)
		) {
			continue;
		}
		const target = files.get(dependency.resolvedPath);
		if (!target) continue;
		seen.add(dependency.resolvedPath);
		dependencies.push(target);
	}
	return dependencies;
}

function emitModuleSyncEvaluationCall(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	block: CoreFrontendBlock,
	target: SemanticFile,
	throwOnEvaluating: boolean,
): void {
	emitModuleEvaluationCall(program, fn, { block }, target, throwOnEvaluating ? -2 : -3);
}

function emitModuleEvaluationState(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	block: CoreFrontendBlock,
	modulePath: string,
	state: number,
): void {
	const value = nextCoreVariable(fn);
	block.emitter.emit({ type: "createNumber", registers: [value], value: state });
	block.emitter.emit({
		type: "storeGlobal",
		registers: [value],
		index: getDynamicModuleStatusSlot(program, modulePath),
	});
}

/** EvalDeclarationInstantiation for sloppy direct-eval vars not already present. */
function emitDirectEvalVarDeclarations(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	cursor: CoreFrontendCursor,
	file: SemanticFile,
): void {
	if (
		file.strict ||
		program.directEvalContext.varEnvironmentIsGlobal ||
		!program.directEvalPersistentScopeBinding
	) {
		return;
	}
	const existing = new Set(program.directEvalContext.varEnvironmentNames);
	const scope = file.scopes.find((candidate) => candidate.node === file.ast);
	const names = new Set(
		scope?.bindings
			.filter(
				(binding) =>
					binding.kind === "var" &&
					!binding.undeclared &&
					binding.implicit === undefined &&
					!existing.has(binding.name),
			)
			.map((binding) => binding.name) ?? [],
	);
	if (names.size === 0) return;

	const persistent = loadCapturedBinding(
		program,
		fn,
		cursor,
		program.directEvalPersistentScopeBinding,
	);
	for (const name of names) {
		const key = compileStaticString(program, fn, cursor, name);
		const alreadyPersistent = nextCoreVariable(fn);
		cursor.block.emitter.emit({
			type: "binary",
			registers: [alreadyPersistent, key, persistent],
			operator: "in",
		});
		const skip: Extract<CompilerInstruction, { type: "jumpIf" }> = {
			type: "jumpIf",
			registers: [alreadyPersistent],
			blocks: [-1],
		};
		const createJump: Extract<CompilerInstruction, { type: "jump" }> = {
			type: "jump",
			blocks: [-1],
		};
		cursor.block.emitter.emit(skip, createJump);

		const createIndex = fn.blocks.push({ emitter: unboundCoreEmitter }) - 1;
		const createBlock = fn.blocks[createIndex]!;
		const undefinedValue = nextCoreVariable(fn);
		createBlock.emitter.emit({
			type: "createUndefined",
			registers: [undefinedValue],
		});
		storeDirectEvalScopeValue(
			program,
			fn,
			{ block: createBlock },
			persistent,
			name,
			undefinedValue,
		);
		const createJoin: Extract<CompilerInstruction, { type: "jump" }> = {
			type: "jump",
			blocks: [-1],
		};
		createBlock.emitter.emit(createJoin);

		const joinIndex = fn.blocks.push({ emitter: unboundCoreEmitter }) - 1;
		skip.blocks[0] = joinIndex;
		createJump.blocks[0] = createIndex;
		createJoin.blocks[0] = joinIndex;
		cursor.block = fn.blocks[joinIndex]!;
	}
}

interface DirectEvalContextBinding {
	key: string;
	binding: Binding;
}

function prepareDirectEvalClassContext(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
): Array<DirectEvalContextBinding> {
	const inherited = program.directEvalContext;
	const bindings: Array<DirectEvalContextBinding> = [];
	program.directEvalContextObjectBinding = createSyntheticBinding(
		program,
		fn,
		"__eval_scope",
	);
	program.directEvalPersistentScopeBinding = createSyntheticBinding(
		program,
		fn,
		"__eval_persistent",
	);
	bindings.push(
		{ key: directEvalScopeObjectKey(), binding: program.directEvalContextObjectBinding },
		{
			key: directEvalPersistentScopeKey(),
			binding: program.directEvalPersistentScopeBinding,
		},
	);
	program.directEvalVariableScopeBinding = createSyntheticBinding(
		program,
		fn,
		"__eval_variables",
	);
	bindings.push({
		key: directEvalVariableScopeKey(),
		binding: program.directEvalVariableScopeBinding,
	});

	let homeObjectBinding: Binding | undefined;
	if (inherited.allowSuperProperty) {
		homeObjectBinding = createSyntheticBinding(program, fn, "__eval_home");
		bindings.push({ key: directEvalHomeScopeKey(), binding: homeObjectBinding });
	}
	let superBinding: Binding | undefined;
	let superThisStateBinding: Binding | undefined;
	let superNewTargetBinding: Binding | undefined;
	let instanceInitializerBinding: Binding | undefined;
	if (inherited.allowSuperCall) {
		superBinding = createSyntheticBinding(program, fn, "__eval_super");
		superThisStateBinding = createSyntheticBinding(program, fn, "__eval_super_this");
		superNewTargetBinding = createSyntheticBinding(
			program,
			fn,
			"__eval_super_new_target",
		);
		bindings.push(
			{ key: directEvalSuperConstructorScopeKey(), binding: superBinding },
			{ key: directEvalSuperThisStateScopeKey(), binding: superThisStateBinding },
			{ key: directEvalSuperNewTargetScopeKey(), binding: superNewTargetBinding },
		);
		if (inherited.hasInstanceInitializer) {
			instanceInitializerBinding = createSyntheticBinding(
				program,
				fn,
				"__eval_instance_initializer",
			);
			bindings.push({
				key: directEvalInstanceInitializerScopeKey(),
				binding: instanceInitializerBinding,
			});
		}
	}

	const privateNames = new Map<string, SemanticPrivateName>();
	for (let index = 0; index < inherited.privateNames.length; index++) {
		const inheritedName = inherited.privateNames[index]!;
		const makeBinding = (slot: DirectEvalPrivateSlot): Binding => {
			const binding = createSyntheticBinding(
				program,
				fn,
				`__eval_private_${index}_${slot}`,
			);
			bindings.push({ key: directEvalPrivateScopeKey(index, slot), binding });
			return binding;
		};
		const flags = inheritedName.flags;
		privateNames.set(inheritedName.name, {
			static: (flags & DIRECT_EVAL_PRIVATE_STATIC) !== 0,
			brandBinding: makeBinding("brand"),
			fieldBinding: flags & DIRECT_EVAL_PRIVATE_FIELD ? makeBinding("field") : undefined,
			methodBinding:
				flags & DIRECT_EVAL_PRIVATE_METHOD ? makeBinding("method") : undefined,
			getBinding: flags & DIRECT_EVAL_PRIVATE_GETTER ? makeBinding("get") : undefined,
			setBinding: flags & DIRECT_EVAL_PRIVATE_SETTER ? makeBinding("set") : undefined,
		});
	}

	if (homeObjectBinding || superBinding || privateNames.size > 0) {
		fn.classContext = {
			isStatic: false,
			homeObjectBinding,
			superBinding,
			privateNames: privateNames.size > 0 ? privateNames : undefined,
			usesSharedSuperState: inherited.allowSuperCall,
			superThisStateBinding,
			superNewTargetBinding,
			instanceInitializerBinding,
		};
	}
	return bindings;
}

function emitDirectEvalContextBindings(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	cursor: CoreFrontendCursor,
	bindings: Array<DirectEvalContextBinding>,
): void {
	for (const { key, binding } of bindings) {
		let value = 0;
		if (key !== directEvalScopeObjectKey()) {
			const property = compileStaticString(program, fn, cursor, key);
			value = nextCoreVariable(fn);
			cursor.block.emitter.emit({
				type: "loadProperty",
				registers: [value, 0, property],
			});
		}
		storeRegisterAtLocation(
			cursor.block,
			getOrCreateBindingLocation(program, fn, binding),
			value,
		);
	}
}

/**
 * Compile a CommonJS program: every reachable module becomes a wrapper function
 * run lazily through `require`, and a synthetic entry (function 0) kicks the
 * graph off by requiring the entrypoint. Eligible ESM dependencies are
 * evaluated first and exposed to require as stable namespace objects.
 */
function compileCjsProgram(program: CoreFrontendContext, initFile: SemanticFile) {
	assignCjsModuleIds(program);
	classifyPureDataCjsModules(program, initFile);
	classifyCommonJsHostModules(program);
	classifyCommonJsEsmModules(program);
	validateSynchronousCommonJsEsm(program);

	const entryId = program.cjsModuleId.get(initFile.path)!;
	compileCjsEntryDriver(program, entryId);
	const mergedInit =
		program.cjsEsmNamespaceSlot.size > 0
			? compileMergedModuleInit(program, program.semantic.graph!.evaluationOrder)
			: undefined;
	compileCjsWrappers(program, initFile, mergedInit);
}

/** Allocate one stable namespace slot for every ESM target of CommonJS require. */
function classifyCommonJsEsmModules(program: CoreFrontendContext) {
	const graph = program.semantic.graph;
	if (!graph) {
		return;
	}
	for (const record of graph.modules.values()) {
		// An ES module's createRequire edges evaluate their ESM targets lazily instead.
		if (record.goal !== "cjs") {
			continue;
		}
		for (const dependency of record.dependencies) {
			const resolvedPath = dependency.resolvedPath;
			const target = resolvedPath ? graph.modules.get(resolvedPath) : undefined;
			if (
				dependency.kind === "require" &&
				resolvedPath &&
				target?.goal === "module" &&
				!target.host &&
				!program.cjsEsmNamespaceSlot.has(resolvedPath)
			) {
				program.cjsEsmNamespaceSlot.set(resolvedPath, program.nextGlobalIndex++);
			}
		}
	}
}

/** Reject mixed graphs that cannot be evaluated synchronously by scope hoisting. */
function validateSynchronousCommonJsEsm(program: CoreFrontendContext) {
	if (program.cjsEsmNamespaceSlot.size === 0) {
		return;
	}
	const graph = program.semantic.graph!;
	const synchronousGraph = new Set<string>();
	const visit = (modulePath: string) => {
		if (synchronousGraph.has(modulePath)) {
			return;
		}
		synchronousGraph.add(modulePath);
		for (const dependency of graph.modules.get(modulePath)?.dependencies ?? []) {
			if (
				dependency.kind !== "dynamic" &&
				dependency.kind !== "worker" &&
				dependency.resolvedPath
			) {
				visit(dependency.resolvedPath);
			}
		}
	};
	for (const modulePath of program.cjsEsmNamespaceSlot.keys()) {
		visit(modulePath);
	}
	for (const file of program.semantic.files) {
		if (synchronousGraph.has(file.path) && !file.commonjs && hasTopLevelAwait(file.ast)) {
			throw new Error(
				`CommonJS cannot synchronously require an ES module graph with top-level await (${file.path})`,
			);
		}
	}
	for (const cycle of graph.cycles) {
		if (
			cycle.some((modulePath) => {
				const record = graph.modules.get(modulePath);
				return (
					synchronousGraph.has(modulePath) && record?.goal === "module" && !record.host
				);
			})
		) {
			throw new Error(
				`CommonJS cannot synchronously require a cyclic ES module graph (${cycle.join(", ")})`,
			);
		}
	}
}

/** Assign a registry id to every CommonJS module in the graph. */
function assignCjsModuleIds(program: CoreFrontendContext) {
	for (const file of program.semantic.files) {
		if (file.commonjs && !program.cjsModuleId.has(file.path)) {
			program.cjsModuleId.set(file.path, program.cjsModuleId.size);
		}
	}
	// Ids past this image's own modules name CommonJS modules of earlier images; the
	// loader aliases their registry entries to the owning image's.
	for (const [modulePath, record] of program.semantic.graph?.modules ?? []) {
		if (
			record.external !== undefined &&
			record.goal === "cjs" &&
			!program.cjsModuleId.has(modulePath)
		)
			program.cjsModuleId.set(modulePath, program.cjsModuleId.size);
	}
}

/** Give each side-effect-free pure-data CommonJS module an eager exports slot. */
function classifyPureDataCjsModules(program: CoreFrontendContext, entry?: SemanticFile) {
	for (const file of program.semantic.files) {
		if (
			file.commonjs &&
			file !== entry &&
			!program.cjsEagerSlot.has(file.path) &&
			isPureDataCjsModule(file.ast)
		) {
			program.cjsEagerSlot.set(file.path, program.nextGlobalIndex++);
		}
	}
}

/** Allocate one stable exports slot for each host built-in reached by require. */
function classifyCommonJsHostModules(program: CoreFrontendContext) {
	const graph = program.semantic.graph;
	if (!graph) {
		return;
	}
	for (const record of graph.modules.values()) {
		for (const dependency of record.dependencies) {
			const resolvedPath = dependency.resolvedPath;
			if (
				dependency.kind === "require" &&
				resolvedPath !== null &&
				graph.modules.get(resolvedPath)?.host &&
				!program.cjsHostSlot.has(resolvedPath)
			) {
				program.cjsHostSlot.set(resolvedPath, program.nextGlobalIndex++);
			}
		}
	}
}

/**
 * A register holding a CommonJS module's `module.exports`: a direct slot read for
 * a pure-data module (built once at init), else a lazy `require()` call.
 */
function emitCjsModuleExports(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	cursor: CoreFrontendCursor,
	cjsPath: string,
): number {
	const esmNamespaceSlot = program.cjsEsmNamespaceSlot.get(cjsPath);
	if (esmNamespaceSlot !== undefined) {
		const destination = nextCoreVariable(fn);
		cursor.block.emitter.emit({
			type: "loadGlobal",
			registers: [destination],
			index: esmNamespaceSlot,
		});
		return destination;
	}
	const hostSlot = program.cjsHostSlot.get(cjsPath);
	if (hostSlot !== undefined) {
		const destination = nextCoreVariable(fn);
		cursor.block.emitter.emit({
			type: "loadGlobal",
			registers: [destination],
			index: hostSlot,
		});
		return destination;
	}
	const slot = program.cjsEagerSlot.get(cjsPath);
	if (slot !== undefined) {
		const destination = nextCoreVariable(fn);
		cursor.block.emitter.emit({
			type: "loadGlobal",
			registers: [destination],
			index: slot,
		});
		return destination;
	}
	return emitCjsRequire(program, fn, cursor, program.cjsModuleId.get(cjsPath)!);
}

/** Build host CommonJS exports once, preserving the ESM default object's identity. */
function emitCommonJsHostInits(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	cursor: CoreFrontendCursor,
) {
	for (const [specifier, slot] of program.cjsHostSlot) {
		const hostModule = program.hostModules.find(
			(candidate) => candidate.specifier === specifier,
		);
		if (!hostModule) {
			throw new Error(`Missing linked host module '${specifier}'`);
		}

		const defaultExport = hostModule.exports.find((entry) => entry.name === "default");
		let exportsRegister: number;
		if (defaultExport) {
			exportsRegister = loadRegisterFromLocation(
				fn,
				cursor.block,
				getOrCreateBindingLocation(program, fn, defaultExport.binding),
			);
		} else {
			exportsRegister = nextCoreVariable(fn);
			cursor.block.emitter.emit({
				type: "createObject",
				registers: [exportsRegister],
			});
			for (const hostExport of hostModule.exports) {
				const value = loadRegisterFromLocation(
					fn,
					cursor.block,
					getOrCreateBindingLocation(program, fn, hostExport.binding),
				);
				emitStoreProperty(program, fn, cursor, exportsRegister, hostExport.name, value);
			}
		}
		cursor.block.emitter.emit({
			type: "storeGlobal",
			registers: [exportsRegister],
			index: slot,
		});
	}
}

/**
 * Build every pure-data module's exports once into its slot (via the registry,
 * so identity is shared with any lazy require). Emitted at program start, before
 * any module body runs; safe because these modules have no observable side
 * effects.
 */
function emitCjsEagerInits(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	cursor: CoreFrontendCursor,
) {
	for (const [cjsPath, slot] of program.cjsEagerSlot) {
		const value = emitCjsRequire(program, fn, cursor, program.cjsModuleId.get(cjsPath)!);
		cursor.block.emitter.emit({
			type: "storeGlobal",
			registers: [value],
			index: slot,
		});
	}
}

/** Compile every CommonJS module's wrapper, recording its index by id. */
function compileCjsWrappers(
	program: CoreFrontendContext,
	entry?: SemanticFile,
	mergedInit?: CoreFrontendFunction,
) {
	for (const file of program.semantic.files) {
		if (file.commonjs) {
			const id = program.cjsModuleId.get(file.path)!;
			program.cjsWrapperFunctionIndex[id] = compileCjsModuleWrapper(
				program,
				file,
				file === entry,
				mergedInit,
			);
		}
	}
}

/**
 * Initialize an ES module's CommonJS imports: each local binding is set from
 * `require(cjsId)` — default/namespace = module.exports, named = a property of
 * it. Emitted into the module's init prologue, before its body runs.
 */
function emitCjsImportInits(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	cursor: CoreFrontendCursor,
	file: SemanticFile,
) {
	for (const cjsImport of program.cjsImports.get(file.path) ?? []) {
		if (!program.cjsModuleId.has(cjsImport.cjsPath)) {
			continue;
		}
		const exportsRegister = emitCjsModuleExports(program, fn, cursor, cjsImport.cjsPath);
		let valueRegister = exportsRegister;
		if (cjsImport.kind === "named" && cjsImport.name !== undefined) {
			valueRegister = emitLoadProperty(
				program,
				fn,
				cursor,
				exportsRegister,
				cjsImport.name,
			);
		} else if (cjsImport.kind === "namespace") {
			// Build a namespace object: default = module.exports + a snapshot of each
			// statically-detected named export (module.exports[name]).
			valueRegister = nextCoreVariable(fn);
			cursor.block.emitter.emit({
				type: "createObject",
				registers: [valueRegister],
			});
			emitStoreProperty(program, fn, cursor, valueRegister, "default", exportsRegister);
			for (const name of cjsImport.names ?? []) {
				const member = emitLoadProperty(program, fn, cursor, exportsRegister, name);
				emitStoreProperty(program, fn, cursor, valueRegister, name, member);
			}
		}
		const location = getOrCreateBindingLocation(program, fn, cjsImport.binding);
		storeRegisterAtLocation(cursor.block, location, valueRegister);
	}
}

/** `object.name` → a fresh register holding the loaded value. */
function emitLoadProperty(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	cursor: CoreFrontendCursor,
	objectRegister: number,
	name: string,
): number {
	const keyRegister = compileStaticString(program, fn, cursor, name);
	const destination = nextCoreVariable(fn);
	cursor.block.emitter.emit({
		type: "loadProperty",
		registers: [destination, objectRegister, keyRegister],
	});
	return destination;
}

/** `object.name = value` (data store). */
function emitStoreProperty(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	cursor: CoreFrontendCursor,
	objectRegister: number,
	name: string,
	valueRegister: number,
) {
	const keyRegister = compileStaticString(program, fn, cursor, name);
	cursor.block.emitter.emit({
		type: "storeProperty",
		registers: [objectRegister, keyRegister, valueRegister],
	});
}

/** The synthetic CJS program entry (function 0): `require(entryId)`. */
function compileCjsEntryDriver(program: CoreFrontendContext, entryId: number) {
	const fn: CoreFrontendFunction = {
		semanticFile: program.semantic.files[0]!,
		functionIndex: program.nextFunctionIndex,
		nameStringIndex: getOrCreateStringConstant(program, ""),
		blocks: [],

		parameterCount: 0,
		length: 0,
		nextCoreVariable: 0,
		nextLocalIndex: 0,
		nextCapturedIndex: 0,
	};
	registerCoreFunction(program, fn, fn.semanticFile.ast, "commonjs-entry");

	const block: CoreFrontendBlock = { emitter: unboundCoreEmitter };
	fn.blocks.push(block);
	emitCjsRequire(program, fn, { block }, entryId);

	endFunction(program, fn);
}

/**
 * Compile one CommonJS module as its wrapper function
 * `(module, exports, require, __filename, __dirname) { …module body… }`. The
 * wrapper's `this` is `exports` (set by mal_vm_cjs_require), so module top-level
 * `this` resolves correctly with no special handling.
 */
function compileCjsModuleWrapper(
	program: CoreFrontendContext,
	file: SemanticFile,
	isEntry: boolean,
	mergedInit: CoreFrontendFunction | undefined,
): number {
	program.compiledModuleInitForPaths.set(file.path, null);

	const fn: CoreFrontendFunction = {
		semanticFile: file,
		functionIndex: program.nextFunctionIndex,
		nameStringIndex: getOrCreateStringConstant(program, ""),
		blocks: [],

		parameterCount: COMMONJS_BINDINGS.length,
		length: COMMONJS_BINDINGS.length,
		nextCoreVariable: 0,
		nextLocalIndex: 0,
		nextCapturedIndex: 0,
	};
	registerCoreFunction(program, fn, file.ast, "commonjs-wrapper");

	const paramsBlock: CoreFrontendBlock = { emitter: unboundCoreEmitter };
	fn.blocks.push(paramsBlock);
	const cursor = { block: paramsBlock };

	const incoming = COMMONJS_BINDINGS.map(() => nextCoreVariable(fn));
	const moduleRegister = incoming[0]!;
	const requireRegister = incoming[2]!;
	const filename = compileModulePath(program, fn, cursor, file.path, "path");
	const id = isEntry ? compileStaticString(program, fn, cursor, ".") : filename;
	const properties: Array<[number, string, number]> = [
		[moduleRegister, "filename", filename],
		[moduleRegister, "id", id],
	];
	if (isEntry) properties.push([requireRegister, "main", moduleRegister]);
	for (const [target, name, value] of properties) {
		const key = compileStaticString(program, fn, cursor, name);
		paramsBlock.emitter.emit({
			type: "defineProperty",
			registers: [target, key, value],
			enumerable: true,
		});
	}

	// A synchronously required ES module can load CommonJS before the entry body.
	// Its imports must see the entry identity even during that eager evaluation.
	if (isEntry) {
		if (mergedInit === undefined) {
			emitCommonJsHostInits(program, fn, cursor);
			emitCjsEagerInits(program, fn, cursor);
		} else {
			// Only synchronously required ES modules enter the merged init of a
			// CommonJS entry. Dynamic imports are evaluated by their own thunks.
			if (mergedInit.isAsync) {
				throw new Error(
					"CommonJS entry requires a synchronous merged module initializer",
				);
			}
			const initialize = nextCoreVariable(fn);
			paramsBlock.emitter.emit({
				type: "createFunction",
				registers: [initialize],
				functionIndex: mergedInit.functionIndex,
			});
			const result = nextCoreVariable(fn);
			paramsBlock.emitter.emit({
				type: "call",
				registers: [result, initialize, compileUndefined(fn, cursor)],
			});
		}
	}

	const programScope = file.scopes[0];
	for (const [index, name] of COMMONJS_BINDINGS.entries()) {
		const binding = programScope?.bindings.find(
			(candidate) => candidate.name === name && !candidate.undeclared,
		);
		if (!binding) continue;
		const register =
			name === "__filename"
				? filename
				: name === "__dirname"
					? compileModulePath(program, fn, cursor, moduleDirname(file.path), "path")
					: incoming[index]!;
		const location = getOrCreateBindingLocation(program, fn, binding);
		storeRegisterAtLocation(paramsBlock, location, register);
	}

	if (programScope && file.directEvalVariableEnvironments.has(programScope.node)) {
		ensureDirectEvalVariableRecord(program, fn, programScope);
	}
	// Top-level let/const start in their TDZ, then run the module body.
	if (programScope) {
		emitTdzHoleInits(program, fn, paramsBlock, programScope.bindings);
	}
	emitLexicalProviderCaptures(program, fn, { block: paramsBlock }, file.ast, true);
	const bodyEntry = compileStatementsToBlock(program, fn, file.ast.body, true);
	paramsBlock.emitter.emit({ type: "jump", blocks: [bodyEntry] });

	endFunction(program, fn);
	return fn.functionIndex;
}

/**
 * A module path as a program value, preceded by `prefix`. Under a package root the
 * root's location is a runtime value, so the image embeds only the path below it.
 */
function compileModulePath(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	cursor: CoreFrontendCursor,
	filePath: string,
	form: "path" | "url",
	prefix = "",
): number {
	const root = program.packageRoot;
	if (root === undefined || !isWithinDirectory(filePath, root.lowering.directory)) {
		return compileStaticString(
			program,
			fn,
			cursor,
			prefix + (form === "url" ? moduleFileUrl(filePath) : filePath),
		);
	}
	let slot = root.slots.get(form);
	if (slot === undefined) {
		slot = program.nextGlobalIndex++;
		root.slots.set(form, slot);
	}
	const location = nextCoreVariable(fn);
	cursor.block.emitter.emit({ type: "loadGlobal", registers: [location], index: slot });
	const locationText = nextCoreVariable(fn);
	cursor.block.emitter.emit({
		type: "unary",
		registers: [locationText, location],
		operator: "tostring",
	});
	const suffix = filePath.slice(root.lowering.directory.length);
	const tail = form === "url" ? moduleFileUrlSuffix(suffix) : suffix;
	const parts = [
		...(prefix.length > 0 ? [compileStaticString(program, fn, cursor, prefix)] : []),
		locationText,
		...(tail.length > 0 ? [compileStaticString(program, fn, cursor, tail)] : []),
	];
	if (parts.length === 1) return locationText;
	const result = nextCoreVariable(fn);
	cursor.block.emitter.emit({
		type: "concatStrings",
		registers: [result, parts[0]!, parts[1]!, ...parts.slice(2)],
	});
	return result;
}

/** Emit a call to the CJS `require` intrinsic with a numeric module id. */
function emitCjsRequire(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	cursor: CoreFrontendCursor,
	moduleId: number,
): number {
	const callee = nextCoreVariable(fn);
	cursor.block.emitter.emit({
		type: "loadIntrinsic",
		registers: [callee],
		intrinsic: "__cjs_require",
	});
	const thisRegister = compileUndefined(fn, cursor);
	const idRegister = nextCoreVariable(fn);
	cursor.block.emitter.emit({
		type: "createNumber",
		registers: [idRegister],
		value: moduleId,
		...(program.recordLowering === undefined ? {} : { commonJSModule: true }),
	});
	const destination = nextCoreVariable(fn);
	cursor.block.emitter.emit({
		type: "call",
		registers: [destination, callee, thisRegister, idRegister],
	});
	return destination;
}

/**
 * The static module edge applies only if the current callee is the wrapper's
 * loader. A writable binding may still hold it, including before its first write.
 */
function tryCompileCjsRequireCall(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	cursor: CoreFrontendCursor,
	callExpression: ESTree.CallExpression,
): number | undefined {
	const callee = callExpression.callee as unknown as ESTree.Node;
	if (callee.type !== "Identifier" || callee.name !== "require") {
		return undefined;
	}
	const args = callExpression.arguments;
	const specifier = args[0];
	if (
		args.length !== 1 ||
		!specifier ||
		specifier.type !== "Literal" ||
		typeof specifier.value !== "string"
	) {
		return undefined;
	}
	const mode = commonJsRequireCalls(fn.semanticFile).get(callExpression);
	if (mode === undefined) return undefined;
	const request = specifier.value;
	const cjsPath = resolveCjsModulePath(program, fn.semanticFile, request);
	if (cjsPath === undefined) return undefined;
	const load = () =>
		cjsPath === null
			? emitMissingCjsModuleThrow(program, fn, cursor, request, fn.semanticFile.path)
			: emitResolvedRequire(program, fn, cursor, cjsPath);
	if (mode === "static") return load();

	const current = compileExpression(program, fn, cursor, callee);
	const intrinsic = nextCoreVariable(fn);
	cursor.block.emitter.emit({
		type: "loadIntrinsic",
		registers: [intrinsic],
		intrinsic: "__cjs_require",
	});
	const original = nextCoreVariable(fn);
	cursor.block.emitter.emit({
		type: "binary",
		registers: [original, current, intrinsic],
		operator: "===",
	});
	const callCurrent = () => {
		const result = nextCoreVariable(fn);
		const receiver = compileUndefined(fn, cursor);
		const argument = compileStaticString(program, fn, cursor, request);
		emitSourceCall(program, fn, cursor, callExpression, {
			type: "call",
			registers: [result, current, receiver, argument],
		});
		return result;
	};
	return emitConditionalValue(
		fn,
		cursor,
		emitBranch(fn, cursor, original),
		() => load() ?? callCurrent(),
		callCurrent,
	);
}

function emitMissingCjsModuleThrow(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	cursor: CoreFrontendCursor,
	specifier: string,
	requesterPath: string,
): number {
	const constructor = nextCoreVariable(fn);
	cursor.block.emitter.emit({
		type: "loadIntrinsic",
		registers: [constructor],
		intrinsic: "Error",
	});
	const message = compileModulePath(
		program,
		fn,
		cursor,
		requesterPath,
		"path",
		`Cannot find module '${specifier}'\nRequire stack:\n- `,
	);
	const error = nextCoreVariable(fn);
	cursor.block.emitter.emit({
		type: "construct",
		registers: [error, constructor, message],
	});
	const code = compileStaticString(program, fn, cursor, "MODULE_NOT_FOUND");
	emitStoreProperty(program, fn, cursor, error, "code", code);
	cursor.block.emitter.emit({ type: "throw", registers: [error] });
	return error;
}

/**
 * Resolve a `require` specifier through the graph. `null` means the missing
 * module was retained specifically so its Node-shaped error can be caught.
 */
function resolveCjsModulePath(
	program: CoreFrontendContext,
	file: SemanticFile,
	specifier: string,
): string | null | undefined {
	const dependency = program.semantic.graph?.modules
		.get(file.path)
		?.dependencies.find(
			(candidate) =>
				candidate.kind === "require" &&
				candidate.specifier === specifier &&
				(candidate.resolvedPath !== null || candidate.catchableMissing),
		);
	return dependency?.resolvedPath;
}

/**
 * Store the uninitialized ("empty") sentinel into a scope's let/const/class
 * binding slots (their temporal dead zone), so a read before the declaration
 * runs throws ReferenceError. Skips functions (hoisted) and imports (aliased).
 */
function emitTdzHoleInits(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	block: CoreFrontendBlock,
	bindings: Array<Binding>,
) {
	for (const binding of bindings) {
		if (!isTdzBinding(binding)) {
			continue;
		}
		const location = getOrCreateBindingLocation(program, fn, binding);
		const register = nextCoreVariable(fn);
		block.emitter.emit({ type: "createEmpty", registers: [register] });
		storeRegisterAtLocation(block, location, register);
	}
}

/**
 * DeclarationInstantiation: create each canonical `var` binding once before
 * body execution. Parameters, function declarations, and CommonJS wrapper
 * parameters already have their entry value and must not be reset.
 */
function emitVarDeclarationInits(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	block: CoreFrontendBlock,
	scope: Scope,
	functionNames: ReadonlySet<string>,
) {
	const seen = new Set<string>();
	let pendingGlobalNames: Array<number> = [];
	const flushGlobalNames = () => {
		if (pendingGlobalNames.length === 0) return;
		block.emitter.emit({
			type: "initGlobalVars",
			nameStringIndices: pendingGlobalNames,
			declarationConfigurable: program.evalCompletion && !program.evalScript,
		});
		pendingGlobalNames = [];
	};
	const functionNode = scope.node.type.includes("Function")
		? scope.node
		: scope.parent?.node.type.includes("Function")
			? scope.parent.node
			: undefined;
	const parameterNodes = new Set<ESTree.Node>(
		functionNode && "params" in functionNode ? functionNode.params : [],
	);
	const argumentsBinding =
		functionNode &&
		(functionNode.type === "FunctionDeclaration" ||
			functionNode.type === "FunctionExpression" ||
			functionNode.type === "ArrowFunctionExpression")
			? getArgumentsBinding(fn, functionNode)
			: undefined;

	for (const binding of scope.bindings) {
		if (seen.has(binding.name)) {
			continue;
		}
		seen.add(binding.name);

		if (
			binding.kind !== "var" ||
			functionNames.has(binding.name) ||
			isDirectEvalVarBindingValue(program, fn, binding) ||
			binding.undeclared ||
			binding.implicit ||
			binding === argumentsBinding ||
			binding.declarationNode === functionNode ||
			(binding.declarationNode && parameterNodes.has(binding.declarationNode)) ||
			(fn.semanticFile.commonjs &&
				COMMONJS_BINDINGS.some((name) => name === binding.name))
		) {
			continue;
		}

		const location = getOrCreateBindingLocation(program, fn, binding);
		if (location.type === "globalProperty") {
			pendingGlobalNames.push(location.nameStringIndex);
			continue;
		} else {
			flushGlobalNames();
			const parameterBinding = scope.parent?.bindings.find(
				(candidate) =>
					candidate !== binding &&
					candidate.kind === "var" &&
					candidate.name === binding.name &&
					(candidate.implicit === "arguments" ||
						(candidate.declarationNode !== undefined &&
							parameterNodes.has(candidate.declarationNode))),
			);
			if (parameterBinding) {
				const parameterLocation = getOrCreateBindingLocation(
					program,
					fn,
					parameterBinding,
				);
				const value = loadRegisterFromLocation(fn, block, parameterLocation);
				storeRegisterAtLocation(block, location, value);
			}
		}
	}
	flushGlobalNames();
}

function emitGlobalDeclarationChecks(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	block: CoreFrontendBlock,
	scope: Scope,
	functionDeclarations: ReadonlyArray<ESTree.FunctionDeclaration>,
	functionNames: ReadonlySet<string>,
) {
	for (const declaration of functionDeclarations) {
		const binding = fn.semanticFile.nodeToBinding.get(declaration);
		if (!binding || !isScriptGlobalProperty(program, fn.semanticFile, binding)) {
			continue;
		}
		const location = getOrCreateBindingLocation(program, fn, binding);
		if (location.type !== "globalProperty") {
			continue;
		}
		const check = nextCoreVariable(fn);
		block.emitter.emit({ type: "createEmpty", registers: [check] });
		block.emitter.emit({
			type: "storeGlobalProperty",
			registers: [check],
			nameStringIndex: location.nameStringIndex,
			declaration: true,
			declarationConfigurable: program.evalCompletion && !program.evalScript,
		});
	}

	const seen = new Set<string>();
	for (const binding of scope.bindings) {
		if (
			seen.has(binding.name) ||
			functionNames.has(binding.name) ||
			binding.kind !== "var" ||
			binding.undeclared ||
			binding.implicit ||
			!isScriptGlobalProperty(program, fn.semanticFile, binding)
		) {
			continue;
		}
		seen.add(binding.name);
		const location = getOrCreateBindingLocation(program, fn, binding);
		if (location.type !== "globalProperty") {
			continue;
		}
		const check = nextCoreVariable(fn);
		block.emitter.emit({ type: "createNull", registers: [check] });
		block.emitter.emit({
			type: "storeGlobalProperty",
			registers: [check],
			nameStringIndex: location.nameStringIndex,
			declaration: true,
			declarationConfigurable: program.evalCompletion && !program.evalScript,
		});
	}
}

/**
 * Emit the TDZ hole-inits for a block-bodied function's own scope into `block`
 * (the params block, before the jump to the body), so its let/const/class
 * bindings start uninitialized at function entry. The empty value persists in
 * the frame across a generator/async suspend, so this placement is correct for
 * all function kinds.
 */
function emitFunctionBodyTdz(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	block: CoreFrontendBlock,
	functionNode:
		| ESTree.FunctionDeclaration
		| ESTree.FunctionExpression
		| ESTree.ArrowFunctionExpression,
) {
	if (functionNode.body?.type !== "BlockStatement") {
		return;
	}
	const scope = fn.semanticFile.nodeToScope.get(functionNode.body);
	if (scope) {
		emitTdzHoleInits(program, fn, block, scope.bindings);
	}
}

/**
 * Whether a module needs an init prologue: it has top-level TDZ bindings
 * (let/const/class) or `import * as ns` namespace objects to build.
 */
function moduleNeedsPrologue(program: CoreFrontendContext, file: SemanticFile): boolean {
	return (
		(file.scopes[0]?.bindings ?? []).some(isTdzBinding) ||
		(program.namespaceImports.get(file.path)?.length ?? 0) > 0 ||
		fileUsesImportMeta(file)
	);
}

function fileUsesImportMeta(file: SemanticFile): boolean {
	// Semantic analysis indexes every AST node before this lowering begins.
	for (const node of file.nodeToScope.keys()) if (isImportMeta(node)) return true;
	return false;
}

function importMetaSlot(program: CoreFrontendContext, file: SemanticFile): number {
	const key = `\0import-meta:${file.path}`;
	let slot = program.dynamicModuleStatusSlot.get(key);
	if (slot === undefined) {
		slot = program.nextGlobalIndex++;
		program.dynamicModuleStatusSlot.set(key, slot);
	}
	return slot;
}

function emitImportMetaInit(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	block: CoreFrontendBlock,
	file: SemanticFile,
): void {
	if (!fileUsesImportMeta(file)) return;

	const cursor = { block };
	const object = nextCoreVariable(fn);
	block.emitter.emit({ type: "createObject", registers: [object] });
	if (program.nodeImportMeta) {
		const url = compileModulePath(
			program,
			fn,
			cursor,
			program.semantic.graph?.modules.get(file.path)?.sourcePath ?? file.path,
			"url",
		);
		const filename = compileModulePath(program, fn, cursor, file.path, "path");
		emitStoreProperty(
			program,
			fn,
			cursor,
			object,
			"dirname",
			compileModulePath(program, fn, cursor, moduleDirname(file.path), "path"),
		);
		emitStoreProperty(program, fn, cursor, object, "filename", filename);
		const main = nextCoreVariable(fn);
		block.emitter.emit({
			type: "createBoolean",
			registers: [main],
			value: file.path === program.semantic.entrypointPath,
		});
		emitStoreProperty(program, fn, cursor, object, "main", main);
		if (importMetaResolveUse(program, file).observable) {
			emitStoreProperty(
				program,
				fn,
				cursor,
				object,
				"resolve",
				emitImportMetaResolveFunction(program, fn, cursor, file, url, filename),
			);
		}
		emitStoreProperty(program, fn, cursor, object, "url", url);
	} else {
		const prototype = nextCoreVariable(fn);
		block.emitter.emit(
			{ type: "createNull", registers: [prototype] },
			{ type: "setPrototype", registers: [object, prototype], literal: false },
		);
	}
	block.emitter.emit({
		type: "storeGlobal",
		registers: [object],
		index: importMetaSlot(program, file),
	});
}

interface ImportMetaResolveUse {
	/** Literal calls that answer from the build-time resolution. */
	folded: Set<ESTree.Node>;
	/** Whether code can reach import.meta.resolve as a value, so it must exist. */
	observable: boolean;
}

const importMetaResolveUses = new WeakMap<SemanticFile, ImportMetaResolveUse>();

// import.meta is an ordinary extensible object, so a literal call folds only while
// nothing can replace its resolve: every import.meta is a static member read, and
// none of them writes resolve.
function importMetaResolveUse(
	program: CoreFrontendContext,
	file: SemanticFile,
): ImportMetaResolveUse {
	let use = importMetaResolveUses.get(file);
	if (use !== undefined) return use;
	const resolutions = new Set(
		(program.semantic.graph?.modules.get(file.path)?.importMetaResolutions ?? [])
			.filter((r) => !("missing" in r))
			.map((r) => r.specifier),
	);
	const literalCalls: Array<ESTree.CallExpression> = [];
	let closed = true;
	let observable = false;
	const parents = new Map<ESTree.Node, ESTree.Node>();
	traverseEstree(file.ast.body, (node, { parent, key }) => {
		if (parent) parents.set(node, parent);
		if (!isImportMeta(node)) return;
		if (parent?.type !== "MemberExpression" || key !== "object") {
			closed = false;
			return;
		}
		const property = parent.computed
			? parent.property.type === "Literal" && typeof parent.property.value === "string"
				? parent.property.value
				: undefined
			: parent.property.type === "Identifier"
				? parent.property.name
				: undefined;
		if (property !== undefined && property !== "resolve") {
			return;
		}
		const call = parents.get(parent);
		if (
			property === "resolve" &&
			call?.type === "CallExpression" &&
			call.callee === parent &&
			isImportMetaResolveCall(call)
		) {
			const argument = call.arguments[0] as ESTree.Node | undefined;
			if (
				call.arguments.length === 1 &&
				!call.optional &&
				argument?.type === "Literal" &&
				typeof argument.value === "string" &&
				resolutions.has(argument.value)
			) {
				literalCalls.push(call);
			} else {
				observable = true;
			}
			return;
		}
		closed = false;
	});
	use = {
		folded: closed ? new Set(literalCalls) : new Set(),
		observable: observable || !closed,
	};
	importMetaResolveUses.set(file, use);
	return use;
}

function emitImportMetaResolveFunction(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	cursor: CoreFrontendCursor,
	file: SemanticFile,
	url: number,
	filename: number,
): number {
	const target = program.semantic.graph?.execution?.target;
	if (target?.platform === "wasi")
		throw unsupportedHostApi("import.meta.resolve", target.triple, file.path);
	program.nodeModuleInstaller = hostInstallerSymbol("node:module");
	const graph = program.semantic.graph;
	const record = graph?.modules.get(file.path);
	const table = nextCoreVariable(fn);
	cursor.block.emitter.emit({ type: "createObject", registers: [table] });
	const seen = new Set<string>();
	const store = (specifier: string, value: () => number) => {
		if (seen.has(specifier)) return;
		seen.add(specifier);
		emitStoreProperty(program, fn, cursor, table, specifier, value());
	};
	for (const resolution of record?.importMetaResolutions ?? []) {
		store(resolution.specifier, () =>
			importMetaResolution(program, fn, cursor, resolution),
		);
	}
	// A computed specifier still finds what this module's own imports resolved to.
	for (const dependency of record?.dependencies ?? []) {
		if (
			dependency.specifier === null ||
			dependency.resolvedPath === null ||
			dependency.importType !== undefined ||
			(dependency.kind !== "import" &&
				dependency.kind !== "export" &&
				dependency.kind !== "dynamic")
		) {
			continue;
		}
		const target = graph?.modules.get(dependency.resolvedPath);
		if (target === undefined || target.external !== undefined || target.virtual) continue;
		const resolvedPath = dependency.resolvedPath;
		store(dependency.specifier, () =>
			target.host === undefined
				? compileModulePath(program, fn, cursor, target.sourcePath ?? resolvedPath, "url")
				: compileStaticString(program, fn, cursor, target.path),
		);
	}
	const scope = record?.importMetaScope;
	const manifest = scope
		? compileModulePath(program, fn, cursor, scope.manifest, "path")
		: compileUndefined(fn, cursor);
	const base = scope
		? compileModulePath(program, fn, cursor, scope.manifest, "url")
		: compileUndefined(fn, cursor);
	const patterns = nextCoreVariable(fn);
	const rules = scope?.rules.flat() ?? [];
	cursor.block.emitter.emit({
		type: "createArray",
		registers: [patterns],
		length: rules.length,
	});
	for (const [index, rule] of rules.entries()) {
		const key = compileNumberLiteral(fn, cursor, index);
		const value =
			rule === null
				? compileUndefined(fn, cursor)
				: compileStaticString(program, fn, cursor, rule);
		cursor.block.emitter.emit({
			type: "defineProperty",
			registers: [patterns, key, value],
			enumerable: true,
		});
	}
	const create = nextCoreVariable(fn);
	cursor.block.emitter.emit({
		type: "loadIntrinsic",
		registers: [create],
		intrinsic: "__createImportMetaResolve",
	});
	const thisRegister = compileUndefined(fn, cursor);
	const resolve = nextCoreVariable(fn);
	cursor.block.emitter.emit({
		type: "call",
		registers: [
			resolve,
			create,
			thisRegister,
			url,
			filename,
			table,
			manifest,
			base,
			patterns,
		],
	});
	return resolve;
}

function importMetaResolution(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	cursor: CoreFrontendCursor,
	resolution: ImportMetaResolution,
): number {
	if ("missing" in resolution) return compileUndefined(fn, cursor);
	if ("url" in resolution)
		return compileStaticString(program, fn, cursor, resolution.url);
	const base = compileModulePath(program, fn, cursor, resolution.path, "url");
	if (resolution.suffix === undefined) return base;
	const suffix = compileStaticString(program, fn, cursor, resolution.suffix);
	const value = nextCoreVariable(fn);
	cursor.block.emitter.emit({ type: "concatStrings", registers: [value, base, suffix] });
	return value;
}

function tryCompileImportMetaResolveCall(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	cursor: CoreFrontendCursor,
	callExpression: ESTree.CallExpression,
): number | undefined {
	const file = fn.semanticFile;
	if (!importMetaResolveUse(program, file).folded.has(callExpression)) return undefined;
	const specifier = (callExpression.arguments[0] as ESTree.Literal).value;
	const resolution = program.semantic.graph?.modules
		.get(file.path)
		?.importMetaResolutions?.find((candidate) => candidate.specifier === specifier);
	return resolution === undefined
		? undefined
		: importMetaResolution(program, fn, cursor, resolution);
}

/**
 * Emit a module's init prologue into `block`: store the uninitialized sentinel
 * into top-level let/const/class slots and an expression or class default export
 * (their temporal dead zone), then build any `import * as ns` namespace objects.
 */
function emitModulePrologue(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	block: CoreFrontendBlock,
	file: SemanticFile,
) {
	const defaultBinding = program.moduleDefaultBinding.get(file.path);
	const hoistedDefault = file.ast.body.some(
		(statement) =>
			statement.type === "ExportDefaultDeclaration" &&
			statement.declaration.type === "FunctionDeclaration",
	);
	emitTdzHoleInits(program, fn, block, [
		...(file.scopes[0]?.bindings ?? []),
		...(defaultBinding === undefined || hoistedDefault ? [] : [defaultBinding]),
	]);
	emitImportMetaInit(program, fn, block, file);
	for (const namespaceImport of program.namespaceImports.get(file.path) ?? []) {
		if (namespaceImport.deferred) {
			const namespace = loadRegisterFromLocation(fn, block, {
				type: "global",
				index: getDeferredModuleNamespaceSlot(program, namespaceImport.module),
			});
			storeRegisterAtLocation(
				block,
				getOrCreateBindingLocation(program, fn, namespaceImport.binding),
				namespace,
			);
		} else {
			emitNamespaceObject(
				program,
				fn,
				block,
				namespaceImport.binding,
				namespaceImport.exports,
				namespaceImport.module,
			);
		}
	}
}

/**
 * Whether a module has top-level await: an AwaitExpression that is not nested
 * inside a function (so it runs as part of module evaluation).
 */
function hasTopLevelAwait(ast: ESTree.Program): boolean {
	return (
		traverseEstree(ast.body, (node) => {
			if (node.type === "AwaitExpression") return ESTREE_STOP;
			if (node.type === "ForOfStatement" && node.await) return ESTREE_STOP;
			if (node.type === "VariableDeclaration" && node.kind === "await using") {
				return ESTREE_STOP;
			}
			if (
				node.type === "FunctionDeclaration" ||
				node.type === "FunctionExpression" ||
				node.type === "ArrowFunctionExpression"
			) {
				return ESTREE_SKIP;
			}
		}) === ESTREE_STOP
	);
}

/**
 * ContainsArguments (static semantics): whether `node` references the identifier
 * `arguments` outside a nested non-arrow function. A non-arrow function has its
 * own `arguments` binding (stop there); an arrow inherits it (descend). Used for
 * the class field-initializer early error — a field runs with no `arguments`, so
 * `x = arguments` (or `() => arguments`) is a SyntaxError.
 */
export function referencesArguments(node: unknown): boolean {
	return (
		traverseEstree(node, (current, { parent, key }) => {
			if (
				current.type === "FunctionDeclaration" ||
				current.type === "FunctionExpression"
			) {
				return ESTREE_SKIP;
			}
			if (current.type !== "Identifier" || current.name !== "arguments") return;
			if (parent?.type === "MemberExpression" && key === "property" && !parent.computed) {
				return;
			}
			// A label is not an identifier reference.
			if (
				key === "label" &&
				(parent?.type === "LabeledStatement" ||
					parent?.type === "BreakStatement" ||
					parent?.type === "ContinueStatement")
			) {
				return;
			}
			if (
				(parent?.type === "Property" ||
					parent?.type === "MethodDefinition" ||
					parent?.type === "PropertyDefinition") &&
				key === "key" &&
				!parent.computed
			) {
				return;
			}
			return ESTREE_STOP;
		}) === ESTREE_STOP
	);
}

/**
 * Whether `node` contains a `super` reference that binds to the nearest
 * enclosing method — i.e. descends through arrow functions (which inherit
 * super lexically) but stops at nested non-arrow functions, methods, and
 * classes, which establish their own [[HomeObject]]. This selects methods
 * that need a captured home object.
 */
function referencesSuper(node: unknown, propertyOnly = false): boolean {
	return (
		traverseEstree(node, (current, { parent }) => {
			if (
				current.type === "Super" &&
				(!propertyOnly || parent?.type === "MemberExpression")
			)
				return ESTREE_STOP;
			if (
				current.type === "FunctionExpression" ||
				current.type === "FunctionDeclaration" ||
				current.type === "ClassExpression" ||
				current.type === "ClassDeclaration"
			) {
				return ESTREE_SKIP;
			}
		}) === ESTREE_STOP
	);
}

/**
 * The lexical class environment a nested function inherits from its enclosing
 * class. PrivateEnvironment and super binding are lexical (ECMA-262): any code
 * textually inside a class member — nested functions, arrows, functions in field
 * initializers — resolves the class's `#x` names, and an *arrow* additionally
 * inherits `super` (it has no own super). The private-name map and the super /
 * home-object bindings are carried forward; the constructor / field-plan parts
 * are per-function and must not leak (a nested function is not the constructor
 * and, unless an arrow, has its own this/super).
 */
function inheritedPrivateEnvironment(
	fn: CoreFrontendFunction,
	isArrow: boolean,
): SemanticClassContext | undefined {
	const context = fn.classContext;
	if (!context) {
		return undefined;
	}
	const hasPrivateNames = context.privateNames && context.privateNames.size > 0;
	// A non-arrow nested function only needs the private environment; an arrow
	// also inherits super/home-object bindings (super is lexical in arrows).
	const superBinding = isArrow ? context.superBinding : undefined;
	const classBinding = isArrow ? context.classBinding : undefined;
	const homeObjectBinding = isArrow ? context.homeObjectBinding : undefined;
	const instanceBrandBinding = isArrow ? context.instanceBrandBinding : undefined;
	const staticBrandBinding = isArrow ? context.staticBrandBinding : undefined;
	const usesSharedSuperState = isArrow ? context.usesSharedSuperState : undefined;
	const superThisStateBinding = isArrow ? context.superThisStateBinding : undefined;
	const superNewTargetBinding = isArrow ? context.superNewTargetBinding : undefined;
	const instanceInitializerBinding = isArrow
		? context.instanceInitializerBinding
		: undefined;
	if (!hasPrivateNames && !superBinding && !classBinding && !homeObjectBinding) {
		return undefined;
	}
	return {
		isStatic: context.isStatic,
		privateNames: context.privateNames,
		superBinding,
		classBinding,
		homeObjectBinding,
		instanceBrandBinding,
		staticBrandBinding,
		usesSharedSuperState,
		superThisStateBinding,
		superNewTargetBinding,
		instanceInitializerBinding,
	};
}

function compileNewFunction(
	program: CoreFrontendContext,
	binding: Binding,
	functionNode: ESTree.Node,
	classContext?: SemanticClassContext,
) {
	if (
		functionNode.type !== "FunctionDeclaration" &&
		functionNode.type !== "FunctionExpression" &&
		functionNode.type !== "ArrowFunctionExpression"
	) {
		return -1;
	}

	const cached = program.nodeToFunctionCache.get(functionNode);
	if (cached) {
		return cached.fnIndex;
	}

	let foundFile: SemanticFile | undefined = undefined;
	for (const file of program.semantic.files) {
		if (file.nodeToBinding.get(functionNode)) {
			foundFile = file;
			compileFileInit(program, foundFile);
			break;
		}
	}
	// Module instantiation can recursively compile this declaration and claim its captures.
	const instantiated = program.nodeToFunctionCache.get(functionNode);
	if (instantiated) return instantiated.fnIndex;

	const fnFile = foundFile ?? program.semantic.files[0]!;
	const fn: CoreFrontendFunction = {
		semanticFile: fnFile,
		sourceOrigin: program.sourceOrigins?.get(fnFile, functionNode),
		functionIndex: program.nextFunctionIndex,
		nameStringIndex: getOrCreateStringConstant(
			program,
			("id" in functionNode ? functionNode.id?.name : undefined) ?? binding.name,
		),
		blocks: [],
		classContext,
		strict: functionStrict(fnFile, functionNode),
		isGenerator:
			functionNode.type !== "ArrowFunctionExpression" && functionNode.generator,
		isAsync: functionNode.async === true,

		parameterCount: functionNode.params.length,
		length: computeFunctionLength(functionNode),
		nextCoreVariable: 0,
		nextLocalIndex: 0,
		nextCapturedIndex: 0,
	};

	registerCoreFunction(program, fn, functionNode);
	program.nodeToFunctionCache.set(functionNode, { fnIndex: fn.functionIndex });

	const paramsCursor = compileFunctionParams(program, fn, functionNode);
	fn.bodyPrologueCursor = paramsCursor;
	prepareDirectEvalBodyScope(program, fn, functionNode);
	prepareTailCallLoop(fn, functionNode);
	const bodyBlock = compileStatementsToBlock(
		program,
		fn,
		functionNode.body?.type === "BlockStatement"
			? normalizeStatementOrBlock(functionNode.body)
			: functionNode.body // Handle auto-returning from single-line arrow functions.
				? normalizeStatementOrBlock({
						type: "ReturnStatement",
						argument: functionNode.body,
					})
				: [],
		true,
	);
	emitFunctionBodyTdz(program, fn, paramsCursor.block, functionNode);
	paramsCursor.block.emitter.emit({
		type: "jump",
		blocks: [bodyBlock],
	});

	endFunction(program, fn);

	return fn.functionIndex;
}

function compileNewFunctionExpression(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	functionNode: ESTree.FunctionExpression | ESTree.ArrowFunctionExpression,
	classContext?: SemanticClassContext,
	nameOverride?: string,
	isMethod?: boolean,
) {
	const cached = program.nodeToFunctionCache.get(functionNode);
	if (cached) {
		return cached.fnIndex;
	}

	const isArrow = functionNode.type === "ArrowFunctionExpression";
	const isGenerator = !isArrow && functionNode.generator;
	// Only constructors and generators own a `prototype`: an arrow or a
	// (non-generator) method/getter/setter does not. Plain function expressions
	// and class constructors keep it (default true); async is excluded at runtime.
	const hasPrototype = isGenerator ? true : !(isArrow || isMethod);

	const compiledFn: CoreFrontendFunction = {
		semanticFile: fn.semanticFile,
		sourceOrigin: program.sourceOrigins?.get(fn.semanticFile, functionNode),
		functionIndex: program.nextFunctionIndex,
		nameStringIndex: getOrCreateStringConstant(
			program,
			nameOverride ??
				(functionNode.type === "FunctionExpression" ? (functionNode.id?.name ?? "") : ""),
		),
		blocks: [],
		classContext,
		inFieldInitializer: isArrow ? fn.inFieldInitializer : undefined,
		hasPrototype,
		lexicalThis: isArrow,
		strict: functionStrict(fn.semanticFile, functionNode),
		isGenerator,
		isAsync: functionNode.async === true,

		parameterCount: functionNode.params.length,
		length: computeFunctionLength(functionNode),
		nextCoreVariable: 0,
		nextLocalIndex: 0,
		nextCapturedIndex: 0,
	};

	registerCoreFunction(program, compiledFn, functionNode);
	program.nodeToFunctionCache.set(functionNode, { fnIndex: compiledFn.functionIndex });
	if (
		classContext?.isConstructor &&
		classContext.isDerivedConstructor &&
		classContext.usesSharedSuperState
	) {
		classContext.superThisStateBinding =
			getLexicalThisBinding(compiledFn, functionNode) ??
			createSyntheticBinding(program, compiledFn, "__super_this_state");
		classContext.superNewTargetBinding =
			getLexicalNewTargetBinding(compiledFn, functionNode) ??
			createSyntheticBinding(program, compiledFn, "__super_new_target");
	}

	// Base constructors run InitializeInstanceElements before FunctionDeclarationInstantiation
	// evaluates parameter defaults; derived constructors run it after super() returns
	// (woven in by compileSuperCall).
	const paramsCursor = compileFunctionParams(
		program,
		compiledFn,
		functionNode,
		classContext?.isConstructor && !classContext.isDerivedConstructor
			? (cursor) => emitInstanceElementInit(program, compiledFn, cursor, classContext)
			: undefined,
	);

	compiledFn.bodyPrologueCursor = paramsCursor;
	prepareDirectEvalBodyScope(program, compiledFn, functionNode);
	prepareTailCallLoop(compiledFn, functionNode);
	const bodyBlock = compileStatementsToBlock(
		program,
		compiledFn,
		functionNode.body?.type === "BlockStatement"
			? normalizeStatementOrBlock(functionNode.body)
			: functionNode.body
				? normalizeStatementOrBlock({
						type: "ReturnStatement",
						argument: functionNode.body,
					})
				: [],
		true,
	);
	emitFunctionBodyTdz(program, compiledFn, paramsCursor.block, functionNode);
	paramsCursor.block.emitter.emit({
		type: "jump",
		blocks: [bodyBlock],
	});

	endFunction(program, compiledFn);

	return compiledFn.functionIndex;
}

/**
 * Create a synthetic binding for the class machinery (super, class
 * self-reference, private symbols and shared private functions). A captured
 * binding is owned by the enclosing function, so inner functions resolve the
 * slot through the enclosing frame's environment.
 */
function createSyntheticBinding(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	name: string,
	scopedTo: "captured" | "global" = "captured",
): Binding {
	const binding: Binding = { kind: "const", name, usageNodes: [], scopedTo };
	getOrCreateBindingLocation(program, fn, binding);
	return binding;
}

/**
 * The own-property name of a non-computed public class field key.
 */
function classFieldKeyName(key: ESTree.Expression | ESTree.PrivateIdentifier): string {
	if (key.type === "Identifier") {
		return key.name;
	}

	if (key.type === "Literal") {
		return String(key.value);
	}

	return "";
}

/**
 * Mint a fresh hidden private symbol into each binding at class definition
 * time. Each class evaluation produces distinct identities, so instances of
 * two evaluations of the same class source are not brand compatible.
 */
function mintPrivateNames(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	cursor: CoreFrontendCursor,
	bindings: Array<Binding | undefined>,
) {
	const captured = new Map<number, Array<number>>();
	for (const binding of bindings) {
		if (!binding) continue;
		const location = getOrCreateBindingLocation(program, fn, binding);
		if (location.type === "global") {
			program.modulePrivateNames.push({
				slot: location.index,
				evaluator: fn.functionIndex,
			});
			const name = nextCoreVariable(fn);
			cursor.block.emitter.emit({ type: "createPrivateName", registers: [name] });
			storeRegisterAtLocation(cursor.block, location, name);
			continue;
		}
		if (location.type !== "captured")
			throw new Error("Private names require a class environment");
		const indices = captured.get(location.functionIndex) ?? [];
		indices.push(location.index);
		captured.set(location.functionIndex, indices);
	}
	for (const [functionIndex, capturedIndices] of captured)
		cursor.block.emitter.emit({
			type: "createPrivateNames",
			functionIndex,
			capturedIndices,
		});
}

/**
 * Emit one field installation: a private field through its hidden symbol
 * (definePrivate) or a public field as an own enumerable data property
 * (CreateDataProperty). `this` is the receiver being initialized.
 */
function emitFieldInstall(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	cursor: CoreFrontendCursor,
	entry: SemanticInstanceFieldPlanEntry,
) {
	emitLexicalProviderCaptures(program, fn, cursor, entry.initializerNode, true);
	const nameHint = entry.private
		? entry.nameHint
		: entry.key.kind === "name"
			? entry.key.name
			: undefined;

	let value: number;
	if (entry.valueNode) {
		// A field initializer runs via [[Call]], so its new.target is undefined —
		// even though it is woven into the constructor's frame (whose new.target is
		// the class). Flag the context so MetaProperty compiles to undefined.
		const savedInFieldInitializer = fn.inFieldInitializer;
		fn.inFieldInitializer = true;
		value = compileExpression(program, fn, cursor, entry.valueNode, nameHint);
		fn.inFieldInitializer = savedInFieldInitializer;
		if (value === -1) {
			value = compileUndefined(fn, cursor);
		}
	} else {
		value = compileUndefined(fn, cursor);
	}

	const thisRegister = nextCoreVariable(fn);
	cursor.block.emitter.emit({ type: "loadThis", registers: [thisRegister] });

	if (entry.private) {
		const symbol = loadRegisterFromLocation(
			fn,
			cursor.block,
			getOrCreateBindingLocation(program, fn, entry.fieldBinding),
		);
		cursor.block.emitter.emit({
			type: "definePrivate",
			registers: [thisRegister, symbol, value],
		});
		return;
	}

	const key =
		entry.key.kind === "name"
			? compileStaticString(program, fn, cursor, entry.key.name)
			: loadRegisterFromLocation(
					fn,
					cursor.block,
					getOrCreateBindingLocation(program, fn, entry.key.binding),
				);

	cursor.block.emitter.emit({
		type: "defineProperty",
		registers: [thisRegister, key, value],
		enumerable: true,
	});
}

/** Snapshot a field/static-block provider for arrows that capture its context. */
function emitLexicalProviderCaptures(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	cursor: CoreFrontendCursor,
	node: ESTree.PropertyDefinition | ESTree.StaticBlock | ESTree.Program,
	newTargetIsUndefined: boolean,
): void {
	const scope = fn.semanticFile.nodeToScope.get(node);
	const thisBinding = scope?.bindings.find((binding) => binding.implicit === "this");
	if (thisBinding?.scopedTo === "captured" && !fn.classContext?.superThisStateBinding) {
		const value = nextCoreVariable(fn);
		cursor.block.emitter.emit({ type: "loadThis", registers: [value] });
		storeRegisterAtLocation(
			cursor.block,
			getOrCreateBindingLocation(program, fn, thisBinding),
			value,
		);
	}

	const newTargetBinding = scope?.bindings.find(
		(binding) => binding.implicit === "new.target",
	);
	if (
		newTargetBinding?.scopedTo === "captured" &&
		!fn.classContext?.superNewTargetBinding
	) {
		const value = newTargetIsUndefined
			? compileUndefined(fn, cursor)
			: nextCoreVariable(fn);
		if (!newTargetIsUndefined) {
			cursor.block.emitter.emit({ type: "loadNewTarget", registers: [value] });
		}
		storeRegisterAtLocation(
			cursor.block,
			getOrCreateBindingLocation(program, fn, newTargetBinding),
			value,
		);
	}
}

/**
 * Emit the InitializeInstanceElements sequence on `this`: install the brand
 * marker (covering private methods/accessors) and then run public and private
 * field initializers in source order. No-op when the class has none.
 */
function emitInstanceElementInit(
	program: CoreFrontendContext,
	ctorFn: CoreFrontendFunction,
	cursor: CoreFrontendCursor,
	classContext: SemanticClassContext,
) {
	const brand = classContext.instanceBrandBinding;
	const plan = classContext.instanceFieldPlan ?? [];
	if (!brand && plan.length === 0) {
		return;
	}

	if (brand) {
		const thisRegister = nextCoreVariable(ctorFn);
		cursor.block.emitter.emit({ type: "loadThis", registers: [thisRegister] });
		const symbol = loadRegisterFromLocation(
			ctorFn,
			cursor.block,
			getOrCreateBindingLocation(program, ctorFn, brand),
		);
		const marker = nextCoreVariable(ctorFn);
		cursor.block.emitter.emit({
			type: "createBoolean",
			registers: [marker],
			value: true,
		});
		cursor.block.emitter.emit({
			type: "definePrivate",
			registers: [thisRegister, symbol, marker],
		});
	}

	for (let i = 0; i < plan.length;) {
		const entry = plan[i]!;
		if (!entry.private || entry.valueNode !== null) {
			emitFieldInstall(program, ctorFn, cursor, entry);
			i++;
			continue;
		}

		const thisRegister = nextCoreVariable(ctorFn);
		cursor.block.emitter.emit({ type: "loadThis", registers: [thisRegister] });
		const keys: Array<number> = [];
		let next = i;
		while (next < plan.length) {
			const candidate = plan[next]!;
			if (!candidate.private || candidate.valueNode !== null) break;
			keys.push(
				loadRegisterFromLocation(
					ctorFn,
					cursor.block,
					getOrCreateBindingLocation(program, ctorFn, candidate.fieldBinding),
				),
			);
			next++;
		}
		cursor.block.emitter.emit({
			type: "initPrivateFields",
			registers: [thisRegister, ...keys],
		});
		i = next;
	}
}

/**
 * Build the static initializer: a synthetic function run once with
 * this = constructor. It installs the static brand and runs static field
 * initializers in source order.
 */
function buildStaticInitializer(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	classNode: ESTree.ClassDeclaration | ESTree.ClassExpression,
	staticContext: SemanticClassContext,
	staticElements: Array<SemanticStaticElement>,
	staticBrandBinding: Binding | undefined,
): number {
	const initFn: CoreFrontendFunction = {
		semanticFile: fn.semanticFile,
		functionIndex: program.nextFunctionIndex,
		nameStringIndex: getOrCreateStringConstant(program, ""),
		blocks: [],
		classContext: staticContext,
		// Class code is always strict.
		strict: true,
		parameterCount: 0,
		length: 0,
		nextCoreVariable: 0,
		nextLocalIndex: 0,
		nextCapturedIndex: 0,
	};
	registerCoreFunction(program, initFn, classNode, "static-initializer");

	const block: CoreFrontendBlock = { emitter: unboundCoreEmitter };
	initFn.blocks.push(block);
	const cursor: CoreFrontendCursor = { block };

	if (staticBrandBinding) {
		const thisRegister = nextCoreVariable(initFn);
		cursor.block.emitter.emit({ type: "loadThis", registers: [thisRegister] });
		const symbol = loadRegisterFromLocation(
			initFn,
			cursor.block,
			getOrCreateBindingLocation(program, initFn, staticBrandBinding),
		);
		const marker = nextCoreVariable(initFn);
		cursor.block.emitter.emit({
			type: "createBoolean",
			registers: [marker],
			value: true,
		});
		cursor.block.emitter.emit({
			type: "definePrivate",
			registers: [thisRegister, symbol, marker],
		});
	}

	// Static fields and static blocks run in source order. A block's statements
	// are compiled into their own chain and the cursor resumes at its tail.
	for (const element of staticElements) {
		if (element.kind === "field") {
			emitFieldInstall(program, initFn, cursor, element.entry);
			continue;
		}

		const scope = initFn.semanticFile.nodeToScope.get(element.node);
		if (scope) emitTdzHoleInits(program, initFn, cursor.block, scope.bindings);
		emitLexicalProviderCaptures(program, initFn, cursor, element.node, true);
		const entryBlock = compileStatementsToBlock(program, initFn, element.body, true);
		cursor.block.emitter.emit({ type: "jump", blocks: [entryBlock] });
		cursor.block = initFn.blocks.at(-1)!;
	}

	endFunction(program, initFn);
	return initFn.functionIndex;
}

/** Build the caller-owned InitializeInstanceElements closure used by eval/arrow super(). */
function buildInstanceInitializer(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	classNode: ESTree.ClassDeclaration | ESTree.ClassExpression,
	constructorContext: SemanticClassContext,
): number {
	const initFn: CoreFrontendFunction = {
		semanticFile: fn.semanticFile,
		functionIndex: program.nextFunctionIndex,
		nameStringIndex: getOrCreateStringConstant(program, ""),
		blocks: [],
		classContext: {
			...constructorContext,
			isConstructor: false,
			isDerivedConstructor: false,
			usesSharedSuperState: false,
			superThisStateBinding: undefined,
			superNewTargetBinding: undefined,
			instanceInitializerBinding: undefined,
		},
		hasPrototype: false,
		strict: true,
		parameterCount: 0,
		length: 0,
		nextCoreVariable: 0,
		nextLocalIndex: 0,
		nextCapturedIndex: 0,
	};
	registerCoreFunction(program, initFn, classNode, "instance-initializer");

	const block: CoreFrontendBlock = { emitter: unboundCoreEmitter };
	initFn.blocks.push(block);
	emitInstanceElementInit(program, initFn, { block }, constructorContext);
	endFunction(program, initFn);
	return initFn.functionIndex;
}

/**
 * Compile a class body to its constructor function value.
 *
 * Besides the constructor and prototype/static methods, this wires up the
 * private environment: per-class-evaluation hidden symbols (one brand marker
 * for instances, one for statics, plus one key per private field) and the
 * shared functions backing private methods/accessors, all stashed in captured
 * bindings so every method resolves `#x` lexically. Public and private fields
 * install through the constructor's InitializeInstanceElements sequence.
 */
function compileClass(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	cursor: CoreFrontendCursor,
	classNode: ESTree.ClassDeclaration | ESTree.ClassExpression,
	nameHint?: string,
): number {
	if (!fn.loops?.some((scope) => scope.kind === "loop"))
		return compileClassBody(program, fn, cursor, classNode, nameHint);
	const scope = { scopeId: program.nextCaptureScopeId--, slotCount: 0 };
	const classKey = program.sourceOrigins?.classKey(classNode);
	if (classKey !== undefined)
		program.recordLowering?.captureScopes.set(
			scope.scopeId,
			JSON.stringify(["class", classKey]),
		);
	const self = classNode.id ? fn.semanticFile.nodeToBinding.get(classNode.id) : undefined;
	if (self && !self.undeclared)
		program.bindingToStorage.set(self, {
			type: "captured",
			functionIndex: scope.scopeId,
			index: scope.slotCount++,
		});
	const prologue: CoreFrontendBlock = { emitter: unboundCoreEmitter };
	const prologueIndex = fn.blocks.push(prologue) - 1;
	const body: CoreFrontendBlock = { emitter: unboundCoreEmitter };
	const bodyIndex = fn.blocks.push(body) - 1;
	cursor.block.emitter.emit({ type: "jump", blocks: [prologueIndex] });
	cursor.block = body;
	const protectedRange: Extract<CompilerInstruction, { type: "tryBegin" }> = {
		type: "tryBegin",
		blocks: [-1, -1],
	};
	const kindReg = nextCoreVariable(fn);
	const valueReg = nextCoreVariable(fn);
	const cleanup: SemanticControlContext = {
		kind: "finally",
		breakJumps: [],
		continueJumps: [],
		finallyEntryJumps: [],
		completionKindReg: kindReg,
		completionValueReg: valueReg,
		finalizerArms: new Map(),
	};
	const environment = saveHandlerEnvironment(fn, body);
	body.emitter.emit(protectedRange);
	fn.loops.push(cleanup);
	let constructor: number;
	try {
		constructor = compileClassBody(program, fn, cursor, classNode, nameHint, scope);
	} finally {
		fn.loops.pop();
	}
	const editsInRange = directCoreEnvironmentEdits(fn);
	const result: BindingLocation = { type: "local", index: fn.nextLocalIndex++ };
	if (constructor !== -1) storeRegisterAtLocation(cursor.block, result, constructor);
	const exit: CoreFrontendBlock = { emitter: unboundCoreEmitter };
	const exitIndex = fn.blocks.push(exit) - 1;
	cursor.block.emitter.emit({ type: "jump", blocks: [exitIndex] });
	exit.emitter.emit({ type: "tryEnd" });
	protectedRange.blocks[1] = exitIndex;
	routeThroughFinalizer(exit, cleanup, "normal", null);
	const handler: CoreFrontendBlock = { emitter: unboundCoreEmitter };
	protectedRange.blocks[0] = fn.blocks.push(handler) - 1;
	const error = nextCoreVariable(fn);
	handler.emitter.emit({ type: "catch", registers: [error] });
	restoreHandlerEnvironment(fn, handler, environment, editsInRange);
	routeThroughFinalizer(
		handler,
		cleanup,
		"throw",
		(block) => block.emitter.emit({ type: "throw", registers: [valueReg] }),
		error,
	);
	const finalizer: CoreFrontendBlock = { emitter: unboundCoreEmitter };
	const finalizerIndex = fn.blocks.push(finalizer) - 1;
	for (const jump of cleanup.finallyEntryJumps!) jump.blocks[0] = finalizerIndex;
	// Outer iterator closing can throw or suspend, so run it outside this protected range.
	finalizer.emitter.emit({ type: "envPop" });
	const arms: Array<{ kind: number; index: number }> = [];
	for (const { kind, fill } of cleanup.finalizerArms!.values()) {
		const arm: CoreFrontendBlock = { emitter: unboundCoreEmitter };
		const index = fn.blocks.push(arm) - 1;
		fill(arm);
		arms.push({ kind, index });
	}
	const dispatch: CoreFrontendBlock = { emitter: unboundCoreEmitter };
	finalizer.emitter.emit({ type: "jump", blocks: [fn.blocks.push(dispatch) - 1] });
	for (const { kind, index } of arms) {
		const constant = nextCoreVariable(fn);
		const matches = nextCoreVariable(fn);
		dispatch.emitter.emit(
			{ type: "createNumber", registers: [constant], value: kind },
			{ type: "binary", registers: [matches, kindReg, constant], operator: "===" },
			{ type: "jumpIf", registers: [matches], blocks: [index] },
		);
	}
	const continuation: CoreFrontendBlock = { emitter: unboundCoreEmitter };
	dispatch.emitter.emit({ type: "jump", blocks: [fn.blocks.push(continuation) - 1] });
	// Body compilation discovers synthetic slots; enter the environment before its protected range.
	prologue.emitter.emit({ type: "envPush", ...scope });
	storeRegisterAtLocation(prologue, result, compileUndefined(fn, { block: prologue }));
	prologue.emitter.emit({ type: "jump", blocks: [bodyIndex] });
	cursor.block = continuation;
	return constructor === -1 ? -1 : loadRegisterFromLocation(fn, continuation, result);
}

function compileClassBody(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	cursor: CoreFrontendCursor,
	classNode: ESTree.ClassDeclaration | ESTree.ClassExpression,
	nameHint?: string,
	scope?: { scopeId: number; slotCount: number },
): number {
	const classId = program.nextFunctionIndex;
	// A module body evaluates a class outside loops at most once, so its private
	// environment is a singleton: module globals hold it, and methods inlined into
	// another scope still reach it without the class scope's environment.
	const machineryScope =
		fn.moduleInstantiated && (fn.loops?.length ?? 0) === 0 && !program.evalDirect
			? "global"
			: "captured";
	const classKey =
		program.recordLowering === undefined
			? undefined
			: program.sourceOrigins!.classKey(classNode);
	const machineryBinding = (name: string, role?: ReadonlyArray<string>): Binding => {
		const binding: Binding = {
			kind: "const",
			name,
			usageNodes: [],
			scopedTo: machineryScope,
		};
		if (scope === undefined) getOrCreateBindingLocation(program, fn, binding);
		else
			program.bindingToStorage.set(binding, {
				type: "captured",
				functionIndex: scope.scopeId,
				index: scope.slotCount++,
			});
		if (classKey !== undefined && role !== undefined)
			program.recordLowering!.generatedBindings.set(
				binding,
				JSON.stringify(["class-binding", classKey, ...role]),
			);
		return binding;
	};
	const selfBinding = classNode.id
		? fn.semanticFile.nodeToBinding.get(classNode.id)
		: undefined;
	if (selfBinding && !selfBinding.undeclared) {
		// ClassDefinitionEvaluation creates the immutable inner name before
		// evaluating heritage. Reserve its owner here so heritage closures capture
		// this frame, and leave it in the TDZ through class-element evaluation.
		const location = getOrCreateBindingLocation(program, fn, selfBinding);
		const empty = nextCoreVariable(fn);
		cursor.block.emitter.emit({ type: "createEmpty", registers: [empty] });
		storeRegisterAtLocation(cursor.block, location, empty);
	}

	let superBinding: Binding | undefined;
	let parent = -1;
	if (classNode.superClass) {
		parent = compileExpression(program, fn, cursor, classNode.superClass);
		if (parent === -1) {
			return -1;
		}

		// ClassDefinitionEvaluation: the superclass must be a constructor whose
		// `prototype` is an object or null (or the null literal, handled below).
		// `extends 42`, `extends Math.abs`, `extends boundFn` (no prototype) throw.
		if (
			!(classNode.superClass.type === "Literal" && classNode.superClass.value === null)
		) {
			cursor.block.emitter.emit({ type: "checkSuperClass", registers: [parent] });
		}

		superBinding = machineryBinding(`__super_${classId}`, ["super"]);
		storeRegisterAtLocation(
			cursor.block,
			getOrCreateBindingLocation(program, fn, superBinding),
			parent,
		);
	}
	const classBinding = machineryBinding(`__class_${classId}`, ["self"]);
	const needsInstanceHome = classNode.body.body.some((member) => {
		if (member.type === "PropertyDefinition")
			return !member.static && referencesSuper(member.value, true);
		if (member.type !== "MethodDefinition" || member.static) return false;
		return (
			fn.semanticFile.hasDirectEval.has(member.value) ||
			referencesSuper(member.value.body, true) ||
			referencesSuper(member.value.params, true)
		);
	});
	const instanceHomeBinding = needsInstanceHome
		? machineryBinding(`__instance_home_${classId}`, ["instance-home"])
		: undefined;

	// Scan the body once to build the private environment and field plans. The
	// symbols are minted at class definition (below); here we only allocate the
	// captured bindings that will hold them. ownNames holds this class's own
	// declarations; they are layered over the enclosing class's private
	// environment so a nested class can still reach an outer class's privates.
	const ownNames = new Map<string, SemanticPrivateName>();
	let instanceBrandBinding: Binding | undefined;
	let staticBrandBinding: Binding | undefined;
	const instanceFieldPlan: Array<SemanticInstanceFieldPlanEntry> = [];
	const staticElements: Array<SemanticStaticElement> = [];
	const computedFieldKeys = new Map<ESTree.PropertyDefinition, Binding>();

	const ensurePrivateEntry = (name: string, isStatic: boolean): SemanticPrivateName => {
		const brandBinding = isStatic
			? (staticBrandBinding ??= machineryBinding(`__sbrand_${classId}`, ["static-brand"]))
			: (instanceBrandBinding ??= machineryBinding(`__brand_${classId}`, [
					"instance-brand",
				]));

		let entry = ownNames.get(name);
		if (!entry) {
			entry = {
				static: isStatic,
				brandBinding,
				fieldBinding: undefined,
				methodBinding: undefined,
				getBinding: undefined,
				setBinding: undefined,
			};
			ownNames.set(name, entry);
		}

		return entry;
	};

	for (const member of classNode.body.body) {
		if (member.type === "StaticBlock") {
			staticElements.push({ kind: "block", node: member, body: member.body });
			continue;
		}

		if (member.type === "PropertyDefinition") {
			// Static Semantics early error: a class field initializer may not
			// reference `arguments` (a field runs with no `arguments` binding).
			if (referencesArguments(member.value ?? undefined)) {
				throw new SyntaxDiagnostic(
					"parse",
					"'arguments' is not allowed in a class field initializer",
				);
			}
			const valueNode = member.value ?? null;
			let entry: SemanticInstanceFieldPlanEntry;
			if (member.key.type === "PrivateIdentifier") {
				const name = `#${member.key.name}`;
				const privateEntry = ensurePrivateEntry(name, member.static);
				privateEntry.fieldBinding ??= machineryBinding(`__pf_${name}_${classId}`, [
					"private-field",
					name,
				]);
				entry = {
					private: true,
					fieldBinding: privateEntry.fieldBinding,
					valueNode,
					nameHint: name,
					initializerNode: member,
				};
			} else if (member.computed) {
				// Every public computed field key is converted once during class
				// definition, then loaded by instance or static initialization.
				const keyBinding = machineryBinding(`__fk_${classId}_${computedFieldKeys.size}`);
				computedFieldKeys.set(member, keyBinding);
				entry = {
					private: false,
					key: { kind: "captured", binding: keyBinding },
					valueNode,
					initializerNode: member,
				};
			} else {
				entry = {
					private: false,
					key: { kind: "name", name: classFieldKeyName(member.key) },
					valueNode,
					initializerNode: member,
				};
			}

			if (member.static) {
				staticElements.push({ kind: "field", entry });
			} else {
				instanceFieldPlan.push(entry);
			}
			continue;
		}

		if (
			member.type !== "MethodDefinition" ||
			member.kind === "constructor" ||
			!member.key
		) {
			continue;
		}

		if (member.key.type === "PrivateIdentifier") {
			const name = `#${member.key.name}`;
			const entry = ensurePrivateEntry(name, member.static);
			if (member.kind === "get") {
				entry.getBinding ??= machineryBinding(`__pg_${name}_${classId}`, [
					"private-getter",
					name,
				]);
			} else if (member.kind === "set") {
				entry.setBinding ??= machineryBinding(`__ps_${name}_${classId}`, [
					"private-setter",
					name,
				]);
			} else {
				entry.methodBinding ??= machineryBinding(`__pm_${name}_${classId}`, [
					"private-method",
					name,
				]);
			}
		}
	}

	// Layer this class's own private names over the enclosing private
	// environment so nested classes resolve outer privates (with shadowing).
	const privateNames = new Map<string, SemanticPrivateName>([
		...(fn.classContext?.privateNames ?? []),
		...ownNames,
	]);

	const sharedContext = {
		superBinding,
		classBinding,
		privateNames: privateNames.size > 0 ? privateNames : undefined,
		instanceBrandBinding,
		staticBrandBinding,
	};
	const compileComputedKey = (
		keyNode: ESTree.Expression | ESTree.PrivateIdentifier,
	): number => {
		if (keyNode.type === "PrivateIdentifier") return -1;
		const savedClassContext = fn.classContext;
		fn.classContext = {
			...(savedClassContext ?? { isStatic: false }),
			privateNames: sharedContext.privateNames,
		};
		try {
			return compileExpression(program, fn, cursor, keyNode);
		} finally {
			fn.classContext = savedClassContext;
		}
	};
	const compileComputedPropertyKey = (
		keyNode: ESTree.Expression | ESTree.PrivateIdentifier,
	): number => {
		let key = compileComputedKey(keyNode);
		if (key === -1) {
			key = compileUndefined(fn, cursor);
		}
		return compilePropertyNameValue(fn, cursor, key);
	};

	const constructorNode = classNode.body.body.find(
		(member): member is ESTree.MethodDefinition =>
			member.type === "MethodDefinition" && member.kind === "constructor",
	);
	const constructorScope =
		constructorNode?.value.type === "FunctionExpression"
			? fn.semanticFile.nodeToScope.get(constructorNode.value)
			: undefined;
	const usesSharedSuperState = Boolean(
		parent !== -1 &&
		constructorNode &&
		(fn.semanticFile.hasDirectEval.has(constructorNode.value) ||
			constructorScope?.bindings.some((binding) => binding.implicit === "this")),
	);
	const instanceInitializerBinding =
		usesSharedSuperState && (instanceBrandBinding || instanceFieldPlan.length > 0)
			? machineryBinding(`__instance_init_${classId}`, ["instance-initializer"])
			: undefined;
	// NamedEvaluation: anonymous class expressions take the binding name.
	const className = classNode.id?.name ?? nameHint ?? "";
	const constructorContext: SemanticClassContext = {
		...sharedContext,
		homeObjectBinding: instanceHomeBinding,
		isStatic: false,
		isConstructor: true,
		isDerivedConstructor: parent !== -1,
		instanceFieldPlan,
		usesSharedSuperState,
		instanceInitializerBinding,
	};
	const constructorIndex =
		constructorNode && constructorNode.value.type === "FunctionExpression"
			? compileNewFunctionExpression(
					program,
					fn,
					constructorNode.value,
					constructorContext,
					className,
				)
			: compileDefaultConstructor(
					program,
					fn,
					classNode,
					superBinding,
					className,
					constructorContext,
				);
	if (instanceInitializerBinding) {
		const initializerIndex = buildInstanceInitializer(
			program,
			fn,
			classNode,
			constructorContext,
		);
		const initializer = nextCoreVariable(fn);
		cursor.block.emitter.emit({
			type: "createFunction",
			registers: [initializer],
			functionIndex: initializerIndex,
		});
		storeRegisterAtLocation(
			cursor.block,
			getOrCreateBindingLocation(program, fn, instanceInitializerBinding),
			initializer,
		);
	}

	const ctor = nextCoreVariable(fn);
	cursor.block.emitter.emit({
		type: "createFunction",
		registers: [ctor],
		functionIndex: constructorIndex,
	});

	if (classBinding) {
		storeRegisterAtLocation(
			cursor.block,
			getOrCreateBindingLocation(program, fn, classBinding),
			ctor,
		);
	}

	// Mint the per-evaluation private symbols (brand markers and field keys).
	// Only this class's own names are minted here; inherited names were minted
	// by their declaring class.
	mintPrivateNames(program, fn, cursor, [
		instanceBrandBinding,
		staticBrandBinding,
		...[...ownNames.values()].map((entry) => entry.fieldBinding),
	]);

	// Wire the prototype chains. `extends null` is a heritage class whose
	// protoParent is null and whose constructorParent is %Function.prototype%
	// (ClassDefinitionEvaluation), rather than reading the superclass's prototype.
	const extendsNull =
		classNode.superClass?.type === "Literal" && classNode.superClass.value === null;
	const prototypeKey = compileStaticString(program, fn, cursor, "prototype");
	let prototype: number;
	if (parent !== -1) {
		const loadFunctionPrototype = (block: CoreFrontendBlock, destination: number) => {
			const functionCtor = nextCoreVariable(fn);
			block.emitter.emit(
				{ type: "loadIntrinsic", registers: [functionCtor], intrinsic: "Function" },
				{ type: "loadProperty", registers: [destination, functionCtor, prototypeKey] },
			);
		};
		// constructorParent: the superclass, or %Function.prototype% when it is null.
		const parentPrototype = nextCoreVariable(fn);
		const constructorParent = nextCoreVariable(fn);
		if (extendsNull) {
			cursor.block.emitter.emit({ type: "createNull", registers: [parentPrototype] });
			loadFunctionPrototype(cursor.block, constructorParent);
		} else {
			// A heritage expression may evaluate to null at runtime as well.
			const nullValue = nextCoreVariable(fn);
			const isNull = nextCoreVariable(fn);
			cursor.block.emitter.emit(
				{ type: "createNull", registers: [nullValue] },
				{ type: "binary", registers: [isNull, parent, nullValue], operator: "===" },
			);
			const nullJump: Extract<CompilerInstruction, { type: "jumpIf" }> = {
				type: "jumpIf",
				registers: [isNull],
				blocks: [-1],
			};
			const valueJump: Extract<CompilerInstruction, { type: "jump" }> = {
				type: "jump",
				blocks: [-1],
			};
			cursor.block.emitter.emit(nullJump, valueJump);
			const valueBlock: CoreFrontendBlock = { emitter: unboundCoreEmitter };
			valueJump.blocks[0] = fn.blocks.push(valueBlock) - 1;
			valueBlock.emitter.emit(
				{ type: "loadProperty", registers: [parentPrototype, parent, prototypeKey] },
				{ type: "move", registers: [constructorParent, parent] },
			);
			// The superclass prototype must be an object or null; typeof null is "object".
			const prototypeType = nextCoreVariable(fn);
			const isObject = nextCoreVariable(fn);
			const isFunction = nextCoreVariable(fn);
			valueBlock.emitter.emit(
				{
					type: "unary",
					registers: [prototypeType, parentPrototype],
					operator: "typeof",
				},
				{
					type: "binary",
					registers: [
						isObject,
						prototypeType,
						compileStaticString(program, fn, { block: valueBlock }, "object"),
					],
					operator: "===",
				},
				{
					type: "binary",
					registers: [
						isFunction,
						prototypeType,
						compileStaticString(program, fn, { block: valueBlock }, "function"),
					],
					operator: "===",
				},
			);
			const invalidBlock: CoreFrontendBlock = { emitter: unboundCoreEmitter };
			const objectOk: Extract<CompilerInstruction, { type: "jumpIf" }> = {
				type: "jumpIf",
				registers: [isObject],
				blocks: [-1],
			};
			const functionOk: Extract<CompilerInstruction, { type: "jumpIf" }> = {
				type: "jumpIf",
				registers: [isFunction],
				blocks: [-1],
			};
			valueBlock.emitter.emit(objectOk, functionOk, {
				type: "jump",
				blocks: [fn.blocks.push(invalidBlock) - 1],
			});
			emitThrowTypeError(
				program,
				fn,
				{ block: invalidBlock },
				"Class extends value does not have valid prototype property",
			);
			const nullBlock: CoreFrontendBlock = { emitter: unboundCoreEmitter };
			nullJump.blocks[0] = fn.blocks.push(nullBlock) - 1;
			nullBlock.emitter.emit({ type: "createNull", registers: [parentPrototype] });
			loadFunctionPrototype(nullBlock, constructorParent);
			const join: CoreFrontendBlock = { emitter: unboundCoreEmitter };
			const joinIdx = fn.blocks.push(join) - 1;
			objectOk.blocks[0] = joinIdx;
			functionOk.blocks[0] = joinIdx;
			nullBlock.emitter.emit({ type: "jump", blocks: [joinIdx] });
			cursor.block = join;
		}

		prototype = nextCoreVariable(fn);
		cursor.block.emitter.emit({
			type: "createObject",
			registers: [prototype],
		});
		cursor.block.emitter.emit({
			type: "setPrototype",
			registers: [prototype, parentPrototype],
			literal: false,
		});

		const constructorKey = compileStaticString(program, fn, cursor, "constructor");
		cursor.block.emitter.emit({
			type: "defineProperty",
			registers: [prototype, constructorKey, ctor],
			enumerable: false,
		});
		cursor.block.emitter.emit({
			type: "defineProperty",
			registers: [ctor, prototypeKey, prototype],
			enumerable: false,
			writable: false,
			configurable: false,
		});
		cursor.block.emitter.emit({
			type: "setPrototype",
			registers: [ctor, constructorParent],
			literal: false,
		});
	} else {
		// Materializes the default prototype with its constructor backref.
		prototype = nextCoreVariable(fn);
		cursor.block.emitter.emit({
			type: "loadProperty",
			registers: [prototype, ctor, prototypeKey],
		});
	}
	if (instanceHomeBinding) {
		storeRegisterAtLocation(
			cursor.block,
			getOrCreateBindingLocation(program, fn, instanceHomeBinding),
			prototype,
		);
	}

	for (const member of classNode.body.body) {
		if (member.type === "PropertyDefinition") {
			const binding = computedFieldKeys.get(member);
			if (binding) {
				const propertyKey = compileComputedPropertyKey(member.key);
				storeRegisterAtLocation(
					cursor.block,
					getOrCreateBindingLocation(program, fn, binding),
					propertyKey,
				);
			}
			continue;
		}

		if (
			member.type !== "MethodDefinition" ||
			member.kind === "constructor" ||
			member.value.type !== "FunctionExpression" ||
			!member.key
		) {
			continue;
		}

		const isPrivate = member.key.type === "PrivateIdentifier";
		const privateName = isPrivate
			? `#${(member.key as ESTree.PrivateIdentifier).name}`
			: "";
		// The method's own function name: a getter/setter is prefixed "get "/"set "
		// (SetFunctionName with a prefix); a static string/number key uses its
		// string form. A computed key ("") gets its name at runtime below.
		const memberStaticName = isPrivate
			? privateName
			: member.computed
				? ""
				: member.key.type === "Identifier"
					? member.key.name
					: member.key.type === "Literal"
						? String(member.key.value)
						: "";
		const accessorPrefix =
			member.kind === "get" ? "get " : member.kind === "set" ? "set " : "";
		const methodName = memberStaticName === "" ? "" : accessorPrefix + memberStaticName;
		const key = isPrivate
			? -1
			: member.computed
				? compileComputedPropertyKey(member.key)
				: compileClassMemberKey(program, fn, cursor, member);
		const methodIndex = compileNewFunctionExpression(
			program,
			fn,
			member.value,
			{
				...sharedContext,
				isStatic: member.static,
				homeObjectBinding: member.static ? undefined : instanceHomeBinding,
			},
			methodName,
			true,
		);
		const method = nextCoreVariable(fn);
		cursor.block.emitter.emit({
			type: "createFunction",
			registers: [method],
			functionIndex: methodIndex,
		});

		if (isPrivate) {
			// Private methods/accessors are shared values, not own properties;
			// the per-instance brand marker gates access to them.
			const entry = ownNames.get(privateName)!;
			const targetBinding =
				member.kind === "get"
					? entry.getBinding
					: member.kind === "set"
						? entry.setBinding
						: entry.methodBinding;
			storeRegisterAtLocation(
				cursor.block,
				getOrCreateBindingLocation(program, fn, targetBinding!),
				method,
			);
			continue;
		}

		const target = member.static ? ctor : prototype;
		// A computed-key method/accessor is an anonymous function definition; its
		// name comes from the (already-evaluated) key at runtime, prefixed
		// "get "/"set " for accessors. Static keys were named at creation.
		if (member.computed) {
			cursor.block.emitter.emit({
				type: "setFunctionName",
				registers: [method, key],
				namePrefix:
					member.kind === "get" ? "get" : member.kind === "set" ? "set" : undefined,
			});
		}
		if (member.kind === "get" || member.kind === "set") {
			cursor.block.emitter.emit({
				type: "defineAccessor",
				registers: [target, key, method],
				kind: member.kind,
				enumerable: false,
			});
		} else {
			cursor.block.emitter.emit({
				type: "defineProperty",
				registers: [target, key, method],
				enumerable: false,
			});
		}
	}

	// Class element evaluation observes the inner name's TDZ. Initialize it only
	// after computed keys and methods are processed, but before static elements
	// run and can reference the class by name.
	if (selfBinding && !selfBinding.undeclared) {
		storeRegisterAtLocation(
			cursor.block,
			getOrCreateBindingLocation(program, fn, selfBinding),
			ctor,
		);
	}

	// Run static field initializers and static blocks (and install the static
	// brand) in source order with this = constructor.
	if (staticElements.length > 0 || staticBrandBinding) {
		const staticInitIndex = buildStaticInitializer(
			program,
			fn,
			classNode,
			{ ...sharedContext, isStatic: true },
			staticElements,
			staticBrandBinding,
		);
		const initFunction = nextCoreVariable(fn);
		cursor.block.emitter.emit({
			type: "createFunction",
			registers: [initFunction],
			functionIndex: staticInitIndex,
		});
		const result = nextCoreVariable(fn);
		cursor.block.emitter.emit({
			type: "call",
			registers: [result, initFunction, ctor],
		});
	}

	return ctor;
}

function compileClassMemberKey(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	cursor: CoreFrontendCursor,
	member: ESTree.MethodDefinition,
): number {
	if (!member.key) {
		return -1;
	}

	if (member.computed) {
		return compileExpression(program, fn, cursor, member.key);
	}

	if (member.key.type === "Identifier") {
		return compileStaticString(program, fn, cursor, member.key.name);
	}

	if (member.key.type === "Literal") {
		return compileLiteral(program, fn, cursor, member.key);
	}

	return -1;
}

function loadCapturedBinding(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	cursor: CoreFrontendCursor,
	binding: Binding,
): number {
	return loadRegisterFromLocation(
		fn,
		cursor.block,
		getOrCreateBindingLocation(program, fn, binding),
	);
}

/**
 * The brand marker binding gating a private member: the declaring class's
 * brand, carried on the entry so access from a nested class brand-checks
 * against the class that declared the member rather than the current one.
 */
function privateBrandBinding(
	_fn: CoreFrontendFunction,
	entry: SemanticPrivateName,
): Binding | undefined {
	return entry.brandBinding;
}

/**
 * Brand-check a receiver against a private member's class. Reads the brand
 * marker through loadPrivate, which throws a TypeError when the receiver was
 * not branded by the declaring class. The loaded value is discarded.
 */
function emitPrivateBrandCheck(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	cursor: CoreFrontendCursor,
	objectReg: number,
	entry: SemanticPrivateName,
) {
	const brand = privateBrandBinding(fn, entry);
	if (!brand) {
		return;
	}

	const brandSymbol = loadCapturedBinding(program, fn, cursor, brand);
	const discard = nextCoreVariable(fn);
	cursor.block.emitter.emit({
		type: "loadPrivate",
		registers: [discard, objectReg, brandSymbol],
	});
}

/**
 * Emit `throw new TypeError(message)`. Control transfers at the throw, so any
 * instructions the caller emits afterward are dead; the returned register is a
 * placeholder for expression-position callers.
 */
function emitThrowTypeError(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	cursor: CoreFrontendCursor,
	message: string,
): number {
	return emitThrowError(program, fn, cursor, "TypeError", message);
}

function emitThrowError(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	cursor: CoreFrontendCursor,
	intrinsic: "TypeError" | "SyntaxError" | "ReferenceError",
	message: string,
): number {
	const constructor = nextCoreVariable(fn);
	cursor.block.emitter.emit({
		type: "loadIntrinsic",
		registers: [constructor],
		intrinsic,
	});
	const messageRegister = compileStaticString(program, fn, cursor, message);
	const error = nextCoreVariable(fn);
	cursor.block.emitter.emit({
		type: "construct",
		registers: [error, constructor, messageRegister],
	});
	cursor.block.emitter.emit({ type: "throw", registers: [error] });
	return error;
}

interface CompiledPrivateMemberReference {
	object: number;
	name: string;
}

/** Evaluate a private member reference without performing its later GetValue/PutValue. */
function compilePrivateMemberReference(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	cursor: CoreFrontendCursor,
	member: ESTree.MemberExpression,
): CompiledPrivateMemberReference {
	if (member.property.type !== "PrivateIdentifier") {
		throw new Error("Expected a private member reference");
	}
	return {
		object: compileExpression(program, fn, cursor, member.object),
		name: `#${member.property.name}`,
	};
}

/**
 * Compile a private member read `obj.#x`: a direct slot read for fields, the
 * shared function for methods, or a brand-checked getter call for accessors.
 */
function compilePrivateMemberLoad(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	cursor: CoreFrontendCursor,
	objectReg: number,
	name: string,
): number {
	const entry = fn.classContext?.privateNames?.get(name);
	if (!entry || objectReg === -1) {
		return -1;
	}

	if (entry.fieldBinding) {
		const symbol = loadCapturedBinding(program, fn, cursor, entry.fieldBinding);
		const destination = nextCoreVariable(fn);
		cursor.block.emitter.emit({
			type: "loadPrivate",
			registers: [destination, objectReg, symbol],
		});
		return destination;
	}

	if (entry.methodBinding) {
		emitPrivateBrandCheck(program, fn, cursor, objectReg, entry);
		return loadCapturedBinding(program, fn, cursor, entry.methodBinding);
	}

	// Accessor: the brand marker gates access; a getter call yields the value.
	emitPrivateBrandCheck(program, fn, cursor, objectReg, entry);
	if (entry.getBinding) {
		const getter = loadCapturedBinding(program, fn, cursor, entry.getBinding);
		const destination = nextCoreVariable(fn);
		cursor.block.emitter.emit({
			type: "call",
			registers: [destination, getter, objectReg],
		});
		return destination;
	}

	// Reading a set-only private accessor: PrivateGet throws after the brand
	// check confirms the receiver is in the class.
	return emitThrowTypeError(
		program,
		fn,
		cursor,
		`'${name}' was defined without a getter`,
	);
}

/**
 * Compile a private member write `obj.#x = v`: a slot write for fields or a
 * brand-checked setter call for accessors.
 */
function compilePrivateMemberStore(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	cursor: CoreFrontendCursor,
	objectReg: number,
	name: string,
	valueReg: number,
) {
	const entry = fn.classContext?.privateNames?.get(name);
	if (!entry || objectReg === -1) {
		return;
	}

	if (entry.fieldBinding) {
		const symbol = loadCapturedBinding(program, fn, cursor, entry.fieldBinding);
		cursor.block.emitter.emit({
			type: "storePrivate",
			registers: [objectReg, symbol, valueReg],
		});
		return;
	}

	emitPrivateBrandCheck(program, fn, cursor, objectReg, entry);
	if (entry.setBinding) {
		const setter = loadCapturedBinding(program, fn, cursor, entry.setBinding);
		const destination = nextCoreVariable(fn);
		cursor.block.emitter.emit({
			type: "call",
			registers: [destination, setter, objectReg, valueReg],
		});
		return;
	}

	// Writing a private method or a get-only accessor: PrivateSet throws after
	// the brand check confirms the receiver is in the class.
	const reason = entry.methodBinding
		? "is not writable: it is a private method"
		: "was defined without a setter";
	emitThrowTypeError(program, fn, cursor, `'${name}' ${reason}`);
}

/**
 * Synthesize the default constructor: empty for base classes, forwarding all
 * arguments to the parent constructor on the same this for derived ones.
 */
function compileDefaultConstructor(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	classNode: ESTree.ClassDeclaration | ESTree.ClassExpression,
	superBinding: Binding | undefined,
	name: string,
	classContext: SemanticClassContext,
): number {
	const ctorFn: CoreFrontendFunction = {
		semanticFile: fn.semanticFile,
		functionIndex: program.nextFunctionIndex,
		nameStringIndex: getOrCreateStringConstant(program, name),
		blocks: [],
		classContext,
		// Class code is always strict.
		strict: true,

		parameterCount: 0,
		length: 0,
		nextCoreVariable: 0,
		nextLocalIndex: 0,
		nextCapturedIndex: 0,
	};
	registerCoreFunction(program, ctorFn, classNode, "implicit-constructor");

	const block: CoreFrontendBlock = { emitter: unboundCoreEmitter };
	ctorFn.blocks.push(block);
	const cursor: CoreFrontendCursor = { block };

	if (superBinding) {
		const location = getOrCreateBindingLocation(program, ctorFn, superBinding);
		const heritage = loadRegisterFromLocation(ctorFn, cursor.block, location);
		const classBinding = classContext.classBinding;
		const current =
			classBinding === undefined
				? undefined
				: loadPrototypeOf(
						ctorFn,
						cursor,
						loadRegisterFromLocation(
							ctorFn,
							cursor.block,
							getOrCreateBindingLocation(program, ctorFn, classBinding),
						),
					);

		// The default derived constructor passes its argument list to the
		// parent's [[Construct]] (with the active new.target) as is, without
		// iterating it, and binds the result as `this`.
		const result = nextCoreVariable(ctorFn);
		emitSuperConstruct(ctorFn, cursor, heritage, current, (parent) =>
			cursor.block.emitter.emit({
				type: "constructSuperForward",
				registers: [result, parent],
			}),
		);
	}

	// InitializeInstanceElements: a base default constructor installs at entry;
	// a derived one installs right after the synthesized super() returns.
	emitInstanceElementInit(program, ctorFn, cursor, classContext);

	endFunction(program, ctorFn);
	return ctorFn.functionIndex;
}

/**
 * Return 'undefined' from all blocks that don't unconditionally jump yet.
 */
function endFunction(program: CoreFrontendContext, fn: CoreFrontendFunction) {
	for (const block of fn.blocks) {
		const lastInstruction = block.emitter.last();
		if (
			lastInstruction?.type === "return" ||
			lastInstruction?.type === "jump" ||
			lastInstruction?.type === "throw"
		) {
			continue;
		}

		// The eval entry returns its completion value; every other function's
		// implicit return is undefined.
		if (fn.completionRegister !== undefined) {
			emitReturn(program, fn, block, fn.completionRegister);
			continue;
		}

		const destinationRegister = nextCoreVariable(fn);
		block.emitter.emit({
			type: "createUndefined",
			registers: [destinationRegister],
		});
		emitReturn(program, fn, block, destinationRegister);
	}

	const functionId = finishDirectCoreFunction(fn);
	if (functionId !== fn.functionIndex) {
		throw new Error(
			`Finished Core function ${functionId} does not match semantic function ${fn.functionIndex}`,
		);
	}
}

function loadSharedSuperThis(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	cursor: CoreFrontendCursor,
	checkInitialized: boolean,
): number {
	const binding = fn.classContext?.superThisStateBinding;
	if (!binding) {
		throw new Error("Missing shared super this binding");
	}
	const state = loadRegisterFromLocation(
		fn,
		cursor.block,
		getOrCreateBindingLocation(program, fn, binding),
	);
	const key = compileStaticString(program, fn, cursor, CORE_SUPER_THIS_STATE_KEY);
	const value = nextCoreVariable(fn);
	cursor.block.emitter.emit({
		type: "loadProperty",
		registers: [value, state, key],
	});
	if (checkInitialized) {
		cursor.block.emitter.emit({
			type: "throwIfTdz",
			registers: [value],
			nameStringIndex: getOrCreateStringConstant(program, "this"),
		});
	}
	return value;
}

/**
 * A function's own strictness: its body scope's, which sema marks strict for a
 * `"use strict"` directive or by inheritance from strict surrounding code. A
 * block body carries that scope; an expression-bodied arrow (no directive
 * possible) inherits the enclosing strictness.
 */
function functionStrict(
	file: SemanticFile,
	node:
		| ESTree.FunctionDeclaration
		| ESTree.FunctionExpression
		| ESTree.ArrowFunctionExpression,
): boolean {
	if (node.body?.type === "BlockStatement") {
		const bodyScope = file.nodeToScope.get(node.body);
		if (bodyScope) {
			return bodyScope.strict;
		}
	}
	const bodyScope = node.body ? file.nodeToScope.get(node.body) : undefined;
	return bodyScope?.strict ?? file.strict;
}

/** Whether code in this function runs sloppy (non-strict). */
function isSloppyFunction(fn: CoreFrontendFunction): boolean {
	return !(fn.strict ?? fn.semanticFile.strict);
}

/**
 * A global *script* top-level `var`/`function` binds a property of the global
 * object (spec: CreateGlobalVarBinding/CreateGlobalFunctionBinding) — observable
 * as `globalThis.x` — in BOTH strict and sloppy mode (GlobalDeclarationInstantiation
 * does not consult strictness here). `let`/`const`/`class` go to the global
 * declarative record (our flat slots), and a module's top-level bindings are
 * module-scoped (also flat slots), so both are excluded. Strict eval declarations
 * stay in the eval environment even when their names match global lexicals.
 */
function isScriptGlobalProperty(
	program: CoreFrontendContext,
	file: SemanticFile,
	binding: Binding,
): boolean {
	return (
		file.type === "script" &&
		!(program.evalCompletion && file.strict && !binding.undeclared) &&
		binding.scopedTo === "global" &&
		(binding.kind === "var" || binding.declarationNode?.type === "FunctionDeclaration")
	);
}

/** SetMutableBinding through the global object's Object Environment Record. */
function emitGlobalPropertyStore(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	cursor: CoreFrontendCursor,
	name: string,
	value: number,
) {
	cursor.block.emitter.emit({
		type: "storeGlobalProperty",
		registers: [value],
		nameStringIndex: getOrCreateStringConstant(program, name),
		declaration: false,
		declarationConfigurable: false,
	});
}

/**
 * The Function.prototype.length value: formal parameters before the first
 * default or rest parameter.
 */
function computeFunctionLength(
	node:
		| ESTree.FunctionDeclaration
		| ESTree.FunctionExpression
		| ESTree.ArrowFunctionExpression,
) {
	let length = 0;
	for (const param of node.params) {
		if (param.type === "AssignmentPattern" || param.type === "RestElement") {
			break;
		}
		length++;
	}

	return length;
}

/**
 * Compile the parameter prelude block(s): the VM places arguments in the first
 * parameterCount registers, the prelude moves them into their binding
 * locations, running destructuring and default value logic on the way.
 *
 * Defaults branch, so the prelude can span multiple blocks. The caller patches
 * the returned cursor with the jump into the function body once that block
 * index is known.
 */
function compileFunctionParams(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	node:
		| ESTree.FunctionDeclaration
		| ESTree.FunctionExpression
		| ESTree.ArrowFunctionExpression,
	beforeParameters?: (cursor: CoreFrontendCursor) => void,
): CoreFrontendCursor {
	const block: CoreFrontendBlock = {
		emitter: unboundCoreEmitter,
	};
	fn.blocks.push(block);
	const cursor: CoreFrontendCursor = { block };

	// Claim the pinned parameter registers up front: destructuring and default
	// expressions allocate registers of their own, so allocating per-parameter
	// inside the loop would break the [0..parameterCount) calling convention.
	const parameterRegisters = node.params.map(() => nextCoreVariable(fn));

	const parameterScope = fn.semanticFile.nodeToScope.get(node);
	if (
		parameterScope &&
		fn.semanticFile.directEvalVariableEnvironments.has(parameterScope.node)
	) {
		ensureDirectEvalVariableRecord(program, fn, parameterScope);
	}

	// The arguments object snapshots the frame arguments, which parameter
	// initialization never mutates; creating it before the parameter logic
	// keeps it available to default value expressions.
	let argumentsBinding = getArgumentsBinding(fn, node);
	const canMapArguments =
		!(fn.strict ?? fn.semanticFile.strict) &&
		node.params.every((param) => param.type === "Identifier");
	const mappedParameterBindings = new Map<number, Binding>();
	if (canMapArguments) {
		const names = new Set<string>();
		for (let i = node.params.length - 1; i >= 0; i--) {
			const param = node.params[i]!;
			if (param.type !== "Identifier" || names.has(param.name)) continue;
			names.add(param.name);
			const binding = fn.semanticFile.nodeToBinding.get(param);
			if (binding) mappedParameterBindings.set(i, binding);
		}
	}
	if (
		argumentsBinding !== undefined &&
		program.facts.world.primordialPolicy === "locked" &&
		fn.semanticFile.argumentsCopyBindings.has(argumentsBinding)
	)
		fn.argumentsCopyPlan = true;
	if (canMapArguments && argumentsBinding && !fn.isGenerator && !fn.isAsync) {
		prepareScalarArguments(
			program,
			fn,
			cursor,
			argumentsBinding,
			mappedParameterBindings,
		);
		if (fn.ownsScalarArguments) argumentsBinding = undefined;
	}
	const materializesArguments =
		fn.argumentsCopyPlan !== true &&
		(argumentsBinding?.usageNodes.some(
			(usage) => fn.semanticFile.staticArgumentsAccesses.get(usage) === undefined,
		) ??
			false);
	const lazilyMaterializesArguments =
		fn.argumentsCopyPlan !== true &&
		argumentsBinding !== undefined &&
		fn.semanticFile.lazyArgumentsBindings.has(argumentsBinding);
	let hasStaticIndex = false;
	let hasElement = false;
	if (argumentsBinding && (!materializesArguments || lazilyMaterializesArguments)) {
		for (const usage of argumentsBinding.usageNodes) {
			const access = staticArgumentsAccess(fn, usage);
			if (access?.kind === "index") hasStaticIndex = true;
			if (access?.kind === "element") hasElement = true;
		}
	}
	const needsStaticFallback = hasStaticIndex;
	// Element reads materialize the binding for other keys, which must be the mapped object.
	if ((materializesArguments || needsStaticFallback || hasElement) && canMapArguments) {
		fn.mappedArguments = true;
		fn.mappedArgumentSlots = new Array<number>(node.params.length).fill(-1);
		for (const [i, binding] of mappedParameterBindings) {
			binding.scopedTo = "captured";
			const location = getOrCreateBindingLocation(program, fn, binding);
			if (location.type !== "captured")
				throw new Error("Mapped parameter must be captured");
			fn.mappedArgumentSlots[i] = location.index;
		}
	}
	if (argumentsBinding && (!materializesArguments || lazilyMaterializesArguments)) {
		let argumentCountRegister: number | undefined;
		const indexRegisters = new Map<number, number>();
		for (const usage of argumentsBinding.usageNodes) {
			const access = staticArgumentsAccess(fn, usage);
			if (!access) continue;
			if (access.kind === "element") {
				if (argumentCountRegister === undefined) {
					argumentCountRegister = nextCoreVariable(fn);
					block.emitter.emit({
						type: "loadArgumentCount",
						registers: [argumentCountRegister],
					});
				}
				(fn.staticArgumentsRegisters ??= new Map()).set(usage, argumentCountRegister);
				if (
					!fn.isGenerator &&
					!fn.isAsync &&
					!fn.mappedArgumentSlots?.some((slot) => slot >= 0)
				) {
					fn.directArgumentElements = true;
					continue;
				}
				// Without these facts the view could not stay virtual and would allocate per call.
				if (
					fn.argumentsElementRegister === undefined &&
					program.facts.world.primordialPolicy === "locked" &&
					compilerFactIsWorldInvariant(program.facts.protectors.get("array-elements"))
				) {
					fn.argumentsElementRegister = nextCoreVariable(fn);
					block.emitter.emit({
						type: "createRestArguments",
						registers: [fn.argumentsElementRegister],
						startIndex: 0,
					});
				}
				continue;
			}
			const mappedBinding =
				access.kind === "index" ? mappedParameterBindings.get(access.index) : undefined;
			if (mappedBinding) {
				(fn.staticMappedArgumentBindings ??= new Map()).set(usage, mappedBinding);
				continue;
			}
			let destination =
				access.kind === "length"
					? argumentCountRegister
					: indexRegisters.get(access.index);
			if (destination === undefined) {
				destination = nextCoreVariable(fn);
				block.emitter.emit(
					access.kind === "length"
						? { type: "loadArgumentCount", registers: [destination] }
						: { type: "loadArgument", registers: [destination], index: access.index },
				);
				if (access.kind === "length") argumentCountRegister = destination;
				else indexRegisters.set(access.index, destination);
			}
			(fn.staticArgumentsRegisters ??= new Map()).set(usage, destination);
		}
	}
	if (argumentsBinding && lazilyMaterializesArguments) {
		if (needsStaticFallback)
			fn.staticArgumentsFallbackRegister = compileUndefined(fn, cursor);
		const empty = nextCoreVariable(fn);
		block.emitter.emit({ type: "createEmpty", registers: [empty] });
		fn.argumentsObjectRegister = empty;
		storeRegisterAtLocation(
			block,
			getOrCreateBindingLocation(program, fn, argumentsBinding),
			empty,
		);
	} else if (argumentsBinding && needsStaticFallback) {
		const emptyFallback = compileUndefined(fn, cursor);
		fn.argumentsObjectRegister = emptyFallback;
		fn.staticArgumentsFallbackRegister = emptyFallback;
	} else if (argumentsBinding && materializesArguments) {
		const destination = nextCoreVariable(fn);
		fn.argumentsObjectRegister = destination;
		block.emitter.emit({
			type: "createArgumentsObject",
			registers: [destination],
		});

		// `arguments` is mutable, so both direct reads and lexical reads from an
		// arrow must use its normal binding storage. Keep argumentsObjectRegister as
		// metadata that prevents optimizations from treating this as an ordinary
		// inlinable function.
		const location = getOrCreateBindingLocation(program, fn, argumentsBinding);
		storeRegisterAtLocation(block, location, destination);
	}

	// When a nested arrow captures this function's `this` lexically, semantic
	// analysis put an implicit `this` binding on this (non-arrow) function's scope.
	// Snapshot `this` into its captured slot at entry — before the body (and any
	// nested arrow) is compiled — so the slot's owner is this function and the
	// arrow's `loadCaptured` walks to it. (Arrows never own such a binding.)
	const thisBinding = getLexicalThisBinding(fn, node);
	const sharedThisBinding = fn.classContext?.isConstructor
		? fn.classContext.superThisStateBinding
		: undefined;
	if (sharedThisBinding) {
		const state = nextCoreVariable(fn);
		const empty = nextCoreVariable(fn);
		block.emitter.emit(
			{ type: "createObject", registers: [state] },
			{ type: "createEmpty", registers: [empty] },
		);
		const key = compileStaticString(program, fn, cursor, CORE_SUPER_THIS_STATE_KEY);
		block.emitter.emit({ type: "storeProperty", registers: [state, key, empty] });
		storeRegisterAtLocation(
			block,
			getOrCreateBindingLocation(program, fn, sharedThisBinding),
			state,
		);
	} else if (thisBinding && thisBinding.scopedTo === "captured") {
		const location = getOrCreateBindingLocation(program, fn, thisBinding);
		if (fn.classContext?.isConstructor && fn.classContext.isDerivedConstructor) {
			// A derived constructor's `this` is uninitialized until super() (which
			// stores the cell — see compileSuperCall). loadThis would throw here, so
			// seed the cell with the EMPTY sentinel; a nested arrow reading `this`
			// before super() then throws via the cell, matching direct access.
			const emptyRegister = nextCoreVariable(fn);
			block.emitter.emit({ type: "createEmpty", registers: [emptyRegister] });
			storeRegisterAtLocation(block, location, emptyRegister);
			// Stash so compileSuperCall can refresh the cell once super() binds this.
			fn.lexicalThisBinding = thisBinding;
		} else {
			const thisRegister = nextCoreVariable(fn);
			block.emitter.emit({ type: "loadThis", registers: [thisRegister] });
			storeRegisterAtLocation(block, location, thisRegister);
		}
	}

	// When a nested arrow captures this function's `new.target` lexically, snapshot
	// it into its captured slot at entry. new.target is fixed for the activation
	// (set at [[Construct]], undefined otherwise), so the entry snapshot is valid
	// even for a derived constructor.
	const newTargetBinding =
		(fn.classContext?.isConstructor
			? fn.classContext.superNewTargetBinding
			: undefined) ?? getLexicalNewTargetBinding(fn, node);
	if (newTargetBinding && newTargetBinding.scopedTo === "captured") {
		const newTargetRegister = nextCoreVariable(fn);
		block.emitter.emit({ type: "loadNewTarget", registers: [newTargetRegister] });
		storeRegisterAtLocation(
			block,
			getOrCreateBindingLocation(program, fn, newTargetBinding),
			newTargetRegister,
		);
	}

	// A named function expression binds its own name to the closure in an immutable
	// binding scoped to its body (CreateImmutableBinding + InitializeBinding), so
	// the body can reference itself (recursion). Initialize that binding to the
	// callee at entry. Only named function/generator/async EXPRESSIONS carry an
	// immutableSelfReference binding (mapped from the function node); declarations
	// bind their name in the parent scope and need no entry init, and shadowing by a
	// same-named parameter simply leaves this store's location unread.
	const selfNameBinding = fn.semanticFile.nodeToBinding.get(node);
	if (selfNameBinding?.immutableSelfReference) {
		const calleeRegister = nextCoreVariable(fn);
		block.emitter.emit({ type: "loadCallee", registers: [calleeRegister] });
		storeRegisterAtLocation(
			block,
			getOrCreateBindingLocation(program, fn, selfNameBinding),
			calleeRegister,
		);
	}

	beforeParameters?.(cursor);

	// Parameter TDZ: parameters initialize left to right, so a default that reads
	// a not-yet-initialized (or its own) parameter is a ReferenceError. Seed
	// simple identifier parameter slots with EMPTY before processing so such a
	// read hits the dead zone; the guard is emitted in compileIdentifier while
	// inParameterExpression. Only needed when a parameter has a default.
	if (node.params.some((param) => param.type === "AssignmentPattern")) {
		for (const param of node.params) {
			const id =
				param.type === "Identifier"
					? param
					: param.type === "AssignmentPattern" && param.left.type === "Identifier"
						? param.left
						: undefined;
			if (!id) {
				continue;
			}
			const binding = fn.semanticFile.nodeToBinding.get(id);
			if (!binding || binding.undeclared) {
				continue;
			}
			const empty = nextCoreVariable(fn);
			cursor.block.emitter.emit({ type: "createEmpty", registers: [empty] });
			storeRegisterAtLocation(
				cursor.block,
				getOrCreateBindingLocation(program, fn, binding),
				empty,
			);
		}
	}

	// A direct eval anywhere in these parameter expressions is in a
	// parameter-expression context (see CoreFrontendFunction.inParameterExpression). Nested
	// function/arrow bodies get their own CoreFrontendFunction, so the flag does not leak
	// into them.
	const savedInParams = fn.inParameterExpression;
	fn.inParameterExpression = true;
	for (let i = 0; i < node.params.length; i++) {
		const param = node.params[i]!;

		if (param.type === "RestElement") {
			// The pinned register holds a stray positional argument; replace it
			// with the collected rest array.
			const rest = nextCoreVariable(fn);
			cursor.block.emitter.emit({
				type: "createRestArguments",
				registers: [rest],
				startIndex: i,
			});
			compilePatternTarget(program, fn, cursor, param.argument, rest);
			continue;
		}

		compilePatternTarget(program, fn, cursor, param, parameterRegisters[i]!);
	}
	fn.inParameterExpression = savedInParams;

	return cursor;
}

/**
 * Initialize a destructuring target with the given value register. Handles
 * both binding patterns (parameters, declarations, catch) and assignment
 * patterns, where targets may also be member expressions.
 */
function compilePatternTarget(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	cursor: CoreFrontendCursor,
	target: ESTree.Node,
	value: number,
	// Forwarded to the leaf: true for a destructuring *assignment* target (so a
	// const leaf throws), false for a binding initializer. See
	// compileStaticIdentifierTarget.
	isAssign = false,
) {
	switch (target.type) {
		case "Identifier": {
			compileIdentifierTarget(program, fn, cursor, target, value, isAssign);
			break;
		}
		case "MemberExpression": {
			if (target.property.type === "PrivateIdentifier") {
				const reference = compilePrivateMemberReference(program, fn, cursor, target);
				compilePrivateMemberStore(
					program,
					fn,
					cursor,
					reference.object,
					reference.name,
					value,
				);
				break;
			}
			const member = compileMemberObjectAndKey(program, fn, cursor, target);
			if (member.object === -1 || member.key === -1) {
				break;
			}
			compileMemberStore(cursor, member, value);
			break;
		}
		case "AssignmentPattern": {
			const resolved = target.right
				? compileDefaultedValue(
						program,
						fn,
						cursor,
						value,
						target.right,
						// NamedEvaluation: anonymous defaults take the target name.
						target.left.type === "Identifier" ? target.left.name : undefined,
					)
				: value;
			compilePatternTarget(program, fn, cursor, target.left, resolved, isAssign);
			break;
		}
		case "ObjectPattern": {
			compileObjectPatternTarget(program, fn, cursor, target, value, isAssign);
			break;
		}
		case "ArrayPattern": {
			compileArrayPatternTarget(program, fn, cursor, target, value, isAssign);
			break;
		}
		case "CallExpression": {
			// A CallExpression is not a valid assignment target (AssignmentTargetType
			// is invalid, 13.15.1), so `[f() = 1] = x` / `[(f()), b] = y` are early
			// SyntaxErrors. meriyah in webcompat mode fails to reject these, so
			// enforce the early error here (only in a destructuring *assignment*).
			if (isAssign) {
				throw new SyntaxDiagnostic("parse", "Invalid destructuring assignment target");
			}
			break;
		}
		default:
			break;
	}
}

/**
 * Store a value register at an identifier target, with the same unresolvable
 * reference semantics as identifier assignment.
 */
function compileIdentifierTarget(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	cursor: CoreFrontendCursor,
	identifier: ESTree.Identifier,
	value: number,
	isAssign = false,
) {
	if (identifierUsesDynamicEnvironment(program, fn, identifier)) {
		compileWithDynamicWrite(program, fn, cursor, identifier, value, isAssign);
		return;
	}
	compileStaticIdentifierTarget(program, fn, cursor, identifier, value, isAssign);
}

/**
 * A `with`-intercepted write: if some active with-object provides the name, set
 * it there (withSet writes `true` to the found flag); otherwise fall back to the
 * static store.
 */
function compileWithDynamicWrite(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	cursor: CoreFrontendCursor,
	identifier: ESTree.Identifier,
	value: number,
	isAssign = false,
) {
	const found = nextCoreVariable(fn);
	cursor.block.emitter.emit({
		type: "withSet",
		registers: [found, value],
		nameStringIndex: getOrCreateStringConstant(program, identifier.name),
		...(isSloppyFunction(fn) ? {} : { strict: true as const }),
	});

	const skipJump: Extract<CompilerInstruction, { type: "jumpIf" }> = {
		type: "jumpIf",
		registers: [found],
		blocks: [-1],
	};
	const fallbackJump: Extract<CompilerInstruction, { type: "jump" }> = {
		type: "jump",
		blocks: [-1],
	};
	cursor.block.emitter.emit(skipJump, fallbackJump);

	const fallbackIdx = fn.blocks.push({ emitter: unboundCoreEmitter }) - 1;
	cursor.block = fn.blocks[fallbackIdx]!;
	compileStaticIdentifierTarget(program, fn, cursor, identifier, value, isAssign);
	const fallbackJoin: Extract<CompilerInstruction, { type: "jump" }> = {
		type: "jump",
		blocks: [-1],
	};
	cursor.block.emitter.emit(fallbackJoin);

	const joinIdx = fn.blocks.push({ emitter: unboundCoreEmitter }) - 1;
	skipJump.blocks[0] = joinIdx;
	fallbackJump.blocks[0] = fallbackIdx;
	fallbackJoin.blocks[0] = joinIdx;
	cursor.block = fn.blocks[joinIdx]!;
}

/**
 * A `with`-intercepted identifier assignment with spec-correct reference
 * ordering: the reference base (the with-object providing the name, or none) is
 * resolved BEFORE the right-hand side, then GetValue/PutValue operate on that
 * captured base. This matters when the RHS deletes or replaces the binding
 * (`with(scope){ x = (delete scope.x, 2) }` must still write `scope.x`), which
 * the withSet-after-RHS path in `compileWithDynamicWrite` gets wrong.
 */
function compileWithDynamicAssignment(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	cursor: CoreFrontendCursor,
	assignmentExpression: ESTree.AssignmentExpression,
	left: ESTree.Identifier,
): number {
	const nameStringIndex = getOrCreateStringConstant(program, left.name);
	const base = nextCoreVariable(fn);
	cursor.block.emitter.emit({
		type: "withResolveBase",
		registers: [base, nextCoreVariable(fn)],
		nameStringIndex,
	});
	const key = nextCoreVariable(fn);
	cursor.block.emitter.emit({
		type: "createString",
		registers: [key],
		stringIndex: nameStringIndex,
	});
	const empty = nextCoreVariable(fn);
	cursor.block.emitter.emit({ type: "isEmpty", registers: [empty, base] });
	const missJump: Extract<CompilerInstruction, { type: "jumpIf" }> = {
		type: "jumpIf",
		registers: [empty],
		blocks: [-1],
	};
	const foundJump: Extract<CompilerInstruction, { type: "jump" }> = {
		type: "jump",
		blocks: [-1],
	};
	cursor.block.emitter.emit(missJump, foundJump);
	const result = nextCoreVariable(fn);

	const compileValue = (branch: CoreFrontendCursor, current?: number): number => {
		const right = compileExpression(
			program,
			fn,
			branch,
			assignmentExpression.right,
			assignmentTargetName(assignmentExpression, left.name),
		);
		if (assignmentExpression.operator === "=") return right;
		const value = nextCoreVariable(fn);
		branch.block.emitter.emit({
			type: "binary",
			registers: [value, current!, right],
			operator: assignmentOperatorToBinaryOperator(assignmentExpression.operator),
		});
		return value;
	};

	const foundIndex = fn.blocks.push({ emitter: unboundCoreEmitter }) - 1;
	const foundCursor = { block: fn.blocks[foundIndex]! };
	let foundCurrent: number | undefined;
	if (assignmentExpression.operator !== "=") {
		foundCurrent = compileWithBindingValue(program, fn, foundCursor, base, key, left);
	}
	const foundValue = compileValue(foundCursor, foundCurrent);
	compileWithBaseStore(program, fn, foundCursor, base, key, left, foundValue);
	foundCursor.block.emitter.emit({ type: "move", registers: [result, foundValue] });
	const foundJoin: Extract<CompilerInstruction, { type: "jump" }> = {
		type: "jump",
		blocks: [-1],
	};
	foundCursor.block.emitter.emit(foundJoin);

	const missIndex = fn.blocks.push({ emitter: unboundCoreEmitter }) - 1;
	const missCursor = { block: fn.blocks[missIndex]! };
	const missCurrent =
		assignmentExpression.operator === "="
			? undefined
			: compileStaticIdentifier(program, fn, missCursor, left);
	const missValue = compileValue(missCursor, missCurrent);
	compileStaticIdentifierTarget(program, fn, missCursor, left, missValue, true);
	missCursor.block.emitter.emit({ type: "move", registers: [result, missValue] });
	const missJoin: Extract<CompilerInstruction, { type: "jump" }> = {
		type: "jump",
		blocks: [-1],
	};
	missCursor.block.emitter.emit(missJoin);

	const joinIndex = fn.blocks.push({ emitter: unboundCoreEmitter }) - 1;
	missJump.blocks[0] = missIndex;
	foundJump.blocks[0] = foundIndex;
	foundJoin.blocks[0] = joinIndex;
	missJoin.blocks[0] = joinIndex;
	cursor.block = fn.blocks[joinIndex]!;
	return result;
}

/**
 * Read `name` from a captured with-base: if `base` is a real object (not the
 * EMPTY sentinel) read the property off it (running any getter); otherwise
 * resolve the static binding. Both paths join into one result register.
 */
function compileWithBaseRead(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	cursor: CoreFrontendCursor,
	base: number,
	key: number,
	identifier: ESTree.Identifier,
): number {
	const result = nextCoreVariable(fn);
	const emptyFlag = nextCoreVariable(fn);
	cursor.block.emitter.emit({ type: "isEmpty", registers: [emptyFlag, base] });

	const missJump: Extract<CompilerInstruction, { type: "jumpIf" }> = {
		type: "jumpIf",
		registers: [emptyFlag],
		blocks: [-1],
	};
	const foundJump: Extract<CompilerInstruction, { type: "jump" }> = {
		type: "jump",
		blocks: [-1],
	};
	cursor.block.emitter.emit(missJump, foundJump);

	// Found: [[Get]] the property off the captured base object.
	const foundIdx = fn.blocks.push({ emitter: unboundCoreEmitter }) - 1;
	cursor.block = fn.blocks[foundIdx]!;
	cursor.block.emitter.emit({
		type: "loadProperty",
		registers: [result, base, key],
	});
	const foundJoin: Extract<CompilerInstruction, { type: "jump" }> = {
		type: "jump",
		blocks: [-1],
	};
	cursor.block.emitter.emit(foundJoin);

	// Miss: resolve the static binding into the same result register.
	const missIdx = fn.blocks.push({ emitter: unboundCoreEmitter }) - 1;
	cursor.block = fn.blocks[missIdx]!;
	const staticValue = compileStaticIdentifier(program, fn, cursor, identifier);
	cursor.block.emitter.emit({ type: "move", registers: [result, staticValue] });
	const missJoin: Extract<CompilerInstruction, { type: "jump" }> = {
		type: "jump",
		blocks: [-1],
	};
	cursor.block.emitter.emit(missJoin);

	const joinIdx = fn.blocks.push({ emitter: unboundCoreEmitter }) - 1;
	foundJump.blocks[0] = foundIdx;
	missJump.blocks[0] = missIdx;
	foundJoin.blocks[0] = joinIdx;
	missJoin.blocks[0] = joinIdx;
	cursor.block = fn.blocks[joinIdx]!;
	return result;
}

/**
 * Store `value` to a captured with-base: if `base` is a real object (not EMPTY)
 * call the Object Environment Record's SetMutableBinding semantics; otherwise
 * fall back to the static store. A strict nested function can resolve through a
 * `with` environment even though the `with` statement itself is sloppy-only.
 */
/*
 * GetBindingValue on a with-object: HasProperty runs again before Get, so a
 * binding removed since it resolved reads as undefined, or throws a
 * ReferenceError in strict code.
 */
function compileWithBindingValue(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	cursor: CoreFrontendCursor,
	base: number,
	key: number,
	identifier: ESTree.Identifier,
): number {
	const result = nextCoreVariable(fn);
	const present = nextCoreVariable(fn);
	cursor.block.emitter.emit({
		type: "binary",
		registers: [present, key, base],
		operator: "in",
	});
	const presentJump: Extract<CompilerInstruction, { type: "jumpIf" }> = {
		type: "jumpIf",
		registers: [present],
		blocks: [-1],
	};
	const absentJump: Extract<CompilerInstruction, { type: "jump" }> = {
		type: "jump",
		blocks: [-1],
	};
	cursor.block.emitter.emit(presentJump, absentJump);

	const presentIdx = fn.blocks.push({ emitter: unboundCoreEmitter }) - 1;
	presentJump.blocks[0] = presentIdx;
	const presentBlock = fn.blocks[presentIdx]!;
	presentBlock.emitter.emit({ type: "loadProperty", registers: [result, base, key] });
	const presentDone: Extract<CompilerInstruction, { type: "jump" }> = {
		type: "jump",
		blocks: [-1],
	};
	presentBlock.emitter.emit(presentDone);

	const absentIdx = fn.blocks.push({ emitter: unboundCoreEmitter }) - 1;
	absentJump.blocks[0] = absentIdx;
	const absentCursor: CoreFrontendCursor = { block: fn.blocks[absentIdx]! };
	if (isSloppyFunction(fn)) {
		const undefinedRegister = compileUndefined(fn, absentCursor);
		absentCursor.block.emitter.emit({
			type: "move",
			registers: [result, undefinedRegister],
		});
	} else {
		absentCursor.block.emitter.emit({
			type: "loadUndeclared",
			registers: [result],
			nameStringIndex: getOrCreateStringConstant(program, identifier.name),
		});
	}
	const absentDone: Extract<CompilerInstruction, { type: "jump" }> = {
		type: "jump",
		blocks: [-1],
	};
	absentCursor.block.emitter.emit(absentDone);

	const joinIdx = fn.blocks.push({ emitter: unboundCoreEmitter }) - 1;
	presentDone.blocks[0] = joinIdx;
	absentDone.blocks[0] = joinIdx;
	cursor.block = fn.blocks[joinIdx]!;
	return result;
}

function compileWithBaseStore(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	cursor: CoreFrontendCursor,
	base: number,
	key: number,
	identifier: ESTree.Identifier,
	value: number,
) {
	const emptyFlag = nextCoreVariable(fn);
	cursor.block.emitter.emit({ type: "isEmpty", registers: [emptyFlag, base] });

	const missJump: Extract<CompilerInstruction, { type: "jumpIf" }> = {
		type: "jumpIf",
		registers: [emptyFlag],
		blocks: [-1],
	};
	const foundJump: Extract<CompilerInstruction, { type: "jump" }> = {
		type: "jump",
		blocks: [-1],
	};
	cursor.block.emitter.emit(missJump, foundJump);

	// Found: SetMutableBinding on the captured with-object. In strict code a
	// binding that vanished between GetValue and PutValue (a getter that deleted
	// it during a compound read) is unresolvable, so PutValue re-checks
	// HasProperty and throws a ReferenceError instead of recreating the property.
	const foundIdx = fn.blocks.push({ emitter: unboundCoreEmitter }) - 1;
	cursor.block = fn.blocks[foundIdx]!;
	const stillExists = nextCoreVariable(fn);
	cursor.block.emitter.emit({
		type: "binary",
		registers: [stillExists, key, base],
		operator: "in",
	});
	let throwJoin: Extract<CompilerInstruction, { type: "jump" }> | undefined;
	if (!isSloppyFunction(fn)) {
		const storeJump: Extract<CompilerInstruction, { type: "jumpIf" }> = {
			type: "jumpIf",
			registers: [stillExists],
			blocks: [-1],
		};
		const throwJump: Extract<CompilerInstruction, { type: "jump" }> = {
			type: "jump",
			blocks: [-1],
		};
		cursor.block.emitter.emit(storeJump, throwJump);

		const throwIdx = fn.blocks.push({ emitter: unboundCoreEmitter }) - 1;
		cursor.block = fn.blocks[throwIdx]!;
		const undeclared = nextCoreVariable(fn);
		cursor.block.emitter.emit({
			type: "loadUndeclared",
			registers: [undeclared],
			nameStringIndex: getOrCreateStringConstant(program, identifier.name),
		});
		throwJoin = { type: "jump", blocks: [-1] };
		cursor.block.emitter.emit(throwJoin);

		const storeIdx = fn.blocks.push({ emitter: unboundCoreEmitter }) - 1;
		storeJump.blocks[0] = storeIdx;
		throwJump.blocks[0] = throwIdx;
		cursor.block = fn.blocks[storeIdx]!;
	}
	cursor.block.emitter.emit({
		type: "storeProperty",
		registers: [base, key, value],
	});
	const foundJoin: Extract<CompilerInstruction, { type: "jump" }> = {
		type: "jump",
		blocks: [-1],
	};
	cursor.block.emitter.emit(foundJoin);

	// Miss: static store.
	const missIdx = fn.blocks.push({ emitter: unboundCoreEmitter }) - 1;
	cursor.block = fn.blocks[missIdx]!;
	compileStaticIdentifierTarget(program, fn, cursor, identifier, value, true);
	const missJoin: Extract<CompilerInstruction, { type: "jump" }> = {
		type: "jump",
		blocks: [-1],
	};
	cursor.block.emitter.emit(missJoin);

	const joinIdx = fn.blocks.push({ emitter: unboundCoreEmitter }) - 1;
	foundJump.blocks[0] = foundIdx;
	missJump.blocks[0] = missIdx;
	foundJoin.blocks[0] = joinIdx;
	missJoin.blocks[0] = joinIdx;
	if (throwJoin) {
		throwJoin.blocks[0] = joinIdx;
	}
	cursor.block = fn.blocks[joinIdx]!;
}

function compileStaticIdentifierTarget(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	cursor: CoreFrontendCursor,
	identifier: ESTree.Identifier,
	value: number,
	// True when this identifier is an assignment target (a destructuring
	// *assignment*), false when it is a binding initializer (a declaration or
	// parameter pattern). Only an assignment to a const is a TypeError; the
	// initializer store that sets a const's value is legal.
	isAssign = false,
) {
	const binding = fn.semanticFile.nodeToBinding.get(identifier);
	if (!binding) {
		throw new Error(`No binding found for pattern target ${identifier.name}`);
	}
	const hostGlobalLocation = retainHostGlobal(program, binding)
		? globalPropertyLocation(program, binding.name)
		: null;

	if (isAssign) {
		emitWriteTdzGuard(program, fn, cursor.block, binding, hostGlobalLocation);
	}

	if (isAssign && binding.kind === "const" && !binding.undeclared) {
		// Destructuring assignment to a const binding is a TypeError, matching the
		// plain-assignment path (PutValue → SetMutableBinding on an immutable
		// binding). The right-hand side / iterator steps have already run.
		emitThrowTypeError(program, fn, cursor, "Assignment to constant variable.");
		return;
	}

	if (
		(binding.undeclared || isDirectEvalVarBindingValue(program, fn, binding)) &&
		!compilerPrivateIntrinsics.has(binding.name)
	) {
		// A statically-undeclared name can still resolve through the global object's
		// Object Environment Record. The runtime store checks whether the property
		// exists and throws for an actually-unresolvable strict assignment.
		emitGlobalPropertyStore(program, fn, cursor, binding.name, value);
		return;
	}

	const location = hostGlobalLocation ?? getOrCreateBindingLocation(program, fn, binding);
	storeRegisterAtLocation(cursor.block, location, value);
}

/**
 * Resolve a default value: `target = expr` initializes from expr only when the
 * value is undefined. Same branch-and-join structure as ternaries.
 */
function compileDefaultedValue(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	cursor: CoreFrontendCursor,
	value: number,
	defaultExpression: ESTree.Expression,
	nameHint?: string,
): number {
	const result = nextCoreVariable(fn);
	cursor.block.emitter.emit({
		type: "move",
		registers: [result, value],
	});

	const undefinedRegister = compileUndefined(fn, cursor);
	const condition = nextCoreVariable(fn);
	cursor.block.emitter.emit({
		type: "binary",
		registers: [condition, value, undefinedRegister],
		operator: "===",
	});

	const defaultJump: Extract<CompilerInstruction, { type: "jumpIf" }> = {
		type: "jumpIf",
		registers: [condition],
		blocks: [-1],
	};
	const skipJump: Extract<CompilerInstruction, { type: "jump" }> = {
		type: "jump",
		blocks: [-1],
	};
	cursor.block.emitter.emit(defaultJump, skipJump);

	const defaultIdx = fn.blocks.push({ emitter: unboundCoreEmitter }) - 1;
	cursor.block = fn.blocks[defaultIdx]!;
	const defaultValue = compileExpression(
		program,
		fn,
		cursor,
		defaultExpression,
		nameHint,
	);
	cursor.block.emitter.emit({
		type: "move",
		registers: [result, defaultValue],
	});
	const joinJump: Extract<CompilerInstruction, { type: "jump" }> = {
		type: "jump",
		blocks: [-1],
	};
	cursor.block.emitter.emit(joinJump);

	const joinIdx = fn.blocks.push({ emitter: unboundCoreEmitter }) - 1;
	defaultJump.blocks[0] = defaultIdx;
	skipJump.blocks[0] = joinIdx;
	joinJump.blocks[0] = joinIdx;
	cursor.block = fn.blocks[joinIdx]!;

	return result;
}

function compileObjectPatternTarget(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	cursor: CoreFrontendCursor,
	pattern: ESTree.ObjectPattern,
	value: number,
	isAssign = false,
) {
	// Nil sources throw even when the pattern reads no properties.
	cursor.block.emitter.emit({
		type: "requireCoercible",
		registers: [value],
	});

	// Keys consumed by earlier properties are excluded from the rest copy.
	const consumedKeys: Array<number> = [];

	for (const property of pattern.properties) {
		if (property.type === "RestElement") {
			const privateTarget = isAssign
				? privateAssignmentMemberTarget(property.argument)
				: undefined;
			const privateReference = privateTarget
				? compilePrivateMemberReference(program, fn, cursor, privateTarget)
				: undefined;
			const rest = nextCoreVariable(fn);
			cursor.block.emitter.emit({
				type: "copyDataProperties",
				registers: [rest, value, ...consumedKeys],
			});
			if (privateReference) {
				compilePrivateMemberStore(
					program,
					fn,
					cursor,
					privateReference.object,
					privateReference.name,
					rest,
				);
			} else {
				compilePatternTarget(program, fn, cursor, property.argument, rest, isAssign);
			}
			continue;
		}

		if (property.type !== "Property") {
			continue;
		}

		const name =
			!property.computed && property.key.type === "Identifier"
				? property.key.name
				: property.key.type === "Literal" && typeof property.key.value === "string"
					? property.key.value
					: undefined;
		if (name !== undefined || property.computed)
			retainLanguageMember(program, name, false);
		if (name === GET_BUILTIN_MODULE) program.opaqueBuiltinLookup = true;
		let key = compilePropertyKey(program, fn, cursor, property);
		if (key === -1) {
			continue;
		}
		if (property.computed) {
			// PropertyName evaluation applies ToPropertyKey once. Reuse that
			// canonical string/symbol for both the property read and the later
			// rest-exclusion list so an observable coercion cannot run twice.
			const propertyKey = nextCoreVariable(fn);
			cursor.block.emitter.emit({
				type: "toPropertyKey",
				registers: [propertyKey, value, key],
			});
			key = propertyKey;
		}
		consumedKeys.push(key);
		// KeyedDestructuringAssignmentEvaluation evaluates a non-pattern target
		// reference before GetV: a member's object and raw key (PutValue applies
		// ToPropertyKey later), a with-provided name's base. Preserve the private
		// receiver now, but defer the brand-checked PrivateSet until after the
		// source getter and initializer.
		const target =
			property.value.type === "AssignmentPattern" ? property.value.left : property.value;
		const privateTarget = isAssign
			? privateAssignmentMemberTarget(property.value)
			: undefined;
		const privateReference = privateTarget
			? compilePrivateMemberReference(program, fn, cursor, privateTarget)
			: undefined;
		const memberReference =
			isAssign && !privateReference && target.type === "MemberExpression"
				? compileMemberObjectAndKey(program, fn, cursor, target)
				: undefined;
		const withReference =
			target.type === "Identifier" &&
			identifierUsesDynamicEnvironment(program, fn, target)
				? compileWithReferenceBase(program, fn, cursor, target)
				: undefined;

		const propertyValue = nextCoreVariable(fn);
		cursor.block.emitter.emit({
			type: "loadProperty",
			registers: [propertyValue, value, key],
		});
		if (!privateReference && !memberReference && !withReference) {
			compilePatternTarget(program, fn, cursor, property.value, propertyValue, isAssign);
			continue;
		}
		const assignedValue =
			property.value.type === "AssignmentPattern" && property.value.right
				? compileDefaultedValue(
						program,
						fn,
						cursor,
						propertyValue,
						property.value.right,
						target.type === "Identifier" ? target.name : undefined,
					)
				: propertyValue;
		if (privateReference) {
			compilePrivateMemberStore(
				program,
				fn,
				cursor,
				privateReference.object,
				privateReference.name,
				assignedValue,
			);
		} else if (memberReference) {
			if (memberReference.object !== -1 && memberReference.key !== -1)
				compileMemberStore(cursor, memberReference, assignedValue);
		} else if (withReference && target.type === "Identifier") {
			compileWithBaseStore(
				program,
				fn,
				cursor,
				withReference.base,
				withReference.key,
				target,
				assignedValue,
			);
		}
	}
}

/** ResolveBinding for a name a `with` object may provide, ahead of evaluating its value. */
function compileWithReferenceBase(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	cursor: CoreFrontendCursor,
	identifier: ESTree.Identifier,
): { readonly base: number; readonly key: number } {
	const nameStringIndex = getOrCreateStringConstant(program, identifier.name);
	const base = nextCoreVariable(fn);
	cursor.block.emitter.emit({
		type: "withResolveBase",
		registers: [base, nextCoreVariable(fn)],
		nameStringIndex,
	});
	const key = nextCoreVariable(fn);
	cursor.block.emitter.emit({
		type: "createString",
		registers: [key],
		stringIndex: nameStringIndex,
	});
	return { base, key };
}

function privateAssignmentMemberTarget(
	target: ESTree.Node,
): ESTree.MemberExpression | undefined {
	const assignmentTarget = target.type === "AssignmentPattern" ? target.left : target;
	return assignmentTarget.type === "MemberExpression" &&
		assignmentTarget.property.type === "PrivateIdentifier"
		? assignmentTarget
		: undefined;
}

/**
 * Drain an iterator into array[index++] with a step loop. The loop-carried
 * registers survive the back edge because multi-block registers are never
 * freed by the allocator.
 */
function compileIteratorDrainInto(
	fn: CoreFrontendFunction,
	cursor: CoreFrontendCursor,
	array: number,
	index: number,
	one: number,
	iteratorRegister: number,
	nextRegister: number,
	doneRegister = nextCoreVariable(fn),
) {
	const headerIdx = fn.blocks.push({ emitter: unboundCoreEmitter }) - 1;
	cursor.block.emitter.emit({
		type: "jump",
		blocks: [headerIdx],
	});

	const header = fn.blocks[headerIdx]!;
	const valueRegister = nextCoreVariable(fn);
	header.emitter.emit({
		type: "iteratorStep",
		registers: [valueRegister, doneRegister, iteratorRegister, nextRegister],
	});
	const exitJump: Extract<CompilerInstruction, { type: "jumpIf" }> = {
		type: "jumpIf",
		registers: [doneRegister],
		blocks: [-1],
	};
	header.emitter.emit(exitJump);

	const bodyIdx = fn.blocks.push({ emitter: unboundCoreEmitter }) - 1;
	header.emitter.emit({
		type: "jump",
		blocks: [bodyIdx],
	});
	const body = fn.blocks[bodyIdx]!;
	body.emitter.emit({
		type: "defineProperty",
		registers: [array, index, valueRegister],
		enumerable: true,
	});
	// Increment in place: index is loop-carried.
	body.emitter.emit({
		type: "binary",
		registers: [index, index, one],
		operator: "+",
	});
	body.emitter.emit({
		type: "jump",
		blocks: [headerIdx],
	});

	const afterIdx = fn.blocks.push({ emitter: unboundCoreEmitter }) - 1;
	exitJump.blocks[0] = afterIdx;
	cursor.block = fn.blocks[afterIdx]!;
}

/**
 * Drain the rest of an iterator into a fresh array.
 */
function compileIteratorRest(
	fn: CoreFrontendFunction,
	cursor: CoreFrontendCursor,
	iteratorRegister: number,
	nextRegister: number,
	doneRegister?: number,
): number {
	const rest = nextCoreVariable(fn);
	cursor.block.emitter.emit({
		type: "createArray",
		registers: [rest],
		length: 0,
	});
	const index = compileNumberLiteral(fn, cursor, 0);
	const one = compileNumberLiteral(fn, cursor, 1);
	compileIteratorDrainInto(
		fn,
		cursor,
		rest,
		index,
		one,
		iteratorRegister,
		nextRegister,
		doneRegister,
	);

	return rest;
}

/**
 * Run assignment-target evaluation in a protected range. Iterator steps stay
 * outside this helper: a throw from next() must not close the iterator.
 */
function compileWithIteratorCloseOnThrow(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	cursor: CoreFrontendCursor,
	iteratorRegister: number,
	compileTarget: () => void,
	doneRegister?: number,
): void {
	const tryBegin: Extract<CompilerInstruction, { type: "tryBegin" }> = {
		type: "tryBegin",
		blocks: [-1, -1],
	};
	cursor.block.emitter.emit(tryBegin);

	compileTarget();

	const tryExit: CoreFrontendBlock = { emitter: unboundCoreEmitter };
	const tryExitIdx = fn.blocks.push(tryExit) - 1;
	tryExit.emitter.emit({ type: "tryEnd" });
	tryBegin.blocks[1] = tryExitIdx;
	cursor.block.emitter.emit({ type: "jump", blocks: [tryExitIdx] });

	const handler: CoreFrontendBlock = { emitter: unboundCoreEmitter };
	tryBegin.blocks[0] = fn.blocks.push(handler) - 1;
	const caught = nextCoreVariable(fn);
	handler.emitter.emit({ type: "catch", registers: [caught] });

	const rethrowBlock = emitIteratorCloseForCompletion(
		program,
		fn,
		handler,
		iteratorRegister,
		false,
		doneRegister,
	);
	rethrowBlock.emitter.emit({ type: "throw", registers: [caught] });

	const continuationIdx = fn.blocks.push({ emitter: unboundCoreEmitter }) - 1;
	tryExit.emitter.emit({ type: "jump", blocks: [continuationIdx] });
	cursor.block = fn.blocks[continuationIdx]!;
}

/**
 * Evaluate an assignment element's member reference before consuming its
 * iterator. The raw key is deliberately not coerced here; PutValue performs
 * ToPropertyKey later. Locals carry the reference across tryEnd's invisible edge.
 */
function compileCapturedMemberReference(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	cursor: CoreFrontendCursor,
	target: ESTree.MemberExpression,
	iteratorRegister: number,
	doneRegister?: number,
): CompiledMemberReference | CompiledPrivateMemberReference {
	if (target.property.type === "PrivateIdentifier") {
		const objectSlot = fn.nextLocalIndex++;
		compileWithIteratorCloseOnThrow(
			program,
			fn,
			cursor,
			iteratorRegister,
			() => {
				const reference = compilePrivateMemberReference(program, fn, cursor, target);
				cursor.block.emitter.emit({
					type: "storeLocal",
					registers: [reference.object],
					index: objectSlot,
				});
			},
			doneRegister,
		);

		const capturedObject = nextCoreVariable(fn);
		cursor.block.emitter.emit({
			type: "loadLocal",
			registers: [capturedObject],
			index: objectSlot,
		});
		return { object: capturedObject, name: `#${target.property.name}` };
	}

	let compiled: CompiledMemberReference = { object: -1, key: -1 };
	let slots: { object: number; key: number; receiver?: number } | undefined;

	compileWithIteratorCloseOnThrow(
		program,
		fn,
		cursor,
		iteratorRegister,
		() => {
			compiled = compileMemberObjectAndKey(program, fn, cursor, target);
			if (compiled.object === -1 || compiled.key === -1) {
				return;
			}

			slots = {
				object: fn.nextLocalIndex++,
				key: fn.nextLocalIndex++,
				receiver: compiled.receiver === undefined ? undefined : fn.nextLocalIndex++,
			};
			cursor.block.emitter.emit(
				{
					type: "storeLocal",
					registers: [compiled.object],
					index: slots.object,
				},
				{ type: "storeLocal", registers: [compiled.key], index: slots.key },
			);
			if (compiled.receiver !== undefined && slots.receiver !== undefined) {
				cursor.block.emitter.emit({
					type: "storeLocal",
					registers: [compiled.receiver],
					index: slots.receiver,
				});
			}
		},
		doneRegister,
	);

	if (!slots) {
		return compiled;
	}

	const object = nextCoreVariable(fn);
	const key = nextCoreVariable(fn);
	cursor.block.emitter.emit(
		{ type: "loadLocal", registers: [object], index: slots.object },
		{ type: "loadLocal", registers: [key], index: slots.key },
	);
	if (slots.receiver === undefined) {
		return { object, key };
	}

	const receiver = nextCoreVariable(fn);
	cursor.block.emitter.emit({
		type: "loadLocal",
		registers: [receiver],
		index: slots.receiver,
	});
	return { object, key, receiver };
}

function compileCapturedMemberStore(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	cursor: CoreFrontendCursor,
	reference: CompiledMemberReference | CompiledPrivateMemberReference,
	value: number,
): void {
	if ("name" in reference) {
		compilePrivateMemberStore(
			program,
			fn,
			cursor,
			reference.object,
			reference.name,
			value,
		);
	} else if (reference.object !== -1 && reference.key !== -1) {
		compileMemberStore(cursor, reference, value);
	}
}

function compileArrayPatternTarget(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	cursor: CoreFrontendCursor,
	pattern: ESTree.ArrayPattern,
	value: number,
	isAssign = false,
) {
	// Spec-shaped: the source goes through GetIterator (nil and non-iterable
	// values throw TypeError), elements consume steps in order.
	const iteratorRegister = nextCoreVariable(fn);
	const nextRegister = nextCoreVariable(fn);
	cursor.block.emitter.emit({
		type: "getIterator",
		registers: [iteratorRegister, nextRegister, value],
	});
	const doneRegister = nextCoreVariable(fn);
	cursor.block.emitter.emit({
		type: "createBoolean",
		registers: [doneRegister],
		value: false,
	});
	const iteratorScope: SemanticControlContext = {
		kind: "iterator",
		breakJumps: [],
		continueJumps: [],
		iteratorRegister,
		iteratorDoneRegister: doneRegister,
		iteratorCloseNormal: true,
	};
	(fn.loops ??= []).push(iteratorScope);

	for (const element of pattern.elements) {
		if (element?.type === "RestElement") {
			// Assignment rest evaluates its reference before it starts draining. Keep
			// its raw base/key/receiver, then PutValue only after exhaustion.
			const capturedMember =
				isAssign && element.argument.type === "MemberExpression"
					? compileCapturedMemberReference(
							program,
							fn,
							cursor,
							element.argument,
							iteratorRegister,
							doneRegister,
						)
					: undefined;

			// Rest is last by grammar and exhausts the iterator: next() and the
			// eventual store are outside the close-on-reference-abrupt range.
			const rest = compileIteratorRest(
				fn,
				cursor,
				iteratorRegister,
				nextRegister,
				doneRegister,
			);
			fn.loops.pop();
			if (capturedMember) {
				compileCapturedMemberStore(program, fn, cursor, capturedMember, rest);
			} else {
				compilePatternTarget(program, fn, cursor, element.argument, rest, isAssign);
			}
			return;
		}

		// A simple assignment element evaluates its reference before advancing the
		// iterator. AssignmentPattern only delays its initializer and PutValue.
		const assignmentPattern = element as unknown as
			| ESTree.AssignmentPattern
			| null
			| undefined;
		const defaultTarget = assignmentPattern?.left as unknown as ESTree.Node | undefined;
		const memberTarget =
			isAssign && element?.type === "MemberExpression"
				? element
				: isAssign &&
					  assignmentPattern?.type === "AssignmentPattern" &&
					  defaultTarget?.type === "MemberExpression"
					? defaultTarget
					: undefined;
		const capturedMember = memberTarget
			? compileCapturedMemberReference(
					program,
					fn,
					cursor,
					memberTarget,
					iteratorRegister,
					doneRegister,
				)
			: undefined;

		// Holes consume a step without binding. An exhausted iterator steps
		// to undefined; the extra next() calls past done are a known
		// deviation from the spec's [[Done]] tracking.
		const elementValue = nextCoreVariable(fn);
		cursor.block.emitter.emit({
			type: "iteratorStep",
			registers: [elementValue, doneRegister, iteratorRegister, nextRegister],
		});

		if (element) {
			if (capturedMember) {
				compileWithIteratorCloseOnThrow(
					program,
					fn,
					cursor,
					iteratorRegister,
					() => {
						const assignedValue =
							assignmentPattern?.type === "AssignmentPattern" && assignmentPattern.right
								? compileDefaultedValue(
										program,
										fn,
										cursor,
										elementValue,
										assignmentPattern.right,
									)
								: elementValue;
						compileCapturedMemberStore(
							program,
							fn,
							cursor,
							capturedMember,
							assignedValue,
						);
					},
					doneRegister,
				);
			} else if (isAssign) {
				compileWithIteratorCloseOnThrow(
					program,
					fn,
					cursor,
					iteratorRegister,
					() => compilePatternTarget(program, fn, cursor, element, elementValue, true),
					doneRegister,
				);
			} else {
				compileWithIteratorCloseOnThrow(
					program,
					fn,
					cursor,
					iteratorRegister,
					() => compilePatternTarget(program, fn, cursor, element, elementValue, false),
					doneRegister,
				);
			}
		}
	}

	cursor.block = emitIteratorCloseForCompletion(
		program,
		fn,
		cursor.block,
		iteratorRegister,
		true,
		doneRegister,
	);
	fn.loops.pop();
}

/**
 * Lower any list of statements into a frontend register block.
 *
 * It adds the block to the function and returns the block index.
 */
function compileStatementsToBlock(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	statements: Array<ESTree.Statement | ESTree.ModuleDeclaration>,
	/**
	 * Hoist top-level function declarations in this list to the start of the
	 * block, matching FunctionDeclarationInstantiation / GlobalDeclarationInstantiation:
	 * the function object is created and bound before any other statement runs, so
	 * code may call (or otherwise reference) the function before its textual position.
	 *
	 * Only set for function bodies, program/module bodies and class static blocks -
	 * the lists where a function declaration is function/global-scoped in both strict
	 * and sloppy mode. Nested blocks initialize their lexical function binding at block
	 * entry; Annex B mirrors that value into the var scope at the textual position.
	 */
	hoistFunctions = false,
	resourceScope = true,
	initializedFunctions?: ReadonlySet<ESTree.FunctionDeclaration>,
): number {
	if (
		resourceScope &&
		statements.some(
			(statement) =>
				statement.type === "VariableDeclaration" &&
				(statement.kind === "using" || statement.kind === "await using"),
		)
	) {
		return compileDisposableStatementScope(
			program,
			fn,
			statements,
			hoistFunctions,
			initializedFunctions,
		);
	}

	let block: CoreFrontendBlock = {
		emitter: unboundCoreEmitter,
	};
	// Store the first block index so we can return that to allow jumping to that block.
	const blockIdx = fn.blocks.push(block) - 1;

	const firstStatement = statements[0];
	const firstScope = firstStatement
		? fn.semanticFile.nodeToScope.get(firstStatement)
		: undefined;
	// Statements normally map to their containing lexical scope. Declarations
	// that introduce their own nested scope map to that scope instead, so step
	// back to the scope whose bindings are initialized by this statement list.
	const enclosingScope =
		firstScope && firstScope.node === firstStatement
			? (firstScope.parent ?? undefined)
			: firstScope;

	// A captured block binding must belong to the activation executing this
	// statement list. Its initializer can be a closure that reads the binding
	// recursively; compiling that closure first would otherwise let the child
	// function claim the storage slot for itself. Reserve direct block bindings
	// before compiling any initializer, just as function-body hoisting does.
	for (const binding of enclosingScope?.bindings ?? []) {
		if (binding.scopedTo === "captured") {
			getOrCreateBindingLocation(program, fn, binding);
		}
	}

	// Hoisting pre-pass: bind every top-level function declaration up front so the
	// loop below can skip re-emitting them at their textual position.
	const hoistedDeclarations = new Set<ESTree.Node>();
	const annexBHoistedDeclarations = new Set<ESTree.FunctionDeclaration>();
	const functionDeclarations = statements.flatMap((statement) => {
		const declaration =
			statement.type === "FunctionDeclaration"
				? statement
				: statement.type === "ExportNamedDeclaration" &&
					  statement.declaration?.type === "FunctionDeclaration"
					? statement.declaration
					: undefined;
		return declaration ? [declaration] : [];
	});
	if (hoistFunctions) {
		// Function/Eval/GlobalDeclarationInstantiation scans in reverse and keeps
		// only the final declaration for each name.
		const functionNames = new Set<string>();
		const functionsToInitialize: Array<ESTree.FunctionDeclaration> = [];
		for (let i = functionDeclarations.length - 1; i >= 0; i--) {
			const declaration = functionDeclarations[i]!;
			const name = declaration.id?.name;
			if (name === undefined || functionNames.has(name)) {
				continue;
			}
			functionNames.add(name);
			functionsToInitialize.unshift(declaration);
		}
		const declarationScopes: Array<Scope> = [];
		for (
			let scope: Scope | null | undefined = enclosingScope;
			scope;
			scope = scope.parent
		) {
			declarationScopes.push(scope);
			if (FUNCTION_UNIT_NODE_TYPES.has(scope.node.type)) break;
		}
		for (const scope of declarationScopes) {
			emitGlobalDeclarationChecks(
				program,
				fn,
				block,
				scope,
				functionsToInitialize,
				functionNames,
			);
		}

		if (
			fn.semanticFile.type === "script" &&
			(!program.evalCompletion || program.evalScript) &&
			declarationScopes.includes(fn.semanticFile.scopes[0]!)
		) {
			const lexicalBindings = fn.semanticFile.scopes[0]!.bindings.filter(
				(binding) =>
					!binding.undeclared &&
					!binding.implicit &&
					binding.scopedTo === "global" &&
					(binding.kind === "let" || binding.kind === "const") &&
					!isScriptGlobalProperty(program, fn.semanticFile, binding),
			);
			for (const checkOnly of [true, false]) {
				for (const binding of lexicalBindings) {
					const location = getOrCreateBindingLocation(program, fn, binding);
					if (location.type !== "global")
						throw new Error("Global lexical binding requires a global slot");
					block.emitter.emit({
						type: "declareGlobalLexical",
						nameStringIndex: getOrCreateStringConstant(program, binding.name),
						index: location.index,
						immutable: binding.kind === "const",
						checkOnly,
					});
				}
			}
		}

		// Reserve this function's own captured-binding slots before compiling any
		// hoisted function body. getOrCreateBindingLocation charges a captured slot
		// to whichever function first *requests* it; hoisting lets a nested
		// closure's body run before the owning declaration, so without this the
		// closure would wrongly claim ownership (wrong owner functionIndex + slot)
		// of a binding that actually lives in this activation. Touching them here
		// makes `fn` the owner, and the nested closure then resolves to that slot.
		for (const scope of declarationScopes) {
			for (const binding of scope.bindings) {
				if (binding.scopedTo === "captured") {
					getOrCreateBindingLocation(program, fn, binding);
				}
			}
		}

		if (!fn.moduleInstantiated || statements !== fn.semanticFile.ast.body) {
			for (const declaration of functionsToInitialize)
				compileFunctionDeclaration(program, fn, block, declaration);
		}
		for (const declaration of functionDeclarations) {
			hoistedDeclarations.add(declaration);
		}
		for (const scope of declarationScopes) {
			emitVarDeclarationInits(program, fn, block, scope, functionNames);
		}
	} else {
		for (const declaration of functionDeclarations) {
			const binding = fn.semanticFile.nodeToBinding.get(declaration);
			if (binding?.kind !== "let") continue;
			if (!initializedFunctions?.has(declaration))
				compileFunctionDeclaration(program, fn, block, declaration, false);
			if (binding.annexBVarBinding) {
				annexBHoistedDeclarations.add(declaration);
			} else {
				hoistedDeclarations.add(declaration);
			}
		}
	}

	for (const statement of statements) {
		if (statement.type === "BlockStatement" && statement.body.length === 0) {
			continue;
		}

		const lastBlock = fn.blocks.at(-1);
		if (lastBlock !== block) {
			// Any statement may create new blocks. The following logic detects this and starts a new
			// block. It patches up all intermediate blocks to resume control after the statement.
			//
			// For example, with an if-statement:
			//
			// ```
			// BLOCK:
			//   createNumber 1 in reg1
			//   jumpIf reg1 BLOCK2
			// BLOCK2:
			//   call somefn
			//   jump BLOCK3  <-- This is added.
			// BLOCK3:
			//   ...
			// ```
			//
			// Blocks may add other nested blocks that are jumped between. So we may add unnecessary jump
			// instructions to them. We optimize these out later.
			const lastBlockIdx = fn.blocks.indexOf(block);

			block = {
				emitter: unboundCoreEmitter,
			};

			const jumpTarget = fn.blocks.push(block) - 1;
			// Unconditionally add the jump. In a later pass we can optimize these jumps out.
			for (let i = lastBlockIdx + 1; i < jumpTarget; i++) {
				fn.blocks[i]!.emitter.emit({
					type: "jump",
					blocks: [jumpTarget],
				});
			}
		}

		// Statement-granularity debug position: every following instruction (until
		// the next statement's marker) is attributed to this statement's line for
		// stack traces. Lowering strips these markers from the bytecode.
		emitSourcePos(program, block, statement);

		switch (statement.type) {
			case "ExpressionStatement": {
				compileExpressionStatement(program, fn, block, statement);
				break;
			}
			case "FunctionDeclaration": {
				if (annexBHoistedDeclarations.has(statement)) {
					compileAnnexBVarAssignment(program, fn, block, statement);
				} else if (!hoistedDeclarations.has(statement)) {
					compileFunctionDeclaration(program, fn, block, statement);
				}
				break;
			}
			case "IfStatement": {
				compileIfStatement(program, fn, block, statement);
				break;
			}
			case "ReturnStatement": {
				compileReturnStatement(program, fn, block, statement);
				break;
			}
			case "ThrowStatement": {
				compileThrowStatement(program, fn, block, statement);
				break;
			}
			case "TryStatement": {
				compileTryStatement(program, fn, block, statement);
				break;
			}
			case "SwitchStatement": {
				compileSwitchStatement(program, fn, block, statement);
				break;
			}
			case "WhileStatement": {
				compileWhileStatement(program, fn, block, statement);
				break;
			}
			case "DoWhileStatement": {
				compileDoWhileStatement(program, fn, block, statement);
				break;
			}
			case "ForStatement": {
				compileForStatement(program, fn, block, statement);
				break;
			}
			case "ForOfStatement": {
				compileForOfStatement(program, fn, block, statement);
				break;
			}
			case "ForInStatement": {
				compileForInStatement(program, fn, block, statement);
				break;
			}
			case "BreakStatement": {
				compileBreakStatement(program, fn, block, statement);
				break;
			}
			case "ContinueStatement": {
				compileContinueStatement(program, fn, block, statement);
				break;
			}
			case "VariableDeclaration": {
				compileVariableDeclaration(program, fn, { block }, statement);
				break;
			}
			case "ClassDeclaration": {
				compileClassDeclaration(program, fn, block, statement);
				break;
			}
			case "BlockStatement": {
				compileBlockStatement(program, fn, block, statement);
				break;
			}
			case "WithStatement": {
				compileWithStatement(program, fn, block, statement);
				break;
			}
			case "LabeledStatement": {
				compileLabeledStatement(program, fn, block, statement);
				break;
			}
			case "ImportDeclaration": {
				// No value-level code: import bindings are aliased to their exporters
				// during linking, and the imported module's init runs via the
				// multi-module orchestrator.
				break;
			}
			case "ExportNamedDeclaration": {
				// `export const/function/class` compiles its inner declaration; the
				// export name itself is link-time metadata. `export { ... }` and
				// `export { ... } from "m"` emit no value-level code.
				const declaration = statement.declaration;
				if (declaration?.type === "VariableDeclaration") {
					compileVariableDeclaration(program, fn, { block }, declaration);
				} else if (declaration?.type === "FunctionDeclaration") {
					if (!hoistedDeclarations.has(declaration)) {
						compileFunctionDeclaration(program, fn, block, declaration);
					}
				} else if (declaration?.type === "ClassDeclaration") {
					compileClassDeclaration(program, fn, block, declaration);
				}
				break;
			}
			case "ExportDefaultDeclaration": {
				if (
					fn.moduleInstantiated &&
					statements === fn.semanticFile.ast.body &&
					statement.declaration.type === "FunctionDeclaration"
				)
					break;
				compileExportDefault(program, fn, block, statement);
				break;
			}
			case "ExportAllDeclaration": {
				// `export * from "m"` is link-time only; m's init runs via the orchestrator.
				break;
			}
		}

		// Nothing after a direct abrupt completion in this statement list is
		// reachable. Besides avoiding dead IR, stopping here keeps structured
		// try markers balanced: a terminated emitter intentionally drops a later
		// tryBegin, while lowering that unreachable try would otherwise create a
		// fresh block containing its unmatched tryEnd.
		if (
			statement.type === "ReturnStatement" ||
			statement.type === "ThrowStatement" ||
			statement.type === "BreakStatement" ||
			statement.type === "ContinueStatement"
		) {
			break;
		}
	}

	// Join any dangling blocks left by the final statement into a single tail
	// block, so callers (loops, if/try, the function epilogue) see one exit.
	// The per-statement patch above only joins when a *following* statement is
	// compiled; a statement list ending in an if/loop/try would otherwise leave
	// several un-terminated blocks. In a loop body that meant the if-consequent
	// fell through to the after-loop block instead of the update.
	if (fn.blocks.at(-1) !== block) {
		const lastBlockIdx = fn.blocks.indexOf(block);
		block = { emitter: unboundCoreEmitter };
		const jumpTarget = fn.blocks.push(block) - 1;
		for (let i = lastBlockIdx + 1; i < jumpTarget; i++) {
			fn.blocks[i]!.emitter.emit({
				type: "jump",
				blocks: [jumpTarget],
			});
		}
	}

	return blockIdx;
}

function compileDisposableStatementScope(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	statements: Array<ESTree.Statement | ESTree.ModuleDeclaration>,
	hoistFunctions: boolean,
	initializedFunctions?: ReadonlySet<ESTree.FunctionDeclaration>,
): number {
	const { entryIdx } = compileDisposableRegion(
		program,
		fn,
		statements.some(
			(statement) =>
				statement.type === "VariableDeclaration" && statement.kind === "await using",
		),
		(entry) => {
			const bodyEntry = compileStatementsToBlock(
				program,
				fn,
				statements,
				hoistFunctions,
				false,
				initializedFunctions,
			);
			entry.emitter.emit({ type: "jump", blocks: [bodyEntry] });
			return fn.blocks.at(-1)!;
		},
	);
	return entryIdx;
}

interface DisposableResourceSlot {
	value: BindingLocation;
	method: BindingLocation;
}

/**
 * Compile a `using` scope. A region with an `await using` declaration keeps its
 * resources in a dispose capability, whose disposal can await. A sync region keeps
 * each declaration's value and method in locals its prologue clears, so entering
 * it allocates nothing and disposal calls each method directly.
 */
function compileDisposableRegion(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	disposeAsync: boolean,
	compileProtected: (entry: CoreFrontendBlock) => CoreFrontendBlock,
): { entryIdx: number; tail: CoreFrontendBlock } {
	const prologue: CoreFrontendBlock = { emitter: unboundCoreEmitter };
	const prologueIdx = fn.blocks.push(prologue) - 1;
	const entry: CoreFrontendBlock = { emitter: unboundCoreEmitter };
	const entryIdx = fn.blocks.push(entry) - 1;
	const cursor: CoreFrontendCursor = { block: entry };
	let capabilityLocation: BindingLocation | undefined;
	const resources: Array<DisposableResourceSlot> = [];
	if (disposeAsync) {
		const createCapability = nextCoreVariable(fn);
		entry.emitter.emit({
			type: "loadIntrinsic",
			registers: [createCapability],
			intrinsic: "__newDisposeCapability",
		});
		const undefinedValue = compileUndefined(fn, cursor);
		const capability = nextCoreVariable(fn);
		entry.emitter.emit({
			type: "call",
			registers: [capability, createCapability, undefinedValue],
		});
		capabilityLocation = { type: "local", index: fn.nextLocalIndex++ };
		storeRegisterAtLocation(entry, capabilityLocation, capability);
	}

	const kindReg = nextCoreVariable(fn);
	const valueReg = nextCoreVariable(fn);
	const finallyCtx: SemanticControlContext = {
		kind: "finally",
		breakJumps: [],
		continueJumps: [],
		finallyEntryJumps: [],
		completionKindReg: kindReg,
		completionValueReg: valueReg,
		finalizerArms: new Map(),
		disposeCapabilityLocation: capabilityLocation,
		disposeResources: capabilityLocation === undefined ? resources : undefined,
		disposeAsync,
	};
	const tryBegin: Extract<CompilerInstruction, { type: "tryBegin" }> = {
		type: "tryBegin",
		blocks: [-1, -1],
	};
	const environment = saveHandlerEnvironment(fn, entry);
	entry.emitter.emit(tryBegin);

	fn.loops ??= [];
	fn.loops.push(finallyCtx);
	const bodyLast = compileProtected(entry);
	fn.loops.pop();

	const normalExit: CoreFrontendBlock = { emitter: unboundCoreEmitter };
	const normalExitIdx = fn.blocks.push(normalExit) - 1;
	normalExit.emitter.emit({ type: "tryEnd" });
	tryBegin.blocks[1] = normalExitIdx;
	bodyLast.emitter.emit({ type: "jump", blocks: [normalExitIdx] });
	routeThroughFinalizer(normalExit, finallyCtx, "normal", null);
	const editsInRange = directCoreEnvironmentEdits(fn);

	const handler: CoreFrontendBlock = { emitter: unboundCoreEmitter };
	tryBegin.blocks[0] = fn.blocks.push(handler) - 1;
	const caught = nextCoreVariable(fn);
	handler.emitter.emit({ type: "catch", registers: [caught] });
	restoreHandlerEnvironment(fn, handler, environment, editsInRange);
	routeThroughFinalizer(
		handler,
		finallyCtx,
		"throw",
		(block) => block.emitter.emit({ type: "throw", registers: [valueReg] }),
		caught,
	);

	const finalizer: CoreFrontendBlock = { emitter: unboundCoreEmitter };
	const finalizerIdx = fn.blocks.push(finalizer) - 1;
	for (const jump of finallyCtx.finallyEntryJumps!) {
		jump.blocks[0] = finalizerIdx;
	}

	const throwKindValue = finallyCtx.finalizerArms!.get("throw")!.kind;
	let synchronousDisposeJump:
		| Extract<CompilerInstruction, { type: "jumpIf" }>
		| undefined;
	let asyncDisposeTail: CoreFrontendBlock | undefined;
	let finalizerTail = finalizer;
	if (capabilityLocation === undefined) {
		finalizerTail = compileResourceDisposal(
			fn,
			finalizer,
			resources,
			kindReg,
			valueReg,
			throwKindValue,
		);
	} else {
		const dispose = nextCoreVariable(fn);
		const finalizerThis = compileUndefined(fn, { block: finalizer });
		const finalizerCapability = loadRegisterFromLocation(
			fn,
			finalizer,
			capabilityLocation,
		);
		const throwKind = nextCoreVariable(fn);
		const hasError = nextCoreVariable(fn);
		finalizer.emitter.emit(
			{
				type: "loadIntrinsic",
				registers: [dispose],
				intrinsic: "__disposeResources",
			},
			{
				type: "createNumber",
				registers: [throwKind],
				value: throwKindValue,
			},
			{
				type: "binary",
				registers: [hasError, kindReg, throwKind],
				operator: "===",
			},
		);
		const disposeResult = nextCoreVariable(fn);
		finalizer.emitter.emit({
			type: "call",
			registers: [
				disposeResult,
				dispose,
				finalizerThis,
				finalizerCapability,
				hasError,
				valueReg,
			],
		});
		if (finallyCtx.disposeAsync) {
			const undefinedValue = nextCoreVariable(fn);
			const disposedSynchronously = nextCoreVariable(fn);
			finalizer.emitter.emit(
				{ type: "createUndefined", registers: [undefinedValue] },
				{
					type: "binary",
					registers: [disposedSynchronously, disposeResult, undefinedValue],
					operator: "===",
				},
			);
			synchronousDisposeJump = {
				type: "jumpIf",
				registers: [disposedSynchronously],
				blocks: [-1],
			};
			finalizer.emitter.emit(synchronousDisposeJump);
			const asyncDispose: CoreFrontendBlock = { emitter: unboundCoreEmitter };
			const asyncDisposeIdx = fn.blocks.push(asyncDispose) - 1;
			finalizer.emitter.emit({ type: "jump", blocks: [asyncDisposeIdx] });
			const asyncDisposeCursor: CoreFrontendCursor = { block: asyncDispose };
			compileAwaitRegister(program, fn, asyncDisposeCursor, disposeResult);
			asyncDisposeTail = asyncDisposeCursor.block;
		}
	}

	const dispatchBlocks: Array<{ kind: number; idx: number }> = [];
	for (const { kind, fill } of finallyCtx.finalizerArms!.values()) {
		const arm: CoreFrontendBlock = { emitter: unboundCoreEmitter };
		const idx = fn.blocks.push(arm) - 1;
		fill(arm);
		dispatchBlocks.push({ kind, idx });
	}
	const epilogue: CoreFrontendBlock = { emitter: unboundCoreEmitter };
	const epilogueIdx = fn.blocks.push(epilogue) - 1;
	if (synchronousDisposeJump) {
		synchronousDisposeJump.blocks[0] = epilogueIdx;
		asyncDisposeTail!.emitter.emit({ type: "jump", blocks: [epilogueIdx] });
	} else {
		finalizerTail.emitter.emit({ type: "jump", blocks: [epilogueIdx] });
	}
	for (const { kind, idx } of dispatchBlocks) {
		const constant = nextCoreVariable(fn);
		const matches = nextCoreVariable(fn);
		epilogue.emitter.emit(
			{ type: "createNumber", registers: [constant], value: kind },
			{
				type: "binary",
				registers: [matches, kindReg, constant],
				operator: "===",
			},
			{ type: "jumpIf", registers: [matches], blocks: [idx] },
		);
	}
	// Each entry starts with no resources: a for-of iteration reenters the region.
	for (const resource of resources) {
		const absent = compileUndefined(fn, { block: prologue });
		storeRegisterAtLocation(prologue, resource.method, absent);
		storeRegisterAtLocation(prologue, resource.value, absent);
	}
	prologue.emitter.emit({ type: "jump", blocks: [entryIdx] });
	return { entryIdx: prologueIdx, tail: epilogue };
}

/**
 * DisposeResources for a sync region: call each added method in reverse order. A
 * throwing method becomes the completion, wrapping an earlier error in a
 * SuppressedError. The error state crosses each call's protected range in locals.
 */
function compileResourceDisposal(
	fn: CoreFrontendFunction,
	finalizer: CoreFrontendBlock,
	resources: ReadonlyArray<DisposableResourceSlot>,
	kindReg: number,
	valueReg: number,
	throwKindValue: number,
): CoreFrontendBlock {
	const newBlock = (): { block: CoreFrontendBlock; idx: number } => {
		const block: CoreFrontendBlock = { emitter: unboundCoreEmitter };
		return { block, idx: fn.blocks.push(block) - 1 };
	};
	const hasErrorLocation: BindingLocation = { type: "local", index: fn.nextLocalIndex++ };
	const errorLocation: BindingLocation = { type: "local", index: fn.nextLocalIndex++ };
	const throwKind = nextCoreVariable(fn);
	const hasError = nextCoreVariable(fn);
	finalizer.emitter.emit(
		{ type: "createNumber", registers: [throwKind], value: throwKindValue },
		{ type: "binary", registers: [hasError, kindReg, throwKind], operator: "===" },
	);
	storeRegisterAtLocation(finalizer, hasErrorLocation, hasError);
	storeRegisterAtLocation(finalizer, errorLocation, valueReg);

	let current = finalizer;
	for (const resource of resources.toReversed()) {
		const call = newBlock();
		const body = newBlock();
		const exit = newBlock();
		const handler = newBlock();
		const suppress = newBlock();
		const next = newBlock();
		const method = loadRegisterFromLocation(fn, current, resource.method);
		const absent = compileUndefined(fn, { block: current });
		const added = nextCoreVariable(fn);
		current.emitter.emit(
			{ type: "binary", registers: [added, method, absent], operator: "!==" },
			{ type: "jumpIf", registers: [added], blocks: [call.idx] },
			{ type: "jump", blocks: [next.idx] },
		);

		call.block.emitter.emit({ type: "tryBegin", blocks: [handler.idx, exit.idx] });
		call.block.emitter.emit({ type: "jump", blocks: [body.idx] });
		const calledMethod = loadRegisterFromLocation(fn, body.block, resource.method);
		const receiver = loadRegisterFromLocation(fn, body.block, resource.value);
		const result = nextCoreVariable(fn);
		body.block.emitter.emit(
			{ type: "call", registers: [result, calledMethod, receiver] },
			{ type: "jump", blocks: [exit.idx] },
		);
		exit.block.emitter.emit({ type: "tryEnd" }, { type: "jump", blocks: [next.idx] });

		const caught = nextCoreVariable(fn);
		handler.block.emitter.emit({ type: "catch", registers: [caught] });
		const earlier = loadRegisterFromLocation(fn, handler.block, hasErrorLocation);
		handler.block.emitter.emit({
			type: "jumpIf",
			registers: [earlier],
			blocks: [suppress.idx],
		});
		const raised = nextCoreVariable(fn);
		handler.block.emitter.emit({
			type: "createBoolean",
			registers: [raised],
			value: true,
		});
		storeRegisterAtLocation(handler.block, hasErrorLocation, raised);
		storeRegisterAtLocation(handler.block, errorLocation, caught);
		handler.block.emitter.emit({ type: "jump", blocks: [next.idx] });

		const constructor = nextCoreVariable(fn);
		suppress.block.emitter.emit({
			type: "loadIntrinsic",
			registers: [constructor],
			intrinsic: "SuppressedError",
		});
		const suppressed = loadRegisterFromLocation(fn, suppress.block, errorLocation);
		const wrapped = nextCoreVariable(fn);
		suppress.block.emitter.emit({
			type: "construct",
			registers: [wrapped, constructor, caught, suppressed],
		});
		storeRegisterAtLocation(suppress.block, errorLocation, wrapped);
		suppress.block.emitter.emit({ type: "jump", blocks: [next.idx] });
		current = next.block;
	}

	// An error raised during disposal replaces any other completion.
	const raise = newBlock();
	const tail = newBlock();
	const failed = loadRegisterFromLocation(fn, current, hasErrorLocation);
	current.emitter.emit(
		{ type: "jumpIf", registers: [failed], blocks: [raise.idx] },
		{ type: "jump", blocks: [tail.idx] },
	);
	raise.block.emitter.emit({
		type: "createNumber",
		registers: [kindReg],
		value: throwKindValue,
	});
	const error = loadRegisterFromLocation(fn, raise.block, errorLocation);
	raise.block.emitter.emit(
		{ type: "move", registers: [valueReg, error] },
		{ type: "jump", blocks: [tail.idx] },
	);
	return tail.block;
}

function compileClassDeclaration(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	block: CoreFrontendBlock,
	statement: ESTree.ClassDeclaration,
) {
	const binding = fn.semanticFile.nodeToBinding.get(statement);
	if (!binding) {
		return;
	}

	const cursor: CoreFrontendCursor = { block };
	const ctor = compileClass(program, fn, cursor, statement);
	if (ctor === -1) {
		return;
	}

	const location = getOrCreateBindingLocation(program, fn, binding);
	storeRegisterAtLocation(cursor.block, location, ctor);
}

/**
 * Compile an `export default`. A *named* default function/class binds its name
 * normally and the default export resolves to that binding (handled by the
 * linker), so it compiles as an ordinary declaration. An anonymous function or
 * class, or an arbitrary expression, has its value stored into the module's
 * synthetic default binding (created by the linker).
 */
function compileExportDefault(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	block: CoreFrontendBlock,
	statement: ESTree.ExportDefaultDeclaration,
) {
	const declaration = statement.declaration;

	if (declaration.type === "FunctionDeclaration" && declaration.id) {
		compileFunctionDeclaration(program, fn, block, declaration);
		return;
	}
	if (declaration.type === "ClassDeclaration" && declaration.id) {
		compileClassDeclaration(program, fn, block, declaration);
		return;
	}

	const cursor: CoreFrontendCursor = { block };
	let value: number;
	if (declaration.type === "FunctionDeclaration") {
		const functionIndex = compileNewFunctionExpression(
			program,
			fn,
			declaration as unknown as ESTree.FunctionExpression,
			undefined,
			"default",
		);
		value = nextCoreVariable(fn);
		cursor.block.emitter.emit({
			type: "createFunction",
			registers: [value],
			functionIndex,
		});
	} else if (declaration.type === "ClassDeclaration") {
		value = compileClass(program, fn, cursor, declaration, "default");
	} else {
		value = compileExpression(
			program,
			fn,
			cursor,
			declaration as ESTree.Expression,
			"default",
		);
	}

	const binding = program.moduleDefaultBinding.get(fn.semanticFile.path);
	if (binding) {
		const location = getOrCreateBindingLocation(program, fn, binding);
		storeRegisterAtLocation(cursor.block, location, value);
	}
}

function compileExpressionStatement(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	block: CoreFrontendBlock,
	statement: ESTree.ExpressionStatement,
) {
	const cursor: CoreFrontendCursor = { block };
	const result = compileExpression(program, fn, cursor, statement.expression);
	// Eval completion: record this statement's value as the running completion.
	// Use cursor.block (the expression's final block after any control flow), so
	// the move lands where the result is live; an unexecuted branch never reaches
	// here, giving the correct last-executed-value semantics.
	if (fn.completionRegister !== undefined && result !== undefined) {
		cursor.block.emitter.emit({
			type: "move",
			registers: [fn.completionRegister, result],
		});
	}
}

/** Initialize a compound statement's spec-level completion value. */
function resetEvalCompletion(fn: CoreFrontendFunction, block: CoreFrontendBlock) {
	if (fn.completionRegister !== undefined) {
		block.emitter.emit({
			type: "createUndefined",
			registers: [fn.completionRegister],
		});
	}
}

function compileFunctionDeclaration(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	block: CoreFrontendBlock,
	statement: ESTree.FunctionDeclaration,
	initializeAnnexBVar = true,
) {
	const binding = fn.semanticFile.nodeToBinding.get(statement);
	if (!binding) {
		return;
	}

	const onlyUsedByDeclaration =
		binding.usageNodes.length === 0 ||
		(binding.usageNodes.length === 1 &&
			(binding.usageNodes[0] === statement || binding.usageNodes[0] === statement.id));
	if (
		onlyUsedByDeclaration &&
		!binding.annexBVarBinding &&
		!isScriptGlobalProperty(program, fn.semanticFile, binding) &&
		!(statement.id && isDirectEvalVarBinding(program, fn, statement.id))
	) {
		// Function is only used in its declaration, so we can skip it.
		return;
	}

	// Nested compilation may reach this captured declaration through direct eval.
	const location = getOrCreateBindingLocation(program, fn, binding);
	const fnIndex = compileNewFunction(
		program,
		binding,
		statement,
		inheritedPrivateEnvironment(fn, false),
	);

	const destination = nextCoreVariable(fn);
	block.emitter.emit({
		type: "createFunction",
		registers: [destination],

		functionIndex: fnIndex,
	});
	if (
		statement.id &&
		isDirectEvalVarBinding(program, fn, statement.id) &&
		program.directEvalPersistentScopeBinding
	) {
		let target: number;
		if (program.directEvalContext.varEnvironmentNames.includes(statement.id.name)) {
			const targets = loadCapturedBinding(
				program,
				fn,
				{ block },
				program.directEvalVariableScopeBinding!,
			);
			const key = compileStaticString(program, fn, { block }, statement.id.name);
			target = nextCoreVariable(fn);
			block.emitter.emit({ type: "loadProperty", registers: [target, targets, key] });
		} else {
			target = loadCapturedBinding(
				program,
				fn,
				{ block },
				program.directEvalPersistentScopeBinding,
			);
		}
		storeDirectEvalScopeValue(
			program,
			fn,
			{ block },
			target,
			statement.id.name,
			destination,
		);
		return;
	}
	if (
		statement.id &&
		identifierUsesDynamicEnvironment(program, fn, statement.id) &&
		!isSloppyDirectEvalRootVar(program, fn, binding)
	) {
		compileWithDynamicWrite(program, fn, { block }, statement.id, destination);
		return;
	}

	if (location.type === "globalProperty") {
		block.emitter.emit({
			type: "storeGlobalProperty",
			registers: [destination],
			nameStringIndex: location.nameStringIndex,
			declaration: true,
			declarationConfigurable: program.evalCompletion && !program.evalScript,
		});
	} else {
		storeRegisterAtLocation(block, location, destination);
	}
	if (initializeAnnexBVar) {
		compileAnnexBVarAssignment(program, fn, block, statement);
	}
}

function compileAnnexBVarAssignment(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	block: CoreFrontendBlock,
	statement: ESTree.FunctionDeclaration,
): void {
	const binding = fn.semanticFile.nodeToBinding.get(statement);
	const outer = binding?.annexBVarBinding;
	if (!binding || !outer) return;
	const value = loadRegisterFromLocation(
		fn,
		block,
		getOrCreateBindingLocation(program, fn, binding),
	);
	if (isDirectEvalVarBindingValue(program, fn, outer)) {
		const found = nextCoreVariable(fn);
		block.emitter.emit({
			type: "withSet",
			registers: [found, value],
			nameStringIndex: getOrCreateStringConstant(program, outer.name),
		});
		return;
	}
	const outerLocation = getOrCreateBindingLocation(program, fn, outer);
	if (outerLocation.type === "globalProperty") {
		emitGlobalPropertyStore(program, fn, { block }, outer.name, value);
	} else {
		storeRegisterAtLocation(block, outerLocation, value);
	}
}

function compileSwitchStatement(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	block: CoreFrontendBlock,
	statement: ESTree.SwitchStatement,
) {
	const switchContext: SemanticControlContext = {
		kind: "switch",
		breakJumps: [],
		continueJumps: [],
		labels: takePendingLabels(fn),
	};
	(fn.loops ??= []).push(switchContext);

	const cursor: CoreFrontendCursor = { block };
	const discriminant = compileExpression(program, fn, cursor, statement.discriminant);
	const producer = cursor.block.emitter.last();
	const typeQuery =
		producer?.type === "unary" &&
		producer.operator === "typeof" &&
		producer.registers[0] === discriminant;
	resetEvalCompletion(fn, cursor.block);
	const scope = fn.semanticFile.nodeToScope.get(statement);
	if (scope) emitTdzHoleInits(program, fn, cursor.block, scope.bindings);
	for (const binding of scope?.bindings ?? [])
		if (binding.scopedTo === "captured") getOrCreateBindingLocation(program, fn, binding);
	// All cases share one lexical environment, initialized before any case test.
	// Annex B var mirroring still runs only when its declaration is reached.
	const initializedFunctions = new Set<ESTree.FunctionDeclaration>();
	for (const switchCase of statement.cases)
		for (const declaration of switchCase.consequent)
			if (declaration.type === "FunctionDeclaration") {
				compileFunctionDeclaration(program, fn, cursor.block, declaration, false);
				initializedFunctions.add(declaration);
			}

	const bodyStarts: Array<number> = [];
	let previousTail: CoreFrontendBlock | undefined;
	for (const switchCase of statement.cases) {
		const start = compileStatementsToBlock(
			program,
			fn,
			switchCase.consequent,
			false,
			true,
			initializedFunctions,
		);
		if (previousTail) {
			previousTail.emitter.emit({
				type: "jump",
				blocks: [start],
			});
		}

		bodyStarts.push(start);
		previousTail = fn.blocks.at(-1)!;
	}

	const lastBodyExitJump: Extract<CompilerInstruction, { type: "jump" }> = {
		type: "jump",
		blocks: [-1],
	};
	previousTail?.emitter.emit(lastBodyExitJump);

	const numericCases: Array<{ value: number; block: number }> = [];
	const stringCases: Array<{ value: string; block: number }> = [];
	let allNumeric = true;
	let allStrings = true;
	let stringCodeUnits = 0;
	for (const [i, switchCase] of statement.cases.entries()) {
		const test = switchCase.test;
		if (test === null) continue;
		if (allStrings) {
			if (
				test.type === "Literal" &&
				typeof test.value === "string" &&
				stringCases.length < NATIVE_STRING_SWITCH_CASE_LIMIT &&
				test.value.length <= NATIVE_STRING_SWITCH_CODE_UNIT_LIMIT - stringCodeUnits
			) {
				stringCases.push({ value: test.value, block: bodyStarts[i]! });
				stringCodeUnits += test.value.length;
			} else allStrings = false;
		}
		const value =
			test.type === "Literal" && typeof test.value === "number"
				? test.value
				: test.type === "UnaryExpression" &&
					  test.operator === "-" &&
					  test.argument.type === "Literal" &&
					  typeof test.argument.value === "number"
					? -test.argument.value
					: undefined;
		if (
			value === undefined ||
			!Number.isInteger(value) ||
			value < -2147483648 ||
			value > 2147483647
		)
			allNumeric = false;
		else numericCases.push({ value: value === 0 ? 0 : value, block: bodyStarts[i]! });
	}
	const nativeNumeric = allNumeric && numericCases.length >= 4;
	// Strict equality lets Core test the operand directly when typeof produced the selector.
	const nativeStrings = allStrings && stringCases.length >= 2 && !typeQuery;
	let defaultCase = -1;
	for (let i = 0; i < statement.cases.length; i++) {
		const switchCase = statement.cases[i]!;
		if (!switchCase.test) {
			defaultCase = i;
			continue;
		}

		if (nativeNumeric || nativeStrings) continue;
		const test = compileExpression(program, fn, cursor, switchCase.test);
		const matches = nextCoreVariable(fn);
		cursor.block.emitter.emit({
			type: "binary",
			registers: [matches, discriminant, test],
			operator: "===",
		});
		cursor.block.emitter.emit({
			type: "jumpIf",
			registers: [matches],
			blocks: [bodyStarts[i]!],
		});
	}

	const missJump: Extract<CompilerInstruction, { type: "jump" }> = {
		type: "jump",
		blocks: [defaultCase >= 0 ? bodyStarts[defaultCase]! : -1],
	};
	if (nativeNumeric || nativeStrings)
		cursor.block.emitter.emitLiteralSwitch({
			selector: discriminant,
			cases: nativeNumeric
				? numericCases.map(({ value, block }) => ({
						value: { kind: "number", value },
						block,
					}))
				: stringCases.map(({ value, block }) => ({
						value: { kind: "string", index: getOrCreateStringConstant(program, value) },
						block,
					})),
			defaultTarget: missJump,
		});
	else cursor.block.emitter.emit(missJump);

	const exitIdx = fn.blocks.push({ emitter: unboundCoreEmitter }) - 1;
	lastBodyExitJump.blocks[0] = exitIdx;
	if (defaultCase < 0) {
		missJump.blocks[0] = exitIdx;
	}
	for (const jump of switchContext.breakJumps) {
		jump.blocks[0] = exitIdx;
	}
	fn.loops.pop();
}

/**
 * Compile a while loop: jump into a header block that evaluates the
 * condition, conditionally enters the body, and falls through to the exit.
 */
function compileWhileStatement(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	block: CoreFrontendBlock,
	statement: ESTree.WhileStatement,
) {
	resetEvalCompletion(fn, block);
	const perIter = setupPerIterationScope(program, fn, statement);
	if (perIter) {
		block.emitter.emit({
			type: "envPush",
			scopeId: perIter.scopeId,
			slotCount: perIter.slotCount,
		});
	}
	const headerIdx = fn.blocks.push({ emitter: unboundCoreEmitter }) - 1;
	block.emitter.emit({
		type: "jump",
		blocks: [headerIdx],
	});

	const loop: SemanticControlContext = {
		kind: "loop",
		breakJumps: [],
		continueJumps: [],
		labels: takePendingLabels(fn),
		perIterationScopeId: perIter?.scopeId,
		perIterationSlotCount: perIter?.slotCount,
	};
	(fn.loops ??= []).push(loop);

	const headerCursor: CoreFrontendCursor = { block: fn.blocks[headerIdx]! };
	const branch = compileBranch(program, fn, headerCursor, statement.test);

	const bodyIdx = compileStatementsToBlock(
		program,
		fn,
		normalizeStatementOrBlock(statement.body),
	);
	const bodyLastBlock = fn.blocks.at(-1)!;
	let iterationEntryIdx = bodyIdx;
	if (perIter) {
		const iterationEntry: CoreFrontendBlock = { emitter: unboundCoreEmitter };
		iterationEntryIdx = fn.blocks.push(iterationEntry) - 1;
		iterationEntry.emitter.emit(
			{
				type: "envCopy",
				scopeId: perIter.scopeId,
				slotCount: perIter.slotCount,
			},
			{ type: "jump", blocks: [bodyIdx] },
		);
	}
	patchBranchJumps(branch.whenTrue, iterationEntryIdx);

	// Back edge from the body tail to the condition.
	bodyLastBlock.emitter.emit({
		type: "jump",
		blocks: [headerIdx],
	});

	const exitIdx = fn.blocks.push({ emitter: unboundCoreEmitter }) - 1;
	if (perIter) {
		fn.blocks[exitIdx]!.emitter.emit({ type: "envPop" });
	}
	patchBranchJumps(branch.whenFalse, exitIdx);
	for (const jump of loop.breakJumps) {
		jump.blocks[0] = exitIdx;
	}
	for (const jump of loop.continueJumps) {
		jump.blocks[0] = headerIdx;
	}
	fn.loops.pop();
}

/**
 * Compile a do-while loop: the body runs first, the condition block at the
 * bottom decides on re-entry.
 */
function compileDoWhileStatement(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	block: CoreFrontendBlock,
	statement: ESTree.DoWhileStatement,
) {
	resetEvalCompletion(fn, block);
	const perIter = setupPerIterationScope(program, fn, statement);
	if (perIter) {
		block.emitter.emit({
			type: "envPush",
			scopeId: perIter.scopeId,
			slotCount: perIter.slotCount,
		});
	}
	const loop: SemanticControlContext = {
		kind: "loop",
		breakJumps: [],
		continueJumps: [],
		labels: takePendingLabels(fn),
		perIterationScopeId: perIter?.scopeId,
		perIterationSlotCount: perIter?.slotCount,
	};
	(fn.loops ??= []).push(loop);

	const bodyIdx = compileStatementsToBlock(
		program,
		fn,
		normalizeStatementOrBlock(statement.body),
	);
	const bodyLastBlock = fn.blocks.at(-1)!;
	let iterationEntryIdx = bodyIdx;
	if (perIter) {
		const iterationEntry: CoreFrontendBlock = { emitter: unboundCoreEmitter };
		iterationEntryIdx = fn.blocks.push(iterationEntry) - 1;
		iterationEntry.emitter.emit(
			{
				type: "envCopy",
				scopeId: perIter.scopeId,
				slotCount: perIter.slotCount,
			},
			{ type: "jump", blocks: [bodyIdx] },
		);
	}
	block.emitter.emit({
		type: "jump",
		blocks: [iterationEntryIdx],
	});

	const conditionIdx = fn.blocks.push({ emitter: unboundCoreEmitter }) - 1;
	bodyLastBlock.emitter.emit({
		type: "jump",
		blocks: [conditionIdx],
	});

	const conditionCursor: CoreFrontendCursor = { block: fn.blocks[conditionIdx]! };
	const branch = compileBranch(program, fn, conditionCursor, statement.test);
	patchBranchJumps(branch.whenTrue, iterationEntryIdx);

	const exitIdx = fn.blocks.push({ emitter: unboundCoreEmitter }) - 1;
	if (perIter) {
		fn.blocks[exitIdx]!.emitter.emit({ type: "envPop" });
	}
	patchBranchJumps(branch.whenFalse, exitIdx);
	for (const jump of loop.breakJumps) {
		jump.blocks[0] = exitIdx;
	}
	for (const jump of loop.continueJumps) {
		jump.blocks[0] = conditionIdx;
	}
	fn.loops.pop();
}

/**
 * If a loop's lexical head or body bindings are captured by a closure, they need a
 * fresh environment each iteration so every closure observes its own binding.
 * Move those bindings into a synthetic capture scope (a negative env id that never
 * collides with a function index); the loop lowering emits the ENV_PUSH/COPY/POP ops.
 * Returns null when no such binding is captured (the common case — zero overhead).
 */
function setupPerIterationScope(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	loopNode:
		| ESTree.ForStatement
		| ESTree.ForInStatement
		| ESTree.ForOfStatement
		| ESTree.WhileStatement
		| ESTree.DoWhileStatement,
): { scopeId: number; slotCount: number; capturesHead: boolean } | null {
	const loopScope = fn.semanticFile.nodeToScope.get(loopNode);
	const ownedScopes = new Set<Scope>();
	if (loopScope?.node === loopNode) {
		ownedScopes.add(loopScope);
	}
	traverseEstree(loopNode.body, (node) => {
		if (FUNCTION_UNIT_NODE_TYPES.has(node.type)) return ESTREE_SKIP;
		if (LOOP_STATEMENT_TYPES.has(node.type)) return ESTREE_SKIP;
		const scope = fn.semanticFile.nodeToScope.get(node);
		if (scope?.node === node) ownedScopes.add(scope);
	});
	const captured = [...ownedScopes].flatMap(({ bindings }) =>
		bindings.filter((binding) => binding.scopedTo === "captured"),
	);
	if (captured.length === 0) {
		return null;
	}
	const scopeId = program.nextCaptureScopeId--;
	if (program.recordLowering !== undefined) {
		const owner = program.recordLowering.functions.get(fn.functionIndex);
		const bindings = captured.map((binding) =>
			program.sourceOrigins!.bindingKey(binding),
		);
		if (owner?.status === "known" && bindings.every((key) => key !== undefined))
			program.recordLowering.captureScopes.set(
				scopeId,
				JSON.stringify(["iteration", owner.key, bindings.sort()]),
			);
	}
	captured.forEach((binding, index) => {
		program.bindingToStorage.set(binding, {
			type: "captured",
			functionIndex: scopeId,
			index,
		});
	});
	return {
		scopeId,
		slotCount: captured.length,
		capturesHead:
			loopScope?.node === loopNode &&
			loopScope.bindings.some((binding) => binding.scopedTo === "captured"),
	};
}

/**
 * Compile a classic for loop: init runs once, then it behaves like a while
 * loop with the update block as the continue target.
 */
function compileForStatement(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	block: CoreFrontendBlock,
	statement: ESTree.ForStatement,
) {
	if (
		statement.init?.type === "VariableDeclaration" &&
		(statement.init.kind === "using" || statement.init.kind === "await using")
	) {
		const { entryIdx } = compileDisposableRegion(
			program,
			fn,
			statement.init.kind === "await using",
			(entry) => {
				compileForStatementBody(program, fn, entry, statement);
				return fn.blocks.at(-1)!;
			},
		);
		block.emitter.emit({ type: "jump", blocks: [entryIdx] });
		return;
	}

	compileForStatementBody(program, fn, block, statement);
}

/**
 * Whether a for-loop initializer can retain the environment it runs in. Only a
 * closure or a direct eval created there observes that environment, so without
 * one the first iteration can keep it instead of copying it.
 */
function mayCaptureLoopHead(init: ESTree.ForStatement["init"]): boolean {
	return (
		traverseEstree(init, (node) =>
			FUNCTION_UNIT_NODE_TYPES.has(node.type) ||
			node.type === "ClassExpression" ||
			(node.type === "CallExpression" &&
				node.callee.type === "Identifier" &&
				node.callee.name === "eval")
				? ESTREE_STOP
				: undefined,
		) === ESTREE_STOP
	);
}

function compileForStatementBody(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	block: CoreFrontendBlock,
	statement: ESTree.ForStatement,
) {
	// Per-iteration env, if head or body bindings are captured. ENV_PUSH enters scope
	// L0 (so the init stores into it), ENV_COPY before the first test copies L0→L1
	// when the init could have captured L0, each update copies Li→Li+1 (the
	// increment runs in the new env), and ENV_POP restores the enclosing env on
	// exit. Set up before the init compiles so the head bindings resolve to the
	// scope env.
	const perIter = setupPerIterationScope(program, fn, statement);
	if (perIter) {
		block.emitter.emit({
			type: "envPush",
			scopeId: perIter.scopeId,
			slotCount: perIter.slotCount,
		});
	}

	const initCursor: CoreFrontendCursor = { block };
	if (statement.init) emitSourcePos(program, block, statement.init);
	if (statement.init?.type === "VariableDeclaration") {
		compileVariableDeclaration(program, fn, initCursor, statement.init);
	} else if (statement.init) {
		compileExpression(program, fn, initCursor, statement.init);
	}

	if (perIter && mayCaptureLoopHead(statement.init)) {
		initCursor.block.emitter.emit({
			type: "envCopy",
			scopeId: perIter.scopeId,
			slotCount: perIter.slotCount,
		});
	}
	resetEvalCompletion(fn, initCursor.block);

	const headerIdx = fn.blocks.push({ emitter: unboundCoreEmitter }) - 1;
	initCursor.block.emitter.emit({
		type: "jump",
		blocks: [headerIdx],
	});

	const loop: SemanticControlContext = {
		kind: "loop",
		breakJumps: [],
		continueJumps: [],
		labels: takePendingLabels(fn),
		perIterationScopeId: perIter?.scopeId,
		perIterationSlotCount: perIter?.slotCount,
	};
	(fn.loops ??= []).push(loop);

	const headerCursor: CoreFrontendCursor = { block: fn.blocks[headerIdx]! };
	emitSourcePos(program, headerCursor.block, statement.test ?? statement);
	let branch: BranchJumps;
	if (statement.test) {
		branch = compileBranch(program, fn, headerCursor, statement.test);
	} else {
		const condition = nextCoreVariable(fn);
		headerCursor.block.emitter.emit({
			type: "createBoolean",
			registers: [condition],
			value: true,
		});
		branch = emitBranch(fn, headerCursor, condition);
	}

	const bodyIdx = compileStatementsToBlock(program, fn, [statement.body]);
	patchBranchJumps(branch.whenTrue, bodyIdx);

	// The update block is the continue target and closes the back edge.
	const bodyLastBlock = fn.blocks.at(-1)!;
	const updateIdx = fn.blocks.push({ emitter: unboundCoreEmitter }) - 1;
	bodyLastBlock.emitter.emit({
		type: "jump",
		blocks: [updateIdx],
	});

	const updateCursor: CoreFrontendCursor = { block: fn.blocks[updateIdx]! };
	emitSourcePos(program, updateCursor.block, statement.update ?? statement);
	// CreatePerIterationEnvironment: copy the bindings forward (Li→Li+1) before the
	// increment, so the increment and next test/body run in the fresh env.
	if (perIter) {
		updateCursor.block.emitter.emit({
			type: "envCopy",
			scopeId: perIter.scopeId,
			slotCount: perIter.slotCount,
		});
	}
	if (statement.update) {
		compileExpression(program, fn, updateCursor, statement.update);
	}
	updateCursor.block.emitter.emit({
		type: "jump",
		blocks: [headerIdx],
	});

	const exitIdx = fn.blocks.push({ emitter: unboundCoreEmitter }) - 1;
	// The exit block runs ENV_POP for the normal (test-false) exit and for any break
	// targeting this loop (both jump here). A break/continue crossing this loop to an
	// outer target instead pops via emitBreak/emitContinue.
	if (perIter) {
		fn.blocks[exitIdx]!.emitter.emit({ type: "envPop" });
	}
	patchBranchJumps(branch.whenFalse, exitIdx);
	for (const jump of loop.breakJumps) {
		jump.blocks[0] = exitIdx;
	}
	for (const jump of loop.continueJumps) {
		jump.blocks[0] = updateIdx;
	}
	fn.loops.pop();
}

/**
 * Compile for-of: GetIterator over the right side, a step header, and a
 * protected binding+body region whose handler closes the iterator before
 * rethrowing. break/return close through the loop context; continue jumps
 * straight back to the step header (no close, per spec).
 */
function compileForOfStatement(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	block: CoreFrontendBlock,
	statement: ESTree.ForOfStatement,
) {
	const entryCursor: CoreFrontendCursor = { block };
	const perIter = setupPerIterationScope(program, fn, statement);
	const lexicalHead =
		statement.left.type === "VariableDeclaration" && statement.left.kind !== "var";
	const deferInitialEnv =
		perIter !== null &&
		!perIter.capturesHead &&
		!statement.await &&
		statement.left.type === "VariableDeclaration" &&
		(statement.left.kind === "let" || statement.left.kind === "const");
	if (perIter && lexicalHead && !deferInitialEnv) {
		entryCursor.block.emitter.emit({
			type: "envPush",
			scopeId: perIter.scopeId,
			slotCount: perIter.slotCount,
		});
	}
	if (lexicalHead) {
		const scope = fn.semanticFile.nodeToScope.get(statement);
		if (scope) {
			// ForIn/OfHeadEvaluation evaluates the RHS with every ForDeclaration
			// bound name present but uninitialized, including destructuring names.
			emitTdzHoleInits(program, fn, entryCursor.block, scope.bindings);
		}
	}
	const iterable = compileExpression(program, fn, entryCursor, statement.right);
	if (iterable === -1) {
		return;
	}
	resetEvalCompletion(fn, entryCursor.block);

	if (statement.await) {
		compileForAwaitOfLoop(
			program,
			fn,
			entryCursor,
			iterable,
			statement.left,
			statement.body,
			perIter,
			lexicalHead && perIter !== null,
		);
	} else {
		compileForOfLoop(
			program,
			fn,
			entryCursor,
			iterable,
			statement.left,
			statement.body,
			perIter,
			deferInitialEnv ? "deferred" : lexicalHead && perIter !== null,
		);
	}
}

function compileForInStatement(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	block: CoreFrontendBlock,
	statement: ESTree.ForInStatement,
) {
	const entryCursor: CoreFrontendCursor = { block };
	const perIter = setupPerIterationScope(program, fn, statement);
	const lexicalHead =
		statement.left.type === "VariableDeclaration" && statement.left.kind !== "var";
	if (perIter && lexicalHead) {
		entryCursor.block.emitter.emit({
			type: "envPush",
			scopeId: perIter.scopeId,
			slotCount: perIter.slotCount,
		});
	}
	if (lexicalHead) {
		const scope = fn.semanticFile.nodeToScope.get(statement);
		if (scope) {
			emitTdzHoleInits(program, fn, entryCursor.block, scope.bindings);
		}
	}
	// Annex B: sloppy `for (var x = init in obj)` assigns its initializer, with
	// NamedEvaluation, before evaluating the object.
	if (
		statement.left.type === "VariableDeclaration" &&
		statement.left.kind === "var" &&
		statement.left.declarations[0]?.init
	) {
		compileVariableDeclaration(program, fn, entryCursor, statement.left);
	}
	const source = compileExpression(program, fn, entryCursor, statement.right);
	if (source === -1) {
		return;
	}

	const literal = statement.right;
	const property =
		program.facts.world.primordialPolicy === "locked" &&
		literal.type === "ObjectExpression" &&
		literal.properties.length === 1
			? literal.properties[0]
			: undefined;
	const name = property?.type === "Property" ? staticPropertyName(property) : undefined;
	// A fresh literal with a locked Object.prototype has no inherited enumerable
	// keys. The __proto__ definition can give the literal a different prototype.
	const onlyKey = name === "__proto__" ? undefined : name;
	const keys = nextCoreVariable(fn);
	if (onlyKey === undefined)
		entryCursor.block.emitter.emit({ type: "forInKeys", registers: [keys, source] });
	resetEvalCompletion(fn, entryCursor.block);
	if (perIter && !lexicalHead) {
		entryCursor.block.emitter.emit({
			type: "envPush",
			scopeId: perIter.scopeId,
			slotCount: perIter.slotCount,
		});
	}
	const loop: SemanticControlContext = {
		kind: "loop",
		breakJumps: [],
		continueJumps: [],
		labels: takePendingLabels(fn),
		perIterationScopeId: perIter?.scopeId,
		perIterationSlotCount: perIter?.slotCount,
	};
	(fn.loops ??= []).push(loop);
	const key = nextCoreVariable(fn);
	let bind = entryCursor.block;
	let headerIdx: number | undefined;
	let exit: Extract<CompilerInstruction, { type: "jump" }> | undefined;
	if (onlyKey !== undefined) {
		bind.emitter.emit({
			type: "createString",
			registers: [key],
			stringIndex: getOrCreateStringConstant(program, onlyKey),
		});
	} else {
		// The snapshot is a private dense array. Binding or leaving a key never
		// invokes the array iterator protocol or requires an IteratorClose handler.
		const index = nextCoreVariable(fn);
		const length = nextCoreVariable(fn);
		const lengthKey = nextCoreVariable(fn);
		const header: CoreFrontendBlock = { emitter: unboundCoreEmitter };
		headerIdx = fn.blocks.push(header) - 1;
		entryCursor.block.emitter.emit(
			{ type: "createNumber", registers: [index], value: 0 },
			{
				type: "createString",
				registers: [lengthKey],
				stringIndex: getOrCreateStringConstant(program, "length"),
			},
			{ type: "loadProperty", registers: [length, keys, lengthKey] },
			{ type: "jump", blocks: [headerIdx] },
		);
		const filter: CoreFrontendBlock = { emitter: unboundCoreEmitter };
		const filterIdx = fn.blocks.push(filter) - 1;
		bind = { emitter: unboundCoreEmitter };
		const bindIdx = fn.blocks.push(bind) - 1;
		const inBounds = nextCoreVariable(fn);
		const present = nextCoreVariable(fn);
		exit = { type: "jump", blocks: [-1] };
		header.emitter.emit(
			{ type: "binary", registers: [inBounds, index, length], operator: "<" },
			{ type: "jumpIf", registers: [inBounds], blocks: [filterIdx] },
			exit,
		);
		filter.emitter.emit(
			{ type: "loadProperty", registers: [key, keys, index] },
			{ type: "unary", registers: [index, index], operator: "increment" },
			{ type: "forInHas", registers: [present, source, key, keys] },
			{ type: "jumpIf", registers: [present], blocks: [bindIdx] },
			{ type: "jump", blocks: [headerIdx] },
		);
	}
	if (perIter)
		bind.emitter.emit({
			type: "envCopy",
			scopeId: perIter.scopeId,
			slotCount: perIter.slotCount,
		});
	const last = compileForInOfIteration(
		program,
		fn,
		bind,
		statement.left,
		key,
		statement.body,
	);
	const exitIdx = fn.blocks.push({ emitter: unboundCoreEmitter }) - 1;
	last.emitter.emit({ type: "jump", blocks: [headerIdx ?? exitIdx] });
	if (exit !== undefined) exit.blocks[0] = exitIdx;
	if (perIter) fn.blocks[exitIdx]!.emitter.emit({ type: "envPop" });
	for (const jump of loop.breakJumps) jump.blocks[0] = exitIdx;
	for (const jump of loop.continueJumps) jump.blocks[0] = headerIdx ?? exitIdx;
	fn.loops.pop();
}

function compileForInOfIteration(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	bindBlock: CoreFrontendBlock,
	left: ESTree.ForOfStatement["left"],
	valueRegister: number,
	body: ESTree.Statement,
): CoreFrontendBlock {
	const resourceDeclaration =
		left.type === "VariableDeclaration" &&
		(left.kind === "using" || left.kind === "await using");
	if (resourceDeclaration) {
		const { entryIdx, tail } = compileDisposableRegion(
			program,
			fn,
			left.kind === "await using",
			(entry) =>
				compileForInOfBindingAndBody(program, fn, entry, left, valueRegister, body, true),
		);
		bindBlock.emitter.emit({ type: "jump", blocks: [entryIdx] });
		return tail;
	}

	return compileForInOfBindingAndBody(
		program,
		fn,
		bindBlock,
		left,
		valueRegister,
		body,
		false,
	);
}

function compileForInOfBindingAndBody(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	bindBlock: CoreFrontendBlock,
	left: ESTree.ForOfStatement["left"],
	valueRegister: number,
	body: ESTree.Statement,
	resourceDeclaration: boolean,
): CoreFrontendBlock {
	const bindCursor: CoreFrontendCursor = { block: bindBlock };
	const boundValue = resourceDeclaration
		? compileAddDisposableResource(
				program,
				fn,
				bindCursor,
				valueRegister,
				left.type === "VariableDeclaration" && left.kind === "await using",
			)
		: valueRegister;
	if (left.type === "VariableDeclaration") {
		const declaration = left.declarations[0];
		if (declaration) {
			compilePatternTarget(program, fn, bindCursor, declaration.id, boundValue);
		}
	} else if ((left as ESTree.Node).type === "CallExpression") {
		compileCallAssignmentTarget(
			program,
			fn,
			bindCursor,
			left as unknown as ESTree.CallExpression,
		);
	} else {
		compilePatternTarget(program, fn, bindCursor, left, boundValue, true);
	}

	const bodyIdx = compileStatementsToBlock(program, fn, [body]);
	bindCursor.block.emitter.emit({ type: "jump", blocks: [bodyIdx] });
	return fn.blocks.at(-1)!;
}

/**
 * Drive a for-of iterable through the iterator
 * protocol, binding each value to the loop target and running the body inside a
 * protected range that closes the iterator on a throw.
 */
function compileForOfLoop(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	entryCursor: CoreFrontendCursor,
	iterable: number,
	left: ESTree.ForOfStatement["left"],
	body: ESTree.Statement,
	perIter: { scopeId: number; slotCount: number } | null,
	perIterEnvEntered: boolean | "deferred",
) {
	const labels = takePendingLabels(fn);
	const iteratorRegister = nextCoreVariable(fn);
	const nextRegister = nextCoreVariable(fn);
	entryCursor.block.emitter.emit({
		type: "getIterator",
		registers: [iteratorRegister, nextRegister, iterable],
	});
	let enteredRegister: number | undefined;
	if (perIterEnvEntered === "deferred") {
		enteredRegister = nextCoreVariable(fn);
		entryCursor.block.emitter.emit({
			type: "createBoolean",
			registers: [enteredRegister],
			value: false,
		});
	}
	if (perIter && perIterEnvEntered === false) {
		entryCursor.block.emitter.emit({
			type: "envPush",
			scopeId: perIter.scopeId,
			slotCount: perIter.slotCount,
		});
	}

	const headerIdx = fn.blocks.push({ emitter: unboundCoreEmitter }) - 1;
	entryCursor.block.emitter.emit({
		type: "jump",
		blocks: [headerIdx],
	});

	const loop: SemanticControlContext = {
		kind: "loop",
		breakJumps: [],
		continueJumps: [],
		iteratorRegister,
		iteratorCloseNormal: true,
		labels,
		perIterationScopeId: perIter?.scopeId,
		perIterationSlotCount: perIter?.slotCount,
	};
	(fn.loops ??= []).push(loop);

	const header = fn.blocks[headerIdx]!;
	const valueRegister = nextCoreVariable(fn);
	const doneRegister = nextCoreVariable(fn);
	loop.iteratorDoneRegister = doneRegister;
	header.emitter.emit({
		type: "iteratorStep",
		registers: [valueRegister, doneRegister, iteratorRegister, nextRegister],
	});
	const exitJump: Extract<CompilerInstruction, { type: "jumpIf" }> = {
		type: "jumpIf",
		registers: [doneRegister],
		// Patched below, once the exit block exists.
		blocks: [-1],
	};
	header.emitter.emit(exitJump);

	// Binding and body run inside a protected range; a throw closes the
	// iterator and propagates. The step itself stays unprotected, as specced.
	const bindBlock: CoreFrontendBlock = { emitter: unboundCoreEmitter };
	const bindIdx = fn.blocks.push(bindBlock) - 1;
	header.emitter.emit({ type: "jump", blocks: [bindIdx] });

	let protectedBindBlock = bindBlock;
	if (perIter) {
		let copyBlock = bindBlock;
		let protectedBindIdx: number | undefined;
		if (enteredRegister !== undefined) {
			copyBlock = { emitter: unboundCoreEmitter };
			const copyIdx = fn.blocks.push(copyBlock) - 1;
			protectedBindBlock = { emitter: unboundCoreEmitter };
			protectedBindIdx = fn.blocks.push(protectedBindBlock) - 1;
			// Only body bindings are captured, so an empty loop needs no environment.
			// Keep it until loop exit so iterator calls and abrupt cleanup retain the
			// same environment chain as subsequent iterations.
			bindBlock.emitter.emit(
				{ type: "jumpIf", registers: [enteredRegister], blocks: [copyIdx] },
				{
					type: "envPush",
					scopeId: perIter.scopeId,
					slotCount: perIter.slotCount,
				},
				{ type: "createBoolean", registers: [enteredRegister], value: true },
				{ type: "jump", blocks: [protectedBindIdx] },
			);
		}
		copyBlock.emitter.emit({
			type: "envCopy",
			scopeId: perIter.scopeId,
			slotCount: perIter.slotCount,
		});
		if (protectedBindIdx !== undefined) {
			copyBlock.emitter.emit({
				type: "jump",
				blocks: [protectedBindIdx],
			});
		}
	}

	const tryBegin: Extract<CompilerInstruction, { type: "tryBegin" }> = {
		type: "tryBegin",
		// Patched below: [handler, end].
		blocks: [-1, -1],
	};
	protectedBindBlock.emitter.emit(tryBegin);

	// The protected range ends before the back edge.
	const bodyLastBlock = compileForInOfIteration(
		program,
		fn,
		protectedBindBlock,
		left,
		valueRegister,
		body,
	);
	const back: CoreFrontendBlock = { emitter: unboundCoreEmitter };
	const backIdx = fn.blocks.push(back) - 1;
	back.emitter.emit({ type: "tryEnd" }, { type: "jump", blocks: [headerIdx] });
	bodyLastBlock.emitter.emit({
		type: "jump",
		blocks: [backIdx],
	});
	tryBegin.blocks[1] = backIdx;

	// Handler: close the iterator, rethrow the original completion.
	const handlerBlock: CoreFrontendBlock = { emitter: unboundCoreEmitter };
	tryBegin.blocks[0] = fn.blocks.push(handlerBlock) - 1;
	const caughtRegister = nextCoreVariable(fn);
	handlerBlock.emitter.emit({
		type: "catch",
		registers: [caughtRegister],
	});
	const rethrowBlock = emitIteratorCloseForCompletion(
		program,
		fn,
		handlerBlock,
		iteratorRegister,
		false,
		doneRegister,
	);
	rethrowBlock.emitter.emit({
		type: "throw",
		registers: [caughtRegister],
	});

	const exitIdx = fn.blocks.push({ emitter: unboundCoreEmitter }) - 1;
	// Restore the enclosing env on the normal (done) exit and on any break targeting
	// this loop (both jump here). The throw handler above does not pop: a rethrow
	// unwinds the frame (or is caught in an outer scope, where the per-iteration
	// env's parent chain still resolves correctly).
	if (perIter) {
		if (enteredRegister === undefined) {
			fn.blocks[exitIdx]!.emitter.emit({ type: "envPop" });
		} else {
			const popIdx = fn.blocks.push({ emitter: unboundCoreEmitter }) - 1;
			const afterIdx = fn.blocks.push({ emitter: unboundCoreEmitter }) - 1;
			fn.blocks[exitIdx]!.emitter.emit(
				{ type: "jumpIf", registers: [enteredRegister], blocks: [popIdx] },
				{ type: "jump", blocks: [afterIdx] },
			);
			fn.blocks[popIdx]!.emitter.emit(
				{ type: "envPop" },
				{ type: "jump", blocks: [afterIdx] },
			);
		}
	}
	exitJump.blocks[0] = exitIdx;
	for (const jump of loop.breakJumps) {
		jump.blocks[0] = exitIdx;
	}
	for (const jump of loop.continueJumps) {
		jump.blocks[0] = headerIdx;
	}
	fn.loops.pop();
}

/**
 * for-await-of: like for-of, but the source is obtained as an async iterator
 * (@@asyncIterator, or the sync iterator wrapped) and each step's next() result
 * is awaited before unpacking { value, done }. Only valid inside an async
 * function/generator. Structurally mirrors compileForOfLoop; the difference
 * is the async-iterator get and the await-driven header step.
 */
function compileForAwaitOfLoop(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	entryCursor: CoreFrontendCursor,
	iterable: number,
	left: ESTree.ForOfStatement["left"],
	body: ESTree.Statement,
	perIter: { scopeId: number; slotCount: number } | null,
	perIterEnvEntered: boolean,
) {
	const labels = takePendingLabels(fn);
	const iteratorRegister = nextCoreVariable(fn);
	const nextRegister = nextCoreVariable(fn);
	const doneRegister = nextCoreVariable(fn);
	entryCursor.block.emitter.emit({
		type: "getAsyncIterator",
		registers: [iteratorRegister, nextRegister, iterable],
	});
	entryCursor.block.emitter.emit({
		type: "createBoolean",
		registers: [doneRegister],
		value: false,
	});
	if (perIter && !perIterEnvEntered) {
		entryCursor.block.emitter.emit({
			type: "envPush",
			scopeId: perIter.scopeId,
			slotCount: perIter.slotCount,
		});
	}

	const headerIdx = fn.blocks.push({ emitter: unboundCoreEmitter }) - 1;
	entryCursor.block.emitter.emit({ type: "jump", blocks: [headerIdx] });

	const loop: SemanticControlContext = {
		kind: "loop",
		breakJumps: [],
		continueJumps: [],
		iteratorRegister,
		iteratorDoneRegister: doneRegister,
		iteratorCloseNormal: true,
		iteratorCloseAsync: true,
		labels,
		perIterationScopeId: perIter?.scopeId,
		perIterationSlotCount: perIter?.slotCount,
	};
	(fn.loops ??= []).push(loop);

	const headerCursor: CoreFrontendCursor = { block: fn.blocks[headerIdx]! };
	const rawRegister = nextCoreVariable(fn);
	headerCursor.block.emitter.emit({
		type: "iteratorNext",
		registers: [rawRegister, iteratorRegister, nextRegister],
	});
	const resumed = nextCoreVariable(fn);
	const mode = nextCoreVariable(fn);
	headerCursor.block.emitter.emit({
		type: "await",
		registers: [resumed, mode, rawRegister],
	});
	emitResumeDispatch(program, fn, headerCursor, resumed, mode, false, true);

	const valueRegister = nextCoreVariable(fn);
	const boundValueBlock: CoreFrontendBlock = { emitter: unboundCoreEmitter };
	const boundValueIdx = fn.blocks.push(boundValueBlock) - 1;

	// The typed settlement job can supply a value when the done:false result
	// object would only be inspected here and its `then` lookup has no effects.
	const boundValueMode = nextCoreVariable(fn);
	const isBoundValue = nextCoreVariable(fn);
	const resultRegister = nextCoreVariable(fn);
	headerCursor.block.emitter.emit(
		{
			type: "createNumber",
			registers: [boundValueMode],
			value: RESUME_MODE_ITERATOR_VALUE,
		},
		{ type: "binary", registers: [isBoundValue, mode, boundValueMode], operator: "===" },
		{ type: "jumpIf", registers: [isBoundValue], blocks: [boundValueIdx] },
		{ type: "awaitFulfilled", registers: [resultRegister, resumed] },
	);

	const resultDone = nextCoreVariable(fn);
	const doneKey = nextCoreVariable(fn);
	headerCursor.block.emitter.emit({
		type: "createString",
		registers: [doneKey],
		stringIndex: getOrCreateStringConstant(program, "done"),
	});
	headerCursor.block.emitter.emit({
		type: "loadProperty",
		registers: [resultDone, resultRegister, doneKey],
	});
	const exitJump: Extract<CompilerInstruction, { type: "jumpIf" }> = {
		type: "jumpIf",
		registers: [resultDone],
		blocks: [-1],
	};
	headerCursor.block.emitter.emit(exitJump);

	const valueKey = nextCoreVariable(fn);
	headerCursor.block.emitter.emit({
		type: "createString",
		registers: [valueKey],
		stringIndex: getOrCreateStringConstant(program, "value"),
	});
	headerCursor.block.emitter.emit({
		type: "loadProperty",
		registers: [valueRegister, resultRegister, valueKey],
	});

	// Binding and body run inside a protected range; a throw closes the iterator.
	const bindBlock: CoreFrontendBlock = { emitter: unboundCoreEmitter };
	const bindIdx = fn.blocks.push(bindBlock) - 1;
	boundValueBlock.emitter.emit(
		{ type: "move", registers: [valueRegister, resumed] },
		{ type: "jump", blocks: [bindIdx] },
	);
	headerCursor.block.emitter.emit({ type: "jump", blocks: [bindIdx] });

	if (perIter) {
		bindBlock.emitter.emit({
			type: "envCopy",
			scopeId: perIter.scopeId,
			slotCount: perIter.slotCount,
		});
	}

	const tryBegin: Extract<CompilerInstruction, { type: "tryBegin" }> = {
		type: "tryBegin",
		blocks: [-1, -1],
	};
	bindBlock.emitter.emit(tryBegin);

	const bodyLastBlock = compileForInOfIteration(
		program,
		fn,
		bindBlock,
		left,
		valueRegister,
		body,
	);
	const back: CoreFrontendBlock = { emitter: unboundCoreEmitter };
	const backIdx = fn.blocks.push(back) - 1;
	back.emitter.emit({ type: "tryEnd" }, { type: "jump", blocks: [headerIdx] });
	bodyLastBlock.emitter.emit({ type: "jump", blocks: [backIdx] });
	tryBegin.blocks[1] = backIdx;

	// Handler: await the close, but preserve the original throw over every close
	// failure as required by AsyncIteratorClose.
	const handlerBlock: CoreFrontendBlock = { emitter: unboundCoreEmitter };
	tryBegin.blocks[0] = fn.blocks.push(handlerBlock) - 1;
	const caughtRegister = nextCoreVariable(fn);
	handlerBlock.emitter.emit({ type: "catch", registers: [caughtRegister] });
	const rethrowBlock = emitIteratorCloseForCompletion(
		program,
		fn,
		handlerBlock,
		iteratorRegister,
		false,
		doneRegister,
		true,
	);
	rethrowBlock.emitter.emit({ type: "throw", registers: [caughtRegister] });

	const exitIdx = fn.blocks.push({ emitter: unboundCoreEmitter }) - 1;
	if (perIter) {
		fn.blocks[exitIdx]!.emitter.emit({ type: "envPop" });
	}
	exitJump.blocks[0] = exitIdx;
	for (const jump of loop.breakJumps) {
		jump.blocks[0] = exitIdx;
	}
	for (const jump of loop.continueJumps) {
		jump.blocks[0] = headerIdx;
	}
	fn.loops.pop();
}

/**
 * Consume the labels a LabeledStatement stashed for the loop/switch it
 * immediately precedes, clearing them so nested statements don't inherit them.
 */
function takePendingLabels(fn: CoreFrontendFunction): Set<string> | undefined {
	const labels = fn.pendingLabels;
	fn.pendingLabels = undefined;
	return labels && labels.length > 0 ? new Set(labels) : undefined;
}

const LOOP_STATEMENT_TYPES = new Set<string>([
	"ForStatement",
	"ForInStatement",
	"ForOfStatement",
	"WhileStatement",
	"DoWhileStatement",
]);

/**
 * Compile a labeled statement. Labels on a loop/switch attach to that scope's
 * context (so labeled break/continue can target it); a label on any other
 * statement makes a break-only target whose break jumps to the join after it.
 */
function compileLabeledStatement(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	block: CoreFrontendBlock,
	statement: ESTree.LabeledStatement,
) {
	// Peel stacked labels (`a: b: for ...`) down to the labeled statement.
	const labels: Array<string> = [];
	let inner: ESTree.Statement = statement;
	while (inner.type === "LabeledStatement") {
		labels.push(inner.label.name);
		inner = inner.body;
	}

	if (LOOP_STATEMENT_TYPES.has(inner.type)) {
		// The following loop/switch claims these labels for its own context.
		fn.pendingLabels = labels;
		const entry = compileStatementsToBlock(program, fn, [inner]);
		block.emitter.emit({ type: "jump", blocks: [entry] });
		return;
	}

	// Labeled non-loop statement: a break-only target.
	const labelContext: SemanticControlContext = {
		kind: "label",
		breakJumps: [],
		continueJumps: [],
		labels: new Set(labels),
	};
	(fn.loops ??= []).push(labelContext);
	const bodyEntry = compileStatementsToBlock(
		program,
		fn,
		normalizeStatementOrBlock(inner),
	);
	block.emitter.emit({ type: "jump", blocks: [bodyEntry] });
	const bodyTail = fn.blocks.at(-1)!;
	fn.loops.pop();

	const joinIdx = fn.blocks.push({ emitter: unboundCoreEmitter }) - 1;
	bodyTail.emitter.emit({ type: "jump", blocks: [joinIdx] });
	for (const jump of labelContext.breakJumps) {
		jump.blocks[0] = joinIdx;
	}
}

function compileBreakStatement(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	block: CoreFrontendBlock,
	statement: ESTree.BreakStatement,
) {
	const label = statement.label?.name;
	const target =
		label === undefined
			? fn.loops?.findLast((c) => c.kind === "loop" || c.kind === "switch")
			: fn.loops?.findLast((c) => c.labels?.has(label));
	if (!target) {
		return;
	}

	// Routes through any enclosing finalizers before reaching the target.
	emitBreak(program, fn, block, label);
}

function compileContinueStatement(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	block: CoreFrontendBlock,
	statement: ESTree.ContinueStatement,
) {
	const label = statement.label?.name;
	const target =
		label === undefined
			? fn.loops?.findLast((c) => c.kind === "loop")
			: fn.loops?.findLast((c) => c.kind === "loop" && c.labels?.has(label));
	if (!target) {
		// meriyah misses a label on a non-iteration statement around the loop.
		throw new SyntaxDiagnostic("parse", `Undefined continue target '${label ?? ""}'`);
	}

	emitContinue(program, fn, block, label);
}

/**
 * Compile a throw statement. The unwinding to the nearest handler happens in
 * the VM based on the statically known handler ranges.
 */
function compileThrowStatement(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	block: CoreFrontendBlock,
	statement: ESTree.ThrowStatement,
) {
	const cursor: CoreFrontendCursor = { block };
	const value = compileExpression(program, fn, cursor, statement.argument);
	cursor.block.emitter.emit({
		type: "throw",
		registers: [value],
	});
}

/**
 * The environment a protected range starts in. A throw can leave scopes the range
 * pushed on the chain, or come after an abrupt exit already popped one the range started
 * in; the handler must run in this environment instead (ECMAScript restores the running
 * context's LexicalEnvironment after every block and loop body, whatever the completion).
 * The save precedes the range; when the range turns out not to edit the environment,
 * nothing reads it and Core drops it.
 */
interface HandlerEnvironment {
	readonly register: number;
	readonly edits: number;
}

function saveHandlerEnvironment(
	fn: CoreFrontendFunction,
	block: CoreFrontendBlock,
): HandlerEnvironment {
	const register = nextCoreVariable(fn);
	block.emitter.emit({ type: "envSave", registers: [register] });
	return { register, edits: directCoreEnvironmentEdits(fn) };
}

/** Follows a handler's `catch`, once its protected range has been emitted. */
function restoreHandlerEnvironment(
	fn: CoreFrontendFunction,
	handler: CoreFrontendBlock,
	saved: HandlerEnvironment,
	editsInRange: number,
) {
	if (editsInRange !== saved.edits)
		handler.emitter.emit({ type: "envRestore", registers: [saved.register] });
}

/**
 * Compile a try statement. try/catch without a finalizer keeps the simple
 * marker-delimited handler shape; a finalizer switches to the completion-record
 * model in compileTryFinally.
 */
function compileTryStatement(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	block: CoreFrontendBlock,
	statement: ESTree.TryStatement,
) {
	if (statement.finalizer) {
		compileTryFinally(program, fn, block, statement);
	} else {
		compileTryCatch(program, fn, block, statement);
	}
}

/**
 * Compile try/catch with no finalizer into a marker-delimited protected range
 * with the handler compiled out-of-line.
 */
function compileTryCatch(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	block: CoreFrontendBlock,
	statement: ESTree.TryStatement,
) {
	resetEvalCompletion(fn, block);
	const environment = saveHandlerEnvironment(fn, block);
	const tryBegin: Extract<CompilerInstruction, { type: "tryBegin" }> = {
		type: "tryBegin",
		// Patched below, once the handler and exit blocks exist.
		blocks: [-1, -1],
	};
	block.emitter.emit(tryBegin);

	// A jump can already leave a protected range. Route it out of line when an
	// enclosing iterator's close could throw while carrying out the exit.
	const scopes = fn.loops;
	const tryExits: Array<DeferredTryExit> | undefined = scopes?.some(
		(scope) => scope.iteratorRegister !== undefined,
	)
		? []
		: undefined;
	if (tryExits) {
		scopes!.push({ kind: "try", breakJumps: [], continueJumps: [], tryExits });
	}
	const tryBlock = compileStatementsToBlock(program, fn, [statement.block]);
	if (tryExits) scopes!.pop();
	block.emitter.emit({
		type: "jump",
		blocks: [tryBlock],
	});

	// The end marker lives directly after the try body, so the protected range
	// ends before the handler.
	const tryBodyLastBlock = fn.blocks.at(-1)!;
	const tryExit: CoreFrontendBlock = { emitter: unboundCoreEmitter };
	const tryExitIdx = fn.blocks.push(tryExit) - 1;
	tryExit.emitter.emit({ type: "tryEnd" });
	tryBegin.blocks[1] = tryExitIdx;
	tryBodyLastBlock.emitter.emit({
		type: "jump",
		blocks: [tryExitIdx],
	});
	const editsInRange = directCoreEnvironmentEdits(fn);

	// Core attaches handlers at emission time. Closes already emitted for loops
	// inside the try keep its handler. These exits resume under the outer handlers.
	for (const { jump, resume } of tryExits ?? []) {
		const exit: CoreFrontendBlock = { emitter: unboundCoreEmitter };
		jump.blocks[0] = fn.blocks.push(exit) - 1;
		resume(exit);
	}

	// The handler block must start with the catch instruction, which consumes
	// the throw completion the unwinder left in place.
	const handlerBlock: CoreFrontendBlock = { emitter: unboundCoreEmitter };
	tryBegin.blocks[0] = fn.blocks.push(handlerBlock) - 1;

	const caughtRegister = nextCoreVariable(fn);
	handlerBlock.emitter.emit({
		type: "catch",
		registers: [caughtRegister],
	});
	restoreHandlerEnvironment(fn, handlerBlock, environment, editsInRange);

	if (statement.handler) {
		// Catch parameter destructuring can branch; throws inside it happen
		// past the protected range and so propagate outward, as specced.
		const handlerCursor: CoreFrontendCursor = { block: handlerBlock };
		if (statement.handler.param) {
			compilePatternTarget(
				program,
				fn,
				handlerCursor,
				statement.handler.param,
				caughtRegister,
			);
		}
		resetEvalCompletion(fn, handlerCursor.block);

		const catchBlock = compileStatementsToBlock(program, fn, [statement.handler.body]);
		handlerCursor.block.emitter.emit({
			type: "jump",
			blocks: [catchBlock],
		});
	} else {
		// try with neither catch nor finally is invalid; rethrow to be safe.
		handlerBlock.emitter.emit({
			type: "throw",
			registers: [caughtRegister],
		});
	}
}

/**
 * Compile try { B } [catch (e) { C }] finally { F } with the finalizer
 * compiled *once* and shared across every exit (normal, throw, return). Each
 * exit edge sets a frame-local pending completion (kind + value registers) and
 * jumps into the finalizer; the finalizer epilogue re-dispatches it. A throw
 * out of the try body or the catch body both run the finalizer, and a return
 * routes through it via emitReturn.
 *
 * The completion registers are written only on normal edges (the throw path
 * rewrites them in the handler after `catch`), so nothing live crosses the
 * exception edge; being live across multiple blocks keeps them off the
 * register allocator's free list. return/break/continue out of the try/catch
 * route through the finalizer via emitReturn/emitBreak/emitContinue.
 */
function compileTryFinally(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	block: CoreFrontendBlock,
	statement: ESTree.TryStatement,
) {
	const kindReg = nextCoreVariable(fn);
	const valueReg = nextCoreVariable(fn);
	const finallyCtx: SemanticControlContext = {
		kind: "finally",
		breakJumps: [],
		continueJumps: [],
		finallyEntryJumps: [],
		completionKindReg: kindReg,
		completionValueReg: valueReg,
		finalizerArms: new Map(),
	};
	const entryJumps = finallyCtx.finallyEntryJumps!;

	// Route a normal completion into the finalizer (falls through afterward).
	const routeNormal = (target: CoreFrontendBlock) =>
		routeThroughFinalizer(target, finallyCtx, "normal", null);
	// Route a thrown completion in: the epilogue re-throws the stashed value.
	const routeThrow = (target: CoreFrontendBlock, value: number) =>
		routeThroughFinalizer(
			target,
			finallyCtx,
			"throw",
			(b) => b.emitter.emit({ type: "throw", registers: [valueReg] }),
			value,
		);

	// --- protected try body ---
	resetEvalCompletion(fn, block);
	const environment = saveHandlerEnvironment(fn, block);
	const tryBegin: Extract<CompilerInstruction, { type: "tryBegin" }> = {
		type: "tryBegin",
		blocks: [-1, -1],
	};
	block.emitter.emit(tryBegin);

	fn.loops ??= [];
	fn.loops.push(finallyCtx);
	const tryBlock = compileStatementsToBlock(program, fn, [statement.block]);
	block.emitter.emit({ type: "jump", blocks: [tryBlock] });
	const tryBodyLastBlock = fn.blocks.at(-1)!;
	fn.loops.pop();

	// Normal completion of the try body ends the protected range and enters the
	// finalizer with a NORMAL completion.
	const tryNormalExit: CoreFrontendBlock = { emitter: unboundCoreEmitter };
	const tryNormalExitIdx = fn.blocks.push(tryNormalExit) - 1;
	tryNormalExit.emitter.emit({ type: "tryEnd" });
	tryBegin.blocks[1] = tryNormalExitIdx;
	tryBodyLastBlock.emitter.emit({ type: "jump", blocks: [tryNormalExitIdx] });
	routeNormal(tryNormalExit);
	const editsInTry = directCoreEnvironmentEdits(fn);

	// --- handler for the try body ---
	const handlerBlock: CoreFrontendBlock = { emitter: unboundCoreEmitter };
	tryBegin.blocks[0] = fn.blocks.push(handlerBlock) - 1;
	const caughtRegister = nextCoreVariable(fn);
	handlerBlock.emitter.emit({ type: "catch", registers: [caughtRegister] });
	restoreHandlerEnvironment(fn, handlerBlock, environment, editsInTry);

	if (statement.handler) {
		// Bind the catch parameter, then run the catch body in its own protected
		// range so a throw out of it still runs the finalizer.
		const handlerCursor: CoreFrontendCursor = { block: handlerBlock };
		if (statement.handler.param) {
			compilePatternTarget(
				program,
				fn,
				handlerCursor,
				statement.handler.param,
				caughtRegister,
			);
		}
		resetEvalCompletion(fn, handlerCursor.block);

		const catchTryBegin: Extract<CompilerInstruction, { type: "tryBegin" }> = {
			type: "tryBegin",
			blocks: [-1, -1],
		};
		handlerCursor.block.emitter.emit(catchTryBegin);

		fn.loops.push(finallyCtx);
		const catchBlock = compileStatementsToBlock(program, fn, [statement.handler.body]);
		handlerCursor.block.emitter.emit({ type: "jump", blocks: [catchBlock] });
		const catchBodyLastBlock = fn.blocks.at(-1)!;
		fn.loops.pop();

		const catchNormalExit: CoreFrontendBlock = { emitter: unboundCoreEmitter };
		const catchNormalExitIdx = fn.blocks.push(catchNormalExit) - 1;
		catchNormalExit.emitter.emit({ type: "tryEnd" });
		catchTryBegin.blocks[1] = catchNormalExitIdx;
		catchBodyLastBlock.emitter.emit({ type: "jump", blocks: [catchNormalExitIdx] });
		routeNormal(catchNormalExit);
		const editsInCatch = directCoreEnvironmentEdits(fn);

		const catchHandler: CoreFrontendBlock = { emitter: unboundCoreEmitter };
		catchTryBegin.blocks[0] = fn.blocks.push(catchHandler) - 1;
		const caught2 = nextCoreVariable(fn);
		catchHandler.emitter.emit({ type: "catch", registers: [caught2] });
		restoreHandlerEnvironment(fn, catchHandler, environment, editsInCatch);
		routeThrow(catchHandler, caught2);
	} else {
		// No catch clause: an exception in the body runs the finalizer then
		// re-propagates.
		routeThrow(handlerBlock, caughtRegister);
	}

	// --- finalizer body, compiled once with the finally context popped so its
	// own abrupt completions route to *enclosing* finalizers and override the
	// pending one. ---
	// A normal finalizer keeps the try or catch completion value; an abrupt one
	// replaces it with its own, undefined when empty.
	let finalizerEntryIdx: number;
	let savedCompletion: number | undefined;
	if (fn.completionRegister === undefined) {
		finalizerEntryIdx = compileStatementsToBlock(program, fn, [statement.finalizer!]);
	} else {
		savedCompletion = nextCoreVariable(fn);
		const prologue: CoreFrontendBlock = { emitter: unboundCoreEmitter };
		finalizerEntryIdx = fn.blocks.push(prologue) - 1;
		prologue.emitter.emit({
			type: "move",
			registers: [savedCompletion, fn.completionRegister],
		});
		resetEvalCompletion(fn, prologue);
		const bodyIdx = compileStatementsToBlock(program, fn, [statement.finalizer!]);
		prologue.emitter.emit({ type: "jump", blocks: [bodyIdx] });
	}
	const finalizerLastBlock = fn.blocks.at(-1)!;
	if (savedCompletion !== undefined) {
		finalizerLastBlock.emitter.emit({
			type: "move",
			registers: [fn.completionRegister!, savedCompletion],
		});
	}
	for (const jump of entryJumps) {
		jump.blocks[0] = finalizerEntryIdx;
	}

	// --- epilogue: re-dispatch the pending completion. One out-of-line block
	// per abrupt kind that can actually reach this finalizer; the epilogue
	// block itself is created last so its NORMAL fall-through reaches the code
	// after the try (patched by compileStatementsToBlock, or returned by
	// endFunction for a trailing try). ---
	// Each abrupt arm resumes its completion from the finalizer's position,
	// which routes through any *enclosing* finalizers (finallyCtx is popped).
	const dispatchBlocks: Array<{ kind: number; idx: number }> = [];
	for (const { kind, fill } of finallyCtx.finalizerArms!.values()) {
		const armBlock: CoreFrontendBlock = { emitter: unboundCoreEmitter };
		const idx = fn.blocks.push(armBlock) - 1;
		fill(armBlock);
		dispatchBlocks.push({ kind, idx });
	}

	const epilogue: CoreFrontendBlock = { emitter: unboundCoreEmitter };
	const epilogueIdx = fn.blocks.push(epilogue) - 1;
	finalizerLastBlock.emitter.emit({ type: "jump", blocks: [epilogueIdx] });

	for (const { kind, idx } of dispatchBlocks) {
		const constReg = nextCoreVariable(fn);
		const matchReg = nextCoreVariable(fn);
		epilogue.emitter.emit({
			type: "createNumber",
			registers: [constReg],
			value: kind,
		});
		epilogue.emitter.emit({
			type: "binary",
			registers: [matchReg, kindReg, constReg],
			operator: "===",
		});
		epilogue.emitter.emit({ type: "jumpIf", registers: [matchReg], blocks: [idx] });
	}
	// Fall through: NORMAL completion continues after the try.
}

/**
 * A bare block statement `{ ... }`: compile its body inline (block-scoped
 * declarations are resolved by sema). Without this, block bodies were silently
 * skipped, since the statement switch had no BlockStatement case.
 */
function compileBlockStatement(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	block: CoreFrontendBlock,
	statement: ESTree.BlockStatement,
) {
	// Block-scoped let/const/class start uninitialized (TDZ) at block entry.
	const scope = fn.semanticFile.nodeToScope.get(statement);
	if (scope) {
		emitTdzHoleInits(program, fn, block, scope.bindings);
	}
	const bodyEntry = compileStatementsToBlock(program, fn, statement.body);
	block.emitter.emit({ type: "jump", blocks: [bodyEntry] });
}

/**
 * Compile `with (object) body`. The object is coerced to an object and pushed
 * onto the frame's with-object stack (withEnter); the body runs under a `with`
 * loop-context so break/continue/return out of it pop the object, and normal
 * completion pops via the withExit appended to the body tail. Identifiers in the
 * body that the analyzer flagged as dynamic (`withDynamicNodes`) compile to a
 * runtime with-object probe with a static fallback — see compileIdentifier.
 *
 * `with` is a strict-mode SyntaxError, so this only runs for sloppy code.
 */
function compileWithStatement(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	block: CoreFrontendBlock,
	statement: ESTree.WithStatement,
) {
	retainUnfollowedLanguageMembers(program);
	const cursor: CoreFrontendCursor = { block };
	const object = compileExpression(program, fn, cursor, statement.object);
	const scope = fn.semanticFile.scopes.find(
		(candidate) => candidate.dynamic && candidate.node === statement,
	);
	if (!scope) throw new Error("Missing with scope");
	const identity = {
		functionIndex: fn.functionIndex,
		scopeIndex: fn.semanticFile.scopes.indexOf(scope),
	};
	program.withEntries.set(scope, identity);
	cursor.block.emitter.emit({
		type: "withEnter",
		registers: [object],
		...identity,
		recordKind: 0,
	});
	resetEvalCompletion(fn, cursor.block);

	const withContext: SemanticControlContext = {
		kind: "with",
		breakJumps: [],
		continueJumps: [],
	};
	(fn.loops ??= []).push(withContext);
	const bodyEntry = compileStatementsToBlock(
		program,
		fn,
		normalizeStatementOrBlock(statement.body),
	);
	fn.loops.pop();

	cursor.block.emitter.emit({ type: "jump", blocks: [bodyEntry] });

	// Normal completion of the body pops the with-object, then falls through to
	// a fresh exit block (the back edge / continuation the dispatch loop resumes
	// from). Abrupt exits (break/continue/return) emit their own withExit.
	const bodyTail = fn.blocks.at(-1)!;
	bodyTail.emitter.emit({ type: "withExit", registers: [] });
	const exitIdx = fn.blocks.push({ emitter: unboundCoreEmitter }) - 1;
	bodyTail.emitter.emit({ type: "jump", blocks: [exitIdx] });
}

/**
 * Compile an if statement, reading the condition and jumping to the consequent or alternate
 * block.
 */
function compileIfStatement(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	block: CoreFrontendBlock,
	statement: ESTree.IfStatement,
) {
	const cursor: CoreFrontendCursor = { block };
	// The test cannot complete a statement, so resetting first matches UpdateEmpty.
	resetEvalCompletion(fn, cursor.block);
	const branch = compileBranch(program, fn, cursor, statement.test);
	patchBranchJumps(
		branch.whenTrue,
		compileStatementsToBlock(
			program,
			fn,
			normalizeStatementOrBlock(statement.consequent),
		),
	);

	// We always create an alternate block so we have something to resume.
	const alternate = statement.alternate ?? {
		type: "BlockStatement",
		body: [],
	};
	patchBranchJumps(
		branch.whenFalse,
		compileStatementsToBlock(program, fn, normalizeStatementOrBlock(alternate)),
	);
}

interface BranchJumps {
	whenTrue: Array<{ blocks: Array<number> }>;
	whenFalse: Array<{ blocks: Array<number> }>;
}

/**
 * Compile a test that only decides control flow. Each operand of `&&`, `||` and
 * `!` branches on its own value, so no join materializes (and boxes) a value that
 * the test would only convert with ToBoolean. The jumps target -1 until patched.
 */
function compileBranch(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	cursor: CoreFrontendCursor,
	test: ESTree.Expression,
): BranchJumps {
	if (test.type === "LogicalExpression" && test.operator !== "??") {
		const left = compileBranch(program, fn, cursor, test.left);
		const rightIdx = fn.blocks.push({ emitter: unboundCoreEmitter }) - 1;
		patchBranchJumps(test.operator === "&&" ? left.whenTrue : left.whenFalse, rightIdx);
		cursor.block = fn.blocks[rightIdx]!;
		const right = compileBranch(program, fn, cursor, test.right);
		return test.operator === "&&"
			? { whenTrue: right.whenTrue, whenFalse: [...left.whenFalse, ...right.whenFalse] }
			: { whenTrue: [...left.whenTrue, ...right.whenTrue], whenFalse: right.whenFalse };
	}
	if (test.type === "UnaryExpression" && test.operator === "!") {
		const operand = compileBranch(program, fn, cursor, test.argument);
		return { whenTrue: operand.whenFalse, whenFalse: operand.whenTrue };
	}
	return emitBranch(fn, cursor, compileExpression(program, fn, cursor, test));
}

function emitBranch(
	fn: CoreFrontendFunction,
	cursor: CoreFrontendCursor,
	condition: number,
): BranchJumps {
	const whenTrue: Extract<CompilerInstruction, { type: "jumpIf" }> = {
		type: "jumpIf",
		registers: [condition],
		blocks: [-1],
	};
	const whenFalse: Extract<CompilerInstruction, { type: "jump" }> = {
		type: "jump",
		blocks: [-1],
	};
	cursor.block.emitter.emit(whenTrue, whenFalse);
	return { whenTrue: [whenTrue], whenFalse: [whenFalse] };
}

function patchBranchJumps(jumps: BranchJumps["whenTrue"], block: number): void {
	for (const jump of jumps) jump.blocks[0] = block;
}

/**
 * NORMAL completion code carried through a finalizer: it falls through to the
 * code after the try. Abrupt completions get their own dynamically-allocated
 * kind codes and re-dispatch arms (see routeThroughFinalizer).
 */
const COMPLETION_NORMAL = 0;

/** Throw unless value is an ECMAScript Object, returning the success block. */
function emitIteratorResultObjectCheck(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	block: CoreFrontendBlock,
	value: number,
): CoreFrontendBlock {
	const valid: CoreFrontendBlock = { emitter: unboundCoreEmitter };
	const validIdx = fn.blocks.push(valid) - 1;
	const invalid: CoreFrontendBlock = { emitter: unboundCoreEmitter };
	const invalidIdx = fn.blocks.push(invalid) - 1;
	const typeName = nextCoreVariable(fn);
	const isFunction = nextCoreVariable(fn);
	const isObject = nextCoreVariable(fn);
	const notObject = nextCoreVariable(fn);
	const nullValue = nextCoreVariable(fn);
	const isNull = nextCoreVariable(fn);
	const functionName = nextCoreVariable(fn);
	const objectName = nextCoreVariable(fn);

	block.emitter.emit(
		{ type: "unary", registers: [typeName, value], operator: "typeof" },
		{
			type: "createString",
			registers: [functionName],
			stringIndex: getOrCreateStringConstant(program, "function"),
		},
		{ type: "binary", registers: [isFunction, typeName, functionName], operator: "===" },
		{ type: "jumpIf", registers: [isFunction], blocks: [validIdx] },
		{
			type: "createString",
			registers: [objectName],
			stringIndex: getOrCreateStringConstant(program, "object"),
		},
		{ type: "binary", registers: [isObject, typeName, objectName], operator: "===" },
		{ type: "unary", registers: [notObject, isObject], operator: "!" },
		{ type: "jumpIf", registers: [notObject], blocks: [invalidIdx] },
		{ type: "createNull", registers: [nullValue] },
		{ type: "binary", registers: [isNull, value, nullValue], operator: "===" },
		{ type: "jumpIf", registers: [isNull], blocks: [invalidIdx] },
		{ type: "jump", blocks: [validIdx] },
	);

	const typeError = nextCoreVariable(fn);
	const error = nextCoreVariable(fn);
	const message = nextCoreVariable(fn);
	invalid.emitter.emit(
		{ type: "loadIntrinsic", registers: [typeError], intrinsic: "TypeError" },
		{
			type: "createString",
			registers: [message],
			stringIndex: getOrCreateStringConstant(
				program,
				"Iterator return result is not an object",
			),
		},
		{ type: "construct", registers: [error, typeError, message] },
		{ type: "throw", registers: [error] },
	);
	return valid;
}

/**
 * AsyncIteratorClose: call return(), await its result, and apply the supplied
 * completion precedence. A throw completion still waits for cleanup but wins
 * over getter/call/await failures; a normal completion propagates those failures
 * and rejects a fulfilled primitive.
 */
function emitAsyncIteratorClose(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	block: CoreFrontendBlock,
	iteratorRegister: number,
	normal: boolean,
): CoreFrontendBlock {
	const tryBegin: Extract<CompilerInstruction, { type: "tryBegin" }> | undefined = normal
		? undefined
		: { type: "tryBegin", blocks: [-1, -1] };
	// The handler continues after the close, so it must not keep scopes an abrupt path
	// in this range left.
	const environment = tryBegin && saveHandlerEnvironment(fn, block);
	if (tryBegin) block.emitter.emit(tryBegin);

	const returnKey = nextCoreVariable(fn);
	const returnMethod = nextCoreVariable(fn);
	const undefinedValue = nextCoreVariable(fn);
	const noReturn = nextCoreVariable(fn);
	block.emitter.emit(
		{
			type: "createString",
			registers: [returnKey],
			stringIndex: getOrCreateStringConstant(program, "return"),
		},
		{ type: "loadProperty", registers: [returnMethod, iteratorRegister, returnKey] },
		{ type: "createUndefined", registers: [undefinedValue] },
		{
			type: "binary",
			registers: [noReturn, returnMethod, undefinedValue],
			operator: "==",
		},
	);
	const noReturnJump: Extract<CompilerInstruction, { type: "jumpIf" }> = {
		type: "jumpIf",
		registers: [noReturn],
		blocks: [-1],
	};
	block.emitter.emit(noReturnJump);

	const result = nextCoreVariable(fn);
	block.emitter.emit({
		type: "call",
		registers: [result, returnMethod, iteratorRegister],
	});

	// A return resumption while this await is in flight must not recursively
	// close the same iterator. Outer iterator/finally cleanup remains visible.
	const closingScopeIndex = fn.loops?.findLastIndex(
		(scope) => scope.iteratorRegister === iteratorRegister,
	);
	const closingScope =
		closingScopeIndex === undefined || closingScopeIndex < 0
			? undefined
			: fn.loops!.splice(closingScopeIndex, 1)[0];
	const closeCursor: CoreFrontendCursor = { block };
	const awaited = compileAwaitRegister(program, fn, closeCursor, result);
	if (closingScope && closingScopeIndex !== undefined) {
		fn.loops!.splice(closingScopeIndex, 0, closingScope);
	}

	if (normal) {
		closeCursor.block = emitIteratorResultObjectCheck(
			program,
			fn,
			closeCursor.block,
			awaited,
		);
		const continuation: CoreFrontendBlock = { emitter: unboundCoreEmitter };
		const continuationIdx = fn.blocks.push(continuation) - 1;
		noReturnJump.blocks[0] = continuationIdx;
		closeCursor.block.emitter.emit({ type: "jump", blocks: [continuationIdx] });
		return continuation;
	}

	const tryExit: CoreFrontendBlock = { emitter: unboundCoreEmitter };
	const tryExitIdx = fn.blocks.push(tryExit) - 1;
	tryExit.emitter.emit({ type: "tryEnd" });
	tryBegin!.blocks[1] = tryExitIdx;
	noReturnJump.blocks[0] = tryExitIdx;
	closeCursor.block.emitter.emit({ type: "jump", blocks: [tryExitIdx] });
	const editsInRange = directCoreEnvironmentEdits(fn);

	const handler: CoreFrontendBlock = { emitter: unboundCoreEmitter };
	tryBegin!.blocks[0] = fn.blocks.push(handler) - 1;
	const ignored = nextCoreVariable(fn);
	handler.emitter.emit({ type: "catch", registers: [ignored] });
	restoreHandlerEnvironment(fn, handler, environment!, editsInRange);

	const continuation: CoreFrontendBlock = { emitter: unboundCoreEmitter };
	const continuationIdx = fn.blocks.push(continuation) - 1;
	tryExit.emitter.emit({ type: "jump", blocks: [continuationIdx] });
	handler.emitter.emit({ type: "jump", blocks: [continuationIdx] });
	return continuation;
}

/**
 * Close one iterator for the supplied completion kind. A tracked [[Done]] flag
 * skips exhausted iterators and is set before return() so a close failure cannot
 * cause an enclosing handler to close the same iterator again.
 */
function emitIteratorCloseForCompletion(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	block: CoreFrontendBlock,
	iteratorRegister: number,
	normal: boolean,
	doneRegister?: number,
	async = false,
): CoreFrontendBlock {
	const emitClose = (target: CoreFrontendBlock) => {
		if (async) {
			return emitAsyncIteratorClose(program, fn, target, iteratorRegister, normal);
		}
		target.emitter.emit({
			type: "iteratorClose",
			registers: [iteratorRegister],
			normal,
		});
		return target;
	};

	if (doneRegister === undefined) {
		return emitClose(block);
	}

	const skipJump: Extract<CompilerInstruction, { type: "jumpIf" }> = {
		type: "jumpIf",
		registers: [doneRegister],
		blocks: [-1],
	};
	block.emitter.emit(skipJump);

	const closeBlock: CoreFrontendBlock = { emitter: unboundCoreEmitter };
	const closeIdx = fn.blocks.push(closeBlock) - 1;
	block.emitter.emit({ type: "jump", blocks: [closeIdx] });
	closeBlock.emitter.emit({
		type: "createBoolean",
		registers: [doneRegister],
		value: true,
	});
	const closeEnd = emitClose(closeBlock);

	const continuation: CoreFrontendBlock = { emitter: unboundCoreEmitter };
	const continuationIdx = fn.blocks.push(continuation) - 1;
	skipJump.blocks[0] = continuationIdx;
	closeEnd.emitter.emit({ type: "jump", blocks: [continuationIdx] });
	return continuation;
}

/**
 * Set a finalizer's pending completion and jump into it. Each distinct routing
 * `key` (e.g. "return", "break", "continue:outer") gets a unique kind code and
 * an epilogue arm carrying its re-dispatch; NORMAL (key "normal") needs no arm
 * and falls through. Kind codes are local to one finalizer's kind register.
 */
function routeThroughFinalizer(
	block: CoreFrontendBlock,
	scope: SemanticControlContext,
	key: string,
	fill: ((block: CoreFrontendBlock) => void) | null,
	valueRegister?: number,
) {
	const arms = scope.finalizerArms!;
	let kind: number;
	if (key === "normal") {
		kind = COMPLETION_NORMAL;
	} else {
		const existing = arms.get(key);
		if (existing) {
			kind = existing.kind;
		} else {
			kind = arms.size + 1;
			arms.set(key, { kind, fill: fill! });
		}
	}

	block.emitter.emit({
		type: "createNumber",
		registers: [scope.completionKindReg!],
		value: kind,
	});
	if (valueRegister !== undefined) {
		block.emitter.emit({
			type: "move",
			registers: [scope.completionValueReg!, valueRegister],
		});
	} else if (
		scope.disposeCapabilityLocation !== undefined ||
		scope.disposeResources !== undefined
	) {
		block.emitter.emit({
			type: "createUndefined",
			registers: [scope.completionValueReg!],
		});
	}
	const jump: Extract<CompilerInstruction, { type: "jump" }> = {
		type: "jump",
		blocks: [-1],
	};
	block.emitter.emit(jump);
	scope.finallyEntryJumps!.push(jump);
}

function deferTryExit(
	block: CoreFrontendBlock,
	exits: Array<DeferredTryExit>,
	resume: (block: CoreFrontendBlock) => void,
): void {
	const jump: Extract<CompilerInstruction, { type: "jump" }> = {
		type: "jump",
		blocks: [-1],
	};
	block.emitter.emit(jump);
	exits.push({ jump, resume });
}

/**
 * Emit a return, routing it through any enclosing finalizers, closing for-of
 * iterators and leaving per-iteration scopes on the way out, innermost first.
 * The innermost finalizer takes over the return: its epilogue resumes the walk
 * from its own position once the finally body has run.
 */
function emitReturn(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	block: CoreFrontendBlock,
	valueRegister: number,
) {
	const scopes = fn.loops ?? [];
	for (let i = scopes.length - 1; i >= 0; i--) {
		const scope = scopes[i]!;

		if (scope.kind === "finally") {
			routeThroughFinalizer(
				block,
				scope,
				"return",
				(b) => emitReturn(program, fn, b, scope.completionValueReg!),
				valueRegister,
			);
			return;
		}
		if (scope.tryExits) {
			deferTryExit(block, scope.tryExits, (next) =>
				emitReturn(program, fn, next, valueRegister),
			);
			return;
		}

		if (scope.kind === "with") {
			block.emitter.emit({ type: "withExit", registers: [] });
		}

		if (scope.iteratorRegister !== undefined) {
			block = emitIteratorCloseForCompletion(
				program,
				fn,
				block,
				scope.iteratorRegister,
				scope.iteratorCloseNormal === true,
				scope.iteratorDoneRegister,
				scope.iteratorCloseAsync === true,
			);
		}

		// The frame's chain dies with it, but an inlined copy of this function returns
		// into its caller's chain, so a return leaves scopes as break does.
		if (scope.perIterationScopeId !== undefined) {
			block.emitter.emit({ type: "envPop" });
		}
	}
	if (
		fn.classContext?.isConstructor &&
		fn.classContext.isDerivedConstructor &&
		fn.classContext.superThisStateBinding
	) {
		const currentThis = loadSharedSuperThis(program, fn, { block }, false);
		block.emitter.emit({ type: "setThis", registers: [currentThis] });
	}

	block.emitter.emit({
		type: "return",
		registers: [valueRegister],
	});
}

/**
 * Emit a break, routing through any enclosing finalizers first (innermost
 * first). The target is the innermost loop/switch, or the matching labeled
 * scope when a label is given; for-of iterators of every loop left on the way
 * out (including the target) are closed.
 */
function emitBreak(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	block: CoreFrontendBlock,
	label?: string,
) {
	const scopes = fn.loops ?? [];
	for (let i = scopes.length - 1; i >= 0; i--) {
		const scope = scopes[i]!;

		if (scope.kind === "finally") {
			routeThroughFinalizer(
				block,
				scope,
				label === undefined ? "break" : `break:${label}`,
				(b) => emitBreak(program, fn, b, label),
			);
			return;
		}
		if (scope.tryExits) {
			deferTryExit(block, scope.tryExits, (next) => emitBreak(program, fn, next, label));
			return;
		}

		// Leaving a with body pops its object.
		if (scope.kind === "with") {
			block.emitter.emit({ type: "withExit", registers: [] });
		}

		// Leaving this loop closes its for-of iterator.
		if (scope.iteratorRegister !== undefined) {
			block = emitIteratorCloseForCompletion(
				program,
				fn,
				block,
				scope.iteratorRegister,
				scope.iteratorCloseNormal === true,
				scope.iteratorDoneRegister,
				scope.iteratorCloseAsync === true,
			);
		}

		const isTarget =
			label === undefined
				? scope.kind === "loop" || scope.kind === "switch"
				: scope.labels?.has(label) === true;

		// Restore the enclosing env when crossing a per-iteration loop to an outer
		// target; the target loop's own exit block pops for a direct break.
		if (scope.perIterationScopeId !== undefined && !isTarget) {
			block.emitter.emit({ type: "envPop" });
		}

		if (isTarget) {
			const jump: Extract<CompilerInstruction, { type: "jump" }> = {
				type: "jump",
				blocks: [-1],
			};
			block.emitter.emit(jump);
			scope.breakJumps.push(jump);
			return;
		}
	}
}

/**
 * Emit a continue, routing through any enclosing finalizers first; the target
 * is the innermost loop, or the matching labeled loop when a label is given.
 * Inner loops left on the way to a labeled outer loop close their for-of
 * iterators; the target loop's iterator stays open (it re-steps from the header).
 */
function emitContinue(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	block: CoreFrontendBlock,
	label?: string,
) {
	const scopes = fn.loops ?? [];
	for (let i = scopes.length - 1; i >= 0; i--) {
		const scope = scopes[i]!;

		if (scope.kind === "finally") {
			routeThroughFinalizer(
				block,
				scope,
				label === undefined ? "continue" : `continue:${label}`,
				(b) => emitContinue(program, fn, b, label),
			);
			return;
		}
		if (scope.tryExits) {
			deferTryExit(block, scope.tryExits, (next) =>
				emitContinue(program, fn, next, label),
			);
			return;
		}

		// Continuing out of a with body pops its object (a with is never a
		// continue target).
		if (scope.kind === "with") {
			block.emitter.emit({ type: "withExit", registers: [] });
			continue;
		}
		if (scope.kind === "iterator") {
			block = emitIteratorCloseForCompletion(
				program,
				fn,
				block,
				scope.iteratorRegister!,
				scope.iteratorCloseNormal === true,
				scope.iteratorDoneRegister,
				scope.iteratorCloseAsync === true,
			);
			continue;
		}

		if (scope.kind === "switch" || scope.kind === "label") {
			continue;
		}

		const isTarget = label === undefined ? true : scope.labels?.has(label) === true;
		if (!isTarget) {
			// An inner loop being left to reach a labeled outer loop closes its
			// for-of iterator and restores the enclosing env (per-iteration scope).
			if (scope.iteratorRegister !== undefined) {
				block = emitIteratorCloseForCompletion(
					program,
					fn,
					block,
					scope.iteratorRegister,
					scope.iteratorCloseNormal === true,
					scope.iteratorDoneRegister,
					scope.iteratorCloseAsync === true,
				);
			}
			if (scope.perIterationScopeId !== undefined) {
				block.emitter.emit({ type: "envPop" });
			}
			continue;
		}

		const jump: Extract<CompilerInstruction, { type: "jump" }> = {
			type: "jump",
			blocks: [-1],
		};
		block.emitter.emit(jump);
		scope.continueJumps.push(jump);
		return;
	}
}

/**
 * Node types whose presence anywhere in a function body makes self-recursive
 * tail-call → loop rewriting unsound, because frame reuse would change observed
 * behavior:
 *   - nested functions/classes capture this frame's variables (each recursive
 *     activation must give fresh bindings; a reused frame shares them);
 *   - `this`/`new.target` differ between the original call and a plain `f()`
 *     recursive call;
 *   - a `try` makes the call's result/exception observable, so it isn't a tail
 *     position.
 * (Generators, `arguments`, and non-Identifier params are excluded separately.)
 */
const TAIL_CALL_BLOCKERS = new Set([
	"FunctionDeclaration",
	"FunctionExpression",
	"ArrowFunctionExpression",
	"ClassDeclaration",
	"ClassExpression",
	"ThisExpression",
	"Super",
	"MetaProperty",
	"TryStatement",
]);

function containsTailCallBlocker(node: unknown): boolean {
	return (
		traverseEstree(node, (current) =>
			TAIL_CALL_BLOCKERS.has(current.type) ? ESTREE_STOP : undefined,
		) === ESTREE_STOP
	);
}

/**
 * Decide whether the function admits self-recursive tail-call elimination, and
 * record the loop header. Called after parameter compilation (so
 * argumentsObjectRegister is known) and immediately before the body is
 * compiled, so the body block this records matches the one compileStatementsToBlock
 * is about to push, and compileReturnStatement can see the eligibility.
 */
function prepareTailCallLoop(
	fn: CoreFrontendFunction,
	functionNode:
		| ESTree.FunctionDeclaration
		| ESTree.FunctionExpression
		| ESTree.ArrowFunctionExpression,
) {
	fn.tailCallNode = functionNode;
	// compileStatementsToBlock pushes the body block first thing, so its index is
	// the current block count.
	fn.bodyEntryBlock = fn.blocks.length;
	fn.tcoEligible =
		!fn.isGenerator &&
		fn.argumentsObjectRegister === undefined &&
		!fn.ownsScalarArguments &&
		(fn.staticArgumentsRegisters?.size ?? 0) === 0 &&
		functionNode.params.every((param) => param.type === "Identifier") &&
		!containsTailCallBlocker(functionNode.body);
}

/**
 * Try to rewrite `return f(args)` (where f is the current function, reached
 * through an immutable binding) into a loop: evaluate the arguments, reassign
 * the parameter registers, and jump to the body entry. Returns false (emitting
 * nothing) when the call is not such a self-tail-call, so the caller falls back
 * to an ordinary return.
 */
function tryEmitSelfTailCall(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	cursor: CoreFrontendCursor,
	call: ESTree.CallExpression,
): boolean {
	if (fn.bodyEntryBlock === undefined || fn.tailCallNode === undefined) {
		return false;
	}
	const callee = call.callee as unknown as ESTree.Node;
	if (callee.type !== "Identifier") {
		return false;
	}
	if (call.arguments.some((arg) => arg.type === "SpreadElement")) {
		return false;
	}

	const binding = fn.semanticFile.nodeToBinding.get(callee);
	if (!binding) {
		return false;
	}
	// The callee must resolve to *this* function: either through a binding whose
	// declaration is this function node (a function declaration, or a named
	// function expression's internal name) or through a `const f = <function>`
	// link recorded at declaration time.
	const isSelf =
		binding.declarationNode === fn.tailCallNode ||
		program.bindingFunctionNode.get(binding) === fn.tailCallNode;
	if (!isSelf) {
		return false;
	}
	// ...and through a binding that can't be reassigned to point elsewhere: a
	// const, or a named function expression's (immutable) internal name.
	if (
		binding.kind !== "const" &&
		binding.declarationNode?.type !== "FunctionExpression"
	) {
		return false;
	}

	// Leaving the frame here must not skip cleanup: a for-of iterator close or a
	// finally would otherwise be lost. (try/this/etc. are excluded function-wide.)
	for (const scope of fn.loops ?? []) {
		if (scope.iteratorRegister !== undefined || scope.kind === "finally") {
			return false;
		}
	}

	// Resolve parameter storage before emitting anything, so a defensive bail
	// can't leave half-emitted instructions.
	const locations = [];
	for (const param of fn.tailCallNode.params) {
		const paramBinding = fn.semanticFile.nodeToBinding.get(param);
		if (!paramBinding) {
			return false;
		}
		locations.push(getOrCreateBindingLocation(program, fn, paramBinding));
	}

	// Evaluate every argument first — an argument may read a parameter we are
	// about to overwrite (e.g. `return f(b, a)`).
	const argTemps = call.arguments.map((arg) =>
		// SpreadElement is excluded above; the ternary only narrows the type.
		arg.type === "SpreadElement" ? -1 : compileExpression(program, fn, cursor, arg),
	);

	for (let i = 0; i < locations.length; i++) {
		const value = i < argTemps.length ? argTemps[i]! : compileUndefined(fn, cursor);
		storeRegisterAtLocation(cursor.block, locations[i]!, value);
	}

	cursor.block.emitter.emit({ type: "jump", blocks: [fn.bodyEntryBlock] });
	return true;
}

/**
 * Naively compile a return statement.
 */
function compileReturnStatement(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	block: CoreFrontendBlock,
	statement: ESTree.ReturnStatement,
) {
	const cursor: CoreFrontendCursor = { block };

	if (
		fn.tcoEligible &&
		statement.argument?.type === "CallExpression" &&
		tryEmitSelfTailCall(program, fn, cursor, statement.argument)
	) {
		return;
	}

	let returnRegister = compileExpression(
		program,
		fn,
		cursor,
		statement.argument ?? { type: "Identifier", name: "undefined" },
	);
	// An async generator awaits a returned expression; a bare `return` does not.
	if (fn.isAsync && fn.isGenerator && statement.argument && returnRegister !== -1) {
		returnRegister = compileAwaitRegister(program, fn, cursor, returnRegister);
	}

	emitReturn(program, fn, cursor.block, returnRegister);
}

function compileAddDisposableResource(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	cursor: CoreFrontendCursor,
	resource: number,
	asyncHint: boolean,
): number {
	const disposal = fn.loops?.findLast(
		(scope) =>
			scope.disposeCapabilityLocation !== undefined ||
			scope.disposeResources !== undefined,
	);
	if (disposal?.disposeResources !== undefined) {
		return compileAddResourceSlot(
			program,
			fn,
			cursor,
			disposal.disposeResources,
			resource,
		);
	}
	if (disposal?.disposeCapabilityLocation === undefined) {
		throw new Error("resource declaration has no disposal scope");
	}
	const capability = loadRegisterFromLocation(
		fn,
		cursor.block,
		disposal.disposeCapabilityLocation,
	);
	const addResource = nextCoreVariable(fn);
	cursor.block.emitter.emit({
		type: "loadIntrinsic",
		registers: [addResource],
		intrinsic: "__addDisposableResource",
	});
	const thisValue = compileUndefined(fn, cursor);
	const asyncHintRegister = nextCoreVariable(fn);
	cursor.block.emitter.emit({
		type: "createBoolean",
		registers: [asyncHintRegister],
		value: asyncHint,
	});
	const added = nextCoreVariable(fn);
	cursor.block.emitter.emit({
		type: "call",
		registers: [added, addResource, thisValue, capability, resource, asyncHintRegister],
	});
	return added;
}

/**
 * AddDisposableResource for a sync region: null and undefined add nothing; any other
 * value must be an object with a callable [Symbol.dispose], read once here.
 */
function compileAddResourceSlot(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	cursor: CoreFrontendCursor,
	resources: Array<DisposableResourceSlot>,
	resource: number,
): number {
	const slot: DisposableResourceSlot = {
		value: { type: "local", index: fn.nextLocalIndex++ },
		method: { type: "local", index: fn.nextLocalIndex++ },
	};
	resources.push(slot);
	const newBlock = (): { block: CoreFrontendBlock; idx: number } => {
		const block: CoreFrontendBlock = { emitter: unboundCoreEmitter };
		return { block, idx: fn.blocks.push(block) - 1 };
	};
	const object = newBlock();
	const notObject = newBlock();
	const callable = newBlock();
	const notCallable = newBlock();
	const missing = newBlock();
	const done = newBlock();
	const check = cursor.block;
	const typeOf = (
		block: CoreFrontendBlock,
		value: number,
		name: string,
		target: number,
	) => {
		const type = nextCoreVariable(fn);
		const matches = nextCoreVariable(fn);
		block.emitter.emit({ type: "unary", registers: [type, value], operator: "typeof" });
		const expected = compileStaticString(program, fn, { block }, name);
		block.emitter.emit(
			{ type: "binary", registers: [matches, type, expected], operator: "===" },
			{ type: "jumpIf", registers: [matches], blocks: [target] },
		);
	};
	const nullish = (block: CoreFrontendBlock, value: number, target: number) => {
		const absent = compileUndefined(fn, { block });
		const matches = nextCoreVariable(fn);
		block.emitter.emit(
			{ type: "binary", registers: [matches, value, absent], operator: "==" },
			{ type: "jumpIf", registers: [matches], blocks: [target] },
		);
	};

	nullish(check, resource, done.idx);
	typeOf(check, resource, "object", object.idx);
	typeOf(check, resource, "function", object.idx);
	check.emitter.emit({ type: "jump", blocks: [notObject.idx] });
	emitThrowTypeError(
		program,
		fn,
		{ block: notObject.block },
		"Disposable resource is not an object",
	);

	const symbol = nextCoreVariable(fn);
	object.block.emitter.emit({
		type: "loadIntrinsic",
		registers: [symbol],
		intrinsic: "Symbol",
	});
	const disposeName = compileStaticString(
		program,
		fn,
		{ block: object.block },
		"dispose",
	);
	const disposeKey = nextCoreVariable(fn);
	const method = nextCoreVariable(fn);
	object.block.emitter.emit(
		{ type: "loadProperty", registers: [disposeKey, symbol, disposeName] },
		{ type: "loadProperty", registers: [method, resource, disposeKey] },
	);
	typeOf(object.block, method, "function", callable.idx);
	nullish(object.block, method, missing.idx);
	object.block.emitter.emit({ type: "jump", blocks: [notCallable.idx] });
	emitThrowTypeError(program, fn, { block: missing.block }, "Object is not disposable");
	emitThrowTypeError(
		program,
		fn,
		{ block: notCallable.block },
		"Dispose method is not callable",
	);

	storeRegisterAtLocation(callable.block, slot.value, resource);
	storeRegisterAtLocation(callable.block, slot.method, method);
	callable.block.emitter.emit({ type: "jump", blocks: [done.idx] });
	cursor.block = done.block;
	return resource;
}

function compileVariableDeclaration(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	cursor: CoreFrontendCursor,
	statement: ESTree.VariableDeclaration,
) {
	for (const decl of statement.declarations) {
		// Link `const f = <function>` so a self-recursive tail call reached through
		// f is recognizable. Recorded before the initializer compiles, since that
		// is when the function's own body (with the recursive call) is compiled.
		if (
			decl.id.type === "Identifier" &&
			(decl.init?.type === "ArrowFunctionExpression" ||
				decl.init?.type === "FunctionExpression")
		) {
			const binding = fn.semanticFile.nodeToBinding.get(decl.id);
			if (binding) {
				program.bindingFunctionNode.set(binding, decl.init);
			}
		}

		// Reads of an `arguments` alias resolve to `arguments`, so it stores nothing.
		const init = fn.semanticFile.argumentsAliasDeclarators.has(decl) ? null : decl.init;
		// `var` bindings are initialized once by DeclarationInstantiation. A bare
		// declaration has no runtime assignment at its textual position.
		if (statement.kind === "var" && !init) {
			continue;
		}

		// A `var x = init` whose `x` an active `with`-object may provide runs its
		// initializer as an assignment: ResolveBinding precedes the initializer, so
		// the store reaches that object even if the initializer deletes the
		// property. Only the hoisted declaration is unconditionally
		// function-scoped; a miss stores the hoisted local like the path below.
		const withReference =
			init &&
			decl.id.type === "Identifier" &&
			identifierUsesDynamicEnvironment(program, fn, decl.id)
				? compileWithReferenceBase(program, fn, cursor, decl.id)
				: undefined;

		let source = compileExpression(
			program,
			fn,
			cursor,

			// Initialize variables to undefined if they don't have an initializer.
			init ?? { type: "Identifier", name: "undefined" },

			// NamedEvaluation: anonymous initializers take the binding name.
			decl.id.type === "Identifier" ? decl.id.name : undefined,
		);
		if (statement.kind === "using" || statement.kind === "await using") {
			source = compileAddDisposableResource(
				program,
				fn,
				cursor,
				source,
				statement.kind === "await using",
			);
		}

		if (decl.id.type === "ObjectPattern" || decl.id.type === "ArrayPattern") {
			compilePatternTarget(program, fn, cursor, decl.id, source);
			continue;
		}

		const binding = fn.semanticFile.nodeToBinding.get(decl.id);
		if (!binding) {
			continue;
		}
		if (withReference && decl.id.type === "Identifier") {
			compileWithBaseStore(
				program,
				fn,
				cursor,
				withReference.base,
				withReference.key,
				decl.id,
				source,
			);
			continue;
		}

		const location = getOrCreateBindingLocation(program, fn, binding);
		storeRegisterAtLocation(cursor.block, location, source);
	}
}

/**
 * Resume mode codes written by the runtime into a yield's mode register and
 * matched by the dispatch below. Must stay in sync with MalGeneratorResumeMode
 * (NEXT = 0 is the fall-through and needs no comparison).
 */
const RESUME_MODE_THROW = 1;
const RESUME_MODE_RETURN = 2;
const RESUME_MODE_ITERATOR_VALUE = 3;

/**
 * Compile yield* delegation. Desugars to the spec delegation loop: get the
 * operand's iterator, then repeatedly advance it according to how the *outer*
 * generator was resumed — next() forwards to the cached next, throw()/return()
 * forward to the inner iterator's throw/return (looked up per use). Each inner
 * value is yielded back out; the inner's final value becomes the yield*
 * expression value. A return() resumption that finishes the inner returns from
 * the outer generator; a throw() with no inner throw method closes the inner
 * and throws a TypeError.
 */
function compileYieldStarExpression(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	cursor: CoreFrontendCursor,
	expression: ESTree.YieldExpression,
) {
	const operand = compileExpression(program, fn, cursor, expression.argument!);

	// In an async generator, yield* delegates to an ASYNC iterator and awaits
	// each inner next/throw/return result and each yielded value (the spec's
	// Await steps in yield* + AsyncGeneratorYield).
	const isAsync = fn.isAsync === true;

	// Loop-carried registers (kept alive across the back edge by the
	// >1-block freeing guard in the allocator).
	const iterator = nextCoreVariable(fn);
	const nextMethod = nextCoreVariable(fn);
	const sentValue = nextCoreVariable(fn);
	const mode = nextCoreVariable(fn);
	const result = nextCoreVariable(fn);
	const exprResult = nextCoreVariable(fn);

	cursor.block.emitter.emit({
		type: isAsync ? "getAsyncIterator" : "getIterator",
		registers: [iterator, nextMethod, operand],
	});
	cursor.block.emitter.emit({ type: "createUndefined", registers: [sentValue] });
	cursor.block.emitter.emit({ type: "createNumber", registers: [mode], value: 0 });

	const header: CoreFrontendBlock = { emitter: unboundCoreEmitter };
	const headerIdx = fn.blocks.push(header) - 1;
	const nextMode: CoreFrontendBlock = { emitter: unboundCoreEmitter };
	const nextModeIdx = fn.blocks.push(nextMode) - 1;
	const throwMode: CoreFrontendBlock = { emitter: unboundCoreEmitter };
	const throwModeIdx = fn.blocks.push(throwMode) - 1;
	const noThrow: CoreFrontendBlock = { emitter: unboundCoreEmitter };
	const noThrowIdx = fn.blocks.push(noThrow) - 1;
	const returnMode: CoreFrontendBlock = { emitter: unboundCoreEmitter };
	const returnModeIdx = fn.blocks.push(returnMode) - 1;
	const noReturn: CoreFrontendBlock = { emitter: unboundCoreEmitter };
	const noReturnIdx = fn.blocks.push(noReturn) - 1;
	const check: CoreFrontendBlock = { emitter: unboundCoreEmitter };
	const checkIdx = fn.blocks.push(check) - 1;
	const doneBlock: CoreFrontendBlock = { emitter: unboundCoreEmitter };
	const doneIdx = fn.blocks.push(doneBlock) - 1;
	const doneReturn: CoreFrontendBlock = { emitter: unboundCoreEmitter };
	const doneReturnIdx = fn.blocks.push(doneReturn) - 1;
	const continuation: CoreFrontendBlock = { emitter: unboundCoreEmitter };
	const continuationIdx = fn.blocks.push(continuation) - 1;

	cursor.block.emitter.emit({ type: "jump", blocks: [headerIdx] });

	const stringRegister = (block: CoreFrontendBlock, value: string) => {
		const reg = nextCoreVariable(fn);
		block.emitter.emit({
			type: "createString",
			registers: [reg],
			stringIndex: getOrCreateStringConstant(program, value),
		});
		return reg;
	};
	const nullishGuard = (block: CoreFrontendBlock, valueReg: number, target: number) => {
		const undef = nextCoreVariable(fn);
		const isNullish = nextCoreVariable(fn);
		block.emitter.emit({ type: "createUndefined", registers: [undef] });
		block.emitter.emit({
			type: "binary",
			registers: [isNullish, valueReg, undef],
			operator: "==",
		});
		block.emitter.emit({ type: "jumpIf", registers: [isNullish], blocks: [target] });
	};
	const modeEquals = (block: CoreFrontendBlock, modeValue: number, target: number) => {
		const constReg = nextCoreVariable(fn);
		const matchReg = nextCoreVariable(fn);
		block.emitter.emit({
			type: "createNumber",
			registers: [constReg],
			value: modeValue,
		});
		block.emitter.emit({
			type: "binary",
			registers: [matchReg, mode, constReg],
			operator: "===",
		});
		block.emitter.emit({ type: "jumpIf", registers: [matchReg], blocks: [target] });
	};
	// After an inner next/throw/return call leaves its result in `result`, await
	// it (async delegation) and continue to the done/value check.
	const stepAndContinue = (block: CoreFrontendBlock) => {
		if (isAsync) {
			const stepCursor: CoreFrontendCursor = { block };
			const awaited = compileAwaitRegister(program, fn, stepCursor, result);
			stepCursor.block.emitter.emit({ type: "move", registers: [result, awaited] });
			stepCursor.block.emitter.emit({ type: "jump", blocks: [checkIdx] });
		} else {
			block.emitter.emit({ type: "jump", blocks: [checkIdx] });
		}
	};

	// header: dispatch on the resume mode.
	modeEquals(header, RESUME_MODE_THROW, throwModeIdx);
	modeEquals(header, RESUME_MODE_RETURN, returnModeIdx);
	header.emitter.emit({ type: "jump", blocks: [nextModeIdx] });

	// next(): advance via the cached next method.
	nextMode.emitter.emit({
		type: "call",
		registers: [result, nextMethod, iterator, sentValue],
	});
	stepAndContinue(nextMode);

	// throw(): forward to the inner throw, or close + TypeError if absent.
	{
		const throwM = nextCoreVariable(fn);
		throwMode.emitter.emit({
			type: "loadProperty",
			registers: [throwM, iterator, stringRegister(throwMode, "throw")],
		});
		nullishGuard(throwMode, throwM, noThrowIdx);
		throwMode.emitter.emit({
			type: "call",
			registers: [result, throwM, iterator, sentValue],
		});
		stepAndContinue(throwMode);
	}
	// IteratorClose with a normal completion: an error from return(), or a
	// non-object result, replaces the TypeError below.
	noThrow.emitter.emit({ type: "iteratorClose", registers: [iterator], normal: true });
	{
		const te = nextCoreVariable(fn);
		noThrow.emitter.emit({
			type: "loadIntrinsic",
			registers: [te],
			intrinsic: "TypeError",
		});
		const err = nextCoreVariable(fn);
		noThrow.emitter.emit({
			type: "construct",
			registers: [
				err,
				te,
				stringRegister(noThrow, "The iterator does not provide a 'throw' method"),
			],
		});
		noThrow.emitter.emit({ type: "throw", registers: [err] });
	}

	// return(): forward to the inner return, or return the received value.
	{
		const returnM = nextCoreVariable(fn);
		returnMode.emitter.emit({
			type: "loadProperty",
			registers: [returnM, iterator, stringRegister(returnMode, "return")],
		});
		nullishGuard(returnMode, returnM, noReturnIdx);
		returnMode.emitter.emit({
			type: "call",
			registers: [result, returnM, iterator, sentValue],
		});
		stepAndContinue(returnMode);
	}
	// No inner `return` method: return the received value directly. An async
	// delegation awaits it first (spec: "If generatorKind is async, set value to
	// ? Await(value)"), so a returned promise resolves before it leaves yield*.
	if (isAsync) {
		const noReturnCursor: CoreFrontendCursor = { block: noReturn };
		const awaited = compileAwaitRegister(program, fn, noReturnCursor, sentValue);
		emitReturn(program, fn, noReturnCursor.block, awaited);
	} else {
		emitReturn(program, fn, noReturn, sentValue);
	}

	// check: FIRST validate the (already-awaited, for async) inner result is an
	// Object — the spec's "If Type(innerResult) is not Object, throw a TypeError"
	// step, which runs AFTER the Await so a thenable value is still awaited
	// without inspecting it. A next/throw/return method that returns a primitive
	// (e.g. `next()` returning 42) is a TypeError, not a silently-swallowed
	// `{ done: undefined }`. All three resume modes reach here, so this covers
	// them for both sync and async delegation.
	const checkBody: CoreFrontendBlock = { emitter: unboundCoreEmitter };
	const checkBodyIdx = fn.blocks.push(checkBody) - 1;
	const notObject: CoreFrontendBlock = { emitter: unboundCoreEmitter };
	const notObjectIdx = fn.blocks.push(notObject) - 1;
	{
		const typeName = nextCoreVariable(fn);
		check.emitter.emit({
			type: "unary",
			registers: [typeName, result],
			operator: "typeof",
		});
		// typeof "function" → a callable object: always valid.
		const isFunc = nextCoreVariable(fn);
		check.emitter.emit({
			type: "binary",
			registers: [isFunc, typeName, stringRegister(check, "function")],
			operator: "===",
		});
		check.emitter.emit({
			type: "jumpIf",
			registers: [isFunc],
			blocks: [checkBodyIdx],
		});
		// Otherwise it must be typeof "object" AND not null (typeof null is
		// "object"); anything else (number/string/boolean/undefined/symbol/bigint)
		// is a non-object result.
		const isObjType = nextCoreVariable(fn);
		check.emitter.emit({
			type: "binary",
			registers: [isObjType, typeName, stringRegister(check, "object")],
			operator: "===",
		});
		const notObjType = nextCoreVariable(fn);
		check.emitter.emit({
			type: "unary",
			registers: [notObjType, isObjType],
			operator: "!",
		});
		check.emitter.emit({
			type: "jumpIf",
			registers: [notObjType],
			blocks: [notObjectIdx],
		});
		nullishGuard(check, result, notObjectIdx);
		check.emitter.emit({ type: "jump", blocks: [checkBodyIdx] });
	}
	{
		const te = nextCoreVariable(fn);
		notObject.emitter.emit({
			type: "loadIntrinsic",
			registers: [te],
			intrinsic: "TypeError",
		});
		const err = nextCoreVariable(fn);
		notObject.emitter.emit({
			type: "construct",
			registers: [err, te, stringRegister(notObject, "Iterator result is not an object")],
		});
		notObject.emitter.emit({ type: "throw", registers: [err] });
	}

	// checkBody: a done result ends the delegation; otherwise yield the value out
	// and loop back to advance the inner iterator on the next resume.
	{
		const doneReg = nextCoreVariable(fn);
		checkBody.emitter.emit({
			type: "loadProperty",
			registers: [doneReg, result, stringRegister(checkBody, "done")],
		});
		checkBody.emitter.emit({
			type: "jumpIf",
			registers: [doneReg],
			blocks: [doneIdx],
		});
		// The inner yield: suspend the outer generator. On resume the sent value
		// and resume mode drive the next loop iteration (no throw/return dispatch
		// here — the mode is forwarded into the delegation above). A sync generator
		// hands out the inner result object itself (GeneratorYield(innerResult)),
		// never reading its `value`. The async delegated value is NOT awaited: the
		// spec's async delegate path is AsyncGeneratorYield(? IteratorValue(innerResult))
		// with no Await around it (only a plain `yield x` awaits x). Awaiting here
		// would wrongly unwrap a promise yielded by a hand-written async iterator. For
		// a sync operand the value is already awaited inside the AsyncFromSyncIterator
		// wrapper.
		if (isAsync) {
			const valueReg = nextCoreVariable(fn);
			checkBody.emitter.emit({
				type: "loadProperty",
				registers: [valueReg, result, stringRegister(checkBody, "value")],
			});
			checkBody.emitter.emit({
				type: "yield",
				registers: [sentValue, mode, valueReg],
			});
		} else {
			checkBody.emitter.emit({
				type: "yield",
				registers: [sentValue, mode, result],
				delegatedResult: true,
			});
		}
		// AsyncGeneratorUnwrapYieldResumption: after AsyncGeneratorYield resumes,
		// a return() resumption awaits its value before the loop dispatches it to
		// the inner iterator's return (or, absent one, re-awaits + returns it). A
		// next()/throw() resumption is used as-is (not awaited). The awaited value
		// replaces `sentValue` so returnMode forwards the unwrapped value.
		if (isAsync) {
			const unwrapAwait: CoreFrontendBlock = { emitter: unboundCoreEmitter };
			const unwrapAwaitIdx = fn.blocks.push(unwrapAwait) - 1;
			modeEquals(checkBody, RESUME_MODE_RETURN, unwrapAwaitIdx);
			checkBody.emitter.emit({ type: "jump", blocks: [headerIdx] });
			const unwrapCursor: CoreFrontendCursor = { block: unwrapAwait };
			const awaited = compileAwaitRegister(program, fn, unwrapCursor, sentValue);
			unwrapCursor.block.emitter.emit({
				type: "move",
				registers: [sentValue, awaited],
			});
			unwrapCursor.block.emitter.emit({ type: "jump", blocks: [headerIdx] });
		} else {
			checkBody.emitter.emit({ type: "jump", blocks: [headerIdx] });
		}
	}

	// doneBlock: extract the final value. A return() resumption that finishes
	// the inner returns from the outer generator; otherwise it is the yield*
	// expression value.
	{
		const doneValue = nextCoreVariable(fn);
		doneBlock.emitter.emit({
			type: "loadProperty",
			registers: [doneValue, result, stringRegister(doneBlock, "value")],
		});
		modeEquals(doneBlock, RESUME_MODE_RETURN, doneReturnIdx);
		doneBlock.emitter.emit({ type: "move", registers: [exprResult, doneValue] });
		doneBlock.emitter.emit({ type: "jump", blocks: [continuationIdx] });
		emitReturn(program, fn, doneReturn, doneValue);
	}

	cursor.block = continuation;
	return exprResult;
}

/**
 * Compile a yield expression: hand the operand out (suspending the generator),
 * then on resume dispatch on the resume mode. A next() resumption falls through
 * with the sent value; a throw() throws it at the yield point (reaching any
 * enclosing catch/finally, since these blocks compile inside the protected
 * range); a return() returns it, routed through enclosing finalizers.
 */
function compileYieldExpression(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	cursor: CoreFrontendCursor,
	expression: ESTree.YieldExpression,
) {
	if (expression.delegate) {
		return compileYieldStarExpression(program, fn, cursor, expression);
	}

	const yieldedSrc = expression.argument
		? compileExpression(program, fn, cursor, expression.argument)
		: compileUndefined(fn, cursor);

	const valueDst = nextCoreVariable(fn);
	const modeDst = nextCoreVariable(fn);
	cursor.block.emitter.emit({
		type: "yield",
		registers: [valueDst, modeDst, yieldedSrc],
		// An async generator awaits the operand before handing it out (so
		// `yield somePromise` yields the resolved value), and a rejection throws
		// here like a throw() resumption.
		...(fn.isAsync && fn.isGenerator ? { awaitOperand: true as const } : {}),
	});

	return emitResumeDispatch(
		program,
		fn,
		cursor,
		valueDst,
		modeDst,
		fn.isAsync && fn.isGenerator,
	);
}

/**
 * The resume-mode dispatch the compiler emits immediately after a suspend
 * (yield or await): `if mode === THROW: throw value; if mode === RETURN:
 * return value (through enclosing finalizers); else continue with value as the
 * expression result`. Shared by yield and await because the resume protocol
 * is identical — fulfilled/next deliver a value, rejected/throw raise it,
 * return() unwinds.
 */
function emitResumeDispatch(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	cursor: CoreFrontendCursor,
	valueDst: number,
	modeDst: number,
	// AsyncGeneratorUnwrapYieldResumption: an async generator's `yield` awaits a
	// return() resumption value before unwinding (only yield, not await, and not
	// sync generators). yield* handles its inner yield's resumption separately.
	awaitReturnValue = false,
	isAwait = false,
): number {
	// throw() resumption: throw the sent value at the suspend point.
	const throwBlock: CoreFrontendBlock = { emitter: unboundCoreEmitter };
	const throwIdx = fn.blocks.push(throwBlock) - 1;
	throwBlock.emitter.emit({ type: "throw", registers: [valueDst] });

	const continuation: CoreFrontendBlock = { emitter: unboundCoreEmitter };
	const continuationIdx = fn.blocks.push(continuation) - 1;

	const throwConst = nextCoreVariable(fn);
	const isThrow = nextCoreVariable(fn);
	cursor.block.emitter.emit({
		type: "createNumber",
		registers: [throwConst],
		value: RESUME_MODE_THROW,
	});
	cursor.block.emitter.emit({
		type: "binary",
		registers: [isThrow, modeDst, throwConst],
		operator: "===",
	});
	cursor.block.emitter.emit({
		type: "jumpIf",
		registers: [isThrow],
		blocks: [throwIdx],
	});

	// Await jobs only resume with NEXT or THROW. A queued generator return
	// drives a later request after the outstanding await has settled.
	if (!isAwait) {
		const returnBlock: CoreFrontendBlock = { emitter: unboundCoreEmitter };
		const returnIdx = fn.blocks.push(returnBlock) - 1;
		if (awaitReturnValue) {
			const returnCursor: CoreFrontendCursor = { block: returnBlock };
			const awaited = compileAwaitRegister(program, fn, returnCursor, valueDst);
			emitReturn(program, fn, returnCursor.block, awaited);
		} else {
			emitReturn(program, fn, returnBlock, valueDst);
		}
		const returnConst = nextCoreVariable(fn);
		const isReturn = nextCoreVariable(fn);
		cursor.block.emitter.emit({
			type: "createNumber",
			registers: [returnConst],
			value: RESUME_MODE_RETURN,
		});
		cursor.block.emitter.emit({
			type: "binary",
			registers: [isReturn, modeDst, returnConst],
			operator: "===",
		});
		cursor.block.emitter.emit({
			type: "jumpIf",
			registers: [isReturn],
			blocks: [returnIdx],
		});
	}

	cursor.block.emitter.emit({ type: "jump", blocks: [continuationIdx] });

	// next()/fulfilled resumption continues here with the sent/resolved value.
	cursor.block = continuation;
	return valueDst;
}

function compileAwaitExpression(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	cursor: CoreFrontendCursor,
	expression: ESTree.AwaitExpression,
): number {
	const awaitedSrc = compileExpression(program, fn, cursor, expression.argument);
	return compileAwaitRegister(program, fn, cursor, awaitedSrc);
}

/** Suspend on the value in awaitedSrc and continue with the settled value. */
function compileAwaitRegister(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	cursor: CoreFrontendCursor,
	awaitedSrc: number,
): number {
	const valueDst = nextCoreVariable(fn);
	const modeDst = nextCoreVariable(fn);
	cursor.block.emitter.emit({
		type: "await",
		registers: [valueDst, modeDst, awaitedSrc],
	});

	emitResumeDispatch(program, fn, cursor, valueDst, modeDst, false, true);
	const fulfilled = nextCoreVariable(fn);
	cursor.block.emitter.emit({ type: "awaitFulfilled", registers: [fulfilled, valueDst] });
	return fulfilled;
}

/**
 * Expression compilation dispatch.
 *
 * Expressions return the logical variable identity holding their Core value.
 *
 * nameHint carries the NamedEvaluation name for anonymous function and class
 * expressions: the binding or property name the value is assigned to.
 */
function compileExpression(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	cursor: CoreFrontendCursor,
	expression:
		| ESTree.Expression
		| ESTree.PrivateIdentifier
		| ESTree.Super
		| ESTree.SpreadElement,
	nameHint?: string,
) {
	switch (expression.type) {
		case "ArrayExpression": {
			return compileArrayExpression(program, fn, cursor, expression);
		}
		case "AssignmentExpression": {
			return compileAssignment(program, fn, cursor, expression);
		}
		case "BinaryExpression": {
			return compileBinary(program, fn, cursor, expression);
		}
		case "CallExpression": {
			return compileCall(program, fn, cursor, expression);
		}
		case "ImportExpression": {
			return compileImportExpression(
				program,
				fn,
				cursor,
				expression.source,
				expression.options,
				(expression as { phase?: string | null }).phase,
			);
		}
		case "NewExpression": {
			return compileNewExpression(program, fn, cursor, expression);
		}
		case "ArrowFunctionExpression":
		case "FunctionExpression": {
			return compileFunctionExpression(program, fn, cursor, expression, nameHint);
		}
		case "ClassExpression": {
			return compileClass(program, fn, cursor, expression, nameHint);
		}
		case "Identifier": {
			return compileIdentifier(program, fn, cursor, expression);
		}
		case "ThisExpression": {
			if (fn.classContext?.superThisStateBinding) {
				return loadSharedSuperThis(program, fn, cursor, true);
			}
			let scope = fn.semanticFile.nodeToScope.get(expression);
			while (
				scope &&
				scope.node.type !== "Program" &&
				scope.node.type !== "FunctionDeclaration" &&
				scope.node.type !== "FunctionExpression" &&
				scope.node.type !== "PropertyDefinition" &&
				scope.node.type !== "StaticBlock"
			) {
				scope = scope.parent ?? undefined;
			}
			const receiver = scope?.node;
			// A sloppy call can expose the global console through its receiver, even
			// inside a strict arrow that inherits that receiver.
			if (
				(receiver?.type === "FunctionDeclaration" ||
					receiver?.type === "FunctionExpression") &&
				!functionStrict(fn.semanticFile, receiver)
			) {
				retainNodeConsoleHooks(program);
			}
			// Arrows capture the receiver from their enclosing activation.
			const thisBinding = fn.semanticFile.nodeToBinding.get(expression);
			if (thisBinding?.implicit === "this") {
				const location = getOrCreateBindingLocation(program, fn, thisBinding);
				return loadRegisterFromLocation(fn, cursor.block, location);
			}
			const destination = nextCoreVariable(fn);
			// ScriptEvaluation binds top-level `this` to globalThis regardless of strictness.
			// Direct eval inherits the caller's receiver and loads it from the frame.
			if (
				receiver?.type === "Program" &&
				fn.semanticFile.type === "script" &&
				!fn.semanticFile.commonjs &&
				!program.evalDirect
			) {
				retainUnfollowedLanguageMembers(program);
				retainNodeConsoleHooks(program);
				cursor.block.emitter.emit({
					type: "loadIntrinsic",
					registers: [destination],
					intrinsic: "globalThis",
				});
				return destination;
			}
			cursor.block.emitter.emit({
				type: "loadThis",
				registers: [destination],
			});
			return destination;
		}
		case "MetaProperty": {
			if (isImportMeta(expression)) {
				const destination = nextCoreVariable(fn);
				cursor.block.emitter.emit({
					type: "loadGlobal",
					registers: [destination],
					index: importMetaSlot(program, fn.semanticFile),
				});
				return destination;
			}
			if (fn.classContext?.superNewTargetBinding && !fn.inFieldInitializer) {
				return loadRegisterFromLocation(
					fn,
					cursor.block,
					getOrCreateBindingLocation(program, fn, fn.classContext.superNewTargetBinding),
				);
			}
			// new.target: the active frame's new.target. An arrow inherits new.target
			// lexically — sema bound it to an implicit "new.target" binding on the
			// enclosing non-arrow function, captured through the closure env.
			const newTargetBinding = fn.semanticFile.nodeToBinding.get(expression);
			if (newTargetBinding?.implicit === "new.target") {
				const location = getOrCreateBindingLocation(program, fn, newTargetBinding);
				return loadRegisterFromLocation(fn, cursor.block, location);
			}
			// A field initializer runs via [[Call]]: new.target is undefined, not the
			// constructor's new.target (whose frame the initializer is woven into).
			if (fn.inFieldInitializer) {
				return compileUndefined(fn, cursor);
			}
			const destination = nextCoreVariable(fn);
			cursor.block.emitter.emit({
				type: "loadNewTarget",
				registers: [destination],
			});
			return destination;
		}
		case "LogicalExpression": {
			return compileLogicalExpression(program, fn, cursor, expression);
		}
		case "UnaryExpression": {
			return compileUnaryExpression(program, fn, cursor, expression);
		}
		case "UpdateExpression": {
			return compileUpdateExpression(program, fn, cursor, expression);
		}
		case "ConditionalExpression": {
			return compileConditionalExpression(program, fn, cursor, expression);
		}
		case "YieldExpression": {
			return compileYieldExpression(program, fn, cursor, expression);
		}
		case "AwaitExpression": {
			return compileAwaitExpression(program, fn, cursor, expression);
		}
		case "TemplateLiteral": {
			return compileTemplateLiteral(program, fn, cursor, expression);
		}
		case "TaggedTemplateExpression": {
			return compileTaggedTemplate(program, fn, cursor, expression);
		}
		case "Literal": {
			return compileLiteral(program, fn, cursor, expression);
		}
		case "MemberExpression": {
			return compileMemberExpression(program, fn, cursor, expression);
		}
		case "ObjectExpression": {
			return compileObjectExpression(program, fn, cursor, expression);
		}
		case "SequenceExpression": {
			// The comma operator evaluates each operand left to right and takes
			// the value of the last one.
			let value = -1;
			for (const inner of expression.expressions) {
				value = compileExpression(program, fn, cursor, inner);
			}
			return value;
		}
		case "ChainExpression": {
			return compileOptionalChain(program, fn, cursor, expression.expression);
		}
		default:
			return -1;
	}
}

/**
 * Compile an optional chain (the inside of a ChainExpression). Any optional
 * link whose base is null or undefined short-circuits the whole chain to
 * undefined; otherwise the chain evaluates normally. Short-circuit jumps from
 * every optional link are collected and patched to a shared block that yields
 * undefined.
 */
function compileOptionalChain(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	cursor: CoreFrontendCursor,
	node: ESTree.Expression,
): number {
	const result = nextCoreVariable(fn);
	const shortCircuits: Array<Extract<CompilerInstruction, { type: "jumpIf" }>> = [];
	const value = compileChainElement(program, fn, cursor, node, shortCircuits);
	if (value === -1) {
		return -1;
	}

	cursor.block.emitter.emit({ type: "move", registers: [result, value] });
	if (shortCircuits.length === 0) {
		return result;
	}

	const successJump: Extract<CompilerInstruction, { type: "jump" }> = {
		type: "jump",
		blocks: [-1],
	};
	cursor.block.emitter.emit(successJump);

	// Short-circuit landing block: the chain result is undefined.
	const shortIdx = fn.blocks.push({ emitter: unboundCoreEmitter }) - 1;
	const shortBlock = fn.blocks[shortIdx]!;
	const shortCursor: CoreFrontendCursor = { block: shortBlock };
	const undefinedRegister = compileUndefined(fn, shortCursor);
	shortBlock.emitter.emit({ type: "move", registers: [result, undefinedRegister] });
	const shortJoinJump: Extract<CompilerInstruction, { type: "jump" }> = {
		type: "jump",
		blocks: [-1],
	};
	shortBlock.emitter.emit(shortJoinJump);

	const joinIdx = fn.blocks.push({ emitter: unboundCoreEmitter }) - 1;
	successJump.blocks[0] = joinIdx;
	shortJoinJump.blocks[0] = joinIdx;
	for (const jump of shortCircuits) {
		jump.blocks[0] = shortIdx;
	}
	cursor.block = fn.blocks[joinIdx]!;
	return result;
}

type ChainMemberCallee = ESTree.ChainExpression & {
	expression: ESTree.MemberExpression & { object: ESTree.Expression };
};

function isChainMemberCallee(node: ESTree.Node): node is ChainMemberCallee {
	return (
		node.type === "ChainExpression" &&
		node.expression.type === "MemberExpression" &&
		node.expression.object.type !== "Super"
	);
}

/*
 * `(a?.b)()`: a parenthesized chain that ends in a member access still supplies
 * its base as `this`. A short-circuited chain leaves both the callee and `this`
 * undefined, so the call still evaluates its arguments before it throws.
 */
function compileChainMemberCallee(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	cursor: CoreFrontendCursor,
	chain: ChainMemberCallee,
): { callee: number; thisRegister: number } {
	const member = chain.expression;
	retainHostMember(program, fn, member);
	const shortCircuits: Array<Extract<CompilerInstruction, { type: "jumpIf" }>> = [];
	const object = compileChainElement(program, fn, cursor, member.object, shortCircuits);
	if (object === -1) return { callee: -1, thisRegister: -1 };
	if (member.optional) emitOptionalGuard(fn, cursor, object, shortCircuits);
	const value =
		member.property.type === "PrivateIdentifier"
			? compilePrivateMemberLoad(program, fn, cursor, object, `#${member.property.name}`)
			: compileMemberLoad(program, fn, cursor, {
					object,
					key: member.computed
						? compileExpression(program, fn, cursor, member.property)
						: member.property.type === "Identifier"
							? compileStaticString(program, fn, cursor, member.property.name)
							: -1,
					namespaceExport: namespaceMemberExport(program, fn, member),
				});
	const callee = nextCoreVariable(fn);
	const thisRegister = nextCoreVariable(fn);
	cursor.block.emitter.emit(
		{ type: "move", registers: [callee, value] },
		{ type: "move", registers: [thisRegister, object] },
	);
	if (shortCircuits.length === 0) return { callee, thisRegister };
	const done: Extract<CompilerInstruction, { type: "jump" }> = {
		type: "jump",
		blocks: [-1],
	};
	cursor.block.emitter.emit(done);
	const shortIdx = fn.blocks.push({ emitter: unboundCoreEmitter }) - 1;
	const shortCursor: CoreFrontendCursor = { block: fn.blocks[shortIdx]! };
	const undefinedRegister = compileUndefined(fn, shortCursor);
	const shortDone: Extract<CompilerInstruction, { type: "jump" }> = {
		type: "jump",
		blocks: [-1],
	};
	shortCursor.block.emitter.emit(
		{ type: "move", registers: [callee, undefinedRegister] },
		{ type: "move", registers: [thisRegister, undefinedRegister] },
		shortDone,
	);
	const joinIdx = fn.blocks.push({ emitter: unboundCoreEmitter }) - 1;
	done.blocks[0] = joinIdx;
	shortDone.blocks[0] = joinIdx;
	for (const jump of shortCircuits) jump.blocks[0] = shortIdx;
	cursor.block = fn.blocks[joinIdx]!;
	return { callee, thisRegister };
}

/**
 * Insert a short-circuit guard for an optional link: if the base register is
 * null or undefined, jump to the chain's short-circuit block; otherwise
 * continue in a fresh block. The recorded jump is patched by
 * compileOptionalChain.
 */
function emitOptionalGuard(
	fn: CoreFrontendFunction,
	cursor: CoreFrontendCursor,
	base: number,
	shortCircuits: Array<Extract<CompilerInstruction, { type: "jumpIf" }>>,
) {
	const undefinedRegister = compileUndefined(fn, cursor);
	const isNil = nextCoreVariable(fn);
	cursor.block.emitter.emit({
		type: "binary",
		registers: [isNil, base, undefinedRegister],
		operator: "==",
	});

	const shortJump: Extract<CompilerInstruction, { type: "jumpIf" }> = {
		type: "jumpIf",
		registers: [isNil],
		blocks: [-1],
	};
	const continueJump: Extract<CompilerInstruction, { type: "jump" }> = {
		type: "jump",
		blocks: [-1],
	};
	cursor.block.emitter.emit(shortJump, continueJump);
	shortCircuits.push(shortJump);

	const continueIdx = fn.blocks.push({ emitter: unboundCoreEmitter }) - 1;
	continueJump.blocks[0] = continueIdx;
	cursor.block = fn.blocks[continueIdx]!;
}

/**
 * Recursively compile one node of an optional chain, threading the short-
 * circuit jump list through nested member accesses and calls.
 */
function compileChainElement(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	cursor: CoreFrontendCursor,
	node: ESTree.Expression,
	shortCircuits: Array<Extract<CompilerInstruction, { type: "jumpIf" }>>,
): number {
	const cell = program.scalarArgumentSites?.get(node);
	if (cell && node.type === "MemberExpression")
		return readScalarArgument(fn, cursor, cell);
	if (cell && node.type === "CallExpression")
		return compileCall(program, fn, cursor, node);
	if (node.type === "MemberExpression") {
		retainHostMember(program, fn, node);
		if (node.object.type === "Super") {
			return compileMemberLoad(
				program,
				fn,
				cursor,
				compileMemberObjectAndKey(program, fn, cursor, node),
			);
		}
		const object = compileChainElement(program, fn, cursor, node.object, shortCircuits);
		if (object === -1) {
			return -1;
		}

		if (node.optional) {
			emitOptionalGuard(fn, cursor, object, shortCircuits);
		}

		// `obj?.#x` / `(chain).#x`: OptionalChain . PrivateIdentifier resolves the
		// private slot/method rather than a named own property.
		if (node.property.type === "PrivateIdentifier") {
			return compilePrivateMemberLoad(
				program,
				fn,
				cursor,
				object,
				`#${node.property.name}`,
			);
		}

		const key = node.computed
			? compileExpression(program, fn, cursor, node.property)
			: node.property.type === "Identifier"
				? compileStaticString(program, fn, cursor, node.property.name)
				: -1;
		return compileMemberLoad(program, fn, cursor, {
			object,
			key,
			namespaceExport: namespaceMemberExport(program, fn, node),
		});
	}

	if (node.type === "CallExpression") {
		const calleeNode = node.callee as unknown as ESTree.Node;
		// A super() call inside an optional chain (`super()?.a`) is still a
		// SuperCall — route it through compileSuperCall (which binds `this`), not
		// the ordinary callee path, then let the chain continue on its result.
		if (calleeNode.type === "Super") {
			return compileSuperCall(program, fn, cursor, node);
		}
		if (fn.semanticFile.directEvalCalls.has(node) && node.arguments.length > 0) {
			return compileDirectEval(program, fn, cursor, node);
		}
		let callee: number;
		let thisRegister: number;
		if (calleeNode.type === "MemberExpression") {
			retainHostMember(program, fn, calleeNode);
			if (calleeNode.object.type === "Super") {
				const member = compileMemberObjectAndKey(program, fn, cursor, calleeNode);
				thisRegister = member.receiver!;
				callee = compileMemberLoad(program, fn, cursor, member);
			} else {
				const object = compileChainElement(
					program,
					fn,
					cursor,
					calleeNode.object,
					shortCircuits,
				);
				if (object === -1) {
					return -1;
				}

				if (calleeNode.optional) {
					emitOptionalGuard(fn, cursor, object, shortCircuits);
				}

				thisRegister = object;
				if (calleeNode.property.type === "PrivateIdentifier") {
					// `obj?.#m()` / `(chain).#m()`: brand-checked private method/getter.
					callee = compilePrivateMemberLoad(
						program,
						fn,
						cursor,
						object,
						`#${calleeNode.property.name}`,
					);
				} else {
					const key = calleeNode.computed
						? compileExpression(program, fn, cursor, calleeNode.property)
						: calleeNode.property.type === "Identifier"
							? compileStaticString(program, fn, cursor, calleeNode.property.name)
							: -1;
					callee = compileMemberLoad(program, fn, cursor, {
						object,
						key,
						namespaceExport: namespaceMemberExport(program, fn, calleeNode),
					});
				}
			}
		} else if (
			calleeNode.type === "Identifier" &&
			identifierUsesDynamicEnvironment(program, fn, calleeNode)
		) {
			({ callee, thisRegister } = compileWithDynamicCallee(
				program,
				fn,
				cursor,
				calleeNode,
			));
		} else if (isChainMemberCallee(calleeNode)) {
			({ callee, thisRegister } = compileChainMemberCallee(
				program,
				fn,
				cursor,
				calleeNode,
			));
			if (callee === -1) {
				return -1;
			}
		} else {
			callee = compileChainElement(
				program,
				fn,
				cursor,
				calleeNode as ESTree.Expression,
				shortCircuits,
			);
			if (callee === -1) {
				return -1;
			}
			thisRegister = compileUndefined(fn, cursor);
		}

		if (node.optional) {
			emitOptionalGuard(fn, cursor, callee, shortCircuits);
		}

		if (node.arguments.some((arg) => arg.type === "SpreadElement")) {
			const trailing = compileTrailingSpreadArguments(
				program,
				fn,
				cursor,
				node.arguments,
			);
			if (trailing !== undefined) {
				const destination = nextCoreVariable(fn);
				emitSourceCall(program, fn, cursor, node, {
					type: "callSpreadIterable",
					registers: [destination, callee, thisRegister, ...trailing],
				});
				return destination;
			}
			const argumentsArray = compileSpreadArgumentsArray(
				program,
				fn,
				cursor,
				node.arguments,
			);
			const destination = nextCoreVariable(fn);
			emitSourceCall(program, fn, cursor, node, {
				type: "callSpread",
				registers: [destination, callee, thisRegister, argumentsArray],
			});
			return destination;
		}

		const args = node.arguments.map((arg) =>
			arg.type === "SpreadElement" ? -1 : compileExpression(program, fn, cursor, arg),
		);
		const destination = nextCoreVariable(fn);
		emitSourceCall(program, fn, cursor, node, {
			type: "call",
			registers: [destination, callee, thisRegister, ...args],
		});
		return destination;
	}

	// The non-optional head of the chain (an identifier, this, parenthesized
	// expression, etc.).
	return compileExpression(program, fn, cursor, node);
}

function compileFunctionExpression(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	cursor: CoreFrontendCursor,
	expression: ESTree.FunctionExpression | ESTree.ArrowFunctionExpression,
	nameHint?: string,
) {
	// NamedEvaluation only applies to anonymous functions; a named function
	// expression keeps its own name.
	const anonymous = expression.type === "ArrowFunctionExpression" || !expression.id;

	const destination = nextCoreVariable(fn);
	cursor.block.emitter.emit({
		type: "createFunction",
		registers: [destination],
		functionIndex: compileNewFunctionExpression(
			program,
			fn,
			expression,
			inheritedPrivateEnvironment(fn, expression.type === "ArrowFunctionExpression"),
			anonymous ? nameHint : undefined,
		),
	});

	return destination;
}

/**
 * Annex B's runtime error for a call used as an assignment target, which only
 * sloppy code can parse: the call runs, then a ReferenceError is thrown before
 * anything else is evaluated.
 */
function compileCallAssignmentTarget(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	cursor: CoreFrontendCursor,
	call: ESTree.CallExpression,
): number {
	compileExpression(program, fn, cursor, call);
	return emitThrowError(
		program,
		fn,
		cursor,
		"ReferenceError",
		"Invalid assignment target",
	);
}

function compileAssignment(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	cursor: CoreFrontendCursor,
	assignmentExpression: ESTree.AssignmentExpression,
): number {
	if ((assignmentExpression.left as ESTree.Node).type === "CallExpression") {
		return compileCallAssignmentTarget(
			program,
			fn,
			cursor,
			assignmentExpression.left as unknown as ESTree.CallExpression,
		);
	}
	if (
		assignmentExpression.operator === "||=" ||
		assignmentExpression.operator === "&&=" ||
		assignmentExpression.operator === "??="
	) {
		return compileLogicalAssignment(program, fn, cursor, assignmentExpression);
	}

	if (assignmentExpression.left.type === "Identifier") {
		return compileIdentifierAssignment(program, fn, cursor, assignmentExpression);
	}

	if (
		assignmentExpression.left.type === "ObjectPattern" ||
		assignmentExpression.left.type === "ArrayPattern"
	) {
		// Destructuring assignment is only valid with the plain = operator. The
		// expression evaluates to the right hand side value.
		const value = compileExpression(program, fn, cursor, assignmentExpression.right);
		compilePatternTarget(program, fn, cursor, assignmentExpression.left, value, true);
		return value;
	}

	if (assignmentExpression.left.type !== "MemberExpression") {
		return -1;
	}

	const cell = program.scalarArgumentSites?.get(assignmentExpression.left);
	if (cell) {
		const operator = assignmentExpression.operator;
		const current = operator === "=" ? undefined : readScalarArgument(fn, cursor, cell);
		const right = compileExpression(program, fn, cursor, assignmentExpression.right);
		const value = current === undefined ? right : nextCoreVariable(fn);
		if (current !== undefined)
			cursor.block.emitter.emit({
				type: "binary",
				registers: [value, current, right],
				operator: assignmentOperatorToBinaryOperator(operator),
			});
		storeRegisterAtLocation(cursor.block, cell.value, value);
		const mapping = cell.mapping;
		if (mapping) {
			const own = nextCoreVariable(fn);
			cursor.block.emitter.emit({
				type: "createBoolean",
				registers: [own],
				value: true,
			});
			storeRegisterAtLocation(cursor.block, mapping.own, own);
			ifArgumentSupplied(fn, cursor, mapping.supplied, () =>
				storeRegisterAtLocation(cursor.block, mapping.parameter, value),
			);
		}
		return value;
	}

	if (assignmentExpression.left.property.type === "PrivateIdentifier") {
		const name = `#${assignmentExpression.left.property.name}`;
		const object = compileExpression(
			program,
			fn,
			cursor,
			assignmentExpression.left.object,
		);

		let value: number;
		if (assignmentExpression.operator === "=") {
			value = compileExpression(program, fn, cursor, assignmentExpression.right);
		} else {
			const current = compilePrivateMemberLoad(program, fn, cursor, object, name);
			const right = compileExpression(program, fn, cursor, assignmentExpression.right);
			value = nextCoreVariable(fn);
			cursor.block.emitter.emit({
				type: "binary",
				registers: [value, current, right],
				operator: assignmentOperatorToBinaryOperator(assignmentExpression.operator),
			});
		}

		compilePrivateMemberStore(program, fn, cursor, object, name, value);
		return value;
	}

	const member = compileMemberObjectAndKey(
		program,
		fn,
		cursor,
		assignmentExpression.left,
	);
	const { object, key } = member;

	// A compound assignment to a computed member both loads and stores at the
	// same key, so convert the key to a property key once (running its
	// @@toPrimitive / valueOf / toString a single time, after the base's
	// object-coercibility check) and reuse it.
	let effectiveKey = key;
	if (
		assignmentExpression.operator !== "=" &&
		assignmentExpression.left.computed &&
		key >= 0
	) {
		effectiveKey = compileMemberKeyOnce(fn, cursor, member);
	}

	let value: number;
	if (assignmentExpression.operator === "=") {
		value = compileExpression(program, fn, cursor, assignmentExpression.right);
	} else {
		const binaryOperator = assignmentOperatorToBinaryOperator(
			assignmentExpression.operator,
		);
		const current = nextCoreVariable(fn);
		cursor.block.emitter.emit(
			member.receiver === undefined
				? { type: "loadProperty", registers: [current, object, effectiveKey] }
				: {
						type: "loadSuperProperty",
						registers: [current, object, effectiveKey, member.receiver],
					},
		);

		const right = compileExpression(program, fn, cursor, assignmentExpression.right);
		value = nextCoreVariable(fn);
		cursor.block.emitter.emit({
			type: "binary",
			registers: [value, current, right],
			operator: binaryOperator,
		});
	}

	compileMemberStore(cursor, { ...member, key: effectiveKey }, value);

	return value;
}

function compileIdentifierAssignment(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	cursor: CoreFrontendCursor,
	assignmentExpression: ESTree.AssignmentExpression,
): number {
	if (
		assignmentExpression.left.type === "Identifier" &&
		identifierUsesDynamicEnvironment(program, fn, assignmentExpression.left)
	) {
		// A `with`-intercepted assignment must capture the reference base (which
		// with-object, if any, provides the name) BEFORE evaluating the right-hand
		// side, then PutValue through that captured base (spec 11.13.1 / with
		// S12.10) — so a RHS that deletes/mutates the binding still writes to the
		// originally-resolved object.
		return compileWithDynamicAssignment(
			program,
			fn,
			cursor,
			assignmentExpression,
			assignmentExpression.left,
		);
	}

	const binding = fn.semanticFile.nodeToBinding.get(assignmentExpression.left);
	if (!binding) {
		return -1;
	}

	const hostGlobalLocation = retainHostGlobal(program, binding)
		? globalPropertyLocation(program, binding.name)
		: null;
	const runtimeGlobalLocation =
		binding.undeclared && !compilerPrivateIntrinsics.has(binding.name)
			? globalPropertyLocation(program, binding.name)
			: null;
	if (
		binding.undeclared &&
		!compilerPrivateIntrinsics.has(binding.name) &&
		!hostGlobalLocation
	) {
		// A plain assignment must resolve against the runtime global object in both
		// modes. Sloppy code creates an absent property; strict code throws only when
		// the property is actually absent. Resolve the strict reference before the
		// RHS: a RHS that creates the property must not turn an initially-unresolvable
		// reference into a resolvable one. Compound forms read first below.
		if (assignmentExpression.operator === "=") {
			let initiallyPresent: number | undefined;
			if (!isSloppyFunction(fn)) {
				initiallyPresent = nextCoreVariable(fn);
				cursor.block.emitter.emit({
					type: "globalBindingQuery",
					registers: [initiallyPresent],
					nameStringIndex: getOrCreateStringConstant(program, binding.name),
					query: "has",
				});
			}
			const value = compileExpression(program, fn, cursor, assignmentExpression.right);
			if (initiallyPresent !== undefined) {
				const storeJump: Extract<CompilerInstruction, { type: "jumpIf" }> = {
					type: "jumpIf",
					registers: [initiallyPresent],
					blocks: [-1],
				};
				const throwJump: Extract<CompilerInstruction, { type: "jump" }> = {
					type: "jump",
					blocks: [-1],
				};
				cursor.block.emitter.emit(storeJump, throwJump);

				const storeIndex = fn.blocks.push({ emitter: unboundCoreEmitter }) - 1;
				cursor.block = fn.blocks[storeIndex]!;
				emitGlobalPropertyStore(program, fn, cursor, binding.name, value);
				const storeJoin: Extract<CompilerInstruction, { type: "jump" }> = {
					type: "jump",
					blocks: [-1],
				};
				cursor.block.emitter.emit(storeJoin);

				const throwIndex = fn.blocks.push({ emitter: unboundCoreEmitter }) - 1;
				cursor.block = fn.blocks[throwIndex]!;
				const undeclared = nextCoreVariable(fn);
				cursor.block.emitter.emit({
					type: "loadUndeclared",
					registers: [undeclared],
					nameStringIndex: getOrCreateStringConstant(program, binding.name),
				});
				const throwJoin: Extract<CompilerInstruction, { type: "jump" }> = {
					type: "jump",
					blocks: [-1],
				};
				cursor.block.emitter.emit(throwJoin);

				const joinIndex = fn.blocks.push({ emitter: unboundCoreEmitter }) - 1;
				storeJump.blocks[0] = storeIndex;
				throwJump.blocks[0] = throwIndex;
				storeJoin.blocks[0] = joinIndex;
				throwJoin.blocks[0] = joinIndex;
				cursor.block = fn.blocks[joinIndex]!;
				return value;
			}
			emitGlobalPropertyStore(program, fn, cursor, binding.name, value);
			return value;
		}
		// A compound assignment continues below: it must resolve a property that
		// can have appeared on the global object at runtime, then read and store it.
	}

	if (binding.immutableSelfReference) {
		// A named function expression's own-name binding is immutable
		// (CreateImmutableBinding, N-strict = false): reassigning it is a no-op in
		// sloppy code and a TypeError in strict code — mode-dependent, unlike
		// const. The right-hand side (or compound read+op) is still evaluated for
		// its side effects; the assignment expression yields that value.
		let value: number;
		if (assignmentExpression.operator === "=") {
			// NamedEvaluation still names an anonymous right-hand side.
			value = compileExpression(
				program,
				fn,
				cursor,
				assignmentExpression.right,
				assignmentTargetName(assignmentExpression, binding.name),
			);
		} else {
			const location = getOrCreateBindingLocation(program, fn, binding);
			const current = loadRegisterFromLocation(fn, cursor.block, location);
			const right = compileExpression(program, fn, cursor, assignmentExpression.right);
			value = nextCoreVariable(fn);
			cursor.block.emitter.emit({
				type: "binary",
				registers: [value, current, right],
				operator: assignmentOperatorToBinaryOperator(assignmentExpression.operator),
			});
		}
		if (!isSloppyFunction(fn)) {
			return emitThrowTypeError(program, fn, cursor, "Assignment to constant variable.");
		}
		// Sloppy: the store is silently skipped; the expression value is the RHS.
		return value;
	}

	if (binding.kind === "const") {
		const location =
			hostGlobalLocation ?? getOrCreateBindingLocation(program, fn, binding);
		// SetMutableBinding checks initialization before immutability. Compound
		// assignment also performs GetValue, the RHS, and the operator before its
		// failing PutValue; plain assignment evaluates only the RHS first.
		if (assignmentExpression.operator === "=") {
			compileExpression(program, fn, cursor, assignmentExpression.right);
			emitWriteTdzGuard(program, fn, cursor.block, binding, hostGlobalLocation);
		} else {
			const current = loadRegisterFromLocation(fn, cursor.block, location);
			emitTdzGuard(program, fn, cursor.block, binding, current);
			const right = compileExpression(program, fn, cursor, assignmentExpression.right);
			if (right === -1) {
				return -1;
			}
			const value = nextCoreVariable(fn);
			cursor.block.emitter.emit({
				type: "binary",
				registers: [value, current, right],
				operator: assignmentOperatorToBinaryOperator(assignmentExpression.operator),
			});
		}
		return emitThrowTypeError(program, fn, cursor, "Assignment to constant variable.");
	}

	const location =
		hostGlobalLocation ??
		runtimeGlobalLocation ??
		getOrCreateBindingLocation(program, fn, binding);

	let value: number;
	if (assignmentExpression.operator === "=") {
		value = compileExpression(
			program,
			fn,
			cursor,
			assignmentExpression.right,
			// NamedEvaluation: anonymous right hand sides take the target name.
			assignmentTargetName(assignmentExpression, binding.name),
		);
		if (value === -1) {
			// The right hand side is not supported yet; skip the store instead of
			// emitting an invalid register reference.
			return -1;
		}
		// PutValue runs after the RHS, so its TDZ check fires only once the RHS
		// side effects have happened — a plain `x = <rhw>; let x` throws here.
		emitWriteTdzGuard(program, fn, cursor.block, binding, hostGlobalLocation);
	} else {
		const binaryOperator = assignmentOperatorToBinaryOperator(
			assignmentExpression.operator,
		);
		const current = loadRegisterFromLocation(fn, cursor.block, location);
		// A compound assignment GetValues the target before the RHS, so a still-
		// uninitialized `x += …; let x` throws on that read, before any RHS work.
		emitTdzGuard(program, fn, cursor.block, binding, current);
		const right = compileExpression(program, fn, cursor, assignmentExpression.right);
		if (right === -1) {
			return -1;
		}
		value = nextCoreVariable(fn);
		cursor.block.emitter.emit({
			type: "binary",
			registers: [value, current, right],
			operator: binaryOperator,
		});
	}

	storeRegisterAtLocation(cursor.block, location, value);
	return value;
}

/**
 * Compile a logical assignment (||=, &&=, ??=). The target is read once, and
 * the right hand side is evaluated and stored only when the short-circuit
 * condition calls for it: ||= assigns on a falsy current value, &&= on a
 * truthy one, ??= on null or undefined. The expression value is the current
 * value when it short-circuits, otherwise the assigned value.
 */
/*
 * NamedEvaluation names an anonymous function only when the target is an
 * IdentifierRef, which a parenthesized one (`(f) = function () {}`) is not. The
 * parser drops parentheses, but such an assignment starts before its target.
 */
function assignmentTargetName(
	assignment: ESTree.AssignmentExpression,
	name: string,
): string | undefined {
	const outer = assignment.loc?.start;
	const inner = assignment.left.loc?.start;
	return outer === undefined ||
		inner === undefined ||
		(outer.line === inner.line && outer.column === inner.column)
		? name
		: undefined;
}

function compileLogicalAssignment(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	cursor: CoreFrontendCursor,
	assignmentExpression: ESTree.AssignmentExpression,
): number {
	const left = assignmentExpression.left;

	let location: BindingLocation | undefined;
	let identifierBinding: Binding | undefined;
	let nameHint: string | undefined;
	let member: CompiledMemberReference | undefined;
	let privateMember: { object: number; name: string } | undefined;
	let withReference:
		| { base: number; key: number; identifier: ESTree.Identifier }
		| undefined;
	let current: number;

	if (left.type === "Identifier") {
		const binding = fn.semanticFile.nodeToBinding.get(left);
		if (!binding) {
			return -1;
		}

		identifierBinding = binding;
		nameHint = assignmentTargetName(assignmentExpression, binding.name);
		if (identifierUsesDynamicEnvironment(program, fn, left)) {
			const nameStringIndex = getOrCreateStringConstant(program, left.name);
			const base = nextCoreVariable(fn);
			cursor.block.emitter.emit({
				type: "withResolveBase",
				registers: [base, nextCoreVariable(fn)],
				nameStringIndex,
			});
			const key = nextCoreVariable(fn);
			cursor.block.emitter.emit({
				type: "createString",
				registers: [key],
				stringIndex: nameStringIndex,
			});
			withReference = { base, key, identifier: left };
			current = compileWithBaseRead(program, fn, cursor, base, key, left);
		} else {
			const hostGlobalLocation = retainHostGlobal(program, binding)
				? globalPropertyLocation(program, binding.name)
				: null;
			location =
				hostGlobalLocation ??
				(binding.undeclared && !compilerPrivateIntrinsics.has(binding.name)
					? globalPropertyLocation(program, binding.name)
					: getOrCreateBindingLocation(program, fn, binding));
			current = loadRegisterFromLocation(fn, cursor.block, location);
			emitTdzGuard(program, fn, cursor.block, binding, current);
		}
	} else if (
		left.type === "MemberExpression" &&
		left.property.type === "PrivateIdentifier"
	) {
		const object = compileExpression(program, fn, cursor, left.object);
		privateMember = { object, name: `#${left.property.name}` };
		current = compilePrivateMemberLoad(program, fn, cursor, object, privateMember.name);
	} else if (left.type === "MemberExpression") {
		let compiled = compileMemberObjectAndKey(program, fn, cursor, left);
		if (left.computed && compiled.key >= 0) {
			const key = compileMemberKeyOnce(fn, cursor, compiled);
			compiled = { ...compiled, key };
		}
		member = compiled;
		current = compileMemberLoad(program, fn, cursor, member);
	} else {
		return -1;
	}

	const result = nextCoreVariable(fn);
	cursor.block.emitter.emit({ type: "move", registers: [result, current] });

	// The condition register decides whether to enter the assign branch.
	let condition = current;
	if (assignmentExpression.operator === "??=") {
		const undefinedRegister = compileUndefined(fn, cursor);
		condition = nextCoreVariable(fn);
		cursor.block.emitter.emit({
			type: "binary",
			registers: [condition, current, undefinedRegister],
			operator: "==",
		});
	}

	const conditionalJump: Extract<CompilerInstruction, { type: "jumpIf" }> = {
		type: "jumpIf",
		registers: [condition],
		blocks: [-1],
	};
	const fallthroughJump: Extract<CompilerInstruction, { type: "jump" }> = {
		type: "jump",
		blocks: [-1],
	};
	cursor.block.emitter.emit(conditionalJump, fallthroughJump);

	// Assign branch: evaluate the right hand side and store it.
	const assignIdx = fn.blocks.push({ emitter: unboundCoreEmitter }) - 1;
	cursor.block = fn.blocks[assignIdx]!;
	const right = compileExpression(
		program,
		fn,
		cursor,
		assignmentExpression.right,
		nameHint,
	);
	if (right === -1) {
		return -1;
	}
	cursor.block.emitter.emit({ type: "move", registers: [result, right] });

	if (withReference) {
		compileWithBaseStore(
			program,
			fn,
			cursor,
			withReference.base,
			withReference.key,
			withReference.identifier,
			right,
		);
	} else if (location) {
		if (identifierBinding?.kind === "const") {
			emitThrowTypeError(program, fn, cursor, "Assignment to constant variable.");
		} else {
			storeRegisterAtLocation(cursor.block, location, right);
		}
	} else if (privateMember) {
		compilePrivateMemberStore(
			program,
			fn,
			cursor,
			privateMember.object,
			privateMember.name,
			right,
		);
	} else if (member) {
		compileMemberStore(cursor, member, right);
	}

	const assignJoinJump: Extract<CompilerInstruction, { type: "jump" }> = {
		type: "jump",
		blocks: [-1],
	};
	cursor.block.emitter.emit(assignJoinJump);

	const joinIdx = fn.blocks.push({ emitter: unboundCoreEmitter }) - 1;
	if (assignmentExpression.operator === "||=") {
		// A truthy current value skips the assignment.
		conditionalJump.blocks[0] = joinIdx;
		fallthroughJump.blocks[0] = assignIdx;
	} else {
		// &&= enters on a truthy current value, ??= on a nil one.
		conditionalJump.blocks[0] = assignIdx;
		fallthroughJump.blocks[0] = joinIdx;
	}
	assignJoinJump.blocks[0] = joinIdx;
	cursor.block = fn.blocks[joinIdx]!;

	return result;
}

/**
 * Compile short-circuit logical expressions by branching around the right
 * hand side, with both sides writing the shared result register.
 */
function compileLogicalExpression(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	cursor: CoreFrontendCursor,
	expression: ESTree.LogicalExpression,
): number {
	const result = nextCoreVariable(fn);
	const left = compileExpression(program, fn, cursor, expression.left);
	cursor.block.emitter.emit({
		type: "move",
		registers: [result, left],
	});

	// The branch condition: && and || branch on the left value itself, while
	// ?? branches on it being null or undefined.
	let condition = left;
	if (expression.operator === "??") {
		const undefinedRegister = compileUndefined(fn, cursor);
		condition = nextCoreVariable(fn);
		cursor.block.emitter.emit({
			type: "binary",
			registers: [condition, left, undefinedRegister],
			operator: "==",
		});
	}

	const conditionalJump: Extract<CompilerInstruction, { type: "jumpIf" }> = {
		type: "jumpIf",
		registers: [condition],
		blocks: [-1],
	};
	const fallthroughJump: Extract<CompilerInstruction, { type: "jump" }> = {
		type: "jump",
		blocks: [-1],
	};
	cursor.block.emitter.emit(conditionalJump, fallthroughJump);

	const rightIdx = fn.blocks.push({ emitter: unboundCoreEmitter }) - 1;
	cursor.block = fn.blocks[rightIdx]!;
	const right = compileExpression(program, fn, cursor, expression.right);
	cursor.block.emitter.emit({
		type: "move",
		registers: [result, right],
	});
	const rightJoinJump: Extract<CompilerInstruction, { type: "jump" }> = {
		type: "jump",
		blocks: [-1],
	};
	cursor.block.emitter.emit(rightJoinJump);

	const joinIdx = fn.blocks.push({ emitter: unboundCoreEmitter }) - 1;
	if (expression.operator === "||") {
		// A truthy left value skips the right side.
		conditionalJump.blocks[0] = joinIdx;
		fallthroughJump.blocks[0] = rightIdx;
	} else {
		// && enters on a truthy left value, ?? enters on a nil left value.
		conditionalJump.blocks[0] = rightIdx;
		fallthroughJump.blocks[0] = joinIdx;
	}
	rightJoinJump.blocks[0] = joinIdx;
	cursor.block = fn.blocks[joinIdx]!;

	return result;
}

/**
 * Compile ternaries with the same branch-and-join structure as logical
 * expressions.
 */
function compileConditionalExpression(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	cursor: CoreFrontendCursor,
	expression: ESTree.ConditionalExpression,
): number {
	const branch = compileBranch(program, fn, cursor, expression.test);
	return emitConditionalValue(
		fn,
		cursor,
		branch,
		() => compileExpression(program, fn, cursor, expression.consequent),
		() => compileExpression(program, fn, cursor, expression.alternate),
	);
}

function emitConditionalValue(
	fn: CoreFrontendFunction,
	cursor: CoreFrontendCursor,
	branch: BranchJumps,
	whenTrue: () => number,
	whenFalse: () => number,
): number {
	const result = nextCoreVariable(fn);
	const consequentIdx = fn.blocks.push({ emitter: unboundCoreEmitter }) - 1;
	cursor.block = fn.blocks[consequentIdx]!;
	const consequent = whenTrue();
	cursor.block.emitter.emit({
		type: "move",
		registers: [result, consequent],
	});
	const consequentJoinJump: Extract<CompilerInstruction, { type: "jump" }> = {
		type: "jump",
		blocks: [-1],
	};
	cursor.block.emitter.emit(consequentJoinJump);

	const alternateIdx = fn.blocks.push({ emitter: unboundCoreEmitter }) - 1;
	cursor.block = fn.blocks[alternateIdx]!;
	const alternate = whenFalse();
	cursor.block.emitter.emit({
		type: "move",
		registers: [result, alternate],
	});
	const alternateJoinJump: Extract<CompilerInstruction, { type: "jump" }> = {
		type: "jump",
		blocks: [-1],
	};
	cursor.block.emitter.emit(alternateJoinJump);

	const joinIdx = fn.blocks.push({ emitter: unboundCoreEmitter }) - 1;
	patchBranchJumps(branch.whenTrue, consequentIdx);
	patchBranchJumps(branch.whenFalse, alternateIdx);
	consequentJoinJump.blocks[0] = joinIdx;
	alternateJoinJump.blocks[0] = joinIdx;
	cursor.block = fn.blocks[joinIdx]!;

	return result;
}

function compileTemplateLiteral(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	cursor: CoreFrontendCursor,
	expression: ESTree.TemplateLiteral,
): number {
	const quasis = expression.quasis.map((quasi) => quasi.value.cooked ?? "");
	const partCount =
		expression.expressions.length + quasis.filter((quasi) => quasi.length > 0).length;
	if (partCount > MAX_STRING_CONCAT_INPUTS)
		return compileTemplateLiteralPairwise(program, fn, cursor, expression);
	if (expression.expressions.length === 0)
		return compileStaticString(program, fn, cursor, quasis[0] ?? "");
	const parts: Array<number> = [];
	const head = quasis[0] ?? "";
	if (head.length > 0) parts.push(compileStaticString(program, fn, cursor, head));
	let prefixLength = compileNumberLiteral(fn, cursor, head.length);
	for (let index = 0; index < expression.expressions.length; index++) {
		const part = compileExpression(
			program,
			fn,
			cursor,
			expression.expressions[index] as ESTree.Expression,
		);
		const stringPart = nextCoreVariable(fn);
		cursor.block.emitter.emit({
			type: "unary",
			registers: [stringPart, part],
			operator: "tostring",
		});
		parts.push(stringPart);
		if (partCount === 1) return stringPart;
		const quasi = quasis[index + 1] ?? "";
		if (index + 1 < expression.expressions.length) {
			const length = nextCoreVariable(fn);
			// Preserve the engine's length-error boundary before the next substitution.
			cursor.block.emitter.emit({
				type: "stringConcatLength",
				registers: [length, prefixLength, stringPart],
				followingQuasiLength: quasi.length,
			});
			prefixLength = length;
		}
		if (quasi.length > 0) parts.push(compileStaticString(program, fn, cursor, quasi));
	}
	const result = nextCoreVariable(fn);
	cursor.block.emitter.emit({
		type: "concatStrings",
		registers: [result, parts[0]!, parts[1]!, ...parts.slice(2)],
	});
	return result;
}

function compileTemplateLiteralPairwise(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	cursor: CoreFrontendCursor,
	expression: ESTree.TemplateLiteral,
): number {
	let result = compileStaticString(
		program,
		fn,
		cursor,
		expression.quasis[0]?.value.cooked ?? "",
	);

	for (let i = 0; i < expression.expressions.length; i++) {
		const part = compileExpression(
			program,
			fn,
			cursor,
			expression.expressions[i] as ESTree.Expression,
		);
		const stringPart = nextCoreVariable(fn);
		// Template substitutions use the string hint and coerce before the next expression.
		cursor.block.emitter.emit({
			type: "unary",
			registers: [stringPart, part],
			operator: "tostring",
		});
		let next = nextCoreVariable(fn);
		cursor.block.emitter.emit({
			type: "binary",
			registers: [next, result, stringPart],
			operator: "+",
		});
		result = next;

		const quasi = expression.quasis[i + 1]?.value.cooked ?? "";
		if (quasi.length > 0) {
			const quasiRegister = compileStaticString(program, fn, cursor, quasi);
			next = nextCoreVariable(fn);
			cursor.block.emitter.emit({
				type: "binary",
				registers: [next, result, quasiRegister],
				operator: "+",
			});
			result = next;
		}
	}

	return result;
}

/**
 * Compile a tagged template `tag`a${x}b`` as `tag(strings, x)`, where `strings`
 * is the frozen template object (cooked array + frozen `.raw`). The `this` for
 * the call follows the same member/non-member rules as an ordinary call. The
 * strings object is built once and cached in a per-site global slot so repeated
 * evaluations of the same tagged template hand the tag a stable object identity
 * (required by the spec — tags routinely use it as a cache key / WeakMap key).
 */
function compileTaggedTemplate(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	cursor: CoreFrontendCursor,
	expression: ESTree.TaggedTemplateExpression,
): number {
	const tagNode = expression.tag as unknown as ESTree.Node;

	let callee: number;
	let thisRegister: number;
	if (
		tagNode.type === "MemberExpression" &&
		tagNode.property.type === "PrivateIdentifier"
	) {
		thisRegister = compileExpression(program, fn, cursor, tagNode.object);
		callee = compilePrivateMemberLoad(
			program,
			fn,
			cursor,
			thisRegister,
			`#${tagNode.property.name}`,
		);
	} else if (tagNode.type === "MemberExpression") {
		const member = compileMemberObjectAndKey(program, fn, cursor, tagNode);
		thisRegister = member.receiver ?? member.object;
		callee = compileMemberLoad(program, fn, cursor, member);
	} else {
		callee = compileExpression(program, fn, cursor, expression.tag);
		thisRegister = compileUndefined(fn, cursor);
	}

	const quasis = expression.quasi.quasis;
	const cookedIndices = quasis.map((quasi) =>
		// An invalid escape sequence makes `cooked` null (legal only in a tagged
		// template); -1 encodes that the element is `undefined`.
		typeof quasi.value.cooked === "string"
			? getOrCreateStringConstant(program, quasi.value.cooked)
			: -1,
	);
	const rawIndices = quasis.map((quasi) =>
		getOrCreateStringConstant(program, quasi.value.raw ?? ""),
	);

	const stringsRegister = nextCoreVariable(fn);
	const cacheSlot = program.nextGlobalIndex++;
	if (program.recordLowering !== undefined) {
		const site = program.sourceOrigins!.callKey(fn.semanticFile, expression);
		if (site !== undefined)
			program.recordLowering.globals.set(
				cacheSlot,
				JSON.stringify(["compiler-slot", "tagged-template", site]),
			);
	}
	cursor.block.emitter.emit({
		type: "createTemplateObject",
		registers: [stringsRegister],
		cacheSlot,
		cookedIndices,
		rawIndices,
	});

	const args = expression.quasi.expressions.map((argument) =>
		compileExpression(program, fn, cursor, argument),
	);

	const destination = nextCoreVariable(fn);
	emitSourceCall(program, fn, cursor, expression, {
		type: "call",
		registers: [destination, callee, thisRegister, stringsRegister, ...args],
	});

	return destination;
}

function compileUnaryExpression(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	cursor: CoreFrontendCursor,
	expression: ESTree.UnaryExpression,
): number {
	if (expression.operator === "void") {
		compileExpression(program, fn, cursor, expression.argument);
		return compileUndefined(fn, cursor);
	}

	if (expression.operator === "delete") {
		return compileDeleteExpression(program, fn, cursor, expression);
	}

	if (expression.operator === "typeof" && expression.argument.type === "Identifier") {
		const argument = expression.argument;
		const binding = fn.semanticFile.nodeToBinding.get(argument);
		if (binding) {
			retainHostGlobal(program, binding);
		}
		if (
			binding !== undefined &&
			(isDirectEvalVarBindingValue(program, fn, binding) ||
				(binding.undeclared && !identifierLoadsIntrinsic(program, argument.name)))
		) {
			if (identifierUsesDynamicEnvironment(program, fn, argument)) {
				return compileWithDynamicTypeof(program, fn, cursor, argument);
			}
			const destination = nextCoreVariable(fn);
			cursor.block.emitter.emit({
				type: "globalBindingQuery",
				registers: [destination],
				nameStringIndex: getOrCreateStringConstant(program, argument.name),
				query: "typeof",
			});
			return destination;
		}
	}

	if (
		expression.operator !== "!" &&
		expression.operator !== "-" &&
		expression.operator !== "+" &&
		expression.operator !== "~" &&
		expression.operator !== "typeof"
	) {
		return -1;
	}

	const operand = compileExpression(program, fn, cursor, expression.argument);
	const destination = nextCoreVariable(fn);
	cursor.block.emitter.emit({
		type: "unary",
		registers: [destination, operand],
		operator: expression.operator,
	});

	return destination;
}

/**
 * Compile delete. Member targets emit the delete instruction; any other
 * operand only gets evaluated and the result is true. Deleting an identifier
 * cannot reach this point: the parser rejects it in (implied) strict mode.
 */
function compileDeleteExpression(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	cursor: CoreFrontendCursor,
	expression: ESTree.UnaryExpression,
): number {
	if (expression.argument.type === "MemberExpression") {
		const { object, key } = compileMemberObjectAndKey(
			program,
			fn,
			cursor,
			expression.argument,
		);
		// The super reference is evaluated in full, without ToPropertyKey, before it is refused.
		if (expression.argument.object.type === "Super") {
			return emitThrowError(
				program,
				fn,
				cursor,
				"ReferenceError",
				"Unsupported reference to 'super'",
			);
		}
		const destination = nextCoreVariable(fn);
		cursor.block.emitter.emit({
			type: "deleteProperty",
			registers: [destination, object, key],
		});

		return destination;
	}

	// `delete <identifier>` is only reachable in sloppy mode (strict rejects it).
	if (expression.argument.type === "Identifier") {
		if (identifierUsesDynamicEnvironment(program, fn, expression.argument)) {
			return compileWithDynamicDelete(program, fn, cursor, expression.argument);
		}
		return compileStaticIdentifierDelete(program, fn, cursor, expression.argument);
	}

	compileExpression(program, fn, cursor, expression.argument);

	const destination = nextCoreVariable(fn);
	cursor.block.emitter.emit({
		type: "createBoolean",
		registers: [destination],
		value: true,
	});

	return destination;
}

// An unresolved name may still identify a non-deletable binding created by an earlier script.

function compileStaticIdentifierDelete(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	cursor: CoreFrontendCursor,
	identifier: ESTree.Identifier,
): number {
	const binding = fn.semanticFile.nodeToBinding.get(identifier);
	if (
		binding !== undefined &&
		(binding.undeclared || isDirectEvalVarBindingValue(program, fn, binding))
	) {
		retainHostGlobal(program, binding);
		const destination = nextCoreVariable(fn);
		cursor.block.emitter.emit({
			type: "globalBindingQuery",
			registers: [destination],
			nameStringIndex: getOrCreateStringConstant(program, identifier.name),
			query: "delete",
		});
		return destination;
	}
	const destination = nextCoreVariable(fn);
	cursor.block.emitter.emit({
		type: "createBoolean",
		registers: [destination],
		value: false,
	});
	return destination;
}

/**
 * Resolve deletion through object and eval environments. Caller bindings are
 * non-deletable; eval-created bindings retain their persistent scope's attributes.
 */
function compileWithDynamicDelete(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	cursor: CoreFrontendCursor,
	identifier: ESTree.Identifier,
): number {
	const nameStringIndex = getOrCreateStringConstant(program, identifier.name);
	const base = nextCoreVariable(fn);
	const recordKind = nextCoreVariable(fn);
	cursor.block.emitter.emit({
		type: "withResolveBase",
		registers: [base, recordKind],
		nameStringIndex,
	});
	const result = nextCoreVariable(fn);
	const emptyFlag = nextCoreVariable(fn);
	cursor.block.emitter.emit({ type: "isEmpty", registers: [emptyFlag, base] });

	const missJump: Extract<CompilerInstruction, { type: "jumpIf" }> = {
		type: "jumpIf",
		registers: [emptyFlag],
		blocks: [-1],
	};
	const foundJump: Extract<CompilerInstruction, { type: "jump" }> = {
		type: "jump",
		blocks: [-1],
	};
	cursor.block.emitter.emit(missJump, foundJump);

	const foundIdx = fn.blocks.push({ emitter: unboundCoreEmitter }) - 1;
	cursor.block = fn.blocks[foundIdx]!;
	let callerScopeJoin: Extract<CompilerInstruction, { type: "jump" }> | undefined;
	{
		const fixedKind = compileNumberLiteral(fn, cursor, 1);
		const matches = nextCoreVariable(fn);
		const callerJump: Extract<CompilerInstruction, { type: "jumpIf" }> = {
			type: "jumpIf",
			registers: [matches],
			blocks: [-1],
		};
		const deleteJump: Extract<CompilerInstruction, { type: "jump" }> = {
			type: "jump",
			blocks: [-1],
		};
		cursor.block.emitter.emit(
			{ type: "binary", registers: [matches, recordKind, fixedKind], operator: "===" },
			callerJump,
			deleteJump,
		);
		callerJump.blocks[0] = fn.blocks.push({ emitter: unboundCoreEmitter }) - 1;
		cursor.block = fn.blocks[callerJump.blocks[0]]!;
		callerScopeJoin = { type: "jump", blocks: [-1] };
		cursor.block.emitter.emit(
			{ type: "createBoolean", registers: [result], value: false },
			callerScopeJoin,
		);
		deleteJump.blocks[0] = fn.blocks.push({ emitter: unboundCoreEmitter }) - 1;
		cursor.block = fn.blocks[deleteJump.blocks[0]]!;
	}
	const key = nextCoreVariable(fn);
	cursor.block.emitter.emit({
		type: "createString",
		registers: [key],
		stringIndex: nameStringIndex,
	});
	cursor.block.emitter.emit({
		type: "deleteProperty",
		registers: [result, base, key],
	});
	const foundJoin: Extract<CompilerInstruction, { type: "jump" }> = {
		type: "jump",
		blocks: [-1],
	};
	cursor.block.emitter.emit(foundJoin);

	const missIdx = fn.blocks.push({ emitter: unboundCoreEmitter }) - 1;
	cursor.block = fn.blocks[missIdx]!;
	const staticResult = compileStaticIdentifierDelete(program, fn, cursor, identifier);
	cursor.block.emitter.emit({ type: "move", registers: [result, staticResult] });
	const missJoin: Extract<CompilerInstruction, { type: "jump" }> = {
		type: "jump",
		blocks: [-1],
	};
	cursor.block.emitter.emit(missJoin);

	const joinIdx = fn.blocks.push({ emitter: unboundCoreEmitter }) - 1;
	foundJump.blocks[0] = foundIdx;
	missJump.blocks[0] = missIdx;
	foundJoin.blocks[0] = joinIdx;
	missJoin.blocks[0] = joinIdx;
	if (callerScopeJoin !== undefined) callerScopeJoin.blocks[0] = joinIdx;
	cursor.block = fn.blocks[joinIdx]!;
	return result;
}

/**
 * Compile ++ and -- on identifiers and members. The operand goes through
 * ToNumber (unary plus) so the postfix result is the numeric old value.
 */
function compileUpdateExpression(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	cursor: CoreFrontendCursor,
	expression: ESTree.UpdateExpression,
): number {
	// UpdateExpression coerces with ToNumeric (not ToNumber): a BigInt operand
	// stays a BigInt, and the step then adds the unit of its own numeric type.
	// `oldValue` is the ToNumeric result, so postfix returns the coerced value.
	const step = expression.operator === "++" ? "increment" : "decrement";

	if (expression.argument.type === "CallExpression") {
		return compileCallAssignmentTarget(program, fn, cursor, expression.argument);
	}
	if (expression.argument.type === "Identifier") {
		const binding = fn.semanticFile.nodeToBinding.get(expression.argument);
		if (!binding) {
			return -1;
		}
		const hostGlobalLocation = retainHostGlobal(program, binding)
			? globalPropertyLocation(program, binding.name)
			: null;

		// A with-intercepted update must retain the environment reference resolved
		// before GetValue, even if its getter deletes the binding.
		if (identifierUsesDynamicEnvironment(program, fn, expression.argument)) {
			const nameStringIndex = getOrCreateStringConstant(
				program,
				expression.argument.name,
			);
			const base = nextCoreVariable(fn);
			cursor.block.emitter.emit({
				type: "withResolveBase",
				registers: [base, nextCoreVariable(fn)],
				nameStringIndex,
			});
			const key = nextCoreVariable(fn);
			cursor.block.emitter.emit({
				type: "createString",
				registers: [key],
				stringIndex: nameStringIndex,
			});
			const current = compileWithBaseRead(
				program,
				fn,
				cursor,
				base,
				key,
				expression.argument,
			);
			const oldValue = nextCoreVariable(fn);
			cursor.block.emitter.emit({
				type: "unary",
				registers: [oldValue, current],
				operator: "tonumeric",
			});
			const newValue = nextCoreVariable(fn);
			cursor.block.emitter.emit({
				type: "unary",
				registers: [newValue, oldValue],
				operator: step,
			});
			compileWithBaseStore(program, fn, cursor, base, key, expression.argument, newValue);
			return expression.prefix ? newValue : oldValue;
		}

		const location =
			hostGlobalLocation ?? getOrCreateBindingLocation(program, fn, binding);
		const current = loadRegisterFromLocation(fn, cursor.block, location);
		emitTdzGuard(program, fn, cursor.block, binding, current);
		const oldValue = nextCoreVariable(fn);
		cursor.block.emitter.emit({
			type: "unary",
			registers: [oldValue, current],
			operator: "tonumeric",
		});

		const newValue = nextCoreVariable(fn);
		cursor.block.emitter.emit({
			type: "unary",
			registers: [newValue, oldValue],
			operator: step,
		});
		if (binding.kind === "const") {
			return emitThrowTypeError(program, fn, cursor, "Assignment to constant variable.");
		}
		storeRegisterAtLocation(cursor.block, location, newValue);

		return expression.prefix ? newValue : oldValue;
	}

	if (expression.argument.type === "MemberExpression") {
		const member = expression.argument;
		const isPrivate = member.property.type === "PrivateIdentifier";
		const privateName = isPrivate
			? `#${(member.property as ESTree.PrivateIdentifier).name}`
			: "";

		const object = isPrivate ? compileExpression(program, fn, cursor, member.object) : -1;
		const resolved: CompiledMemberReference = isPrivate
			? { object, key: -1 }
			: compileMemberObjectAndKey(program, fn, cursor, member);

		// ++/-- loads then stores at the same key, so a computed key is converted
		// to a property key once (running its coercion a single time) and reused.
		const effectiveKey =
			!isPrivate && member.computed && resolved.key >= 0
				? compileMemberKeyOnce(fn, cursor, resolved)
				: resolved.key;

		const current = isPrivate
			? compilePrivateMemberLoad(program, fn, cursor, object, privateName)
			: compileMemberLoad(program, fn, cursor, { ...resolved, key: effectiveKey });

		const oldValue = nextCoreVariable(fn);
		cursor.block.emitter.emit({
			type: "unary",
			registers: [oldValue, current],
			operator: "tonumeric",
		});

		const newValue = nextCoreVariable(fn);
		cursor.block.emitter.emit({
			type: "unary",
			registers: [newValue, oldValue],
			operator: step,
		});

		if (isPrivate) {
			compilePrivateMemberStore(program, fn, cursor, object, privateName, newValue);
		} else {
			compileMemberStore(cursor, { ...resolved, key: effectiveKey }, newValue);
		}

		return expression.prefix ? newValue : oldValue;
	}

	return -1;
}

function assignmentOperatorToBinaryOperator(operator: string) {
	if (operator === "=") {
		throw new Error("Simple assignment has no binary operator");
	}

	const binaryOperator = operator.slice(0, -1);
	if (!isCompilerBinaryOperator(binaryOperator)) {
		throw new Error(`Unsupported assignment operator ${operator}`);
	}

	return binaryOperator;
}

function compileBinary(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	cursor: CoreFrontendCursor,
	binaryExpression: ESTree.BinaryExpression,
): number {
	// Ergonomic brand check `#x in obj`: present iff obj carries the declaring
	// class's brand marker.
	if (
		binaryExpression.operator === "in" &&
		(binaryExpression.left as ESTree.Node).type === "PrivateIdentifier"
	) {
		const name = `#${(binaryExpression.left as unknown as ESTree.PrivateIdentifier).name}`;
		const entry = fn.classContext?.privateNames?.get(name);
		const object = compileExpression(program, fn, cursor, binaryExpression.right);
		const brand = entry ? privateBrandBinding(fn, entry) : undefined;
		if (!brand) {
			return -1;
		}

		const brandSymbol = loadCapturedBinding(program, fn, cursor, brand);
		const destination = nextCoreVariable(fn);
		cursor.block.emitter.emit({
			type: "hasPrivate",
			registers: [destination, object, brandSymbol],
		});
		return destination;
	}

	if (!isCompilerBinaryOperator(binaryExpression.operator)) {
		throw new Error("Unsupported binary operator");
	}

	const left = compileExpression(program, fn, cursor, binaryExpression.left);
	const right = compileExpression(program, fn, cursor, binaryExpression.right);

	const destination = nextCoreVariable(fn);

	cursor.block.emitter.emit({
		type: "binary",

		registers: [destination, left, right],

		operator: binaryExpression.operator,
	});

	return destination;
}

/**
 * The static property name of a non-computed key, used for the __proto__
 * special form and for naming anonymous values.
 */
function staticPropertyName(property: ESTree.Property): string | undefined {
	if (property.computed) {
		return undefined;
	}

	if (property.key.type === "Identifier") {
		return property.key.name;
	}

	if (property.key.type === "Literal" && typeof property.key.value === "string") {
		return property.key.value;
	}

	return undefined;
}

// Must stay in lockstep with MalLiteralTemplateTag in runtime/src/vm.h.
const LITERAL_TEMPLATE_NULL = 0;
const LITERAL_TEMPLATE_FALSE = 1;
const LITERAL_TEMPLATE_TRUE = 2;
const LITERAL_TEMPLATE_I32 = 3;
const LITERAL_TEMPLATE_F64 = 4;
const LITERAL_TEMPLATE_STRING = 5;
const LITERAL_TEMPLATE_BIGINT = 6;
const LITERAL_TEMPLATE_HOLE = 7;
const LITERAL_TEMPLATE_ARRAY = 8;
const LITERAL_TEMPLATE_OBJECT = 9;
const LITERAL_TEMPLATE_KEY = 10;
const LITERAL_TEMPLATE_INDEX_KEY = 12;
const MIN_LITERAL_TEMPLATE_WORDS = 32;
const literalNumberBits = new DataView(new ArrayBuffer(8));

function isRegexLiteral(literal: ESTree.Literal): boolean {
	return "regex" in literal && literal.regex !== undefined && literal.regex !== null;
}

function staticNegativeNumber(node: ESTree.Expression): number | undefined {
	if (
		node.type !== "UnaryExpression" ||
		node.operator !== "-" ||
		node.argument.type !== "Literal" ||
		isRegexLiteral(node.argument) ||
		typeof node.argument.value !== "number"
	) {
		return undefined;
	}
	return -node.argument.value;
}

/** First template slice: recursively static arrays and plain data objects only. */
function isStaticLiteralTemplate(
	root: ESTree.ArrayExpression | ESTree.ObjectExpression,
): boolean {
	const pending: Array<ESTree.Expression> = [root];
	while (pending.length > 0) {
		const node = pending.pop()!;
		if (node.type === "ArrayExpression") {
			for (const element of node.elements) {
				if (element?.type === "SpreadElement") return false;
				if (element) pending.push(element);
			}
			continue;
		}
		if (node.type === "ObjectExpression") {
			const seen = new Set<string>();
			for (const property of node.properties) {
				if (
					property.type !== "Property" ||
					property.computed ||
					property.method ||
					property.kind !== "init"
				) {
					return false;
				}
				const name = staticPropertyName(property);
				if (name === undefined || name === "__proto__" || seen.has(name)) {
					return false;
				}
				seen.add(name);
				pending.push(property.value as ESTree.Expression);
			}
			continue;
		}
		if (node.type === "Literal") {
			if (isRegexLiteral(node)) return false;
			const value = node.value;
			if (
				value === null ||
				typeof value === "boolean" ||
				typeof value === "number" ||
				typeof value === "string" ||
				typeof value === "bigint"
			) {
				continue;
			}
		}
		if (staticNegativeNumber(node) !== undefined) continue;
		return false;
	}
	return true;
}

/** The most named primitive fields an object literal keeps as a shaped allocation
 * rather than a template. */
const MAX_SHAPED_RECORD_LITERAL_FIELDS = 16;

function isShapedRecordLiteral(
	root: ESTree.ArrayExpression | ESTree.ObjectExpression,
): boolean {
	return (
		root.type === "ObjectExpression" &&
		root.properties.length <= MAX_SHAPED_RECORD_LITERAL_FIELDS &&
		root.properties.every((property) => {
			if (property.type !== "Property") return false;
			const name = staticPropertyName(property);
			return (
				name !== undefined &&
				!compilerPropertyKeyIsArrayIndex(name) &&
				property.value.type !== "ObjectExpression" &&
				property.value.type !== "ArrayExpression"
			);
		})
	);
}

function appendTemplateNumber(out: Array<number>, value: number): void {
	if (
		Number.isInteger(value) &&
		!Object.is(value, -0) &&
		value >= -2147483648 &&
		value <= 2147483647
	) {
		out.push(LITERAL_TEMPLATE_I32, value >>> 0);
		return;
	}
	literalNumberBits.setFloat64(0, value, true);
	out.push(
		LITERAL_TEMPLATE_F64,
		literalNumberBits.getUint32(0, true),
		literalNumberBits.getUint32(4, true),
	);
}

function compileLiteralTemplate(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	cursor: CoreFrontendCursor,
	root: ESTree.ArrayExpression | ESTree.ObjectExpression,
): number | null {
	if (!isStaticLiteralTemplate(root)) return null;

	type Action =
		| { type: "node"; node: ESTree.Expression }
		| { type: "word"; word: number };
	const encoded: Array<number> = [];
	const actions: Array<Action> = [{ type: "node", node: root }];
	while (actions.length > 0) {
		const action = actions.pop()!;
		if (action.type === "word") {
			encoded.push(action.word);
			continue;
		}
		const node = action.node;
		if (node.type === "ArrayExpression") {
			encoded.push(LITERAL_TEMPLATE_ARRAY, node.elements.length);
			for (let i = node.elements.length - 1; i >= 0; --i) {
				const element = node.elements[i];
				if (element?.type === "SpreadElement")
					throw new Error("A static literal template cannot contain spread elements");
				actions.push(
					element === null || element === undefined
						? { type: "word", word: LITERAL_TEMPLATE_HOLE }
						: { type: "node", node: element },
				);
			}
			continue;
		}
		if (node.type === "ObjectExpression") {
			encoded.push(LITERAL_TEMPLATE_OBJECT, node.properties.length);
			for (let i = node.properties.length - 1; i >= 0; --i) {
				const property = node.properties[i] as ESTree.Property;
				const name = staticPropertyName(property)!;
				actions.push({ type: "node", node: property.value as ESTree.Expression });
				// An index name keys an element, which the object orders before its names.
				if (compilerPropertyKeyIsArrayIndex(name)) {
					actions.push({ type: "word", word: Number(name) });
					actions.push({ type: "word", word: LITERAL_TEMPLATE_INDEX_KEY });
					continue;
				}
				actions.push({
					type: "word",
					word: getOrCreateStringConstant(program, name),
				});
				actions.push({ type: "word", word: LITERAL_TEMPLATE_KEY });
			}
			continue;
		}
		const negative = staticNegativeNumber(node);
		if (negative !== undefined) {
			appendTemplateNumber(encoded, negative);
			continue;
		}
		const literal = node as ESTree.Literal;
		if (literal.value === null) encoded.push(LITERAL_TEMPLATE_NULL);
		else if (literal.value === false) encoded.push(LITERAL_TEMPLATE_FALSE);
		else if (literal.value === true) encoded.push(LITERAL_TEMPLATE_TRUE);
		else if (typeof literal.value === "number")
			appendTemplateNumber(encoded, literal.value);
		else if (typeof literal.value === "string") {
			encoded.push(
				LITERAL_TEMPLATE_STRING,
				getOrCreateStringConstant(program, literal.value),
			);
		} else {
			encoded.push(
				LITERAL_TEMPLATE_BIGINT,
				getOrCreateBigintConstant(program, literal.value as bigint),
			);
		}
	}

	// Small literals are cheaper on the ordinary Core path and remain visible to
	// scalar replacement. Templates target data large enough to reduce code size,
	// which a record of a few primitive fields is not, whatever its word count.
	if (encoded.length < MIN_LITERAL_TEMPLATE_WORDS || isShapedRecordLiteral(root))
		return null;

	const templateOffset = program.literalTemplateData.length;
	for (let index = 0; index < encoded.length; index++) {
		program.literalTemplateData.push(encoded[index]!);
	}
	const destination = nextCoreVariable(fn);
	cursor.block.emitter.emit({
		type: "instantiateLiteralTemplate",
		registers: [destination],
		templateOffset,
	});
	return destination;
}

interface StaticLiteralSymbolKey {
	index: number;
	name: string;
}

function lockedSymbolKey(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	key: ESTree.Expression | ESTree.PrivateIdentifier,
): StaticLiteralSymbolKey | undefined {
	if (
		program.facts.world.primordialPolicy !== "locked" ||
		key.type !== "MemberExpression" ||
		key.object.type !== "Identifier" ||
		key.object.name !== "Symbol" ||
		!compilerFactIsWorldInvariant(program.facts.immutableGlobalBindings.get("Symbol")) ||
		!identifierIsFree(fn, key.object) ||
		identifierUsesDynamicEnvironment(program, fn, key.object)
	) {
		return undefined;
	}
	const member = staticMemberKey(key);
	if (member === undefined) return undefined;
	const resolution = resolvePrimordialProperty("Symbol", member);
	const index = resolution?.descriptor[2];
	if (typeof index !== "number" || resolution?.owner[0] !== "Symbol") return undefined;
	const description = wellKnownSymbolDescription(index);
	return description === undefined
		? undefined
		: { index: ~index, name: `[${description}]` };
}

/** A method that can observe its HomeObject needs the object during initialization. */
function staticObjectShape(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	objectExpression: ESTree.ObjectExpression,
): {
	keys: Array<string | StaticLiteralSymbolKey>;
	properties: Array<ESTree.Property>;
	hasSymbolKeys: boolean;
} | null {
	const properties = objectExpression.properties;
	if (properties.length < 1 || properties.length > 64) return null;
	const keys: Array<string | StaticLiteralSymbolKey> = [];
	const shapedProperties: Array<ESTree.Property> = [];
	const seen = new Set<string | number>();
	let hasSymbolKeys = false;
	for (const property of properties) {
		if (property.type !== "Property" || property.kind !== "init") return null;
		if (property.method) {
			const value = property.value as ESTree.FunctionExpression;
			if (
				fn.semanticFile.hasDirectEval.has(value) ||
				referencesSuper(value.body) ||
				referencesSuper(value.params)
			)
				return null;
		}
		const key = property.computed
			? lockedSymbolKey(program, fn, property.key)
			: staticPropertyName(property);
		if (key === undefined) return null;
		// Canonical array indices live in the overflow table.
		if (
			typeof key === "string" &&
			(key === "__proto__" || compilerPropertyKeyIsArrayIndex(key))
		)
			return null;
		const identity = typeof key === "string" ? key : key.index;
		if (seen.has(identity)) return null;
		seen.add(identity);
		hasSymbolKeys ||= typeof key !== "string";
		keys.push(key);
		shapedProperties.push(property);
	}
	return { keys, properties: shapedProperties, hasSymbolKeys };
}

/**
 * IsAnonymousFunctionDefinition: a function/arrow/class expression with no name of
 * its own, which NamedEvaluation may name from the binding/property it flows into.
 */
function isAnonymousFunctionDefinition(node: ESTree.Node | null | undefined): boolean {
	if (!node) {
		return false;
	}
	if (node.type === "ArrowFunctionExpression") {
		return true;
	}
	if (node.type === "FunctionExpression" || node.type === "ClassExpression") {
		return !node.id;
	}
	return false;
}

/**
 * Compile an object-literal method/accessor value with its [[HomeObject]] bound,
 * so `super.x` inside it (and inside nested arrows) resolves against the object.
 * Private names from a lexically enclosing class are inherited; isMethod strips
 * the erroneous `prototype` that a plain function value would carry.
 */
function compileObjectMemberFunction(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	cursor: CoreFrontendCursor,
	valueNode: ESTree.FunctionExpression | ESTree.ArrowFunctionExpression,
	homeObjectBinding: Binding | undefined,
	nameHint: string | undefined,
): number {
	const inherited = inheritedPrivateEnvironment(fn, false);
	const classContext: SemanticClassContext = {
		isStatic: false,
		privateNames: inherited?.privateNames,
		homeObjectBinding,
	};
	const functionIndex = compileNewFunctionExpression(
		program,
		fn,
		valueNode,
		classContext,
		nameHint,
		true,
	);
	const destination = nextCoreVariable(fn);
	cursor.block.emitter.emit({
		type: "createFunction",
		registers: [destination],
		functionIndex,
	});
	return destination;
}

function compileObjectExpression(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	cursor: CoreFrontendCursor,
	objectExpression: ESTree.ObjectExpression,
): number {
	const template = compileLiteralTemplate(program, fn, cursor, objectExpression);
	if (template !== null) return template;

	const staticShape = staticObjectShape(program, fn, objectExpression);
	if (staticShape !== null) {
		const valueRegisters = staticShape.properties.map((property, i) => {
			const key = staticShape.keys[i]!;
			const name = typeof key === "string" ? key : key.name;
			return property.method
				? compileObjectMemberFunction(
						program,
						fn,
						cursor,
						property.value as ESTree.FunctionExpression,
						undefined,
						name,
					)
				: compileExpression(
						program,
						fn,
						cursor,
						property.value as ESTree.Expression,
						name,
					);
		});
		const destination = nextCoreVariable(fn);
		const keys = staticShape.keys.map((key) =>
			typeof key === "string" ? getOrCreateStringConstant(program, key) : key.index,
		);
		const registers: [number, ...Array<number>] = [destination, ...valueRegisters];
		cursor.block.emitter.emit(
			staticShape.hasSymbolKeys
				? { type: "createObjectWithStaticKeys", registers, keyIndices: keys }
				: { type: "createObjectShaped", registers, keyStringIndices: keys },
		);
		return destination;
	}

	const initialSpread = objectExpression.properties[0];
	const spreadSource =
		initialSpread?.type === "SpreadElement"
			? compileExpression(program, fn, cursor, initialSpread.argument)
			: undefined;
	let slotReserve = 0;
	if (spreadSource !== undefined) {
		for (let index = 1; index < objectExpression.properties.length; index++) {
			const property = objectExpression.properties[index]!;
			if (property.type !== "Property" || property.kind !== "init") continue;
			const name = staticPropertyName(property);
			if (
				name !== undefined &&
				name !== "__proto__" &&
				!compilerPropertyKeyIsArrayIndex(name)
			)
				slotReserve = Math.min(slotReserve + 1, CORE_MAX_SHAPED_OBJECT_SLOTS);
		}
	}
	const object = nextCoreVariable(fn);
	cursor.block.emitter.emit({
		type: "createObject",
		registers: spreadSource === undefined ? [object] : [object, spreadSource],
		...(spreadSource === undefined ? {} : { slotReserve }),
		...(objectExpression.properties.some(
			(property) => property.type === "Property" && property.computed,
		)
			? { hasComputedLiteralKeys: true }
			: {}),
	});

	// If any method/accessor references `super`, the object literal is the
	// [[HomeObject]] for those definitions. Stash the object in a captured binding
	// the methods close over; `super.x` reads GetPrototypeOf(homeObject).x.
	let homeObjectBinding: Binding | undefined;
	const usesSuper = objectExpression.properties.some((property) => {
		if (
			property.type !== "Property" ||
			!(property.method || property.kind === "get" || property.kind === "set")
		) {
			return false;
		}
		// Scan inside the method (its body and parameter defaults), descending
		// through arrows but stopping at nested non-arrow functions — not the
		// method FunctionExpression node itself, which is a super boundary.
		const value = property.value as ESTree.FunctionExpression;
		return (
			fn.semanticFile.hasDirectEval.has(value) ||
			referencesSuper(value.body) ||
			referencesSuper(value.params)
		);
	});
	if (usesSuper) {
		homeObjectBinding = createSyntheticBinding(
			program,
			fn,
			`__home_${program.nextFunctionIndex}`,
		);
		storeRegisterAtLocation(
			cursor.block,
			getOrCreateBindingLocation(program, fn, homeObjectBinding),
			object,
		);
	}

	for (const [index, property] of objectExpression.properties.entries()) {
		if (property.type === "SpreadElement") {
			// Object spread copies the source's own enumerable properties into
			// the literal under construction.
			const source =
				index === 0 && spreadSource !== undefined
					? spreadSource
					: compileExpression(program, fn, cursor, property.argument);
			cursor.block.emitter.emit({
				type: "mergeDataProperties",
				registers: [object, source],
			});
			continue;
		}

		if (property.type !== "Property") {
			return -1;
		}

		const name = staticPropertyName(property);

		if (
			name === "__proto__" &&
			property.kind === "init" &&
			!property.shorthand &&
			!property.method
		) {
			// B.3.1: a literal `__proto__:` member sets the prototype when the
			// value is an object or null, and is ignored otherwise. Shorthand,
			// computed and method forms define an ordinary own property.
			const prototype = compileExpression(
				program,
				fn,
				cursor,
				property.value as ESTree.Expression,
			);
			cursor.block.emitter.emit({
				type: "setPrototype",
				registers: [object, prototype],
				literal: true,
			});
			continue;
		}

		let key = compilePropertyKey(program, fn, cursor, property);
		if (property.computed) key = compilePropertyNameValue(fn, cursor, key);

		if (property.kind === "get" || property.kind === "set") {
			const accessorNameHint =
				name !== undefined ? `${property.kind} ${name}` : undefined;
			const accessor = compileObjectMemberFunction(
				program,
				fn,
				cursor,
				property.value as ESTree.FunctionExpression,
				homeObjectBinding,
				accessorNameHint,
			);
			if (name === undefined) {
				cursor.block.emitter.emit({
					type: "setFunctionName",
					registers: [accessor, key],
					namePrefix: property.kind,
				});
			}
			cursor.block.emitter.emit({
				type: "defineAccessor",
				registers: [object, key, accessor],
				kind: property.kind,
				enumerable: true,
			});
			continue;
		}

		// PropertyDefinitionEvaluation uses CreateDataProperty: own defines
		// that never run setters inherited from Object.prototype.
		const value = property.method
			? compileObjectMemberFunction(
					program,
					fn,
					cursor,
					property.value as ESTree.FunctionExpression,
					homeObjectBinding,
					name,
				)
			: compileExpression(program, fn, cursor, property.value as ESTree.Expression, name);
		// A computed key (no compile-time `name`) whose value is an anonymous
		// function definition takes its name from the key at runtime (a static key
		// was already handled by the `name` nameHint passed above).
		if (name === undefined && isAnonymousFunctionDefinition(property.value)) {
			cursor.block.emitter.emit({
				type: "setFunctionName",
				registers: [value, key],
			});
		}
		cursor.block.emitter.emit({
			type: "defineProperty",
			registers: [object, key, value],
			enumerable: true,
		});
	}

	return object;
}

function compileArrayExpression(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	cursor: CoreFrontendCursor,
	arrayExpression: ESTree.ArrayExpression,
): number {
	const template = compileLiteralTemplate(program, fn, cursor, arrayExpression);
	if (template !== null) return template;

	const hasSpread = arrayExpression.elements.some(
		(element) => element?.type === "SpreadElement",
	);

	if (!hasSpread) {
		const array = nextCoreVariable(fn);
		cursor.block.emitter.emit({
			type: "createArray",
			registers: [array],
			length: arrayExpression.elements.length,
		});

		for (let index = 0; index < arrayExpression.elements.length; index++) {
			const element = arrayExpression.elements[index];
			if (!element) {
				continue;
			}

			const key = compileNumberLiteral(fn, cursor, index);
			const value = compileExpression(program, fn, cursor, element);
			// Array-literal elements are CreateDataPropertyOrThrow (own data
			// property), not [[Set]] — so a poisoned Array.prototype index
			// accessor is not consulted.
			cursor.block.emitter.emit({
				type: "defineProperty",
				registers: [array, key, value],
				enumerable: true,
			});
		}

		return array;
	}

	const spreadIndex = arrayExpression.elements.findIndex(
		(element) => element?.type === "SpreadElement",
	);
	const prefixElements = arrayExpression.elements.slice(0, spreadIndex);
	const remaining = arrayExpression.elements.slice(spreadIndex + 1);
	const builtThroughSpread = prefixElements.every((element) => element !== null);
	let array: number;
	let index: number;
	if (builtThroughSpread) {
		// The elements before the first spread are evaluated before its source and
		// defining them on the unpublished array is unobservable, so one operation
		// builds the literal through the spread and sizes it for what follows.
		const prefix = prefixElements.map((element) =>
			compileExpression(program, fn, cursor, element as ESTree.Expression),
		);
		const spread = arrayExpression.elements[spreadIndex] as ESTree.SpreadElement;
		const source = compileExpression(program, fn, cursor, spread.argument);
		array = nextCoreVariable(fn);
		const reserve = remaining.some((element) => element?.type === "SpreadElement")
			? 0
			: remaining.length;
		cursor.block.emitter.emit({
			type: "createArrayFromIterable",
			registers: [array, source, ...prefix],
			...(reserve === 0 ? {} : { reserve }),
		});
		if (remaining.length === 0) return array;
		index = nextCoreVariable(fn);
		cursor.block.emitter.emit({
			type: "loadProperty",
			registers: [index, array, compileStaticString(program, fn, cursor, "length")],
		});
	} else {
		array = nextCoreVariable(fn);
		cursor.block.emitter.emit({
			type: "createArray",
			registers: [array],
			length: 0,
		});
		index = compileNumberLiteral(fn, cursor, 0);
	}

	// Spread makes the element indexes dynamic: append through a running
	// index register, spreads drain their source iterator.
	const one = compileNumberLiteral(fn, cursor, 1);
	const lastDefined = arrayExpression.elements.findLastIndex(
		(element) => element !== null && element.type !== "SpreadElement",
	);
	for (const element of builtThroughSpread ? remaining : arrayExpression.elements) {
		if (!element) {
			// Holes only advance the index; the final length store accounts
			// for the ones no later element defines past.
			cursor.block.emitter.emit({
				type: "binary",
				registers: [index, index, one],
				operator: "+",
			});
			continue;
		}

		if (element.type === "SpreadElement") {
			const source = compileExpression(program, fn, cursor, element.argument);
			const iteratorRegister = nextCoreVariable(fn);
			const nextRegister = nextCoreVariable(fn);
			cursor.block.emitter.emit({
				type: "getIterator",
				registers: [iteratorRegister, nextRegister, source],
			});
			compileIteratorDrainInto(
				fn,
				cursor,
				array,
				index,
				one,
				iteratorRegister,
				nextRegister,
			);
			continue;
		}

		const value = compileExpression(program, fn, cursor, element);
		cursor.block.emitter.emit({
			type: "defineProperty",
			registers: [array, index, value],
			enumerable: true,
		});
		if (element === arrayExpression.elements.at(-1)) break;
		cursor.block.emitter.emit({
			type: "binary",
			registers: [index, index, one],
			operator: "+",
		});
	}

	// Element definitions grow the length. A hole after the last defined element
	// leaves it short, since the spreads after it may be empty.
	if (
		arrayExpression.elements.some((element, at) => element === null && at > lastDefined)
	) {
		const lengthKey = compileStaticString(program, fn, cursor, "length");
		cursor.block.emitter.emit({
			type: "storeProperty",
			registers: [array, lengthKey, index],
		});
	}

	return array;
}

function compileMemberExpression(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	cursor: CoreFrontendCursor,
	memberExpression: ESTree.MemberExpression,
): number {
	const cell = program.scalarArgumentSites?.get(memberExpression);
	if (cell) return readScalarArgument(fn, cursor, cell);
	const staticArgumentsResult = compileStaticArgumentsMember(
		program,
		fn,
		cursor,
		memberExpression,
	);
	if (staticArgumentsResult !== undefined) return staticArgumentsResult;
	if (memberExpression.property.type === "PrivateIdentifier") {
		// Private access is never on super and never computed.
		const object = compileExpression(program, fn, cursor, memberExpression.object);
		return compilePrivateMemberLoad(
			program,
			fn,
			cursor,
			object,
			`#${memberExpression.property.name}`,
		);
	}

	const member = compileMemberObjectAndKey(program, fn, cursor, memberExpression);
	return compileMemberLoad(program, fn, cursor, member);
}

function staticArgumentsAccess(
	fn: CoreFrontendFunction,
	usage: ESTree.Node,
): StaticArgumentsAccess | undefined {
	return fn.argumentsCopyPlan === true
		? fn.semanticFile.argumentsCopyAccesses.get(usage)
		: fn.semanticFile.staticArgumentsAccesses.get(usage);
}

interface ScalarArgument {
	value: BindingLocation;
	/** A supplied index follows its formal even after changing length. An absent index is independent. */
	mapping?: {
		supplied: BindingLocation;
		own: BindingLocation;
		parameter: BindingLocation;
	};
}

function prepareScalarArguments(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	cursor: CoreFrontendCursor,
	binding: Binding,
	parameters: ReadonlyMap<number, Binding>,
): void {
	const uses = fn.semanticFile.scalarArguments.get(binding);
	if (
		!uses ||
		program.evalDirect ||
		program.facts.world.eval !== "disabled" ||
		!compilerFactIsWorldInvariant(program.facts.protectors.get("array-elements")) ||
		!compilerFactIsWorldInvariant(program.facts.builtinIdentities.get("Object.hasOwn")) ||
		!compilerFactIsWorldInvariant(program.facts.immutableGlobalBindings.get("Object")) ||
		[...uses.values()].some((key) => key !== "length" && !parameters.has(key))
	)
		return;
	const count = nextCoreVariable(fn);
	cursor.block.emitter.emit({ type: "loadArgumentCount", registers: [count] });
	const cells = new Map<number | "length", ScalarArgument>();
	fn.ownsScalarArguments = true;
	const sites = (program.scalarArgumentSites ??= new Map());
	const captured = binding.scopedTo === "captured";
	const location = (initial: number): BindingLocation => {
		const cell: BindingLocation = captured
			? {
					type: "captured",
					functionIndex: fn.functionIndex,
					index: fn.nextCapturedIndex++,
				}
			: { type: "local", index: fn.nextLocalIndex++ };
		storeRegisterAtLocation(cursor.block, cell, initial);
		return cell;
	};
	for (const [site, key] of uses) {
		let cell = cells.get(key);
		if (!cell) {
			if (key === "length") {
				cell = { value: location(count) };
			} else {
				const index = compileNumberLiteral(fn, cursor, key);
				const supplied = nextCoreVariable(fn);
				cursor.block.emitter.emit({
					type: "binary",
					registers: [supplied, index, count],
					operator: "<",
				});
				const parameter = parameters.get(key)!;
				// An arrow that only mentions arguments[i] still needs the formal's live cell.
				if (captured) parameter.scopedTo = "captured";
				cell = {
					value: location(compileUndefined(fn, cursor)),
					mapping: {
						supplied: location(supplied),
						own: location(supplied),
						parameter: getOrCreateBindingLocation(program, fn, parameter),
					},
				};
			}
			cells.set(key, cell);
		}
		sites.set(site, cell);
	}
}

function ifArgumentSupplied(
	fn: CoreFrontendFunction,
	cursor: CoreFrontendCursor,
	supplied: BindingLocation,
	emit: () => void,
): void {
	const branch = emitBranch(
		fn,
		cursor,
		loadRegisterFromLocation(fn, cursor.block, supplied),
	);
	const body = fn.blocks.push({ emitter: unboundCoreEmitter }) - 1;
	patchBranchJumps(branch.whenTrue, body);
	cursor.block = fn.blocks[body]!;
	emit();
	const join = fn.blocks.push({ emitter: unboundCoreEmitter }) - 1;
	cursor.block.emitter.emit({ type: "jump", blocks: [join] });
	patchBranchJumps(branch.whenFalse, join);
	cursor.block = fn.blocks[join]!;
}

function readScalarArgument(
	fn: CoreFrontendFunction,
	cursor: CoreFrontendCursor,
	cell: ScalarArgument,
): number {
	const result = loadRegisterFromLocation(fn, cursor.block, cell.value);
	const mapping = cell.mapping;
	if (mapping)
		ifArgumentSupplied(fn, cursor, mapping.supplied, () => {
			const value = loadRegisterFromLocation(fn, cursor.block, mapping.parameter);
			cursor.block.emitter.emit({ type: "move", registers: [result, value] });
		});
	return result;
}

function compileStaticArgumentsMember(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	cursor: CoreFrontendCursor,
	memberExpression: ESTree.MemberExpression,
): number | undefined {
	if (memberExpression.object.type !== "Identifier") return undefined;
	const usage = memberExpression.object;
	const access = staticArgumentsAccess(fn, usage);
	if (access?.member !== memberExpression) return undefined;
	if (access.kind === "element")
		return compileArgumentsElementRead(program, fn, cursor, usage, memberExpression);

	const mappedBinding = fn.staticMappedArgumentBindings?.get(usage);
	const snapshot = fn.staticArgumentsRegisters?.get(usage);
	const fallbackRegister = fn.staticArgumentsFallbackRegister;
	if (
		access.kind === "length"
			? snapshot === undefined
			: fallbackRegister === undefined || (!mappedBinding && snapshot === undefined)
	) {
		return undefined;
	}
	if (
		fn.argumentsCopyPlan === true ||
		!fn.semanticFile.guardedArgumentsAccesses.has(usage)
	) {
		return compileDirectArgumentsRead(
			program,
			fn,
			cursor,
			access,
			mappedBinding,
			snapshot,
		);
	}
	return compileGuardedArgumentsRead(
		program,
		fn,
		cursor,
		usage,
		access,
		mappedBinding,
		snapshot,
	);
}

/**
 * Read an in-range integer element from the incoming arguments while the lazy binding
 * is EMPTY; other keys, and every key once materialized, read the object.
 */
function compileArgumentsElementRead(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	cursor: CoreFrontendCursor,
	usage: ESTree.Node,
	memberExpression: ESTree.MemberExpression,
): number {
	const binding = fn.semanticFile.nodeToBinding.get(usage)!;
	const key = compileExpression(program, fn, cursor, memberExpression.property);
	const result = nextCoreVariable(fn);
	const view = fn.argumentsElementRegister;
	const count = fn.staticArgumentsRegisters?.get(usage);
	const objectJumps: Array<Extract<CompilerInstruction, { type: "jump" }>> = [];
	let viewDone: Extract<CompilerInstruction, { type: "jump" }> | undefined;
	if ((fn.directArgumentElements || view !== undefined) && count !== undefined) {
		const current = loadRegisterFromLocation(
			fn,
			cursor.block,
			getOrCreateBindingLocation(program, fn, binding),
		);
		const guard = (condition: number) => {
			const pass: Extract<CompilerInstruction, { type: "jumpIf" }> = {
				type: "jumpIf",
				registers: [condition],
				blocks: [-1],
			};
			const fail: Extract<CompilerInstruction, { type: "jump" }> = {
				type: "jump",
				blocks: [-1],
			};
			cursor.block.emitter.emit(pass, fail);
			objectJumps.push(fail);
			pass.blocks[0] = fn.blocks.push({ emitter: unboundCoreEmitter }) - 1;
			cursor.block = fn.blocks[pass.blocks[0]]!;
		};
		const missing = nextCoreVariable(fn);
		cursor.block.emitter.emit({ type: "isEmpty", registers: [missing, current] });
		guard(missing);
		const number = nextCoreVariable(fn);
		cursor.block.emitter.emit({
			type: "typeofCompare",
			registers: [number, key],
			expected: "number",
			negated: false,
		});
		guard(number);
		const zero = nextCoreVariable(fn);
		cursor.block.emitter.emit({ type: "createNumber", registers: [zero], value: 0 });
		const index = nextCoreVariable(fn);
		cursor.block.emitter.emit({
			type: "binary",
			registers: [index, key, zero],
			operator: ">>>",
		});
		const integral = nextCoreVariable(fn);
		cursor.block.emitter.emit({
			type: "binary",
			registers: [integral, index, key],
			operator: "===",
		});
		guard(integral);
		const inRange = nextCoreVariable(fn);
		cursor.block.emitter.emit({
			type: "binary",
			registers: [inRange, index, count],
			operator: "<",
		});
		guard(inRange);
		cursor.block.emitter.emit(
			fn.directArgumentElements
				? { type: "loadDynamicArgument", registers: [result, index] }
				: { type: "loadProperty", registers: [result, view!, index] },
		);
		viewDone = { type: "jump", blocks: [-1] };
		cursor.block.emitter.emit(viewDone);
		const objectIndex = fn.blocks.push({ emitter: unboundCoreEmitter }) - 1;
		for (const jump of objectJumps) jump.blocks[0] = objectIndex;
		cursor.block = fn.blocks[objectIndex]!;
	}
	const object = loadLazyArgumentsObject(program, fn, cursor, binding);
	cursor.block.emitter.emit({ type: "loadProperty", registers: [result, object, key] });
	if (viewDone === undefined) return result;
	const objectDone: Extract<CompilerInstruction, { type: "jump" }> = {
		type: "jump",
		blocks: [-1],
	};
	cursor.block.emitter.emit(objectDone);
	const joinIndex = fn.blocks.push({ emitter: unboundCoreEmitter }) - 1;
	viewDone.blocks[0] = joinIndex;
	objectDone.blocks[0] = joinIndex;
	cursor.block = fn.blocks[joinIndex]!;
	return result;
}

/** Read the frame while the lazy binding is EMPTY, else the materialized object. */
function compileGuardedArgumentsRead(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	cursor: CoreFrontendCursor,
	usage: ESTree.Node,
	access: Exclude<StaticArgumentsAccess, { kind: "element" }>,
	mappedBinding: Binding | undefined,
	snapshot: number | undefined,
): number {
	const binding = fn.semanticFile.nodeToBinding.get(usage)!;
	const current = loadRegisterFromLocation(
		fn,
		cursor.block,
		getOrCreateBindingLocation(program, fn, binding),
	);
	const missing = nextCoreVariable(fn);
	cursor.block.emitter.emit({ type: "isEmpty", registers: [missing, current] });
	const directJump: Extract<CompilerInstruction, { type: "jumpIf" }> = {
		type: "jumpIf",
		registers: [missing],
		blocks: [-1],
	};
	const objectJump: Extract<CompilerInstruction, { type: "jump" }> = {
		type: "jump",
		blocks: [-1],
	};
	cursor.block.emitter.emit(directJump, objectJump);
	const result = nextCoreVariable(fn);

	directJump.blocks[0] = fn.blocks.push({ emitter: unboundCoreEmitter }) - 1;
	cursor.block = fn.blocks[directJump.blocks[0]]!;
	const direct = compileDirectArgumentsRead(
		program,
		fn,
		cursor,
		access,
		mappedBinding,
		snapshot,
	);
	const directDone: Extract<CompilerInstruction, { type: "jump" }> = {
		type: "jump",
		blocks: [-1],
	};
	cursor.block.emitter.emit({ type: "move", registers: [result, direct] }, directDone);

	objectJump.blocks[0] = fn.blocks.push({ emitter: unboundCoreEmitter }) - 1;
	cursor.block = fn.blocks[objectJump.blocks[0]]!;
	let key: number;
	if (access.kind === "length") {
		key = compileStaticString(program, fn, cursor, "length");
	} else {
		key = nextCoreVariable(fn);
		cursor.block.emitter.emit({
			type: "createNumber",
			registers: [key],
			value: access.index,
		});
	}
	const objectDone: Extract<CompilerInstruction, { type: "jump" }> = {
		type: "jump",
		blocks: [-1],
	};
	cursor.block.emitter.emit(
		{ type: "loadProperty", registers: [result, current, key] },
		objectDone,
	);

	const joinIndex = fn.blocks.push({ emitter: unboundCoreEmitter }) - 1;
	directDone.blocks[0] = joinIndex;
	objectDone.blocks[0] = joinIndex;
	cursor.block = fn.blocks[joinIndex]!;
	return result;
}

function compileDirectArgumentsRead(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	cursor: CoreFrontendCursor,
	access: Exclude<StaticArgumentsAccess, { kind: "element" }>,
	mappedBinding: Binding | undefined,
	snapshot: number | undefined,
): number {
	// The caller proved the snapshot or mapped binding and the fallback exist.
	if (access.kind === "length") return snapshot!;
	const fallbackRegister = fn.staticArgumentsFallbackRegister!;
	const direct = mappedBinding
		? loadRegisterFromLocation(
				fn,
				cursor.block,
				getOrCreateBindingLocation(program, fn, mappedBinding),
			)
		: snapshot!;
	const result = nextCoreVariable(fn);
	cursor.block.emitter.emit({
		type: "loadStaticArgument",
		registers: [result, fallbackRegister, direct, fallbackRegister],
		index: access.index,
	});
	return result;
}

interface CompiledMemberReference {
	object: number;
	key: number;
	receiver?: number;
	namespaceExport?: Binding;
}

function compileMemberLoad(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	cursor: CoreFrontendCursor,
	member: CompiledMemberReference,
): number {
	if (member.namespaceExport !== undefined) {
		const destination = loadRegisterFromLocation(
			fn,
			cursor.block,
			getOrCreateBindingLocation(program, fn, member.namespaceExport),
		);
		emitTdzGuard(program, fn, cursor.block, member.namespaceExport, destination);
		return destination;
	}
	const destination = nextCoreVariable(fn);
	cursor.block.emitter.emit(
		member.receiver === undefined
			? {
					type: "loadProperty",
					registers: [destination, member.object, member.key],
				}
			: {
					type: "loadSuperProperty",
					registers: [destination, member.object, member.key, member.receiver],
				},
	);
	return destination;
}

function compileMemberKeyOnce(
	fn: CoreFrontendFunction,
	cursor: CoreFrontendCursor,
	member: CompiledMemberReference,
): number {
	const key = nextCoreVariable(fn);
	cursor.block.emitter.emit({
		type: "toPropertyKey",
		registers: [key, member.object, member.key],
	});
	return key;
}

function compileMemberStore(
	cursor: CoreFrontendCursor,
	member: CompiledMemberReference,
	value: number,
): void {
	cursor.block.emitter.emit(
		member.receiver === undefined
			? { type: "storeProperty", registers: [member.object, member.key, value] }
			: {
					type: "storeSuperProperty",
					registers: [member.object, member.key, value, member.receiver],
				},
	);
}

function compileMemberObjectAndKey(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	cursor: CoreFrontendCursor,
	memberExpression: ESTree.MemberExpression,
): CompiledMemberReference {
	retainHostMember(program, fn, memberExpression);
	let object = -1;
	let receiver: number | undefined;
	if (memberExpression.object.type === "Super") {
		// SuperProperty evaluation obtains the this binding before evaluating a
		// computed key. Keep it in the reference so reads and later writes use the
		// same receiver even if evaluation invokes arbitrary code.
		const lexicalThisBinding = fn.semanticFile.nodeToBinding.get(memberExpression.object);
		if (fn.classContext?.superThisStateBinding) {
			receiver = loadSharedSuperThis(program, fn, cursor, true);
		} else if (lexicalThisBinding?.implicit === "this") {
			receiver = loadRegisterFromLocation(
				fn,
				cursor.block,
				getOrCreateBindingLocation(program, fn, lexicalThisBinding),
			);
		} else {
			receiver = nextCoreVariable(fn);
			cursor.block.emitter.emit({ type: "loadThis", registers: [receiver] });
		}
	} else {
		object = compileExpression(program, fn, cursor, memberExpression.object);
	}

	const key = memberExpression.computed
		? compileExpression(program, fn, cursor, memberExpression.property)
		: memberExpression.property.type === "Identifier"
			? compileStaticString(program, fn, cursor, memberExpression.property.name)
			: -1;
	if (memberExpression.object.type === "Super") {
		object = compileSuperObject(program, fn, cursor);
		if (object === -1) {
			return { object: -1, key: -1, receiver };
		}
	}

	return {
		object,
		key,
		receiver,
		namespaceExport: namespaceMemberExport(program, fn, memberExpression),
	};
}

/**
 * The exporter binding a static `namespace.name` read resolves to. A module
 * namespace object's property is a live view of that binding, so reading the binding
 * with its own TDZ guard is the same read without the exotic object's lookup. Callers
 * still evaluate the namespace binding and keep it as a call's receiver.
 */
function namespaceMemberExport(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	member: ESTree.MemberExpression,
): Binding | undefined {
	if (
		program.namespaceMembers.size === 0 ||
		member.object.type !== "Identifier" ||
		fn.semanticFile.withDynamicNodes.has(member.object)
	)
		return undefined;
	const binding = fn.semanticFile.nodeToBinding.get(member.object);
	const exports =
		binding === undefined ? undefined : program.namespaceMembers.get(binding);
	if (exports === undefined) return undefined;
	const name =
		!member.computed && member.property.type === "Identifier"
			? member.property.name
			: member.property.type === "Literal" && typeof member.property.value === "string"
				? member.property.value
				: undefined;
	const exporter = name === undefined ? undefined : exports.get(name);
	if (exporter === undefined) return undefined;
	// The namespace object only exposes exports that live in global slots.
	return getOrCreateBindingLocation(program, fn, exporter).type === "global"
		? exporter
		: undefined;
}

/**
 * Resolve the super lookup object: the parent prototype in instance members,
 * the parent itself in static ones.
 */
function compileSuperObject(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	cursor: CoreFrontendCursor,
): number {
	const classContext = fn.classContext;
	if (!classContext) {
		return -1;
	}

	if (classContext.homeObjectBinding) {
		const location = getOrCreateBindingLocation(
			program,
			fn,
			classContext.homeObjectBinding,
		);
		const home = loadRegisterFromLocation(fn, cursor.block, location);
		return loadPrototypeOf(fn, cursor, home);
	}

	if (classContext.classBinding) {
		// Class methods resolve through their live [[HomeObject]] rather than the
		// originally evaluated heritage value.
		const location = getOrCreateBindingLocation(program, fn, classContext.classBinding);
		let home = loadRegisterFromLocation(fn, cursor.block, location);

		if (!classContext.isStatic) {
			const prototypeKey = compileStaticString(program, fn, cursor, "prototype");
			const prototype = nextCoreVariable(fn);
			cursor.block.emitter.emit({
				type: "loadProperty",
				registers: [prototype, home, prototypeKey],
			});
			home = prototype;
		}

		const object = nextCoreVariable(fn);
		cursor.block.emitter.emit({
			type: "loadPrototype",
			registers: [object, home],
		});

		return object;
	}

	if (!classContext.superBinding) {
		return -1;
	}

	const location = getOrCreateBindingLocation(program, fn, classContext.superBinding);
	const parent = loadRegisterFromLocation(fn, cursor.block, location);
	if (classContext.isStatic) {
		return parent;
	}

	const prototypeKey = compileStaticString(program, fn, cursor, "prototype");
	const object = nextCoreVariable(fn);
	cursor.block.emitter.emit({
		type: "loadProperty",
		registers: [object, parent, prototypeKey],
	});

	return object;
}

function compilePropertyNameValue(
	fn: CoreFrontendFunction,
	cursor: CoreFrontendCursor,
	key: number,
): number {
	const coercible = nextCoreVariable(fn);
	cursor.block.emitter.emit({
		type: "createBoolean",
		registers: [coercible],
		value: true,
	});
	const propertyKey = nextCoreVariable(fn);
	cursor.block.emitter.emit({
		type: "toPropertyKey",
		registers: [propertyKey, coercible, key],
	});
	return propertyKey;
}

function compilePropertyKey(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	cursor: CoreFrontendCursor,
	property: ESTree.Property,
) {
	if (property.computed) {
		return compileExpression(program, fn, cursor, property.key);
	}

	if (property.key.type === "Identifier") {
		return compileStaticString(program, fn, cursor, property.key.name);
	}

	if (property.key.type === "Literal") {
		return compileLiteral(program, fn, cursor, property.key);
	}

	return -1;
}

function compileStaticString(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	cursor: CoreFrontendCursor,
	value: string,
) {
	const destination = nextCoreVariable(fn);
	cursor.block.emitter.emit({
		type: "createString",
		registers: [destination],
		stringIndex: getOrCreateStringConstant(program, value),
	});

	return destination;
}

function compileTrailingSpreadArguments(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	cursor: CoreFrontendCursor,
	args: Array<ESTree.Expression | ESTree.SpreadElement>,
): [number, ...Array<number>] | undefined {
	const last = args.at(-1);
	const prefixArgs = args.slice(0, -1);
	if (
		last?.type !== "SpreadElement" ||
		!prefixArgs.every((arg): arg is ESTree.Expression => arg.type !== "SpreadElement")
	)
		return undefined;
	const prefix = prefixArgs.map((arg) => compileExpression(program, fn, cursor, arg));
	const iterable = compileExpression(program, fn, cursor, last.argument);
	return [iterable, ...prefix];
}

function compileSpreadArgumentsArray(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	cursor: CoreFrontendCursor,
	args: Array<ESTree.Expression | ESTree.SpreadElement>,
): number {
	const array = nextCoreVariable(fn);
	cursor.block.emitter.emit({
		type: "createArray",
		registers: [array],
		length: 0,
	});
	const index = compileNumberLiteral(fn, cursor, 0);
	const one = compileNumberLiteral(fn, cursor, 1);

	for (const arg of args) {
		if (arg.type === "SpreadElement") {
			const source = compileExpression(program, fn, cursor, arg.argument);
			const iteratorRegister = nextCoreVariable(fn);
			const nextRegister = nextCoreVariable(fn);
			cursor.block.emitter.emit({
				type: "getIterator",
				registers: [iteratorRegister, nextRegister, source],
			});
			compileIteratorDrainInto(
				fn,
				cursor,
				array,
				index,
				one,
				iteratorRegister,
				nextRegister,
			);
			continue;
		}

		const value = compileExpression(program, fn, cursor, arg);
		cursor.block.emitter.emit({
			type: "defineProperty",
			registers: [array, index, value],
			enumerable: true,
		});
		cursor.block.emitter.emit({
			type: "binary",
			registers: [index, index, one],
			operator: "+",
		});
	}

	return array;
}

function scopePathHasWith(scope: Scope | null | undefined): boolean {
	for (let current = scope; current; current = current.parent)
		if (current.dynamic) return true;
	return false;
}

function directEvalFixedVariableBindings(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	callNode: ESTree.Node,
): Array<Binding> {
	const callScope = fn.semanticFile.nodeToScope.get(callNode);
	const variableScope = directEvalVariableScope(callScope);
	if (!variableScope) return [];
	const node = variableScope.node;
	if (
		(node.type === "FunctionDeclaration" ||
			node.type === "FunctionExpression" ||
			node.type === "ArrowFunctionExpression") &&
		hasParameterExpressions(node)
	)
		return [];
	const bindings = new Map<string, Binding>();
	for (let scope = callScope; scope; scope = scope.parent ?? undefined) {
		for (const binding of scope.bindings) {
			if (
				binding.kind === "var" &&
				!binding.undeclared &&
				!binding.immutableSelfReference &&
				!isDirectEvalVarBindingValue(program, fn, binding) &&
				!bindings.has(binding.name)
			) {
				bindings.set(binding.name, binding);
			}
		}
		if (scope === variableScope) break;
	}
	return [...bindings.values()];
}

function inheritedContextForDirectEval(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	callNode: ESTree.CallExpression,
): DirectEvalContext {
	const classContext = fn.classContext;
	const allowSuperProperty = Boolean(
		classContext?.homeObjectBinding ||
		classContext?.classBinding ||
		classContext?.superBinding,
	);
	const allowSuperCall = Boolean(
		!fn.inFieldInitializer &&
		classContext?.superBinding &&
		classContext.superThisStateBinding &&
		classContext.superNewTargetBinding,
	);
	const privateNames: Array<DirectEvalPrivateNameContext> = [];
	for (const [name, entry] of classContext?.privateNames ?? []) {
		let flags = entry.static ? DIRECT_EVAL_PRIVATE_STATIC : 0;
		if (entry.fieldBinding) flags |= DIRECT_EVAL_PRIVATE_FIELD;
		if (entry.methodBinding) flags |= DIRECT_EVAL_PRIVATE_METHOD;
		if (entry.getBinding) flags |= DIRECT_EVAL_PRIVATE_GETTER;
		if (entry.setBinding) flags |= DIRECT_EVAL_PRIVATE_SETTER;
		privateNames.push({ name, flags });
	}

	const callScope = fn.semanticFile.nodeToScope.get(callNode);
	let unit: Scope | null | undefined = callScope;
	while (unit && !FUNCTION_UNIT_NODE_TYPES.has(unit.node.type)) unit = unit.parent;
	const varConflictNames = new Set(
		program.evalDirect && unit?.node.type === "Program"
			? program.directEvalContext.varConflictNames
			: [],
	);
	const varEnvironmentNames = new Set(
		program.evalDirect && unit?.node.type === "Program"
			? program.directEvalContext.varEnvironmentNames
			: [],
	);
	for (const binding of directEvalFixedVariableBindings(program, fn, callNode)) {
		varEnvironmentNames.add(binding.name);
	}
	if (
		fn.inParameterExpression &&
		unit &&
		(unit.node.type === "FunctionDeclaration" ||
			unit.node.type === "FunctionExpression" ||
			unit.node.type === "ArrowFunctionExpression")
	) {
		for (const binding of unit.bindings) {
			if (!binding.undeclared && binding.kind === "var") {
				varConflictNames.add(binding.name);
			}
		}
	}

	let lexicalScope = callScope;
	while (lexicalScope) {
		const includeUnit =
			lexicalScope !== unit ||
			unit?.node.type === "Program" ||
			unit?.node.type === "StaticBlock" ||
			unit?.node.type === "PropertyDefinition";
		if (includeUnit && !lexicalScope.dynamic) {
			for (const binding of lexicalScope.bindings) {
				const simpleCatchParameter =
					lexicalScope.node.type === "CatchClause" &&
					lexicalScope.node.param?.type === "Identifier" &&
					binding.declarationNode === lexicalScope.node.param;
				if (
					binding.kind !== "var" &&
					!binding.undeclared &&
					binding.implicit === undefined &&
					!simpleCatchParameter
				) {
					varConflictNames.add(binding.name);
				}
			}
		}
		if (lexicalScope === directEvalVariableScope(callScope)) break;
		lexicalScope = lexicalScope.parent ?? undefined;
	}
	let allowNewTarget = false;
	if (unit?.node.type === "Program") {
		allowNewTarget = program.evalDirect && program.directEvalContext.allowNewTarget;
	} else if (unit?.node.type === "ArrowFunctionExpression") {
		let owner = unit.parent;
		while (
			owner &&
			(owner.node.type === "ArrowFunctionExpression" ||
				!FUNCTION_UNIT_NODE_TYPES.has(owner.node.type))
		) {
			owner = owner.parent;
		}
		allowNewTarget =
			owner?.node.type === "Program"
				? program.evalDirect && program.directEvalContext.allowNewTarget
				: owner !== null && owner !== undefined;
	} else {
		allowNewTarget = unit !== null && unit !== undefined;
	}

	return {
		allowSuperProperty,
		allowSuperCall,
		hasInstanceInitializer: Boolean(classContext?.instanceInitializerBinding),
		allowNewTarget,
		privateNames,
		varConflictNames: [...varConflictNames],
		varEnvironmentNames: [...varEnvironmentNames],
		varEnvironmentIsGlobal:
			unit?.node.type === "Program" &&
			(program.evalDirect
				? program.directEvalContext.varEnvironmentIsGlobal
				: fn.semanticFile.type === "script" && !fn.semanticFile.commonjs),
		...((program.evalDirect && program.directEvalContext.hasWithEnvironments) ||
		scopePathHasWith(callScope)
			? { hasWithEnvironments: true as const }
			: {}),
	};
}

function storeDirectEvalScopeValue(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	cursor: CoreFrontendCursor,
	scopeObject: number,
	keyName: string,
	value: number,
): void {
	const key = compileStaticString(program, fn, cursor, keyName);
	cursor.block.emitter.emit({
		type: "storeProperty",
		registers: [scopeObject, key, value],
	});
}

function loadDirectEvalHomeObject(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	cursor: CoreFrontendCursor,
): number {
	const classContext = fn.classContext;
	if (classContext?.homeObjectBinding) {
		return loadCapturedBinding(program, fn, cursor, classContext.homeObjectBinding);
	}
	if (!classContext?.classBinding) return -1;
	const constructor = loadCapturedBinding(program, fn, cursor, classContext.classBinding);
	if (classContext.isStatic) return constructor;
	const prototypeKey = compileStaticString(program, fn, cursor, "prototype");
	const prototype = nextCoreVariable(fn);
	cursor.block.emitter.emit({
		type: "loadProperty",
		registers: [prototype, constructor, prototypeKey],
	});
	return prototype;
}

function marshalDirectEvalInheritedContext(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	cursor: CoreFrontendCursor,
	scopeObject: number,
	context: DirectEvalContext,
): void {
	if (context.allowSuperProperty) {
		const home = loadDirectEvalHomeObject(program, fn, cursor);
		if (home >= 0) {
			storeDirectEvalScopeValue(
				program,
				fn,
				cursor,
				scopeObject,
				directEvalHomeScopeKey(),
				home,
			);
		}
	}
	if (context.allowSuperCall) {
		const classContext = fn.classContext;
		const inheritedValues: Array<[string, Binding | undefined]> = [
			[directEvalSuperConstructorScopeKey(), classContext?.superBinding],
			[directEvalSuperThisStateScopeKey(), classContext?.superThisStateBinding],
			[directEvalSuperNewTargetScopeKey(), classContext?.superNewTargetBinding],
			[directEvalInstanceInitializerScopeKey(), classContext?.instanceInitializerBinding],
		];
		for (const [key, binding] of inheritedValues) {
			if (!binding) continue;
			storeDirectEvalScopeValue(
				program,
				fn,
				cursor,
				scopeObject,
				key,
				loadCapturedBinding(program, fn, cursor, binding),
			);
		}
	}

	for (let index = 0; index < context.privateNames.length; index++) {
		const inheritedName = context.privateNames[index]!;
		const entry = fn.classContext?.privateNames?.get(inheritedName.name);
		if (!entry) continue;
		const slots: Array<[DirectEvalPrivateSlot, Binding | undefined]> = [
			["brand", entry.brandBinding],
			["field", entry.fieldBinding],
			["method", entry.methodBinding],
			["get", entry.getBinding],
			["set", entry.setBinding],
		];
		for (const [slot, binding] of slots) {
			if (!binding) continue;
			storeDirectEvalScopeValue(
				program,
				fn,
				cursor,
				scopeObject,
				directEvalPrivateScopeKey(index, slot),
				loadCapturedBinding(program, fn, cursor, binding),
			);
		}
	}
}

function prepareDirectEvalBodyScope(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	node:
		| ESTree.FunctionDeclaration
		| ESTree.FunctionExpression
		| ESTree.ArrowFunctionExpression,
): void {
	if (node.body?.type !== "BlockStatement" || !hasParameterExpressions(node)) return;
	const scope = fn.semanticFile.nodeToScope.get(node.body);
	if (scope && fn.semanticFile.directEvalVariableEnvironments.has(scope.node)) {
		ensureDirectEvalVariableRecord(program, fn, scope);
	}
}

function ensureDirectEvalVariableRecord(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	scope: Scope,
): number {
	const scopes = (fn.directEvalPersistentScopes ??= new Map<Scope, number>());
	const existing = scopes.get(scope);
	if (existing !== undefined) return existing;
	const object = nextCoreVariable(fn);
	const nullPrototype = nextCoreVariable(fn);
	const identity = {
		functionIndex: fn.functionIndex,
		scopeIndex: fn.semanticFile.scopes.indexOf(scope),
	};
	scopes.set(scope, object);
	program.persistentScopeOwners.set(scope, identity);
	const instructions: Array<CompilerInstruction> = [
		{ type: "createObject", registers: [object] },
		{ type: "createNull", registers: [nullPrototype] },
		{ type: "setPrototype", registers: [object, nullPrototype], literal: false },
		{ type: "withEnter", registers: [object], ...identity, recordKind: 2 },
	];
	if (scope.node.type === "BlockStatement" && fn.bodyPrologueCursor) {
		fn.bodyPrologueCursor.block.emitter.emit(...instructions);
	} else {
		emitCoreEntryInstructions(fn, ...instructions);
	}
	return object;
}

function ensureDirectEvalPersistentScope(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	cursor: CoreFrontendCursor,
	callNode: ESTree.CallExpression,
): number {
	const scope = directEvalVariableScope(fn.semanticFile.nodeToScope.get(callNode));
	if (!scope) throw new Error("Missing eval variable environment");
	if (
		program.evalDirect &&
		scope.node.type === "Program" &&
		program.directEvalPersistentScopeBinding
	) {
		return loadCapturedBinding(
			program,
			fn,
			cursor,
			program.directEvalPersistentScopeBinding,
		);
	}
	return ensureDirectEvalVariableRecord(program, fn, scope);
}

/** Share live declarative bindings and the activation's deletable eval-variable record. */
function compileDirectEval(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	cursor: CoreFrontendCursor,
	callExpression: ESTree.CallExpression,
): number {
	// The callee is read and every argument evaluated before PerformEval, which
	// runs only while `eval` still is %eval%; otherwise this is an ordinary call.
	const reference =
		callExpression.callee.type === "Identifier" &&
		identifierUsesDynamicEnvironment(program, fn, callExpression.callee)
			? compileWithDynamicCallee(program, fn, cursor, callExpression.callee)
			: {
					callee: compileExpression(program, fn, cursor, callExpression.callee),
					thisRegister: compileUndefined(fn, cursor),
				};
	const evalFunction = reference.callee;
	const spread = callExpression.arguments.some((arg) => arg.type === "SpreadElement");
	const argumentsArray = spread
		? compileSpreadArgumentsArray(program, fn, cursor, callExpression.arguments)
		: undefined;
	const args = spread
		? []
		: callExpression.arguments.map((arg) => compileExpression(program, fn, cursor, arg));
	const intrinsicEval = nextCoreVariable(fn);
	const isIntrinsicEval = nextCoreVariable(fn);
	cursor.block.emitter.emit(
		{ type: "loadIntrinsic", registers: [intrinsicEval], intrinsic: "eval" },
		{
			type: "binary",
			registers: [isIntrinsicEval, evalFunction, intrinsicEval],
			operator: "===",
		},
	);
	const result = nextCoreVariable(fn);
	const directJump: Extract<CompilerInstruction, { type: "jumpIf" }> = {
		type: "jumpIf",
		registers: [isIntrinsicEval],
		blocks: [-1],
	};
	const ordinaryJump: Extract<CompilerInstruction, { type: "jump" }> = {
		type: "jump",
		blocks: [-1],
	};
	cursor.block.emitter.emit(directJump, ordinaryJump);

	ordinaryJump.blocks[0] = fn.blocks.push({ emitter: unboundCoreEmitter }) - 1;
	cursor.block = fn.blocks[ordinaryJump.blocks[0]]!;
	const ordinaryThis = reference.thisRegister;
	emitSourceCall(
		program,
		fn,
		cursor,
		callExpression,
		argumentsArray === undefined
			? { type: "call", registers: [result, evalFunction, ordinaryThis, ...args] }
			: {
					type: "callSpread",
					registers: [result, evalFunction, ordinaryThis, argumentsArray],
				},
	);
	const ordinaryJoin: Extract<CompilerInstruction, { type: "jump" }> = {
		type: "jump",
		blocks: [-1],
	};
	cursor.block.emitter.emit(ordinaryJoin);

	directJump.blocks[0] = fn.blocks.push({ emitter: unboundCoreEmitter }) - 1;
	cursor.block = fn.blocks[directJump.blocks[0]]!;
	let source: number;
	if (argumentsArray !== undefined) {
		source = nextCoreVariable(fn);
		const first = compileNumberLiteral(fn, cursor, 0);
		cursor.block.emitter.emit({
			type: "loadProperty",
			registers: [source, argumentsArray, first],
		});
	} else {
		source = args[0]!;
	}
	const directResult = compileDirectEvalCall(program, fn, cursor, callExpression, source);
	cursor.block.emitter.emit({ type: "move", registers: [result, directResult] });
	const directJoin: Extract<CompilerInstruction, { type: "jump" }> = {
		type: "jump",
		blocks: [-1],
	};
	cursor.block.emitter.emit(directJoin);

	const joinIdx = fn.blocks.push({ emitter: unboundCoreEmitter }) - 1;
	ordinaryJoin.blocks[0] = joinIdx;
	directJoin.blocks[0] = joinIdx;
	cursor.block = fn.blocks[joinIdx]!;
	return result;
}

function directEvalBindingAccessor(
	program: CoreFrontendContext,
	caller: CoreFrontendFunction,
	binding: Binding,
	location: BindingLocation,
	kind: "get" | "set",
): number {
	let accessors = program.directEvalBindingAccessors.get(binding);
	const cached = accessors?.[kind];
	if (cached !== undefined) return cached;
	if (location.type === "local")
		throw new Error("Eval accessor requires shared binding storage");
	const parameterCount = kind === "set" ? 1 : 0;
	const accessor: CoreFrontendFunction = {
		semanticFile: caller.semanticFile,
		functionIndex: program.nextFunctionIndex,
		nameStringIndex: getOrCreateStringConstant(program, `${kind} ${binding.name}`),
		blocks: [],
		hasPrototype: false,
		strict: true,
		parameterCount,
		length: parameterCount,
		nextCoreVariable: parameterCount,
		nextLocalIndex: 0,
		nextCapturedIndex: 0,
		directEvalBridge: true,
	};
	registerCoreFunction(program, accessor);
	// Direct eval can reach the binding by name, so no record names its storage.
	program.recordLowering?.functions.set(accessor.functionIndex, {
		status: "unknown",
		reason: "dynamic-scope",
	});
	const block: CoreFrontendBlock = { emitter: unboundCoreEmitter };
	accessor.blocks.push(block);
	const value = loadRegisterFromLocation(accessor, block, location);
	// Creating the eval environment must not read an uninitialized binding.
	// Each later access checks TDZ before returning a value or rejecting a write.
	block.emitter.emit({
		type: "throwIfTdz",
		registers: [value],
		nameStringIndex: getOrCreateStringConstant(program, binding.name),
	});
	if (kind === "get") {
		emitReturn(program, accessor, block, value);
	} else if (binding.kind === "const") {
		emitThrowError(
			program,
			accessor,
			{ block },
			"TypeError",
			"Assignment to constant variable.",
		);
	} else {
		storeRegisterAtLocation(block, location, 0);
		emitReturn(program, accessor, block, compileUndefined(accessor, { block }));
	}
	endFunction(program, accessor);
	if (accessors === undefined) {
		accessors = {};
		program.directEvalBindingAccessors.set(binding, accessors);
	}
	accessors[kind] = accessor.functionIndex;
	return accessor.functionIndex;
}

/** PerformEval shares caller storage so writes and escaped closures stay live. */
function createDirectEvalObject(
	fn: CoreFrontendFunction,
	cursor: CoreFrontendCursor,
): number {
	const object = nextCoreVariable(fn),
		prototype = nextCoreVariable(fn);
	cursor.block.emitter.emit(
		{ type: "createObject", registers: [object] },
		{ type: "createNull", registers: [prototype] },
		{ type: "setPrototype", registers: [object, prototype], literal: false },
	);
	return object;
}

function createDirectEvalBridge(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	cursor: CoreFrontendCursor,
	bindings: ReadonlyArray<Binding>,
): number {
	const object = createDirectEvalObject(fn, cursor);
	for (const binding of bindings) {
		const key = compileStaticString(program, fn, cursor, binding.name);
		const exporter = program.importBindingTargets.get(binding);
		const location = getOrCreateBindingLocation(program, fn, exporter ?? binding);
		const kinds: Array<"get" | "set"> =
			exporter || binding.immutableSelfReference ? ["get"] : ["get", "set"];
		for (const kind of kinds) {
			const accessor = nextCoreVariable(fn);
			cursor.block.emitter.emit(
				{
					type: "createFunction",
					registers: [accessor],
					functionIndex: directEvalBindingAccessor(program, fn, binding, location, kind),
				},
				{
					type: "defineAccessor",
					registers: [object, key, accessor],
					kind,
					enumerable: true,
				},
			);
		}
	}
	return object;
}

function loadDirectEvalContextValue(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	cursor: CoreFrontendCursor,
	keyName: string,
): number {
	if (!program.directEvalContextObjectBinding) return compileUndefined(fn, cursor);
	const object = loadCapturedBinding(
		program,
		fn,
		cursor,
		program.directEvalContextObjectBinding,
	);
	const key = compileStaticString(program, fn, cursor, keyName);
	const value = nextCoreVariable(fn);
	cursor.block.emitter.emit({ type: "loadProperty", registers: [value, object, key] });
	return value;
}

function buildDirectEvalRecords(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	cursor: CoreFrontendCursor,
	callNode: ESTree.CallExpression,
): { head: number; variableTargets: number } {
	const groups: Array<{ kind: 0 | 1 | 2; object: number }> = [];
	const seen = new Set<string>();
	const bridges = new Map<Binding, number>();
	let head = program.evalDirect
		? loadDirectEvalContextValue(program, fn, cursor, directEvalRecordsKey())
		: compileUndefined(fn, cursor);
	const addBridge = (bindings: Array<Binding>): void => {
		if (!bindings.length) return;
		const object = createDirectEvalBridge(program, fn, cursor, bindings);
		for (const binding of bindings) bridges.set(binding, object);
		groups.push({ kind: 1, object });
	};
	const capture = (
		identity: { functionIndex: number; scopeIndex: number },
		kind: 0 | 2,
	): void => {
		const object = nextCoreVariable(fn);
		cursor.block.emitter.emit({
			type: "withCaptureObject",
			registers: [object],
			...identity,
			recordKind: kind,
		});
		groups.push({ kind, object });
	};
	let scope = fn.semanticFile.nodeToScope.get(callNode);
	while (scope) {
		if (scope.dynamic) {
			const identity = program.withEntries.get(scope);
			if (!identity) throw new Error("Missing with entry identity");
			capture(identity, 0);
		} else {
			const bindings = scope.bindings.filter((binding) => {
				if (
					binding.undeclared ||
					(binding.implicit && binding.implicit !== "arguments") ||
					seen.has(binding.name) ||
					isDirectEvalVarBindingValue(program, fn, binding) ||
					isScriptGlobalProperty(program, fn.semanticFile, binding)
				)
					return false;
				seen.add(binding.name);
				return true;
			});
			const self = bindings.filter((binding) => binding.immutableSelfReference);
			const variables = bindings.filter(
				(binding) => binding.kind === "var" && !binding.immutableSelfReference,
			);
			const lexical = bindings.filter(
				(binding) => binding.kind !== "var" && !binding.immutableSelfReference,
			);
			addBridge(lexical);
			const node = scope.node;
			const parameterScope =
				(node.type === "FunctionDeclaration" ||
					node.type === "FunctionExpression" ||
					node.type === "ArrowFunctionExpression") &&
				hasParameterExpressions(node);
			if (parameterScope) addBridge(variables);
			const persistent = program.persistentScopeOwners.get(scope);
			if (persistent) capture(persistent, 2);
			if (!parameterScope) addBridge(variables);
			addBridge(self);
		}
		scope = scope.parent ?? undefined;
	}
	for (let index = groups.length - 1; index >= 0; index--) {
		const group = groups[index]!;
		const kind = compileNumberLiteral(fn, cursor, group.kind);
		const record = nextCoreVariable(fn);
		cursor.block.emitter.emit({ type: "createArray", registers: [record], length: 3 });
		for (const [index, value] of [kind, group.object, head].entries()) {
			const key = compileNumberLiteral(fn, cursor, index);
			cursor.block.emitter.emit({
				type: "defineProperty",
				registers: [record, key, value],
				enumerable: true,
			});
		}
		head = record;
	}
	const variableScope = directEvalVariableScope(
		fn.semanticFile.nodeToScope.get(callNode),
	);
	const inherited = program.evalDirect && variableScope?.node.type === "Program";
	const variableTargets = inherited
		? loadDirectEvalContextValue(program, fn, cursor, directEvalVariableScopeKey())
		: createDirectEvalObject(fn, cursor);
	if (!inherited) {
		for (const binding of directEvalFixedVariableBindings(program, fn, callNode)) {
			const bridge = bridges.get(binding);
			if (bridge !== undefined)
				storeDirectEvalScopeValue(
					program,
					fn,
					cursor,
					variableTargets,
					binding.name,
					bridge,
				);
		}
	}
	return { head, variableTargets };
}

function compileDirectEvalCall(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	cursor: CoreFrontendCursor,
	callExpression: ESTree.CallExpression,
	source: number,
): number {
	const inheritedContext = inheritedContextForDirectEval(program, fn, callExpression);
	const persistentScope =
		!inheritedContext.varEnvironmentIsGlobal && isSloppyFunction(fn)
			? ensureDirectEvalPersistentScope(program, fn, cursor, callExpression)
			: undefined;

	const records = buildDirectEvalRecords(program, fn, cursor, callExpression);
	const scopeObject = createDirectEvalObject(fn, cursor);
	storeDirectEvalScopeValue(
		program,
		fn,
		cursor,
		scopeObject,
		directEvalRecordsKey(),
		records.head,
	);
	storeDirectEvalScopeValue(
		program,
		fn,
		cursor,
		scopeObject,
		directEvalVariableScopeKey(),
		records.variableTargets,
	);
	storeDirectEvalScopeValue(
		program,
		fn,
		cursor,
		scopeObject,
		directEvalPersistentScopeKey(),
		persistentScope ?? compileUndefined(fn, cursor),
	);
	marshalDirectEvalInheritedContext(program, fn, cursor, scopeObject, inheritedContext);

	const callee = nextCoreVariable(fn);
	cursor.block.emitter.emit({
		type: "loadIntrinsic",
		registers: [callee],
		intrinsic: "__directEval",
	});
	const thisRegister = compileUndefined(fn, cursor);
	// Direct eval inherits the caller's strictness — pass it so the eval'd code's
	// strict/sloppy semantics are correct (a "use strict" prologue still promotes).
	const callerStrict = nextCoreVariable(fn);
	cursor.block.emitter.emit({
		type: "createBoolean",
		registers: [callerStrict],
		value: !isSloppyFunction(fn),
	});
	// Direct eval inherits the caller's this/new.target (GetThisEnvironment /
	// GetNewTarget resolve against the calling context). Pass them explicitly so
	// a compiled caller — which has no interpreter frame to read — threads them.
	// Match ThisExpression: top-level `this` in a script is globalThis and in an ES
	// module undefined; inside any function, a CommonJS wrapper included, it is the
	// frame's `this`.
	let callerThis: number;
	const lexicalThisBinding = fn.semanticFile.directEvalThisBindings.get(callExpression);
	if (fn.classContext?.superThisStateBinding) {
		callerThis = loadSharedSuperThis(program, fn, cursor, false);
	} else if (lexicalThisBinding) {
		callerThis = loadRegisterFromLocation(
			fn,
			cursor.block,
			getOrCreateBindingLocation(program, fn, lexicalThisBinding),
		);
	} else {
		let owner: Scope | null | undefined = fn.semanticFile.nodeToScope.get(callExpression);
		while (owner && !FUNCTION_UNIT_NODE_TYPES.has(owner.node.type)) owner = owner.parent;
		while (owner?.node.type === "ArrowFunctionExpression") {
			owner = owner.parent;
			while (owner && !FUNCTION_UNIT_NODE_TYPES.has(owner.node.type))
				owner = owner.parent;
		}
		callerThis = nextCoreVariable(fn);
		if (
			owner?.node.type === "Program" &&
			fn.semanticFile.type === "script" &&
			!fn.semanticFile.commonjs &&
			!program.evalDirect
		) {
			cursor.block.emitter.emit({
				type: "loadIntrinsic",
				registers: [callerThis],
				intrinsic: "globalThis",
			});
		} else if (
			owner?.node.type === "Program" &&
			!fn.semanticFile.commonjs &&
			!program.evalDirect
		) {
			cursor.block.emitter.emit({
				type: "createUndefined",
				registers: [callerThis],
			});
		} else {
			cursor.block.emitter.emit({ type: "loadThis", registers: [callerThis] });
		}
	}

	let callerNewTarget: number;
	const lexicalNewTargetBinding =
		fn.semanticFile.directEvalNewTargetBindings.get(callExpression);
	if (fn.classContext?.superNewTargetBinding) {
		callerNewTarget = loadRegisterFromLocation(
			fn,
			cursor.block,
			getOrCreateBindingLocation(program, fn, fn.classContext.superNewTargetBinding),
		);
	} else if (lexicalNewTargetBinding) {
		callerNewTarget = loadRegisterFromLocation(
			fn,
			cursor.block,
			getOrCreateBindingLocation(program, fn, lexicalNewTargetBinding),
		);
	} else if (fn.inFieldInitializer || !inheritedContext.allowNewTarget) {
		callerNewTarget = compileUndefined(fn, cursor);
	} else {
		callerNewTarget = nextCoreVariable(fn);
		cursor.block.emitter.emit({
			type: "loadNewTarget",
			registers: [callerNewTarget],
		});
	}

	// A field-initializer eval inherits the "no arguments" context: `arguments`
	// in the eval'd code is a SyntaxError. Pass the flag so the eval compile
	// applies the early error.
	const inFieldInitializer = nextCoreVariable(fn);
	cursor.block.emitter.emit({
		type: "createBoolean",
		registers: [inFieldInitializer],
		value: fn.inFieldInitializer ?? false,
	});
	const inheritedContextRegister = compileStaticString(
		program,
		fn,
		cursor,
		encodeDirectEvalContext(inheritedContext),
	);
	const result = nextCoreVariable(fn);
	cursor.block.emitter.emit({
		type: "call",
		registers: [
			result,
			callee,
			thisRegister,
			source,
			scopeObject,
			records.head,
			callerStrict,
			callerThis,
			callerNewTarget,
			inFieldInitializer,
			inheritedContextRegister,
		],
	});

	return result;
}

function compileImportExpression(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	cursor: CoreFrontendCursor,
	source: ESTree.Expression,
	options?: ESTree.Expression | null,
	phase?: string | null,
): number {
	const targetPath = dynamicImportTargetPath(program, fn, source, options);
	const specifier = compileExpression(program, fn, cursor, source);
	const optionsRegister = options
		? compileExpression(program, fn, cursor, options)
		: compileUndefined(fn, cursor);
	if (phase === "source") {
		// Every module this program can load is a source text module, so after the
		// specifier and options are checked the import rejects as GetModuleSource does.
		return emitDynamicImportCall(program, fn, cursor, specifier, optionsRegister, {
			failure: new SyntaxDiagnostic(
				"resolution",
				"Source text modules have no module source for a source-phase import",
			),
		});
	}
	if (targetPath) {
		return emitDynamicImportCall(program, fn, cursor, specifier, optionsRegister, {
			path: targetPath,
		});
	}
	if (source.type === "Literal") {
		return emitDynamicImportCall(program, fn, cursor, specifier, optionsRegister);
	}

	return emitDynamicImportCall(
		program,
		fn,
		cursor,
		specifier,
		optionsRegister,
		{},
		dynamicImportCandidates(program, fn),
	);
}

interface DynamicImportCandidate {
	specifier: string;
	/** How `specifier` names the target: as written, or as its path or URL. */
	form: "source" | "path" | "url";
	targetPath: string;
}

function dynamicImportCandidates(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
): Array<DynamicImportCandidate> {
	const record = program.semantic.graph?.modules.get(fn.semanticFile.path);
	const files = program.filesByPath;
	const candidates = new Map<string, DynamicImportCandidate>();
	for (const targetPath of program.semantic.graph?.dynamicImportCandidates ?? []) {
		if (!files.has(targetPath) && !program.failedModules.has(targetPath)) continue;
		for (const [specifier, form] of [
			[targetPath, "path"],
			[moduleFileUrl(targetPath), "url"],
		] as const) {
			candidates.set(`${specifier}\0${targetPath}`, { specifier, form, targetPath });
		}
	}
	for (const dependency of record?.dependencies ?? []) {
		if (
			dependency.kind !== "dynamic" ||
			dependency.resolvedPath === null ||
			(!files.has(dependency.resolvedPath) &&
				!program.failedModules.has(dependency.resolvedPath))
		) {
			continue;
		}
		for (const [candidateSpecifier, form] of [
			[dependency.specifier, "source"],
			[dependency.resolvedPath, "path"],
		] as const) {
			if (candidateSpecifier === null) continue;
			const candidate = {
				specifier: candidateSpecifier,
				form,
				targetPath: dependency.resolvedPath,
			};
			candidates.set(`${candidateSpecifier}\0${dependency.resolvedPath}`, candidate);
		}
	}
	for (const id of program.semantic.graph?.sourceBuiltinProviders ?? []) {
		if (files.has(id))
			candidates.set(`${id}\0${id}`, { specifier: id, form: "source", targetPath: id });
	}
	return [...candidates.values()].sort(
		(left, right) =>
			left.specifier.localeCompare(right.specifier) ||
			left.targetPath.localeCompare(right.targetPath),
	);
}

function compileCjsDynamicInitializer(
	program: CoreFrontendContext,
	file: SemanticFile,
): number {
	const existing = program.cjsDynamicNamespaces.get(file.path);
	if (existing !== undefined) return existing.initializer;
	const names = [
		...new Set(["default", ...program.commonJsExportNames(file.path)]),
	].sort();
	const exports = names.map((name) => {
		const nameStringIndex = getOrCreateStringConstant(program, name);
		const slot = program.nextGlobalIndex++;
		if (program.recordLowering !== undefined)
			program.recordLowering.globals.set(
				slot,
				JSON.stringify([
					"compiler-slot",
					"commonjs-namespace-export",
					program.sourceOrigins!.moduleKey(file.path),
					name,
				]),
			);
		return { nameStringIndex, slot };
	});
	const fn: CoreFrontendFunction = {
		semanticFile: file,
		functionIndex: program.nextFunctionIndex,
		nameStringIndex: getOrCreateStringConstant(program, ""),
		blocks: [],
		parameterCount: 0,
		length: 0,
		nextCoreVariable: 0,
		nextLocalIndex: 0,
		nextCapturedIndex: 0,
	};
	registerCoreFunction(program, fn, file.ast, "commonjs-namespace");
	program.cjsDynamicNamespaces.set(file.path, { initializer: fn.functionIndex, exports });
	const block: CoreFrontendBlock = { emitter: unboundCoreEmitter };
	fn.blocks.push(block);
	const cursor = { block };
	const value = emitCjsModuleExports(program, fn, cursor, file.path);
	for (let index = 0; index < names.length; index++) {
		const member =
			names[index] === "default"
				? value
				: emitLoadProperty(program, fn, cursor, value, names[index]!);
		cursor.block.emitter.emit({
			type: "storeGlobal",
			registers: [member],
			index: exports[index]!.slot,
		});
	}
	endFunction(program, fn);
	return fn.functionIndex;
}

/**
 * The initializer of a module that failed to load or link throws its SyntaxError, so
 * `import()` rejects with it as with any evaluation error. It belongs to the importing
 * file: a module that does not parse has no semantic file of its own.
 */
function compileFailedModuleInitializer(
	program: CoreFrontendContext,
	importer: SemanticFile,
	modulePath: string,
	failure: SyntaxDiagnostic,
): number {
	const existing = program.failedModuleInitializers.get(modulePath);
	if (existing !== undefined) return existing;
	const fn: CoreFrontendFunction = {
		semanticFile: importer,
		functionIndex: program.nextFunctionIndex,
		nameStringIndex: getOrCreateStringConstant(program, ""),
		blocks: [],
		parameterCount: 0,
		length: 0,
		nextCoreVariable: 0,
		nextLocalIndex: 0,
		nextCapturedIndex: 0,
	};
	registerCoreFunction(program, fn);
	program.failedModuleInitializers.set(modulePath, fn.functionIndex);
	const block: CoreFrontendBlock = { emitter: unboundCoreEmitter };
	fn.blocks.push(block);
	emitThrowError(program, fn, { block }, "SyntaxError", failure.message);
	endFunction(program, fn);
	return fn.functionIndex;
}

function emitDynamicImportCall(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	cursor: CoreFrontendCursor,
	specifier: number,
	options: number,
	target: { path?: string; failure?: SyntaxDiagnostic } = {},
	candidates: ReadonlyArray<DynamicImportCandidate> = [],
): number {
	const emitTarget = (
		path: string | undefined,
		rejection?: SyntaxDiagnostic,
	): Array<number> => {
		const failure =
			rejection ?? (path === undefined ? undefined : program.failedModules.get(path));
		const targetFile =
			path && failure === undefined
				? program.semantic.files.find((file) => file.path === path)
				: undefined;
		const targetInitIndex =
			failure !== undefined
				? compileFailedModuleInitializer(program, fn.semanticFile, path ?? "", failure)
				: targetFile?.commonjs
					? compileCjsDynamicInitializer(program, targetFile)
					: targetFile
						? compileFileInit(program, targetFile)
						: -1;
		const namespaceExports = path ? program.moduleNamespaces.get(path) : undefined;
		const initFn =
			targetInitIndex >= 0 ? nextCoreVariable(fn) : compileUndefined(fn, cursor);
		if (targetInitIndex >= 0) {
			cursor.block.emitter.emit({
				type: "createFunction",
				registers: [initFn],
				functionIndex: targetInitIndex,
			});
		}
		let namespace: number;
		if (targetFile?.commonjs) {
			const descriptor = program.cjsDynamicNamespaces.get(targetFile.path)!;
			let cacheSlot = program.moduleNamespaceSlot.get(targetFile.path);
			if (cacheSlot === undefined) {
				cacheSlot = program.nextGlobalIndex++;
				program.moduleNamespaceSlot.set(targetFile.path, cacheSlot);
			}
			namespace = nextCoreVariable(fn);
			cursor.block.emitter.emit({
				type: "createModuleNamespace",
				registers: [namespace],
				cacheSlot,
				exports: descriptor.exports,
			});
		} else
			namespace = namespaceExports
				? emitNamespaceObjectRegister(program, fn, cursor.block, namespaceExports, path)
				: compileUndefined(fn, cursor);
		// A rejection without a module still needs module state: without a status cell
		// the runtime resolves with the namespace instead of running the initializer.
		const stateKey = path || (rejection === undefined ? undefined : "\0source-phase");
		const statusSlot = stateKey ? getDynamicModuleStatusSlot(program, stateKey) : -1;
		return [
			initFn,
			namespace,
			statusSlot < 0
				? compileNumberLiteral(fn, cursor, -1)
				: compileGlobalIndex(fn, cursor, statusSlot),
			...[
				stateKey ? getModuleEvaluationErrorSlot(program, stateKey) : -1,
				stateKey ? getModuleEvaluationRecordSlot(program, stateKey) : -1,
				stateKey ? getModuleEvaluationContextSlot(program) : -1,
			].map((slot) =>
				slot < 0
					? compileNumberLiteral(fn, cursor, -1)
					: compileGlobalIndex(fn, cursor, slot),
			),
		];
	};

	const callee = nextCoreVariable(fn);
	cursor.block.emitter.emit({
		type: "loadIntrinsic",
		registers: [callee],
		intrinsic: "__dynamicImport",
	});
	const thisRegister = compileUndefined(fn, cursor);
	// A runtime-compiled script inherits the isolate's builtin loader. It has
	// no local module graph, so it sends only the specifier and options.
	const targetArguments =
		program.evalCompletion && target.failure === undefined
			? []
			: emitTarget(target.path, target.failure);
	const candidateArguments = candidates.flatMap((candidate) => [
		candidate.form === "source"
			? compileStaticString(program, fn, cursor, candidate.specifier)
			: compileModulePath(program, fn, cursor, candidate.targetPath, candidate.form),
		...emitTarget(candidate.targetPath),
	]);
	const destination = nextCoreVariable(fn);
	cursor.block.emitter.emit({
		type: "call",
		registers: [
			destination,
			callee,
			thisRegister,
			specifier,
			options,
			...targetArguments,
			...candidateArguments,
		],
	});
	return destination;
}

function dynamicImportTargetPath(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	source: ESTree.Expression,
	options: ESTree.Expression | null | undefined,
): string | undefined {
	if (source.type !== "Literal" || typeof source.value !== "string") {
		return undefined;
	}
	const importType = dynamicImportType(options);
	const record = program.semantic.graph?.modules.get(fn.semanticFile.path);
	return (
		record?.dependencies.find(
			(dependency) =>
				dependency.kind === "dynamic" &&
				dependency.specifier === source.value &&
				dependency.importType === importType,
		)?.resolvedPath ?? undefined
	);
}

function compileGlobalIndex(
	fn: CoreFrontendFunction,
	cursor: CoreFrontendCursor,
	index: number,
): number {
	const destination = nextCoreVariable(fn);
	cursor.block.emitter.emit({ type: "loadGlobalIndex", registers: [destination], index });
	return destination;
}

function getDynamicModuleStatusSlot(
	program: CoreFrontendContext,
	modulePath: string,
): number {
	let slot = program.dynamicModuleStatusSlot.get(modulePath);
	if (slot === undefined) {
		slot = program.nextGlobalIndex++;
		program.dynamicModuleStatusSlot.set(modulePath, slot);
	}
	return slot;
}

function getModuleEvaluationErrorSlot(
	program: CoreFrontendContext,
	modulePath: string,
): number {
	let slot = program.moduleEvaluationErrorSlot.get(modulePath);
	if (slot === undefined) {
		slot = program.nextGlobalIndex++;
		program.moduleEvaluationErrorSlot.set(modulePath, slot);
	}
	return slot;
}

function getModuleEvaluationRecordSlot(
	program: CoreFrontendContext,
	modulePath: string,
): number {
	let slot = program.moduleEvaluationRecordSlot.get(modulePath);
	if (slot === undefined) {
		slot = program.nextGlobalIndex++;
		program.moduleEvaluationRecordSlot.set(modulePath, slot);
	}
	return slot;
}
function getModuleEvaluationContextSlot(program: CoreFrontendContext): number {
	return (program.moduleEvaluationContextSlot ??= program.nextGlobalIndex++);
}

function getDeferredModuleNamespaceSlot(
	program: CoreFrontendContext,
	modulePath: string,
): number {
	let slot = program.deferredModuleNamespaceSlot.get(modulePath);
	if (slot === undefined) {
		slot = program.nextGlobalIndex++;
		program.deferredModuleNamespaceSlot.set(modulePath, slot);
	}
	return slot;
}

function compileDynamicImport(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	cursor: CoreFrontendCursor,
	callExpression: ESTree.CallExpression,
): number {
	const source = callExpression.arguments[0];
	if (source?.type === "SpreadElement")
		throw new SyntaxDiagnostic(
			"parse",
			"Import arguments cannot contain spread elements",
		);
	return source
		? compileImportExpression(program, fn, cursor, source)
		: compileImportExpression(program, fn, cursor, {
				type: "Identifier",
				name: "undefined",
			});
}

function emitSourceCall(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	cursor: CoreFrontendCursor,
	node: ESTree.Node,
	instruction: CompilerInstruction,
): void {
	const sourceCall = program.sourceOrigins?.call(fn.semanticFile, node);
	emitSourcePos(program, cursor.block, node);
	cursor.block.emitter.emit(
		sourceCall === undefined ? instruction : { ...instruction, sourceCall },
	);
}

function compileCall(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	cursor: CoreFrontendCursor,
	callExpression: ESTree.CallExpression,
): number {
	const owned = program.scalarArgumentSites?.get(callExpression)?.mapping;
	if (owned) return loadRegisterFromLocation(fn, cursor.block, owned.own);
	const copyStart = fn.argumentsCopyPlan
		? fn.semanticFile.argumentsCopyCalls.get(callExpression)
		: undefined;
	if (copyStart !== undefined) {
		const copy = nextCoreVariable(fn);
		cursor.block.emitter.emit({
			type: "createRestArguments",
			registers: [copy],
			startIndex: copyStart,
		});
		return copy;
	}
	if (!fn.semanticFile.commonjs) {
		const required = tryCompileCreateRequireCall(program, fn, cursor, callExpression);
		if (required !== undefined) return required;
		if (program.nodeImportMeta && isImportMetaResolveCall(callExpression)) {
			const resolved = tryCompileImportMetaResolveCall(
				program,
				fn,
				cursor,
				callExpression,
			);
			if (resolved !== undefined) return resolved;
		}
	}
	const result = compileCallValue(program, fn, cursor, callExpression);
	if (
		!fn.semanticFile.commonjs &&
		createRequireInfo(fn.semanticFile).initializers.has(callExpression)
	) {
		emitAttachRequireTable(program, fn, cursor, result);
	}
	return result;
}

interface CreateRequireInfo {
	/** `const` bindings holding this module's `createRequire(import.meta.url)` result. */
	bindings: Set<Binding>;
	initializers: Set<ESTree.Node>;
}

const createRequireInfos = new WeakMap<SemanticFile, CreateRequireInfo>();

function createRequireInfo(file: SemanticFile): CreateRequireInfo {
	let info = createRequireInfos.get(file);
	if (info !== undefined) return info;
	info = { bindings: new Set(), initializers: new Set() };
	for (const declarator of moduleCreateRequireDeclarators(file.ast)) {
		const factory = declarator.init.callee as ESTree.Node;
		const factoryBinding = file.nodeToBinding.get(
			factory.type === "MemberExpression" ? factory.object : factory,
		);
		// A local function that happens to be called createRequire is not node:module's.
		if (factoryBinding?.imported !== true) continue;
		info.initializers.add(declarator.init);
		const binding = file.nodeToBinding.get(declarator.id);
		if (binding?.kind === "const") info.bindings.add(binding);
	}
	createRequireInfos.set(file, info);
	return info;
}

/**
 * A literal call through a `const require = createRequire(import.meta.url)` binding
 * resolves through the graph like a CommonJS `require("…")`; anything else stays a
 * runtime call answered by the module's require table.
 */
function tryCompileCreateRequireCall(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	cursor: CoreFrontendCursor,
	callExpression: ESTree.CallExpression,
): number | undefined {
	const callee = callExpression.callee as unknown as ESTree.Node;
	if (callee.type !== "Identifier") return undefined;
	const binding = fn.semanticFile.nodeToBinding.get(callee);
	if (
		binding === undefined ||
		!createRequireInfo(fn.semanticFile).bindings.has(binding)
	) {
		return undefined;
	}
	const specifier = callExpression.arguments[0];
	if (
		callExpression.arguments.length !== 1 ||
		specifier?.type !== "Literal" ||
		typeof specifier.value !== "string"
	) {
		return undefined;
	}
	const cjsPath = resolveCjsModulePath(program, fn.semanticFile, specifier.value);
	if (cjsPath === null) {
		return emitMissingCjsModuleThrow(
			program,
			fn,
			cursor,
			specifier.value,
			fn.semanticFile.path,
		);
	}
	return cjsPath === undefined
		? undefined
		: emitResolvedRequire(program, fn, cursor, cjsPath);
}

function emitResolvedRequire(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	cursor: CoreFrontendCursor,
	cjsPath: string,
): number | undefined {
	if (
		program.cjsModuleId.has(cjsPath) ||
		program.cjsHostSlot.has(cjsPath) ||
		program.cjsEsmNamespaceSlot.has(cjsPath)
	) {
		return emitCjsModuleExports(program, fn, cursor, cjsPath);
	}
	const thunk = requiredEsmThunk(program, cjsPath);
	if (thunk === undefined) return undefined;
	const evaluate = nextCoreVariable(fn);
	cursor.block.emitter.emit({
		type: "createFunction",
		registers: [evaluate],
		functionIndex: thunk,
	});
	const destination = nextCoreVariable(fn);
	cursor.block.emitter.emit({
		type: "call",
		registers: [destination, evaluate, compileUndefined(fn, cursor)],
	});
	return destination;
}

/**
 * Synchronous require(esm): evaluate the target if it has not run
 * yet, as Node's require does, and answer its cached namespace. Asynchronous graphs
 * cannot be required synchronously, so they get no thunk.
 */
function requiredEsmThunk(
	program: CoreFrontendContext,
	modulePath: string,
): number | undefined {
	const cached = program.requiredEsmThunk.get(modulePath);
	if (cached !== undefined) return cached;
	const record = program.semantic.graph?.modules.get(modulePath);
	const file = program.semantic.files.find((candidate) => candidate.path === modulePath);
	if (
		record?.goal !== "module" ||
		record.host ||
		file === undefined ||
		file.commonjs ||
		program.moduleEvaluationPlan.asynchronous.has(modulePath)
	) {
		return undefined;
	}
	const fn: CoreFrontendFunction = {
		semanticFile: file,
		functionIndex: program.nextFunctionIndex,
		nameStringIndex: getOrCreateStringConstant(program, ""),
		blocks: [],
		isAsync: false,
		parameterCount: 0,
		length: 0,
		nextCoreVariable: 0,
		nextLocalIndex: 0,
		nextCapturedIndex: 0,
	};
	registerCoreFunction(program, fn, file.ast, "commonjs-esm-evaluation");
	program.requiredEsmThunk.set(modulePath, fn.functionIndex);
	const block: CoreFrontendBlock = { emitter: unboundCoreEmitter };
	fn.blocks.push(block);
	const cursor = { block };
	emitModuleEvaluationCall(program, fn, cursor, file, -2);
	const namespace = emitRequiredEsmValue(program, fn, cursor.block, modulePath);
	cursor.block.emitter.emit({ type: "return", registers: [namespace] });
	endFunction(program, fn);
	return fn.functionIndex;
}

/**
 * Hand the created `require` this module's resolved require edges, so calls the
 * compiler cannot lower (forwarders such as esbuild's `__require`) still find their
 * module. CommonJS targets stay lazy as registry ids and ES module targets as their
 * evaluation thunk, wrapped in a one-element array because a built-in's exports
 * (node:events, for one) can themselves be functions.
 */
function emitAttachRequireTable(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	cursor: CoreFrontendCursor,
	requireRegister: number,
): void {
	const record = program.semantic.graph?.modules.get(fn.semanticFile.path);
	const seen = new Set<string>();
	const entries: Array<{ specifier: string; path: string }> = [];
	for (const dependency of record?.dependencies ?? []) {
		if (
			dependency.kind !== "require" ||
			dependency.specifier === null ||
			dependency.resolvedPath === null ||
			seen.has(dependency.specifier)
		) {
			continue;
		}
		seen.add(dependency.specifier);
		entries.push({ specifier: dependency.specifier, path: dependency.resolvedPath });
	}
	if (entries.length === 0) return;
	const table = nextCoreVariable(fn);
	cursor.block.emitter.emit({ type: "createObject", registers: [table] });
	const filenames = nextCoreVariable(fn);
	cursor.block.emitter.emit({ type: "createObject", registers: [filenames] });
	for (const entry of entries) {
		let value: number;
		const id = program.cjsModuleId.get(entry.path);
		const thunk = id === undefined ? requiredEsmThunk(program, entry.path) : undefined;
		if (program.cjsEagerSlot.has(entry.path) || program.cjsHostSlot.has(entry.path)) {
			value = emitCjsModuleExports(program, fn, cursor, entry.path);
		} else if (id !== undefined) {
			value = nextCoreVariable(fn);
			cursor.block.emitter.emit({
				type: "createNumber",
				registers: [value],
				value: id,
				...(program.recordLowering === undefined ? {} : { commonJSModule: true }),
			});
		} else if (thunk !== undefined) {
			const evaluate = nextCoreVariable(fn);
			cursor.block.emitter.emit({
				type: "createFunction",
				registers: [evaluate],
				functionIndex: thunk,
			});
			value = nextCoreVariable(fn);
			cursor.block.emitter.emit({ type: "createArray", registers: [value], length: 0 });
			emitStoreProperty(program, fn, cursor, value, "0", evaluate);
		} else {
			continue;
		}
		emitStoreProperty(program, fn, cursor, table, entry.specifier, value);
		if (!program.cjsHostSlot.has(entry.path)) {
			const filename = compileModulePath(program, fn, cursor, entry.path, "path");
			emitStoreProperty(program, fn, cursor, filenames, entry.specifier, filename);
		}
	}
	const attach = nextCoreVariable(fn);
	cursor.block.emitter.emit({
		type: "loadIntrinsic",
		registers: [attach],
		intrinsic: "__attachRequireTable",
	});
	const thisRegister = compileUndefined(fn, cursor);
	const destination = nextCoreVariable(fn);
	cursor.block.emitter.emit({
		type: "call",
		registers: [destination, attach, thisRegister, requireRegister, table, filenames],
	});
}

function compileCallValue(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	cursor: CoreFrontendCursor,
	callExpression: ESTree.CallExpression,
): number {
	const calleeNode = callExpression.callee as unknown as ESTree.Node;
	if ((calleeNode.type as string) === "Import") {
		return compileDynamicImport(program, fn, cursor, callExpression);
	}

	if (calleeNode.type === "Super") {
		return compileSuperCall(program, fn, cursor, callExpression);
	}

	// The intrinsic preserves the caller's environment records while the runtime
	// callee check keeps an overridden eval an ordinary call.
	if (
		fn.semanticFile.directEvalCalls.has(callExpression) &&
		callExpression.arguments.length > 0
	) {
		return compileDirectEval(program, fn, cursor, callExpression);
	}

	if (fn.semanticFile.commonjs) {
		const required = tryCompileCjsRequireCall(program, fn, cursor, callExpression);
		if (required !== undefined) {
			return required;
		}
	}

	let callee: number;
	let thisRegister: number;
	if (
		calleeNode.type === "MemberExpression" &&
		calleeNode.property.type === "PrivateIdentifier"
	) {
		// obj.#m(): the receiver is the call's this, and the brand-checked
		// shared function (or accessor result) is the callee.
		thisRegister = compileExpression(program, fn, cursor, calleeNode.object);
		callee = compilePrivateMemberLoad(
			program,
			fn,
			cursor,
			thisRegister,
			`#${calleeNode.property.name}`,
		);
	} else if (calleeNode.type === "MemberExpression") {
		const member = compileMemberObjectAndKey(program, fn, cursor, calleeNode);
		thisRegister = member.receiver ?? member.object;
		callee = compileMemberLoad(program, fn, cursor, member);
	} else if (
		calleeNode.type === "Identifier" &&
		identifierUsesDynamicEnvironment(program, fn, calleeNode)
	) {
		({ callee, thisRegister } = compileWithDynamicCallee(
			program,
			fn,
			cursor,
			calleeNode,
		));
	} else if (isChainMemberCallee(calleeNode)) {
		({ callee, thisRegister } = compileChainMemberCallee(
			program,
			fn,
			cursor,
			calleeNode,
		));
		if (callee === -1) {
			return -1;
		}
	} else {
		callee = compileExpression(
			program,
			fn,
			cursor,
			calleeNode as ESTree.Expression | ESTree.PrivateIdentifier,
		);
		thisRegister = compileUndefined(fn, cursor);
	}
	if (callExpression.arguments.some((arg) => arg.type === "SpreadElement")) {
		const trailing = compileTrailingSpreadArguments(
			program,
			fn,
			cursor,
			callExpression.arguments,
		);
		if (trailing !== undefined) {
			const destination = nextCoreVariable(fn);
			emitSourceCall(program, fn, cursor, callExpression, {
				type: "callSpreadIterable",
				registers: [destination, callee, thisRegister, ...trailing],
			});
			return destination;
		}
		const argumentsArray = compileSpreadArgumentsArray(
			program,
			fn,
			cursor,
			callExpression.arguments,
		);
		const destination = nextCoreVariable(fn);
		emitSourceCall(program, fn, cursor, callExpression, {
			type: "callSpread",
			registers: [destination, callee, thisRegister, argumentsArray],
		});

		return destination;
	}

	const args = callExpression.arguments.map((arg) => {
		if (arg.type === "SpreadElement") {
			return -1;
		}

		return compileExpression(program, fn, cursor, arg);
	});
	const destination = nextCoreVariable(fn);

	emitSourceCall(program, fn, cursor, callExpression, {
		type: "call",
		registers: [destination, callee, thisRegister, ...args],
	});

	return destination;
}

/** Compile SuperCall with the active derived-constructor environment. */
function compileSuperCall(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	cursor: CoreFrontendCursor,
	callExpression: ESTree.CallExpression,
): number {
	const superBinding = fn.classContext?.superBinding;
	if (!superBinding) {
		return -1;
	}

	const location = getOrCreateBindingLocation(program, fn, superBinding);
	const heritage = loadRegisterFromLocation(fn, cursor.block, location);
	// GetSuperConstructor reads the active class's prototype before the arguments run.
	const classBinding = fn.classContext?.classBinding;
	const current =
		classBinding === undefined
			? undefined
			: loadPrototypeOf(
					fn,
					cursor,
					loadRegisterFromLocation(
						fn,
						cursor.block,
						getOrCreateBindingLocation(program, fn, classBinding),
					),
				);

	// super(...) is [[Construct]](parent, args, new.target): the parent builds
	// `this` (forwarding the derived class's new.target so the instance gets the
	// derived prototype), which the op then binds as the active `this`. Spread
	// arguments, and the explicit form arrows and eval use, collect into an array.
	const explicit = Boolean(
		fn.classContext?.superThisStateBinding && fn.classContext.superNewTargetBinding,
	);
	const positional =
		!explicit && !callExpression.arguments.some((arg) => arg.type === "SpreadElement");
	const args = positional
		? callExpression.arguments.map((arg) =>
				compileExpression(program, fn, cursor, arg as ESTree.Expression),
			)
		: [];
	const argumentsArray = positional
		? -1
		: compileSpreadArgumentsArray(program, fn, cursor, callExpression.arguments);
	const destination = nextCoreVariable(fn);
	if (explicit && fn.classContext?.superNewTargetBinding) {
		const newTarget = loadRegisterFromLocation(
			fn,
			cursor.block,
			getOrCreateBindingLocation(program, fn, fn.classContext.superNewTargetBinding),
		);
		const state = loadRegisterFromLocation(
			fn,
			cursor.block,
			getOrCreateBindingLocation(program, fn, fn.classContext.superThisStateBinding!),
		);
		const stateKey = compileStaticString(program, fn, cursor, CORE_SUPER_THIS_STATE_KEY);
		emitSuperConstruct(fn, cursor, heritage, current, (parent) =>
			emitSourceCall(program, fn, cursor, callExpression, {
				type: "constructSuperExplicit",
				registers: [destination, parent, argumentsArray, newTarget, state, stateKey],
			}),
		);

		if (fn.classContext.instanceInitializerBinding) {
			const initializer = loadRegisterFromLocation(
				fn,
				cursor.block,
				getOrCreateBindingLocation(
					program,
					fn,
					fn.classContext.instanceInitializerBinding,
				),
			);
			const ignored = nextCoreVariable(fn);
			cursor.block.emitter.emit({
				type: "call",
				registers: [ignored, initializer, destination],
			});
		}
		return destination;
	}
	emitSuperConstruct(fn, cursor, heritage, current, (parent) =>
		emitSourceCall(
			program,
			fn,
			cursor,
			callExpression,
			positional
				? { type: "constructSuper", registers: [destination, parent, ...args] }
				: {
						type: "constructSuperSpread",
						registers: [destination, parent, argumentsArray],
					},
		),
	);

	// super() binds `this`; refresh the lexical-`this` cell (seeded EMPTY at entry)
	// so a nested arrow capturing `this` observes the bound instance.
	if (fn.lexicalThisBinding) {
		storeRegisterAtLocation(
			cursor.block,
			getOrCreateBindingLocation(program, fn, fn.lexicalThisBinding),
			destination,
		);
	}

	// InitializeInstanceElements for a derived class runs right after super()
	// returns, with this now initialized.
	if (fn.classContext?.isConstructor) {
		emitInstanceElementInit(program, fn, cursor, fn.classContext);
	}

	return destination;
}

function loadPrototypeOf(
	fn: CoreFrontendFunction,
	cursor: CoreFrontendCursor,
	object: number,
): number {
	const prototype = nextCoreVariable(fn);
	cursor.block.emitter.emit({ type: "loadPrototype", registers: [prototype, object] });
	return prototype;
}

/*
 * The super constructor is the heritage captured at class definition until
 * Object.setPrototypeOf replaces the class's prototype. The edge for an unchanged
 * prototype keeps the captured operand, which class layouts and call transfer
 * resolve; the other edge constructs the current prototype, and a non-constructor
 * there throws the TypeError of SuperCall.
 */
function emitSuperConstruct(
	fn: CoreFrontendFunction,
	cursor: CoreFrontendCursor,
	heritage: number,
	current: number | undefined,
	construct: (parent: number) => void,
): void {
	if (current === undefined) {
		construct(heritage);
		return;
	}
	const unchanged = nextCoreVariable(fn);
	cursor.block.emitter.emit({
		type: "binary",
		registers: [unchanged, current, heritage],
		operator: "===",
	});
	const toCaptured: Extract<CompilerInstruction, { type: "jumpIf" }> = {
		type: "jumpIf",
		registers: [unchanged],
		blocks: [-1],
	};
	const toCurrent: Extract<CompilerInstruction, { type: "jump" }> = {
		type: "jump",
		blocks: [-1],
	};
	cursor.block.emitter.emit(toCaptured, toCurrent);
	const join: Array<Extract<CompilerInstruction, { type: "jump" }>> = [];
	for (const [entry, parent] of [
		[toCaptured, heritage],
		[toCurrent, current],
	] as const) {
		const block = fn.blocks.push({ emitter: unboundCoreEmitter }) - 1;
		entry.blocks[0] = block;
		cursor.block = fn.blocks[block]!;
		construct(parent);
		const done: Extract<CompilerInstruction, { type: "jump" }> = {
			type: "jump",
			blocks: [-1],
		};
		cursor.block.emitter.emit(done);
		join.push(done);
	}
	const joined = fn.blocks.push({ emitter: unboundCoreEmitter }) - 1;
	for (const done of join) done.blocks[0] = joined;
	cursor.block = fn.blocks[joined]!;
}

/**
 * Compile a new expression. The VM creates the this value from the callee's
 * prototype property and substitutes non-object return values.
 */
function compileNewExpression(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	cursor: CoreFrontendCursor,
	expression: ESTree.NewExpression,
): number {
	const calleeNode = expression.callee as unknown as ESTree.Node;
	if (calleeNode.type === "Super" || (calleeNode.type as string) === "Import") {
		return -1;
	}

	let callee = compileExpression(program, fn, cursor, calleeNode as ESTree.Expression);

	// An unsupported callee expression (e.g. dynamic `import()`) compiles to the
	// "no value" sentinel register -1. Constructing it must throw a TypeError, not
	// read an out-of-range register, so materialize an explicit `undefined`:
	// `new undefined` is a non-constructor and throws deterministically on both
	// backends (and keeps the function out of the native backend's r-1 bail).
	if (callee < 0) {
		callee = nextCoreVariable(fn);
		cursor.block.emitter.emit({ type: "createUndefined", registers: [callee] });
	}

	if (expression.arguments.some((arg) => arg.type === "SpreadElement")) {
		const trailing = compileTrailingSpreadArguments(
			program,
			fn,
			cursor,
			expression.arguments,
		);
		if (trailing !== undefined) {
			const destination = nextCoreVariable(fn);
			emitSourceCall(program, fn, cursor, expression, {
				type: "constructSpreadIterable",
				registers: [destination, callee, ...trailing],
			});
			return destination;
		}
		const argumentsArray = compileSpreadArgumentsArray(
			program,
			fn,
			cursor,
			expression.arguments,
		);
		const destination = nextCoreVariable(fn);
		emitSourceCall(program, fn, cursor, expression, {
			type: "constructSpread",
			registers: [destination, callee, argumentsArray],
		});

		return destination;
	}

	const args = expression.arguments.map((arg) => {
		if (arg.type === "SpreadElement") {
			return -1;
		}

		return compileExpression(program, fn, cursor, arg);
	});
	const destination = nextCoreVariable(fn);

	emitSourceCall(program, fn, cursor, expression, {
		type: "construct",
		registers: [destination, callee, ...args],
	});

	return destination;
}

/**
 * Compile identifiers to load instructions.
 *
 * Statements that store the a variable internally handle the store instructions.
 */
function compileIdentifier(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	cursor: CoreFrontendCursor,
	identifier: ESTree.Identifier,
): number {
	if (identifierUsesDynamicEnvironment(program, fn, identifier)) {
		return compileWithDynamicRead(program, fn, cursor, identifier);
	}
	return compileStaticIdentifier(program, fn, cursor, identifier);
}

/**
 * A free (undeclared) identifier — one that resolves outside the unit being
 * compiled. In direct-eval mode these are routed through the with-dynamic path
 * so they probe the ordered caller records before the global.
 */
function identifierIsFree(
	fn: CoreFrontendFunction,
	identifier: ESTree.Identifier,
): boolean {
	const binding = fn.semanticFile.nodeToBinding.get(identifier);
	return !binding || binding.undeclared === true;
}

function isDirectEvalVarBinding(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	identifier: ESTree.Identifier,
): boolean {
	const binding = fn.semanticFile.nodeToBinding.get(identifier);
	return binding ? isDirectEvalVarBindingValue(program, fn, binding) : false;
}

function isSloppyDirectEvalRootVar(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	binding: Binding,
): boolean {
	return (
		program.evalDirect &&
		!fn.semanticFile.strict &&
		binding.kind === "var" &&
		!binding.undeclared &&
		!binding.implicit &&
		(fn.semanticFile.scopes[0]?.bindings.includes(binding) ?? false)
	);
}

function isDirectEvalVarBindingValue(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	binding: Binding,
): boolean {
	if (
		!program.evalDirect ||
		fn.semanticFile.strict ||
		program.directEvalContext.varEnvironmentIsGlobal
	) {
		return false;
	}
	if (binding.kind !== "var" || binding.undeclared || binding.implicit) {
		return false;
	}
	return fn.semanticFile.scopes[0]?.bindings.includes(binding) ?? false;
}

function identifierUsesDynamicEnvironment(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	identifier: ESTree.Identifier,
): boolean {
	const binding = fn.semanticFile.nodeToBinding.get(identifier);
	return (
		fn.semanticFile.withDynamicNodes.has(identifier) ||
		directEvalFreeIdentifierUsesDynamicEnvironment(program, fn, identifier) ||
		isDirectEvalVarBinding(program, fn, identifier) ||
		(binding !== undefined &&
			program.directEvalContext.hasWithEnvironments === true &&
			isSloppyDirectEvalRootVar(program, fn, binding))
	);
}

function directEvalFreeIdentifierUsesDynamicEnvironment(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	identifier: ESTree.Identifier,
): boolean {
	return (
		program.evalDirect &&
		identifierIsFree(fn, identifier) &&
		(!program.directEvalContext.varEnvironmentIsGlobal ||
			program.directEvalContext.hasWithEnvironments ||
			program.directEvalContext.varConflictNames.includes(identifier.name) ||
			program.directEvalContext.varEnvironmentNames.includes(identifier.name))
	);
}

/**
 * A `with`-intercepted read: probe the active with-object(s) for the name; on a
 * miss (EMPTY sentinel) fall back to the static binding resolution. The two
 * paths join with the value in a single register.
 */
function compileWithDynamicRead(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	cursor: CoreFrontendCursor,
	identifier: ESTree.Identifier,
): number {
	const result = nextCoreVariable(fn);
	cursor.block.emitter.emit({
		type: "withGet",
		registers: [result],
		nameStringIndex: getOrCreateStringConstant(program, identifier.name),
		...(isSloppyFunction(fn) ? {} : { strict: true as const }),
	});

	const emptyFlag = nextCoreVariable(fn);
	cursor.block.emitter.emit({ type: "isEmpty", registers: [emptyFlag, result] });

	const fallbackJump: Extract<CompilerInstruction, { type: "jumpIf" }> = {
		type: "jumpIf",
		registers: [emptyFlag],
		blocks: [-1],
	};
	const foundJump: Extract<CompilerInstruction, { type: "jump" }> = {
		type: "jump",
		blocks: [-1],
	};
	cursor.block.emitter.emit(fallbackJump, foundJump);

	// Miss: resolve the static binding into the same result register.
	const fallbackIdx = fn.blocks.push({ emitter: unboundCoreEmitter }) - 1;
	cursor.block = fn.blocks[fallbackIdx]!;
	const staticValue = compileStaticIdentifier(program, fn, cursor, identifier);
	cursor.block.emitter.emit({ type: "move", registers: [result, staticValue] });
	const fallbackJoin: Extract<CompilerInstruction, { type: "jump" }> = {
		type: "jump",
		blocks: [-1],
	};
	cursor.block.emitter.emit(fallbackJoin);

	const joinIdx = fn.blocks.push({ emitter: unboundCoreEmitter }) - 1;
	fallbackJump.blocks[0] = fallbackIdx;
	foundJump.blocks[0] = joinIdx;
	fallbackJoin.blocks[0] = joinIdx;
	cursor.block = fn.blocks[joinIdx]!;

	return result;
}

/**
 * A `with`-intercepted callee: when a with-object provides the name, the call
 * reads the function from it and passes it as `this` (WithBaseObject); a miss
 * calls the static binding with an undefined `this`.
 */
function compileWithDynamicCallee(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	cursor: CoreFrontendCursor,
	identifier: ESTree.Identifier,
): { callee: number; thisRegister: number } {
	const nameStringIndex = getOrCreateStringConstant(program, identifier.name);
	const base = nextCoreVariable(fn);
	const recordKind = nextCoreVariable(fn);
	cursor.block.emitter.emit({
		type: "withResolveBase",
		registers: [base, recordKind],
		nameStringIndex,
	});
	const emptyFlag = nextCoreVariable(fn);
	cursor.block.emitter.emit({ type: "isEmpty", registers: [emptyFlag, base] });
	const callee = nextCoreVariable(fn);
	const thisRegister = nextCoreVariable(fn);
	const missJump: Extract<CompilerInstruction, { type: "jumpIf" }> = {
		type: "jumpIf",
		registers: [emptyFlag],
		blocks: [-1],
	};
	const foundJump: Extract<CompilerInstruction, { type: "jump" }> = {
		type: "jump",
		blocks: [-1],
	};
	cursor.block.emitter.emit(missJump, foundJump);

	foundJump.blocks[0] = fn.blocks.push({ emitter: unboundCoreEmitter }) - 1;
	cursor.block = fn.blocks[foundJump.blocks[0]]!;
	const key = nextCoreVariable(fn);
	cursor.block.emitter.emit({
		type: "createString",
		registers: [key],
		stringIndex: nameStringIndex,
	});
	const value = compileWithBindingValue(program, fn, cursor, base, key, identifier);
	cursor.block.emitter.emit(
		{ type: "move", registers: [callee, value] },
		{ type: "move", registers: [thisRegister, base] },
	);
	clearDeclarativeBindingThis(fn, cursor, recordKind, thisRegister);
	const foundJoin: Extract<CompilerInstruction, { type: "jump" }> = {
		type: "jump",
		blocks: [-1],
	};
	cursor.block.emitter.emit(foundJoin);

	missJump.blocks[0] = fn.blocks.push({ emitter: unboundCoreEmitter }) - 1;
	cursor.block = fn.blocks[missJump.blocks[0]]!;
	const staticValue = compileStaticIdentifier(program, fn, cursor, identifier);
	const undefinedThis = compileUndefined(fn, cursor);
	cursor.block.emitter.emit(
		{ type: "move", registers: [callee, staticValue] },
		{ type: "move", registers: [thisRegister, undefinedThis] },
	);
	const missJoin: Extract<CompilerInstruction, { type: "jump" }> = {
		type: "jump",
		blocks: [-1],
	};
	cursor.block.emitter.emit(missJoin);

	const joinIdx = fn.blocks.push({ emitter: unboundCoreEmitter }) - 1;
	foundJoin.blocks[0] = joinIdx;
	missJoin.blocks[0] = joinIdx;
	cursor.block = fn.blocks[joinIdx]!;
	return { callee, thisRegister };
}

function clearDeclarativeBindingThis(
	fn: CoreFrontendFunction,
	cursor: CoreFrontendCursor,
	recordKind: number,
	thisRegister: number,
): void {
	const withKind = compileNumberLiteral(fn, cursor, 0);
	const actualWith = nextCoreVariable(fn);
	const keep: Extract<CompilerInstruction, { type: "jumpIf" }> = {
		type: "jumpIf",
		registers: [actualWith],
		blocks: [-1],
	};
	const clear: Extract<CompilerInstruction, { type: "jump" }> = {
		type: "jump",
		blocks: [-1],
	};
	cursor.block.emitter.emit(
		{ type: "binary", registers: [actualWith, recordKind, withKind], operator: "===" },
		keep,
		clear,
	);
	clear.blocks[0] = fn.blocks.push({ emitter: unboundCoreEmitter }) - 1;
	cursor.block = fn.blocks[clear.blocks[0]]!;
	cursor.block.emitter.emit({ type: "createUndefined", registers: [thisRegister] });
	const cleared: Extract<CompilerInstruction, { type: "jump" }> = {
		type: "jump",
		blocks: [-1],
	};
	cursor.block.emitter.emit(cleared);
	const join = fn.blocks.push({ emitter: unboundCoreEmitter }) - 1;
	keep.blocks[0] = join;
	cleared.blocks[0] = join;
	cursor.block = fn.blocks[join]!;
}

function compileWithDynamicTypeof(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	cursor: CoreFrontendCursor,
	identifier: ESTree.Identifier,
): number {
	const result = nextCoreVariable(fn);
	const probe = nextCoreVariable(fn);
	cursor.block.emitter.emit({
		type: "withGet",
		registers: [probe],
		nameStringIndex: getOrCreateStringConstant(program, identifier.name),
		...(isSloppyFunction(fn) ? {} : { strict: true as const }),
	});
	const emptyFlag = nextCoreVariable(fn);
	cursor.block.emitter.emit({ type: "isEmpty", registers: [emptyFlag, probe] });

	const missJump: Extract<CompilerInstruction, { type: "jumpIf" }> = {
		type: "jumpIf",
		registers: [emptyFlag],
		blocks: [-1],
	};
	const hitJump: Extract<CompilerInstruction, { type: "jump" }> = {
		type: "jump",
		blocks: [-1],
	};
	cursor.block.emitter.emit(missJump, hitJump);

	// Hit: typeof the probed value.
	const hitIdx = fn.blocks.push({ emitter: unboundCoreEmitter }) - 1;
	cursor.block = fn.blocks[hitIdx]!;
	cursor.block.emitter.emit({
		type: "unary",
		registers: [result, probe],
		operator: "typeof",
	});
	const hitJoin: Extract<CompilerInstruction, { type: "jump" }> = {
		type: "jump",
		blocks: [-1],
	};
	cursor.block.emitter.emit(hitJoin);

	const missIdx = fn.blocks.push({ emitter: unboundCoreEmitter }) - 1;
	cursor.block = fn.blocks[missIdx]!;
	cursor.block.emitter.emit({
		type: "globalBindingQuery",
		registers: [result],
		nameStringIndex: getOrCreateStringConstant(program, identifier.name),
		query: "typeof",
	});
	const missJoin: Extract<CompilerInstruction, { type: "jump" }> = {
		type: "jump",
		blocks: [-1],
	};
	cursor.block.emitter.emit(missJoin);

	const joinIdx = fn.blocks.push({ emitter: unboundCoreEmitter }) - 1;
	missJump.blocks[0] = missIdx;
	hitJump.blocks[0] = hitIdx;
	hitJoin.blocks[0] = joinIdx;
	missJoin.blocks[0] = joinIdx;
	cursor.block = fn.blocks[joinIdx]!;

	return result;
}

function compileStaticIdentifier(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	cursor: CoreFrontendCursor,
	identifier: ESTree.Identifier,
): number {
	if (identifier.name === "undefined") {
		return compileUndefined(fn, cursor);
	}

	const binding = fn.semanticFile.nodeToBinding.get(identifier);
	if (!binding) {
		return -1;
	}
	retainHostGlobal(program, binding);
	const globalRead = program.globalObjectReads.get(identifier);
	if (globalRead === null) retainUnfollowedGlobals(program);
	else if (globalRead !== undefined) retainNamedHostGlobal(program, globalRead);
	if (program.getBuiltinModuleBindings.has(binding))
		retainLiteralBuiltinModule(program, fn, identifier);

	if (binding.undeclared && identifierLoadsIntrinsic(program, identifier.name)) {
		const destination = nextCoreVariable(fn);
		cursor.block.emitter.emit({
			type: "loadIntrinsic",
			registers: [destination],
			intrinsic: identifier.name,
		});
		return destination;
	}

	if (binding.implicit === "arguments") {
		if (fn.semanticFile.lazyArgumentsBindings.has(binding)) {
			return loadLazyArgumentsObject(program, fn, cursor, binding);
		}
		// Direct reads use the local slot and arrow reads use the captured slot, so
		// assignment is observed consistently in both cases.
		const location = getOrCreateBindingLocation(program, fn, binding);
		return loadRegisterFromLocation(fn, cursor.block, location);
	}

	if (binding.undeclared || isDirectEvalVarBindingValue(program, fn, binding)) {
		// Bindings from earlier scripts are unavailable to this compilation and resolve at runtime.
		const destination = nextCoreVariable(fn);
		cursor.block.emitter.emit({
			type: "loadGlobalProperty",
			registers: [destination],
			nameStringIndex: getOrCreateStringConstant(program, identifier.name),
		});

		return destination;
	}

	const location = getOrCreateBindingLocation(program, fn, binding);
	const destination = loadRegisterFromLocation(fn, cursor.block, location);

	emitTdzGuard(program, fn, cursor.block, binding, destination);

	return destination;
}

function loadLazyArgumentsObject(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	cursor: CoreFrontendCursor,
	binding: Binding,
): number {
	const location = getOrCreateBindingLocation(program, fn, binding);
	const result = loadRegisterFromLocation(fn, cursor.block, location);
	const missing = nextCoreVariable(fn);
	cursor.block.emitter.emit({ type: "isEmpty", registers: [missing, result] });

	const materializeJump: Extract<CompilerInstruction, { type: "jumpIf" }> = {
		type: "jumpIf",
		registers: [missing],
		blocks: [-1],
	};
	const readyJump: Extract<CompilerInstruction, { type: "jump" }> = {
		type: "jump",
		blocks: [-1],
	};
	cursor.block.emitter.emit(materializeJump, readyJump);

	const materializeIndex = fn.blocks.push({ emitter: unboundCoreEmitter }) - 1;
	cursor.block = fn.blocks[materializeIndex]!;
	cursor.block.emitter.emit({ type: "createArgumentsObject", registers: [result] });
	storeRegisterAtLocation(cursor.block, location, result);
	const materializedJump: Extract<CompilerInstruction, { type: "jump" }> = {
		type: "jump",
		blocks: [-1],
	};
	cursor.block.emitter.emit(materializedJump);

	const readyIndex = fn.blocks.push({ emitter: unboundCoreEmitter }) - 1;
	materializeJump.blocks[0] = materializeIndex;
	readyJump.blocks[0] = readyIndex;
	materializedJump.blocks[0] = readyIndex;
	cursor.block = fn.blocks[readyIndex]!;
	return result;
}

function retainHostMember(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	member: ESTree.MemberExpression,
): void {
	const key = staticMemberKey(member);
	if (
		key !== undefined ||
		(member.computed &&
			(member.property.type !== "Literal" || "regex" in member.property))
	)
		retainLanguageMember(program, key, program.nonRegExpStringCallees.has(member));
	if (key === GET_BUILTIN_MODULE) retainLiteralBuiltinModule(program, fn, member);
	if (member.object.type !== "Identifier") return;
	const binding = fn.semanticFile.nodeToBinding.get(member.object);
	if (!binding?.undeclared || !["globalThis", "global"].includes(binding.name)) return;
	if (key === undefined) {
		retainUnfollowedGlobals(program);
		return;
	}
	retainNamedHostGlobal(program, key);
}

function retainNamedHostGlobal(program: CoreFrontendContext, key: string): void {
	if (program.hostProcess && (key === "process" || key === "global"))
		program.hostProcess.retained = true;
	if (program.hostBuffer && key === "Buffer") program.hostBuffer.retained = true;
	for (const host of program.hostGlobals) {
		if (host.globals.includes(key)) host.retained = true;
	}
}

function retainLiteralBuiltinModule(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	read: ESTree.Node,
): void {
	const specifier = literalBuiltinModuleSpecifier(fn.semanticFile, read);
	if (specifier === undefined) {
		program.opaqueBuiltinLookup = true;
		return;
	}
	const id = canonicalNodeHostModuleId(specifier);
	if (id !== undefined) program.linkedBuiltinIds.add(id);
}

/** Retain every global that code reading the global object by a computed key may observe. */
function retainUnfollowedGlobals(program: CoreFrontendContext): void {
	retainUnfollowedLanguageMembers(program);
	if (program.hostProcess) program.hostProcess.retained = true;
	if (program.hostBuffer) program.hostBuffer.retained = true;
	for (const host of program.hostGlobals) host.retained = true;
}

function retainLanguageMember(
	program: CoreFrontendContext,
	key: string | undefined,
	nonRegExpArgument: boolean,
): void {
	if (
		key === undefined ||
		key === "Reflect" ||
		key === "getOwnPropertyDescriptor" ||
		key === "getOwnPropertyDescriptors"
	) {
		retainUnfollowedLanguageMembers(program);
	} else if (key === "normalize") {
		program.languageInstallers.add(UNICODE_NORMALIZATION_INSTALLER);
	} else if (
		key === "captureStackTrace" ||
		key === "prepareStackTrace" ||
		key === "stackTraceLimit"
	) {
		retainNodeErrorHooks(program);
	} else if (
		key === "RegExp" ||
		key === "match" ||
		key === "matchAll" ||
		key === "search" ||
		(!nonRegExpArgument && (key === "replace" || key === "replaceAll" || key === "split"))
	) {
		program.languageInstallers.add(REGEXP_INSTALLER);
	}
}

function retainUnfollowedLanguageMembers(program: CoreFrontendContext): void {
	program.languageInstallers.add(REGEXP_INSTALLER);
	program.languageInstallers.add(UNICODE_NORMALIZATION_INSTALLER);
	retainNodeErrorHooks(program);
}

/**
 * The primordial catalog lists Node's Error hooks, so code that can observe them by
 * name or reflection selects them even without the personality.
 */
function retainNodeErrorHooks(program: CoreFrontendContext): void {
	if (program.semantic.graph?.execution?.target.platform !== "wasi")
		program.languageInstallers.add(NODE_ERROR_HOOKS_INSTALLER);
}

function retainNodeConsoleHooks(program: CoreFrontendContext): void {
	const graph = program.semantic.graph;
	if (graph !== undefined && graph.execution?.target.platform !== "wasi")
		program.languageInstallers.add(NODE_CONSOLE_HOOKS_INSTALLER);
}

/** Mark a reachable free Node global and keep it on globalThis storage. */
function retainHostGlobal(program: CoreFrontendContext, binding: Binding): boolean {
	if (binding.undeclared && binding.name === "RegExp")
		program.languageInstallers.add(REGEXP_INSTALLER);
	if (binding.undeclared && binding.name === "Reflect")
		retainUnfollowedLanguageMembers(program);
	if (
		program.hostProcess &&
		binding.undeclared &&
		(binding.name === "process" || binding.name === "global")
	) {
		program.hostProcess.retained = true;
		return true;
	}
	if (program.hostBuffer && binding.undeclared && binding.name === "Buffer") {
		program.hostBuffer.retained = true;
		return true;
	}
	const host = binding.undeclared
		? program.hostGlobals.find((candidate) => candidate.globals.includes(binding.name))
		: undefined;
	if (host === undefined) return false;
	host.retained = true;
	return true;
}

function globalPropertyLocation(
	program: CoreFrontendContext,
	name: string,
): BindingLocation {
	return {
		type: "globalProperty",
		nameStringIndex: getOrCreateStringConstant(program, name),
	};
}

/**
 * Whether a binding is subject to the temporal dead zone: a let/const/class
 * binding — but not a hoisted function declaration (kind "let" in strict mode)
 * and not an import alias (its storage lives in, and is initialized by, the
 * exporting module).
 */
function isTdzBinding(binding: Binding): boolean {
	return (
		!binding.undeclared &&
		!binding.imported &&
		(binding.kind === "let" || binding.kind === "const") &&
		binding.declarationNode?.type !== "FunctionDeclaration"
	);
}

/**
 * Whether accessing this binding must guard against the temporal dead zone.
 * Mirrors the read-side condition in compileStaticIdentifier: a lexical binding
 * whose slot may still hold EMPTY, or any binding reached while compiling a
 * parameter default (an earlier-declared parameter is initialized, a later one
 * is not, and only the runtime EMPTY check can tell them apart).
 */
function bindingNeedsTdzGuard(fn: CoreFrontendFunction, binding: Binding): boolean {
	return (
		!binding.undeclared && (isTdzBinding(binding) || (fn.inParameterExpression ?? false))
	);
}

/**
 * PutValue → SetMutableBinding on a still-uninitialized lexical binding is a
 * ReferenceError, and the spec runs that check before the const-immutability
 * TypeError. Guard the value already loaded from the binding's slot — the read a
 * compound/update/logical form performs anyway — so the check reuses that load.
 * A no-op once the slot holds a real value.
 */
function emitTdzGuard(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	block: CoreFrontendBlock,
	binding: Binding,
	current: number,
) {
	if (!bindingNeedsTdzGuard(fn, binding)) {
		return;
	}
	block.emitter.emit({
		type: "throwIfTdz",
		registers: [current],
		nameStringIndex: getOrCreateStringConstant(program, binding.name),
	});
}

/**
 * The same guard for a write path that does not otherwise read the target (a
 * plain `=` or a destructuring-assignment leaf): load the current slot value
 * purely to check the EMPTY sentinel before the store. The load is deferred past
 * the predicate so an undeclared binding never allocates a slot.
 */
function emitWriteTdzGuard(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	block: CoreFrontendBlock,
	binding: Binding,
	hostGlobalLocation: BindingLocation | null,
) {
	if (!bindingNeedsTdzGuard(fn, binding)) {
		return;
	}
	const location = hostGlobalLocation ?? getOrCreateBindingLocation(program, fn, binding);
	emitTdzGuard(
		program,
		fn,
		block,
		binding,
		loadRegisterFromLocation(fn, block, location),
	);
}

/**
 * Build an ES module namespace exotic object for `import * as ns from "m"` and
 * store it into the local binding. The runtime serves each export live from its
 * global slot (with TDZ enforcement) plus a @@toStringTag of "Module"; names
 * arrive already sorted from the linker. Exporters are module-top-level (global)
 * bindings; any that somehow are not are skipped.
 */
function emitDeferredModuleNamespaceInits(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	block: CoreFrontendBlock,
): void {
	const files = program.filesByPath;
	const initialized = new Set<string>();
	for (const imports of program.namespaceImports.values()) {
		for (const namespaceImport of imports) {
			if (!namespaceImport.deferred || initialized.has(namespaceImport.module)) continue;
			initialized.add(namespaceImport.module);
			const target = files.get(namespaceImport.module);
			if (!target || target.commonjs) continue;

			const targetIndex = compileFileInit(program, target);
			const namespace = emitNamespaceObjectRegister(
				program,
				fn,
				block,
				namespaceImport.exports,
			);
			const initFn =
				targetIndex >= 0 ? nextCoreVariable(fn) : compileUndefined(fn, { block });
			if (targetIndex >= 0) {
				block.emitter.emit({
					type: "createFunction",
					registers: [initFn],
					functionIndex: targetIndex,
				});
			}
			const callee = nextCoreVariable(fn);
			block.emitter.emit({
				type: "loadIntrinsic",
				registers: [callee],
				intrinsic: "__configureDeferredNamespace",
			});
			const cursor = { block };
			const configured = nextCoreVariable(fn);
			block.emitter.emit({
				type: "call",
				registers: [
					configured,
					callee,
					compileUndefined(fn, cursor),
					namespace,
					initFn,
					compileGlobalIndex(
						fn,
						cursor,
						getDynamicModuleStatusSlot(program, namespaceImport.module),
					),
					compileGlobalIndex(
						fn,
						cursor,
						getModuleEvaluationErrorSlot(program, namespaceImport.module),
					),
					compileGlobalIndex(
						fn,
						cursor,
						getModuleEvaluationRecordSlot(program, namespaceImport.module),
					),
					compileGlobalIndex(fn, cursor, getModuleEvaluationContextSlot(program)),
				],
			});
			block.emitter.emit({
				type: "storeGlobal",
				registers: [namespace],
				index: getDeferredModuleNamespaceSlot(program, namespaceImport.module),
			});
		}
	}
}

function emitNamespaceObject(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	block: CoreFrontendBlock,
	binding: Binding,
	exports: Array<{ name: string; exporter: Binding }>,
	modulePath: string,
) {
	const namespace = emitNamespaceObjectRegister(program, fn, block, exports, modulePath);
	const location = getOrCreateBindingLocation(program, fn, binding);
	storeRegisterAtLocation(block, location, namespace);
}

function emitRequiredEsmValue(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	block: CoreFrontendBlock,
	modulePath: string,
): number {
	const exports = program.moduleNamespaces.get(modulePath) ?? [];
	const override = exports.find((entry) => entry.name === "module.exports");
	if (override === undefined)
		return emitNamespaceObjectRegister(program, fn, block, exports, modulePath);
	// A source builtin can publish a CommonJS override and still needs its
	// live ESM namespace when the runtime loader first evaluates its provider.
	if (nativeRuntimeEval(program) && canonicalNodeHostModuleId(modulePath) === modulePath)
		emitNamespaceObjectRegister(program, fn, block, exports, modulePath);
	return loadRegisterFromLocation(
		fn,
		block,
		getOrCreateBindingLocation(program, fn, override.exporter),
	);
}

function emitNamespaceObjectRegister(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	block: CoreFrontendBlock,
	exports: Array<{ name: string; exporter: Binding }>,
	modulePath?: string,
): number {
	const entries: Array<{ nameStringIndex: number; slot: number }> = [];
	for (const { name, exporter } of exports) {
		const location = getOrCreateBindingLocation(program, fn, exporter);
		if (location.type !== "global") {
			continue;
		}
		entries.push({
			nameStringIndex: getOrCreateStringConstant(program, name),
			slot: location.index,
		});
	}

	let cacheSlot = -1;
	if (modulePath !== undefined) {
		const existing = program.moduleNamespaceSlot.get(modulePath);
		cacheSlot = existing ?? program.nextGlobalIndex++;
		program.moduleNamespaceSlot.set(modulePath, cacheSlot);
	}
	const namespace = nextCoreVariable(fn);
	block.emitter.emit({
		type: "createModuleNamespace",
		cacheSlot,
		registers: [namespace],
		exports: entries,
	});

	if (
		modulePath !== undefined &&
		nativeRuntimeEval(program) &&
		canonicalNodeHostModuleId(modulePath) === modulePath
	) {
		const cursor = { block };
		const callee = nextCoreVariable(fn);
		block.emitter.emit({
			type: "loadIntrinsic",
			registers: [callee],
			intrinsic: "__dynamicImport",
		});
		const specifier = compileStaticString(program, fn, cursor, modulePath);
		const canonical = nextCoreVariable(fn);
		// Supply a namespace receiver to intern the compiled instance synchronously.
		block.emitter.emit({
			type: "call",
			registers: [canonical, callee, namespace, specifier],
		});
		return canonical;
	}
	return namespace;
}

function loadRegisterFromLocation(
	fn: CoreFrontendFunction,
	block: CoreFrontendBlock,
	location: BindingLocation,
) {
	const destination = nextCoreVariable(fn);
	switch (location.type) {
		case "local": {
			block.emitter.emit({
				type: "loadLocal",
				registers: [destination],
				index: location.index,
			});
			break;
		}
		case "global": {
			block.emitter.emit({
				type: "loadGlobal",
				registers: [destination],
				index: location.index,
			});
			break;
		}
		case "captured": {
			block.emitter.emit({
				type: "loadCaptured",
				registers: [destination],

				functionIndex: location.functionIndex,
				index: location.index,
			});
			break;
		}
		case "globalProperty": {
			block.emitter.emit({
				type: "loadGlobalProperty",
				registers: [destination],
				nameStringIndex: location.nameStringIndex,
			});
			break;
		}
	}

	return destination;
}

function getArgumentsBinding(
	fn: CoreFrontendFunction,
	node:
		| ESTree.FunctionDeclaration
		| ESTree.FunctionExpression
		| ESTree.ArrowFunctionExpression,
) {
	if (node.type === "ArrowFunctionExpression") {
		return undefined;
	}

	const scope = fn.semanticFile.nodeToScope.get(node);
	const implicit = scope?.bindings.find((binding) => binding.implicit === "arguments");
	if (implicit) {
		return implicit;
	}

	// An explicit `var arguments` reuses the function's arguments-object binding;
	// a parameter or named-function self binding named arguments shadows it.
	const parameterNodes = new Set<ESTree.Node>(node.params);
	if (
		scope?.bindings.some(
			(binding) =>
				binding.name === "arguments" &&
				binding.declarationNode !== undefined &&
				parameterNodes.has(binding.declarationNode),
		)
	) {
		return undefined;
	}
	const explicit = scope?.bindings.find(
		(binding) =>
			binding.name === "arguments" &&
			binding.kind === "var" &&
			binding.declarationNode !== node &&
			(!binding.declarationNode || !parameterNodes.has(binding.declarationNode)),
	);
	if (explicit) {
		return explicit;
	}

	const bodyScope =
		node.body?.type === "BlockStatement"
			? fn.semanticFile.nodeToScope.get(node.body)
			: undefined;
	return bodyScope?.bindings.find(
		(binding) => binding.name === "arguments" && binding.kind === "var",
	);
}

/**
 * The implicit lexical-`this` binding a non-arrow function exposes for nested
 * arrows to capture, or undefined. Arrows never own one (they inherit `this`).
 */
function getLexicalThisBinding(
	fn: CoreFrontendFunction,
	node:
		| ESTree.FunctionDeclaration
		| ESTree.FunctionExpression
		| ESTree.ArrowFunctionExpression,
) {
	if (node.type === "ArrowFunctionExpression") {
		return undefined;
	}

	const scope = fn.semanticFile.nodeToScope.get(node);
	return scope?.bindings.find((binding) => binding.implicit === "this");
}

/**
 * The implicit lexical-`new.target` binding a non-arrow function exposes for
 * nested arrows to capture, or undefined. Arrows never own one.
 */
function getLexicalNewTargetBinding(
	fn: CoreFrontendFunction,
	node:
		| ESTree.FunctionDeclaration
		| ESTree.FunctionExpression
		| ESTree.ArrowFunctionExpression,
) {
	if (node.type === "ArrowFunctionExpression") {
		return undefined;
	}

	const scope = fn.semanticFile.nodeToScope.get(node);
	return scope?.bindings.find((binding) => binding.implicit === "new.target");
}

function compileLiteral(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	cursor: CoreFrontendCursor,
	literal: ESTree.Literal,
): number {
	if (
		typeof literal.value === "number" &&
		Number.isInteger(literal.value) &&
		literal.value >= -2147483648 &&
		literal.value <= 2147483647
	) {
		return compileNumberLiteral(fn, cursor, literal.value);
	}

	if (typeof literal.value === "number") {
		// Every remaining number — finite non-integers, integers outside the i32
		// range, AND non-finite values like Infinity from an overflowing literal
		// (e.g. `1e309`) — materializes as an f64. Previously non-finite literals
		// fell through to `return -1` and were silently dropped (the store/call
		// read register -1), corrupting the value.
		const destination = nextCoreVariable(fn);
		cursor.block.emitter.emit({
			type: "createF64",
			registers: [destination],
			value: literal.value,
		});

		return destination;
	}

	if (typeof literal.value === "boolean") {
		const destination = nextCoreVariable(fn);
		cursor.block.emitter.emit({
			type: "createBoolean",
			registers: [destination],
			value: literal.value,
		});

		return destination;
	}

	if (typeof literal.value === "string") {
		const destination = nextCoreVariable(fn);
		cursor.block.emitter.emit({
			type: "createString",
			registers: [destination],
			stringIndex: getOrCreateStringConstant(program, literal.value),
		});

		return destination;
	}

	if (typeof literal.value === "bigint") {
		const destination = nextCoreVariable(fn);
		cursor.block.emitter.emit({
			type: "createBigint",
			registers: [destination],
			bigintIndex: getOrCreateBigintConstant(program, literal.value),
		});

		return destination;
	}

	if (literal.value === null) {
		const destination = nextCoreVariable(fn);
		cursor.block.emitter.emit({
			type: "createNull",
			registers: [destination],
		});

		return destination;
	}

	// A regex literal `/pattern/flags` lowers to `new %RegExp%(pattern, flags)`.
	// Using the RegExp intrinsic (not a global lookup) matches the spec: a literal
	// always uses the original %RegExp%, immune to reassigning the global binding.
	// (The compiled matcher is rebuilt per evaluation; a per-site cache is a
	// possible later optimization.)
	if ("regex" in literal && literal.regex) {
		program.languageInstallers.add(REGEXP_INSTALLER);
		const constructor = nextCoreVariable(fn);
		cursor.block.emitter.emit({
			type: "loadIntrinsic",
			registers: [constructor],
			intrinsic: "RegExp",
		});
		const patternReg = compileStaticString(program, fn, cursor, literal.regex.pattern);
		const flagsReg = compileStaticString(program, fn, cursor, literal.regex.flags);
		const destination = nextCoreVariable(fn);
		cursor.block.emitter.emit({
			type: "construct",
			registers: [destination, constructor, patternReg, flagsReg],
		});

		return destination;
	}

	return -1;
}

function compileUndefined(fn: CoreFrontendFunction, cursor: CoreFrontendCursor) {
	const destination = nextCoreVariable(fn);
	cursor.block.emitter.emit({
		type: "createUndefined",
		registers: [destination],
	});

	return destination;
}

function compileNumberLiteral(
	fn: CoreFrontendFunction,
	cursor: CoreFrontendCursor,
	value: number,
) {
	const destination = nextCoreVariable(fn);
	cursor.block.emitter.emit({
		type: "createNumber",
		registers: [destination],

		value,
	});

	return destination;
}

export function getOrCreateStringConstant(program: CoreFrontendContext, value: string) {
	const existing = program.stringConstantToIndex.get(value);
	if (existing !== undefined) {
		return existing;
	}

	const codeUnits = [];
	for (let i = 0; i < value.length; i++) {
		codeUnits.push(value.charCodeAt(i));
	}

	const index = program.stringConstants.push(codeUnits) - 1;
	program.stringConstantToIndex.set(value, index);
	return index;
}

function getOrCreateSourcePosition(
	program: CoreFrontendContext,
	line: number,
	column: number,
): number {
	const key = `${line}:${column}`;
	const existing = program.sourcePositionToIndex.get(key);
	if (existing !== undefined) {
		return existing;
	}

	const index = program.sourcePositions.push({ line, column }) - 1;
	program.sourcePositionToIndex.set(key, index);
	return index;
}

/**
 * Emit a source-position marker for `node` into `block`. A no-op when the node
 * carries no location (synthesized nodes). The marker sets the source position
 * inherited by every following instruction until the next marker.
 */
function emitSourcePos(
	program: CoreFrontendContext,
	block: CoreFrontendBlock,
	node: ESTree.Node,
): void {
	const loc = node.loc;
	if (!loc) {
		return;
	}

	block.emitter.emit({
		type: "sourcePos",
		pos: getOrCreateSourcePosition(program, loc.start.line, loc.start.column),
	});
}

function getOrCreateBigintConstant(program: CoreFrontendContext, value: bigint) {
	const existing = program.bigintConstantToIndex.get(value);
	if (existing !== undefined) {
		return existing;
	}

	const index = program.bigintConstants.push(value) - 1;
	program.bigintConstantToIndex.set(value, index);
	return index;
}

/** Allocate a logical variable; the Core constructor resolves it to SSA values. */
function nextCoreVariable(fn: CoreFrontendFunction) {
	return fn.nextCoreVariable++;
}

/**
 * Get or create a binding location.
 * We use incremental indices to assign unique locations to bindings. Memoizing the location
 * per binding.
 */
function getOrCreateBindingLocation(
	program: CoreFrontendContext,
	fn: CoreFrontendFunction,
	binding: Binding,
) {
	if (
		(binding.undeclared && !compilerPrivateIntrinsics.has(binding.name)) ||
		isDirectEvalVarBindingValue(program, fn, binding)
	) {
		return globalPropertyLocation(program, binding.name);
	}
	let location = program.bindingToStorage.get(binding);
	if (!location) {
		switch (binding.scopedTo) {
			case "local": {
				location = {
					type: "local",
					index: fn.nextLocalIndex++,
				};
				break;
			}
			case "captured": {
				location = {
					type: "captured",
					functionIndex: fn.functionIndex,
					index: fn.nextCapturedIndex++,
				};
				break;
			}
			case "global": {
				if (isScriptGlobalProperty(program, fn.semanticFile, binding)) {
					location = {
						type: "globalProperty",
						nameStringIndex: getOrCreateStringConstant(program, binding.name),
					};
				} else {
					location = {
						type: "global",
						index: program.nextGlobalIndex++,
					};
				}
				break;
			}
			default:
				throw new Error(
					`Unknown binding scope: ${binding.scopedTo} ${binding.name} ${binding.kind}`,
				);
		}

		program.bindingToStorage.set(binding, location);
	}

	return location;
}

/**
 * Store register at a binding location.
 */
function storeRegisterAtLocation(
	block: CoreFrontendBlock,
	location: BindingLocation,
	register: number,
) {
	switch (location.type) {
		case "local": {
			block.emitter.emit({
				type: "storeLocal",
				registers: [register],
				index: location.index,
			});
			break;
		}
		case "global": {
			block.emitter.emit({
				type: "storeGlobal",
				registers: [register],
				index: location.index,
			});
			break;
		}
		case "captured": {
			block.emitter.emit({
				type: "storeCaptured",
				registers: [register],

				functionIndex: location.functionIndex,
				index: location.index,
			});
			break;
		}
		case "globalProperty": {
			block.emitter.emit({
				type: "storeGlobalProperty",
				registers: [register],
				nameStringIndex: location.nameStringIndex,
			});
			break;
		}
	}
}

/**
 * Things like if-statements don't need a full block body so might be bare statements.
 * We convert them to an array so we can keep if simple signature when compiling blocks.
 */
function normalizeStatementOrBlock(statement: ESTree.Statement) {
	if (statement.type === "BlockStatement") {
		return statement.body;
	}

	return [statement];
}
