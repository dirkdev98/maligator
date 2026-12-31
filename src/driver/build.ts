import { accessSync, constants, lstatSync, mkdtempSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { embeddedLibrarySource } from "#driver/embedded";
import { pinnedLinker } from "#driver/linker";
import { SOURCE_NODE_MODULES } from "../../contracts/runtime/host-modules.ts";
import { CommandProducers, producerTasks } from "../asset-producers.ts";
import type { EmbedDeclaration, EmbedRequest } from "../asset-producers.ts";
import { collectEmbeddedAssets } from "../assets.ts";
import { BuildConfigError } from "../build-config-error.ts";
import {
	assertEvalRegexp,
	DEFAULT_EXPORT_CONDITIONS,
	HELPER_MODULE,
	resolveBuildConfig,
} from "../build-config-values.ts";
import {
	createCacheArtifactScope,
	releaseCacheArtifactScope,
	withCacheArtifactScope,
} from "../cache-management.ts";
import type { CacheArtifactScope } from "../cache-management.ts";
import { definitionSymbol, stampOrigin } from "../compiler/abi.ts";
import type { SourceOrigin } from "../compiler/abi.ts";
import type {
	FamilySummary,
	UseAt,
	ImportRecord,
	ModuleOutline,
} from "../compiler/analyzed-module.ts";
import {
	detectCommonJSExports,
	forwardsNames,
	isCommonJSNamedExport,
} from "../compiler/commonjs-exports.ts";
import type { TargetOptions } from "../compiler/compile.ts";
import {
	changesImported,
	EVERY_OBJECT,
	namesObject,
} from "../compiler/constant-objects.ts";
import type { ImportedChanges } from "../compiler/constant-objects.ts";
import { CompileError } from "../compiler/diagnostics.ts";
import type { Diagnostic } from "../compiler/diagnostics.ts";
import { elfSymbol } from "../compiler/elf.ts";
import { EMBED_REQUEST_PREFIX } from "../compiler/embed-requests.ts";
import { EntryContradiction } from "../compiler/entries.ts";
import {
	asksExport,
	bindingKey,
	changedByKey,
	changedName,
	changesKey,
	constantKey,
	ExportMemo,
	exportShape,
	memberId,
	memberName,
	Question,
	resolveExport,
} from "../compiler/exports.ts";
import type { ReadKey } from "../compiler/exports.ts";
import {
	bindingModule,
	constantReads,
	familyDiagnostics,
	familyInputs,
	importRejection,
	moduleLinkDiagnostics,
	namespaceRequests,
	needsModuleRecords,
	omitInitializer,
	refreshConstants,
	sameDefinition,
	solveProgram,
} from "../compiler/facts.ts";
import type {
	FamilyInputs,
	InputScope,
	ProgramPackages,
	LaunchedModule,
	LaunchScope,
	ProgramFacts,
	ProgramScope,
	SolvedConstant,
} from "../compiler/facts.ts";
import { fileGoal } from "../compiler/frontend/module-goal.ts";
import type { FileGoal } from "../compiler/frontend/module-goal.ts";
import { objectTraits, reachesAlike, reachObjects } from "../compiler/global-reach.ts";
import type { ObjectTraits, Reached, ReachedBy } from "../compiler/global-reach.ts";
import {
	familySymbol,
	importFailures,
	importsSource,
	isEntryRole,
	isLibraryModule,
	isProjectModule,
	isTypeScript,
	LIBRARY_MODULE_PREFIX,
	startsThread,
	loadedFile,
	MODULE_BODY,
	MODULE_INSTANTIATE,
	SCRIPT_MODULE_PREFIX,
	scriptFile,
} from "../compiler/graph.ts";
import type { DataType, ImportResolver, ModuleRole } from "../compiler/graph.ts";
import { exportedMembers } from "../compiler/language-members.ts";
import { numberLayouts } from "../compiler/layout-symbols.ts";
import type { LimitsName } from "../compiler/limits.ts";
import { literalLocaleOf } from "../compiler/literal-locales.ts";
import type { LockedWrite } from "../compiler/locked-write-policy.ts";
import { GLOBAL_OBJECT } from "../compiler/member-installers.ts";
import type { LanguageMember } from "../compiler/member-installers.ts";
import {
	namespaceRequired,
	mentionsAlike,
	sealGraph,
	unreachedUnits,
} from "../compiler/module-graph.ts";
import type {
	ModuleGraphFacts,
	ModuleLinks,
	ModuleReach,
	GraphLinks,
	ReachLinks,
	SealedGraph,
} from "../compiler/module-graph.ts";
import {
	canonicalHostSpecifier,
	COMPILER_IDENTITY_MODULE,
	hostImportKey,
	hostImportSlot,
	INTERNAL_WORKERS_MODULE,
	isPlatformSourceModule,
	PLATFORM_FILE_PREFIX,
	PROCESS_MODULE,
	sourceNodeModule,
	WORKERS_MODULE,
} from "../compiler/node-host.ts";
import {
	importCandidate,
	PackageResolutionError,
	Packages,
	publishedContents,
	sourceFingerprint,
} from "../compiler/packages.ts";
import type { ProgramPackage } from "../compiler/packages.ts";
import { assembleImage } from "../compiler/portable.ts";
import { directoryName } from "../compiler/posix-path.ts";
import { changedAnswers, ProgramIndex, viewOf } from "../compiler/program-index.ts";
import type { AllocationMode } from "../compiler/regalloc.ts";
import { addonImport, moduleFile } from "../compiler/request-names.ts";
import type { RequestAliases } from "../compiler/request-names.ts";
import { verifySymbolClosure } from "../compiler/verify.ts";
import {
	FFI_NATIVE_LINK_REQUIRED,
	ffiExportSymbol,
	ffiModuleName,
} from "../ffi/module-contract.ts";
import type { NativeFfi } from "../ffi/native.ts";
import { lookupPlatformModule } from "../platform/catalog.ts";
import type { PlatformData } from "../platform/catalog.ts";
import {
	executionData,
	executionTarget,
	hostExecutionTarget,
	resolveExecution,
} from "../platform/execution.ts";
import type { Execution } from "../platform/execution.ts";
import { removeAtProcessEnd, removeBeforeProcessEnd } from "../process-scratch.ts";
import {
	identityOf,
	recordKey,
	sameIdentity,
	segmentMembers,
	segmentPayload,
	sha256,
	StagedSegments,
	Store,
	STORE_FAULTS,
	unchangedSince,
} from "../store/store.ts";
import type { FileIdentity, StoreFault } from "../store/store.ts";
import {
	assetDeclaration,
	assetModuleId,
	encodeAssetTable,
	observeLiveAsset,
	resolveAsset,
} from "./assets.ts";
import { componentArchive, stateBytesOf } from "./component.ts";
import type { ComponentSummary } from "./component.ts";
import { destinationOf, StaleInput } from "./destination.ts";
import type { Destination, ProgramOutput } from "./destination.ts";
import { compilerCheckout, compilerIdentity, hashCompilerSources } from "./identity.ts";
import { PatchDeclined, PublishedImage } from "./image/image.ts";
import type { FamilyChange, PreparedPatch } from "./image/image.ts";
import {
	countedInstallerUses,
	countInstallerUses,
	EVAL_CODE_USE,
	GLOBAL_OBJECT_USE,
	INSTALLERS,
	LEFT_OUT,
	leftOutNames,
	mergeGlobals,
	reachedUses,
	selectInstallers,
} from "./image/installers.ts";
import type {
	EngineSelection,
	GlobalUse,
	InstallerCause,
	InstallerUse,
	InstallerUseCounts,
} from "./image/installers.ts";
import type { PublishedText } from "./image/relocations.ts";
import { Observer, readInputState, unchangedInput } from "./inputs.ts";
import type { InputState, Observation, ObservedSource, RecordedInput } from "./inputs.ts";
import {
	INTL_DATA_SYMBOL,
	intlDataTable,
	intlServices,
	resolveIntlData,
} from "./intl-data.ts";
import type { IntlData } from "./intl-data.ts";
import {
	assetTableObject,
	confirmUnchanged,
	constantObject,
	layoutObject,
	linkAndPublish,
	patchAndPublish,
	PUBLISH_FAULTS,
	readProduct,
	republish,
	directoryUrl,
	sourceRoot,
	writeAndPublish,
} from "./link.ts";
import type {
	CommittedProduct,
	Publication,
	PublishFault,
	PublishedProduct,
} from "./link.ts";
import {
	nativeTargetForPack,
	readPackManifest,
	readVerifiedPack,
	resolvePack,
} from "./pack.ts";
import type {
	PackTarget,
	PrimordialPolicy,
	RuntimeCompilerComponent,
	RuntimePack,
} from "./pack.ts";
import { LostJob, SCHEDULER_FAULTS, Scheduler } from "./pool.ts";
import type { JobPlacement, JobResult, SchedulePolicy, SchedulerFault } from "./pool.ts";
import { bucketRecords } from "./portable.ts";
import {
	familiesOf,
	inputsDigest,
	keepsCalls,
	OUTPUT_FAULTS,
	nodeSurfacePlatform,
} from "./protocol.ts";
import type {
	CompileRequest,
	FamilyOutput,
	JobRequest,
	OutputFault,
	OutputRequest,
	ProductKind,
	ResidentRequest,
} from "./protocol.ts";
import {
	importedBuiltins,
	importMetaResolution,
	ModuleAliases,
	NO_ALIASES,
	RealPaths,
	sameResolution,
} from "./resolve.ts";
import type { NamedRequest, Resolution } from "./resolve.ts";
import { Trace } from "./trace.ts";
import type { Counter } from "./trace.ts";

/**
 * `full` keeps every record; `keys` computes record keys and encodes records but
 * writes none; `off` computes no keys, reads no records and links from a scratch
 * directory, so it measures what persistence costs a cold build.
 */
export type Persistence = "full" | "keys" | "off";

type BuildFault = SchedulerFault | PublishFault | StoreFault | OutputFault;

/** Throws the output fault when the build enters `kind`'s work. */
function enterOutput(options: BuildOptions, kind: ProductKind, work: string): void {
	if (options.fault === `refuse-${kind}-output`)
		throw new Error(`test fault: the build entered the ${work}`);
}

/** The fault of `faults` the build was asked for, as an option of the layer that injects it. */
function outputFault(fault: BuildFault | undefined): {
	readonly outputFault?: OutputFault;
} {
	const selected = OUTPUT_FAULTS.find((name) => name === fault);
	return selected === undefined ? {} : { outputFault: selected };
}

function selectFault<T extends BuildFault>(
	faults: ReadonlyArray<T>,
	fault: BuildFault | undefined,
): { readonly fault?: T } {
	const selected = faults.find((name) => name === fault);
	return selected === undefined ? {} : { fault: selected };
}

export interface BuildOptions {
	readonly entry: string;
	/** A file to replace, or a program that the command runs itself. */
	readonly output: string | ProgramOutput;
	/** Sets the root for a generated entry in the project build cache. */
	readonly projectRoot?: string;
	/**
	 * What the program believes its sources lie under, for `import.meta.url` and stack
	 * traces, instead of the directory they were built from.
	 */
	readonly sourceRoot?: string;
	readonly conditions?: ReadonlyArray<string>;
	/** What to resolve instead of an exact specifier. A target that names a file is absolute. */
	readonly aliases?: Readonly<Record<string, string>>;
	/**
	 * Script goals by absolute source path. The entry, and each file the entry module
	 * imports statically, runs as a Script when it has a goal here, in import order.
	 * Every other import of such a file loads its Module record, as for any file.
	 */
	readonly scriptGoals?: Readonly<Record<string, "sloppy" | "strict">>;
	/**
	 * `native` (the default) links an executable against the runtime pack; `portable`
	 * writes an image for a prebuilt runner and encodes no machine code; `component`
	 * writes the machine code of a program for another one to link, see `component.ts`.
	 */
	readonly product?: ProductKind | "component";
	/**
	 * The runtime pack manifest. A portable build reads it only when eval is enabled,
	 * for the runtime compiler component its runner must provide.
	 */
	readonly pack?: string;
	readonly ffi?: NativeFfi;
	/**
	 * The first file that these options were computed from and that changed since. Such a
	 * change stops the publication like one of the sources, so a build that loaded its
	 * settings before an edit never replaces the product of one that loaded them after it.
	 */
	readonly changedSettings?: () => string | undefined;
	readonly execution?: Execution;
	/** A CLI command may keep its producers alive while the application runs. */
	readonly assetProducers?: CommandProducers;
	/** Native builds default to the pack policy. Portable images default to locked. */
	readonly primordials?: PrimordialPolicy;
	readonly realms?: boolean;
	readonly engine?: EngineSelection;
	/**
	 * Build configuration file for the internal driver, supplying engine policy and
	 * defaults for realms and primordials. It must be one literal object: the driver
	 * reads it again before each build, and running a program for it is the product
	 * CLI's job.
	 */
	readonly config?: string;
	/** A fixture's own `main`, linked with the compiled program and runtime pack. */
	readonly fixtureEntry?: {
		readonly object: Uint8Array;
		/** What it needs of the system besides the names the pack lists for itself. */
		readonly linkArgs: ReadonlyArray<string>;
	};
	/**
	 * Where a macOS link writes its map. The map doesn't change the product, so a build
	 * that reuses an earlier one writes none.
	 */
	readonly linkMap?: string;
	/** Publish the live values at collecting boundaries. */
	readonly preciseRoots?: true;
	/**
	 * The target a native build is for, which the pack must be prepared for; the
	 * pack's own target when unset.
	 */
	readonly target?: PackTarget;
	readonly store: string;
	readonly schedule: SchedulePolicy;
	readonly persistence: Persistence;
	/** Test-only seed that shuffles job order and delays completions. */
	readonly perturb?: number;
	readonly fault?: BuildFault;
	readonly measureTransport?: boolean;
	/** Lists every family of the product in the trace, reading records of reused modules. */
	readonly listFamilies?: boolean;
	/**
	 * Omits symbols meant for native debuggers. JavaScript stack traces use their own
	 * tables. Development links keep the symbols needed to patch code.
	 */
	readonly stripped?: boolean;
	/**
	 * Names in the trace the use that selects each runtime installer of a linked product,
	 * reading records of reused modules.
	 */
	readonly explainLinking?: boolean;
	/**
	 * `development` links leave free text before the program,
	 * and an edit that only changes family code patches the previous executable
	 * instead of linking; only an arm64 Mach-O target supports it. `production`, the
	 * default, never accepts such a product as unchanged, so its output stays
	 * byte-identical to a clean link. `auto` is development where the target supports
	 * it and production elsewhere.
	 */
	readonly placement?: Placement | "auto";
	/**
	 * Test-only: what a differential test compares allocated code with. `spill-only`
	 * encodes native families with every value in its frame slot, `narrow` with the few
	 * registers of x64 and garbage in whatever an operation may change, and
	 * `narrow-spill-only` with both.
	 */
	readonly allocation?: AllocationMode;
	/**
	 * For measurements only: how much the compiler may spend on optimizing a function, to
	 * see what a program would gain before the `standard` limits change.
	 */
	readonly limits?: LimitsName;
	/** The process ends after this build, which then doesn't wait for idle helpers to end. */
	readonly processEnds?: boolean;
}

/** How the published executable was placed; see `BuildOptions.placement`. */
export type Placement = "production" | "development";

/**
 * `unchanged`: inputs and executable verified, nothing else ran. `relinked`: inputs
 * unchanged, executable missing or damaged, reassembled from verified records.
 * `built`: at least one module was reconsidered.
 */
export type BuildMode = "unchanged" | "relinked" | "built";

export interface BuildOutcome {
	readonly mode: BuildMode;
	readonly product: PublishedProduct;
	readonly trace: Trace;
}

/** A write to a locked built-in and the module it is in, which diagnostics name alike. */
export interface LockedWriteAt extends LockedWrite {
	readonly file: string;
}

/** A family as records keep it: no thread, no timing, and its inputs only in its key. */
type FamilyRecord = FamilyOutput extends infer Output
	? Output extends unknown
		? Omit<Output, "worker" | "name" | "inputs">
		: never
	: never;

interface FamilyState {
	readonly name: string;
	readonly key: string;
	readonly output: FamilyRecord;
}

/**
 * What one source revision of a module produced: its outline and the families
 * emitted for it, newest first. Families keep entries for earlier facts, so a change
 * that is later undone finds its records again.
 */
interface ModuleRecord {
	readonly outline: ModuleOutline;
	readonly families: ReadonlyArray<FamilyState>;
	/** What the build that wrote the record asked other modules to resolve the first families. */
	readonly asked?: Asked;
}

interface ResidentModuleRecord {
	readonly key: string;
	readonly value: ModuleRecord;
}

type CommonJSDiscovery = NonNullable<JobResult["reply"]["commonJSDiscovery"]>;
type CommonJSExports = Required<Pick<Node, "commonJSExports" | "reexports">>;

/**
 * Who asked what when a module was resolved, so that a changed answer leads to the
 * families that rest on it without a look at the others. The record can come from a
 * build of another program, so it only counts for a head that names the same digest.
 */
interface Asked {
	/** Digest over the keys of the families and `by`. */
	readonly digest: string;
	/** How many of the record's families were resolved, which come first. */
	readonly families: number;
	/** The positions of those that asked, by module id and question; see `LINKS`. */
	readonly by: Askers;
}

type Askers = Readonly<Record<string, Lists<number>>>;

/** The position in `Askers` that stands for linking the module's imports. */
const LINKS = -1;

/** One link input: an archive holding exactly the current families of a module. */
interface Bucket {
	/**
	 * Digest over the member object digests, with the origins a link stamps, in link order.
	 * It tells that nothing has to be assembled again, not that two archives differ: an
	 * object keeps the digest it was emitted under when its declaration moves, so a build
	 * that emitted it there names the same bytes differently.
	 */
	readonly members: string;
	/** Store segment that is the archive, so equal archives hold equal bytes. */
	readonly archive: string;
}

/** A request in the module's source and the module it loads, by id. */
interface ImportEdge {
	readonly specifier: string;
	/** Absent when the request finds nothing, which only fails when it runs. */
	readonly module?: string;
	readonly resolveOnly?: true;
}

/** A request with everything its outline says of it but its place in the source. */
type ImportUse = ImportEdge & Omit<ImportRecord, "line" | "column">;

/**
 * What the program takes from a module besides its imports, exports, constants and code:
 * how the module evaluates and what it can load or start.
 */
type ModuleTraits = ReturnType<typeof traitsOf>;

interface HeadModule {
	readonly id: string;
	readonly path: string;
	readonly role: ModuleRole;
	readonly script?: "sloppy" | "strict";
	/** Other code can reach it before its body has run, which its placement follows from. */
	readonly reachedEarly?: true;
	/** The declarations that its placement left out, since no code of the program mentions them. */
	readonly unreached?: ReadonlyArray<number>;
	readonly commonJS?: true;
	/** What a dynamic import of it rejects with, when it failed to load or link; see `importRejection`. */
	readonly importError?: string;
	readonly traits: ModuleTraits;
	/** What its code asks `import.meta.resolve` for, when it uses `import.meta` at all. */
	readonly queries?: ReadonlyArray<string>;
	readonly lockedWrites?: ModuleOutline["lockedWrites"];
	/** The other URLs that a thread starts it by. */
	readonly aliases?: ReadonlyArray<string>;
	/** The modules that threads start with at a URL it names, in the order it names them. */
	readonly starts?: ReadonlyArray<string>;
	/** The other files whose exports the names of a CommonJS module include, as module ids. */
	readonly reexports?: ReadonlyArray<string>;
	/**
	 * Its text told whether it is CommonJS, as its package doesn't. The answer holds for the
	 * same text, and only as long as the package leaves it to that.
	 */
	readonly detected?: true;
	/** The names in its own text, for a CommonJS module that asks for those of other files. */
	readonly discovery?: CommonJSDiscovery;
	/** The aliases its analysis applied, which belong to the key of its record. */
	readonly requestAliases?: RequestAliases;
	readonly digest: string;
	/** In source order. */
	readonly imports: ReadonlyArray<ImportUse>;
	readonly exports: ModuleOutline["exports"];
	/** The digest of `ModuleRecord.asked`, for a module that asked anything. */
	readonly asked?: string;
	/** The free globals its families use, which select the installers a link names. */
	readonly globals: ReadonlyArray<GlobalUse>;
	readonly languageMembers: ReadonlyArray<LanguageMember>;
	/** Whether the global object or `Intl` leaves one of its declarations. */
	readonly objects?: ObjectTraits;
	/** Its module constants as last solved. */
	readonly constants: ReadonlyArray<{ readonly name: string } & SolvedConstant>;
	readonly symbols: ReadonlyArray<string>;
	/** The layouts that its code looks for, which a link numbers with those of the others. */
	readonly layouts?: ReadonlyArray<string>;
	/** Mach-O text plans in symbol order for a fresh process opening the image. */
	readonly patch?: {
		readonly text: ReadonlyArray<PublishedText>;
		readonly helpers: ReadonlyArray<string>;
	};
	readonly bucket: Bucket;
}

/**
 * The snapshot a later build validates before it opens anything: every observed
 * input, the module graph with interfaces and link order, one bucket per module and
 * the published product. Family records stay in per-module records, so the head
 * stays small and an unchanged build reads nothing else. Who asked what of each module
 * and every solved constant let an edit reopen only the modules that consume what
 * changed.
 */
interface ProductHead extends HeadFields, HeadGraph {}

/** What the program is built around that follows from its modules' rows. */
interface ProgramTraits {
	/** The entry's launcher can fill namespace objects besides those of the modules in `workers`. */
	readonly namespaces?: true;
	/** Modules evaluate through their records, so the entry's launcher reads the whole graph. */
	readonly records?: true;
	/** Some module can import any other one by a name it computes. */
	readonly computedImports?: true;
	/** Some module evaluates others on demand. */
	readonly dynamic?: true;
}

/** The parts of a head whose size doesn't follow the program's. */
interface HeadFields {
	readonly installerUses: InstallerUseCounts;
	readonly installers: ReadonlyArray<string>;
	readonly assetDigest?: string;
	/** The Intl services the program links and what `IntlData` they came with. */
	readonly intl?: { readonly services: ReadonlyArray<string>; readonly digest: string };
	readonly traits: ProgramTraits;
	/** The real directory of the entry's package scope, which module ids are relative to. */
	readonly root: string;
	readonly entry: string;
	readonly product: {
		readonly digest: string;
		readonly size: number;
		readonly placement: Placement;
	};
	/**
	 * What the modules read of the global object and `Intl` across declarations, which
	 * selects installers like their own rows. It holds for a later build as long as the
	 * modules in `consulted` say the same to that search.
	 */
	readonly reach?: ObjectReach;
	/** The digest of the `Mentions` of its modules. */
	readonly mentions: string;
}

/**
 * What the code of each module of a graph mentions, by module id, in a blob named by its
 * digest. With that of every module, an edit that mentions other names tells which
 * declarations the program does without, and no module has to be opened for it. Other builds
 * don't need it, so it isn't part of the record that each of them reads.
 */
interface Mentions {
	readonly schema: typeof HEAD_SCHEMA;
	readonly modules: Readonly<Record<string, ModuleReach>>;
}

interface ObjectReach {
	readonly uses: ReadonlyArray<InstallerUse>;
	readonly consulted: ReadonlyArray<string>;
}

/** The parts of a head that grow with the module graph. */
interface HeadGraph {
	/**
	 * The modules a thread starts with, by id. The launcher evaluates a program that has
	 * any through a table of module records, and populates the namespaces of these.
	 */
	readonly workers?: ReadonlyArray<string>;
	/** Bytes read at real paths, and checked absences, such as package.json candidates. */
	readonly observations: ReadonlyArray<Observation>;
	/**
	 * How the entry and every import found its module's real path, by the path they
	 * named. Content observations cannot see a link retargeted to identical bytes,
	 * which still changes the module's identity and so what its own imports load.
	 */
	readonly resolutions: ReadonlyArray<Resolution>;
	/** In link order, which is JavaScript evaluation order. */
	readonly modules: ReadonlyArray<HeadModule>;
	readonly index: HeadIndex;
}

const HEAD_SCHEMA = 43;

/**
 * The graph of a head as a build that discovered it stored it, in a blob named by its
 * digest. Nothing changes one, so products and builds can share it.
 */
interface GraphBase extends HeadGraph {
	readonly schema: typeof HEAD_SCHEMA;
}

/**
 * How the graph of a head differs from its base. It holds every difference and not only
 * the last edit's, so a reader needs no other record, however many edits came between.
 * There is no form for a product that rests on other paths than its base. That takes an
 * edit that keeps the graph and asks where another package lies, which is rare enough to
 * store the graph again.
 */
interface GraphChanges {
	/** Entries that replace the one at their position in the base, as in `observations`. */
	readonly modules: Replacements<HeadModule>;
	readonly observations: Replacements<Observation>;
	/** The changed lists of `HeadIndex.readers`, empty for a module that has none left. */
	readonly readers: HeadIndex["readers"];
	/** The changed lists of `HeadIndex.constantReaders`, as in `readers`. */
	readonly constantReaders: HeadIndex["constantReaders"];
}

type Replacements<T> = ReadonlyArray<readonly [position: number, entry: T]>;

/**
 * The record a product's key names, and the one commit point of a head: replacing it is
 * what makes a build's graph current. `composedHead` makes the head of it and its base.
 */
interface ProductRecord extends HeadFields {
	readonly schema: typeof HEAD_SCHEMA;
	/** The digest of the `GraphBase`. */
	readonly graph: string;
	readonly changes?: GraphChanges;
}

/** The base of a head as this build read or wrote it, with what the head changes in it. */
interface StoredGraph {
	readonly digest: string;
	/** Encoded size of `base`. */
	readonly size: number;
	readonly base: GraphBase;
	readonly changes: GraphChanges | undefined;
}

/**
 * The share of its base that the changes of a head may take before a build stores the
 * graph again: a larger one costs every edit more, a smaller one stores bases more often.
 */
const CHANGES_SHARE = 1 / 4;

/**
 * The questions about a module that the same modules asked, with the positions of those.
 * Most modules share theirs with none, so this takes a third less of a head than a list
 * for each question, and every build reads the head.
 */
type AskedAlike = readonly [by: ReadonlyArray<number>, questions: ReadonlyArray<ReadKey>];

/**
 * Lookups into `ProductHead.modules`, persisted with them. An edit that keeps the
 * import graph shares them with the previous head and replaces only the lists its
 * modules changed, so a build never walks the graph to find a module or its
 * consumers. Lists are sorted, so a head does not depend on the order an edit
 * reached its modules in.
 */
interface HeadIndex {
	/** Positions of every module backed by the same observed file. */
	readonly sources: Readonly<Record<string, ReadonlyArray<number>>>;
	/** Real paths of package manifests, including targets of linked package.json files. */
	readonly linkedManifests: Readonly<Record<string, true>>;
	/** Position in `modules`, by module id. */
	readonly positions: Readonly<Record<string, number>>;
	/** What the links and families of modules asked of a module, by its id. */
	readonly readers: Lists<AskedAlike>;
	/** Bindings of the constants whose initializers read a constant, by binding. */
	readonly constantReaders: Readonly<Record<string, ReadonlyArray<string>>>;
	/**
	 * The modules that no chain of static imports reaches from the entry or from a module
	 * a thread starts with, by module id: they load on demand, so an error in one doesn't
	 * fail the build. An edit on the head's graph changes no import, so it keeps the set.
	 */
	readonly dynamicOnly: Readonly<Record<string, true>>;
	/** Positions of the CommonJS modules whose names include a file's exports, by its module id. */
	readonly reexporters: Readonly<Record<string, ReadonlyArray<number>>>;
	/**
	 * Positions in evaluation order, the modules that only run on demand after the entry.
	 * Absent when that is the link order, which also follows `require`, dynamic imports
	 * and worker entries.
	 */
	readonly evaluation?: ReadonlyArray<number>;
}

/**
 * What this machine verified about the files a head names: the identity of the
 * product, of each archive and of each input when a build last wrote or hashed their
 * bytes. A local record, since identities differ between machines and builds while the
 * head does not; see `unchangedSince`.
 */
interface Identities {
	/** With the product digest that the identity vouches for. */
	readonly product: { readonly digest: string; readonly identity: FileIdentity };
	/** By archive digest. */
	readonly archives: Readonly<Record<string, FileIdentity>>;
	/** By path. An input that isn't here is read again. */
	readonly inputs: Readonly<Record<string, RecordedInput>>;
}

/** A head with the identities recorded after it and the time they were written. */
export interface StoredHead {
	readonly head: ProductHead;
	readonly graph: StoredGraph;
	readonly identities:
		| { readonly value: Identities; readonly writtenNs: bigint }
		| undefined;
}

/** What a build does to have the destination hold its product, and why nothing less will do. */
type Replacement =
	| { readonly path: "kept"; readonly product: PublishedProduct }
	| {
			readonly path: "patch";
			readonly image: PublishedImage;
			readonly patch: PreparedPatch;
	  }
	| { readonly path: "link"; readonly because: string };

/** The previous product, found at the destination; `hashed` when its bytes were read. */
interface VerifiedProduct {
	readonly product: PublishedProduct;
	readonly hashed: boolean;
}

/**
 * State a resident watch session keeps between builds: warm workers, the head of
 * the last published product with its key, so a rebuild of that product neither
 * restarts threads nor rereads the head, what it last read of each input and found
 * resolving each path, and a model of the published executable that the next edit
 * patches. Every build still validates every input, from its bytes or from an
 * identity unchanged since they were read, and walks every resolution again. Without
 * persistence the session owns a scratch store that exists only to hand objects to
 * ld; workers keep writing to the root they started with, so it lives as long as
 * they do.
 */
export class BuildSession {
	#committed: { readonly key: string; readonly stored: StoredHead } | undefined;
	/**
	 * The record each module of the committed head last read or wrote. A graph change
	 * visits every module, and reading and parsing their records again cost more than
	 * the rest of that walk: 240 ms for the 47 MB of a 454-module program. They hold
	 * about 2.7 times their size on disk in heap.
	 */
	readonly #moduleRecords = new Map<string, ResidentModuleRecord>();
	/** Lookups into the committed head by path, built on first use. */
	#watched: CommittedPaths | undefined;
	readonly inputs = new Map<string, InputState>();
	/** What the last walk of each path a build of this session resolved found. */
	readonly resolutions = new Map<string, Resolution>();
	image: PublishedImage | undefined;
	/** Text the last development link needed besides its reserve, to size the next one. */
	unreservedTextBytes: number | undefined;
	/** Where the last build left an executable that an edit can patch, until `settle`. */
	unsettled: { readonly file: string; readonly storeRoot: string } | undefined;
	#scheduler: Scheduler | undefined;
	readonly #acceptedFamilies: Array<[number, number]> = [];
	#runtime: { readonly file: string; readonly identity: string } | undefined;
	#scratch: string | undefined;
	#notified: Set<string> | "any" | undefined;
	#cancelled = false;

	/** The head of the product this session last committed. */
	get stored(): StoredHead | undefined {
		return this.#committed?.stored;
	}

	/**
	 * The committed head when it belongs to the product `key` names. The key covers
	 * what shapes the product besides its observed inputs, such as the runtime pack,
	 * so a build whose pack changed at the same path starts from that product's own
	 * head, as a fresh process would.
	 */
	headFor(key: string): StoredHead | undefined {
		return this.#committed?.key === key ? this.#committed.stored : undefined;
	}

	/** Takes over what the build of `stored` knew of the inputs this session hasn't read. */
	recall({ head, identities }: StoredHead): void {
		for (const { path: file, digest } of head.observations) {
			if (this.inputs.has(file)) continue;
			const recorded = own(identities?.value.inputs ?? {}, file);
			if (digest === null)
				this.inputs.set(file, {
					identity: undefined,
					bytes: null,
					digest,
					settled: false,
				});
			else if (recorded !== undefined)
				this.inputs.set(file, { ...recorded, settled: true });
		}
	}

	commit(key: string, stored: StoredHead | undefined): void {
		if (!stored || this.#committed?.key !== key) this.#moduleRecords.clear();
		this.#committed = stored && { key, stored };
	}

	residentModuleRecord(id: string, key: string): ModuleRecord | undefined {
		const record = this.#moduleRecords.get(id);
		return record?.key === key ? record.value : undefined;
	}

	rememberModuleRecords(
		nodes: ReadonlyMap<string, Node>,
		{ index: { positions } }: ProductHead,
		rediscovered: boolean,
	): void {
		if (rediscovered)
			for (const id of this.#moduleRecords.keys())
				if (own(positions, id) === undefined) this.#moduleRecords.delete(id);
		for (const { id, residentRecord, recordLoaded } of nodes.values()) {
			if (own(positions, id) === undefined) continue;
			if (residentRecord !== undefined) this.#moduleRecords.set(id, residentRecord);
			else if (recordLoaded) this.#moduleRecords.delete(id);
		}
	}

	/**
	 * Tells the running build that `files`, or any input when the list is empty, may have
	 * changed, so it stops at its next checkpoint if it read something else there. Only a
	 * hint: the recheck before publication is what keeps a stale product out.
	 */
	notify(files: ReadonlyArray<string>): void {
		if (files.length === 0) this.#notified = "any";
		else if (this.#notified !== "any")
			this.#notified = new Set([...(this.#notified ?? []), ...files]);
	}

	/** Nobody waits for this session's builds anymore, so the running one stops at its next checkpoint. */
	cancel(): void {
		this.#cancelled = true;
		this.#scheduler?.cancelFamilies();
	}

	get cancelled(): boolean {
		return this.#cancelled;
	}

	/** What `notify` named since the last call, for the build to check. */
	takeNotified(): Iterable<string> | "any" | undefined {
		const notified = this.#notified;
		this.#notified = undefined;
		return notified;
	}

	/** Models the executable at `file`, or returns why no edit can be patched into it. */
	model(
		file: string,
		digest: string,
		store: Store,
		text?: () => ReadonlyMap<string, PublishedText>,
	): PublishedImage | string {
		this.image = undefined;
		try {
			this.image = PublishedImage.open(file, digest, {
				store,
				...(text === undefined ? {} : { text }),
			});
			this.unreservedTextBytes = this.image.unreservedTextBytes;
			return this.image;
		} catch (error) {
			if (error instanceof PatchDeclined) return error.message;
			throw error;
		}
	}

	/**
	 * Gets ready for the next edit once nobody waits for the last build: models the
	 * executable it published and saves the model's index for a session that starts over.
	 * It leaves what it can't do to that build, which says why when it fails there too. A
	 * session that `ends` stores what it has left at once, and any other one between its turns,
	 * so that an edit which comes meanwhile goes first.
	 */
	settle(ends = false): void {
		if (ends) this.#scheduler?.saveOwn();
		else this.#scheduler?.saveBesides();
		const { unsettled } = this;
		this.unsettled = undefined;
		const recorded = this.stored?.identities?.value.product;
		if (unsettled === undefined || recorded === undefined) return;
		try {
			const store = new Store(unsettled.storeRoot, { pinBuild: true });
			try {
				if (this.image?.digest !== recorded.digest)
					this.model(unsettled.file, recorded.digest, store);
				if (this.image === undefined) return;
				if (sameIdentity(this.image.identity, recorded.identity))
					this.image.persistIndex(store);
				else this.image = undefined;
			} finally {
				store.releasePins();
			}
		} catch {
			// A full disk, or a cache that is being cleared.
		}
	}

	/** Whether the committed product read `file`, or resolved a path through or at it. */
	observes(file: string): boolean {
		const watched = this.#committedPaths();
		return (
			watched !== undefined &&
			(watched.observationPositions.has(file) || watched.resolutions.has(file))
		);
	}

	/**
	 * Whether `file` holds what the committed product was built from, so a
	 * notification for it cannot change the product: the bytes the product read there,
	 * and the links every resolution through it followed. Bytes are read again unless
	 * their identity is unchanged since this session last read them; links are walked.
	 */
	holdsCommitted(file: string): boolean {
		const watched = this.#committedPaths();
		const position = watched?.observationPositions.get(file);
		const committed =
			position === undefined ? undefined : this.stored!.head.observations[position];
		const resolutions = watched?.resolutions.get(file);
		if (committed === undefined && resolutions === undefined) return false;
		const paths = new RealPaths();
		for (const resolution of resolutions ?? []) {
			const current = paths.resolve(resolution.path, resolution.members !== undefined);
			this.resolutions.set(resolution.path, current);
			if (!sameResolution(current, resolution)) return false;
		}
		if (committed === undefined) return true;
		let known = this.inputs.get(file);
		if (known === undefined || !unchangedInput(file, known)) {
			known = readInputState(file);
			this.inputs.set(file, known);
		}
		return known.digest === committed.digest;
	}

	/**
	 * Whether nothing wrote to `file` since a build of this session last read it, whether
	 * or not that build gave a product, or it is still missing. Unlike `holdsCommitted`,
	 * saving the same bytes again counts as a write, since that is how one asks for
	 * another try.
	 */
	holdsLastRead(file: string): boolean {
		const known = this.inputs.get(file);
		if (known === undefined) return false;
		const { identity, digest } = readInputState(file);
		if (identity === undefined || known.identity === undefined)
			return identity === known.identity && digest === known.digest;
		return sameIdentity(identity, known.identity) && digest === known.digest;
	}

	#committedPaths(): CommittedPaths | undefined {
		const head = this.stored?.head;
		if (head === undefined) return undefined;
		if (
			this.#watched?.index !== head.index.sources ||
			this.#watched.resolved !== head.resolutions
		)
			this.#watched = committedPaths(head);
		return this.#watched;
	}

	/**
	 * Inputs whose bytes changed since a build of this session last read them, reading
	 * only those whose identity changed, and paths that now resolve through other
	 * links or to another file. What it finds replaces what the session knew, so each
	 * change is reported once. A build's last recheck before publication
	 * records nothing it finds changed, so an edit that makes it reject its stale
	 * publication stays reported here until a build reads it. An input it cannot read
	 * now is left to the build that next reads it.
	 */
	changedInputs(): Array<string> {
		const changed: Array<string> = [];
		for (const [file, known] of this.inputs) {
			try {
				if (unchangedInput(file, known)) continue;
				const state = readInputState(file);
				this.inputs.set(file, state);
				if (state.digest !== known.digest) changed.push(file);
			} catch {
				continue;
			}
		}
		const paths = new RealPaths();
		for (const [file, known] of this.resolutions) {
			try {
				const current = paths.resolve(file, known.members !== undefined);
				if (sameResolution(current, known)) continue;
				this.resolutions.set(file, current);
				changed.push(file);
			} catch {
				continue;
			}
		}
		return changed;
	}

	storeRoot(options: BuildOptions): string {
		if (options.persistence === "full") return options.store;
		if (this.#scratch === undefined) {
			this.#scratch = mkdtempSync(path.join(tmpdir(), "mal-build-"));
			removeAtProcessEnd(this.#scratch);
		}
		return this.#scratch;
	}

	/**
	 * An update of the package replaces the runtime under a command that keeps running,
	 * and this compiler fits only the one it came with.
	 */
	keepsRuntime(file: string, identity: string): void {
		this.#runtime ??= { file, identity };
		if (file === this.#runtime.file && identity !== this.#runtime.identity)
			throw new BuildConfigError(
				`${file} was replaced by another runtime since this command started; start it again`,
			);
	}

	scheduler(options: BuildOptions, staged?: StagedSegments): Scheduler {
		const { policy } = this.#scheduler ?? {};
		// A command that builds several programs at once shares the machine out again when
		// their number changes.
		if (
			policy?.helpers !== options.schedule.helpers ||
			policy.memoryMb !== options.schedule.memoryMb ||
			policy.linkerThreads !== options.schedule.linkerThreads
		) {
			void this.#scheduler?.close();
			this.#scheduler = undefined;
			this.#acceptedFamilies.length = 0;
		}
		this.#scheduler ??= new Scheduler({
			storeRoot: this.storeRoot(options),
			...(staged === undefined ? {} : { staged }),
			policy: options.schedule,
			...(options.perturb === undefined ? {} : { perturb: options.perturb }),
			...selectFault(SCHEDULER_FAULTS, options.fault),
			...outputFault(options.fault),
			...(options.measureTransport ? { measureTransport: true } : {}),
		});
		return this.#scheduler;
	}

	get acceptedFamilies(): ReadonlyArray<readonly [number, number]> {
		return this.#acceptedFamilies;
	}

	acceptFamilies(generation: number): void {
		const last = this.#acceptedFamilies.at(-1);
		if (last !== undefined && generation === last[1] + 1) last[1] = generation;
		else this.#acceptedFamilies.push([generation, generation]);
	}

	/** How much its participants stored for later builds since the last call. */
	takeSavedBytes(): number {
		return this.#scheduler?.takeSavedBytes() ?? 0;
	}

	async close(processEnds = false): Promise<void> {
		await this.#scheduler?.close(processEnds);
		if (this.#scratch) removeBeforeProcessEnd(this.#scratch);
	}
}

export async function build(
	request: BuildOptions,
	trace = new Trace(),
	session?: BuildSession,
): Promise<BuildOutcome> {
	trace.mark("buildStart");
	// Taken first, so every later build of a file it replaces supersedes this one.
	const destination = trace.stage("request-destination", () =>
		destinationOf(request.output, trace),
	);
	const ownSession = session === undefined;
	const active = session ?? new BuildSession();
	// This build has read nothing yet, so what an earlier one was told says nothing to it.
	active.takeNotified();
	let options = request;
	let changedConfig: RunContext["changedConfig"];
	const configPath = request.config;
	try {
		if (configPath !== undefined) {
			const state = readInputState(configPath);
			active.inputs.set(configPath, state);
			changedConfig = () =>
				unchangedInput(configPath, state) ||
				readInputState(configPath).digest === state.digest
					? undefined
					: configPath;
			if (state.bytes === null)
				throw new BuildConfigError(`config file not found: ${configPath}`);
			const { readLiteralBuildConfig } = await import("../build-config.ts");
			const { engine } = readLiteralBuildConfig(
				new TextDecoder().decode(state.bytes),
				configPath,
				trace.frontend?.source(configPath),
			);
			options = {
				...request,
				engine,
				primordials: request.primordials ?? engine.primordials,
				realms: request.realms ?? engine.realms,
			};
		}
	} catch (error) {
		withdraw(trace, destination);
		throw error;
	}
	const persist = options.persistence;
	const ownProducers = options.assetProducers === undefined;
	const assetProducers =
		options.assetProducers ??
		new CommandProducers(options.execution?.command ?? "build", (message) =>
			process.stderr.write(`${message}\n`),
		);
	let store: Store | undefined;
	let published = false;
	try {
		const makeStore = (staged?: StagedSegments) =>
			new Store(active.storeRoot(options), {
				...selectFault(STORE_FAULTS, options.fault),
				pinBuild: persist === "full",
				...(staged === undefined ? {} : { staged }),
			});
		const durable = persist === "full" ? (store = makeStore()) : undefined;
		if (durable) trace.stage("reclaim-temporaries", () => durable.reclaimTemporaries());
		const producer = trace.stage("identity", compilerIdentity);
		trace.details.producer = producer;
		const product = productOf(options, trace, durable);
		if (product.kind === "native")
			active.keepsRuntime(options.pack!, product.pack.identity);
		const staged =
			ownSession &&
			persist === "off" &&
			options.schedule.helpers === 0 &&
			product.kind === "native" &&
			product.pack.target === "aarch64-apple-darwin"
				? new StagedSegments()
				: undefined;
		store ??= makeStore(staged);
		const scheduler = active.scheduler(options, staged);
		const platformCompiler = recordKey(
			producer,
			"node-platform",
			nodeSurfacePlatform(product.request) ?? "portable",
		);
		const primordialCompiler = product.request.mutablePrimordials
			? recordKey(platformCompiler, "primordials", "mutable")
			: platformCompiler;
		const evalCompiler =
			product.request.evalPolicy !== undefined
				? recordKey(primordialCompiler, "eval", product.request.evalPolicy)
				: primordialCompiler;
		const compiler =
			product.request.limits !== undefined
				? recordKey(evalCompiler, "limits", product.request.limits)
				: evalCompiler;
		const { engine } = options;
		const entry = path.resolve(options.entry);
		const productKey = recordKey(
			compiler,
			"product",
			entry,
			typeof options.output === "string"
				? path.resolve(options.output)
				: ["program", options.output.program],
			...(options.projectRoot === undefined ? [] : [options.projectRoot]),
			product.kind === "native"
				? [
						packKey(product.pack),
						pinnedLinker().digest,
						product.request.target,
						...(options.stripped === true ? ["stripped"] : []),
						...(options.fixtureEntry === undefined
							? []
							: [sha256(options.fixtureEntry.object)]),
						...(product.runtimeCompiler === undefined ? [] : ["runtime-compiler"]),
						...(product.hidesShadowRealm ? [SHADOW_REALM_DISABLED] : []),
						...(product.trapsLeftOut ? [LEFT_OUT] : []),
						...(product.component ? ["component"] : []),
					]
				: [
						product.kind,
						...(product.request.preciseRoots ? ["precise-roots"] : []),
						...(product.request.realms ? ["realms"] : []),
						...(product.hidesShadowRealm ? [SHADOW_REALM_DISABLED] : []),
					],
			// These decide which installers a link names. No compile job receives them, and a
			// program that reads them gets a `maligator:process` source that holds them, which
			// keys itself, so they belong to no other module or family.
			...(engine === undefined
				? []
				: [{ regexp: engine.regexp, temporal: engine.temporal, intl: engine.intl }]),
			...(options.conditions === undefined ? [] : [options.conditions]),
			...(options.aliases === undefined || Object.keys(options.aliases).length === 0
				? []
				: [
						{
							aliases: Object.entries(options.aliases).sort(([left], [right]) =>
								left < right ? -1 : 1,
							),
						},
					]),
			...(options.scriptGoals === undefined ? [] : [options.scriptGoals]),
			...(options.ffi === undefined ? [] : [options.ffi.identity]),
			...(options.execution === undefined ? [] : [executionData(options.execution)]),
			...(options.sourceRoot === undefined ? [] : [{ sourceRoot: options.sourceRoot }]),
		);
		let previous = active.headFor(productKey);
		if (previous === undefined) {
			previous = trace.stage("head", () => readHead(durable, productKey));
			if (previous !== undefined) active.recall(previous);
		}
		const context: RunContext = {
			options: { ...options, assetProducers },
			session: active,
			trace,
			store,
			durable,
			scheduler,
			compiler,
			product,
			entry,
			productKey,
			destination,
			previous,
			keepModuleRecords: !ownSession && persist === "full",
			changedConfig,
			contradicted: [],
		};
		const outcome = await runWithKeptEntries(context);
		published = true;
		return outcome;
	} finally {
		try {
			withdraw(trace, destination);
			if (ownSession) {
				if (published) trace.stage("settle", () => active.settle(true));
				await trace.stageAsync("shutdown", () => active.close(options.processEnds));
			}
			if (ownProducers) await assetProducers.close();
		} finally {
			store?.releasePins();
			if (published && persist === "full") {
				try {
					store!.jobBytesWritten += active.takeSavedBytes();
					store!.maintainAfterPublication();
				} catch (error) {
					trace.details.storeMaintenanceError =
						error instanceof Error ? error.message : String(error);
				}
			}
		}
	}
}

/**
 * Runs a build again without the private entries that its code turned out not to keep,
 * until none is left that fails. Each time has one entry less, so it ends. A clean build
 * finds the same entries, but whether an edit makes one hold again can't be told from its
 * module alone: such a build reads no records and leaves none.
 */
async function runWithKeptEntries(context: RunContext): Promise<BuildOutcome> {
	const contradicted: Array<string> = [];
	for (;;) {
		const run = new BuildRun(
			contradicted.length === 0
				? context
				: {
						...context,
						options: { ...context.options, persistence: "off" },
						durable: undefined,
						previous: undefined,
						contradicted,
					},
		);
		try {
			const outcome = await run.execute();
			if (context.options.persistence === "full") {
				run.commit();
				context.session.acceptFamilies(context.scheduler.generation);
			}
			return outcome;
		} catch (error) {
			if (!(error instanceof EntryContradiction) || contradicted.includes(error.symbol))
				throw error;
			contradicted.push(error.symbol);
			context.trace.details.contradictedEntries = contradicted;
		}
	}
}

function cancelled({ label }: Destination): Error {
	return new Error(`${label} was cancelled`);
}

/**
 * Ends the request of a build that activated nothing. A request file left behind
 * only supersedes builds that are older anyway, and the next build of the
 * destination replaces it, so a failure to remove it is recorded instead of
 * replacing the build's own outcome.
 */
function withdraw(trace: Trace, destination: Destination): void {
	try {
		destination.withdraw(trace);
	} catch (error) {
		trace.details.requestNotWithdrawn =
			error instanceof Error ? error.message : String(error);
	}
}

/**
 * What a build produces and what that needs: a native build reads and validates the
 * pack, whose target its families are encoded for and which decides the placement
 * `auto` resolves to; a portable build needs neither, and reads the pack's manifest
 * only for the runtime compiler of an eval-enabled image.
 */
type Product = (
	| {
			readonly kind: "native";
			readonly pack: RuntimePack;
			readonly changedPackFile: () => string | undefined;
			readonly request: OutputRequest & { readonly kind: "native" };
			readonly placement: Placement;
			/** The build writes its code as an archive for another program instead of linking. */
			readonly component?: true;
	  }
	| {
			readonly kind: "portable";
			readonly request: OutputRequest & { kind: "portable" };
			readonly placement: "production";
	  }
) & {
	/** The component an eval-enabled link adds, whose compiler the build's own is. */
	readonly runtimeCompiler?: RuntimeCompilerComponent;
	/**
	 * Set when the program runs on a realms runtime only for the runtime compiler's
	 * private realm, while its own policy leaves `engine.realms` off: the installer
	 * table then carries the row that keeps ShadowRealm out of every realm.
	 */
	readonly hidesShadowRealm?: true;
	/** The program stops at the first use of a global or Intl service its link left out. */
	readonly trapsLeftOut?: true;
};

/**
 * Set to 1, native programs stop at a use of a global or Intl service that the compiler
 * left out. It checks the selection: such a use reads undefined or throws otherwise.
 */
const TRAP_LEFT_OUT = "MALIGATOR_TRAP_LEFT_OUT";

/** The row whose engine policy keeps %ShadowRealm% out of a realms runtime. */
const SHADOW_REALM_DISABLED = "shadow_realm_disabled";

/**
 * With a `store`, the pack files a build verified stay trusted while their file
 * identities are unchanged; without one, every build hashes them.
 */
function productOf(
	options: BuildOptions,
	trace: Trace,
	store: Store | undefined,
): Product {
	const component = options.product === "component";
	const kind = options.product === "portable" ? "portable" : "native";
	const evalPolicy = options.engine?.eval ?? false;
	if (options.engine?.eval !== undefined) trace.details.evalPolicy = evalPolicy;
	assertEvalRegexp(evalPolicy, options.engine?.regexp ?? true);
	const { limits = "standard" } = options;
	// The default stays implicit, so asking for it explicitly keys the same families.
	const shared = {
		...(evalPolicy === false ? {} : { evalPolicy }),
		...(limits === "standard" ? {} : { limits }),
	};
	const { placement = "production" } = options;
	if (options.ffi !== undefined && (kind === "portable" || placement !== "production"))
		throw new Error(FFI_NATIVE_LINK_REQUIRED);
	if (
		options.fixtureEntry !== undefined &&
		(kind !== "native" || placement !== "production")
	)
		throw new Error("a fixture entry object requires a native production link");
	if (
		component &&
		(options.ffi !== undefined ||
			options.fixtureEntry !== undefined ||
			placement !== "production")
	)
		throw new Error("a component links nothing");
	if (kind === "portable") {
		let runtimeCompiler: RuntimeCompilerComponent | undefined;
		if (evalPolicy === true) {
			const file = options.pack;
			if (file === undefined)
				throw new BuildConfigError(
					"engine.eval: true for a portable image requires a prepared runner pack",
				);
			// No pack file reaches a portable image: the runner links the component, and
			// preparing the runner verifies the pack's files against the manifest.
			const pack = resolvePack(file, readPackManifest(file));
			if ((pack.primordials ?? "locked") !== (options.primordials ?? "locked"))
				throw new BuildConfigError(
					"engine.eval: true requires the portable image and runner pack to use matching primordial policies",
				);
			runtimeCompiler = runtimeCompilerOf(file, pack);
		}
		if (placement === "development")
			throw new Error("development placement applies to native executables only");
		if (options.allocation !== undefined)
			throw new Error("register allocation applies to native executables only");
		// The runner of an eval-enabled image is a realms runtime, whatever the program's
		// own realms policy.
		const realms = options.realms === true || runtimeCompiler !== undefined;
		return {
			kind,
			...(runtimeCompiler === undefined ? {} : { runtimeCompiler }),
			...(realms && options.realms !== true ? { hidesShadowRealm: true } : {}),
			request: {
				kind,
				...primordialOptions(options.primordials),
				...shared,
				...(realms ? { realms: true } : {}),
				...(options.preciseRoots ? { preciseRoots: true } : {}),
			},
			placement: "production",
		};
	}
	if (options.pack === undefined) throw new Error("a native build needs a runtime pack");
	const file = options.pack;
	enterOutput(options, "native", "runtime pack");
	const { pack, changedFile: changedPackFile } = trace.stage("pack", () =>
		readVerifiedPack(
			file,
			store === undefined
				? undefined
				: { store, count: (counter, amount) => trace.count(counter, amount) },
		),
	);
	if (options.target !== undefined && options.target !== pack.target)
		throw new Error(
			`${file} is a runtime pack for ${pack.target}, not ${options.target}`,
		);
	const primordials = pack.primordials ?? "locked";
	if (options.primordials !== undefined && options.primordials !== primordials)
		throw new Error(
			`${file} has ${primordials} primordials, expected ${options.primordials}`,
		);
	if (options.engine?.eval !== undefined) trace.details.runtimePack = pack.identity;
	const runtimeCompiler = evalPolicy === true ? runtimeCompilerOf(file, pack) : undefined;
	// The pack decides the runtime the code is compiled for. A program with realms off
	// runs on a realms pack only for the runtime compiler's private realm, which the
	// component's manifest rule guarantees, and then hides ShadowRealm.
	const realms = pack.realmsEnabled === true;
	if (
		options.realms !== undefined &&
		options.realms !== realms &&
		(options.realms || runtimeCompiler === undefined)
	)
		throw new Error(`${file} has realms=${realms}, expected realms=${options.realms}`);
	const hidesShadowRealm = realms && options.realms === false;
	const realmOption = realms ? { realms: true as const } : {};
	const trapsLeftOut = process.env[TRAP_LEFT_OUT] === "1";
	if (trapsLeftOut && !pack.installers.includes(LEFT_OUT))
		throw new Error(`${file} has no ${LEFT_OUT} installer, which ${TRAP_LEFT_OUT} needs`);
	const additions = {
		...(runtimeCompiler === undefined ? {} : { runtimeCompiler }),
		...(hidesShadowRealm ? { hidesShadowRealm: true as const } : {}),
		...(trapsLeftOut ? { trapsLeftOut } : {}),
	};
	const policy = { ...primordialOptions(primordials), ...shared };
	if (pack.target !== "aarch64-apple-darwin" && placement === "development")
		throw new Error("development placement patches arm64 Mach-O executables only");
	// The default stays implicit, so asking for it explicitly keys the same families.
	const allocation =
		options.allocation === "linear-scan" ? undefined : options.allocation;
	const baseTarget = nativeTargetForPack(pack);
	const emissionOptions = {
		...realmOption,
		...(options.preciseRoots ? { preciseRoots: true as const } : {}),
	};
	let target: TargetOptions;
	if (baseTarget.arch === "x86-64") {
		if (allocation === "narrow" || allocation === "narrow-spill-only")
			throw new Error(
				"the narrow allocations are arm64 code with the registers of x86-64",
			);
		target = {
			...baseTarget,
			...emissionOptions,
			...(allocation === undefined ? {} : { allocation }),
		};
	} else {
		target = {
			...baseTarget,
			...emissionOptions,
			...(allocation === undefined ? {} : { allocation }),
		};
	}

	return {
		kind,
		pack,
		changedPackFile,
		...additions,
		...(component ? { component } : {}),
		request: { kind, ...policy, target },
		placement:
			pack.target !== "aarch64-apple-darwin"
				? "production"
				: placement === "auto"
					? "development"
					: placement,
	};
}

/**
 * The pack's runtime compiler component, when it embeds the frontend of this very
 * compiler and the source built-ins this build would compile: eval code then means
 * what the same text compiled ahead of time means, and so do the built-ins it imports.
 */
function runtimeCompilerOf(
	file: string,
	{ runtimeCompiler: component }: Pick<RuntimePack, "runtimeCompiler">,
): RuntimeCompilerComponent {
	if (component === undefined)
		throw new BuildConfigError(
			`${file} is a runtime pack without the runtime compiler component, which engine.eval: true needs`,
		);
	if (component.compiler !== compilerIdentity())
		throw new Error(
			`${file} embeds the runtime compiler of another compiler revision; prepare the pack again`,
		);
	for (const [source, id] of sourceBuiltins) {
		const prepared = component.sourceBuiltins.find((builtin) => builtin.id === id);
		if (prepared?.sha256 !== readInputState(source).digest)
			throw new Error(
				`${file} prepares ${id} from another source than this build compiles; prepare the pack again`,
			);
	}
	return component;
}

/**
 * What code compiled at run time may reach, as a module of the program: any global,
 * and the source built-ins the component prepares, whose installers it selects when
 * the pack has them. A built-in whose installers are left out is missing, like a
 * native one the program does not link.
 */
function evalCodeUse({ sourceBuiltins }: RuntimeCompilerComponent) {
	return {
		id: "eval code",
		globals: EVAL_CODE_USE,
		languageMembers: [],
		installers: sourceBuiltins.flatMap(({ installers }) => installers),
	};
}

/**
 * The installer table of a program: the rows its code selects, in table order, with
 * those the product itself asks for, and the runtime compiler's own row, which its
 * archive holds, last. The compiler's realm runs a subset of the program's rows.
 */
function programInstallers(
	selected: ReadonlyArray<string>,
	{ runtimeCompiler, hidesShadowRealm, trapsLeftOut }: Product,
): ReadonlyArray<string> {
	const policy = [
		...(hidesShadowRealm ? [SHADOW_REALM_DISABLED] : []),
		...(trapsLeftOut ? [LEFT_OUT] : []),
	];
	const table =
		policy.length > 0
			? INSTALLERS.map(({ name }) => name).filter(
					(name) => policy.includes(name) || selected.includes(name),
				)
			: selected;
	if (runtimeCompiler === undefined) return table;
	const missing = runtimeCompiler.installers.find((name) => !selected.includes(name));
	if (missing !== undefined)
		throw new Error(`the runtime compiler needs the ${missing} installer`);
	return [...table, "eval"];
}

/**
 * Product reuse requires the same ordered recipe and verified bytes, even if a
 * replacement manifest keeps its identity. Search directories also key their
 * resolved paths because the linker can embed those paths in the executable.
 */
function packKey(pack: RuntimePack): ReadonlyArray<unknown> {
	const { linkInputs, linkArgs, files } = pack.recipe;
	const searchPaths = linkArgs.flatMap((arg, index) =>
		typeof arg !== "string" && "directory" in arg ? [pack.linkArgs[index]] : [],
	);
	const component = pack.runtimeCompiler;
	const common = [
		pack.schema,
		pack.abiVersion,
		pack.target,
		pack.identity,
		// The file list names every archive of the pack, whichever of them this selects.
		component && {
			...component,
			archive: pack.files.find((file) => file.path === component.archive)!.sha256,
		},
		linkInputs,
		linkArgs,
		searchPaths,
		files.map(({ path, size, sha256 }) => [path, size, sha256]),
		pack.installers,
	];
	return pack.target === "aarch64-apple-darwin"
		? [...common, pack.minimumOs, pack.sdk.version]
		: common;
}

function primordialOptions(policy: PrimordialPolicy | undefined) {
	return policy === "mutable" ? { mutablePrimordials: true as const } : {};
}

/**
 * The head stored under a product key. One whose base is missing or damaged, or doesn't
 * have what the record changes in it, is no head at all: with a part of the graph a build
 * would leave out readers and make a wrong program without noticing.
 */
export function readHead(store: Store | undefined, key: string): StoredHead | undefined {
	const record = store?.getRecord<ProductRecord>("product", key);
	if (record?.schema !== HEAD_SCHEMA) return undefined;
	const bytes = store!.readBlob(record.graph);
	if (bytes === undefined) return undefined;
	const base = JSON.parse(new TextDecoder().decode(bytes)) as GraphBase;
	if (base.schema !== HEAD_SCHEMA) return undefined;
	const head = composedHead(record, base);
	return (
		head && {
			head,
			graph: { digest: record.graph, size: bytes.length, base, changes: record.changes },
			identities: store!.getLocal<Identities>("identities", key),
		}
	);
}

interface Node {
	/** Why the module cannot load, each with the error an import of it rejects with. */
	readonly loadErrors: Array<Diagnostic>;
	readonly id: string;
	readonly path: string;
	readonly role: ModuleRole;
	commonJS?: true;
	readonly goal: FileGoal;
	commonJSExports?: ReadonlyArray<string>;
	/** See `HeadModule.reexports`. */
	reexports?: ReadonlyArray<string>;
	/** See `HeadModule.detected`. */
	readonly detected?: true;
	/** See `HeadModule.discovery`. */
	discovery?: CommonJSDiscovery;
	readonly script?: "sloppy" | "strict";
	/**
	 * See `HeadModule.reachedEarly`. Until the graph is closed this is what the previous head
	 * says, which decides the record to look for.
	 */
	reachedEarly: boolean;
	/** See `HeadModule.unreached`. Like `reachedEarly`, what the previous head says at first. */
	unreached: ReadonlyArray<number> | undefined;
	/** What the module is placed with, once the graph is known. */
	graphFacts: ModuleGraphFacts | undefined;
	/** See `HeadModule.requestAliases`. */
	readonly requestAliases?: RequestAliases;
	readonly digest: string;
	source: Uint8Array | undefined;
	/** From the previous head; undefined for a module this build discovered. */
	readonly prior: HeadModule | undefined;
	/** What the graph is made of, once the module is bound or a record tells it. */
	links: ModuleLinks | undefined;
	/** Undefined until the module is placed. */
	outline: ModuleOutline | undefined;
	exports: ModuleOutline["exports"] | undefined;
	/** In source order, once the module's links are known. */
	imports: ReadonlyArray<ImportEdge> | undefined;
	/** Participant holding the analyzed module resident, set once a compile job ran. */
	owner: number | undefined;
	compileJob: number | undefined;
	compileUs: number | undefined;
	/** Families the compile job emitted eagerly. */
	readonly emitted: Map<string, FamilyOutput>;
	/** Current families in outline order, once resolved. */
	families: Array<{ readonly state: FamilyState; readonly fresh: boolean }> | undefined;
	bucket: Bucket | undefined;
	record: ModuleRecord | undefined;
	installerUse?: InstallerUse;
	recordLoaded: boolean;
	residentRecord?: ResidentModuleRecord;
	/** The record of the revision the previous head linked, when the source changed since. */
	priorRecord: ModuleRecord | undefined;
	priorRecordLoaded: boolean;
	resolving: boolean;
	/** What its links and families asked; undefined until the module is resolved. */
	asked: Asked | undefined;
	/** The module record must be rewritten: new outline or new families. */
	changed: boolean;
}

/** A module that does not parse requests nothing, so what its imports lack is no error of it. */
function ownLoadErrors({ loadErrors }: Node): ReadonlyArray<Diagnostic> {
	const parse = loadErrors.filter(({ earlyError }) => earlyError!.phase === "parse");
	return parse.length > 0 ? parse : loadErrors;
}

/** A node whose module some participant has bound and holds until it is placed. */
type BoundNode = Node & { readonly links: ModuleLinks };

/** What an edit made of the previous head's graph. */
interface Regraphed {
	/** The nodes of the modules that the previous head didn't have. */
	readonly added: ReadonlyArray<Node>;
	/** The modules that no import leads to anymore. */
	readonly removed: ReadonlyArray<HeadModule>;
	/** Modules that other code can now reach before they have run, or no longer can. */
	readonly early: ReadonlyArray<string>;
	/** Constants that now evaluate after one they read, or no longer do. */
	readonly reordered: ReadonlyArray<string>;
}

function isBound(node: Node): node is BoundNode {
	return (
		node.links !== undefined &&
		node.outline === undefined &&
		node.owner !== undefined &&
		node.compileJob !== undefined
	);
}

/** Whether opening `right` would ask a participant for what it has bound as `left`. */
function opensAlike(left: Node, right: Node): boolean {
	const asks = (node: Node) =>
		JSON.stringify([
			node.path,
			node.digest,
			node.role,
			node.script,
			node.goal,
			node.commonJS,
			node.commonJSExports,
			node.requestAliases,
		]);
	// The summaries that a job may reuse come from the previous revision.
	return left.prior === right.prior && asks(left) === asks(right);
}

/** What a module that cannot load or link contributes: nothing instantiates or evaluates it. */
function emptyOutline({ id, role }: Node): ModuleOutline {
	return { id, role, imports: [], exports: [], constants: [], families: [] };
}

/**
 * What a frontend trace says of the discovered graph: for how many modules something can call
 * them before their body ran, the state cells that constants got, and how many of the
 * import requests name a specifier that another module of the same directory asked for too.
 */
function graphShape(nodes: ReadonlyArray<Node>): Record<string, number> {
	let reachedEarly = 0;
	let cells = 0;
	let requests = 0;
	const distinct = new Set<string>();
	for (const { path: file, reachedEarly: isEarly, outline } of nodes) {
		if (isEarly) reachedEarly++;
		cells += outline!.constants.filter(({ cell }) => cell).length;
		const directory = path.dirname(file);
		for (const { specifier, require, resolveOnly } of outline!.imports) {
			requests++;
			distinct.add(
				JSON.stringify([
					directory,
					specifier,
					require !== undefined,
					resolveOnly === true,
				]),
			);
		}
	}
	return {
		modules: nodes.length,
		reachedEarly,
		cells,
		requests,
		distinctRequests: distinct.size,
	};
}

function notFound(
	at: { readonly id: string; readonly line: number; readonly column: number },
	message: string,
): Diagnostic {
	return {
		file: at.id,
		line: at.line,
		column: at.column,
		message,
		earlyError: { phase: "resolution", name: "Error", code: "ERR_MODULE_NOT_FOUND" },
	};
}

const LIBRARY_ROOT = fileURLToPath(new URL("../", import.meta.url));

/** The id of the library module at `file` in the library. */
function libraryModule(file: string): string {
	return LIBRARY_MODULE_PREFIX + file.split(path.sep).join("/");
}

const sourceBuiltins = new Map(
	[...SOURCE_NODE_MODULES].map(([id, source]) => [LIBRARY_ROOT + source, id]),
);

interface RunContext {
	readonly options: BuildOptions;
	readonly session: BuildSession;
	readonly trace: Trace;
	readonly store: Store;
	readonly durable: Store | undefined;
	readonly scheduler: Scheduler;
	readonly compiler: string;
	readonly product: Product;
	readonly entry: string;
	readonly productKey: string;
	readonly changedConfig: (() => string | undefined) | undefined;
	readonly destination: Destination;
	readonly previous: StoredHead | undefined;
	readonly keepModuleRecords: boolean;
	/** The private entries that an earlier run of this build found it can't keep. */
	readonly contradicted: ReadonlyArray<string>;
}

/**
 * One build. The previous head selects the least work its evidence supports:
 * nothing, a relink, the changed modules only, or a rediscovery of the graph that
 * still reuses every record whose key matches. Discovery only binds modules: where the
 * bindings of one live follows from the whole graph, so each is placed and lowered once
 * the graph is closed. A module resolves its families as soon
 * as the interfaces they read are known, unless they need facts of the program, such as
 * a constant's value or the target of a call into another module; see `familyInputs`.
 * Those modules wait until every outline has arrived, then resolve in one stretch on the
 * coordinator, which the `resolve-deferred` stage times.
 */
class BuildRun {
	readonly #c: RunContext;
	readonly #observer: Observer;
	readonly #changedObservations: Array<readonly [number, Observation]> = [];
	#resolvedInputRevision = 0;
	#installerInputs: Array<InstallerUse> | undefined;
	#installerCounts: Record<string, number> | undefined;
	#selectedInstallers: ReadonlyArray<string> | undefined;
	readonly #nodes = new Map<string, Node>();
	readonly #waiters = new Map<string, Set<Node>>();
	readonly #work = new Set<Promise<void>>();
	readonly #failures: Array<unknown> = [];
	readonly #diagnostics: Array<Diagnostic> = [];
	readonly #importErrors = new Map<string, string>();
	/**
	 * Each module that imports `maligator:compiler-identity`, by id: the Maligator
	 * checkout it belongs to and where it imports it. The generated module describes
	 * one checkout.
	 */
	readonly #identityImporters = new Map<
		string,
		{
			readonly checkout: string;
			readonly at: {
				readonly file: string;
				readonly line: number;
				readonly column: number;
			};
		}
	>();
	/** The source of `maligator:compiler-identity` for a module of each checkout. */
	readonly #identitySources = new Map<string, Uint8Array>();
	/**
	 * That source for this program. Discovery takes it from the importer that it reaches
	 * first; `#checkIdentityImporters` rejects one from another checkout.
	 */
	#identitySource: Uint8Array | undefined;
	/** Whether discovery has placed each early error in the static graph or a dynamic load. */
	#linksPrepared = false;
	readonly #aliases: ModuleAliases;
	#packages: Packages;
	#requiredPackages: Packages;
	/**
	 * What the modules of a directory find for a request, misses included, by kind, directory
	 * and request. An answer holds only for the files that `#observer` saw and the manifests
	 * that the packages above hold, so it goes when they do.
	 */
	readonly #found = new Map<string, string | PackageResolutionError | undefined>();
	readonly #commonJSScans = new Map<
		string,
		{ readonly names: ReadonlyArray<string>; readonly targets: ReadonlyArray<string> }
	>();
	readonly #commonJSProbes = new Map<string, Promise<CommonJSDiscovery | undefined>>();
	/** Segments read and verified by this build, with their identity before the read. */
	readonly #segments = new Map<
		string,
		{ readonly bytes: Uint8Array; readonly identity?: FileIdentity } | null
	>();
	readonly #freshSegments = new Map<string, number>();
	/** Identities of the segments this build's jobs wrote or compared. */
	readonly #written = new Map<string, FileIdentity>();
	/** Identities of the archives this build links, when it wrote, hashed or trusted them. */
	readonly #archiveIdentities = new Map<string, FileIdentity>();
	/** Objects whose stored bytes failed verification: no record may supply them again. */
	readonly #unreadable = new Set<string>();
	/**
	 * Every module constant's fact, by binding, once known: the previous head's,
	 * updated where an edit reaches, or from one solve of the whole program, which a
	 * cold build runs only when some module defines or reads constants.
	 */
	#constants: Constants | undefined;
	/** In a build on the head's graph: what the modules it reached may change of others. */
	readonly #objectChanges = new Map<string, ImportedChanges>();
	/** In the same build, the member names that a compiled module stores functions under. */
	readonly #storedNames = new Map<string, { has(name: string): boolean }>();
	/** Modules whose resolution waits for the program's facts. */
	readonly #deferred = new Set<Node>();
	/** Why a module of the previous head's graph can't be resolved on it, which takes rediscovery. */
	readonly #unresolved = new Set<string>();
	/** Each import list can resolve the same specifier through both module loaders. */
	readonly #importTargets = new WeakMap<
		ReadonlyArray<ImportEdge>,
		ReadonlyMap<string, string>
	>();
	readonly #filenameTargets = new WeakMap<
		ReadonlyArray<ImportEdge>,
		ReadonlyMap<string, string>
	>();
	readonly #resolver: ImportResolver = (importer, specifier, resolveOnly) =>
		this.#importTarget(importer, specifier, resolveOnly);
	/**
	 * The previous head while an incremental build reuses its graph: a module this
	 * build has no node for is that head's entry, unchanged, so the build creates nodes
	 * only for the modules its edit reaches. Undefined while a build discovers its graph.
	 */
	#base: ProductHead | undefined;
	#program: ProgramFacts | undefined;
	/**
	 * Set once an edit changed which modules the previous head's graph has or how they follow
	 * each other: `#base` is then that head with the graph as this build left it.
	 */
	#regraphed: Regraphed | undefined;
	/** In a build on the previous head's graph, once the plan of a module takes the whole graph. */
	#headProgram: ProgramFacts | undefined;
	/** The mentions of the previous head's modules, once an edit mentioned something else. */
	#mentions: Mentions | undefined;
	/** The graph that this build discovered, once every module of it is known. */
	#graph: SealedGraph | undefined;
	/** The modules that other code can reach before they have run. */
	#reachedEarly: ReadonlySet<string> = new Set();
	/** What exports lead to, once every module that this build discovered is placed. */
	#exportMemo: ExportMemo | undefined;
	/**
	 * Set once an incremental build confirmed that no module's imports changed: the
	 * graph is then the previous head's, whose modules are in link order already.
	 */
	#headGraph = false;
	/** Set once the installers of this build's product were asked for. */
	#reach: { readonly found: ObjectReach | undefined } | undefined;
	/** The product's modules in link order, once the build published. */
	#order: ReadonlyArray<Linked> | undefined;
	#rootDirectory = "";
	#assetTable: Uint8Array | undefined;
	#assetDigest: string | undefined;
	/** The locale data this build last verified, with the services it is for. */
	#intl:
		| { readonly services: ReadonlyArray<string>; readonly data: IntlData }
		| undefined;
	readonly #workerRoles = new Map<string, "worker" | "pool">();
	readonly #workerAliases = new Map<string, Set<string>>();
	/**
	 * Modules that participants bound before the build turned to discovery, by id. Those that
	 * it would open the same way go on from there.
	 */
	readonly #bound = new Map<string, BoundNode>();
	/** The modules that this build compiled, by id. */
	readonly #compiled = new Set<string>();
	/** Null once the previous product failed verification. */
	#productCheck: VerifiedProduct | null | undefined;
	#patchInput: CacheArtifactScope | undefined;
	/** The head this build committed, until its identities are recorded. */
	#head: Omit<StoredHead, "identities"> | undefined;
	#committed: StoredHead | undefined;

	constructor(context: RunContext) {
		this.#c = context;
		this.#aliases = new ModuleAliases(context.options.aliases);
		const conditions = context.options.conditions ?? DEFAULT_EXPORT_CONDITIONS;
		this.#packages = new Packages(conditions);
		this.#requiredPackages = new Packages(conditions, "require");
		this.#observer = new Observer(
			context.trace,
			context.destination.label,
			context.session.inputs,
			context.session.resolutions,
		);
	}

	/** Cached run and test commands defer opening the image until an edit can patch it. */
	get #restartPatching(): boolean {
		const command = this.#c.options.execution?.command;
		return (
			this.#c.destination.shared &&
			this.#c.product.placement === "development" &&
			(command === "run" || command === "test")
		);
	}

	commit(): void {
		const { session, productKey, keepModuleRecords } = this.#c;
		session.commit(productKey, this.#committed);
		if (keepModuleRecords && this.#head !== undefined && this.#committed !== undefined)
			session.rememberModuleRecords(
				this.#nodes,
				this.#committed.head,
				!this.#headGraph || this.#regraphed !== undefined,
			);
	}

	/**
	 * Runs the build. However it ends, none of its jobs is outstanding and no participant
	 * holds a module of it. The next build of a session counts on both: the scheduler
	 * rejects a reply to an earlier build without taking its job off the helper's queue,
	 * and it forgets a module only when it is told to.
	 */
	async execute(): Promise<BuildOutcome> {
		const { scheduler, trace } = this.#c;
		scheduler.begin(trace);
		try {
			return await this.#build();
		} catch (error) {
			// What fails between two replies leaves the jobs of that moment running.
			await this.#settle();
			scheduler.releaseAll();
			throw error;
		}
	}

	async #build(): Promise<BuildOutcome> {
		const { trace } = this.#c;
		const previous = this.#c.previous?.head;
		if (previous) {
			const identityPosition = own(previous.index.positions, COMPILER_IDENTITY_MODULE);
			let identityChanged = false;
			if (identityPosition !== undefined) {
				// Its inputs can be outside the program, but the generated module has the
				// same dependency and placement contracts as any other edited module.
				const identity = this.#readHeadCompilerIdentity(previous);
				if (identity === undefined) {
					trace.details.rediscoverBecause = `cannot read ${COMPILER_IDENTITY_MODULE}`;
					return await this.#rediscover();
				}
				this.#identitySource = identity;
				identityChanged = sha256(identity) !== previous.modules[identityPosition]!.digest;
			}
			// The product key leaves out what this module says about the placement, since most
			// programs don't read it and keep their families across placements.
			const execution = headEntry(previous, PROCESS_MODULE);
			if (execution !== undefined && execution.digest !== sha256(this.#processSource())) {
				trace.details.rediscoverBecause = `${PROCESS_MODULE} changed`;
				return await this.#rediscover();
			}
			// Discover the current declarations before running a command that might write
			// inputs. A previous head can name a producer the source has since removed.
			if (
				previous.assetDigest !== undefined &&
				producerTasks(
					this.#assetDeclarations(previous.modules, previous.root),
					this.#c.options.execution?.command ?? "build",
				).length > 0
			)
				return await this.#rediscover();
			const changed: Array<string> = [];
			trace.stage("validate-inputs", () => {
				previous.observations.forEach(({ path: file, digest }, position) => {
					const current = this.#observer.digest(file);
					if (current === digest) return;
					changed.push(file);
					this.#changedObservations.push([position, { path: file, digest: current }]);
				});
			});
			trace.count("changedFiles", changed.length);
			const resolveAgain = () =>
				trace.stage("validate-resolutions", () => {
					const moved: Array<string> = [];
					for (const entry of previous.resolutions) {
						if (
							!sameResolution(
								entry,
								this.#observer.resolve(entry.path, entry.members !== undefined),
							)
						)
							moved.push(entry.path);
					}
					this.#resolvedInputRevision = this.#observer.resolutionRevision;
					return moved;
				});
			// A production build relinks a development product, so its output stays the
			// one a clean link produces.
			const verified =
				changed.length === 0 &&
				!identityChanged &&
				this.#intlData(previous.intl?.services ?? [])?.digest === previous.intl?.digest &&
				(this.#c.product.placement === "development" ||
					previous.product.placement === "production")
					? trace.stage("verify-product", () => this.#verifiedProduct())
					: undefined;
			// What an unchanged product rests on has to hold under the destination's lock. Its
			// paths are resolved only there: a second walk costs as much as reading every input.
			const moved =
				verified === undefined
					? resolveAgain()
					: confirmUnchanged(
							trace,
							{
								destination: this.#c.destination,
								assertWanted: () =>
									this.#assertWanted(
										() =>
											trace.stage("recheck-inputs", () => this.#observer.changedFile()) ??
											this.#changedExternalInput(),
									),
								...selectFault(PUBLISH_FAULTS, this.#c.options.fault),
							},
							verified.product,
							resolveAgain,
						);
			trace.details.changedInputs = [...changed, ...moved];
			// A module whose real path moved has another identity, so its importers load
			// another module even where no byte changed: only rediscovery rebuilds edges.
			if (moved.length > 0) {
				trace.details.changedResolutions = moved;
				trace.details.rediscoverBecause = moved;
				return await this.#rediscover();
			}
			if (verified !== undefined) {
				const stored = this.#c.previous;
				// A file whose bytes still match under a new identity, such as after a
				// `touch`, gets the new one recorded, so the next build need not read it.
				if (verified.hashed || this.#observer.learned)
					this.#recordIdentities(stored, verified.product, trustedArchives(stored));
				else this.#committed = stored;
				trace.markRecords(this.#c.store, this.#observer.work);
				trace.mark("published");
				return this.#finish("unchanged", verified.product);
			}
			// A manifest decides more than the module that imports it as data.
			const others = changed.filter(
				(file) =>
					own(previous.index.sources, file) === undefined ||
					path.basename(file) === "package.json" ||
					own(previous.index.linkedManifests, file) !== undefined,
			);
			if (others.length === 0) {
				const positions = changed.flatMap((file) => previous.index.sources[file]!);
				if (identityChanged) positions.push(identityPosition!);
				positions.sort((left, right) => left - right);
				trace.count("changedModuleVisits", positions.length);
				return await this.#incremental(
					previous,
					positions.map((position) => previous.modules[position]!),
				);
			}
			trace.details.rediscoverBecause = others;
		}
		return await this.#rediscover();
	}

	/**
	 * Only module sources changed: start from the previous graph, analyze just the
	 * changed modules, and reopen an unchanged module only when it imports a name
	 * whose interface changed or reads a constant whose fact changed. One whose
	 * declarations the program mentions otherwise than before is compiled again. Every
	 * other module stays the previous head's entry, found through the head's index, so the
	 * build neither copies the graph nor walks it, unless an edited module asks for
	 * other modules: `#regraph` then changes the graph. An edit that decides something only
	 * discovery follows up, such as the names of another CommonJS module, rediscovers.
	 */
	async #incremental(
		previous: ProductHead,
		dirty: ReadonlyArray<HeadModule>,
	): Promise<BuildOutcome> {
		try {
			return await this.#onHeadGraph(previous, dirty);
		} catch (error) {
			// A clean build turns an error in a module that only a dynamic import loads into that
			// import's rejection, which only discovery can place. It can also leave the module out.
			const onDemand =
				this.#base !== undefined && error instanceof CompileError
					? Object.keys(this.#base.index.dynamicOnly).find((id) =>
							error.diagnostics.some(({ file }) => file === loadedFile(id)),
						)
					: undefined;
			if (onDemand === undefined) throw error;
			this.#c.trace.details.rediscoverBecause = `${onDemand} has an error, and only loads on demand`;
			return await this.#rediscover();
		}
	}

	async #onHeadGraph(
		previous: ProductHead,
		dirty: ReadonlyArray<HeadModule>,
	): Promise<BuildOutcome> {
		const { trace } = this.#c;
		const entry = previous.modules.at(-1)!.id;
		for (const { id, commonJS, importError } of dirty) {
			const reason =
				// The names of a CommonJS module come from scanning the ES modules it reexports,
				// apart from what those export.
				!commonJS && own(previous.index.reexporters, id) !== undefined
					? `a CommonJS module reexports ${id}`
					: // The head has nothing of it but the error that its import rejects with.
						importError !== undefined
						? `${id} failed to load`
						: undefined;
			if (reason !== undefined) {
				trace.details.rediscoverBecause = reason;
				return await this.#rediscover();
			}
		}
		this.#rootDirectory = previous.root;
		this.#base = previous;
		this.#reachedEarly = new Set(
			previous.modules.flatMap(({ id, reachedEarly }) => (reachedEarly ? [id] : [])),
		);
		this.#constants = new Constants(previous);
		const edited: Array<Node> = [];
		for (const prior of dirty) {
			const node = this.#compiledAgain(prior);
			if (node === undefined) return await this.#rediscover();
			edited.push(node);
		}
		trace.details.dirtyModules = edited.map((node) => node.id);
		const mentioned = await trace.stageAsync("discover", async () => {
			for (const node of edited) this.#compile(node, { want: [] });
			await this.#settle();
			const changed = await this.#placeEdited(edited);
			if (changed === undefined) await this.#settle();
			return changed;
		});
		if (mentioned !== undefined) {
			trace.details.rediscoverBecause = mentioned;
			return await this.#rediscover();
		}
		// Another module of the edit can have dropped the last static import of one that
		// doesn't parse, and then a clean build doesn't fail on it.
		if (
			edited.length > 1 &&
			this.#failures.length > 0 &&
			this.#failures.every((failure) => failure instanceof CompileError)
		) {
			trace.details.rediscoverBecause = "one of several edited modules does not compile";
			return await this.#rediscover();
		}
		await this.#drain();
		for (const node of edited) {
			if (node.goal === "detect" && node.commonJS !== node.prior?.commonJS) {
				trace.details.rediscoverBecause = `${node.id} changed module format`;
				return await this.#rediscover();
			}
			if (
				node.commonJS &&
				(!sameList(node.reexports ?? [], node.prior?.reexports ?? []) ||
					(own(previous.index.reexporters, node.id) !== undefined &&
						!sameList(node.commonJSExports ?? [], commonJSNames(node.prior!))))
			) {
				trace.details.rediscoverBecause = `${node.id} changed CommonJS re-exports`;
				return await this.#rediscover();
			}
			const reason = graphChange(previous, node.prior!, {
				...factsOf(node.outline!),
				exports: node.exports!,
			});
			if (reason !== undefined) {
				trace.details.rediscoverBecause = reason;
				return await this.#rediscover();
			}
		}
		const base = this.#base;
		const regraphed = this.#regraphed;
		const starter = this.#changedWorkerFactory(previous, edited);
		if (starter !== undefined) {
			trace.details.rediscoverBecause = `what ${starter} can start changed`;
			return await this.#rediscover();
		}
		this.#headGraph = true;
		const changes = new ChangedAnswers(base, trace);
		/** With whether something changed that no question of the module stands for. */
		const reopen = new Map<string, boolean>();
		/** The modules whose imports may resolve to other bindings than before. */
		const relinked = new Set<string>();
		for (const node of edited) {
			const before = this.#priorRecord(node)?.outline;
			if (before === undefined) {
				trace.details.rediscoverBecause = `the record of ${node.id} is missing`;
				return await this.#rediscover();
			}
			for (const { id, key } of changes.answered(node.id, before, node.outline!)) {
				reopen.set(id, false);
				if (asksExport(key)) relinked.add(id);
			}
			// Whoever lets out the namespace of a module lets out what that passes on as well, and
			// asks for none of its exports by name.
			if (this.#passesOnElsewhere(previous, node))
				for (const id of changes.holders(node.id)) {
					reopen.set(id, false);
					relinked.add(id);
				}
		}
		const changedFacts = trace.stage("refresh-constants", () =>
			this.#refreshConstants(previous, edited, relinked),
		);
		if (changedFacts === undefined) return await this.#rediscover();
		const changedObjects = this.#refreshObjects(previous, edited, relinked);
		if (changedObjects === undefined) return await this.#rediscover();
		// The entry's launcher gives a namespace object every export of its module and the
		// values of constants, also of a module a thread starts with. No reader index lists
		// those, since stars can pass on what any module exports.
		const fillsNamespaces = base.traits.namespaces === true || base.workers !== undefined;
		const receivers = (
			imports: ReadonlyArray<Pick<ImportRecord, "specifier" | "methods">>,
		) =>
			JSON.stringify(
				imports.flatMap(({ specifier, methods }) =>
					methods === undefined ? [] : [[specifier, methods]],
				),
			);
		if (
			edited.some(
				({ prior, outline }) => receivers(prior!.imports) !== receivers(outline!.imports),
			) ||
			(fillsNamespaces &&
				(edited.some(({ prior, exports }) => !sameExports(prior!.exports, exports!)) ||
					[...changedFacts].some((binding) => this.#namespaceHolds(base, binding))))
		)
			reopen.set(entry, true);
		const startsOthers = edited.some(({ prior, outline }) =>
			[MODULE_BODY, MODULE_INSTANTIATE].some(
				(name) => this.#hasPriorFamily(prior!, name) !== this.#hasFamily(outline!, name),
			),
		);
		// The launcher and the dynamic imports start modules in the order of the graph.
		if (startsOthers || regraphed !== undefined) {
			reopen.set(entry, true);
			// Through module records, a dynamic import only names the module it evaluates.
			if (regraphed !== undefined || !base.traits.records)
				for (const { id, imports } of base.modules)
					if (imports.some(({ dynamic }) => dynamic)) reopen.set(id, true);
		}
		// Whether a module reads a constant or its cell follows from this too, and no question
		// stands for it.
		for (const id of regraphed?.early ?? [])
			for (const [by] of own(base.index.readers, id) ?? [])
				for (const position of by) reopen.set(base.modules[position]!.id, true);
		for (const binding of changedFacts) {
			for (const id of changes.solved(binding))
				if (!reopen.has(id)) reopen.set(id, false);
		}
		for (const { module, name } of changedObjects) {
			for (const id of changes.objectChanged(module, name))
				if (!reopen.has(id)) reopen.set(id, false);
		}
		for (const name of this.#restored(previous, edited))
			for (const id of changes.stored(name)) if (!reopen.has(id)) reopen.set(id, false);
		const compiled = [...edited, ...(regraphed?.added ?? [])];
		for (const node of compiled) reopen.delete(node.id);
		// A failed constant fails the build at the next drain; resolving first also
		// reports what its importers do wrong, as a clean build would.
		await trace.stageAsync("emit", async () => {
			for (const node of compiled) this.#resolve(node);
			for (const [id, whole] of reopen)
				this.#reopen(this.#node(id), whole ? undefined : changes);
			await this.#drain();
		});
		const [reason] = this.#unresolved;
		if (reason !== undefined) {
			trace.details.rediscoverBecause = reason;
			return await this.#rediscover();
		}
		return await this.#publish();
	}

	/** The node of a module of the previous head that this build compiles from its source. */
	#compiledAgain(prior: HeadModule): Node | undefined {
		const observed = this.#moduleSource(prior.id, () => this.#observer.read(prior.path));
		if (observed.bytes === null || observed.digest === null) return undefined;
		return this.#createNode(
			prior.id,
			prior.path,
			prior.role,
			observed,
			prior,
			this.#goal(prior, observed, prior.commonJS === true),
		);
	}

	/**
	 * Re-solves the constants an edit can reach, starting from the facts of the
	 * previous head: definitions and resolved reads that changed, then the constants of
	 * any module that read a constant whose fact changed. Returns the bindings whose facts
	 * changed or that are gone, or undefined when a module it has to open has no record,
	 * which leaves the work to rediscovery.
	 */
	#refreshConstants(
		previous: ProductHead,
		edited: ReadonlyArray<Node>,
		readers: ReadonlySet<string>,
	): Set<string> | undefined {
		const { trace } = this.#c;
		const table = this.#constants!;
		const open = new Map<string, ModuleOutline>();
		const touched = new Set<string>();
		const changed = new Set<string>();
		const dirty = new Set<string>(this.#regraphed?.reordered);
		const { added = [], removed = [] } = this.#regraphed ?? {};
		const drop = (id: string, name: string) => {
			const binding = bindingKey(id, name);
			table.delete(binding);
			touched.add(binding);
			changed.add(binding);
		};
		for (const { id, constants } of removed)
			for (const { name } of constants) drop(id, name);
		for (const node of [...edited, ...added]) {
			const outline = node.outline!;
			if (outline.constants.length > 0) open.set(node.id, outline);
			const defined = new Set(outline.constants.map((constant) => constant.name));
			for (const { name } of node.prior?.constants ?? [])
				if (!defined.has(name)) drop(node.id, name);
			const before = new Map(
				this.#priorRecord(node)?.outline.constants.map((entry) => [entry.name, entry]),
			);
			trace.count("constantChecks", outline.constants.length);
			for (const constant of outline.constants) {
				const old = before.get(constant.name);
				if (old && sameDefinition(old, constant)) continue;
				const binding = bindingKey(node.id, constant.name);
				dirty.add(binding);
				touched.add(binding);
			}
		}
		const { modules, index } = this.#base!;
		const scope: ProgramScope = {
			evaluation:
				index.evaluation === undefined
					? new RecordMap(index.positions)
					: new Map(index.evaluation.map((at, order) => [modules[at]!.id, order])),
			exportsOf: (id) => this.#exportsOf(id),
			resolve: this.#resolver,
		};
		// A read's position check and kind follow the definition it reads, not only its
		// value, so whatever reads a changed or removed definition is solved again.
		for (const outline of open.values()) {
			trace.count("constantChecks", outline.constants.length);
			for (const constant of outline.constants) {
				if (constantReads(scope, outline, constant).some((key) => touched.has(key)))
					dirty.add(bindingKey(outline.id, constant.name));
			}
		}
		const loadOutline = (id: string) => {
			const node = this.#node(id);
			const outline = node.outline ?? this.#moduleRecord(node)?.outline;
			if (outline === undefined)
				trace.details.rediscoverBecause = `the record of ${id} is missing`;
			return outline;
		};
		const oldScope = { ...scope, ...headScope(previous) };
		// An export can point at a different binding even when neither binding changed value.
		for (const id of readers) {
			if (!open.has(id) && this.#baseModule(id)!.constants.length === 0) continue;
			const outline = open.get(id) ?? loadOutline(id);
			if (outline === undefined) return undefined;
			trace.count("constantChecks", outline.constants.length);
			for (const constant of outline.constants) {
				if (
					sameList(
						constantReads(oldScope, outline, constant),
						constantReads(scope, outline, constant),
					)
				)
					continue;
				open.set(id, outline);
				dirty.add(bindingKey(id, constant.name));
			}
		}
		if (touched.size === 0 && dirty.size === 0) return changed;
		const readersOf = (binding: string) => own(index.constantReaders, binding) ?? [];
		for (const binding of changed)
			for (const reader of readersOf(binding)) dirty.add(reader);
		const refreshed = refreshConstants(
			{
				...scope,
				solved: (binding) => table.get(binding),
				record: (binding, solved) => table.set(binding, solved),
				readersOf,
				outlineOf: (id) => {
					const outline = open.get(id) ?? loadOutline(id);
					if (outline !== undefined) open.set(id, outline);
					return outline;
				},
			},
			[...open.values()],
			dirty,
		);
		if (refreshed === undefined) return undefined;
		trace.count("solverVisits", refreshed.visits);
		trace.count("constantsIndexed", refreshed.indexed);
		for (const binding of refreshed.changed) changed.add(binding);
		const compiled = new Set([...edited, ...added].map(({ id }) => id));
		for (const outline of open.values()) {
			const previous = this.#baseModule(outline.id)!;
			const body = viewOf(outline, trace.programWork).families.get(MODULE_BODY);
			if (
				!compiled.has(outline.id) &&
				body?.optionalInitializer &&
				this.#hasPriorFamily(previous, MODULE_BODY) !==
					this.#hasFamily(outline, MODULE_BODY)
			) {
				trace.details.rediscoverBecause = `evaluation of ${outline.id} changed`;
				return undefined;
			}
		}
		this.#diagnostics.push(...refreshed.diagnostics);
		return changed;
	}

	/**
	 * Works out again what the `edited` modules, and those whose imports may resolve to
	 * other bindings, change of the constant objects of others. Returns the objects that
	 * the program now may change and didn't before, or the other way round, or undefined
	 * when a module it has to open has no record.
	 */
	#refreshObjects(
		previous: ProductHead,
		edited: ReadonlyArray<Node>,
		relinked: ReadonlySet<string>,
	): Array<{ readonly module: string; readonly name: string }> | undefined {
		const base = this.#base!;
		const { added = [], removed = [] } = this.#regraphed ?? {};
		const reached = new Map(
			[...edited, ...added].map((node) => [node.id, node.outline!]),
		);
		for (const id of relinked) {
			if (reached.has(id)) continue;
			const outline = this.#outlineOf(id);
			if (outline === undefined) {
				this.#c.trace.details.rediscoverBecause = `the record of ${id} is missing`;
				return undefined;
			}
			reached.set(id, outline);
		}
		const touched = new Map<string, Set<string>>();
		const touch = (module: string, name: string) => {
			const names = touched.get(module) ?? new Set();
			touched.set(module, names.add(name));
		};
		for (const [id, outline] of reached) {
			const changed = changesImported(this.#exportScope(), outline);
			this.#objectChanges.set(id, changed);
			const before = new Set<string>();
			const asked = this.#askedBefore(this.#node(id), base.index);
			for (const [module, questions] of Object.entries(asked))
				for (const key of Object.keys(questions)) {
					const name = changedName(key);
					if (name === undefined) continue;
					before.add(bindingKey(module, name));
					if (!changed.get(module)?.has(name)) touch(module, name);
				}
			for (const [module, names] of changed)
				for (const name of names)
					if (!before.has(bindingKey(module, name))) touch(module, name);
		}
		const gone = new Set(removed.map(({ id }) => previous.index.positions[id]!));
		if (gone.size > 0)
			for (const [module, groups] of Object.entries(previous.index.readers))
				for (const [by, questions] of groups) {
					if (!by.some((position) => gone.has(position))) continue;
					for (const key of questions) {
						const name = changedName(key);
						if (name !== undefined) touch(module, name);
					}
				}
		const answers: Array<{ module: string; name: string }> = [];
		for (const [module, touchedNames] of touched) {
			const exported = this.#exportsOf(module);
			if (exported === undefined) continue;
			const names = touchedNames.has(EVERY_OBJECT)
				? exported.flatMap(({ interface: entry }) =>
						entry.kind === "state" && entry.object ? [entry.local] : [],
					)
				: touchedNames;
			for (const name of names)
				if (
					this.#headChanges(previous, module, name, () => true) !==
					this.#changesObject(module, name)
				)
					answers.push({ module, name });
		}
		return answers;
	}

	/** The modules that store a function under a member name, in a build on the head's graph. */
	#storing(name: string): ReadonlyArray<string> {
		const { modules, index } = this.#base!;
		const storing = (own(index.readers, memberId(name)) ?? []).flatMap(
			([by, questions]) =>
				questions.includes(Question.stores)
					? by.map((position) => modules[position]!.id)
					: [],
		);
		return [
			...storing.filter((id) => !this.#storedNames.has(id)),
			...[...this.#storedNames].flatMap(([id, names]) => (names.has(name) ? [id] : [])),
		].sort();
	}

	/** The member names that a module no longer stores a function under, or didn't before. */
	#restored(previous: ProductHead, edited: ReadonlyArray<Node>): Set<string> {
		const { added = [], removed = [] } = this.#regraphed ?? {};
		const namesOf = (outline: ModuleOutline) =>
			viewOf(outline, this.#c.trace.programWork).stores.methods;
		const changed = new Set<string>();
		for (const { id, outline } of added) {
			const names = namesOf(outline!);
			this.#storedNames.set(id, names);
			for (const name of names.keys()) changed.add(name);
		}
		for (const node of edited) {
			const had = namesOf(this.#priorRecord(node)!.outline);
			const has = namesOf(node.outline!);
			this.#storedNames.set(node.id, has);
			for (const name of had.keys()) if (!has.has(name)) changed.add(name);
			for (const name of has.keys()) if (!had.has(name)) changed.add(name);
		}
		const gone = new Set(removed.map(({ id }) => previous.index.positions[id]!));
		if (gone.size > 0)
			for (const [id, groups] of Object.entries(previous.index.readers)) {
				const name = memberName(id);
				if (name === undefined) continue;
				for (const [by, questions] of groups)
					if (
						questions.includes(Question.stores) &&
						by.some((position) => gone.has(position))
					)
						changed.add(name);
			}
		return changed;
	}

	/** Whether an edited module passes on exports of other modules than it did in `previous`. */
	#passesOnElsewhere(previous: ProductHead, { id, prior, exports }: Node): boolean {
		const targets = (
			entries: ModuleOutline["exports"],
			resolve: ImportResolver,
		): Array<string> => {
			const found = new Set(
				entries.flatMap(({ interface: entry }) =>
					entry.kind === "star" || entry.kind === "reexport" || entry.kind === "namespace"
						? (resolve(id, entry.specifier) ?? [])
						: [],
				),
			);
			return [...found].sort();
		};
		return !sameList(
			targets(prior!.exports, headScope(previous).resolve),
			targets(exports!, this.#resolver),
		);
	}

	/** Whether another module may change a constant object, in a build on the head's graph. */
	#changesObject(module: string, name: string): boolean {
		const base = this.#base!;
		if (base.traits.computedImports) return true;
		for (const changes of this.#objectChanges.values())
			if (namesObject(changes, module, name)) return true;
		return this.#headChanges(base, module, name, (id) => !this.#objectChanges.has(id));
	}

	/** Whether one of the modules of a head that `counts` accepts may change an object. */
	#headChanges(
		{ modules, index }: ProductHead,
		module: string,
		name: string,
		counts: (id: string) => boolean,
	): boolean {
		const keys = [changedByKey(name), changedByKey(EVERY_OBJECT)];
		return (own(index.readers, module) ?? []).some(
			([by, questions]) =>
				questions.some((key) => keys.includes(key)) &&
				by.some((position) => counts(modules[position]!.id)),
		);
	}

	/** The previous head's entry for a module that has no node in this build. */
	#baseModule(id: string): HeadModule | undefined {
		return this.#base && headEntry(this.#base, id);
	}

	/**
	 * A module that asks for a thread through a function whose export now leads elsewhere, when
	 * an edit changed exports. That function decides whether the module it names is one that a
	 * thread starts, and so the role of that module.
	 */
	#changedWorkerFactory(
		head: ProductHead,
		edited: ReadonlyArray<Node>,
	): string | undefined {
		if (
			this.#regraphed === undefined &&
			edited.every(({ prior, exports }) => sameExports(prior!.exports, exports!))
		)
			return undefined;
		const scopes = [headScope(head), this.#exportScope()];
		return this.#base!.modules.find(({ id, traits }) =>
			traits.workerRequests?.some(({ factory }) => {
				if (factory === undefined) return false;
				const [was, is] = scopes.map((scope) => {
					const target = scope.resolve(id, factory.specifier);
					return target && JSON.stringify(resolveExport(scope, target, factory.name));
				});
				return was !== is;
			}),
		)?.id;
	}

	/** Whether a namespace object that the launcher of `head` fills can hold a constant. */
	#namespaceHolds({ traits, workers }: ProductHead, binding: string): boolean {
		if (!traits.namespaces) return workers!.some((id) => this.#mayExport(id, binding));
		const module = bindingModule(binding);
		const name = binding.slice(module.length + 1);
		return (
			this.#exportsOf(module)?.some(
				({ name: exported, interface: entry }) =>
					(entry.kind === "constant" || entry.kind === "state") &&
					(entry.local ?? exported) === name,
			) === true
		);
	}

	/** Whether module `id` exports the constant `binding`, or passes on exports that can include it. */
	#mayExport(id: string, binding: string): boolean {
		const scope = this.#exportScope();
		return this.#exportsOf(id)!.some(({ name, interface: entry }) => {
			if (entry.kind === "star" || entry.kind === "namespace") return true;
			const found = resolveExport(scope, id, name);
			return (
				found !== undefined &&
				found !== "ambiguous" &&
				bindingKey(found.module, found.name) === binding
			);
		});
	}

	#exportsOf(id: string): ModuleOutline["exports"] | undefined {
		this.#c.trace.count("exportLookups");
		const node = this.#nodes.get(id);
		return node ? node.exports : this.#baseModule(id)?.exports;
	}

	#importTarget(
		importer: string,
		specifier: string,
		resolveOnly?: true,
	): string | undefined {
		this.#c.trace.count("importLookups");
		const imports =
			this.#nodes.get(importer)?.imports ?? this.#baseModule(importer)?.imports;
		if (imports === undefined) return undefined;
		const cache = resolveOnly ? this.#filenameTargets : this.#importTargets;
		let targets = cache.get(imports);
		if (targets === undefined) {
			targets = new Map(
				imports
					.filter((edge) => edge.resolveOnly === resolveOnly && edge.module !== undefined)
					.map((edge) => [edge.specifier, edge.module!]),
			);
			cache.set(imports, targets);
		}
		return targets.get(specifier);
	}

	/** A module's node, created from the previous head's entry when the build first reaches it. */
	#node(id: string): Node {
		const existing = this.#nodes.get(id);
		if (existing) return existing;
		const prior = this.#baseModule(id);
		if (prior === undefined)
			throw new Error(`${id} is in neither this build nor its head`);
		const observed = this.#moduleSource(prior.id, () => this.#observer.read(prior.path));
		const node = this.#createNode(
			prior.id,
			prior.path,
			prior.role,
			observed,
			prior,
			this.#goal(prior, observed, prior.commonJS === true),
		);
		if (prior.commonJS) Object.assign(node, priorNames(prior), { commonJS: true });
		node.exports = prior.exports;
		node.imports = prior.imports;
		this.#c.trace.count("importEdgesCopied", prior.imports.length);
		node.bucket = prior.bucket;
		return node;
	}

	/** A module of the link order as this build left it: its node, or else the head's entry. */
	#linked(module: Linked): Linked {
		return this.#nodes.get(module.id) ?? module;
	}

	/** Visits the graph from the entry, reusing outlines and families by record key. */
	async #rediscover(): Promise<BuildOutcome> {
		const { trace } = this.#c;
		trace.count("discoveryPasses");
		for (const node of this.#nodes.values())
			if (isBound(node)) this.#bound.set(node.id, node);
		this.#nodes.clear();
		this.#commonJSScans.clear();
		this.#commonJSProbes.clear();
		this.#workerAliases.clear();
		this.#workerRoles.clear();
		this.#waiters.clear();
		this.#constants = undefined;
		this.#objectChanges.clear();
		this.#storedNames.clear();
		this.#program = undefined;
		this.#headProgram = undefined;
		this.#regraphed = undefined;
		this.#graph = undefined;
		this.#reachedEarly = new Set();
		this.#exportMemo = undefined;
		this.#deferred.clear();
		this.#unresolved.clear();
		// Discovery tells again what doesn't compile, of the modules it still reaches.
		this.#diagnostics.length = 0;
		this.#failures.splice(
			0,
			Infinity,
			...this.#failures.filter((failure) => !(failure instanceof CompileError)),
		);
		this.#importErrors.clear();
		this.#identityImporters.clear();
		this.#identitySource = undefined;
		this.#linksPrepared = false;
		this.#base = undefined;
		this.#observer.forget();
		// They keep the manifests they read, which the observer then would not see again.
		const conditions = this.#c.options.conditions ?? DEFAULT_EXPORT_CONDITIONS;
		this.#packages = new Packages(conditions);
		this.#requiredPackages = new Packages(conditions, "require");
		this.#found.clear();
		this.#headGraph = false;
		// Node runs the entry from its real path too, unless `--preserve-symlinks-main`.
		const entry = this.#observer.resolve(this.#c.entry).real ?? this.#c.entry;
		const root = this.#c.options.projectRoot;
		this.#rootDirectory =
			root === undefined
				? (this.#packageScope(entry)?.root ?? path.dirname(entry))
				: (this.#observer.resolve(path.resolve(root)).real ?? path.resolve(root));
		const entryId = this.#startedModule(moduleId(this.#rootDirectory, entry));
		await trace.stageAsync("discover", async () => {
			this.#visit(entryId, "entry");
			await this.#drain();
		});
		return await this.#publish();
	}

	#createNode(
		id: string,
		file: string,
		role: ModuleRole,
		observed: ObservedSource & { readonly generated?: true },
		prior: HeadModule | undefined,
		goal: FileGoal,
	): Node {
		const script =
			scriptFile(id) === undefined ? undefined : this.#c.options.scriptGoals?.[file];
		const requestAliases = observed.generated
			? undefined
			: this.#aliasesOfRole(file, role).requestsIn(
					observed,
					file.startsWith(LIBRARY_ROOT)
						? undefined
						: importedBuiltins(
								this.#packages,
								this.#requiredPackages,
								file,
								observed,
								this.#observer,
								this.#c.trace.frontend?.source(file),
							),
					this.#c.trace.frontend?.source(file),
				);
		const previous = this.#c.previous && headEntry(this.#c.previous.head, id);
		const reachedEarly = previous?.reachedEarly === true;
		const unreached = previous?.unreached;
		const node: Node = {
			loadErrors: [],
			id,
			...(script === undefined ? {} : { script }),
			reachedEarly,
			unreached,
			// What the head says of a module only holds for the source that it was placed from.
			// An edited one is bound first, and `#placeEdited` decides.
			graphFacts:
				this.#base === undefined || prior?.digest !== observed.digest
					? undefined
					: headFacts({ reachedEarly, unreached }),
			...(requestAliases === undefined ? {} : { requestAliases }),
			path: file,
			role,
			goal,
			...(goal === "detect" ? { detected: true } : {}),
			...(goal === "commonjs"
				? {
						commonJS: true,
						...(file.endsWith(".json") ? { commonJSExports: [], reexports: [] } : {}),
					}
				: {}),
			digest: observed.digest!,
			source: observed.deferred ? undefined : observed.bytes!,
			prior,
			links: undefined,
			outline: undefined,
			exports: undefined,
			imports: undefined,
			owner: undefined,
			compileJob: undefined,
			compileUs: undefined,
			emitted: new Map(),
			families: undefined,
			bucket: undefined,
			record: undefined,
			recordLoaded: false,
			priorRecord: undefined,
			priorRecordLoaded: false,
			resolving: false,
			asked: undefined,
			changed: false,
		};
		this.#c.trace.count("nodesCreated");
		this.#nodes.set(id, node);
		return node;
	}

	#visit(
		id: string,
		role: ModuleRole,
		importer?: {
			id: string;
			line: number;
			column: number;
			specifier: string;
			require?: true;
		},
	): void {
		const isKnown = this.#nodes.has(id) || this.#baseModule(id) !== undefined;
		if (isKnown && (importer === undefined || importsSource(id))) return;
		const data = dataModule(id);
		const fileId = data?.file ?? scriptFile(id) ?? id;
		const file = isLibraryModule(fileId)
			? LIBRARY_ROOT + fileId.slice(LIBRARY_MODULE_PREFIX.length)
			: path.join(this.#rootDirectory, fileId);
		const at = importer ?? { id, line: 1, column: 1, specifier: fileId };
		// `require` takes files that an import doesn't, so what one request may load says nothing
		// of the next. Each is checked, whichever of them comes first.
		const reportFormat = () =>
			this.#diagnostics.push({
				file: at.id,
				line: at.line,
				column: at.column,
				message: file.endsWith(".node")
					? addonImport(id)
					: `unsupported module format ${JSON.stringify(id)}`,
			});
		const isLoadable = importer?.require ? !file.endsWith(".node") : importsSource(file);
		if (isKnown) {
			if (!isLoadable && data === undefined && this.#generatedSource(id) === undefined)
				reportFormat();
			return;
		}
		if (role === "dependency") role = this.#workerRoles.get(id) ?? role;
		this.#c.trace.count("moduleVisits");
		const observed = this.#moduleSource(id, () =>
			data === undefined && this.#c.previous !== undefined
				? this.#observer.lazySource(file)
				: this.#observer.read(file),
		);
		if (observed.digest === null) {
			const meant = importer && this.#meantImport(file, importer.specifier);
			const missing = notFound(
				at,
				`cannot find module ${JSON.stringify(at.specifier)}${meant === undefined ? "" : `; did you mean ${JSON.stringify(meant)}?`}`,
			);
			if (importer === undefined) this.#diagnostics.push(missing);
			else this.#nodes.get(importer.id)!.loadErrors.push(missing);
			return;
		}
		const json = file.endsWith(".json") && importer?.require === true;
		const sourceFile = data === undefined && !observed.generated;
		if (sourceFile && !json && !isLoadable) {
			reportFormat();
			return;
		}
		this.#discover(
			id,
			file,
			role,
			observed,
			this.#goal({ id, path: file }, observed, json),
		);
	}

	#discover(
		id: string,
		file: string,
		role: ModuleRole,
		observed: ObservedSource & { readonly generated?: true },
		goal: FileGoal,
	): void {
		const commonJS = goal === "commonjs";
		const previous = this.#c.previous && headEntry(this.#c.previous.head, id);
		const prior =
			previous?.role === role &&
			(goal === "detect" || (previous.commonJS === true) === commonJS)
				? previous
				: undefined;
		const node = this.#createNode(id, file, role, observed, prior, goal);
		// The key of its record has what only a parse tells of some files: whether they are
		// CommonJS, and the names that those export. The previous head has it of the same text.
		const isTold = goal !== "detect" && (!commonJS || node.commonJSExports !== undefined);
		const isKnown =
			prior?.digest === node.digest && (goal !== "detect" || prior.detected === true);
		if (isTold || !isKnown || !prior.commonJS) {
			this.#load(node, isTold || isKnown);
			return;
		}
		node.discovery = prior.discovery;
		// The other files that it has names of can have changed, or be others now.
		this.#track(
			this.#commonJSExports(
				file,
				this.#source(node),
				prior.discovery ?? { exports: commonJSNames(prior), reexports: [] },
			).then((names) => {
				this.#nameCommonJSExports(node, names);
				this.#load(node, true);
			}),
		);
	}

	/** The key of its record has the names, so one that was looked for before them isn't its own. */
	#nameCommonJSExports(node: Node, names: CommonJSExports): void {
		node.commonJS = true;
		node.commonJSExports = names.commonJSExports;
		node.reexports = names.reexports;
		this.#forgetRecord(node);
	}

	/** Something that the key of its record has changed, so what was found isn't its own. */
	#forgetRecord(node: Node): void {
		node.record = undefined;
		node.recordLoaded = false;
		node.residentRecord = undefined;
	}

	/**
	 * Takes the links of a discovered module from what an earlier build has of it, or else has
	 * it opened. Until a node `isKeyed`, no record can be told to be its own. The imports are
	 * the same however the module is placed, so a record tells them before the graph tells
	 * whether it is the one for this program.
	 */
	#load(node: Node, isKeyed: boolean): void {
		const record = isKeyed ? this.#moduleRecord(node) : undefined;
		if (record) {
			this.#adoptLinks(node, record.outline);
			return;
		}
		const bound = this.#bound.get(node.id);
		this.#bound.delete(node.id);
		if (bound === undefined || !opensAlike(bound, node)) {
			this.#compile(node, { want: this.#wanted(node) });
			return;
		}
		node.owner = bound.owner;
		node.compileJob = bound.compileJob;
		this.#adoptLinks(node, bound.links);
	}

	/**
	 * With no earlier revision to compare against, the compile job emits eagerly; otherwise
	 * the outline is compared with that revision's records first.
	 */
	#wanted({ prior, role }: Node): ReadonlyArray<string> | null {
		return prior || (role !== "dependency" && role !== "entry") ? [] : null;
	}

	#source(node: Node): Uint8Array {
		return (node.source ??= this.#observer.read(node.path).bytes!);
	}

	/**
	 * The aliases that apply in `file`: those of the program's own modules. The library
	 * sources the driver compiles in keep the modules they were written for, and so does the
	 * entry that a command generates to run a program.
	 */
	#aliasesOfRole(file: string, role: ModuleRole): ModuleAliases {
		return file.startsWith(LIBRARY_ROOT) ||
			(role !== "dependency" && this.#c.options.projectRoot !== undefined)
			? NO_ALIASES
			: this.#aliases;
	}

	/**
	 * The import whose file exists where `specifier` named the missing `file`, as other
	 * tools read it: without the extension, for a directory or with the one tsc emits.
	 */
	#meantImport(file: string, specifier: string): string | undefined {
		if (!/^\.\.?\//u.test(specifier)) return undefined;
		const endings = [".ts", ".js", ".mts", ".mjs", ".cts", ".cjs"];
		const rename = [
			...endings.map((ending) => (name: string) => name + ending),
			...endings.map((ending) => (name: string) => `${name}/index${ending}`),
			(name: string) => name.replace(/\.([cm]?)js$/u, ".$1ts"),
		].find((renamed) => {
			const candidate = renamed(file);
			return candidate !== file && this.#observer.resolve(candidate).kind === "file";
		});
		return rename?.(specifier.replace(/\/$/u, ""));
	}

	/**
	 * Discovery and edits must use the same grammar for a file. `isRequired` distinguishes
	 * JSON loaded by CommonJS from an imported module.
	 */
	#goal(
		{ id, path: file }: Pick<HeadModule, "id" | "path">,
		{ generated = false }: { readonly generated?: boolean },
		isRequired: boolean,
	): FileGoal {
		if (file.endsWith(".json") && isRequired) return "commonjs";
		// A build that is given the goals of its scripts has no CommonJS files.
		return generated ||
			dataModule(id) !== undefined ||
			this.#c.options.scriptGoals !== undefined
			? "module"
			: this.#fileGoal(file);
	}

	#fileGoal(file: string): FileGoal {
		return fileGoal(file, this.#packageScope(file)?.manifest.type);
	}

	/** The package that governs `file`, whose manifest every build that asks rests on. */
	#packageScope(file: string): ReturnType<Packages["scope"]> {
		try {
			return this.#packages.scope(file, this.#observer);
		} catch (error) {
			if (!(error instanceof PackageResolutionError)) throw error;
			throw new CompileError([{ file, line: 1, column: 1, message: error.message }]);
		}
	}

	async #commonJSExports(
		file: string,
		source: Uint8Array,
		discovery: CommonJSDiscovery,
		parent?: number,
	): Promise<CommonJSExports> {
		const walk = this.#walkCommonJSExports(file, source, discovery);
		let next = walk.next();
		while (!next.done) {
			const { current, bytes } = next.value;
			const frontend = this.#c.trace.frontend?.source(current);
			const goal =
				current.endsWith(".js") || current.endsWith(".json")
					? "commonjs"
					: this.#fileGoal(current);
			let discovered: CommonJSDiscovery | undefined;
			if (goal === "commonjs" && !isTypeScript(current)) {
				discovered = detectCommonJSExports(
					current,
					() => new TextDecoder().decode(bytes),
					frontend,
				);
			} else if (goal !== "module") {
				let probe = this.#commonJSProbes.get(current);
				if (probe === undefined) {
					probe = this.#run(
						{
							type: "scan-commonjs",
							job: this.#c.scheduler.nextJob(),
							moduleId: moduleId(this.#rootDirectory, current),
							digest: sha256(bytes),
							source: bytes,
							goal,
							output: this.#c.product.request,
							frontendSource: frontend === undefined ? undefined : current,
						},
						{ parent, costUs: estimateCompileUs(bytes) },
					).then(({ reply }) => reply.commonJSDiscovery);
					this.#commonJSProbes.set(current, probe);
				}
				discovered = await probe;
			}
			next = walk.next(discovered);
		}
		return next.value;
	}

	/** The wrapper's body snapshots the final values, independent of who contributed their names. */
	*#walkCommonJSExports(
		file: string,
		source: Uint8Array,
		discovery?: CommonJSDiscovery,
	): Generator<
		{ readonly current: string; readonly bytes: Uint8Array },
		CommonJSExports,
		CommonJSDiscovery | undefined
	> {
		const names = new Set<string>();
		const visited = new Set<string>();
		const pending = [file];
		while (pending.length > 0) {
			const current = pending.pop()!;
			if (visited.has(current)) continue;
			visited.add(current);
			let scan = this.#commonJSScans.get(current);
			if (scan === undefined) {
				const bytes = current === file ? source : this.#observer.read(current).bytes;
				if (bytes === null) continue;
				const found =
					(current === file ? discovery : undefined) ?? (yield { current, bytes });
				if (found === undefined) continue;
				const { exports, reexports } = found;
				const targets = [];
				const aliases = this.#aliasesOfRole(current, "dependency");
				for (const written of reexports) {
					const request = aliases.named(written);
					if (sourceNodeModule(request.target) !== undefined) continue;
					const target = this.#locateRequired(current, request);
					if (target !== undefined && forwardsNames(target)) targets.push(target);
				}
				scan = { names: exports.filter(isCommonJSNamedExport), targets };
				this.#commonJSScans.set(current, scan);
			}
			for (const name of scan.names) names.add(name);
			for (const target of scan.targets) pending.push(target);
		}
		visited.delete(file);
		return {
			commonJSExports: [...names].sort(),
			reexports: [...visited].map((other) => moduleId(this.#rootDirectory, other)).sort(),
		};
	}

	/** Takes what the graph is made of, and goes on to the modules that this one asks for. */
	#adoptLinks(
		node: Node,
		links: ModuleLinks,
		// On the previous head's graph the head holds every resolution, validated, until an
		// edited module imports something else.
		discovering = this.#base === undefined || node.prior === undefined,
	): void {
		node.links = links;
		node.commonJS = links.commonJS;
		if (links.commonJS && node.commonJSExports === undefined) {
			const names = links.exports.map(({ name }) => name).filter(isCommonJSNamedExport);
			this.#nameCommonJSExports(node, { commonJSExports: names, reexports: [] });
		}
		const imports: Array<ImportEdge> = [];
		for (const [index, record] of links.imports.entries()) {
			const at = {
				id: node.id,
				line: record.line,
				column: record.column,
				specifier: record.specifier,
				...(record.require === undefined ? {} : { require: true as const }),
			};
			const previous = node.prior?.imports[index];
			const found = discovering
				? this.#importedModule(
						node,
						record,
						this.#locate(
							node,
							at,
							record.require ?? (record.resolveOnly ? record.specifier : undefined),
							record.dynamicOnly,
							record.createdRequireBase,
						),
					)
				: previous?.specifier === record.specifier &&
					  previous.resolveOnly === record.resolveOnly
					? previous.module
					: undefined;
			// The program throws when it requires an addon, so that it can do without.
			const unusable =
				record.require !== undefined &&
				found !== undefined &&
				(found.endsWith(".node") ||
					(record.guessed && !importsSource(found) && !found.endsWith(".json")));
			const module = unusable ? undefined : found;
			if (
				(record.resolveOnly || record.require !== undefined || record.dynamicOnly) &&
				module === undefined
			)
				continue;
			imports.push({
				specifier: record.specifier,
				module: module ?? "",
				...(record.resolveOnly ? { resolveOnly: true } : {}),
			});
			if (record.resolveOnly) continue;
			if (discovering && module !== undefined) this.#visit(module, "dependency", at);
			if (discovering && requestsPool(record, links.exports)) {
				this.#workerRoles.set(POOL_MODULE, this.#workerRoles.get(POOL_MODULE) ?? "pool");
				imports.push({ specifier: POOL_EDGE, module: POOL_MODULE });
				this.#visit(POOL_MODULE, "dependency");
			}
		}
		node.imports = imports;
	}

	/**
	 * The record an import of module `id` loads. The entry starts each file it imports
	 * statically, so one the build gives a goal runs as a Script; every other import
	 * loads the file's Module record.
	 */
	#importedModule(
		node: Node,
		record: ImportRecord,
		id: string | undefined,
	): string | undefined {
		return id !== undefined &&
			node.role === "entry" &&
			!record.dynamicOnly &&
			!record.resolveOnly &&
			record.require === undefined
			? this.#startedModule(id)
			: id;
	}

	/**
	 * The record that runs the file of module `id` when the entry starts it: its
	 * Script when the build gives the file a goal.
	 */
	#startedModule(id: string): string {
		return this.#c.options.scriptGoals?.[path.join(this.#rootDirectory, id)] === undefined
			? id
			: SCRIPT_MODULE_PREFIX + id;
	}

	/**
	 * Adds the edges to the modules that threads start with. Only a graph tells which of the
	 * functions that take a URL come from the modules that start threads.
	 */
	#discoverWorkers(graph: () => SealedGraph): void {
		const nodes = [...this.#nodes.values()];
		const asking = nodes.filter(({ links }) => links!.workerRequests !== undefined);
		if (asking.length === 0) return;
		const startsWorkers = nodes.some(
			({ links }) =>
				links!.nodeWorkers === true ||
				links!.imports.some((record) => record.specifier === WORKERS_MODULE),
		);
		const workerFactory = hostImportSlot(INTERNAL_WORKERS_MODULE, "createWorkerUrl");
		// Sealing reads the links of every module, and an edge below adds a module that has none
		// yet. So each factory is looked up before the first edge.
		const fromFactory = new Set(
			asking.flatMap((node) =>
				node.links!.workerRequests!.filter(({ factory }) => {
					if (factory === undefined) return false;
					const imported = this.#importTarget(node.id, factory.specifier);
					const found =
						imported === undefined
							? undefined
							: graph().resolveExport(imported, factory.name);
					return (
						found !== undefined &&
						found !== "ambiguous" &&
						found.interface.kind === "host" &&
						found.interface.slot === workerFactory
					);
				}),
			),
		);
		for (const node of asking) {
			for (const request of node.links!.workerRequests!) {
				const explicit =
					request.factory === undefined
						? request.explicit === true
						: fromFactory.has(request);
				if (!explicit && !startsWorkers) continue;
				const specifier = `${WORKER_EDGE}${request.from ?? "url"}:${request.specifier}`;
				if (node.imports!.some((edge) => edge.specifier === specifier)) continue;
				const named = request.from
					? undefined
					: this.#aliasesOfRole(node.path, node.role).named(request.specifier);
				let href: URL | undefined;
				let target: string | undefined;
				try {
					href = request.from
						? pathToFileURL(
								path.join(
									request.from === "module" ? node.path : this.#rootDirectory,
									request.specifier,
								),
							)
						: new URL(request.specifier, pathToFileURL(node.path));
					target = fileURLToPath(href);
				} catch (error) {
					if (!(error instanceof TypeError)) throw error;
				}
				let file = target;
				if (named?.aliased)
					try {
						file = this.#resolveNamed(node.path, named);
					} catch (error) {
						if (!(error instanceof PackageResolutionError)) throw error;
						file = undefined;
					}
				const resolved = file === undefined ? undefined : this.#observer.resolve(file);
				if (resolved?.kind !== "file" || resolved.real === null) {
					if (explicit)
						this.#diagnostics.push({
							file: node.id,
							line: request.line,
							column: request.column,
							message: `cannot find worker entry ${JSON.stringify(request.specifier)}`,
						});
					continue;
				}
				const module = moduleId(this.#rootDirectory, resolved.real);
				const alias =
					moduleFile(moduleId(this.#rootDirectory, target!)) + href!.search + href!.hash;
				if (alias !== moduleFile(module)) {
					const aliases = this.#workerAliases.get(module) ?? new Set<string>();
					aliases.add(alias);
					this.#workerAliases.set(module, aliases);
				}
				node.imports = [...node.imports!, { specifier, module }];
				this.#workerRoles.set(module, this.#workerRoles.get(module) ?? "worker");
				this.#visit(module, "dependency");
			}
		}
	}

	/**
	 * Discovers the modules again that threads turned out to start with, since their bodies
	 * carry the rows of a worker. The aliases of a module depend on its role too, so it can
	 * ask for other modules than before.
	 */
	#assignWorkerRoles(): boolean {
		let changed = false;
		for (const [id, role] of this.#workerRoles) {
			const node = this.#nodes.get(id);
			if (node?.role !== "dependency" && node?.role !== "entry") continue;
			changed = true;
			this.#release(node);
			this.#nodes.delete(id);
			this.#discover(
				id,
				node.path,
				node.role === "entry" ? "entry-worker" : role,
				this.#moduleSource(id, () => this.#observer.read(node.path)),
				node.goal,
			);
		}
		return changed;
	}

	/** Drops the modules that only another role of one that asks for them led to. */
	#dropUnreached(entry: string): void {
		const reached = new Set([entry]);
		for (const id of reached)
			for (const { module, resolveOnly } of this.#nodes.get(id)?.imports ?? [])
				if (!resolveOnly && module !== undefined) reached.add(module);
		for (const [id, node] of this.#nodes) {
			if (reached.has(id)) continue;
			this.#release(node);
			this.#nodes.delete(id);
			this.#identityImporters.delete(id);
		}
	}

	/** Lets go of what the owner of a module still has of it. */
	#release(node: Node): void {
		if (node.owner === undefined) return;
		this.#c.scheduler.release(node.owner, { moduleId: node.id, digest: node.digest });
		node.owner = undefined;
	}

	/**
	 * Closes the graph once every module that was asked for is bound, unless the threads it
	 * starts lead to more of them. Nothing before this depends on how a module is placed, and
	 * nothing after it changes the graph.
	 */
	#closeGraph(): boolean {
		const entry = [...this.#nodes.values()].find(({ role }) => isEntryRole(role))!.id;
		this.#dropUnreached(entry);
		let graph: SealedGraph | undefined;
		const sealed = () => (graph ??= this.#sealGraph(entry));
		const known = this.#nodes.size;
		this.#discoverWorkers(sealed);
		if (this.#assignWorkerRoles() || this.#nodes.size !== known) return false;
		this.#graph = sealed();
		this.#reachedEarly = this.#graph.reachedEarly;
		return true;
	}

	#sealGraph(entry: string): SealedGraph {
		this.#c.trace.count("graphSeals");
		const modules = new Map<string, ModuleLinks>();
		for (const node of this.#nodes.values())
			modules.set(
				node.id,
				// A module that can't load is never evaluated, and some of its requests lead nowhere.
				nodeLinks(node, node.loadErrors.length > 0 ? emptyOutline(node) : node.links!),
			);
		// Code that a program evaluates at run time can reach any declaration.
		const keepAll = this.#c.product.request.evalPolicy === true;
		return sealGraph(entry, modules, this.#resolver, { keepAll });
	}

	/**
	 * Places every module with what the closed graph says of it: from its record when that was
	 * made for the same, on the participant that has it bound, or else with a job of its own.
	 */
	#placeModules(graph: SealedGraph): void {
		// Discovery reached these no more. One that it opened again took the place of the other.
		for (const [id, node] of this.#bound) if (!this.#nodes.has(id)) this.#release(node);
		this.#bound.clear();
		for (const node of this.#nodes.values()) {
			const facts = graph.facts(node.id);
			// One that didn't bind has nothing to place, and the head still says how it was placed.
			if (node.outline !== undefined) {
				node.reachedEarly = facts.reachedEarly;
				node.unreached = facts.unreached;
				continue;
			}
			this.#place(node, facts);
		}
	}

	#place(node: Node, facts: ModuleGraphFacts): void {
		const { trace } = this.#c;
		node.graphFacts = facts;
		trace.count("unreachedUnits", facts.unreached?.length ?? 0);
		if (
			node.reachedEarly !== facts.reachedEarly ||
			!sameList(node.unreached ?? [], facts.unreached ?? [])
		) {
			if (node.record !== undefined) trace.count("recordsKeyedAgain");
			node.reachedEarly = facts.reachedEarly;
			node.unreached = facts.unreached;
			this.#forgetRecord(node);
		}
		const record = this.#moduleRecord(node);
		if (record !== undefined) {
			this.#release(node);
			this.#adoptOutline(node, record.outline);
		} else this.#compile(node, { want: this.#wanted(node) }, node.compileJob, node.owner);
	}

	/**
	 * Places the edited modules of a build on the previous head's graph, once they are bound.
	 * What the head says of every module holds while each of them mentions what it did and
	 * asks for the same modules. Otherwise the links of the whole graph tell again what each
	 * module is placed with, and the modules of which that changed join `edited` to be placed
	 * again: their text is the same, and what the build makes of them is not. Returns why only
	 * discovery can place them.
	 */
	async #placeEdited(edited: Array<Node>): Promise<string | undefined> {
		const { trace, product } = this.#c;
		const head = this.#base!;
		// One that didn't bind failed, and has nothing to place.
		const bound = edited.filter(isBound);
		let mentionsSame = true;
		let requestsSame = true;
		for (const node of bound) {
			const before = this.#priorRecord(node)?.outline;
			if (before === undefined) return `the record of ${node.id} is missing`;
			const { traits } = node.prior!;
			if (!startsAlike(traits, traitsOf(nodeLinks(node, node.links))))
				return `what ${node.id} can load or start changed`;
			mentionsSame &&= mentionsAlike(before, node.links);
			requestsSame &&=
				traits.topLevelAwait === node.links.topLevelAwait &&
				sameRequests(node.prior!.imports, this.#usesOf(node.id, node.links.imports));
		}
		if (mentionsSame && requestsSame) {
			for (const node of bound) this.#placeAgain(node, headFacts(node));
			return undefined;
		}
		const failed = head.modules.find(({ importError }) => importError !== undefined);
		if (failed !== undefined)
			return `the previous graph has no links of ${failed.id}, which failed`;
		const mentions = this.#readMentions(head);
		if (mentions === undefined) return "the mentions of the previous graph are missing";
		if (!requestsSame) return await this.#regraph(edited, bound, mentions);
		const links = new Map<string, ReachLinks>(
			head.modules.map((module) => [module.id, headLinks(module, mentions)]),
		);
		for (const node of bound) links.set(node.id, nodeLinks(node, node.links));
		const unreached = unreachedUnits(links, this.#resolver, {
			keepAll: product.request.evalPolicy === true,
		});
		const factsOf = (id: string, reachedEarly: boolean): ModuleGraphFacts => {
			const units = unreached.get(id);
			return { reachedEarly, ...(units === undefined ? {} : { unreached: units }) };
		};
		for (const prior of head.modules) {
			if (this.#nodes.has(prior.id)) continue;
			const facts = factsOf(prior.id, prior.reachedEarly === true);
			if (isPlacedWith(prior, facts)) continue;
			const node = this.#compiledAgain(prior);
			if (node === undefined) return `${prior.id} can't be read`;
			trace.count("recordsKeyedAgain");
			edited.push(node);
			this.#placeAgain(node, facts);
		}
		for (const node of bound) this.#placeAgain(node, factsOf(node.id, node.reachedEarly));
		return undefined;
	}

	/** Places a module of the previous head that this build has to compile, whatever its record. */
	#placeAgain(node: Node, facts: ModuleGraphFacts): void {
		node.graphFacts = facts;
		node.reachedEarly = facts.reachedEarly;
		node.unreached = facts.unreached;
		this.#c.trace.count("unreachedUnits", facts.unreached?.length ?? 0);
		this.#compile(node, { want: [] }, node.compileJob, node.owner);
	}

	/**
	 * Gives the edited modules the graph that their requests make: discovers the modules that
	 * the previous head didn't have, leaves out those that nothing imports anymore, and seals
	 * the graph from the links of all others, which the head and `mentions` hold. Only the
	 * modules that this places otherwise than before are placed again. `#base` becomes the
	 * previous head with that graph, so whatever the build looks up in it goes by this one.
	 *
	 * Which modules threads start with, and with that the roles of modules, follows from
	 * functions that any module can pass on. That stays with discovery, as do errors: a
	 * dynamic import can turn those into a rejection.
	 */
	async #regraph(
		edited: Array<Node>,
		bound: ReadonlyArray<BoundNode>,
		mentions: Mentions,
	): Promise<string | undefined> {
		const { trace, product } = this.#c;
		const head = this.#base!;
		for (const node of bound) this.#adoptLinks(node, node.links, true);
		await this.#settle();
		if (this.#failures.length > 0 || this.#diagnostics.length > 0)
			return "a module of the changed graph does not compile";
		const unloadable = [...this.#nodes.values()].find(
			({ loadErrors }) => loadErrors.length > 0,
		);
		if (unloadable !== undefined) return `${unloadable.id} can't load what it imports`;
		if (this.#identityImporters.size > 0)
			return `imports of ${COMPILER_IDENTITY_MODULE} changed`;

		const rows = new Map(head.modules.map((module) => [module.id, module]));
		for (const node of this.#nodes.values()) rows.set(node.id, this.#graphEntry(node));
		const entry = head.modules.at(-1)!.id;
		const requested = (id: string) => {
			const node = this.#nodes.get(id);
			return node === undefined
				? requestTargets(rows.get(id)!)
				: edgeTargets(node.imports!);
		};
		const order = linkOrder(
			entry,
			(id) => [...requested(id), ...(rows.get(id)!.starts ?? [])],
			trace,
		);
		const reached = new Set(order);
		const removed = head.modules.filter(({ id }) => !reached.has(id));
		// An edited module that left the graph can have asked for modules that never joined it.
		const unreached = [...this.#nodes.values()].filter(({ id }) => !reached.has(id));
		const modules = order.map((id) => rows.get(id)!);
		const threads = threadChange(head.modules, modules);
		if (threads !== undefined) return threads;
		// A URL names the module of a thread only in a program that starts threads. A module
		// that is here for such a URL can't be what makes the program one.
		if (
			modules.some(({ starts }) => starts !== undefined) &&
			!linkOrder(entry, requested, trace).some((id) => startsThreads(rows.get(id)!))
		)
			return "only modules that threads start with start threads";
		for (const node of unreached) {
			this.#release(node);
			this.#nodes.delete(node.id);
			if (edited.includes(node)) edited.splice(edited.indexOf(node), 1);
		}
		const added = [...this.#nodes.values()].filter(
			({ id }) => headEntry(head, id) === undefined,
		);

		const links = new Map(
			modules.map((module) => {
				const node = this.#nodes.get(module.id);
				return [
					module.id,
					node === undefined ? headLinks(module, mentions) : nodeLinks(node, node.links!),
				];
			}),
		);
		const graph = trace.stage("seal-graph", () => {
			trace.count("graphSeals");
			return sealGraph(entry, links, this.#resolver, {
				keepAll: product.request.evalPolicy === true,
			});
		});
		const asked = askedByAll(head, trace);
		trace.count("indexRebuilds");
		const { workers: _workers, ...rest } = head;
		const workers = startedByThreads(modules);
		const base: ProductHead = {
			...rest,
			// In the order of the modules, which can differ although the threads are the same.
			...(workers.length === 0 ? {} : { workers }),
			installerUses: installerUsesWithout(head.installerUses, removed),
			traits: programTraits(modules),
			modules,
			index: graphIndex(
				modules,
				modules.map(({ id }) => asked.get(id) ?? {}),
				head.resolutions,
				graph.evaluation,
				trace,
			),
		};
		const early: Array<string> = [];
		const again: Array<HeadModule> = [];
		for (const module of head.modules) {
			if (!reached.has(module.id)) continue;
			const facts = graph.facts(module.id);
			if ((module.reachedEarly === true) !== facts.reachedEarly) early.push(module.id);
			if (!this.#nodes.has(module.id) && !isPlacedWith(module, facts)) again.push(module);
		}
		this.#base = base;
		this.#reachedEarly = graph.reachedEarly;
		this.#regraphed = {
			added,
			removed,
			early,
			reordered: reorderedConstants(head, graph.evaluation),
		};
		this.#forgetInputs([...removed, ...unreached]);
		for (const node of edited)
			if (isBound(node)) this.#placeAgain(node, graph.facts(node.id));
		for (const node of added) this.#place(node, graph.facts(node.id));
		for (const prior of again) {
			const node = this.#compiledAgain(prior);
			if (node === undefined) return `${prior.id} can't be read`;
			edited.push(node);
			trace.count("recordsKeyedAgain");
			this.#place(node, graph.facts(prior.id));
		}
		return undefined;
	}

	/** A module that this build opened as an entry of the graph, before it is placed. */
	#graphEntry(node: Node): HeadModule {
		const links = node.links!;
		const reexports = node.reexports ?? [];
		return {
			...(node.prior ?? {
				id: node.id,
				path: node.path,
				role: node.role,
				digest: node.digest,
				exports: [],
				globals: [],
				languageMembers: [],
				constants: [],
				symbols: [],
				bucket: { members: "", archive: "" },
				...(node.commonJS ? { commonJS: true as const } : {}),
				...(reexports.length === 0 ? {} : { reexports }),
			}),
			traits: traitsOf(nodeLinks(node, links)),
			imports: this.#usesOf(node.id, links.imports),
		};
	}

	/**
	 * The files of modules that left the graph are inputs no more, unless something else reads
	 * them. Where the path of one leads stays an input while a request finds that file without
	 * loading it, as `require.resolve` does.
	 */
	#forgetInputs(removed: ReadonlyArray<{ readonly path: string }>): void {
		const { modules, index, assetDigest } = this.#base!;
		// The files that a program embeds, and those that `import.meta.resolve` finds, aren't told
		// apart from those of its modules. An input too many only costs a later build a discovery.
		if (assetDigest !== undefined || modules.some(({ queries }) => queries !== undefined))
			return;
		const scanned = new Set(
			modules.flatMap(({ reexports = [] }) =>
				reexports.map((id) => path.join(this.#rootDirectory, moduleFile(id))),
			),
		);
		const requests = modules.flatMap(({ imports }) => imports);
		const named = new Set(
			requests.flatMap(({ module, resolveOnly }) =>
				resolveOnly && module !== undefined
					? [path.join(this.#rootDirectory, moduleFile(module))]
					: [],
			),
		);
		// A request that found a file which it can't load has no module, like one that found none.
		const hasUnloaded = requests.some(({ module }) => module === undefined);
		for (const { path: file } of removed)
			if (
				own(index.sources, file) === undefined &&
				own(index.linkedManifests, file) === undefined &&
				path.basename(file) !== "package.json" &&
				!scanned.has(file)
			)
				this.#observer.forgetFile(
					file,
					named.has(file) || (hasUnloaded && !importsSource(file)),
				);
	}

	#readMentions(head: ProductHead): Mentions | undefined {
		if (this.#mentions !== undefined) return this.#mentions;
		this.#c.trace.count("mentionReads");
		const bytes = this.#c.store.readBlob(head.mentions);
		if (bytes === undefined) return undefined;
		const mentions = JSON.parse(new TextDecoder().decode(bytes)) as Mentions;
		if (mentions.schema !== HEAD_SCHEMA) return undefined;
		return (this.#mentions = mentions);
	}

	/**
	 * What the compiler reads for module `id`: the source the build generates for it, the
	 * module a data file is wrapped in, or the bytes `observe` finds in its file. Every
	 * path that compiles a module takes its source here, since a record holds the digest
	 * of exactly this text.
	 */
	#moduleSource(
		id: string,
		observe: () => ObservedSource,
	): ObservedSource & { readonly generated?: true } {
		const generated = this.#generatedSource(id);
		if (generated !== undefined)
			return { bytes: generated, digest: sha256(generated), generated: true };
		const observed = observe();
		const data = dataModule(id);
		if (data === undefined || observed.bytes === null) return observed;
		const contents = Buffer.from(observed.bytes);
		const text = JSON.stringify(contents.toString("utf8").replace(/^\uFEFF/u, ""));
		const value =
			data.type === "bytes"
				? `__maligator_bytes(${JSON.stringify(contents.toString("base64"))})`
				: data.type === "json"
					? `__maligator_json(${text})`
					: text;
		const bytes = new TextEncoder().encode(`export default ${value};`);
		return { bytes, digest: sha256(bytes) };
	}

	/** The source of a module that has no file. */
	#generatedSource(id: string): Uint8Array | undefined {
		if (id === PROCESS_MODULE) return this.#processSource();
		if (id === COMPILER_IDENTITY_MODULE) return this.#identitySource!;
		const asset = assetDeclaration(id, this.#rootDirectory);
		if (asset === undefined) return this.#c.options.ffi?.modules.get(id)?.source;
		const { kind, name, include, exclude, dot, proxy } = asset;
		// A program that embeds the files never opens them.
		const path = this.#hasLiveAssets() ? asset.path : undefined;
		const data = JSON.stringify({ kind, name, path, include, exclude, dot });
		const handle = `__maligator_asset(${JSON.stringify(data)})`;
		return new TextEncoder().encode(
			proxy === undefined
				? `export default ${handle};`
				: `import { watched } from ${JSON.stringify(`${PLATFORM_FILE_PREFIX}http/watched.ts`)};
export default watched(${handle}, ${JSON.stringify(proxy)});`,
		);
	}

	/**
	 * The identity of the Maligator sources being compiled, for an import of it in `file`.
	 * Their compiled driver reports it instead of hashing a checkout it may not have.
	 */
	#compilerIdentitySource(file: string): { checkout: string; source: Uint8Array } {
		const checkout = compilerCheckout(file);
		if (checkout === undefined)
			throw new Error("the importing module belongs to no Maligator checkout");
		let source = this.#identitySources.get(checkout);
		if (source === undefined) {
			const identity = JSON.stringify(hashCompilerSources(checkout));
			source = new TextEncoder().encode(`export const compilerIdentity = ${identity};`);
			this.#identitySources.set(checkout, source);
		}
		return { checkout, source };
	}

	/** The current source of the generated module, if its importers still name one checkout. */
	#readHeadCompilerIdentity(head: ProductHead): Uint8Array | undefined {
		let checkout: string | undefined;
		let source: Uint8Array | undefined;
		for (const { imports, path: file } of head.modules) {
			if (imports.every(({ module }) => module !== COMPILER_IDENTITY_MODULE)) continue;
			try {
				const current = this.#compilerIdentitySource(file);
				if (checkout !== undefined && checkout !== current.checkout) return undefined;
				({ checkout, source } = current);
			} catch {
				// Discovery reports it at the import.
				return undefined;
			}
		}
		return source;
	}

	#processSource(): Uint8Array {
		const { options, product } = this.#c;
		let execution = options.execution;
		if (execution === undefined) {
			const compiled = product.kind === "native";
			const production = product.placement === "production";
			const engine = options.engine;
			const config = resolveBuildConfig({
				engine: {
					primordials: product.request.mutablePrimordials ? "mutable" : "locked",
					realms:
						!product.hidesShadowRealm &&
						(compiled ? product.pack.realmsEnabled : product.request.realms),
					regexp: engine?.regexp,
					temporal: engine?.temporal,
				},
			});
			if (engine !== undefined) config.engine.intl = { ...engine.intl };
			execution = resolveExecution(
				{ kind: "build", production, profile: false },
				config,
				{
					compiled,
					optimization: production ? "full" : "development",
					target: compiled
						? executionTarget(product.pack.target)
						: hostExecutionTarget(process.platform, process.arch),
				},
			);
		}
		return new TextEncoder().encode(
			`export const execution = ${frozenDataSource(executionData(execution))};`,
		);
	}

	/**
	 * The id of the module an import loads, found as Node finds it: the specifier
	 * resolved against the importer's real path, then every link followed. Imports
	 * reaching one real file through different links load one module. Where nothing
	 * is found the id names the path the import named, whose visit reports it missing.
	 */
	#locate(
		node: Node,
		at: { id: string; line: number; column: number; specifier: string },
		require?: string,
		optional?: true,
		createdRequireBase?: string,
	): string | undefined {
		const aliases = this.#aliasesOfRole(node.path, node.role);
		if (require !== undefined) {
			const request = aliases.reported(require);
			const builtin = sourceNodeModule(request.target);
			if (builtin !== undefined) return libraryModule(builtin);
			const base = createdRequirePath(node.path, createdRequireBase);
			const file = base === undefined ? undefined : this.#locateRequired(base, request);
			return file === undefined ? undefined : this.#importedId(node, file);
		}
		if (at.specifier === PROCESS_MODULE) return PROCESS_MODULE;
		if (at.specifier === COMPILER_IDENTITY_MODULE) {
			const site = { file: at.id, line: at.line, column: at.column };
			try {
				const { checkout, source } = this.#compilerIdentitySource(node.path);
				this.#identitySource ??= source;
				this.#identityImporters.set(node.id, { checkout, at: site });
			} catch (error) {
				this.#diagnostics.push({
					...site,
					message: `cannot embed the compiler identity: ${error instanceof Error ? error.message : String(error)}`,
				});
				return undefined;
			}
			return COMPILER_IDENTITY_MODULE;
		}
		const data = /^\0data:(json|text|bytes):([^]*)$/u.exec(at.specifier);
		if (data !== null) {
			const request = aliases.reported(data[2]!);
			let candidate: string | undefined;
			let message = `cannot find data module ${this.#describe(request)}`;
			try {
				candidate =
					request.target.startsWith("./") || request.target.startsWith("../")
						? this.#namedFile(node.path, request.target)
						: this.#resolveNamed(node.path, request);
			} catch (error) {
				if (!(error instanceof PackageResolutionError)) throw error;
				message += `: ${error.message}`;
			}
			const file =
				candidate === undefined ? null : this.#observer.resolve(candidate).real;
			if (file === null) {
				if (!optional) node.loadErrors.push(notFound(at, message));
				return undefined;
			}
			if (data[1] === "json" && !file.endsWith(".json")) {
				if (!optional)
					node.loadErrors.push({
						...notFound(at, `module ${this.#describe(request)} is not of type "json"`),
						earlyError: {
							phase: "resolution",
							name: "TypeError",
							code: "ERR_IMPORT_ATTRIBUTE_TYPE_INCOMPATIBLE",
						},
					});
				return undefined;
			}
			return dataModuleId(data[1] as DataType, this.#importedId(node, file));
		}
		if (at.specifier.startsWith(EMBED_REQUEST_PREFIX)) {
			const request = JSON.parse(
				at.specifier.slice(EMBED_REQUEST_PREFIX.length),
			) as EmbedRequest;
			const declaration = resolveAsset(
				request,
				node.path,
				this.#rootDirectory,
				this.#c.options.execution?.command ?? "build",
				(file) => this.#observer.resolve(file),
				aliases.named(request.specifier),
			);
			return assetModuleId(declaration, this.#rootDirectory);
		}
		if (isPlatformSourceModule(at.specifier)) {
			const platform = lookupPlatformModule(at.specifier);
			if (platform?.kind !== "source")
				throw new Error(`missing platform source for ${at.specifier}`);
			return libraryModule(platform.sourceFile);
		}
		if (at.specifier.startsWith(PLATFORM_FILE_PREFIX))
			return libraryModule(at.specifier.slice(PLATFORM_FILE_PREFIX.length));
		const source = sourceNodeModule(at.specifier);
		if (source !== undefined) return libraryModule(source);

		const request = aliases.reported(at.specifier);
		if (this.#c.options.ffi?.modules.has(request.target)) return request.target;
		if (request.target === HELPER_MODULE)
			return libraryModule("definition-program/helpers.ts");
		const namesFile =
			/^\.\.?\//u.test(request.target) ||
			(!request.aliased && /^(?:\/|file:)/u.test(request.target));
		if (!namesFile) {
			let message = `cannot find module ${this.#describe(request)}`;
			try {
				const file = this.#resolveNamed(node.path, request);
				if (file !== undefined && (!optional || importsSource(file)))
					return this.#importedId(node, file);
			} catch (error) {
				if (!(error instanceof PackageResolutionError)) throw error;
				message += `: ${error.message}`;
			}
			if (!optional) node.loadErrors.push(notFound(at, message));
			return undefined;
		}
		const candidate = this.#namedFile(node.path, at.specifier);
		if (candidate === undefined) {
			if (!optional)
				node.loadErrors.push(
					notFound(
						at,
						`invalid module specifier ${JSON.stringify(at.specifier)}: it names no file path`,
					),
				);
			return undefined;
		}
		// An embedded library source is a file at its build-time path, wherever it lies.
		const named =
			embeddedLibrarySource(candidate) === undefined
				? this.#observer.resolve(candidate)
				: { kind: "file" as const, real: candidate };
		if (optional && (named.kind !== "file" || !importsSource(named.real ?? candidate)))
			return undefined;
		return this.#importedId(node, named.real ?? candidate);
	}

	/**
	 * The id of `file`, which `importer` loads. A library file is one only for library
	 * modules, so building the compiler itself names its files alike everywhere.
	 */
	#importedId(importer: Node, file: string): string {
		return isLibraryModule(importer.id) && file.startsWith(LIBRARY_ROOT)
			? libraryModule(file.slice(LIBRARY_ROOT.length))
			: moduleId(this.#rootDirectory, file);
	}

	/** The answer of `find` to a request, which may depend on the directory of `importer` only. */
	#findOnce(
		kind: "file" | "import" | "require",
		importer: string,
		request: string,
		find: () => string | undefined,
	): string | undefined {
		const { trace } = this.#c;
		trace.count("resolutionRequests");
		const key = `${kind}\0${directoryName(importer)}\0${request}`;
		let found = this.#found.get(key);
		if (found === undefined && !this.#found.has(key)) {
			trace.count("resolutionLookups");
			try {
				found = find();
			} catch (error) {
				if (!(error instanceof PackageResolutionError)) throw error;
				found = error;
			}
			this.#found.set(key, found);
		}
		if (found instanceof PackageResolutionError) throw found;
		return found;
	}

	/** The path that a relative or absolute specifier names, whether or not a file is there. */
	#namedFile(importer: string, specifier: string): string | undefined {
		// A URL without a path, such as `file:?query`, names the importer itself.
		return /^\.\.?\//u.test(specifier)
			? this.#findOnce("file", importer, specifier, () =>
					importCandidate(importer, specifier),
				)
			: importCandidate(importer, specifier);
	}

	/** The file of a package request, or of an alias. */
	#resolveNamed(importer: string, { target, aliased }: NamedRequest): string | undefined {
		if (!aliased || !path.isAbsolute(target))
			return this.#findOnce("import", importer, target, () =>
				this.#packages.resolve(importer, target, this.#observer),
			);
		const { kind, real } = this.#observer.resolve(target);
		return kind === "file" ? real! : undefined;
	}

	#describe({ written, target, aliased }: NamedRequest): string {
		const name = JSON.stringify(written);
		if (!aliased) return name;
		const shown = path.isAbsolute(target)
			? path.relative(this.#rootDirectory, target)
			: target;
		return `${name}, which modules.aliases replaces with ${JSON.stringify(shown)}`;
	}

	#locateRequired(importer: string, { target }: NamedRequest): string | undefined {
		if (hostImportSlot(canonicalHostSpecifier(target), "default") >= 0) return undefined;
		try {
			return this.#findOnce("require", importer, target, () =>
				this.#requiredPackages.resolve(importer, target, this.#observer),
			);
		} catch (error) {
			if (!(error instanceof PackageResolutionError)) throw error;
			return undefined;
		}
	}

	#adoptOutline(node: Node, outline: ModuleOutline): void {
		// On the previous head's graph nothing asked for the links of the module before.
		if (node.links === undefined) this.#adoptLinks(node, outline);
		node.outline = outline;
		node.exports = outline.exports;
		for (const waiter of this.#waiters.get(node.id) ?? []) this.#resolve(waiter);
		this.#waiters.delete(node.id);
		if (this.#base === undefined) this.#resolve(node);
	}

	/**
	 * With `resumes`, goes on with the module that this job left on `owner`. Placing it is
	 * most of the work on a module, so that job goes to another participant which would
	 * stand idle: who opens a module is settled within the first moments of a build, by
	 * whichever thread was quick then, and all later work on it stays where it is placed.
	 */
	#compile(
		node: Node,
		request: {
			want: ReadonlyArray<string> | null;
			facts?: Record<string, FamilyInputs>;
			afterOutline?: () => void;
		},
		resumes?: number,
		owner?: number,
	): void {
		const job = this.#c.scheduler.nextJob();
		if (resumes === undefined) {
			this.#c.trace.count("moduleCompiles");
			if (this.#compiled.has(node.id)) this.#c.trace.count("modulesCompiledAgain");
			this.#compiled.add(node.id);
		}
		node.compileJob = job;
		const wholeUs = this.#estimateCompileUs(node);
		const openUs = OPEN_SHARE * wholeUs;
		const isPlaced = node.graphFacts !== undefined;
		this.#track(
			this.#run(this.#compileRequest(node, job, request.want, request.facts, resumes), {
				...(isPlaced
					? { costUs: resumes === undefined ? wholeUs : wholeUs - openUs }
					: { costUs: openUs, laterUs: wholeUs - openUs }),
				...(owner === undefined
					? {}
					: isPlaced
						? { opener: { participant: owner, elsewhereUs: wholeUs } }
						: { owner }),
				...(resumes === undefined ? {} : { parent: resumes }),
			}).then(
				async (result) => {
					node.owner = result.participant;
					if (result.reply.commonJSDiscovery !== undefined) {
						node.discovery = result.reply.commonJSDiscovery;
						this.#nameCommonJSExports(
							node,
							await this.#commonJSExports(
								node.path,
								this.#source(node),
								node.discovery,
								job,
							),
						);
						this.#compile(node, request, job, result.participant);
						return;
					}
					if (result.reply.links !== undefined) {
						this.#adoptLinks(node, result.reply.links);
						return;
					}
					for (const family of result.reply.emitted)
						node.emitted.set(family.name, family);
					if (node.outline === undefined) {
						node.changed = true;
						this.#adoptOutline(node, result.reply.outline!);
					}
					request.afterOutline?.();
				},
				(error: unknown) => {
					if (
						this.#base !== undefined ||
						node.outline !== undefined ||
						!(error instanceof CompileError) ||
						error.diagnostics.some(({ earlyError }) => earlyError === undefined)
					)
						throw error;
					// Only the whole graph tells whether an entry loads the module or just a
					// dynamic import, which rejects instead of failing the build.
					node.loadErrors.push(...error.diagnostics);
					this.#adoptOutline(node, emptyOutline(node));
				},
			),
		);
	}

	#estimateCompileUs(node: Node): number {
		if (node.compileUs === undefined) {
			const source = this.#source(node);
			this.#c.trace.frontend
				?.source(node.path)
				.screen("schedule-estimate", source.length);
			node.compileUs = estimateCompileUs(source);
		}
		return node.compileUs;
	}

	#compileRequest(
		node: Node,
		job: number,
		want: ReadonlyArray<string> | null,
		facts: Readonly<Record<string, FamilyInputs>> = {},
		resumes?: number,
	): CompileRequest {
		const source = this.#source(node);
		const request: CompileRequest = {
			type: "compile",
			job,
			moduleId: node.id,
			role: node.role,
			...(node.script ? { script: node.script } : {}),
			...(node.graphFacts === undefined ? {} : { graphFacts: node.graphFacts }),
			...(resumes === undefined ? {} : { resumes }),
			commonJS: node.commonJSExports,
			goal: node.commonJS ? "commonjs" : node.goal,
			sourceBuiltin: sourceBuiltins.get(node.path),
			...(this.#c.options.ffi?.modules.has(node.id) ? { ffiModule: true as const } : {}),
			digest: node.digest,
			source,
			...(node.requestAliases ? { aliases: node.requestAliases } : {}),
			previous: this.#previousSummaries(node),
			resident: this.#residentRequest(node),
			...(this.#c.contradicted.length === 0
				? {}
				: { contradicted: this.#c.contradicted }),
			want,
			facts,
			output: this.#c.product.request,
		};
		if (this.#c.trace.frontend) request.frontendSource = node.path;
		return request;
	}

	/**
	 * Summaries the compile job may reuse instead of lowering: this revision's own,
	 * or the previous revision's, whose unedited declarations still match.
	 */
	#previousSummaries(node: Node): ReadonlyArray<FamilySummary> {
		return (
			(
				node.outline ??
				this.#moduleRecord(node)?.outline ??
				this.#priorRecord(node)?.outline
			)?.families ?? []
		);
	}

	/**
	 * Every version of a file of the application is stored, since the next build can be of
	 * another process or on another participant. Once it is, a participant holds on to one in
	 * memory only from its first edit, and to the SSA of its functions with it: a cold build
	 * would fill each of them with modules that nobody edits, and spend time on what tells their
	 * functions apart. Nobody edits what this command brings or makes itself either, all of which
	 * has an id with its name.
	 */
	#residentRequest(node: Node): ResidentRequest | undefined {
		const { compiler, durable, keepModuleRecords, previous, scheduler, session, trace } =
			this.#c;
		if (durable === undefined || node.id.startsWith("maligator:")) return undefined;
		const isKept = keepModuleRecords && previous !== undefined;
		const compiled =
			this.#moduleRecord(node) !== undefined
				? node
				: this.#priorRecord(node) !== undefined
					? node.prior
					: undefined;
		return {
			// A cold build doesn't have each job look for what nothing can have stored.
			...(compiled === undefined ? {} : { stored: bodiesKey(compiler, compiled) }),
			...(isKept
				? { keep: true as const, acceptedFamilies: session.acceptedFamilies }
				: {}),
			store: bodiesKey(compiler, node),
			...(isKept || trace.frontend !== undefined
				? { traceGeneration: scheduler.generation }
				: {}),
		};
	}

	/** Re-resolves an unchanged module that imports a changed interface or reads a changed fact. */
	#reopen(node: Node, changes?: ChangedAnswers): void {
		this.#c.trace.count("modulesReopened");
		if (node.outline === undefined) {
			const record = this.#moduleRecord(node);
			if (!record) {
				this.#compile(node, { want: [], afterOutline: () => this.#resolve(node) });
				return;
			}
			node.outline = record.outline;
		}
		node.families = undefined;
		node.bucket = undefined;
		this.#resolve(node, changes);
	}

	/**
	 * Loads and then links the discovered graph, before anything instantiates or
	 * evaluates. What an entry reaches statically fails the build. A dynamic import of a
	 * failed module rejects when it runs, so such a module only leaves the program; a
	 * program without dynamic imports links while its facts are solved.
	 */
	#linkGraph(): void {
		this.#linksPrepared = true;
		this.#exportMemo = new ExportMemo();
		const nodes = [...this.#nodes.values()];
		if (this.#c.trace.frontend) this.#c.trace.details.graphShape = graphShape(nodes);
		const dynamic = nodes.some(
			({ outline }) =>
				outline?.computedImports || outline?.imports.some((record) => record.dynamic),
		);
		const unloadable = new Map<string, ReadonlyArray<Diagnostic>>();
		for (const node of nodes) {
			const errors = ownLoadErrors(node);
			if (errors.length > 0) unloadable.set(node.id, errors);
		}
		if (!dynamic && unloadable.size === 0) return;
		const requests = new Map(
			nodes.map((node) => [
				node.id,
				node.outline!.imports.flatMap((record) => {
					if (record.dynamicOnly || record.resolveOnly) return [];
					const target = this.#importTarget(node.id, record.specifier);
					return target === undefined || !this.#nodes.has(target) ? [] : [target];
				}),
			]),
		);
		this.#failGraph(unloadable, requests, "load");
		if (!dynamic || this.#diagnostics.length > 0) return;
		const unlinkable = new Map<string, ReadonlyArray<Diagnostic>>();
		for (const node of nodes) {
			if (this.#importErrors.has(node.id)) continue;
			const errors = moduleLinkDiagnostics(this.#exportScope(), node.outline!);
			if (errors.length > 0) unlinkable.set(node.id, errors);
		}
		this.#failGraph(unlinkable, requests, "link");
	}

	#failGraph(
		failed: ReadonlyMap<string, ReadonlyArray<Diagnostic>>,
		requests: ReadonlyMap<string, ReadonlyArray<string>>,
		phase: "load" | "link",
	): void {
		if (failed.size === 0) return;
		const reached = new Set<string>();
		for (const [id, cause] of importFailures(new Set(failed.keys()), requests, phase)) {
			// A module that did not load never gets to link, whatever its requests do.
			if (this.#importErrors.has(id)) continue;
			const node = this.#nodes.get(id)!;
			if (node.role !== "dependency") reached.add(id);
			this.#importErrors.set(id, importRejection(failed.get(cause)![0]!));
			node.outline = emptyOutline(node);
			node.asked = askedOf([], new Map());
			node.imports = node.imports!.filter(
				({ module, resolveOnly }) =>
					resolveOnly || (module !== undefined && this.#nodes.has(module)),
			);
			node.families = [];
			node.resolving = true;
		}
		for (const id of reached) {
			this.#diagnostics.push(...(failed.get(id) ?? []));
			for (const target of requests.get(id)!) reached.add(target);
		}
	}

	/**
	 * Decides every family of a module once the interfaces it reads are known: a
	 * family emitted in this build, a record with an equal key, or a new emission on
	 * the module's owner. With `changes`, the source is the one that the previous head
	 * resolved, so only the families that asked for one of them are decided again.
	 */
	#resolve(node: Node, changes?: ChangedAnswers): void {
		if (node.resolving || node.outline === undefined) return;
		for (const { module: imported, resolveOnly } of node.imports!) {
			if (resolveOnly || imported === undefined) continue;
			const target = this.#nodes.get(imported);
			if (target === undefined) {
				if (this.#baseModule(imported)) continue;
				return;
			}
			if (target.exports === undefined) {
				const waiting = this.#waiters.get(imported) ?? new Set();
				waiting.add(node);
				this.#waiters.set(imported, waiting);
				return;
			}
		}
		if (this.#constants === undefined && this.#needsSolve(node)) {
			this.#deferred.add(node);
			return;
		}
		node.resolving = true;
		const { trace, compiler, options } = this.#c;
		const output = this.#c.product.request;
		const record = this.#moduleRecord(node);
		const kept = changes && this.#keptFamilies(node, record, changes);
		const asked = new Map<string, Map<ReadKey, Array<number>>>();
		const ask = (id: string, key: ReadKey, position: number) => {
			let keys = asked.get(id);
			if (keys === undefined) {
				keys = new Map<ReadKey, Array<number>>();
				asked.set(id, keys);
			}
			const askers = keys.get(key);
			if (askers === undefined) keys.set(key, [position]);
			else if (askers.at(-1) !== position) askers.push(position);
		};
		if (kept !== undefined)
			for (const [id, keys] of Object.entries(record!.asked!.by))
				for (const [key, askers] of Object.entries(keys))
					for (const position of askers)
						if (!kept.again.has(position)) ask(id, key, position);
		const scope = this.#exportScope();
		const diagnostics: Array<Diagnostic> = [];
		if (kept === undefined || kept.again.has(LINKS)) {
			for (const { names } of node.outline.imports)
				trace.count("importChecks", names.length);
			diagnostics.push(
				...moduleLinkDiagnostics(
					{
						...scope,
						read: (id, key) => {
							if (id !== node.id) ask(id, key, LINKS);
						},
					},
					node.outline,
				),
			);
			if (options.persistence !== "off") {
				const read = (id: string, key: ReadKey) => {
					if (id !== node.id) ask(id, key, LINKS);
				};
				// The solved program has worked this out for every module, unless a failed import
				// left it with other outlines than the build links.
				const changes =
					this.#program !== undefined && this.#importErrors.size === 0
						? this.#program.index.changesOf(node.id, read)
						: changesImported({ ...scope, read }, node.outline);
				for (const [id, names] of changes)
					for (const name of names) ask(id, changedByKey(name), LINKS);
				for (const name of viewOf(node.outline, trace.programWork).stores.methods.keys())
					ask(memberId(name), Question.stores, LINKS);
			}
		}
		// These rest on the module alone.
		if (kept === undefined)
			for (const summary of node.outline.families)
				diagnostics.push(...familyDiagnostics(scope, node.outline, summary));
		if (diagnostics.length > 0) {
			if (this.#base === undefined && this.#constants === undefined) {
				node.resolving = false;
				this.#deferred.add(node);
				return;
			}
			this.#diagnostics.push(...diagnostics);
			return;
		}
		const answers: Array<{
			position: number;
			summary: FamilySummary;
			inputs: FamilyInputs;
		}> = [];
		const inputScope = this.#inputScope(node);
		const again =
			kept === undefined
				? familiesOf(node.outline, output)
				: [...kept.again]
						.filter((position) => position !== LINKS)
						.sort((left, right) => left - right)
						.map((position) =>
							viewOf(node.outline!, trace.programWork).families.get(
								kept.states[position]!.name,
							)!,
						);
		const positions = kept && new Map(kept.states.map(({ name }, at) => [name, at]));
		for (const summary of again) {
			if (
				kept === undefined &&
				this.#constants !== undefined &&
				this.#omitInitializer(node.outline, summary)
			)
				continue;
			trace.count("familyVisits");
			const answer = familyInputs(node.outline, summary, keepsCalls(output), inputScope);
			if (answer === undefined) {
				if (this.#constants === undefined) {
					node.resolving = false;
					this.#deferred.add(node);
				} else
					throw new Error(`${node.id}#${summary.name} has no inputs after the solve`);
				return;
			}
			const position = positions?.get(summary.name) ?? answers.length;
			for (const [id, keys] of answer.reads)
				for (const key of keys) ask(id, key, position);
			answers.push({ position, summary, inputs: answer.inputs });
		}
		const known = new Map(
			[...(this.#priorRecord(node)?.families ?? []), ...(record?.families ?? [])].map(
				(family) => [family.key, family],
			),
		);
		const slots: Array<{ state: FamilyState; fresh: boolean } | undefined> =
			kept?.states.map((state) => ({ state, fresh: false })) ?? [];
		const missing = Object.create(null) as Record<string, FamilyInputs>;
		const missingSlots: Array<{
			index: number;
			name: string;
			key: string;
			digest: string;
		}> = [];
		for (const { position, summary, inputs } of answers) {
			const digest = inputsDigest(inputs);
			const key =
				options.persistence === "off"
					? ""
					: familyRecordKey(compiler, node, summary, digest, output);
			if (options.persistence !== "off") trace.count("familyKeys");
			const fresh = node.emitted.get(summary.name);
			if (fresh?.inputs === digest) {
				slots[position] = {
					state: { name: summary.name, key, output: toRecord(fresh) },
					fresh: true,
				};
				continue;
			}
			if (fresh !== undefined) trace.count("rejectedOutputs");
			const candidate = key === "" ? undefined : known.get(key);
			const reusable =
				candidate && !this.#unreadable.has(candidate.output.object)
					? candidate
					: undefined;
			if (reusable) {
				slots[position] = { state: reusable, fresh: false };
				continue;
			}
			missing[summary.name] = inputs;
			missingSlots.push({ index: position, name: summary.name, key, digest });
			slots[position] = undefined;
		}
		const complete = (emitted: ReadonlyArray<FamilyOutput>) => {
			const byName = new Map(emitted.map((family) => [family.name, family]));
			for (const { index, name, key, digest } of missingSlots) {
				const output = byName.get(name);
				if (!output) throw new Error(`${node.id}#${name} was not emitted`);
				if (output.inputs !== digest)
					throw new Error(
						`${node.id}#${name} was emitted from other inputs than it was given`,
					);
				node.emitted.set(name, output);
				slots[index] = { state: { name, key, output: toRecord(output) }, fresh: true };
			}
			node.families = slots.map((slot) => slot!);
			// They replace what the module asked before, also when its inputs come out the same.
			if (options.persistence !== "off") node.asked = askedOf(node.families, asked);
			if (
				missingSlots.length > 0 ||
				!record ||
				record.asked?.digest !== node.asked?.digest
			)
				node.changed = true;
			// Every family is decided, so the parse and lowered bodies can go; a later
			// recovery that needs them again analyzes the module anew.
			this.#release(node);
		};
		if (missingSlots.length === 0) {
			complete([]);
			return;
		}
		const names = Object.keys(missing);
		if (node.owner !== undefined) {
			const job = this.#c.scheduler.nextJob();
			this.#track(
				this.#run(
					{
						type: "emit",
						job,
						moduleId: node.id,
						digest: node.digest,
						facts: missing,
						output,
					},
					{
						owner: node.owner,
						costUs:
							(EMIT_SHARE * this.#estimateCompileUs(node) * names.length) /
							node.outline.families.length,
						...(node.compileJob === undefined ? {} : { parent: node.compileJob }),
					},
				).then((result) => complete(result.reply.emitted)),
			);
			return;
		}
		// Not resident: a family record went missing, or only imported interfaces changed.
		const job = this.#c.scheduler.nextJob();
		node.compileJob = job;
		this.#track(
			this.#run(this.#compileRequest(node, job, names, missing), {
				costUs: this.#estimateCompileUs(node),
			}).then((result) => {
				node.owner = result.participant;
				complete(result.reply.emitted);
			}),
		);
	}

	/**
	 * The families of an unchanged module as the previous head has them, with the positions
	 * of those that rest on what changed. Undefined when the module's record is not the one
	 * that this head was made with.
	 */
	#keptFamilies(
		{ id, prior }: Node,
		record: ModuleRecord | undefined,
		changes: ChangedAnswers,
	): KeptFamilies | undefined {
		const asked = record?.asked;
		if (asked === undefined || asked.digest !== prior?.asked) return undefined;
		return {
			states: record!.families.slice(0, asked.families),
			again: changes.askers(id, asked.by),
		};
	}

	/**
	 * The previous head's product when the destination still holds it, judged from its
	 * identity when that is unchanged since it was recorded and from its bytes
	 * otherwise; `hashed` says the bytes were read. Checked once per build.
	 */
	#verifiedProduct(): VerifiedProduct | undefined {
		if (this.#productCheck === undefined) {
			this.#productCheck = this.#checkProduct() ?? null;
		}
		return this.#productCheck ?? undefined;
	}

	/** Whether the product is a Mach-O executable, whose digest is its signature's. */
	get #signed(): boolean {
		const { product } = this.#c;
		return (
			product.kind === "native" &&
			product.component === undefined &&
			product.pack.target === "aarch64-apple-darwin"
		);
	}

	#checkProduct(): VerifiedProduct | undefined {
		const { trace, destination, product } = this.#c;
		const linked = product.kind === "native" && product.component === undefined;
		const stored = this.#c.previous!;
		const { digest, size } = stored.head.product;
		const output = destination.claim(digest);
		if (linked ? !isExecutableFile(output) : !isRegularFile(output)) return undefined;
		const recorded = stored.identities;
		if (
			recorded?.value.product.digest === digest &&
			unchangedSince(
				identityOf(output),
				recorded.value.product.identity,
				recorded.writtenNs,
			)
		) {
			trace.count("productBytesTrusted", size);
			return {
				product: {
					path: output,
					digest,
					size,
					identity: recorded.value.product.identity,
				},
				hashed: false,
			};
		}
		const read = readProduct(output, { digest, size }, this.#signed);
		if (read === undefined) return undefined;
		trace.count("productBytesHashed", read.identity.size);
		if (!read.matches) return undefined;
		return {
			product: { path: output, digest, size, identity: read.identity },
			hashed: true,
		};
	}

	#exportScope() {
		return {
			exportsOf: (id: string) => this.#exportsOf(id),
			resolve: this.#resolver,
			...(this.#exportMemo === undefined ? {} : { memo: this.#exportMemo }),
			work: this.#c.trace.programWork,
		};
	}

	/** The outline of any module of the program, from its record when nothing here analyzed it. */
	#outlineOf(id: string): ModuleOutline | undefined {
		const current = this.#nodes.get(id)?.outline;
		if (current !== undefined || this.#baseModule(id) === undefined) return current;
		const recorded = this.#moduleRecord(this.#node(id))?.outline;
		if (recorded === undefined) this.#unresolved.add(`the record of ${id} is missing`);
		return recorded;
	}

	#aliasesOf(id: string): ReadonlyArray<string> {
		return (
			this.#baseModule(id)?.aliases ?? [...(this.#workerAliases.get(id) ?? [])].sort()
		);
	}

	/** Whether resolving a module has to wait for the facts of the program, whatever its families ask. */
	#needsSolve(node: Node): boolean {
		return (
			// The solve gives the facts of its own constants, which the head keeps.
			node.outline!.constants.length > 0 ||
			// These can lead to modules whose exports aren't known yet.
			node.imports!.some(
				({ module, resolveOnly }) =>
					!resolveOnly &&
					module !== undefined &&
					hasComplexExports(this.#exportsOf(module) ?? []),
			)
		);
	}

	#omitInitializer(outline: ModuleOutline, summary: FamilySummary): boolean {
		return omitInitializer(
			outline,
			summary,
			this.#reachedEarly.has(outline.id),
			(binding) => this.#constants?.get(binding)?.fact,
		);
	}

	#hasFamily(outline: ModuleOutline, name: string): boolean {
		const family = viewOf(outline, this.#c.trace.programWork).families.get(name);
		return family !== undefined && !this.#omitInitializer(outline, family);
	}

	#hasPriorFamily(module: HeadModule, name: string): boolean {
		const { product } = this.#c;
		const symbol = familySymbol(module.id, module.role, name);
		return module.symbols.includes(
			product.kind === "native" && product.pack.target !== "aarch64-apple-darwin"
				? elfSymbol(symbol)
				: symbol,
		);
	}

	#programPackages({ entry, evaluation }: ProgramFacts): ProgramPackages {
		const rows = new Map<
			string,
			{ id: string; package: Omit<ProgramPackage, "requests">; link: string | undefined }
		>();
		const requests = new Map<string, Set<string>>();
		const observer = this.#observer;
		const manifestId = (root: string) =>
			moduleId(this.#rootDirectory, path.join(root, "package.json"));
		const entryFile = path.join(this.#rootDirectory, loadedFile(entry));
		// Modules of the library and those the build generates have no package.
		const fileOf = (id: string) => {
			const name = loadedFile(id);
			return name.startsWith("maligator:")
				? undefined
				: path.join(this.#rootDirectory, name);
		};
		const packageOf = (id: string) => {
			const file = evaluation.has(id) ? fileOf(id) : undefined;
			return file === undefined
				? undefined
				: this.#packages.named(file, observer)[0]?.root;
		};
		for (const id of evaluation.keys()) {
			const file = fileOf(id);
			if (file === undefined) continue;
			const requester = packageOf(id);
			if (requester !== undefined) {
				const requested = requests.get(requester) ?? new Set<string>();
				requests.set(requester, requested);
				const { imports } = this.#nodes.get(id) ?? this.#baseModule(id)!;
				for (const { module, resolveOnly } of imports!) {
					const root =
						resolveOnly || module === undefined ? undefined : packageOf(module);
					if (root !== undefined && root !== requester) requested.add(root);
				}
			}
			let scope = this.#packages.scope(file, observer);
			while (scope !== undefined && !rows.has(scope.root)) {
				const { root } = scope;
				const { name, version, type, main, exports, imports } = scope.manifest;
				const link =
					typeof name === "string" && /^(?:@[^/]+\/)?[^/.][^/]*$/.test(name)
						? this.#packages.packageRoot(entryFile, name, observer)
						: undefined;
				const contents = publishedContents(scope.manifest);
				rows.set(root, {
					id: manifestId(root),
					package: {
						manifest: { name, version, type, main, exports, imports },
						...(contents === undefined ? {} : { contents }),
					},
					link:
						link !== undefined && link !== root && observer.resolve(link).real === root
							? manifestId(link)
							: undefined,
				});
				// See `Packages.named` for which manifests tell what a file belongs to.
				scope =
					(typeof name === "string" && typeof version === "string") ||
					root === path.dirname(root)
						? undefined
						: this.#packages.scope(root, observer);
			}
		}
		const sorted = [...rows].sort(([, a], [, b]) => (a.id < b.id ? -1 : 1));
		const places = new Map(sorted.map(([root], place) => [root, place]));
		const packages = sorted.flatMap(([root, { id, package: described, link }]) => [
			id,
			JSON.stringify({
				...described,
				requests: [...(requests.get(root) ?? [])]
					.map((requested) => places.get(requested)!)
					.sort((a, b) => a - b),
			} satisfies ProgramPackage),
			link,
		]);
		const source = observer.readText(entryFile);
		return [
			...packages,
			moduleId(this.#rootDirectory, entryFile),
			source === null ? "" : sourceFingerprint(source),
			undefined,
		];
	}

	#inputScope(node: Node): InputScope {
		const program = this.#program ?? this.#startedProgram(node);
		const scope = {
			...this.#exportScope(),
			importMeta: (outline: ModuleOutline) =>
				importMetaResolution(
					this.#packages,
					node.path,
					outline.importMetaSpecifiers!,
					this.#observer,
					this.#aliasesOfRole(node.path, node.role),
				),
		};
		if (this.#constants === undefined) return scope;
		return {
			...scope,
			solved: {
				reachedEarly: this.#reachedEarly,
				outlineOf: (id) => this.#outlineOf(id),
				moduleOf: (id) => this.#nodes.get(id) ?? this.#baseModule(id),
				factOf: (binding) => this.#constants!.get(binding)?.fact,
				isChanged: (id, name) =>
					this.#program === undefined
						? this.#changesObject(id, name)
						: this.#program.computedImports || this.#program.index.isChanged(id, name),
				storing: (name) => this.#program?.index.storing(name) ?? this.#storing(name),
				hasFamily: (id, name) => {
					const current = this.#nodes.get(id)?.outline;
					return current
						? this.#hasFamily(current, name)
						: this.#hasPriorFamily(this.#baseModule(id)!, name);
				},
				aliasesOf: (id) => this.#aliasesOf(id),
				importConditions: this.#c.options.conditions ?? DEFAULT_EXPORT_CONDITIONS,
				...(this.#c.options.engine?.eval === true
					? { programPackages: () => this.#programPackages(program!) }
					: {}),
				startup:
					program === undefined
						? { order: () => startupOrder(this.#base!) }
						: { program },
			},
		};
	}

	/**
	 * In a build on the previous head's graph, the program as far as something starts its
	 * modules: for the entry, whose launcher can prepare all of them, and for a module that
	 * imports others when it runs. That follows from the requests, exports and roles in the
	 * head's rows, and from the declarations of the few modules whose cells a namespace holds.
	 * The facts of constants stay with `#constants`.
	 */
	#startedProgram(node: Node): ProgramFacts | undefined {
		const base = this.#base;
		if (base === undefined) return undefined;
		const { traits, modules, index } = base;
		const isLaunching =
			isEntryRole(node.role) &&
			(traits.records || traits.namespaces || base.workers !== undefined);
		if (!isLaunching && !node.outline!.imports.some(({ dynamic }) => dynamic))
			return undefined;
		if (this.#headProgram !== undefined) return this.#headProgram;
		const outlines = new Map(
			modules.map((module) => [
				module.id,
				this.#nodes.get(module.id)?.outline ??
					headOutline(module, () => this.#outlineOf(module.id)),
			]),
		);
		const order = index.evaluation ?? modules.map((_, position) => position);
		const evaluation = new Map(order.map((position, at) => [modules[position]!.id, at]));
		const solvedOnly = (): never => {
			throw new Error("only a solve of the whole program has the facts of its constants");
		};
		this.#headProgram = {
			entry: modules.at(-1)!.id,
			outlines,
			evaluation,
			commonJS: modules.some(({ commonJS }) => commonJS),
			dynamic: traits.dynamic === true,
			computedImports: traits.computedImports === true,
			importErrors: new Map(
				modules.flatMap(({ id, importError }) =>
					importError === undefined ? [] : [[id, importError]],
				),
			),
			reachedEarly: this.#reachedEarly,
			index: new ProgramIndex({
				evaluation,
				exportsOf: (id) => outlines.get(id)?.exports,
				outlineOf: (id) => outlines.get(id),
				resolve: this.#resolver,
				work: this.#c.trace.programWork,
			}),
			resolve: this.#resolver,
			get constants() {
				return solvedOnly();
			},
			get dependencies() {
				return solvedOnly();
			},
			diagnostics: [],
			visits: 0,
		};
		return this.#headProgram;
	}

	/**
	 * Solves the program's facts once every module has an outline, then resolves the
	 * modules that waited for them. A module this build did not analyze contributes
	 * the outline from its record, or is analyzed again when the record is gone.
	 */
	#resolveDeferred(): void {
		for (const node of this.#nodes.values()) {
			if (node.outline !== undefined) continue;
			const record = this.#moduleRecord(node);
			if (record) node.outline = record.outline;
			else this.#compile(node, { want: [] });
		}
		if (this.#work.size > 0) return;
		const { trace } = this.#c;
		const nodes = [...this.#nodes.values()];
		// What failed to load or link has no requests and exports anymore, for the solve alone:
		// the sealed graph still has its edges, and the memo its exports.
		const failed = this.#importErrors.size > 0;
		const program = trace.stage("solve", () =>
			solveProgram(
				nodes.find((node) => isEntryRole(node.role))!.id,
				new Map(nodes.map((node) => [node.id, node.outline!])),
				this.#resolver,
				undefined,
				this.#importErrors,
				failed ? undefined : this.#graph,
				failed ? undefined : this.#exportMemo,
				trace.programWork,
			),
		);
		// A later build takes from the head what the modules were placed with, so nothing here
		// may go by the smaller set that is left after a failure.
		this.#program = failed ? { ...program, reachedEarly: this.#reachedEarly } : program;
		trace.count("programSolves");
		trace.count("solverVisits", program.visits);
		this.#diagnostics.push(...program.diagnostics);
		this.#rethrow();
		const constants = new Constants(undefined);
		for (const [binding, fact] of program.constants.values) {
			// A solve free of diagnostics leaves no constant unknown.
			if (fact.kind === "unknown") throw new Error(`constant ${binding} did not resolve`);
			constants.set(binding, { fact, dependencies: program.dependencies.get(binding)! });
		}
		this.#constants = constants;
		const deferred = [...this.#deferred];
		this.#deferred.clear();
		trace.stage("resolve-deferred", () => {
			for (const node of deferred) this.#resolve(node);
		});
	}

	#moduleRecord(node: Node): ModuleRecord | undefined {
		if (!node.recordLoaded) {
			node.recordLoaded = true;
			if (this.#c.durable !== undefined) {
				const key = moduleKey(this.#c.compiler, node);
				node.record = this.#readModuleRecord(node.id, key);
				if (this.#c.keepModuleRecords && node.record !== undefined)
					node.residentRecord = { key, value: node.record };
			}
		}
		return node.record;
	}

	/** The record of the module's previous revision, whose unchanged families still match by key. */
	#priorRecord(node: Node): ModuleRecord | undefined {
		if (!node.prior || placedAlike(node)) return undefined;
		if (!node.priorRecordLoaded) {
			node.priorRecordLoaded = true;
			node.priorRecord = this.#readHeadRecord(node.prior);
		}
		return node.priorRecord;
	}

	/** The record of a module as the previous head linked it. */
	#readHeadRecord(prior: HeadModule): ModuleRecord | undefined {
		if (this.#c.durable === undefined) return undefined;
		const key = moduleKey(
			this.#c.compiler,
			prior.commonJS
				? {
						...prior,
						commonJSExports: commonJSNames(prior),
					}
				: prior,
		);
		return this.#readModuleRecord(prior.id, key);
	}

	#readModuleRecord(id: string, key: string): ModuleRecord | undefined {
		const { session, durable, trace, keepModuleRecords } = this.#c;
		// The module key fixes the outline. Family keys and the head's asked digest
		// still decide which of the record's families and read sets apply.
		const resident = keepModuleRecords
			? session.residentModuleRecord(id, key)
			: undefined;
		if (resident !== undefined) {
			trace.count("moduleRecordMemoryHits");
			return resident;
		}
		const record = durable!.getRecord<ModuleRecord>("module", key);
		if (record !== undefined) trace.count("moduleRecordReads");
		return record;
	}

	async #run(request: JobRequest, placement: JobPlacement): Promise<JobResult> {
		const { store, scheduler } = this.#c;
		if (store.pins !== undefined) request = { ...request, storePin: store.pins };
		let result: JobResult;
		try {
			result = await scheduler.run(request, placement);
		} catch (error) {
			if (!(error instanceof LostJob)) throw error;
			result = await this.#retry(request, placement, error);
		}
		const { segment, stats } = result.reply;
		store.jobBytesWritten += stats.bytesWritten;
		if (segment) this.#written.set(segment.digest, segment.identity);
		return result;
	}

	/**
	 * Runs a job lost with its participant once more, as attempt 2 wherever the
	 * scheduler places it. Jobs are pure: their one effect, a content-addressed segment,
	 * is written again byte for byte or found intact, so a retry replays nothing. An emit
	 * job's module was resident on the lost participant, so its retry analyzes the module
	 * again. A compile job that was to go on with a parked module needs no other request,
	 * since that starts from the source where the module isn't.
	 */
	async #retry(
		request: JobRequest,
		placement: JobPlacement,
		lost: LostJob,
	): Promise<JobResult> {
		const node = this.#nodes.get(request.moduleId);
		this.#c.trace.count("jobsRetried");
		const retry: JobRequest =
			request.type !== "emit"
				? request
				: {
						...this.#compileRequest(
							node!,
							request.job,
							Object.keys(request.facts),
							request.facts,
						),
						...(request.storePin === undefined ? {} : { storePin: request.storePin }),
					};
		try {
			const result = await this.#c.scheduler.run(retry, {
				...(placement.laterUs === undefined
					? {
							costUs:
								request.type === "scan-commonjs"
									? placement.costUs
									: this.#estimateCompileUs(node!),
						}
					: { costUs: placement.costUs, laterUs: placement.laterUs }),
				attempt: 2,
				...(placement.parent === undefined ? {} : { parent: placement.parent }),
			});
			if (request.type !== "scan-commonjs") node!.owner = result.participant;
			return result;
		} catch (error) {
			if (error instanceof LostJob)
				throw new Error(`${error.message}; it was a retry after ${lost.message}`);
			throw error;
		}
	}

	#track(promise: Promise<void>): void {
		const tracked = promise.catch((error: unknown) => {
			this.#failures.push(error);
		});
		this.#work.add(tracked);
		void tracked.finally(() => this.#work.delete(tracked));
	}

	/** Waits until no job is outstanding; replies may start further jobs while it waits. */
	async #settle(): Promise<void> {
		while (this.#work.size > 0) await Promise.all([...this.#work]);
	}

	/**
	 * Waits for every job and throws what failed. Modules waiting for the program's facts
	 * resolve once nothing else runs, when every outline this build will see has arrived.
	 */
	async #drain(): Promise<void> {
		for (;;) {
			await this.#settle();
			// Cancelling fails the jobs that share their families, which isn't what went wrong.
			if (this.#c.session.cancelled) this.#stopIfStale();
			this.#rethrow();
			this.#stopIfStale();
			if (this.#base === undefined && this.#constants === undefined) {
				const { trace } = this.#c;
				if (this.#graph === undefined) {
					const isClosed = trace.stage("close-graph", () => this.#closeGraph());
					if (isClosed) this.#checkIdentityImporters();
					this.#rethrow();
					if (isClosed) this.#placeModules(this.#graph!);
					continue;
				}
				trace.stage("link-graph", () => this.#linkGraph());
				this.#rethrow();
			}
			if (this.#deferred.size === 0) return;
			this.#resolveDeferred();
		}
	}

	/**
	 * Stops a build whose product nobody would keep: a newer build asked for the
	 * destination, or an input it read has changed since, as far as the session was
	 * told. What it finished stays useful, so the records of its modules are written
	 * first. Runs only while no job is outstanding, since a job's reply belongs to this
	 * build alone.
	 */
	#stopIfStale(): void {
		const { destination, session, trace } = this.#c;
		const stale = () => {
			if (session.cancelled) return cancelled(destination);
			const superseded = destination.superseded();
			if (superseded !== undefined) return superseded;
			const notified = session.takeNotified();
			if (notified === undefined) return undefined;
			const changed =
				(notified === "any"
					? this.#observer.changedInput()
					: this.#observer.changedInput(notified)) ?? this.#c.changedConfig?.();
			return changed === undefined
				? undefined
				: new StaleInput(changed, destination.label);
		};
		const reason = stale();
		if (reason === undefined) return;
		trace.stage("persist-modules", () => this.#persistModules());
		throw reason;
	}

	/** Throws when the build may not publish what it made, or found, anymore. */
	#assertWanted(changedInput: () => string | undefined): void {
		const { destination, session } = this.#c;
		if (session.cancelled) throw cancelled(destination);
		const changed = changedInput();
		if (changed !== undefined) throw new StaleInput(changed, destination.label);
	}

	/**
	 * Rejects a program whose modules from different checkouts import
	 * `maligator:compiler-identity`, which describes one checkout. Every importer gets the
	 * diagnostic, so it does not depend on which one discovery reached first.
	 */
	#checkIdentityImporters(): void {
		const checkouts = new Set(
			[...this.#identityImporters.values()].map(({ checkout }) => checkout),
		);
		if (checkouts.size < 2) return;
		const named = [...checkouts].sort().join(", ");
		for (const { at } of this.#identityImporters.values())
			this.#diagnostics.push({
				...at,
				message: `${COMPILER_IDENTITY_MODULE} describes one Maligator checkout, but modules of ${named} import it`,
			});
	}

	/**
	 * Throws the build's diagnostics, each once, in file and position order. They say nothing
	 * about the program when a file was read halfway through a save, which is what the build
	 * fails with then.
	 */
	#rethrow(): void {
		const diagnostics = [...this.#diagnostics];
		for (const failure of this.#failures) {
			if (failure instanceof CompileError) diagnostics.push(...failure.diagnostics);
			else throw failure;
		}
		// A build that fails before its graph is complete reports what did not load so far.
		if (diagnostics.length > 0 && !this.#linksPrepared)
			for (const node of this.#nodes.values()) diagnostics.push(...ownLoadErrors(node));
		if (diagnostics.length > 0) {
			const changed = this.#observer.changedInput();
			if (changed !== undefined) throw new StaleInput(changed, this.#c.destination.label);
			const unique = new Map(
				diagnostics.map((diagnostic) => {
					const named = {
						...diagnostic,
						file: loadedFile(diagnostic.file),
					};
					return [JSON.stringify(named), named];
				}),
			);
			throw new CompileError(
				[...unique.values()].sort(
					(left, right) =>
						left.file.localeCompare(right.file) ||
						left.line - right.line ||
						left.column - right.column ||
						left.message.localeCompare(right.message),
				),
				this.#rootDirectory,
			);
		}
	}

	#sourceRoot(): string {
		const { sourceRoot: named } = this.#c.options;
		return named === undefined ? sourceRoot(this.#rootDirectory) : directoryUrl(named);
	}

	/** The first input of the product, whatever read it, that no longer holds what this build found. */
	#changedInput(): string | undefined {
		return (
			this.#c.trace.stage(
				"recheck-inputs",
				() => this.#observer.changedFile() ?? this.#observer.changedLink(),
			) ?? this.#changedExternalInput()
		);
	}

	/** The first input that the observer doesn't read which changed. */
	#changedExternalInput(): string | undefined {
		return (
			this.#c.changedConfig?.() ??
			this.#c.options.changedSettings?.() ??
			this.#changedPackFile() ??
			this.#c.options.ffi?.changedInput()
		);
	}

	#changedPackFile(): string | undefined {
		const { product, trace } = this.#c;
		if (product.kind === "native")
			return trace.stage(
				"recheck-pack",
				() => product.changedPackFile() ?? this.#intl?.data.changedFile(),
			);
	}

	/**
	 * The locale data of a program with `services`, whose files it verifies. A program
	 * without any reads none, and a portable image finds the data in its runner.
	 */
	#intlData(services: ReadonlyArray<string>): IntlData | undefined {
		const { product, options, trace, store } = this.#c;
		if (product.kind !== "native" || services.length === 0) this.#intl = undefined;
		else if (this.#intl === undefined || !sameList(this.#intl.services, services))
			this.#intl = {
				services,
				data: trace.stage("locale-data", () =>
					resolveIntlData(product.pack, services, options.engine?.intl.languages ?? [], {
						store,
						count: (counter, amount) => trace.count(counter, amount),
					}),
				),
			};
		return this.#intl?.data;
	}

	/** The object with `data`, which the products that link the same data share. */
	#intlObject(pack: RuntimePack, data: IntlData): string {
		const { store, durable, trace } = this.#c;
		const key = recordKey(
			"locale-data",
			data.digest,
			pack.target,
			...(pack.target === "aarch64-apple-darwin"
				? [pack.minimumOs, pack.sdk.version]
				: []),
		);
		const known = durable?.getRecord<{ readonly object: string }>("locale-data", key);
		// The linker reads the object, so it has to hold its bytes.
		if (known !== undefined && store.readBlob(known.object) !== undefined)
			return store.blobPath(known.object);
		const { digest, path: file } = trace.stage("locale-object", () =>
			store.putBlob(
				constantObject(pack, INTL_DATA_SYMBOL, intlDataTable(pack.directory, data)),
			),
		);
		durable?.putRecord("locale-data", key, { object: digest });
		return file;
	}

	/** Assembles buckets, links, publishes, and only then commits records and the head. */
	async #publish(): Promise<BuildOutcome> {
		const { trace, scheduler } = this.#c;
		for (const node of this.#nodes.values()) {
			if (node.families === undefined && node.bucket === undefined) {
				throw new Error(`${node.id} has neither families nor a bucket`);
			}
		}
		let lost = this.#verifyBuckets();
		if (lost.length > 0) {
			// A bucket archive or member segment failed verification: re-emit those families.
			await trace.stageAsync("recover", async () => {
				for (const node of lost) this.#recover(node);
				await this.#drain();
			});
			lost = this.#verifyBuckets();
			if (lost.length > 0)
				throw new Error(
					`stored objects of ${lost.map((node) => node.id).join(", ")} failed verification again after they were emitted anew; nothing was linked`,
				);
		}
		trace.markRecords(this.#c.store, this.#observer.work);
		trace.stage("release", () => scheduler.releaseAll());
		scheduler.saveOnHelpers();
		this.#order = this.#linkOrder();
		await this.#prepareAssets();
		this.#stopIfStale();
		// Nothing links, publishes or persists unless every reference resolves.
		trace.stage("symbol-check", () => this.#checkSymbols());
		this.#countChangedObjects();
		const publication: Publication = {
			destination: this.#c.destination,
			signed: this.#signed,
			assertWanted: () => this.#assertWanted(() => this.#changedInput()),
			prepare: () => trace.stage("persist-modules", () => this.#persistModules()),
			commit: (product) => trace.stage("persist", () => this.#persistHead(product)),
			published: (product) =>
				trace.stage("record-identities", () => this.#published(product)),
			...selectFault(PUBLISH_FAULTS, this.#c.options.fault),
		};
		let product: PublishedProduct;
		try {
			product = await this.#replaceProduct(publication);
		} finally {
			if (this.#patchInput !== undefined) releaseCacheArtifactScope(this.#patchInput);
		}
		const prior = this.#c.previous?.head.product.digest;
		if (this.#restartPatching && prior !== undefined && prior !== product.digest) {
			try {
				this.#c.destination.retire?.(prior);
			} catch (error) {
				trace.details.previousProgramNotRetired =
					error instanceof Error ? error.message : String(error);
			}
		}
		return this.#finish(
			[...this.#nodes.values()].some(
				(node) => node.compileJob !== undefined || node.changed,
			) || trace.counters.emissions + trace.counters.portableEmissions > 0
				? "built"
				: "relinked",
			product,
		);
	}

	#assetDeclarations(
		modules: Iterable<{ readonly id: string }>,
		root: string,
	): Array<EmbedDeclaration> {
		return Array.from(modules, ({ id }) => assetDeclaration(id, root)).filter(
			(asset) => asset !== undefined,
		);
	}

	/** Whether the program reads the files of its `maligator:assets` handles where they lie. */
	#hasLiveAssets(): boolean {
		const command = this.#c.options.execution?.command;
		return command === "run" || command === "dev";
	}

	async #prepareAssets(): Promise<void> {
		if (
			this.#headGraph &&
			this.#regraphed === undefined &&
			this.#base!.assetDigest === undefined
		)
			return;
		const declarations = this.#assetDeclarations(this.#order!, this.#rootDirectory);
		if (declarations.length === 0) return;
		const { options, store } = this.#c;
		await options.assetProducers!.prepare(declarations);
		const command = options.execution?.command;
		if (command === "dev") {
			for (const asset of new Map(
				declarations.map((asset) => [asset.name, asset]),
			).values()) {
				observeLiveAsset(
					asset,
					(file) => this.#observer.resolve(file),
					(file) => this.#observer.read(file),
					(file, entries) => this.#observer.observeDirectory(file, entries),
				);
			}
		}
		const embedded = this.#hasLiveAssets()
			? []
			: [...new Map(declarations.map((asset) => [asset.name, asset])).values()];
		const assetResponse = hostImportKey("maligator:internal/http", "assetResponse");
		const compress = [...this.#modules()].some((module) =>
			this.#globals(module).some(({ name }) => name === assetResponse),
		);
		const assets = collectEmbeddedAssets(
			embedded.map((asset) => (compress ? { ...asset, served: true } : asset)),
			{
				store,
				producer: compilerIdentity(),
				readFile: (file) => {
					const resolved = this.#observer.resolve(file);
					const bytes = this.#observer.read(resolved.real ?? file).bytes;
					if (bytes === null)
						throw new BuildConfigError(
							`embedded file '${file}' disappeared during the build`,
						);
					return bytes;
				},
				observeDirectory: (file, entries) =>
					this.#observer.observeDirectory(file, entries),
			},
			compress,
		);
		this.#assetTable = encodeAssetTable(assets);
		this.#assetDigest = sha256(this.#assetTable);
	}

	/**
	 * Gives every module a verified bucket and returns the modules whose bytes failed
	 * verification. Modules an incremental build never touched keep the previous
	 * head's buckets, whose archives are verified as for any link.
	 */
	#verifyBuckets(): Array<Node> {
		const { trace } = this.#c;
		this.#archiveIdentities.clear();
		const lost = trace.stage("buckets", () => this.#assembleBuckets());
		const base = this.#base;
		if (base === undefined) return lost;
		trace.stage("verify-archives", () => {
			const reused = base.modules.filter((module) => !this.#nodes.has(module.id));
			this.#c.store.pinSegments(reused.map((module) => module.bucket.archive));
			for (const module of reused) {
				if (this.#verifyArchive(module.bucket.archive)) {
					trace.count("bucketsReused");
					continue;
				}
				const node = this.#node(module.id);
				node.bucket = undefined;
				lost.push(node);
			}
		});
		return lost;
	}

	/** `#modules`, also for a build that found the product unchanged and has no order. */
	#currentModules(): Iterable<Linked> {
		return this.#order === undefined ? this.#c.previous!.head.modules : this.#modules();
	}

	/** The product's modules in link order, each as this build left it. */
	*#modules(): Generator<Linked> {
		for (const module of this.#order!) yield this.#linked(module);
	}

	/**
	 * Checks that every reference of the families this build resolved finds exactly
	 * one definition in the product. Modules it did not resolve were checked when they
	 * were; their symbols only count as defined.
	 */
	#checkSymbols(): void {
		const families: Array<{
			name: string;
			defines: ReadonlyArray<string>;
			references: ReadonlyArray<string>;
		}> = [];
		const external: Array<string> = [];
		for (const module of this.#modules()) {
			const ffi = this.#c.options.ffi?.modules.get(module.id);
			if (ffi) {
				const library = ffiModuleName(module.id)!;
				for (const index of ffi.exports.keys()) {
					const symbol = `_${ffiExportSymbol(library, index)}`;
					external.push(
						this.#c.product.kind === "native" &&
							this.#c.product.pack.target !== "aarch64-apple-darwin"
							? elfSymbol(symbol)
							: symbol,
					);
				}
			}
			if (isNode(module) && module.families) {
				for (const family of module.families)
					families.push({
						name: `${module.id}#${family.state.name}`,
						defines: family.state.output.defines,
						references: family.state.output.references,
					});
			} else {
				for (const symbol of this.#symbols(module)) {
					external.push(symbol);
					// The head stores function symbols in link order. A native family also
					// defines its row, which can be referenced by a newly emitted family.
					if (this.#c.product.kind === "native") external.push(definitionSymbol(symbol));
				}
			}
		}
		verifySymbolClosure(families, external);
	}

	/**
	 * Writes the portable image: every family record from the module buckets, in link
	 * order, so the image follows from the same verified buckets a link would read.
	 */
	async #writeImage(
		publication: Publication,
		because: string,
	): Promise<PublishedProduct> {
		const { trace, options, product } = this.#c;
		if (product.kind !== "portable") throw new Error("a native build writes no image");
		enterOutput(options, "portable", "image writer");
		const image = trace.stage("assemble-image", () => {
			const modules = [...this.#modules()];
			const records: Array<Uint8Array> = [];
			for (const node of modules) {
				const archive = this.#segment(node.bucket!.archive);
				const read = archive && bucketRecords(archive.bytes, this.#symbols(node).length);
				if (read === undefined)
					throw new Error(
						`the bucket of ${node.id} failed verification while the image was assembled; build again`,
					);
				records.push(...read);
			}
			const installers = this.#installers(this.#installerUses());
			return assembleImage(
				records,
				this.#sourceRoot(),
				installers,
				product.request.mutablePrimordials === true,
				product.request.realms === true,
				installers.includes("assets") ? this.#assetTable : undefined,
			);
		});
		trace.details.publication = { path: "image", because };
		return await writeAndPublish(trace, publication, image);
	}

	/** Writes the archive of a component: the object of every family, in link order. */
	async #writeComponent(
		publication: Publication,
		because: string,
	): Promise<PublishedProduct> {
		const { trace } = this.#c;
		if (this.#assetTable !== undefined)
			throw new Error("a component can't embed assets, which belong to the program");
		const archive = trace.stage("assemble-component", () => {
			const objects: Array<Uint8Array> = [];
			for (const node of this.#modules()) {
				const bucket = this.#segment(node.bucket!.archive);
				const members = bucket && segmentMembers(bucket.bytes);
				if (members?.length !== this.#symbols(node).length)
					throw new Error(
						`the bucket of ${node.id} failed verification while the component was assembled; build again`,
					);
				for (const { payload } of members) objects.push(payload);
			}
			const summary: ComponentSummary = {
				functions: objects.length,
				stateBytes: objects.reduce((bytes, object) => bytes + stateBytesOf(object), 0),
				installers: this.#installers(this.#installerUses()),
				layouts: [
					...new Set([...this.#modules()].flatMap((module) => this.#layouts(module))),
				].sort(),
			};
			trace.details.component = summary;
			return componentArchive(objects);
		});
		trace.details.publication = { path: "component", because };
		return await writeAndPublish(trace, publication, archive);
	}

	/** Named imports follow reexports. An escaping namespace can observe any export it reaches. */
	#ffiExports(
		ffi: NativeFfi,
		modules: ReadonlyArray<Linked>,
	): ReadonlyMap<string, ReadonlySet<string>> {
		const uses = new Map(modules.map((module) => [module.id, this.#importUses(module)]));
		const selected = new Map<string, Set<string>>();
		for (const { id } of modules) if (ffi.modules.has(id)) selected.set(id, new Set());
		const scope = this.#exportScope();
		const visited = new Set<string>();
		const keepNamespace = (root: string): void => {
			const pending = [root];
			for (const id of pending) {
				if (visited.has(id)) continue;
				visited.add(id);
				const library = ffi.modules.get(id);
				if (library) selected.set(id, new Set(library.exports));
				else
					for (const { module: target } of uses.get(id) ?? [])
						if (target !== undefined) pending.push(target);
			}
		};
		for (const imports of uses.values()) {
			for (const record of imports) {
				const { module, names, members } = record;
				if (module === undefined) continue;
				if (
					namespaceRequired(record, module, (id, name) => resolveExport(scope, id, name))
				)
					keepNamespace(module);
				for (const name of members === undefined ? names : [...names, ...members]) {
					const found = resolveExport(scope, module, name);
					if (found === undefined || found === "ambiguous") continue;
					if (found.interface.kind === "namespace") keepNamespace(found.module);
					else {
						const names = selected.get(found.module);
						if (names === undefined) continue;
						const exported = this.#exportsOf(found.module)!.find(
							(entry) => entry.interface === found.interface,
						)!;
						names.add(exported.name);
					}
				}
			}
		}
		return selected;
	}

	async #link(publication: Publication, because: string): Promise<PublishedProduct> {
		const { trace, store, options, product: native } = this.#c;
		if (native.kind !== "native") throw new Error("a portable build links nothing");
		if (native.component) return await this.#writeComponent(publication, because);
		enterOutput(options, "native", "linker");
		const modules = [...this.#modules()];
		const families = trace.stage("link-archives", () =>
			store.linkArchives(modules.map((node) => node.bucket!.archive)),
		);
		const inputs: Array<string> = [];
		if (this.#assetTable !== undefined)
			inputs.push(store.putBlob(assetTableObject(native.pack, this.#assetTable)).path);
		if (options.fixtureEntry !== undefined)
			inputs.push(store.putBlob(options.fixtureEntry.object).path);
		const installerUses = this.#installerUses();
		const intl = this.#intlData(intlServices(this.#installers(installerUses)));
		if (intl !== undefined) inputs.push(this.#intlObject(native.pack, intl));
		if (native.runtimeCompiler !== undefined) inputs.push(native.runtimeCompiler.archive);
		const layouts = modules.map((module) => this.#layouts(module));
		if (native.runtimeCompiler !== undefined)
			layouts.push(native.runtimeCompiler.layouts);
		if (layouts.some(({ length }) => length > 0))
			inputs.push(store.putBlob(layoutObject(native.pack, numberLayouts(layouts))).path);
		for (const input of [...families, ...inputs, ...native.pack.linkInputs]) {
			trace.count("linkInputs");
			trace.count("linkInputBytes", statSync(input).size);
		}
		if (options.explainLinking) this.#explainInstallers();
		const development = native.placement === "development";
		const reserve = development ? this.#reserveBytes() : undefined;
		trace.details.publication = {
			path: "link",
			because,
			...(reserve === undefined ? {} : { reserve }),
		};
		const { ffi } = options;
		const publish = (
			objects: ReadonlyArray<string>,
			linkArgs: ReadonlyArray<string>,
			host: boolean,
		) => {
			const installers = this.#installers(
				host
					? [
							...installerUses,
							{
								id: "FFI callbacks and async calls",
								globals: [{ name: "process", optional: false }],
								languageMembers: [],
							},
						]
					: installerUses,
			);
			return linkAndPublish(trace, {
				...publication,
				pack: native.pack,
				families,
				inputs: [
					...inputs,
					...objects,
					...(native.trapsLeftOut ? [this.#leftOutObject(native.pack, installers)] : []),
				],
				linkArgs:
					options.linkMap === undefined
						? linkArgs
						: [...linkArgs, "-map", options.linkMap],
				installers,
				order: modules.flatMap((node) => this.#symbols(node)),
				sourceRoot: this.#sourceRoot(),
				store,
				threads: options.schedule.linkerThreads,
				stripped: options.stripped === true,
				...(this.#restartPatching ? { patchReferencedHelpers: true } : {}),
				...(reserve === undefined ? {} : { reserve }),
			});
		};
		this.#c.scheduler.saveBesides();
		const product =
			ffi === undefined
				? await publish([], options.fixtureEntry?.linkArgs ?? [], false)
				: await ffi.link(this.#ffiExports(ffi, modules), publish);
		if (development && !this.#restartPatching) this.#leaveToSettle(product);
		return product;
	}

	/** The names that `left_out.c` sets its traps under. */
	#leftOutObject(pack: RuntimePack, installers: ReadonlyArray<string>): string {
		const names = leftOutNames(installers, pack.installers, this.#c.options.engine);
		const bytes = Buffer.from([...names, ""].map((name) => `${name}\0`).join(""));
		return this.#c.store.putBlob(constantObject(pack, "_mal_poc_left_out_names", bytes))
			.path;
	}

	/**
	 * Free text for a development link: up to `RESERVE_BYTES`, as long as all text stays
	 * within `TEXT_LIMIT`, so every BL reaches its target without a veneer and a patch
	 * can place code anywhere in it.
	 */
	#reserveBytes(): number {
		let text = this.#c.session.unreservedTextBytes;
		if (text === undefined) {
			const { product } = this.#c;
			// Archives hold more than their text, so this errs toward less reserve.
			text =
				PACK_TEXT_ALLOWANCE +
				(product.runtimeCompiler === undefined
					? 0
					: statSync(product.runtimeCompiler.archive).size);
			for (const module of this.#modules()) {
				if (isNode(module) && module.families)
					for (const { state } of module.families)
						text += state.output.kind === "native" ? state.output.textSize : 0;
				else text += statSync(this.#c.store.segmentPath(module.bucket!.archive)).size;
			}
		}
		const room = Math.floor((TEXT_LIMIT - text) / RESERVE_GRANULE) * RESERVE_GRANULE;
		const reserve = this.#restartPatching ? RESERVE_GRANULE : RESERVE_BYTES;
		const bytes = Math.min(reserve, room);
		return bytes >= RESERVE_GRANULE ? bytes : 0;
	}

	#leaveToSettle(product: PublishedProduct): void {
		const { session, store } = this.#c;
		session.unsettled = { file: product.path, storeRoot: store.root };
	}

	/** Publishes what `#replacement` decided on. */
	async #replaceProduct(publication: Publication): Promise<PublishedProduct> {
		const { trace, product } = this.#c;
		let replacement = this.#replacement();
		if (replacement.path === "kept") {
			trace.details.publication = { path: "kept" };
			return republish(trace, publication, replacement.product);
		}
		if (replacement.path === "patch") {
			const { image, patch } = replacement;
			trace.details.publication = { path: "patch", ...patch.stats };
			try {
				const patched = await patchAndPublish(trace, publication, image, patch);
				this.#leaveToSettle(patched);
				return patched;
			} catch (error) {
				if (!(error instanceof PatchDeclined)) throw error;
				replacement = { path: "link", because: error.message };
			}
		}
		const { because } = replacement;
		return product.kind === "portable"
			? await this.#writeImage(publication, because)
			: await this.#link(publication, because);
	}

	/**
	 * How this build replaces the previous product, by comparing everything a link takes.
	 * `ld` is deterministic, so linking the same archives, by content digest, in the same
	 * order with the same symbols, installers, assets and source root would reproduce the
	 * product byte for byte; the pack and the destination are part of the head's key. The
	 * destination must still verify as that product, exactly as for an unchanged build,
	 * and the archives stay as verified as for any link: a later link checks them again.
	 */
	#replacement(): Replacement {
		const { previous, product, options } = this.#c;
		const link = (because: string) => ({ path: "link", because }) as const;
		if (previous === undefined) return link("no previous product");
		// The build links its own objects next to the program's.
		if (options.ffi !== undefined) return link("the program uses native libraries");
		const { head } = previous;
		const development = product.placement === "development";
		if (!development && head.product.placement !== "production")
			return link("the previous product was placed for development");
		if (head.assetDigest !== this.#assetDigest)
			return link("embedded asset data changed");
		if (head.root !== this.#rootDirectory)
			return link("the directory that stack traces name files from changed");
		const order = this.#order!;
		if (
			(!this.#headGraph || this.#regraphed !== undefined) &&
			(order.length !== head.modules.length ||
				order.some((module, index) => module.id !== head.modules[index]!.id))
		)
			return link("the module graph changed");
		const changed = this.#touched().filter((node) => {
			const linked = headEntry(head, node.id)!;
			return (
				node.bucket!.archive !== linked.bucket.archive ||
				!sameList(this.#symbols(node), linked.symbols)
			);
		});
		if (changed.length > 0 && !development)
			return link(`the code of ${changed[0]!.id} changed`);
		// Code that a constant removes is in no archive, but its globals select installers.
		const installers = this.#installers(this.#installerUses());
		if (!sameList(installers, head.installers))
			return link("the installers the program selects changed");
		// The same installers use the same locale data as long as the pack and policy have it.
		if (this.#intlData(head.intl?.services ?? [])?.digest !== head.intl?.digest)
			return link("the locale data of the runtime changed");
		const changes = this.#familyChanges(changed);
		if (typeof changes === "string") return link(changes);
		if (changes.length > 0) return this.#patch(previous, changes);
		const verified = this.#c.trace.stage("verify-product", () => this.#verifiedProduct());
		return verified === undefined
			? link("the destination does not hold the previous product")
			: { path: "kept", product: verified.product };
	}

	/** The previous executable with `changes` in it, unless its reserve or relocations can't take them. */
	#patch(
		{ head, identities }: StoredHead,
		changes: ReadonlyArray<FamilyChange>,
	): Replacement {
		const { trace, session, destination, options } = this.#c;
		enterOutput(options, "native", "executable patcher");
		if (this.#restartPatching && typeof options.output !== "string")
			this.#patchInput ??= createCacheArtifactScope(options.output.cache);
		const output = withCacheArtifactScope(this.#patchInput, () =>
			destination.claim(head.product.digest),
		);
		const link = (because: string) => ({ path: "link", because }) as const;
		const current = identityOf(output);
		let image = session.image;
		if (
			image?.path !== output ||
			image.digest !== head.product.digest ||
			current === undefined ||
			!sameIdentity(current, image.identity)
		) {
			// Only a file whose identity vouches for the recorded product is modeled;
			// hashing it would cost more than the link a patch saves.
			const recorded = identities?.value.product;
			if (
				recorded?.digest !== head.product.digest ||
				!unchangedSince(current, recorded.identity, identities!.writtenNs)
			)
				return link("the executable is not verified as the recorded product");
			const opened = trace.stage("model-image", () =>
				session.model(output, head.product.digest, this.#c.store, () => {
					const text = new Map<string, PublishedText>();
					for (const { symbols, patch } of head.modules)
						patch?.text.forEach((row, family) => text.set(symbols[family]!, row));
					return text;
				}),
			);
			if (typeof opened === "string") return link(opened);
			if (!sameIdentity(opened.identity, recorded.identity))
				return link("the executable changed while it was modeled");
			trace.details.patchIndex = opened.indexSource;
			image = opened;
		}
		const model = image;
		return trace.stage("patch-plan", () => {
			try {
				return { path: "patch", image: model, patch: model.prepare({ changes }) };
			} catch (error) {
				if (error instanceof PatchDeclined) return link(error.message);
				throw error;
			}
		});
	}

	/**
	 * The families of `nodes` whose object or origin differs from what the published product
	 * holds, with both objects as linked, or the reason that is not a code-only change.
	 */
	#familyChanges(nodes: ReadonlyArray<Node>): Array<FamilyChange> | string {
		const changes: Array<FamilyChange> = [];
		for (const node of nodes) {
			if (node.families === undefined) continue;
			const prior = node.prior;
			if (prior === undefined) return `${node.id} is new`;
			if (!sameList(this.#symbols(node), prior.symbols))
				return `the families of ${node.id} changed`;
			const record = placedAlike(node)
				? this.#moduleRecord(node)
				: this.#priorRecord(node);
			const published = new Map(
				((record && linkedFamilies(record, prior)) ?? []).map((family) => [
					family.output.symbol,
					family,
				]),
			);
			const publishedOrigins = record
				? originsOf(record.outline)
				: new Map<string, SourceOrigin>();
			const origins = originsOf(node.outline!);
			for (const { state } of node.families) {
				const before = published.get(state.output.symbol);
				if (before === undefined)
					return `no record of ${state.output.symbol} as published`;
				const previousOrigin = publishedOrigins.get(before.name)!;
				const origin = origins.get(state.name)!;
				if (
					before.output.object === state.output.object &&
					sameOrigin(previousOrigin, origin)
				)
					continue;
				if (this.#restartPatching && state.output.kind === "native") {
					const helpers =
						before.output.kind === "native" ? before.output.patch?.helpers : undefined;
					const newHelper = state.output.patch?.helpers.find(
						(helper) =>
							!helpers?.includes(helper) &&
							!this.#c.previous!.head.modules.some(({ patch }) =>
								patch?.helpers.includes(helper),
							),
					);
					if (newHelper !== undefined) return `the edit now calls ${newHelper}`;
				}
				const previousObject = this.#linkedMember(before.output, previousOrigin);
				const nextObject = this.#linkedMember(state.output, origin);
				if (previousObject === undefined || nextObject === undefined)
					return `the objects of ${state.output.symbol} failed verification`;
				changes.push({
					symbol: state.output.symbol,
					previous: previousObject,
					next: nextObject,
				});
			}
		}
		return changes;
	}

	/**
	 * Modules in JavaScript evaluation order: depth first from the entry, each module
	 * after the modules it imports, in the order its source imports them. Discovery
	 * follows whichever compile reply arrives first, so linking in discovery order
	 * would make the executable depend on the schedule. The order depends on the
	 * import edges alone, so on the previous head's graph it is the head's order, used
	 * as it is: an edit neither walks nor copies it.
	 */
	#linkOrder(): ReadonlyArray<Linked> {
		if (this.#headGraph) return this.#base!.modules;
		const entry = [...this.#nodes.values()].find((node) => isEntryRole(node.role))!;
		const order = linkOrder(
			entry.id,
			(id) => edgeTargets(this.#nodes.get(id)!.imports!),
			this.#c.trace,
		);
		if (order.length !== this.#nodes.size)
			throw new Error(
				`${this.#nodes.size - order.length} modules are not reachable from the entry`,
			);
		return order.map((id) => this.#nodes.get(id)!);
	}

	#symbols(module: Linked): ReadonlyArray<string> {
		if (!isNode(module)) return module.symbols;
		if (module.families)
			return module.families.map((family) => family.state.output.symbol);
		return module.prior!.symbols;
	}

	#layouts(module: Linked): ReadonlyArray<string> {
		if (!isNode(module)) return module.layouts ?? [];
		if (module.families === undefined) return module.prior!.layouts ?? [];
		const layouts = new Set<string>();
		for (const { state } of module.families)
			if (state.output.kind === "native")
				for (const layout of state.output.layouts ?? []) layouts.add(layout);
		return [...layouts].sort();
	}

	#installerUse(module: Linked): InstallerUse {
		if (!isNode(module)) return module;
		return (module.installerUse ??= {
			id: module.id,
			globals: this.#globals(module),
			languageMembers: this.#languageMembers(module),
		});
	}

	/** What the product's modules, as this build left them, select installers by. */
	#installerUses(): Array<InstallerUse> {
		if (this.#installerInputs !== undefined) return this.#installerInputs;
		const { trace } = this.#c;
		const prior = this.#headGraph ? this.#base : undefined;
		const counts = { ...prior?.installerUses };
		const uses: Array<InstallerUse> = [];
		for (const module of prior === undefined ? this.#modules() : this.#touched()) {
			trace.count("installerSummaryVisits");
			const use = this.#installerUse(module);
			if (prior !== undefined)
				countInstallerUses(counts, this.#baseModule(module.id)!, -1);
			countInstallerUses(counts, use, 1);
			uses.push(use);
		}
		// Edited uses come first so a newly required missing row still names its module.
		if (prior !== undefined) uses.push(countedInstallerUses(counts));
		uses.push(...(this.#objectReach()?.uses ?? []));
		this.#installerCounts = Object.fromEntries(
			Object.keys(counts)
				.sort()
				.map((key) => [key, counts[key]!]),
		);
		this.#installerInputs = uses;
		return uses;
	}

	/** Puts in the trace which use made the program link each installer. */
	#explainInstallers(): void {
		const reached = this.#reachObjects();
		const passed = new Map(
			(reached === undefined ? [] : reachedUses(reached)).map(({ use, by }) => [use, by]),
		);
		const causes: Record<string, string> = {};
		const everything = new Set<string>();
		const uses = [
			...Array.from(this.#modules(), (module) => this.#installerUse(module)),
			...passed.keys(),
		];
		this.#installers(uses, (installer, { use, global, member }) => {
			const by = passed.get(use);
			const cause =
				by === undefined
					? this.#ownUse(use.id, global, member)
					: this.#passedUse(by, global ?? String(member));
			causes[installer] = cause;
			if (global === GLOBAL_OBJECT) everything.add(cause);
		});
		const { details } = this.#c.trace;
		details.installerCauses = causes;
		details.fullInstallerUses = [...everything];
	}

	#passedUse({ module, at, why }: ReachedBy, name: string): string {
		if (at === undefined) return `${module}: \`${name}\``;
		const [family, line, column] = at;
		return useText(this.#outlineOf(module), module, family, [line, column, why], name);
	}

	#ownUse(
		module: string,
		global: string | undefined,
		member: LanguageMember | undefined,
	): string {
		const outline = this.#outlineOf(module);
		for (const family of outline?.families ?? []) {
			const found =
				global === undefined
					? family.languageMembers.find(({ name }) => name === member)
					: family.globals.find(({ name }) => name === global);
			if (found !== undefined)
				return useText(outline, module, family.name, found.at, global ?? member!);
		}
		return module;
	}

	/** What the program reads of the global object and `Intl` where they left their declarations. */
	#objectReach(): ObjectReach | undefined {
		this.#reach ??= { found: this.#keptReach() ?? this.#findReach() };
		return this.#reach.found;
	}

	/** The previous product's answer, when no module changed in what the answer rests on. */
	#keptReach(): ObjectReach | undefined {
		// Which modules import another one is part of the answer.
		const prior =
			this.#headGraph && this.#regraphed === undefined ? this.#base!.reach : undefined;
		if (prior === undefined) return undefined;
		const consulted = new Set(prior.consulted);
		const isKept = this.#touched().every((node) => {
			const { id, outline } = node;
			if (outline === undefined) return true;
			const before = headEntry(this.#base!, id)!;
			if (JSON.stringify(objectTraits(outline)) !== JSON.stringify(before.objects))
				return false;
			if (!consulted.has(id)) return true;
			const record =
				before.digest === node.digest
					? this.#readHeadRecord(before)
					: this.#priorRecord(node);
			return record !== undefined && reachesAlike(record.outline, outline);
		});
		return isKept ? prior : undefined;
	}

	#findReach(): ObjectReach | undefined {
		const reached = this.#reachObjects();
		return (
			reached && {
				uses: reachedUses(reached).map(({ use }) => use),
				consulted: [...reached.consulted].sort(),
			}
		);
	}

	#reachObjects(): Reached | undefined {
		const roaming: Array<string> = [];
		let loadsAny = false;
		for (const module of this.#modules()) {
			const objects = this.#objectsOf(module);
			if (objects?.roams) roaming.push(module.id);
			loadsAny ||= objects?.loadsAny === true;
		}
		if (roaming.length === 0) return undefined;
		let importers: Map<string, Set<string>> | undefined;
		const importersOf = (id: string) => {
			if (importers === undefined) {
				importers = new Map();
				for (const module of this.#modules())
					for (const { module: target } of this.#importUses(module)) {
						if (target === undefined) continue;
						const known = importers.get(target);
						if (known === undefined) importers.set(target, new Set([module.id]));
						else known.add(module.id);
					}
			}
			return importers.get(id) ?? [];
		};
		const reached = reachObjects(roaming, loadsAny, {
			...this.#exportScope(),
			outlineOf: (id) => this.#outlineOf(id),
			importersOf,
		});
		this.#c.trace.count("reachVisits", reached.consulted.size);
		return reached;
	}

	#objectsOf(module: Linked): ObjectTraits | undefined {
		if (!isNode(module)) return module.objects;
		return module.outline ? objectTraits(module.outline) : module.prior!.objects;
	}

	/**
	 * The installers `modules` select, in table order: from the pack of a native build,
	 * or from every row a portable runner has.
	 */
	#installers(
		modules: ReadonlyArray<InstallerUse>,
		cause?: InstallerCause,
	): ReadonlyArray<string> {
		const primary = cause === undefined && modules === this.#installerInputs;
		if (primary && this.#selectedInstallers !== undefined)
			return this.#selectedInstallers;
		const { product, options } = this.#c;
		// A C entry object can call any runtime API, and eval code can name any global,
		// so like a program that reads the global object they reach every installer
		// the pack provides.
		const reached = [
			...modules,
			...(options.ffi === undefined
				? []
				: Array.from(options.ffi.modules).flatMap(([id, { installers }]) =>
						installers !== undefined &&
						(this.#nodes.has(id) || this.#baseModule(id) !== undefined)
							? [{ id, globals: [], languageMembers: [], installers }]
							: [],
					)),
			...(options.fixtureEntry === undefined
				? []
				: [
						{ id: "the C entry object", globals: GLOBAL_OBJECT_USE, languageMembers: [] },
					]),
			...(product.runtimeCompiler === undefined
				? []
				: [evalCodeUse(product.runtimeCompiler)]),
		];
		const selected = selectInstallers(
			reached,
			product.kind === "native"
				? product.pack.installers
				: INSTALLERS.map(({ name }) => name),
			product.kind === "native" ? options.pack! : "portable runner",
			options.engine,
			cause,
		);
		const installers = programInstallers(selected, product);
		if (primary) this.#selectedInstallers = installers;
		return installers;
	}

	#globals(module: Linked): ReadonlyArray<GlobalUse> {
		if (!isNode(module)) return module.globals;
		if (module.outline)
			return mergeGlobals(module.outline.families.map((family) => family.globals));
		return module.prior!.globals;
	}

	#languageMembers(module: Linked): ReadonlyArray<LanguageMember> {
		if (!isNode(module)) return module.languageMembers;
		if (module.outline)
			return [
				...new Set([
					...module.outline.families.flatMap((family) =>
						family.languageMembers.map(({ name }) => name),
					),
					...exportedMembers(module.outline.exports),
				]),
			];
		return module.prior!.languageMembers;
	}

	/** This build's nodes in link order. */
	#touched(): Array<Node> {
		if (!this.#headGraph) return [...this.#modules()].filter(isNode);
		const { positions } = this.#base!.index;
		return [...this.#nodes.values()].sort(
			(left, right) => positions[left.id]! - positions[right.id]!,
		);
	}

	/** Counts families whose object differs from the one the previous product linked under their symbol. */
	#countChangedObjects(): void {
		for (const node of this.#nodes.values()) {
			if (!node.families) continue;
			const linked = new Map<string, string>();
			const prior = node.prior;
			if (prior) {
				const record = placedAlike(node)
					? this.#moduleRecord(node)
					: this.#priorRecord(node);
				for (const family of (record && linkedFamilies(record, prior)) ?? [])
					linked.set(family.output.symbol, family.output.object);
			}
			for (const { state } of node.families) {
				if (linked.get(state.output.symbol) !== state.output.object)
					this.#c.trace.count("objectsChanged");
			}
		}
	}

	/**
	 * Gives every module one archive holding exactly its current families. A bucket
	 * whose members are unchanged reuses its verified archive; a job segment that
	 * holds exactly the module's families is used as is; anything else is assembled
	 * from verified member bytes. Returns modules whose bytes could not be verified.
	 */
	#assembleBuckets(): Array<Node> {
		const { trace, store } = this.#c;
		const lost: Array<Node> = [];
		this.#freshSegments.clear();
		for (const node of this.#nodes.values()) {
			for (const family of node.families ?? []) {
				if (family.fresh) {
					const segment = family.state.output.segment;
					this.#freshSegments.set(segment, (this.#freshSegments.get(segment) ?? 0) + 1);
					// The emitting job wrote or compared these bytes, so an earlier failed read is stale.
					this.#segments.delete(segment);
				}
			}
		}
		for (const node of this.#nodes.values()) {
			const reused = node.bucket ?? this.#reusableBucket(node);
			if (reused) {
				if (this.#verifyArchive(reused.archive)) {
					node.bucket = reused;
					trace.count("bucketsReused");
					continue;
				}
				node.bucket = undefined;
				// A damaged archive says nothing about its members, which may live in other
				// segments: assemble it again from them once the families are known.
				if (node.families === undefined) {
					lost.push(node);
					continue;
				}
			}
			const families = node.families!;
			const origins = originsOf(node.outline!);
			const members = membersDigest(
				families.map((family) => ({
					object: family.state.output.object,
					origin: origins.get(family.state.name)!,
				})),
			);
			const segment = families[0]?.state.output.segment;
			// Fresh objects carry this revision's origins already.
			const exact =
				segment !== undefined &&
				families.every(
					(family) => family.fresh && family.state.output.segment === segment,
				) &&
				this.#freshSegments.get(segment) === families.length;
			if (exact) {
				node.bucket = { members, archive: segment };
				this.#keepIdentity(segment, this.#written.get(segment));
				continue;
			}
			const payloads: Array<Uint8Array> = [];
			for (const family of families) {
				const bytes = this.#linkedMember(
					family.state.output,
					origins.get(family.state.name)!,
				);
				if (bytes === undefined) {
					lost.push(node);
					break;
				}
				payloads.push(bytes);
			}
			if (payloads.length !== families.length) continue;
			const stored = store.putSegment(payloads);
			// The same members rebuild a damaged archive under its old digest.
			this.#segments.delete(stored.segment);
			trace.count("bucketsAssembled");
			node.bucket = { members, archive: stored.segment };
			this.#keepIdentity(stored.segment, stored.identity);
		}
		return lost;
	}

	/**
	 * The previous bucket, when this build resolved the same members in the same order
	 * for declarations at the same places.
	 */
	#reusableBucket(node: Node): Bucket | undefined {
		const prior = node.prior?.bucket;
		if (!prior || !node.families) return undefined;
		const origins = originsOf(node.outline!);
		const members = membersDigest(
			node.families.map((family) => ({
				object: family.state.output.object,
				origin: origins.get(family.state.name)!,
			})),
		);
		return members === prior.members ? prior : undefined;
	}

	/**
	 * Whether an archive still holds its verified bytes. One whose file still has the
	 * identity recorded when a build last verified it is trusted without reading it;
	 * see `unchangedSince`.
	 */
	#verifyArchive(digest: string): boolean {
		const { trace, store, previous } = this.#c;
		if (this.#freshSegments.has(digest)) {
			this.#keepIdentity(digest, this.#written.get(digest));
			return true;
		}
		const recorded = previous?.identities;
		const identity = recorded?.value.archives[digest];
		if (
			recorded &&
			identity &&
			unchangedSince(identityOf(store.segmentPath(digest)), identity, recorded.writtenNs)
		) {
			trace.count("linkInputsTrusted");
			trace.count("linkInputBytesTrusted", identity.size);
			this.#keepIdentity(digest, identity);
			return true;
		}
		const segment = this.#segment(digest);
		trace.count("linkInputsVerified");
		trace.count("linkInputBytesVerified", segment?.bytes.length ?? 0);
		this.#keepIdentity(digest, segment?.identity);
		return segment !== undefined;
	}

	#keepIdentity(archive: string, identity: FileIdentity | undefined): void {
		if (identity) this.#archiveIdentities.set(archive, identity);
		else this.#archiveIdentities.delete(archive);
	}

	#segment(digest: string): { bytes: Uint8Array; identity?: FileIdentity } | undefined {
		let segment = this.#segments.get(digest);
		if (segment === undefined) {
			segment = this.#c.store.verifiedSegment(digest) ?? null;
			this.#segments.set(digest, segment);
			this.#c.trace.count("segmentReads");
			this.#c.trace.count("segmentBytesRead", segment?.bytes.length ?? 0);
		}
		return segment ?? undefined;
	}

	/**
	 * A family's object as a link holds it: the stored bytes with its declaration's
	 * `origin`, which a family reused after its declaration moved does not carry yet.
	 */
	#linkedMember(output: FamilyRecord, origin: SourceOrigin): Uint8Array | undefined {
		const bytes = this.#member(output);
		return bytes && stampOrigin(bytes, output.origin, origin);
	}

	#member(output: FamilyRecord): Uint8Array | undefined {
		const segment = this.#segment(output.segment)?.bytes;
		if (segment === undefined) {
			this.#unreadable.add(output.object);
			return undefined;
		}
		const bytes = segmentPayload(segment, {
			offset: output.offset,
			length: output.objectSize,
			digest: output.object,
		});
		if (bytes !== undefined) {
			this.#c.trace.count("cachedObjectReads");
			this.#c.trace.count("cachedObjectBytesRead", bytes.length);
		} else this.#unreadable.add(output.object);
		return bytes;
	}

	/**
	 * Re-emits the families of a module whose stored bytes failed verification. Every
	 * family its records offer, for this revision or the previous one, is verified
	 * first, so resolution emits each one whose bytes are gone instead of reusing it.
	 */
	#recover(node: Node): void {
		const { trace } = this.#c;
		trace.count("moduleVisits");
		const record = this.#moduleRecord(node);
		const prior = this.#priorRecord(node);
		for (const family of [
			...(node.families ?? []).map((slot) => slot.state),
			...(record?.families ?? []),
			...(prior?.families ?? []),
		])
			this.#member(family.output);
		node.outline ??= (record ?? prior)?.outline;
		node.families = undefined;
		node.bucket = undefined;
		node.resolving = false;
		node.emitted.clear();
		if (node.outline === undefined) {
			this.#compile(node, { want: [], afterOutline: () => this.#resolve(node) });
		} else this.#resolve(node);
	}

	/**
	 * Writes the records of the modules whose families changed. They hold facts about
	 * one source revision and none about the product, so they may be written before
	 * the build knows whether it publishes; only the head must wait for that.
	 */
	#persistModules(): void {
		const { options, compiler } = this.#c;
		if (options.persistence === "off") return;
		const records: Array<{ kind: string; key: string; value: unknown }> = [];
		for (const node of this.#nodes.values()) {
			if (
				!node.changed ||
				!node.outline ||
				!node.families ||
				this.#importErrors.has(node.id)
			)
				continue;
			const current = node.families.map((family) => family.state);
			const keys = new Set(current.map((family) => family.key));
			const older = (this.#moduleRecord(node)?.families ?? []).filter(
				(family) => !keys.has(family.key),
			);
			const record: ModuleRecord = {
				outline: node.outline,
				// Bounded, so a module edited many times does not grow its record forever.
				families: [...current, ...older].slice(0, current.length * 2 + 16),
				...(node.asked === undefined ? {} : { asked: node.asked }),
			};
			const key = moduleKey(compiler, node);
			records.push({ kind: "module", key, value: record });
			if (this.#c.keepModuleRecords) node.residentRecord = { key, value: record };
		}
		this.#writeRecords(records);
	}

	/**
	 * Writes the head of a product about to be published. A build on the previous
	 * head's graph makes new entries for its nodes only and updates the index lists
	 * they change; any other build indexes the graph it discovered. The base comes first,
	 * so that a build that stops in between leaves the previous head current.
	 */
	#persistHead(product: CommittedProduct): void {
		const { options, productKey, store, trace } = this.#c;
		if (options.persistence === "off") return;
		const base = this.#headGraph ? this.#base : undefined;
		const sameInputs =
			base !== undefined &&
			this.#regraphed === undefined &&
			this.#observer.observationCount === base.observations.length &&
			this.#observer.resolutionRevision === this.#resolvedInputRevision;
		const resolutions = sameInputs ? base.resolutions : this.#observer.resolutions();
		let modules: ReadonlyArray<HeadModule> | undefined;
		let moduleChanges: Replacements<HeadModule> = [];
		let index: HeadIndex;
		let edited: EditedLists | undefined;
		if (base !== undefined) {
			const touched = this.#touched();
			moduleChanges = touched.map((node) => [
				base.index.positions[node.id]!,
				this.#headEntry(node),
			]);
			({ index, edited } = updatedIndex(
				base.index,
				moduleChanges.map(([position, after], at) => {
					const { asked } = touched[at]!;
					return {
						before: base.modules[position]!,
						after,
						asked: asked && {
							before: this.#askedBefore(touched[at]!, base.index),
							after: asked.by,
						},
					};
				}),
				trace,
			));
			if (!sameInputs)
				index = { ...index, linkedManifests: linkedManifestPaths(resolutions) };
		} else {
			const nodes = this.#order!.map((module) => {
				if (!isNode(module)) throw new Error(`${module.id} has no build node`);
				return module;
			});
			const entries = nodes.map((node) => this.#headEntry(node));
			modules = entries;
			trace.count("indexRebuilds");
			index = trace.stage("graph-index", () =>
				graphIndex(
					entries,
					nodes.map(({ asked }) => asked?.by ?? {}),
					resolutions,
					this.#program?.evaluation,
					trace,
				),
			);
		}
		const reach = this.#objectReach();
		const mentions = this.#writeMentions(base);
		// Roles follow from the graph.
		const workers = this.#headGraph ? this.#base!.workers : startedByThreads(modules!);
		const fields: HeadFields = {
			installerUses: this.#installerCounts!,
			installers: this.#selectedInstallers!,
			...(this.#assetDigest === undefined ? {} : { assetDigest: this.#assetDigest }),
			...(this.#intl === undefined
				? {}
				: { intl: { services: this.#intl.services, digest: this.#intl.data.digest } }),
			// An edit that changes one of these discovers the graph again; see `graphChange`.
			traits: base?.traits ?? programTraits(modules!),
			root: this.#rootDirectory,
			entry: this.#c.entry,
			product: {
				digest: product.digest,
				size: product.size,
				placement: this.#c.product.placement,
			},
			...(reach === undefined ? {} : { reach }),
			mentions,
		};
		const observer = this.#observer;
		const changedObservations = this.#changedObservations;
		const content: HeadGraph = {
			...(workers === undefined || workers.length === 0 ? {} : { workers }),
			get observations() {
				return sameInputs
					? withReplacements(base.observations, changedObservations)
					: observer.observations();
			},
			resolutions,
			get modules() {
				return (modules ??= withReplacements(base!.modules, moduleChanges));
			},
			index,
		};
		const graph =
			this.#changedGraph(
				content,
				sameInputs && edited !== undefined
					? {
							modules: moduleChanges,
							observations: changedObservations,
							lists: edited,
						}
					: undefined,
			) ?? this.#writeGraph(content);
		const record: ProductRecord = {
			schema: HEAD_SCHEMA,
			graph: graph.digest,
			...fields,
			...(graph.changes === undefined ? {} : { changes: graph.changes }),
		};
		const written = store.counters.recordBytesWritten;
		this.#writeRecords([{ kind: "product", key: productKey, value: record }]);
		trace.count("headBytesWritten", store.counters.recordBytesWritten - written);
		this.#head = { head: composedHead(record, graph.base)!, graph };
	}

	/**
	 * The digest of the mentions of the graph that this build publishes. On the graph of `base`
	 * they only differ from those of the previous head after an edit that had to read them.
	 */
	#writeMentions(base: ProductHead | undefined): string {
		const before = base && this.#mentions;
		if (base !== undefined && before === undefined) return base.mentions;
		const modules: Record<string, ModuleReach> = {};
		for (const module of this.#modules()) {
			const reach =
				isNode(module) && module.outline !== undefined
					? module.outline.reach
					: own(before!.modules, module.id);
			if (reach !== undefined) modules[module.id] = reach;
		}
		return this.#writeGraphBlob({ schema: HEAD_SCHEMA, modules }, "mentionBytesWritten")
			.digest;
	}

	/**
	 * `graph` as changes to the previous head's base, or undefined when this build has to
	 * store it whole: it has another shape, the changes take too much of the base, or the
	 * base is gone. A session can hold a head for longer than the store keeps its base.
	 */
	#changedGraph(
		graph: HeadGraph,
		edited: GraphEdits | undefined,
	): StoredGraph | undefined {
		const previous = this.#c.previous?.graph;
		if (previous === undefined) return undefined;
		const changes =
			edited === undefined
				? graphChanges(previous, graph, this.#c.trace)
				: editedGraphChanges(previous, graph.index, edited, this.#c.trace);
		if (
			changes === undefined ||
			Buffer.byteLength(JSON.stringify(changes)) > previous.size * CHANGES_SHARE
		)
			return undefined;
		// Asking for its path pins the base, so it stays until the record that names it is in place.
		const stored = identityOf(this.#c.store.blobPath(previous.digest));
		return stored?.size === previous.size ? { ...previous, changes } : undefined;
	}

	#writeGraph(graph: HeadGraph): StoredGraph {
		const base: GraphBase = { schema: HEAD_SCHEMA, ...graph };
		return {
			...this.#writeGraphBlob(base, "graphBytesWritten"),
			base,
			changes: undefined,
		};
	}

	/** Stores a part of a head that grows with the module graph, by its digest. */
	#writeGraphBlob(
		value: GraphBase | Mentions,
		counter: Counter,
	): { digest: string; size: number } {
		const { options, store, trace } = this.#c;
		const bytes = trace.stage("graph-encode", () =>
			new TextEncoder().encode(JSON.stringify(value)),
		);
		const size = bytes.length;
		if (options.persistence === "keys") {
			this.#countEncoded(size);
			return { digest: sha256(bytes), size };
		}
		const { digest, written } = trace.stage("graph-write", () => store.putBlob(bytes));
		if (written) trace.count(counter, size);
		return { digest, size };
	}

	#importUses(module: Linked): ReadonlyArray<ImportUse> {
		if (!isNode(module)) return module.imports;
		if (module.outline === undefined) return module.prior!.imports;
		return this.#usesOf(module.id, module.outline.imports);
	}

	/** The requests of a module with the modules that this build found for them. */
	#usesOf(id: string, imports: ModuleLinks["imports"]): ReadonlyArray<ImportUse> {
		return imports.map(({ line: _line, column: _column, ...record }) => {
			const { specifier, resolveOnly } = record;
			const target = this.#importTarget(id, specifier, resolveOnly);
			return target === undefined ? record : { ...record, module: target };
		});
	}

	/**
	 * What a module asked in the previous head. Its record says so unless a build of
	 * another program resolved the module since.
	 */
	#askedBefore(node: Node, index: HeadIndex): Askers {
		const { prior } = node;
		if (prior?.asked === undefined) return {};
		const record = placedAlike(node) ? this.#moduleRecord(node) : this.#priorRecord(node);
		return record?.asked?.digest === prior.asked
			? record.asked.by
			: askedAt(index, index.positions[node.id]!, this.#c.trace);
	}

	#headEntry(node: Node): HeadModule {
		const { outline } = node;
		const constants = (outline ?? node.prior!).constants.map(({ name }) => ({
			name,
			...this.#constants!.get(bindingKey(node.id, name))!,
		}));
		// This build didn't compile the module, but its constants follow those they read.
		if (outline === undefined) return { ...node.prior!, constants };
		const aliases = this.#aliasesOf(node.id);
		const objects = objectTraits(outline);
		const importError =
			this.#base === undefined
				? this.#importErrors.get(node.id)
				: node.prior?.importError;
		const starts =
			this.#base === undefined
				? startedModules(node.imports!)
				: (node.prior?.starts ?? []);
		const { globals, languageMembers } = this.#installerUse(node);
		const layouts = this.#layouts(node);
		let patch = this.#restartPatching ? node.prior?.patch : undefined;
		if (this.#restartPatching && node.families !== undefined) {
			const text: Array<PublishedText> = [];
			const helpers = new Set<string>();
			for (const {
				state: { output },
			} of node.families) {
				if (output.kind !== "native" || output.patch === undefined) continue;
				text.push([output.textSize, output.patch.sites]);
				for (const helper of output.patch.helpers) helpers.add(helper);
			}
			patch =
				text.length === node.families.length
					? { text, helpers: [...helpers] }
					: undefined;
		}
		return {
			id: node.id,
			path: node.path,
			role: node.role,
			...(node.script ? { script: node.script } : {}),
			...(node.reachedEarly ? { reachedEarly: true } : {}),
			...(node.unreached?.length ? { unreached: node.unreached } : {}),
			...(node.commonJS ? { commonJS: true } : {}),
			...(importError === undefined ? {} : { importError }),
			...factsOf(outline),
			...(aliases.length === 0 ? {} : { aliases }),
			...(starts.length === 0 ? {} : { starts }),
			...(node.reexports?.length ? { reexports: node.reexports } : {}),
			...(node.detected ? { detected: true } : {}),
			...(node.discovery ? { discovery: node.discovery } : {}),
			...(node.requestAliases ? { requestAliases: node.requestAliases } : {}),
			digest: node.digest,
			imports: this.#importUses(node),
			exports: node.exports!,
			...askedDigest(node),
			globals,
			languageMembers,
			...(objects === undefined ? {} : { objects }),
			constants,
			symbols: this.#symbols(node),
			...(layouts.length === 0 ? {} : { layouts }),
			...(patch === undefined ? {} : { patch }),
			bucket: node.bucket!,
		};
	}

	#writeRecords(records: ReadonlyArray<{ kind: string; key: string; value: unknown }>) {
		const { options, store } = this.#c;
		if (options.persistence === "keys") {
			// Encode exactly what would be written, without writing it.
			for (const record of records)
				this.#countEncoded(JSON.stringify(record.value).length);
			return;
		}
		for (const record of records) store.putRecord(record.kind, record.key, record.value);
	}

	/** Adds to what a build that only measures records would have written. */
	#countEncoded(bytes: number): void {
		const { details } = this.#c.trace;
		details.encodedRecordBytes = Number(details.encodedRecordBytes ?? 0) + bytes;
	}

	/** Records the identities of the product now at the destination and of its archives. */
	#published(product: PublishedProduct): void {
		const head = this.#head;
		if (head === undefined) return;
		this.#recordIdentities(head, product, Object.fromEntries(this.#archiveIdentities));
	}

	/**
	 * Records the identities a later build trusts instead of hashing. Written after
	 * every file they describe, in a later timestamp tick than the newest change among
	 * them where the store's clock gets there in time, so the next build can trust the
	 * product it just published; see `unchangedSince` and `Store.putLocal`. They only
	 * save that build the hashing. They can be dropped because the committed head
	 * still vouches for the product by digest. A failed write, a full store included,
	 * is recorded in the trace instead of failing the build: the product is already
	 * published, and a failed build must leave the previous product in place.
	 */
	#recordIdentities(
		{ head, graph }: Omit<StoredHead, "identities">,
		product: PublishedProduct,
		archives: Readonly<Record<string, FileIdentity>>,
	): void {
		const { options, durable, productKey, trace } = this.#c;
		const value: Identities = {
			product: { digest: product.digest, identity: product.identity },
			archives,
			inputs: this.#observer.recorded(),
		};
		if (options.persistence === "keys") {
			this.#countEncoded(JSON.stringify(value).length);
			return;
		}
		if (durable === undefined) return;
		let changed = 0n;
		for (const identity of [product.identity, ...Object.values(archives)])
			if (BigInt(identity.ctimeNs) > changed) changed = BigInt(identity.ctimeNs);
		try {
			const writtenNs = durable.putLocal("identities", productKey, value, changed);
			this.#committed = { head, graph, identities: { value, writtenNs } };
		} catch (error) {
			trace.details.identitiesNotRecorded =
				error instanceof Error ? error.message : String(error);
			this.#committed = { head, graph, identities: undefined };
		}
	}

	/**
	 * The locales that the project's own code names and the program doesn't offer, sorted.
	 * A dependency names locales for every program it is part of.
	 */
	#unlinkedLocales(): ReadonlyArray<string> {
		const data = this.#intl?.data;
		if (data === undefined) return [];
		const locales = new Set<string>();
		for (const module of this.#currentModules()) {
			if (!isProjectModule(module.id)) continue;
			for (const member of this.#languageMembers(module)) {
				const locale = literalLocaleOf(member);
				if (locale !== undefined && data.leavesOut(locale)) locales.add(locale);
			}
		}
		return [...locales].sort();
	}

	/** What the project's own code writes to locked built-ins, in link order. */
	#lockedWrites(): Array<LockedWriteAt> {
		return [...this.#currentModules()].flatMap((module) => {
			const { lockedWrites: writes } = isNode(module)
				? (module.outline ?? module.prior!)
				: module;
			return (writes ?? []).map((write) => ({ file: module.id, ...write }));
		});
	}

	#finish(mode: BuildMode, product: PublishedProduct): BuildOutcome {
		const { trace, store } = this.#c;
		if (this.#c.options.listFamilies) this.#listFamilies();
		const unlinked = this.#unlinkedLocales();
		if (unlinked.length > 0) trace.details.unlinkedLocales = unlinked;
		const lockedWrites = this.#lockedWrites();
		if (lockedWrites.length > 0) trace.details.lockedWrites = lockedWrites;
		// Copied after the listing, so they cover every store read of the build.
		trace.applyStoreCounters(store, trace.counters);
		trace.details.mode = mode;
		trace.details.storeCounters = { ...store.counters };
		trace.details.resolutionWork = { ...this.#observer.work };
		return { mode, product, trace };
	}

	/** Lists every family of the product in the trace, reading the records of reused modules. */
	#listFamilies(): void {
		const { trace } = this.#c;
		// A build that published nothing new has no order and lists nothing.
		if (this.#order === undefined) return;
		for (const module of this.#modules()) {
			const families: ReadonlyArray<{
				state: FamilyState;
				fresh: boolean;
				action?: "reused-product" | "reused-record";
			}> = isNode(module)
				? (module.families ?? this.#currentFamilies(module.prior!, "reused-product"))
				: this.#currentFamilies(module, "reused-product");
			for (const family of families) {
				const output = isNode(module) ? module.emitted.get(family.state.name) : undefined;
				const record = family.state.output;
				trace.families.push({
					id: `${module.id}#${family.state.name}`,
					kind: record.kind,
					symbol: record.symbol,
					action: family.fresh ? "emitted" : (family.action ?? "reused-record"),
					...(family.fresh && output ? { worker: output.worker } : {}),
					object: record.object,
					segment: record.segment,
					offset: record.offset,
					objectSize: record.objectSize,
					...(record.kind === "native"
						? { text: record.text, textSize: record.textSize }
						: {}),
				});
			}
		}
	}

	/** The families of a module carried over from the previous head, read back from its record. */
	#currentFamilies(
		prior: HeadModule,
		action: "reused-product" | "reused-record",
	): Array<{ state: FamilyState; fresh: boolean; action: typeof action }> {
		const record = this.#readHeadRecord(prior);
		const current = record && linkedFamilies(record, prior);
		return (current ?? []).map((state) => ({ state, fresh: false, action }));
	}
}

/**
 * `inputs` is what the code takes from the rest of the program, which can change while the
 * body stays the same.
 */
function familyRecordKey(
	compiler: string,
	node: { id: string; role: ModuleRole },
	summary: FamilySummary,
	inputs: string,
	output: OutputRequest,
): string {
	return recordKey(
		compiler,
		"family",
		node.id,
		node.role,
		summary.name,
		summary.body,
		inputs,
		output,
	);
}

/**
 * The families a head module linked, found in its record by symbol, or undefined
 * when the record no longer holds exactly the bucket's members.
 */
function linkedFamilies(
	record: ModuleRecord,
	prior: HeadModule,
): Array<FamilyState> | undefined {
	const bySymbol = new Map<string, FamilyState>();
	for (const family of [...record.families].reverse())
		bySymbol.set(family.output.symbol, family);
	const current: Array<FamilyState> = [];
	for (const symbol of prior.symbols) {
		const family = bySymbol.get(symbol);
		if (family === undefined) return undefined;
		current.push(family);
	}
	const origins = originsOf(record.outline);
	const members = membersDigest(
		current.map((family) => ({
			object: family.output.object,
			origin: origins.get(family.name)!,
		})),
	);
	return members === prior.bucket.members ? current : undefined;
}

/**
 * Whether the previous head has the module as this build places it, from the same text. Its
 * record is then the one that head linked.
 */
function placedAlike({ prior, digest, reachedEarly, unreached }: Node): boolean {
	return (
		prior !== undefined &&
		prior.digest === digest &&
		(prior.reachedEarly === true) === reachedEarly &&
		sameList(prior.unreached ?? [], unreached ?? [])
	);
}

/** The links of a module with what the build itself knows of it. */
function nodeLinks({ role, path: file }: Node, links: ModuleLinks): ModuleLinks {
	const sourceBuiltin = sourceBuiltins.get(file);
	return { ...links, role, ...(sourceBuiltin === undefined ? {} : { sourceBuiltin }) };
}

/** A module of a head as the graph reads it. */
function headLinks(
	{ id, traits, role, commonJS, path: file, imports, exports }: HeadModule,
	{ modules }: Mentions,
): GraphLinks {
	const sourceBuiltin = sourceBuiltins.get(file);
	const reach = own(modules, id);
	return {
		...traits,
		role,
		imports,
		exports,
		...(commonJS ? { commonJS } : {}),
		...(reach === undefined ? {} : { reach }),
		...(sourceBuiltin === undefined ? {} : { sourceBuiltin }),
	};
}

/** What a module is placed with according to the head that has it. */
function headFacts({
	reachedEarly,
	unreached,
}: Pick<Node, "reachedEarly" | "unreached">): ModuleGraphFacts {
	return { reachedEarly, ...(unreached === undefined ? {} : { unreached }) };
}

function moduleKey(
	compiler: string,
	node: {
		id: string;
		path: string;
		role: ModuleRole;
		digest: string;
		commonJSExports?: ReadonlyArray<string>;
		requestAliases?: RequestAliases;
		script?: string;
		reachedEarly?: boolean;
		unreached?: ReadonlyArray<number> | undefined;
	},
): string {
	const sourceBuiltin = sourceBuiltins.get(node.path);
	return recordKey(
		compiler,
		"module",
		4,
		node.id,
		node.role,
		node.digest,
		...(node.commonJSExports ? ["commonjs", JSON.stringify(node.commonJSExports)] : []),
		...(node.script ? [node.script] : []),
		...(node.reachedEarly ? ["reached early"] : []),
		...(node.unreached?.length ? [{ unreached: node.unreached }] : []),
		...(node.requestAliases ? [{ aliases: node.requestAliases }] : []),
		...(sourceBuiltin === undefined ? [] : [sourceBuiltin]),
	);
}

/**
 * What the store has the parsed bodies of a module's revision under. The key of its record has
 * more in it, some of which only the parse tells. What isn't here is compared by the parser.
 */
function bodiesKey(
	compiler: string,
	{ id, digest }: { readonly id: string; readonly digest: string },
): string {
	return recordKey(compiler, "bodies", 2, id, digest);
}

/** The digest of a bucket's members: each object, with the origin a link stamps into it. */
function membersDigest(
	members: ReadonlyArray<{ readonly object: string; readonly origin: SourceOrigin }>,
): string {
	return sha256(
		members
			.map(({ object, origin }) => `${object} ${origin.line}:${origin.column}`)
			.join("\n"),
	);
}

function originsOf(outline: ModuleOutline): Map<string, SourceOrigin> {
	return new Map(outline.families.map((family) => [family.name, family.origin]));
}

function sameOrigin(left: SourceOrigin, right: SourceOrigin): boolean {
	return left.line === right.line && left.column === right.column;
}

function toRecord(output: FamilyOutput): FamilyRecord {
	const { worker: _worker, name: _name, inputs: _inputs, ...record } = output;
	return record;
}

/** A use that selects an installer, as `file:line:column function: kind of use`. */
function useText(
	outline: ModuleOutline | undefined,
	module: string,
	family: string,
	at: UseAt | undefined,
	name: LanguageMember,
): string {
	const origin = outline && viewOf(outline).families.get(family)?.origin;
	const spelled = name === null ? "a computed name" : `\`${name}\``;
	const [row, column, why] = at ?? [];
	const place =
		origin === undefined || row === undefined || column === undefined
			? module
			: `${module}:${origin.line + row}:${row === 0 ? origin.column + column - 1 : column}`;
	return `${place} ${family}: ${spelled}${why ? `, ${why}` : ""}`;
}

/** A module of the link order: this build's node, or the previous head's entry for one it never touched. */
type Linked = Node | HeadModule;

function isNode(module: Linked): module is Node {
	return "source" in module;
}

function own<V>(record: Readonly<Record<string, V>>, key: string): V | undefined {
	return Object.hasOwn(record, key) ? record[key] : undefined;
}

function headEntry(head: ProductHead, id: string): HeadModule | undefined {
	const position = own(head.index.positions, id);
	return position === undefined ? undefined : head.modules[position];
}

/** Whether an import can reach `createPool`, whose workers start with a module of their own. */
function requestsPool(
	record: Pick<ImportRecord, "specifier" | "namespace" | "names">,
	exports: ModuleLinks["exports"],
): boolean {
	return (
		record.specifier === WORKERS_MODULE &&
		(record.namespace === true ||
			record.names.includes("createPool") ||
			exports.some(
				({ interface: binding }) =>
					binding.kind === "star" && binding.specifier === WORKERS_MODULE,
			))
	);
}

/** The names that importers of a CommonJS module can use, as discovery found them. */
function commonJSNames({ exports }: HeadModule): Array<string> {
	return exports.map(({ name }) => name).filter(isCommonJSNamedExport);
}

/** What the previous head has of the names of a CommonJS module, for one that it still links. */
function priorNames(prior: HeadModule): CommonJSExports & Pick<HeadModule, "discovery"> {
	const { reexports = [], discovery } = prior;
	return {
		commonJSExports: commonJSNames(prior),
		reexports,
		...(discovery === undefined ? {} : { discovery }),
	};
}

/** The links of a module, with what only its outline has once it is placed. */
type PlacedLinks = ModuleLinks & Partial<Omit<ModuleOutline, keyof ModuleLinks>>;

/**
 * Every fact of an outline counts unless it is left out here, so that one added to outlines
 * can't change with an edit and go unnoticed. Left out are the facts with a field of their
 * own in `HeadModule`, and the number of cells, which only the module's own code uses.
 */
function traitsOf({
	id: _id,
	role: _role,
	commonJS: _commonJS,
	commonJSGuard: _guard,
	commonJSEnums: _enums,
	imports,
	exports,
	constants: _constants,
	objects: _objects,
	families: _families,
	importMetaSpecifiers: _queries,
	lockedWrites: _writes,
	moduleCells: _cells,
	reach: _reach,
	unreached: _unreached,
	workerRequests,
	...traits
}: PlacedLinks) {
	return {
		...traits,
		...(imports.some((record) => requestsPool(record, exports))
			? { pool: true as const }
			: {}),
		...(workerRequests && {
			workerRequests: workerRequests.map(
				({ line: _line, column: _column, ...request }) => request,
			),
		}),
	};
}

function factsOf(
	outline: ModuleOutline,
): Pick<HeadModule, "traits" | "queries" | "lockedWrites"> {
	const { families, importMetaSpecifiers, lockedWrites } = outline;
	return {
		traits: traitsOf(outline),
		...(importMetaSpecifiers && families.some((family) => family.importMeta)
			? { queries: importMetaSpecifiers }
			: {}),
		...(lockedWrites === undefined ? {} : { lockedWrites }),
	};
}

function programTraits(modules: ReadonlyArray<HeadModule>): ProgramTraits {
	const byId = new Map(modules.map((module) => [module.id, module]));
	const scope: LaunchScope<ImportUse> = {
		target: (_, { module }) => module,
		moduleOf: (id) => byId.get(id),
	};
	const launched = modules.map(
		({ id, role, imports, traits }): LaunchedModule<ImportUse> => ({
			...traits,
			id,
			role,
			imports,
		}),
	);
	const namespaces = launched.some((module) =>
		namespaceRequests(scope, module).some(
			// A thread's entry has its namespace filled as well, which `workers` tells.
			(request) => request.module !== module.id || !startsThread(module.role),
		),
	);
	return {
		...(namespaces ? { namespaces } : {}),
		...(launched.some((module) => needsModuleRecords(scope, module))
			? { records: true }
			: {}),
		...(launched.some(({ computedImports }) => computedImports)
			? { computedImports: true }
			: {}),
		...(modules.some(({ imports }) => imports.some((record) => record.dynamic))
			? { dynamic: true }
			: {}),
	};
}

/** Whether two revisions of a module ask for the same modules, in the same way and order. */
function sameRequests(
	left: ReadonlyArray<ImportUse>,
	right: ReadonlyArray<ImportUse>,
): boolean {
	const requests = (imports: ReadonlyArray<ImportUse>) =>
		JSON.stringify(
			imports.map(
				({ names: _names, members: _members, methods: _methods, ...request }) => request,
			),
		);
	return requests(left) === requests(right);
}

/** Whether modules are alike in what they can load or start besides their requests. */
function startsAlike(left: ModuleTraits, right: ModuleTraits): boolean {
	const told = ({ topLevelAwait: _awaits, ...traits }: ModuleTraits) =>
		JSON.stringify(
			Object.entries(traits)
				.filter(([, value]) => value !== undefined)
				.sort(([a], [b]) => (a < b ? -1 : 1)),
		);
	return told(left) === told(right);
}

/** Whether a module of a head was placed with these facts. */
function isPlacedWith(
	{ reachedEarly, unreached = [] }: Pick<HeadModule, "reachedEarly" | "unreached">,
	facts: ModuleGraphFacts,
): boolean {
	return (
		(reachedEarly === true) === facts.reachedEarly &&
		sameList(unreached, facts.unreached ?? [])
	);
}

/** The modules that edges lead to, but for those that only name a file. */
function edgeTargets(edges: ReadonlyArray<ImportEdge>): Array<string> {
	return edges.flatMap(({ module, resolveOnly }) =>
		resolveOnly || module === undefined ? [] : [module],
	);
}

const WORKER_EDGE = "\0worker:";
const POOL_EDGE = `${WORKER_EDGE}pool`;
const POOL_MODULE = libraryModule("workers/pool-worker.ts");

/** The modules of a node's edges that threads start with at a URL. */
function startedModules(edges: ReadonlyArray<ImportEdge>): Array<string> {
	return edges.flatMap(({ specifier, module }) =>
		specifier.startsWith(WORKER_EDGE) && specifier !== POOL_EDGE ? [module!] : [],
	);
}

/** The modules that the requests of a module of a head lead to, in the order of `Node.imports`. */
function requestTargets({ imports, exports }: HeadModule): Array<string> {
	return imports.flatMap((use) => [
		...edgeTargets([use]),
		...(!use.resolveOnly && requestsPool(use, exports) ? [POOL_MODULE] : []),
	]);
}

/** The exports and requests of the modules of a head, for whatever resolves something in it. */
function headScope(head: ProductHead) {
	return {
		exportsOf: (id: string) => headEntry(head, id)?.exports,
		resolve: (importer: string, specifier: string, resolveOnly?: true) =>
			headEntry(head, importer)?.imports.find(
				(use) => use.specifier === specifier && use.resolveOnly === resolveOnly,
			)?.module,
	};
}

/**
 * Module ids depth first from the entry, each after the modules it leads to, in the order
 * its source names them.
 */
function linkOrder(
	entry: string,
	targetsOf: (id: string) => ReadonlyArray<string>,
	trace: Trace,
): Array<string> {
	const order: Array<string> = [];
	const visited = new Set([entry]);
	// Iterative, because an import chain can be as long as the program.
	const stack = [{ id: entry, targets: targetsOf(entry), next: 0 }];
	while (stack.length > 0) {
		trace.count("linkOrderSteps");
		const top = stack.at(-1)!;
		if (top.next === top.targets.length) {
			order.push(top.id);
			trace.count("linkOrderEntries");
			stack.pop();
			continue;
		}
		const id = top.targets[top.next++]!;
		if (visited.has(id)) continue;
		visited.add(id);
		stack.push({ id, targets: targetsOf(id), next: 0 });
	}
	return order;
}

/**
 * What an edit changed of which modules threads start with, or of what code can load by a
 * name it computes. A URL only names a module of a thread in a program that starts any.
 */
function threadChange(
	before: ReadonlyArray<HeadModule>,
	after: ReadonlyArray<HeadModule>,
): string | undefined {
	const [had, has] = [before, after].map(
		(modules) => new Set(modules.map(({ id }) => id)),
	);
	const moved = [
		...before.filter(({ id }) => !has!.has(id)),
		...after.filter(({ id }) => !had!.has(id)),
	].find(
		({ traits }) =>
			traits.workerRequests ??
			traits.nodeWorkers ??
			traits.pool ??
			traits.computedImports ??
			traits.computedDefer,
	);
	if (moved !== undefined)
		return `${moved.id} can start threads or load any module, and entered or left the graph`;
	const [started, starts] = [before, after].map((modules) => modules.some(startsThreads));
	return started !== starts &&
		after.some(({ traits }) => traits.workerRequests !== undefined)
		? `the program ${starts ? "starts threads now" : "no longer starts threads"}`
		: undefined;
}

/** The modules that a thread starts with, by id. */
function startedByThreads(modules: ReadonlyArray<HeadModule>): Array<string> {
	return modules.filter(({ role }) => startsThread(role)).map(({ id }) => id);
}

function startsThreads({ imports, traits }: HeadModule): boolean {
	return (
		traits.nodeWorkers === true ||
		imports.some(({ specifier }) => specifier === WORKERS_MODULE)
	);
}

/** What each module of a head asked, by its id. */
function askedByAll({ modules, index }: ProductHead, trace: Trace): Map<string, Askers> {
	trace.count("indexRebuilds");
	const asked = new Map<string, Record<string, Record<ReadKey, ReadonlyArray<number>>>>();
	for (const [id, groups] of Object.entries(index.readers))
		for (const [by, questions] of groups)
			for (const position of by) {
				const reader = modules[position]!.id;
				let keys = asked.get(reader);
				if (keys === undefined) asked.set(reader, (keys = {}));
				const about = (keys[id] ??= {});
				for (const key of questions) about[key] = by;
			}
	return asked;
}

function installerUsesWithout(
	uses: InstallerUseCounts,
	removed: ReadonlyArray<HeadModule>,
): InstallerUseCounts {
	const counts = { ...uses };
	for (const module of removed) countInstallerUses(counts, module, -1);
	return counts;
}

/** The constants of a head that another `evaluation` puts on the other side of one they read. */
function reorderedConstants(
	{ modules, index }: ProductHead,
	evaluation: ReadonlyMap<string, number>,
): Array<string> {
	const order = index.evaluation ?? modules.map((_, position) => position);
	const before = new Map(order.map((position, at) => [modules[position]!.id, at]));
	const isAfter = (places: ReadonlyMap<string, number>, id: string, other: string) =>
		(places.get(id) ?? -1) > (places.get(other) ?? Infinity);
	return modules.flatMap(({ id, constants }) =>
		constants.flatMap(({ name, dependencies }) =>
			dependencies.some((binding) => {
				const other = bindingModule(binding);
				return (
					other !== id && isAfter(before, id, other) !== isAfter(evaluation, id, other)
				);
			}) && evaluation.has(id)
				? [bindingKey(id, name)]
				: [],
		),
	);
}

/**
 * What an edit changed of a module that more than the readers of its answers rest on: the
 * roles of modules, or the inputs of the product. Only discovery follows those up.
 * Undefined when the graph can stay.
 */
function graphChange(
	{ traits: program, modules }: ProductHead,
	before: HeadModule,
	after: Pick<HeadModule, "traits" | "queries" | "exports">,
): string | undefined {
	const { id } = before;
	if (!startsAlike(before.traits, after.traits))
		return `what ${id} can load or start changed`;
	// The previous inputs stay those of the product, also the ones only this query read.
	if (
		before.queries !== undefined &&
		(after.queries === undefined ||
			before.queries.some((query) => !after.queries!.includes(query)))
	)
		return `${id} no longer resolves what it did`;
	if (sameExports(before.exports, after.exports)) return undefined;
	// What didn't link asked nothing in the head, so nothing tells whether it still doesn't.
	if (program.dynamic && modules.some(({ importError }) => importError !== undefined))
		return `exports of ${id} changed, and a module that failed to link can import them`;
	return undefined;
}

/** The modules of `head` that evaluate before its entry's body, in that order, then the entry. */
function startupOrder({ modules, index }: ProductHead): Array<string> {
	const last = modules.length - 1;
	const order = index.evaluation ?? modules.map((_, position) => position);
	return order.slice(0, order.indexOf(last) + 1).map((position) => modules[position]!.id);
}

/**
 * A module of a head as the entry's launcher and dynamic imports read it, without opening its
 * record unless they ask for its declarations. One that failed to load has nothing to start.
 */
function headOutline(
	{ id, role, traits, commonJS, imports, exports, importError }: HeadModule,
	recorded: () => ModuleOutline | undefined,
): ModuleOutline {
	const failed = importError !== undefined;
	const { workerRequests: _requests, ...rest } = traits;
	return {
		...rest,
		id,
		role,
		...(commonJS ? { commonJS } : {}),
		// They name no place in the source, which is all that the head leaves out of a request.
		imports: failed ? [] : (imports as ReadonlyArray<ImportRecord>),
		exports: failed ? [] : exports,
		get constants() {
			return recorded()?.constants ?? [];
		},
		get families() {
			return recorded()?.families ?? [];
		},
	};
}

/**
 * The committed head by path: its observations, and its resolutions under the path
 * each named and every link it followed, so an event for any of them finds what to
 * walk again.
 */
interface CommittedPaths {
	readonly index: HeadIndex["sources"];
	readonly resolved: ReadonlyArray<Resolution>;
	readonly observationPositions: ReadonlyMap<string, number>;
	readonly resolutions: ReadonlyMap<string, ReadonlyArray<Resolution>>;
}

function committedPaths(head: ProductHead): CommittedPaths {
	const resolutions = new Map<string, Array<Resolution>>();
	const add = (file: string, resolution: Resolution) => {
		const list = resolutions.get(file);
		if (list === undefined) resolutions.set(file, [resolution]);
		else if (list.at(-1) !== resolution) list.push(resolution);
	};
	for (const resolution of head.resolutions) {
		add(resolution.path, resolution);
		for (const link of resolution.links) add(link.path, resolution);
		if (resolution.missing !== undefined) add(resolution.missing, resolution);
	}
	return {
		index: head.index.sources,
		resolved: head.resolutions,
		observationPositions: new Map(
			head.observations.map((entry, position) => [entry.path, position]),
		),
		resolutions,
	};
}

function createdRequirePath(
	importer: string,
	base: string | undefined,
): string | undefined {
	if (!base) return importer;
	if (base.startsWith(".")) return path.join(importer, base);
	try {
		const filename = base.startsWith("file:") ? fileURLToPath(base) : base;
		if (path.isAbsolute(filename))
			return filename.endsWith("/") ? path.join(filename, "noop.js") : filename;
	} catch {
		// The runtime reports an invalid createRequire argument when the call executes.
	}
	return undefined;
}

/** The id of the module that wraps the file with module id `file` as data of `type`. */
function dataModuleId(type: DataType, file: string): string {
	return `maligator:data:${type}:${file}`;
}

/** What the id of a module that wraps a data file names. */
function dataModule(id: string): { type: string; file: string } | undefined {
	const match = /^maligator:data:(json|text|bytes):([^]*)$/u.exec(id);
	return match === null ? undefined : { type: match[1]!, file: match[2]! };
}

/** The id of the module at the real path `file`; see graph.ts. */
function moduleId(root: string, file: string): string {
	return path.relative(root, file).split(path.sep).join("/");
}

/**
 * Every module constant's fact, by binding: the facts this build solved or removed,
 * over the previous head's, so an edit copies none of the program's facts.
 */
class Constants {
	readonly #base: ProductHead | undefined;
	/** Undefined for a constant this build removed. */
	readonly #solved = new Map<string, SolvedConstant | undefined>();
	/** The previous head's constants by name, for the modules looked up so far. */
	readonly #named = new Map<string, ReadonlyMap<string, SolvedConstant>>();

	constructor(base: ProductHead | undefined) {
		this.#base = base;
	}

	get(binding: string): SolvedConstant | undefined {
		if (this.#solved.has(binding)) return this.#solved.get(binding);
		if (this.#base === undefined) return undefined;
		const module = bindingModule(binding);
		const name = binding.slice(module.length + 1);
		let named = this.#named.get(module);
		if (named === undefined) {
			named = new Map(
				headEntry(this.#base, module)?.constants.map(
					({ name: constant, fact, dependencies }) => [constant, { fact, dependencies }],
				),
			);
			this.#named.set(module, named);
		}
		return named.get(name);
	}

	set(binding: string, solved: SolvedConstant): void {
		this.#solved.set(binding, solved);
	}

	delete(binding: string): void {
		this.#solved.set(binding, undefined);
	}
}

/**
 * A read-only map over a persisted record, so a lookup costs no copy of it. Iteration,
 * which no lookup needs, copies the record when asked.
 */
class RecordMap<V> implements ReadonlyMap<string, V> {
	readonly #record: Readonly<Record<string, V>>;

	constructor(record: Readonly<Record<string, V>>) {
		this.#record = record;
	}

	get size(): number {
		return Object.keys(this.#record).length;
	}

	get(key: string): V | undefined {
		return own(this.#record, key);
	}

	has(key: string): boolean {
		return Object.hasOwn(this.#record, key);
	}

	forEach(
		callback: (value: V, key: string, map: ReadonlyMap<string, V>) => void,
		thisArg?: unknown,
	): void {
		for (const [key, value] of Object.entries(this.#record))
			callback.call(thisArg, value, key, this);
	}

	entries() {
		return this.#copy().entries();
	}

	keys() {
		return this.#copy().keys();
	}

	values() {
		return this.#copy().values();
	}

	[Symbol.iterator]() {
		return this.#copy()[Symbol.iterator]();
	}

	#copy(): Map<string, V> {
		return new Map(Object.entries(this.#record));
	}
}

function linkedManifestPaths(
	resolutions: ReadonlyArray<Resolution>,
): HeadIndex["linkedManifests"] {
	const manifests: Record<string, true> = {};
	for (const { path: file, real } of resolutions)
		if (real !== null && real !== file && file.endsWith(`${path.sep}package.json`))
			manifests[real] = true;
	return manifests;
}

/** The positions of the modules that asked each question about a module. */
type Questions = Map<ReadKey, Array<number>>;

function addAsker(questions: Questions, key: ReadKey, position: number): void {
	const by = questions.get(key);
	if (by === undefined) questions.set(key, [position]);
	else by.push(position);
}

function questionsOf(asked: ReadonlyArray<AskedAlike>): Questions {
	return new Map(
		asked.flatMap(([by, keys]) => keys.map((key) => [key, [...by]] as const)),
	);
}

/** The inverse of `questionsOf`, in an order that doesn't depend on how they were asked. */
function askedAlike(questions: Questions): ReadonlyArray<AskedAlike> {
	const groups = new Map<string, readonly [Array<number>, Array<ReadKey>]>();
	for (const key of [...questions.keys()].sort()) {
		const by = questions.get(key)!.sort((left, right) => left - right);
		const name = by.join();
		const group = groups.get(name);
		if (group === undefined) groups.set(name, [by, [key]]);
		else group[1].push(key);
	}
	return [...groups.values()];
}

/**
 * Indexes the modules of a graph and what each `asked`, both in link order. Keys are
 * module ids, which end in a module extension, and bindings, which hold a `#`, so none
 * names an inherited property; reads still go through `own`.
 */
function graphIndex(
	modules: ReadonlyArray<HeadModule>,
	asked: ReadonlyArray<Askers>,
	resolutions: ReadonlyArray<Resolution>,
	order: ReadonlyMap<string, number> | undefined,
	trace: Trace,
): HeadIndex {
	const positions: Record<string, number> = {};
	const sources: Record<string, Array<number>> = {};
	const readers = new Map<string, Questions>();
	const constantReaders: Record<string, Array<string>> = {};
	const reexporters: Record<string, Array<number>> = {};
	modules.forEach((module, position) => {
		positions[module.id] = position;
		(sources[module.path] ??= []).push(position);
		for (const [id, keys] of Object.entries(asked[position]!)) {
			let questions = readers.get(id);
			if (questions === undefined) readers.set(id, (questions = new Map()));
			for (const key of Object.keys(keys)) addAsker(questions, key, position);
		}
		for (const id of module.reexports ?? []) (reexporters[id] ??= []).push(position);
		for (const [dependency, reader] of constantEdges(module))
			(constantReaders[dependency] ??= []).push(reader);
	});
	for (const list of Object.values(constantReaders)) list.sort();
	// A module that a thread starts with fails the build like the entry does.
	const pending = modules.filter(({ role }) => isEntryRole(role) || startsThread(role));
	const reached = new Set(pending.map(({ id }) => id));
	while (pending.length > 0) {
		const module = pending.pop()!;
		trace.count("reachabilitySteps", module.imports.length);
		for (const use of module.imports) {
			if (
				use.dynamicOnly ||
				use.resolveOnly ||
				use.module === undefined ||
				reached.has(use.module)
			)
				continue;
			reached.add(use.module);
			pending.push(modules[positions[use.module]!]!);
		}
	}
	const dynamicOnly: Record<string, true> = {};
	for (const { id } of modules) if (!reached.has(id)) dynamicOnly[id] = true;
	const evaluation: Array<number> = [];
	for (const [id, at] of order ?? []) evaluation[at] = positions[id]!;
	return {
		positions,
		sources,
		linkedManifests: linkedManifestPaths(resolutions),
		readers: Object.fromEntries(
			[...readers].map(([id, questions]) => [id, askedAlike(questions)]),
		),
		constantReaders,
		dynamicOnly,
		reexporters,
		...(evaluation.every((position, at) => position === at) ? {} : { evaluation }),
	};
}

/** An entry of a head that a build made again. */
interface ReplacedModule {
	readonly before: HeadModule;
	readonly after: HeadModule;
	/** Undefined for a module that this build didn't resolve. */
	readonly asked: { readonly before: Askers; readonly after: Askers } | undefined;
}

/**
 * The index after `replaced` changed their entries without changing their positions
 * or imports: the lists of the questions and constant dependencies that differ are
 * replaced, and every other list, like the positions, is shared.
 */
function updatedIndex(
	index: HeadIndex,
	replaced: ReadonlyArray<ReplacedModule>,
	trace: Trace,
): { readonly index: HeadIndex; readonly edited: EditedLists } {
	const questions = new Map<string, Questions>();
	const constantReaders = new Map<string, Array<string>>();
	for (const { before, after, asked } of replaced) {
		const position = index.positions[after.id]!;
		for (const id of Object.keys({ ...asked?.before, ...asked?.after })) {
			const [had, has] = [own(asked!.before, id) ?? {}, own(asked!.after, id) ?? {}];
			if (sameList(Object.keys(had), Object.keys(has))) continue;
			const lists = questions.get(id) ?? questionsOf(own(index.readers, id) ?? []);
			questions.set(id, lists);
			for (const key of Object.keys(has))
				if (own(had, key) === undefined) addAsker(lists, key, position);
			for (const key of Object.keys(had)) {
				if (own(has, key) !== undefined) continue;
				const by = (lists.get(key) ?? []).filter((other) => other !== position);
				if (by.length === 0) lists.delete(key);
				else lists.set(key, by);
			}
		}
		editLists(
			index.constantReaders,
			constantReaders,
			constantEdges(before),
			constantEdges(after),
		);
	}
	for (const list of constantReaders.values()) list.sort();
	const readers = new Map([...questions].map(([id, lists]) => [id, askedAlike(lists)]));
	trace.count("indexUpdates", readers.size + constantReaders.size);
	return {
		index: withEditedLists(index, readers, constantReaders),
		edited: { readers, constantReaders },
	};
}

/** What the module at a position asked, which takes a walk over every question of a head. */
function askedAt({ readers }: HeadIndex, position: number, trace: Trace): Askers {
	trace.count("indexRebuilds");
	const asked: Record<string, Record<ReadKey, ReadonlyArray<number>>> = {};
	for (const [id, groups] of Object.entries(readers))
		for (const [by, questions] of groups)
			if (by.includes(position))
				for (const key of questions) (asked[id] ??= {})[key] = by;
	return asked;
}

type Lists<T> = Readonly<Record<string, ReadonlyArray<T>>>;

/** The lists of an index that an edit reached, by module id and by binding. */
interface EditedLists {
	readonly readers: ReadonlyMap<string, unknown>;
	readonly constantReaders: ReadonlyMap<string, unknown>;
}

function withEditedLists(
	index: HeadIndex,
	readers: ReadonlyMap<string, ReadonlyArray<AskedAlike>>,
	constantReaders: ReadonlyMap<string, ReadonlyArray<string>>,
): HeadIndex {
	return {
		...index,
		readers: withLists(index.readers, readers),
		constantReaders: withLists(index.constantReaders, constantReaders),
	};
}

/**
 * What a rediscovered graph changes in the base of the previous head. Returns
 * undefined when its shape or the paths it resolved cannot be represented by edits.
 */
function graphChanges(
	{ base }: StoredGraph,
	graph: HeadGraph,
	trace: Trace,
): GraphChanges | undefined {
	const { observations, resolutions } = base;
	trace.count("graphChangeVisits", base.modules.length + graph.modules.length);
	if (!sameShape(base, graph)) return undefined;
	const nextObservations = graph.observations;
	const touched = (name: keyof EditedLists) =>
		new Set([...Object.keys(base.index[name]), ...Object.keys(graph.index[name])]);
	if (
		nextObservations.length !== observations.length ||
		nextObservations.some(({ path }, at) => {
			trace.count("graphChangeVisits");
			return path !== observations[at]!.path;
		}) ||
		graph.resolutions.length !== resolutions.length ||
		graph.resolutions.some((entry, at) => {
			trace.count("graphChangeVisits");
			return (
				entry.path !== resolutions[at]!.path || !sameResolution(entry, resolutions[at]!)
			);
		})
	)
		return undefined;
	trace.count("graphChangeVisits", graph.modules.length + nextObservations.length);
	return {
		// An unchanged entry is the base's own object, unless a build made it again.
		modules: replacements(
			base.modules,
			graph.modules,
			(left, right) => left === right || JSON.stringify(left) === JSON.stringify(right),
		),
		observations: replacements(
			observations,
			nextObservations,
			(left, right) => left.digest === right.digest,
		),
		readers: changedLists(base.index.readers, graph.index.readers, touched("readers")),
		constantReaders: changedLists(
			base.index.constantReaders,
			graph.index.constantReaders,
			touched("constantReaders"),
		),
	};
}

interface GraphEdits {
	readonly modules: Replacements<HeadModule>;
	readonly observations: Replacements<Observation>;
	readonly lists: EditedLists;
}

function editedGraphChanges(
	{ base, changes: earlier }: StoredGraph,
	index: HeadIndex,
	edited: GraphEdits,
	trace: Trace,
): GraphChanges {
	function update<T>(
		original: ReadonlyArray<T>,
		saved: Replacements<T> | undefined,
		edits: Replacements<T>,
		same: (left: T, right: T) => boolean,
	): Replacements<T> {
		if (edits.length === 0) return saved ?? [];
		const changes = new Map(saved);
		trace.count("graphChangeVisits", edits.length);
		for (const [position, entry] of edits) {
			if (same(original[position]!, entry)) changes.delete(position);
			else changes.set(position, entry);
		}
		return [...changes].sort(([left], [right]) => left - right);
	}
	const touched = (name: keyof EditedLists) =>
		new Set([...Object.keys(earlier?.[name] ?? {}), ...edited.lists[name].keys()]);
	return {
		modules: update(
			base.modules,
			earlier?.modules,
			edited.modules,
			(left, right) => JSON.stringify(left) === JSON.stringify(right),
		),
		observations: update(
			base.observations,
			earlier?.observations,
			edited.observations,
			(left, right) => left.digest === right.digest,
		),
		readers: changedLists(base.index.readers, index.readers, touched("readers")),
		constantReaders: changedLists(
			base.index.constantReaders,
			index.constantReaders,
			touched("constantReaders"),
		),
	};
}

/** Whether two graphs agree in all that `GraphChanges` has no form for but their paths. */
function sameShape(left: HeadGraph, right: HeadGraph): boolean {
	const shape = ({ modules, index, workers }: HeadGraph) =>
		JSON.stringify([
			modules.map(({ id, path }) => [id, path]),
			index.dynamicOnly,
			index.reexporters,
			index.evaluation,
			workers,
		]);
	return shape(left) === shape(right);
}

/** The entries of `after` that differ from the one at their position in `before`. */
function replacements<T>(
	before: ReadonlyArray<T>,
	after: ReadonlyArray<T>,
	same: (left: T, right: T) => boolean,
): Replacements<T> {
	return after.flatMap((entry, position) =>
		same(before[position]!, entry) ? [] : [[position, entry] as const],
	);
}

function withReplacements<T>(
	entries: ReadonlyArray<T>,
	replaced: Replacements<T>,
): ReadonlyArray<T> {
	if (replaced.length === 0) return entries;
	const merged = entries.slice();
	for (const [position, entry] of replaced) merged[position] = entry;
	return merged;
}

function replacementsFit<T>(
	entries: ReadonlyArray<T>,
	replaced: Replacements<T>,
	name: (entry: T) => string,
): boolean {
	return replaced.every(([position, entry]) => {
		const before = entries[position];
		return before !== undefined && name(before) === name(entry);
	});
}

/** The lists under `keys` that differ between two indexes, empty for one that is gone. */
function changedLists<T>(
	before: Lists<T>,
	after: Lists<T>,
	keys: Iterable<string>,
): Record<string, ReadonlyArray<T>> {
	const changed: Record<string, ReadonlyArray<T>> = {};
	for (const key of keys) {
		const list = own(after, key) ?? [];
		if (JSON.stringify(own(before, key) ?? []) !== JSON.stringify(list))
			changed[key] = list;
	}
	return changed;
}

/** The head that a product record and its base make, or undefined when they don't fit. */
function composedHead(
	{ schema: _schema, graph: _graph, changes, ...fields }: ProductRecord,
	{ schema: _baseSchema, ...base }: GraphBase,
): ProductHead | undefined {
	if (changes === undefined) return { ...fields, ...base };
	let modules: ReadonlyArray<HeadModule> | undefined;
	let observations: ReadonlyArray<Observation> | undefined;
	const { readers, constantReaders } = base.index;
	const removes = <T>(lists: Lists<T>, changed: Lists<T>) =>
		Object.entries(changed).every(
			([key, list]) => list.length > 0 || own(lists, key) !== undefined,
		);
	if (
		!replacementsFit(base.modules, changes.modules, ({ id }) => id) ||
		!replacementsFit(base.observations, changes.observations, ({ path }) => path) ||
		!removes(readers, changes.readers) ||
		!removes(constantReaders, changes.constantReaders) ||
		Object.values(changes.readers).some((list) =>
			list.some(([by]) => by.some((position) => base.modules[position] === undefined)),
		)
	)
		return undefined;
	return {
		...fields,
		...base,
		get observations() {
			return (observations ??= withReplacements(base.observations, changes.observations));
		},
		get modules() {
			return (modules ??= withReplacements(base.modules, changes.modules));
		},
		index: withEditedLists(
			base.index,
			new Map(Object.entries(changes.readers)),
			new Map(Object.entries(changes.constantReaders)),
		),
	};
}

/** For each constant of a module, the constants its initializer reads, as (read, reader) pairs. */
function constantEdges(module: HeadModule): Array<[string, string]> {
	return module.constants.flatMap((constant) =>
		constant.dependencies.map((dependency): [string, string] => [
			dependency,
			bindingKey(module.id, constant.name),
		]),
	);
}

/**
 * Copies into `edited` the lists of `lists` that the change from the edges `before` to
 * the edges `after` touches, and applies the change to them.
 */
function editLists<T extends string | number>(
	lists: Lists<T>,
	edited: Map<string, Array<T>>,
	before: ReadonlyArray<readonly [string, T]>,
	after: ReadonlyArray<readonly [string, T]>,
): void {
	const edge = ([key, value]: readonly [string, T]) => `${key}\n${value}`;
	const had = new Set(before.map(edge));
	const has = new Set(after.map(edge));
	const list = (key: string) => {
		let found = edited.get(key);
		if (found === undefined) {
			found = [...(own(lists, key) ?? [])];
			edited.set(key, found);
		}
		return found;
	};
	for (const entry of before) {
		if (has.has(edge(entry))) continue;
		const from = list(entry[0]);
		const at = from.indexOf(entry[1]);
		if (at !== -1) from.splice(at, 1);
	}
	for (const entry of after) if (!had.has(edge(entry))) list(entry[0]).push(entry[1]);
}

/** `lists` with the `edited` lists in place; the same object when none was edited. */
function withLists<T>(
	lists: Lists<T>,
	edited: ReadonlyMap<string, ReadonlyArray<T>>,
): Lists<T> {
	if (edited.size === 0) return lists;
	const merged: Record<string, ReadonlyArray<T>> = { ...lists };
	for (const [key, list] of edited) {
		if (list.length === 0) delete merged[key];
		else merged[key] = list;
	}
	return merged;
}

/**
 * Whether two revisions of a module export the same names, each with the interface that an
 * importer compiles against. A constant's value is a fact of its own, which reopens its
 * readers when it changes, so a changed definition alone counts here only when it changes
 * the kind.
 */
function sameExports(
	before: ModuleOutline["exports"],
	after: ModuleOutline["exports"],
): boolean {
	const shapes = (exports: ModuleOutline["exports"]) =>
		exports.map((entry) => JSON.stringify([entry.name, exportShape(entry)])).sort();
	return sameList(shapes(before), shapes(after));
}

function hasComplexExports(exports: ModuleOutline["exports"]): boolean {
	return exports.some(
		({ interface: entry }) =>
			entry.kind === "reexport" ||
			entry.kind === "star" ||
			entry.kind === "namespace" ||
			entry.kind === "host",
	);
}

/** What an edit changed of the answers that the modules of a head got from each other. */
class ChangedAnswers {
	readonly #head: ProductHead;
	readonly #trace: Trace;
	/** Who asked what of a module, by its id, for the modules that answer differently. */
	readonly #questions = new Map<string, Questions>();
	/** By module id, the questions it asked whose answer changed, with the module they are about. */
	readonly #got = new Map<
		string,
		Array<{ readonly id: string; readonly key: ReadKey }>
	>();

	constructor(head: ProductHead, trace: Trace) {
		this.#head = head;
		this.#trace = trace;
	}

	/** Takes in the new source of a module. Returns who asked for what it answers differently. */
	answered(id: string, before: ModuleOutline, after: ModuleOutline) {
		const asked = this.#askedOf(id);
		if (asked.size === 0) return [];
		const { changed, checked, names } = changedAnswers(
			before,
			after,
			asked,
			this.#trace.programWork,
		);
		this.#trace.count("nameChecks", names);
		this.#trace.count("answerChecks", checked);
		return changed.flatMap((key) =>
			this.#readersOf(id, key).map((reader) => ({ id: reader, key })),
		);
	}

	/** Takes in a constant whose fact changed or that is gone, and returns who asked for it. */
	solved(binding: string): Array<string> {
		const id = bindingModule(binding);
		return this.#readersOf(id, constantKey(binding.slice(id.length + 1)));
	}

	/** Takes in that the program may change a constant object now, or no longer can. */
	objectChanged(id: string, name: string): Array<string> {
		return this.#readersOf(id, changesKey(name));
	}

	/** Takes in that other modules store a function under a member name than before. */
	stored(name: string): Array<string> {
		return this.#readersOf(memberId(name), Question.storing);
	}

	/** Takes in that a module passes on others now, and returns who lets out its namespace. */
	holders(id: string): Array<string> {
		return this.#readersOf(id, changedByKey(EVERY_OBJECT));
	}

	/** The positions in `by`, what module `reader` asked, of who got an answer that changed. */
	askers(reader: string, by: Askers): Set<number> {
		const got = this.#got.get(reader) ?? [];
		this.#trace.count("readerChecks", got.length);
		return new Set(got.flatMap(({ id, key }) => own(own(by, id) ?? {}, key) ?? []));
	}

	#askedOf(id: string): Questions {
		let questions = this.#questions.get(id);
		if (questions === undefined) {
			questions = questionsOf(own(this.#head.index.readers, id) ?? []);
			this.#questions.set(id, questions);
		}
		return questions;
	}

	#readersOf(id: string, key: ReadKey): Array<string> {
		const positions = this.#askedOf(id).get(key) ?? [];
		this.#trace.count("readerChecks", positions.length);
		return positions.map((position) => {
			const reader = this.#head.modules[position]!.id;
			const got = this.#got.get(reader);
			if (got === undefined) this.#got.set(reader, [{ id, key }]);
			else got.push({ id, key });
			return reader;
		});
	}
}

/** The families of a module that a build keeps or decides again. */
interface KeptFamilies {
	readonly states: ReadonlyArray<FamilyState>;
	/** The positions to decide again, with `LINKS` for the imports. */
	readonly again: ReadonlySet<number>;
}

/** The questions of a module in an order that doesn't depend on how it was resolved. */
function askedOf(
	families: ReadonlyArray<{ readonly state: FamilyState }>,
	asked: ReadonlyMap<string, ReadonlyMap<ReadKey, ReadonlyArray<number>>>,
): Asked {
	const by: Askers = Object.fromEntries(
		[...asked.keys()].sort().map((id) => {
			const keys = asked.get(id)!;
			return [
				id,
				Object.fromEntries(
					[...keys.keys()]
						.sort()
						.map((key) => [key, [...keys.get(key)!].sort((left, right) => left - right)]),
				),
			];
		}),
	);
	const rests = [families.map(({ state }) => state.key), by];
	return {
		digest: sha256(JSON.stringify(rests)),
		families: families.length,
		by,
	};
}

/** What names the questions of a module, those of its previous head if this build asked none. */
function askedDigest({ asked, prior }: Node): Pick<HeadModule, "asked"> {
	const digest =
		asked === undefined
			? prior?.asked
			: Object.keys(asked.by).length === 0
				? undefined
				: asked.digest;
	return digest === undefined ? {} : { asked: digest };
}

function sameList<T>(left: ReadonlyArray<T>, right: ReadonlyArray<T>): boolean {
	return (
		left.length === right.length && left.every((value, index) => value === right[index])
	);
}

/**
 * Text a development link may fill, its reserve included: below the 128 MiB reach of
 * a BL, so no veneer is needed, with room for the estimate to fall short.
 */
const TEXT_LIMIT = 120 * 2 ** 20;
/** Free text a development link asks for, so growth across many edits patches. */
const RESERVE_BYTES = 4 * 2 ** 20;
/** Less free text than this would not last enough edits to be worth reserving. */
const RESERVE_GRANULE = 256 * 2 ** 10;
/** The runtime pack's text, until a development link has measured the program's. */
const PACK_TEXT_ALLOWANCE = 4 * 2 ** 20;

/**
 * Compile cost model. Calls, functions, conditions and loops all open a parenthesis, and
 * their number predicts the time of minified and formatted code alike, where a byte of the
 * one takes up to ten times as long as a byte of the other.
 */
function estimateCompileUs(source: Uint8Array): number {
	const { length } = source;
	let parentheses = 0;
	for (let index = 0; index < length; index++) if (source[index] === 0x28) parentheses++;
	return 100 * parentheses + length / 20;
}

/** How much of a module's compile time goes to parsing and binding it, about. */
const OPEN_SHARE = 0.2;

/** How much of a module's compile time goes to emitting its families, about. */
const EMIT_SHARE = 0.4;

/**
 * The archives whose recorded identity vouches for them. A later record may hold only
 * these: its own time would make it vouch for the others too.
 */
function trustedArchives({ identities }: StoredHead): Record<string, FileIdentity> {
	return Object.fromEntries(
		Object.entries(identities?.value.archives ?? {}).filter(
			([, { ctimeNs }]) => BigInt(ctimeNs) < identities!.writtenNs,
		),
	);
}

/**
 * Whether `file` is a regular file, not a link to one, that this user can execute.
 * A destination that is anything else is relinked, so a successful build always
 * leaves a runnable product.
 */
function isExecutableFile(file: string): boolean {
	try {
		if (!lstatSync(file).isFile()) return false;
		accessSync(file, constants.X_OK);
		return true;
	} catch {
		return false;
	}
}

/** `isExecutableFile` for an image, which a runner reads rather than the system executes. */
function isRegularFile(file: string): boolean {
	return lstatSync(file, { throwIfNoEntry: false })?.isFile() ?? false;
}

function frozenDataSource(value: PlatformData): string {
	if (value === null || typeof value !== "object") return JSON.stringify(value);
	if (Array.isArray(value))
		return `Object.freeze([${value.map(frozenDataSource).join(",")}])`;
	const entries = Object.entries(value).map(
		([key, child]) => `[${JSON.stringify(key)}]:${frozenDataSource(child)}`,
	);
	return `Object.freeze({${entries.join(",")}})`;
}
