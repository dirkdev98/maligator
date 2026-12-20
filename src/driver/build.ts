import {
	accessSync,
	closeSync,
	constants,
	fstatSync,
	lstatSync,
	mkdtempSync,
	openSync,
	readFileSync,
	rmSync,
	statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import type {
	AllocationMode,
	FamilyInputs,
	FamilySummary,
	ModuleOutline,
	ModuleShape,
	TargetOptions,
} from "../compiler/compile.ts";
import { CompileError } from "../compiler/diagnostics.ts";
import type { Diagnostic } from "../compiler/diagnostics.ts";
import {
	bindingKey,
	bindingModule,
	constantInputs,
	constantReads,
	familyDiagnostics,
	localInputs,
	refreshConstants,
	sameDefinition,
	sameFact,
	solveProgram,
} from "../compiler/facts.ts";
import type { ProgramScope, SolvedConstant } from "../compiler/facts.ts";
import { resolveSpecifier } from "../compiler/graph.ts";
import type { ExportInterface, ModuleRole } from "../compiler/graph.ts";
import { assembleImage } from "../compiler/portable.ts";
import { verifySymbolClosure } from "../compiler/verify.ts";
import {
	fileIdentity,
	identityOf,
	readWithIdentity,
	recordKey,
	segmentPayload,
	sha256,
	Store,
	STORE_FAULTS,
	unchangedSince,
} from "../store/store.ts";
import type { FileIdentity, StoreFault } from "../store/store.ts";
import { compilerIdentity } from "./identity.ts";
import {
	PatchDeclined,
	PublishedImage,
	sameIdentity,
	verifiedDigest,
} from "./image/image.ts";
import type { FamilyChange } from "./image/image.ts";
import {
	linkAndPublish,
	patchAndPublish,
	PUBLISH_FAULTS,
	republish,
	writeAndPublish,
} from "./link.ts";
import type {
	CommittedProduct,
	Publication,
	PublishFault,
	PublishedProduct,
} from "./link.ts";
import { readPack } from "./pack.ts";
import type { PackTarget, RuntimePack } from "./pack.ts";
import { LostJob, SCHEDULER_FAULTS, Scheduler } from "./pool.ts";
import type { JobPlacement, JobResult, SchedulePolicy, SchedulerFault } from "./pool.ts";
import { bucketRecords } from "./portable.ts";
import type { FamilyOutput, JobRequest, OutputRequest, ProductKind } from "./protocol.ts";
import { Trace } from "./trace.ts";

/**
 * `full` keeps every record; `keys` computes record keys and encodes records but
 * writes none; `off` computes no keys, reads no records and links from a scratch
 * directory, so it measures what persistence costs a cold build.
 */
export type Persistence = "full" | "keys" | "off";

/**
 * Test-only: the encoder and the publication step of one output throw when a build
 * enters them, so a build of the other output proves it did no work for this one.
 */
export const OUTPUT_FAULTS = ["refuse-native-output", "refuse-portable-output"] as const;
export type OutputFault = (typeof OUTPUT_FAULTS)[number];

export type BuildFault = SchedulerFault | PublishFault | StoreFault | OutputFault;

function refusedOutput(fault: BuildFault | undefined): ProductKind | undefined {
	if (fault === "refuse-native-output") return "native";
	if (fault === "refuse-portable-output") return "portable";
	return undefined;
}

/** Throws the output fault when the build enters `kind`'s work. */
function enterOutput(options: BuildOptions, kind: ProductKind, work: string): void {
	if (refusedOutput(options.fault) === kind)
		throw new Error(`test fault: the build entered the ${work}`);
}

/** The fault of `faults` the build was asked for, as an option of the layer that injects it. */
function selectFault<T extends BuildFault>(
	faults: ReadonlyArray<T>,
	fault: BuildFault | undefined,
): { readonly fault?: T } {
	const selected = faults.find((name) => name === fault);
	return selected === undefined ? {} : { fault: selected };
}

export interface BuildOptions {
	readonly entry: string;
	readonly output: string;
	/**
	 * `native` (the default) links an executable against the runtime pack; `portable`
	 * writes an image for a prebuilt runner and neither reads the pack nor encodes
	 * machine code.
	 */
	readonly product?: ProductKind;
	/** The runtime pack manifest; only a native build reads it. */
	readonly pack?: string;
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
	 * Development placement, for a watch session: links leave free text before the
	 * program, and an edit that only changes family code patches the previous
	 * executable instead of linking. Production builds never accept such a product
	 * as unchanged, so their output stays byte-identical to a clean link.
	 */
	readonly development?: boolean;
	/**
	 * Test-only: `spill-only` encodes native families with every value in its frame
	 * slot, the reference a differential test compares allocated code with.
	 */
	readonly allocation?: AllocationMode;
}

/** How the published executable was placed; see `BuildOptions.development`. */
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

interface Observation {
	readonly path: string;
	/** Null records a checked absence, which a later build must also confirm. */
	readonly digest: string | null;
}

/** A family as records keep it: no thread, no timing. */
type FamilyRecord = FamilyOutput extends infer Output
	? Output extends unknown
		? Omit<Output, "worker" | "name">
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
}

/** One link input: an archive holding exactly the current families of a module. */
interface Bucket {
	/** Digest over the member object digests in link order. */
	readonly members: string;
	/** Store segment that is the archive. */
	readonly archive: string;
}

/** One import of a module: the module it resolves to and the names it imports from it. */
interface ImportUse {
	readonly module: string;
	readonly names: ReadonlyArray<string>;
}

interface HeadModule {
	readonly id: string;
	readonly path: string;
	readonly role: ModuleRole;
	readonly digest: string;
	/** In source order, so that link order follows them. */
	readonly imports: ReadonlyArray<ImportUse>;
	readonly exports: ModuleOutline["exports"];
	/** Bindings of the module constants its families read. */
	readonly reads: ReadonlyArray<string>;
	/** Its module constants as last solved. */
	readonly constants: ReadonlyArray<{ readonly name: string } & SolvedConstant>;
	readonly symbols: ReadonlyArray<string>;
	readonly bucket: Bucket;
}

/**
 * The snapshot a later build validates before it opens anything: every observed
 * input, the module graph with interfaces and link order, one bucket per module and
 * the published product. Family records stay in per-module records, so the head
 * stays small and an unchanged build reads nothing else. The names each module
 * imports, the constants its families read and every solved constant let an edit
 * reopen only the modules that consume what changed.
 */
interface ProductHead {
	readonly schema: 4;
	readonly root: string;
	readonly entry: string;
	readonly observations: ReadonlyArray<Observation>;
	/** In link order. */
	readonly modules: ReadonlyArray<HeadModule>;
	readonly product: {
		readonly digest: string;
		readonly size: number;
		readonly placement: Placement;
	};
}

/**
 * What this machine verified about the files a head names: the identity of the
 * product and of each archive when a build last wrote or hashed their bytes. A
 * local record, since identities differ between machines and builds while the head
 * does not; see `unchangedSince`.
 */
interface Identities {
	/** With the product digest that the identity vouches for. */
	readonly product: { readonly digest: string; readonly identity: FileIdentity };
	/** By archive digest. */
	readonly archives: Readonly<Record<string, FileIdentity>>;
}

/** A head with the identities recorded after it and the time they were written. */
interface StoredHead {
	readonly head: ProductHead;
	readonly identities:
		| { readonly value: Identities; readonly writtenNs: bigint }
		| undefined;
}

/** The previous product, found at the destination; `hashed` when its bytes were read. */
interface VerifiedProduct {
	readonly product: PublishedProduct;
	readonly hashed: boolean;
}

/**
 * What a resident session last read of an input: its identity, taken before the
 * read, and the bytes and digest the read returned; null bytes record a checked
 * absence or a non-file.
 */
interface InputState {
	readonly identity: FileIdentity | undefined;
	readonly bytes: Uint8Array | null;
	readonly digest: string | null;
	/** Wall-clock time of the read, less `TIMESTAMP_MARGIN_NS`; see `unchangedInput`. */
	readonly takenNs: bigint;
}

/**
 * Reads each input at most once per build and remembers which ones the product
 * depends on. An input a resident session read before is trusted without reading
 * it while its identity is unchanged, by the rule `unchangedSince` documents.
 */
class Observer {
	readonly #trace: Trace;
	readonly #inputs: Map<string, InputState>;
	readonly #seen = new Map<string, { bytes: Uint8Array | null; digest: string | null }>();
	readonly #used = new Set<string>();

	constructor(trace: Trace, inputs: Map<string, InputState>) {
		this.#trace = trace;
		this.#inputs = inputs;
	}

	/** Validates an observation without making it part of the new product. */
	peek(file: string): { bytes: Uint8Array | null; digest: string | null } {
		let seen = this.#seen.get(file);
		if (seen) return seen;
		const known = this.#inputs.get(file);
		if (known && unchangedInput(file, known)) {
			this.#trace.count("sourceChecksTrusted");
			seen = known;
		} else seen = this.#readInput(file);
		this.#seen.set(file, seen);
		return seen;
	}

	/**
	 * Whether `file` still holds `digest`, reading it only when its identity changed.
	 * Other bytes found here are not what the build read, so they are not recorded:
	 * the session keeps them pending for a build that reads them.
	 */
	holds(file: string, digest: string | null): boolean {
		const known = this.#inputs.get(file);
		if (known && known.digest === digest && unchangedInput(file, known)) return true;
		const state = readInputState(file);
		this.#trace.count("inputBytesRechecked", state.bytes?.length ?? 0);
		if (state.digest !== digest) return false;
		this.#inputs.set(file, state);
		return true;
	}

	#readInput(file: string): InputState {
		const state = readInputState(file);
		this.#inputs.set(file, state);
		this.#trace.count("sourceChecks");
		this.#trace.count("sourceBytesRead", state.bytes?.length ?? 0);
		return state;
	}

	read(file: string): { bytes: Uint8Array | null; digest: string | null } {
		this.#used.add(file);
		return this.peek(file);
	}

	observations(): Array<Observation> {
		return [...this.#used]
			.sort()
			.map((file) => ({ path: file, digest: this.#seen.get(file)!.digest }));
	}
}

/**
 * State a resident watch session keeps between builds: warm workers, the head of
 * the last published product with its key, so a rebuild of that product neither
 * restarts threads nor rereads the head, what it last read of each input, and a model
 * of the published executable
 * that the next edit patches. Every build still validates every input, from its
 * bytes or from an identity unchanged since they were read. Without persistence the
 * session owns a scratch store that exists only to hand objects to ld; workers keep
 * writing to the root they started with, so it lives as long as they do.
 */
export class BuildSession {
	#committed: { readonly key: string; readonly stored: StoredHead } | undefined;
	readonly inputs = new Map<string, InputState>();
	image: PublishedImage | undefined;
	/** Text the last development link needed besides its reserve, to size the next one. */
	unreservedTextBytes: number | undefined;
	#scheduler: Scheduler | undefined;
	#scratch: string | undefined;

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

	commit(key: string, stored: StoredHead | undefined): void {
		this.#committed = stored && { key, stored };
	}

	/**
	 * Whether `file` holds the bytes the committed product was built from, so a
	 * notification for it cannot change the product. Read again unless its identity is
	 * unchanged since this session last read it.
	 */
	holdsCommitted(file: string): boolean {
		const committed = this.stored?.head.observations.find((entry) => entry.path === file);
		if (committed === undefined) return false;
		let known = this.inputs.get(file);
		if (known === undefined || !unchangedInput(file, known)) {
			known = readInputState(file);
			this.inputs.set(file, known);
		}
		return known.digest === committed.digest;
	}

	/**
	 * Inputs whose bytes changed since a build of this session last read them, reading
	 * only those whose identity changed. What it reads replaces what the session knew,
	 * so each change is reported once. A build's last recheck before publication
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
		return changed;
	}

	storeRoot(options: BuildOptions): string {
		if (options.persistence === "full") return options.store;
		this.#scratch ??= mkdtempSync(path.join(tmpdir(), "mal-poc-build-"));
		return this.#scratch;
	}

	scheduler(options: BuildOptions): Scheduler {
		this.#scheduler ??= new Scheduler({
			storeRoot: this.storeRoot(options),
			policy: options.schedule,
			...(options.perturb === undefined ? {} : { perturb: options.perturb }),
			...selectFault(SCHEDULER_FAULTS, options.fault),
			...(refusedOutput(options.fault) === undefined
				? {}
				: { refuse: refusedOutput(options.fault)! }),
			...(options.measureTransport ? { measureTransport: true } : {}),
		});
		return this.#scheduler;
	}

	async close(): Promise<void> {
		await this.#scheduler?.close();
		if (this.#scratch) rmSync(this.#scratch, { recursive: true, force: true });
	}
}

export async function build(
	options: BuildOptions,
	trace = new Trace(),
	session?: BuildSession,
): Promise<BuildOutcome> {
	trace.mark("buildStart");
	const persist = options.persistence;
	const ownSession = session === undefined;
	const active = session ?? new BuildSession();
	const store = new Store(
		active.storeRoot(options),
		selectFault(STORE_FAULTS, options.fault),
	);
	const durable = persist === "full" ? store : undefined;
	const scheduler = active.scheduler(options);
	try {
		if (durable) trace.stage("reclaim-temporaries", () => durable.reclaimTemporaries());
		const compiler = trace.stage("identity", compilerIdentity);
		const product = productOf(options, trace);
		const entry = path.resolve(options.entry);
		const output = path.resolve(options.output);
		const productKey = recordKey(
			compiler,
			"product",
			entry,
			output,
			product.kind === "native"
				? [packKey(product.pack), product.request.target]
				: product.kind,
		);
		const previous =
			active.headFor(productKey) ??
			trace.stage("head", () => readHead(durable, productKey));
		const run = new BuildRun({
			options,
			session: active,
			trace,
			store,
			durable,
			scheduler,
			compiler,
			product,
			entry,
			output,
			productKey,
			previous,
		});
		const outcome = await run.execute();
		if (session && persist === "full") session.commit(productKey, run.committed);
		return outcome;
	} finally {
		if (ownSession) await trace.stageAsync("shutdown", () => active.close());
	}
}

/**
 * What a build produces and what that needs: a native build reads and validates the
 * pack, whose target its families are encoded for; a portable build needs neither.
 */
type Product =
	| {
			readonly kind: "native";
			readonly pack: RuntimePack;
			readonly request: OutputRequest & { readonly kind: "native" };
	  }
	| { readonly kind: "portable"; readonly request: OutputRequest & { kind: "portable" } };

function productOf(options: BuildOptions, trace: Trace): Product {
	const kind = options.product ?? "native";
	if (kind === "portable") {
		if (options.development)
			throw new Error("development placement applies to native executables only");
		if (options.allocation !== undefined)
			throw new Error("register allocation applies to native executables only");
		return { kind, request: { kind } };
	}
	if (options.pack === undefined) throw new Error("a native build needs a runtime pack");
	const file = options.pack;
	enterOutput(options, "native", "runtime pack");
	const pack = trace.stage("pack", () => readPack(file));
	if (options.target !== undefined && options.target !== pack.target)
		throw new Error(
			`${file} is a runtime pack for ${pack.target}, not ${options.target}`,
		);
	if (pack.target === "x86_64-unknown-linux-gnu") {
		if (options.development)
			throw new Error("development placement patches arm64 Mach-O executables only");
		if (options.allocation !== undefined)
			throw new Error(
				"x86-64 code keeps every value in its frame slot; it takes no allocation mode",
			);
		// Baseline x86-64; a pack that pins newer CPU features may enable SSE4.1 later.
		return { kind, pack, request: { kind, target: { arch: "x86-64", sse41: false } } };
	}
	// The default stays implicit, so asking for it explicitly keys the same families.
	const { allocation = "linear-scan" } = options;
	const target: TargetOptions = {
		arch: "arm64",
		minimumOs: pack.minimumOs,
		sdk: pack.sdk.version,
		...(allocation === "linear-scan" ? {} : { allocation }),
	};
	return { kind, pack, request: { kind, target } };
}

/**
 * Everything the build takes from the runtime pack manifest. The identity vouches for
 * the bytes of the link inputs, which preparation never rewrites in place; the rest
 * is keyed as written, so a manifest replaced at the same path keys another product
 * even when it kept the identity.
 */
function packKey(pack: RuntimePack): ReadonlyArray<unknown> {
	const common = [
		pack.abiVersion,
		pack.target,
		pack.identity,
		pack.linkInputs,
		pack.linkArgs,
	];
	return pack.target === "aarch64-apple-darwin"
		? [...common, pack.minimumOs, pack.sdk.version, pack.sdk.path]
		: common;
}

function readHead(store: Store | undefined, key: string): StoredHead | undefined {
	const head = store?.getRecord<ProductHead>("product", key);
	if (head?.schema !== 4) return undefined;
	return { head, identities: store!.getLocal<Identities>("identities", key) };
}

interface Node {
	readonly id: string;
	readonly path: string;
	readonly role: ModuleRole;
	readonly digest: string;
	readonly source: Uint8Array;
	/** From the previous head; undefined for a module this build discovered. */
	readonly prior: HeadModule | undefined;
	outline: ModuleOutline | undefined;
	exports: ModuleOutline["exports"] | undefined;
	imports: ReadonlyArray<string> | undefined;
	/** Participant holding the analyzed module resident, set once a compile job ran. */
	owner: number | undefined;
	compileJob: number | undefined;
	/** Families the compile job emitted eagerly. */
	readonly emitted: Map<string, FamilyOutput>;
	/** Current families in outline order, once resolved. */
	families: Array<{ readonly state: FamilyState; readonly fresh: boolean }> | undefined;
	bucket: Bucket | undefined;
	record: ModuleRecord | undefined;
	recordLoaded: boolean;
	/** The record of the revision the previous head linked, when the source changed since. */
	priorRecord: ModuleRecord | undefined;
	priorRecordLoaded: boolean;
	resolving: boolean;
	/** The module record must be rewritten: new outline or new families. */
	changed: boolean;
}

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
	readonly output: string;
	readonly productKey: string;
	readonly previous: StoredHead | undefined;
}

/**
 * One build. The previous head selects the least work its evidence supports:
 * nothing, a relink, the changed modules only, or a rediscovery of the graph that
 * still reuses every record whose key matches. Families are resolved as soon as the
 * interfaces they read are known, so no barrier waits for the whole graph.
 */
class BuildRun {
	readonly #c: RunContext;
	readonly #observer: Observer;
	readonly #nodes = new Map<string, Node>();
	readonly #waiters = new Map<string, Set<Node>>();
	readonly #work = new Set<Promise<void>>();
	readonly #failures: Array<unknown> = [];
	readonly #diagnostics: Array<Diagnostic> = [];
	/** Segments read and verified by this build, with their identity before the read. */
	readonly #segments = new Map<
		string,
		{ readonly bytes: Uint8Array; readonly identity: FileIdentity } | null
	>();
	readonly #freshSegments = new Map<string, number>();
	/** Identities of the segments this build's jobs wrote or compared. */
	readonly #written = new Map<string, FileIdentity>();
	/** Identities of the archives this build links, when it wrote, hashed or trusted them. */
	readonly #archiveIdentities = new Map<string, FileIdentity>();
	/** Objects whose stored bytes failed verification: no record may supply them again. */
	readonly #unreadable = new Set<string>();
	/**
	 * Every module constant's fact, by binding, once known: from the previous head,
	 * updated where an edit reaches, or from one solve of the whole program, which a
	 * cold build runs only when some module defines or reads constants.
	 */
	#constants: Map<string, SolvedConstant> | undefined;
	/** Modules whose resolution waits for the program's facts. */
	readonly #deferred = new Set<Node>();
	/** Reverse edges of the previous head, built when an edit changes an interface or a fact. */
	#consumers: Consumers | undefined;
	#observations: Array<Observation> | undefined;
	/**
	 * Set once an incremental build confirmed that no module's imports changed: the
	 * graph is then the previous head's, whose modules are in link order already.
	 */
	#headGraph = false;
	#rootDirectory = "";
	/** Null once the previous product failed verification. */
	#productCheck: VerifiedProduct | null | undefined;
	/** The head this build committed, until its identities are recorded. */
	#head: ProductHead | undefined;
	committed: StoredHead | undefined;

	constructor(context: RunContext) {
		this.#c = context;
		this.#observer = new Observer(context.trace, context.session.inputs);
	}

	async execute(): Promise<BuildOutcome> {
		const { trace } = this.#c;
		const previous = this.#c.previous?.head;
		this.#c.scheduler.begin(trace);
		if (previous) {
			const changed = trace.stage("validate-inputs", () =>
				previous.observations.filter(
					(entry) => this.#observer.peek(entry.path).digest !== entry.digest,
				),
			);
			trace.details.changedInputs = changed.map((entry) => entry.path);
			trace.count("changedFiles", changed.length);
			// A production build relinks a development product, so its output stays the
			// one a clean link produces.
			if (
				changed.length === 0 &&
				(this.#c.options.development || previous.product.placement === "production")
			) {
				const verified = trace.stage("verify-product", () => this.#verifiedProduct());
				if (verified) {
					const stored = this.#c.previous;
					// A product whose bytes still match under a new identity, such as after a
					// `touch`, gets the new one recorded, so the next build need not hash it.
					if (verified.hashed)
						this.#recordIdentities(
							stored.head,
							verified.product,
							stored.identities?.value.archives ?? {},
						);
					else this.committed = stored;
					trace.mark("records");
					trace.mark("published");
					return this.#finish("unchanged", verified.product);
				}
			}
			const modulePaths = new Map(
				previous.modules.map((module) => [module.path, module]),
			);
			if (changed.every((entry) => modulePaths.has(entry.path))) {
				return await this.#incremental(
					previous,
					changed.map((entry) => modulePaths.get(entry.path)!.id),
				);
			}
			trace.details.rediscoverBecause = changed
				.filter((entry) => !modulePaths.has(entry.path))
				.map((entry) => entry.path);
		}
		return await this.#rediscover();
	}

	/**
	 * Only module sources changed: start from the previous graph, analyze just the
	 * changed modules, and reopen an unchanged module only when it imports a name
	 * whose interface changed or reads a constant whose fact changed. A changed import
	 * list falls back to rediscovery, which rebuilds the edges.
	 */
	async #incremental(
		previous: ProductHead,
		dirty: ReadonlyArray<string>,
	): Promise<BuildOutcome> {
		const { trace } = this.#c;
		this.#rootDirectory = previous.root;
		this.#observations = previous.observations.map((entry) => ({
			path: entry.path,
			digest: this.#observer.peek(entry.path).digest,
		}));
		const constants = new Map<string, SolvedConstant>();
		for (const prior of previous.modules) {
			const observed = this.#observer.peek(prior.path);
			if (observed.bytes === null || observed.digest === null)
				return await this.#rediscover();
			const node = this.#createNode(prior.id, prior.path, prior.role, observed, prior);
			for (const { name, ...solved } of prior.constants)
				constants.set(bindingKey(prior.id, name), solved);
			if (!dirty.includes(prior.id)) {
				node.exports = prior.exports;
				node.imports = prior.imports.map((use) => use.module);
				node.bucket = prior.bucket;
			}
		}
		this.#constants = constants;
		trace.details.dirtyModules = [...dirty];
		await trace.stageAsync("discover", async () => {
			for (const id of dirty) this.#compile(this.#nodes.get(id)!, { want: [] });
			await this.#drain();
		});
		const edited = dirty.map((id) => this.#nodes.get(id)!);
		for (const node of edited) {
			if (
				!sameList(
					node.imports!,
					node.prior!.imports.map((use) => use.module),
				)
			) {
				trace.details.rediscoverBecause = `imports of ${node.id} changed`;
				return await this.#rediscover();
			}
		}
		this.#headGraph = true;
		const changedFacts = trace.stage("refresh-constants", () =>
			this.#refreshConstants(edited),
		);
		if (changedFacts === undefined) return await this.#rediscover();
		// A failed constant fails the build at the next drain; resolving first also
		// reports what its importers do wrong, as a clean build would.
		await trace.stageAsync("emit", async () => {
			for (const node of edited) this.#resolve(node);
			const reopen = new Set<Node>();
			for (const node of edited) {
				const names = changedExports(node.prior!.exports, node.exports!);
				if (names.size === 0) continue;
				for (const importer of this.#reverse().importers.get(node.id) ?? []) {
					if (importer.names.some((name) => names.has(name))) reopen.add(importer.node);
				}
			}
			for (const binding of changedFacts) {
				for (const reader of this.#reverse().readers.get(binding) ?? [])
					reopen.add(reader);
			}
			for (const node of edited) reopen.delete(node);
			for (const node of reopen) this.#reopen(node);
			await this.#drain();
		});
		return await this.#publish();
	}

	/**
	 * Re-solves the constants an edit can reach, starting from the facts of the
	 * previous head: the edited modules' constants whose definitions changed and those
	 * that read a constant the edit changed or removed, then, round by round, the
	 * constants of other modules that read a constant whose fact changed. Returns the
	 * bindings whose facts changed or that are gone, or undefined when a module it has
	 * to open has no record, which leaves the work to rediscovery.
	 */
	#refreshConstants(edited: ReadonlyArray<Node>): Set<string> | undefined {
		const { trace, previous } = this.#c;
		const table = this.#constants!;
		const open = new Map<string, ModuleOutline>();
		const touched = new Set<string>();
		const changed = new Set<string>();
		let dirty = new Set<string>();
		for (const node of edited) {
			const outline = node.outline!;
			if (outline.constants.length > 0) open.set(node.id, outline);
			const defined = new Set(outline.constants.map((constant) => constant.name));
			for (const { name } of node.prior!.constants) {
				if (defined.has(name)) continue;
				const binding = bindingKey(node.id, name);
				table.delete(binding);
				touched.add(binding);
				changed.add(binding);
			}
			const before = this.#priorRecord(node)?.outline.constants;
			for (const constant of outline.constants) {
				const old = before?.find((entry) => entry.name === constant.name);
				if (old && sameDefinition(old, constant)) continue;
				const binding = bindingKey(node.id, constant.name);
				dirty.add(binding);
				touched.add(binding);
			}
		}
		if (touched.size === 0) return changed;
		const evaluation = new Map(
			previous!.head.modules.map((module, index) => [module.id, index]),
		);
		const scope: ProgramScope = {
			evaluation,
			exportsOf: (id) => this.#nodes.get(id)?.exports,
		};
		// A read's position check and kind follow the definition it reads, not only its
		// value, so whatever reads a changed or removed definition is solved again.
		for (const outline of open.values()) {
			for (const constant of outline.constants) {
				if (constantReads(scope, outline, constant).some((key) => touched.has(key)))
					dirty.add(bindingKey(outline.id, constant.name));
			}
		}
		const newlyChanged = [...changed];
		let diagnostics: ReadonlyArray<Diagnostic> = [];
		for (;;) {
			for (const binding of newlyChanged) {
				for (const reader of this.#reverse().constantReaders.get(binding) ?? []) {
					const module = bindingModule(reader);
					if (open.has(module)) continue;
					const outline = this.#moduleRecord(this.#nodes.get(module)!)?.outline;
					if (outline === undefined) {
						trace.details.rediscoverBecause = `the record of ${module} is missing`;
						return undefined;
					}
					open.set(module, outline);
					dirty.add(reader);
				}
			}
			if (dirty.size === 0) break;
			const result = refreshConstants(
				scope,
				[...open.values()],
				(b) => table.get(b),
				dirty,
			);
			trace.count("solverVisits", result.visits);
			diagnostics = result.diagnostics;
			newlyChanged.length = 0;
			for (const [binding, solved] of result.solved) {
				const before = table.get(binding);
				if (before === undefined || !sameFact(before.fact, solved.fact)) {
					newlyChanged.push(binding);
					changed.add(binding);
				}
				table.set(binding, solved);
			}
			dirty = new Set();
		}
		this.#diagnostics.push(...diagnostics);
		return changed;
	}

	/** Who consumes what in the previous head: importers by imported module, readers by constant. */
	#reverse(): Consumers {
		if (this.#consumers) return this.#consumers;
		const consumers: Consumers = {
			importers: new Map(),
			readers: new Map(),
			constantReaders: new Map(),
		};
		const add = <K, V>(map: Map<K, Array<V>>, key: K, value: V) => {
			const list = map.get(key);
			if (list) list.push(value);
			else map.set(key, [value]);
		};
		for (const module of this.#c.previous!.head.modules) {
			const node = this.#nodes.get(module.id)!;
			for (const use of module.imports)
				add(consumers.importers, use.module, { node, names: use.names });
			for (const binding of module.reads) add(consumers.readers, binding, node);
			for (const constant of module.constants) {
				for (const dependency of constant.dependencies)
					add(
						consumers.constantReaders,
						dependency,
						bindingKey(module.id, constant.name),
					);
			}
		}
		this.#consumers = consumers;
		return consumers;
	}

	/** Visits the graph from the entry, reusing outlines and families by record key. */
	async #rediscover(): Promise<BuildOutcome> {
		const { trace } = this.#c;
		this.#nodes.clear();
		this.#waiters.clear();
		this.#constants = undefined;
		this.#consumers = undefined;
		this.#deferred.clear();
		this.#observations = undefined;
		this.#headGraph = false;
		const entry = this.#c.entry;
		const scope = packageScope(entry, this.#observer);
		this.#rootDirectory = scope.root;
		const entryId = path.relative(scope.root, entry).split(path.sep).join("/");
		if (!entry.endsWith(".mjs") && !scope.module) {
			throw new CompileError([
				{
					file: entryId,
					line: 1,
					column: 1,
					message: `unsupported CommonJS entry: no package.json declares "type": "module"`,
				},
			]);
		}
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
		observed: { bytes: Uint8Array | null; digest: string | null },
		prior: HeadModule | undefined,
	): Node {
		const node: Node = {
			id,
			path: file,
			role,
			digest: observed.digest!,
			source: observed.bytes!,
			prior,
			outline: undefined,
			exports: undefined,
			imports: undefined,
			owner: undefined,
			compileJob: undefined,
			emitted: new Map(),
			families: undefined,
			bucket: undefined,
			record: undefined,
			recordLoaded: false,
			priorRecord: undefined,
			priorRecordLoaded: false,
			resolving: false,
			changed: false,
		};
		this.#nodes.set(id, node);
		return node;
	}

	#visit(
		id: string,
		role: ModuleRole,
		importer?: { id: string; line: number; column: number; specifier: string },
	): void {
		const existing = this.#nodes.get(id);
		if (existing) {
			if (existing.role !== role && importer) {
				this.#diagnostics.push({
					file: importer.id,
					line: importer.line,
					column: importer.column,
					message: `unsupported import of the entry module ${JSON.stringify(importer.specifier)}`,
				});
			}
			return;
		}
		this.#c.trace.count("moduleVisits");
		const file = path.join(this.#rootDirectory, id);
		const at = importer ?? { id, line: 1, column: 1, specifier: id };
		const observed = this.#observer.read(file);
		if (observed.bytes === null || observed.digest === null) {
			this.#diagnostics.push({
				file: at.id,
				line: at.line,
				column: at.column,
				message: `cannot find module ${JSON.stringify(at.specifier)}`,
			});
			return;
		}
		if (!file.endsWith(".mjs") && !packageScope(file, this.#observer).module) {
			this.#diagnostics.push({
				file: at.id,
				line: at.line,
				column: at.column,
				message: `unsupported CommonJS module ${JSON.stringify(id)}: its package.json does not declare "type": "module"`,
			});
			return;
		}
		const prior = this.#c.previous?.head.modules.find(
			(module) => module.id === id && module.role === role,
		);
		const node = this.#createNode(id, file, role, observed, prior);
		const record = this.#moduleRecord(node);
		if (record) {
			this.#adoptOutline(node, record.outline);
			return;
		}
		// With no earlier revision to compare against, emit eagerly in the compile job;
		// otherwise compare the outline with that revision's records first.
		this.#compile(node, { want: prior ? [] : null });
	}

	/**
	 * What importers need of a module and where discovery goes next. A compile job
	 * reports it once the module is parsed, so neither waits for its lowering.
	 */
	#adoptShape(node: Node, shape: ModuleShape): void {
		node.exports = shape.exports;
		node.imports = shape.imports.map((record) =>
			resolveSpecifier(node.id, record.specifier)!,
		);
		if (this.#observations === undefined) {
			for (const record of shape.imports) {
				this.#visit(resolveSpecifier(node.id, record.specifier)!, "dependency", {
					id: node.id,
					line: record.line,
					column: record.column,
					specifier: record.specifier,
				});
			}
		}
		for (const waiter of this.#waiters.get(node.id) ?? []) this.#resolve(waiter);
		this.#waiters.delete(node.id);
	}

	#adoptOutline(node: Node, outline: ModuleOutline, shaped = false): void {
		node.outline = outline;
		if (!shaped) this.#adoptShape(node, outline);
		if (this.#observations === undefined) this.#resolve(node);
	}

	#compile(
		node: Node,
		request: {
			want: ReadonlyArray<string> | null;
			facts?: Record<string, FamilyInputs>;
			afterOutline?: () => void;
		},
		parent?: number,
	): void {
		const job = this.#c.scheduler.nextJob();
		node.compileJob = job;
		let shaped = false;
		this.#track(
			this.#run(
				{
					type: "compile",
					job,
					moduleId: node.id,
					role: node.role,
					digest: node.digest,
					source: node.source,
					previous: this.#previousSummaries(node),
					want: request.want,
					facts: request.facts ?? {},
					output: this.#c.product.request,
					reportShape: node.outline === undefined,
				},
				{
					costUs: estimateCompileUs(node.source.length),
					...(parent === undefined ? {} : { parent }),
				},
				(shape) => {
					shaped = true;
					// Runs inside a message handler or an inline job, outside the job's promise.
					try {
						this.#adoptShape(node, shape);
					} catch (error) {
						this.#failures.push(error);
					}
				},
			).then((result) => {
				node.owner = result.participant;
				for (const family of result.reply.emitted) node.emitted.set(family.name, family);
				if (node.outline === undefined) {
					node.changed = true;
					this.#adoptOutline(node, result.reply.outline!, shaped);
				}
				request.afterOutline?.();
			}),
		);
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

	/** Re-resolves an unchanged module that imports a changed interface or reads a changed fact. */
	#reopen(node: Node): void {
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
		this.#resolve(node);
	}

	/**
	 * Decides every family of a module once the interfaces it reads are known: a
	 * family emitted in this build, a record with an equal key, or a new emission on
	 * the module's owner.
	 */
	#resolve(node: Node): void {
		if (node.resolving || node.outline === undefined) return;
		for (const imported of node.imports!) {
			const target = this.#nodes.get(imported);
			if (target === undefined) return;
			if (target.exports === undefined) {
				const waiting = this.#waiters.get(imported) ?? new Set();
				waiting.add(node);
				this.#waiters.set(imported, waiting);
				return;
			}
		}
		if (this.#constants === undefined && this.#needsProgram(node)) {
			this.#deferred.add(node);
			return;
		}
		node.resolving = true;
		const { trace, compiler, options } = this.#c;
		const output = this.#c.product.request;
		const diagnostics: Array<Diagnostic> = [];
		for (const record of node.outline.imports) {
			const imported = resolveSpecifier(node.id, record.specifier)!;
			for (const name of record.names) {
				if (this.#interfaceOf(imported, name).kind === "missing") {
					diagnostics.push({
						file: node.id,
						line: record.line,
						column: record.column,
						message: `${JSON.stringify(record.specifier)} has no export \`${name}\``,
					});
				}
			}
		}
		const scope = { exportsOf: (id: string) => this.#nodes.get(id)?.exports };
		for (const summary of node.outline.families)
			diagnostics.push(...familyDiagnostics(scope, node.outline, summary));
		if (diagnostics.length > 0) {
			this.#diagnostics.push(...diagnostics);
			return;
		}
		// A failed constant has no value to emit with; its own diagnostic fails the build.
		if (this.#readsFailedConstant(node)) return;
		const record = this.#moduleRecord(node);
		const known = new Map(
			[...(this.#priorRecord(node)?.families ?? []), ...(record?.families ?? [])].map(
				(family) => [family.key, family],
			),
		);
		const slots: Array<{ state: FamilyState; fresh: boolean } | undefined> = [];
		const missing: Record<string, FamilyInputs> = {};
		const missingSlots: Array<{ index: number; name: string; key: string }> = [];
		for (const summary of node.outline.families) {
			trace.count("familyVisits");
			const inputs = this.#familyInputs(node, summary);
			const key =
				options.persistence === "off"
					? ""
					: familyRecordKey(compiler, node, summary, inputs, output);
			if (options.persistence !== "off") trace.count("familyKeys");
			const fresh = node.emitted.get(summary.name);
			if (fresh) {
				slots.push({
					state: { name: summary.name, key, output: toRecord(fresh) },
					fresh: true,
				});
				continue;
			}
			const candidate = key === "" ? undefined : known.get(key);
			const reusable =
				candidate && !this.#unreadable.has(candidate.output.object)
					? candidate
					: undefined;
			if (reusable) {
				slots.push({ state: reusable, fresh: false });
				continue;
			}
			missing[summary.name] = inputs;
			missingSlots.push({ index: slots.length, name: summary.name, key });
			slots.push(undefined);
		}
		const complete = (emitted: ReadonlyArray<FamilyOutput>) => {
			const byName = new Map(emitted.map((family) => [family.name, family]));
			for (const { index, name, key } of missingSlots) {
				const output = byName.get(name);
				if (!output) throw new Error(`${node.id}#${name} was not emitted`);
				node.emitted.set(name, output);
				slots[index] = { state: { name, key, output: toRecord(output) }, fresh: true };
			}
			node.families = slots.map((slot) => slot!);
			if (missingSlots.length > 0 || !record) node.changed = true;
			// Every family is decided, so the parse and lowered bodies can go; a later
			// recovery that needs them again analyzes the module anew.
			if (node.owner !== undefined) {
				this.#c.scheduler.release(node.owner, { moduleId: node.id, digest: node.digest });
				node.owner = undefined;
			}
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
						costUs: estimateEmitUs(names.length),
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
			this.#run(
				{
					type: "compile",
					job,
					moduleId: node.id,
					role: node.role,
					digest: node.digest,
					source: node.source,
					previous: this.#previousSummaries(node),
					want: names,
					facts: missing,
					output,
					reportShape: false,
				},
				{ costUs: estimateCompileUs(node.source.length) },
			).then((result) => {
				node.owner = result.participant;
				complete(result.reply.emitted);
			}),
		);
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

	#checkProduct(): VerifiedProduct | undefined {
		const { trace, output } = this.#c;
		const native = this.#c.product.kind === "native";
		const stored = this.#c.previous!;
		const { digest, size } = stored.head.product;
		if (native ? !isExecutableFile(output) : !isRegularFile(output)) return undefined;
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
		let read: { bytes: Uint8Array; identity: FileIdentity };
		try {
			read = readWithIdentity(output);
		} catch {
			return undefined;
		}
		trace.count("productBytesHashed", read.bytes.length);
		const { product } = this.#c;
		// A Mach-O executable's digest is its signature's, whose page hashes bind its bytes.
		const signed =
			product.kind === "native" && product.pack.target === "aarch64-apple-darwin";
		const actual = signed ? verifiedDigest(read.bytes) : sha256(read.bytes);
		if (read.bytes.length !== size || actual !== digest) return undefined;
		return {
			product: { path: output, digest, size, identity: read.identity },
			hashed: true,
		};
	}

	/**
	 * Publishes the previous product unchanged when this production build would link
	 * exactly what it was linked from: the same archives, by content digest, in the same
	 * order with the same symbol order, against the same pack (part of the head's key)
	 * at the same destination. `ld` is deterministic, so a link would reproduce the
	 * product byte for byte; an edit that changed a module's bytes but none of its code
	 * then costs no link. The destination must still verify as that product, exactly as
	 * for an unchanged build, and the archives stay as verified as for any link: a later
	 * link checks them again. Returns undefined when the build has to link.
	 */
	#keep(
		modules: ReadonlyArray<Node>,
		publication: Publication,
	): PublishedProduct | undefined {
		const { trace, previous } = this.#c;
		const head = previous?.head;
		if (
			head?.product.placement !== "production" ||
			modules.length !== head.modules.length ||
			modules.some((node, index) => {
				const linked = head.modules[index]!;
				return (
					node.id !== linked.id ||
					node.bucket!.archive !== linked.bucket.archive ||
					!sameList(this.#symbols(node), linked.symbols)
				);
			})
		)
			return undefined;
		const verified = trace.stage("verify-product", () => this.#verifiedProduct());
		if (verified === undefined) return undefined;
		trace.details.publication = { path: "kept" };
		return republish(trace, publication, verified.product);
	}

	#readsFailedConstant(node: Node): boolean {
		return node.outline!.families.some((summary) =>
			summary.reads.some((read) => {
				const target =
					read.specifier === null ? node.id : resolveSpecifier(node.id, read.specifier)!;
				return this.#constants?.get(bindingKey(target, read.name))?.fact.kind !== "value";
			}),
		);
	}

	#interfaceOf(moduleId: string, name: string): ExportInterface {
		return (
			this.#nodes.get(moduleId)?.exports?.find((entry) => entry.name === name)
				?.interface ?? {
				kind: "missing",
			}
		);
	}

	/**
	 * Whether the module's resolution waits for the program's facts: it defines
	 * constants, whose initialization only the program can check, reads one, or
	 * calls an import that is not a function, which the program diagnoses.
	 */
	#needsProgram(node: Node): boolean {
		const outline = node.outline!;
		return (
			outline.constants.length > 0 ||
			outline.families.some(
				(summary) =>
					summary.reads.length > 0 ||
					summary.consumes.some(
						(consumed) =>
							this.#interfaceOf(
								resolveSpecifier(node.id, consumed.specifier)!,
								consumed.imported,
							).kind !== "function",
					),
			)
		);
	}

	/**
	 * Everything outside a family's body that shapes its bytes. Calls need only the
	 * callee's interface; constant values come from the program's facts.
	 */
	#familyInputs(node: Node, summary: FamilySummary): FamilyInputs {
		const outline = node.outline!;
		return {
			...localInputs(outline, summary),
			calls: summary.consumes.map((consumed) => {
				const callee = this.#interfaceOf(
					resolveSpecifier(node.id, consumed.specifier)!,
					consumed.imported,
				);
				if (callee.kind !== "function")
					throw new Error(
						`${node.id}#${summary.name} calls ${consumed.imported}, not a function`,
					);
				return { ...consumed, symbol: callee.symbol };
			}),
			constants:
				summary.reads.length === 0
					? []
					: constantInputs(
							node.id,
							summary,
							(binding) => this.#constants!.get(binding)?.fact,
						),
		};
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
		const nodes = [...this.#nodes.values()];
		const program = solveProgram(
			nodes.find((node) => node.role === "entry")!.id,
			new Map(nodes.map((node) => [node.id, node.outline!])),
		);
		this.#c.trace.count("programSolves");
		this.#c.trace.count("solverVisits", program.visits);
		this.#diagnostics.push(...program.diagnostics);
		this.#rethrow();
		const constants = new Map<string, SolvedConstant>();
		for (const [binding, fact] of program.constants.values) {
			// A solve free of diagnostics leaves no constant unknown.
			if (fact.kind === "unknown") throw new Error(`constant ${binding} did not resolve`);
			constants.set(binding, { fact, dependencies: program.dependencies.get(binding)! });
		}
		this.#constants = constants;
		const deferred = [...this.#deferred];
		this.#deferred.clear();
		for (const node of deferred) this.#resolve(node);
	}

	#moduleRecord(node: Node): ModuleRecord | undefined {
		if (!node.recordLoaded) {
			node.recordLoaded = true;
			node.record = this.#readModuleRecord(node);
		}
		return node.record;
	}

	/** The record of the module's previous revision, whose unchanged families still match by key. */
	#priorRecord(node: Node): ModuleRecord | undefined {
		if (!node.prior || node.prior.digest === node.digest) return undefined;
		if (!node.priorRecordLoaded) {
			node.priorRecordLoaded = true;
			node.priorRecord = this.#readModuleRecord({
				id: node.id,
				role: node.role,
				digest: node.prior.digest,
			});
		}
		return node.priorRecord;
	}

	#readModuleRecord(module: {
		id: string;
		role: ModuleRole;
		digest: string;
	}): ModuleRecord | undefined {
		const record = this.#c.durable?.getRecord<ModuleRecord>(
			"module",
			moduleKey(this.#c.compiler, module),
		);
		if (record !== undefined) this.#c.trace.count("moduleRecordReads");
		return record;
	}

	async #run(
		request: JobRequest,
		placement: JobPlacement,
		onShape?: (shape: ModuleShape) => void,
	): Promise<JobResult> {
		let shaped = false;
		const shape =
			onShape &&
			((received: ModuleShape) => {
				shaped = true;
				onShape(received);
			});
		let result: JobResult;
		try {
			result = await this.#c.scheduler.run(request, placement, shape);
		} catch (error) {
			if (!(error instanceof LostJob)) throw error;
			result = await this.#retry(request, placement, shaped ? undefined : shape, error);
		}
		const { segment } = result.reply;
		if (segment) this.#written.set(segment.digest, segment.identity);
		return result;
	}

	/**
	 * Runs a job lost with its participant once more, as attempt 2 wherever the
	 * scheduler places it. Jobs are pure: their one effect, a content-addressed segment,
	 * is written again byte for byte or found intact, so a retry replays nothing. An emit
	 * job's module was resident on the lost participant, so its retry analyzes the module
	 * again. A shape the lost attempt delivered stays adopted, since it depends only on
	 * the source bytes the retry carries unchanged.
	 */
	async #retry(
		request: JobRequest,
		placement: JobPlacement,
		onShape: ((shape: ModuleShape) => void) | undefined,
		lost: LostJob,
	): Promise<JobResult> {
		const node = this.#nodes.get(request.moduleId)!;
		this.#c.trace.count("jobsRetried");
		const retry: JobRequest =
			request.type === "compile"
				? request
				: {
						type: "compile",
						job: request.job,
						moduleId: node.id,
						role: node.role,
						digest: node.digest,
						source: node.source,
						previous: this.#previousSummaries(node),
						want: Object.keys(request.facts),
						facts: request.facts,
						output: request.output,
						reportShape: false,
					};
		try {
			const result = await this.#c.scheduler.run(
				retry,
				{
					costUs: estimateCompileUs(node.source.length),
					attempt: 2,
					...(placement.parent === undefined ? {} : { parent: placement.parent }),
				},
				onShape,
			);
			node.owner = result.participant;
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

	/**
	 * Waits until no job is outstanding; replies may start further jobs while it
	 * waits. Modules waiting for the program's facts resolve once nothing else runs,
	 * when every outline this build will see has arrived.
	 */
	async #drain(): Promise<void> {
		for (;;) {
			while (this.#work.size > 0) await Promise.all([...this.#work]);
			this.#rethrow();
			if (this.#deferred.size === 0) return;
			this.#resolveDeferred();
		}
	}

	/** Throws the build's diagnostics, each once, in file and position order. */
	#rethrow(): void {
		const diagnostics = [...this.#diagnostics];
		for (const failure of this.#failures) {
			if (failure instanceof CompileError) diagnostics.push(...failure.diagnostics);
			else throw failure;
		}
		if (diagnostics.length > 0) {
			const unique = new Map(
				diagnostics.map((diagnostic) => [JSON.stringify(diagnostic), diagnostic]),
			);
			throw new CompileError(
				[...unique.values()].sort(
					(left, right) =>
						left.file.localeCompare(right.file) ||
						left.line - right.line ||
						left.column - right.column ||
						left.message.localeCompare(right.message),
				),
			);
		}
	}

	/** Assembles buckets, links, publishes, and only then commits records and the head. */
	async #publish(): Promise<BuildOutcome> {
		const { trace, scheduler } = this.#c;
		for (const node of this.#nodes.values()) {
			if (node.families === undefined && node.bucket === undefined) {
				throw new Error(`${node.id} has neither families nor a bucket`);
			}
		}
		let lost = trace.stage("buckets", () => this.#assembleBuckets());
		if (lost.length > 0) {
			// A bucket archive or member segment failed verification: re-emit those families.
			await trace.stageAsync("recover", async () => {
				for (const node of lost) this.#recover(node);
				await this.#drain();
			});
			lost = trace.stage("buckets", () => this.#assembleBuckets());
			if (lost.length > 0)
				throw new Error(
					`stored objects of ${lost.map((node) => node.id).join(", ")} failed verification again after they were emitted anew; nothing was linked`,
				);
		}
		trace.mark("records");
		trace.stage("release", () => scheduler.releaseAll());
		const modules = this.#linkOrder();
		// Nothing links, publishes or persists unless every reference resolves.
		verifySymbolClosure(
			modules.flatMap((node) =>
				(node.families ?? []).map((family) => ({
					name: `${node.id}#${family.state.name}`,
					defines: family.state.output.defines,
					references: family.state.output.references,
				})),
			),
			modules.flatMap((node) => (node.families ? [] : node.prior!.symbols)),
		);
		this.#countChangedObjects();
		const observations = this.#observations ?? this.#observer.observations();
		const publication: Publication = {
			output: this.#c.output,
			changedInput: () =>
				trace.stage("recheck-inputs", () => this.#changedInput(observations)),
			prepare: () => trace.stage("persist-modules", () => this.#persistModules(modules)),
			commit: (product) =>
				trace.stage("persist", () => this.#persistHead(modules, observations, product)),
			published: (product) =>
				trace.stage("record-identities", () => this.#published(modules, product)),
			...selectFault(PUBLISH_FAULTS, this.#c.options.fault),
		};
		const product =
			this.#c.product.kind === "portable"
				? (this.#keep(modules, publication) ??
					(await this.#writeImage(modules, publication)))
				: ((this.#c.options.development
						? await this.#patch(modules, publication)
						: this.#keep(modules, publication)) ??
					(await this.#link(modules, publication)));
		return this.#finish(
			modules.some((node) => node.compileJob !== undefined || node.changed) ||
				trace.counters.emissions + trace.counters.portableEmissions > 0
				? "built"
				: "relinked",
			product,
		);
	}

	/**
	 * Writes the portable image: every family record from the module buckets, in link
	 * order, so the image follows from the same verified buckets a link would read.
	 */
	async #writeImage(
		modules: ReadonlyArray<Node>,
		publication: Publication,
	): Promise<PublishedProduct> {
		const { trace, options } = this.#c;
		enterOutput(options, "portable", "image writer");
		const image = trace.stage("assemble-image", () => {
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
			return assembleImage(records);
		});
		trace.details.publication = { path: "image" };
		return await writeAndPublish(trace, publication, image);
	}

	async #link(
		modules: ReadonlyArray<Node>,
		publication: Publication,
	): Promise<PublishedProduct> {
		const { trace, store, options, product: native } = this.#c;
		if (native.kind !== "native") throw new Error("a portable build links nothing");
		enterOutput(options, "native", "linker");
		const inputs = modules.map((node) => store.segmentPath(node.bucket!.archive));
		for (const input of [...inputs, ...native.pack.linkInputs]) {
			trace.count("linkInputs");
			trace.count("linkInputBytes", statSync(input).size);
		}
		const reserve = options.development ? this.#reserveBytes(modules) : undefined;
		trace.details.publication = {
			path: "link",
			...(reserve === undefined ? {} : { reserve }),
		};
		const product = await linkAndPublish(trace, {
			...publication,
			pack: native.pack,
			inputs,
			order: modules.flatMap((node) => this.#symbols(node)),
			store,
			...(reserve === undefined ? {} : { reserve }),
		});
		// Modeled now, so the next edit's patch does not pay for it.
		if (options.development)
			trace.stage("model-image", () => this.#openImage(product.digest));
		return product;
	}

	/**
	 * Free text for a development link: up to `RESERVE_BYTES`, as long as all text stays
	 * within `TEXT_LIMIT`, so every BL reaches its target without a veneer and a patch
	 * can place code anywhere in it.
	 */
	#reserveBytes(modules: ReadonlyArray<Node>): number {
		let text = this.#c.session.unreservedTextBytes;
		if (text === undefined) {
			// Archives hold more than their text, so this errs toward less reserve.
			text = PACK_TEXT_ALLOWANCE;
			for (const node of modules) {
				if (node.families === undefined)
					text += statSync(this.#c.store.segmentPath(node.bucket!.archive)).size;
				else
					for (const { state } of node.families)
						text += state.output.kind === "native" ? state.output.textSize : 0;
			}
		}
		const room = Math.floor((TEXT_LIMIT - text) / RESERVE_GRANULE) * RESERVE_GRANULE;
		const bytes = Math.min(RESERVE_BYTES, room);
		return bytes >= RESERVE_GRANULE ? bytes : 0;
	}

	#openImage(digest: string): PublishedImage | string {
		const { session, output } = this.#c;
		session.image = undefined;
		try {
			const image = PublishedImage.open(output, digest);
			session.image = image;
			session.unreservedTextBytes = image.unreservedTextBytes;
			return image;
		} catch (error) {
			if (error instanceof PatchDeclined) return error.message;
			throw error;
		}
	}

	/**
	 * Publishes by patching the previous executable when this build changed only the
	 * code of families it already holds. Returns undefined, with the reason in the
	 * trace, when the build has to link instead.
	 */
	async #patch(
		modules: ReadonlyArray<Node>,
		publication: Publication,
	): Promise<PublishedProduct | undefined> {
		const { trace, session, previous, output, options } = this.#c;
		enterOutput(options, "native", "executable patcher");
		const decline = (reason: string) => {
			trace.details.patchDeclined = reason;
			return undefined;
		};
		if (previous === undefined) return decline("no previous product");
		const { head, identities } = previous;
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
				return decline("the executable is not verified as the recorded product");
			const opened = trace.stage("model-image", () =>
				this.#openImage(head.product.digest),
			);
			if (typeof opened === "string") return decline(opened);
			if (!sameIdentity(opened.identity, recorded.identity))
				return decline("the executable changed while it was modeled");
			image = opened;
		}
		if (
			modules.length !== head.modules.length ||
			modules.some((node, index) => node.id !== head.modules[index]!.id)
		)
			return decline("the module graph changed");
		const changes = this.#familyChanges(modules);
		if (typeof changes === "string") return decline(changes);
		if (changes.length === 0) {
			trace.details.publication = { path: "kept" };
			return republish(trace, publication, {
				path: output,
				digest: image.digest,
				size: image.identity.size,
				identity: image.identity,
			});
		}
		const prepared = trace.stage("patch-plan", () => {
			try {
				return image.prepare({ changes, callers: callersOf(head) });
			} catch (error) {
				if (error instanceof PatchDeclined) return error.message;
				throw error;
			}
		});
		if (typeof prepared === "string") return decline(prepared);
		trace.details.publication = { path: "patch", ...prepared.stats };
		try {
			return await patchAndPublish(trace, publication, image, prepared);
		} catch (error) {
			if (error instanceof PatchDeclined) return decline(error.message);
			throw error;
		}
	}

	/**
	 * The families whose object differs from the one the published product holds, with
	 * both objects, or the reason that is not a code-only change.
	 */
	#familyChanges(modules: ReadonlyArray<Node>): Array<FamilyChange> | string {
		const changes: Array<FamilyChange> = [];
		for (const node of modules) {
			if (node.families === undefined) continue;
			const prior = node.prior;
			if (prior === undefined) return `${node.id} is new`;
			if (!sameList(this.#symbols(node), prior.symbols))
				return `the families of ${node.id} changed`;
			const record =
				prior.digest === node.digest ? this.#moduleRecord(node) : this.#priorRecord(node);
			const published = new Map(
				((record && linkedFamilies(record, prior)) ?? []).map((family) => [
					family.output.symbol,
					family.output,
				]),
			);
			for (const { state } of node.families) {
				const before = published.get(state.output.symbol);
				if (before === undefined)
					return `no record of ${state.output.symbol} as published`;
				if (before.object === state.output.object) continue;
				const previousObject = this.#member(before);
				const nextObject = this.#member(state.output);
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
	 * import edges alone, so on the previous head's graph it is the head's order and
	 * an edit walks nothing.
	 */
	#linkOrder(): Array<Node> {
		if (this.#headGraph)
			return this.#c.previous!.head.modules.map((module) => this.#nodes.get(module.id)!);
		const entry = [...this.#nodes.values()].find((node) => node.role === "entry")!;
		const ordered: Array<Node> = [];
		const visited = new Set([entry.id]);
		// Iterative, because an import chain can be as long as the program.
		const stack = [{ node: entry, next: 0 }];
		while (stack.length > 0) {
			this.#c.trace.count("linkOrderSteps");
			const top = stack.at(-1)!;
			const imports = top.node.imports!;
			if (top.next === imports.length) {
				ordered.push(top.node);
				stack.pop();
				continue;
			}
			const imported = this.#nodes.get(imports[top.next++]!)!;
			if (visited.has(imported.id)) continue;
			visited.add(imported.id);
			stack.push({ node: imported, next: 0 });
		}
		if (ordered.length !== this.#nodes.size)
			throw new Error(
				`${this.#nodes.size - ordered.length} modules are not reachable from the entry`,
			);
		return ordered;
	}

	/** The first observed input whose bytes on disk differ from what this build read. */
	#changedInput(observations: ReadonlyArray<Observation>): string | undefined {
		for (const observation of observations) {
			this.#c.trace.count("inputsRechecked");
			if (!this.#observer.holds(observation.path, observation.digest))
				return observation.path;
		}
		return undefined;
	}

	#symbols(node: Node): Array<string> {
		if (node.families) return node.families.map((family) => family.state.output.symbol);
		return [...node.prior!.symbols];
	}

	/** Counts families whose object differs from the one the previous product linked under their symbol. */
	#countChangedObjects(): void {
		for (const node of this.#nodes.values()) {
			if (!node.families) continue;
			const linked = new Map<string, string>();
			const prior = node.prior;
			if (prior) {
				const record =
					prior.digest === node.digest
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
			const members = membersDigest(families.map((family) => family.state.output.object));
			const segment = families[0]?.state.output.segment;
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
				const bytes = this.#member(family.state.output);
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

	/** The previous bucket, when this build resolved the same members in the same order. */
	#reusableBucket(node: Node): Bucket | undefined {
		const prior = node.prior?.bucket;
		if (!prior || !node.families) return undefined;
		const members = membersDigest(
			node.families.map((family) => family.state.output.object),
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

	#segment(digest: string): { bytes: Uint8Array; identity: FileIdentity } | undefined {
		let segment = this.#segments.get(digest);
		if (segment === undefined) {
			segment = this.#c.store.verifiedSegment(digest) ?? null;
			this.#segments.set(digest, segment);
			this.#c.trace.count("segmentReads");
			this.#c.trace.count("segmentBytesRead", segment?.bytes.length ?? 0);
		}
		return segment ?? undefined;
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
	#persistModules(modules: ReadonlyArray<Node>): void {
		const { options, compiler } = this.#c;
		if (options.persistence === "off") return;
		const records: Array<{ kind: string; key: string; value: unknown }> = [];
		for (const node of modules) {
			if (!node.changed || !node.outline || !node.families) continue;
			const current = node.families.map((family) => family.state);
			const keys = new Set(current.map((family) => family.key));
			const older = (this.#moduleRecord(node)?.families ?? []).filter(
				(family) => !keys.has(family.key),
			);
			const record: ModuleRecord = {
				outline: node.outline,
				// Bounded, so a module edited many times does not grow its record forever.
				families: [...current, ...older].slice(0, current.length * 2 + 16),
			};
			records.push({ kind: "module", key: moduleKey(compiler, node), value: record });
		}
		this.#writeRecords(records);
	}

	/** Writes the head of a product about to be published. */
	#persistHead(
		modules: ReadonlyArray<Node>,
		observations: ReadonlyArray<Observation>,
		product: CommittedProduct,
	): void {
		const { options, productKey } = this.#c;
		if (options.persistence === "off") return;
		const head: ProductHead = {
			schema: 4,
			root: this.#rootDirectory,
			entry: this.#c.entry,
			observations,
			modules: modules.map((node) => ({
				id: node.id,
				path: node.path,
				role: node.role,
				digest: node.digest,
				imports: node.outline
					? node.outline.imports.map((record) => ({
							module: resolveSpecifier(node.id, record.specifier)!,
							names: record.names,
						}))
					: node.prior!.imports,
				exports: node.exports ?? node.prior!.exports,
				reads: node.outline ? familyReads(node.outline) : node.prior!.reads,
				constants: (node.outline?.constants ?? node.prior!.constants).map(({ name }) => ({
					name,
					...this.#constants!.get(bindingKey(node.id, name))!,
				})),
				symbols: this.#symbols(node),
				bucket: node.bucket!,
			})),
			product: {
				digest: product.digest,
				size: product.size,
				placement: options.development ? "development" : "production",
			},
		};
		this.#head = head;
		this.#writeRecords([{ kind: "product", key: productKey, value: head }]);
	}

	#writeRecords(records: ReadonlyArray<{ kind: string; key: string; value: unknown }>) {
		const { options, store, trace } = this.#c;
		if (options.persistence === "keys") {
			// Encode exactly what would be written, without writing it.
			let encoded = 0;
			for (const record of records) encoded += JSON.stringify(record.value).length;
			trace.details.encodedRecordBytes =
				Number(trace.details.encodedRecordBytes ?? 0) + encoded;
			return;
		}
		for (const record of records) store.putRecord(record.kind, record.key, record.value);
	}

	/** Records the identities of the product now at the destination and of its archives. */
	#published(modules: ReadonlyArray<Node>, product: PublishedProduct): void {
		const head = this.#head;
		if (head === undefined) return;
		const archives: Record<string, FileIdentity> = {};
		for (const node of modules) {
			const identity = this.#archiveIdentities.get(node.bucket!.archive);
			if (identity) archives[node.bucket!.archive] = identity;
		}
		this.#recordIdentities(head, product, archives);
	}

	/**
	 * Records the identities a later build trusts instead of hashing. Written after
	 * every file they describe, so its write time follows each of their identities; see
	 * `unchangedSince`. They only save that build the hashing, so a store that cannot
	 * take them leaves the published product and its committed head in place and the
	 * build successful: the identities recorded earlier, if any, vouch for files by
	 * digest and stay true.
	 */
	#recordIdentities(
		head: ProductHead,
		product: PublishedProduct,
		archives: Readonly<Record<string, FileIdentity>>,
	): void {
		const { options, durable, productKey, trace } = this.#c;
		const value: Identities = {
			product: { digest: product.digest, identity: product.identity },
			archives,
		};
		if (options.persistence === "keys") {
			trace.details.encodedRecordBytes =
				Number(trace.details.encodedRecordBytes ?? 0) + JSON.stringify(value).length;
			return;
		}
		if (durable === undefined) return;
		try {
			const writtenNs = durable.putLocal("identities", productKey, value);
			this.committed = { head, identities: { value, writtenNs } };
		} catch (error) {
			trace.details.identitiesNotRecorded =
				error instanceof Error ? error.message : String(error);
			this.committed = { head, identities: undefined };
		}
	}

	#finish(mode: BuildMode, product: PublishedProduct): BuildOutcome {
		const { trace, store } = this.#c;
		if (this.#c.options.listFamilies) this.#listFamilies();
		// Copied after the listing, so they cover every store read of the build.
		Object.assign(trace.counters, {
			recordReads: store.counters.recordReads,
			recordBytesRead: store.counters.recordBytesRead,
			damagedRecords: store.counters.damagedRecords,
			recordWrites: store.counters.recordWrites,
			staleLocalRecords: store.counters.staleLocalRecords,
			temporariesReclaimed: store.counters.temporariesReclaimed,
			blobReads: store.counters.blobReads,
			blobWrites: store.counters.blobWrites,
			outputBytes:
				trace.counters.outputBytes +
				store.counters.blobBytesWritten +
				store.counters.segmentBytesWritten +
				store.counters.recordBytesWritten,
		});
		trace.counters.segmentWrites += store.counters.segmentWrites;
		// Validation hashing only: observed inputs, verified store reads and the product.
		trace.counters.bytesHashed =
			trace.counters.sourceBytesRead +
			trace.counters.inputBytesRechecked +
			store.counters.recordBytesRead +
			store.counters.segmentBytesRead +
			store.counters.blobBytesRead +
			trace.counters.productBytesHashed;
		trace.details.mode = mode;
		trace.details.storeCounters = { ...store.counters };
		return { mode, product, trace };
	}

	/** Lists every family of the product in the trace, reading the records of reused modules. */
	#listFamilies(): void {
		const { trace } = this.#c;
		for (const node of this.#nodes.values()) {
			const families: ReadonlyArray<{
				state: FamilyState;
				fresh: boolean;
				action?: "reused-product" | "reused-record";
			}> = node.families ?? this.#currentFamilies(node, "reused-product");
			for (const family of families) {
				const output = node.emitted.get(family.state.name);
				const record = family.state.output;
				trace.families.push({
					id: `${node.id}#${family.state.name}`,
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
		node: Node,
		action: "reused-product" | "reused-record",
	): Array<{ state: FamilyState; fresh: boolean; action: typeof action }> {
		const prior = node.prior;
		const record = this.#readModuleRecord(node);
		const current = prior && record && linkedFamilies(record, prior);
		return (current ?? []).map((state) => ({ state, fresh: false, action }));
	}
}

/**
 * The record key of one family: its body digest plus every input that shapes its
 * bytes, so an edit to a sibling in the same file leaves the key unchanged.
 */
function familyRecordKey(
	compiler: string,
	node: { id: string; role: ModuleRole },
	summary: FamilySummary,
	inputs: FamilyInputs,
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
	const members = membersDigest(current.map((family) => family.output.object));
	return members === prior.bucket.members ? current : undefined;
}

function moduleKey(
	compiler: string,
	node: { id: string; role: ModuleRole; digest: string },
): string {
	return recordKey(compiler, "module", node.id, node.role, node.digest);
}

function membersDigest(objects: ReadonlyArray<string>): string {
	return sha256(objects.join("\n"));
}

function toRecord(output: FamilyOutput): FamilyRecord {
	const { worker: _worker, name: _name, ...record } = output;
	return record;
}

/** Previous-head edges from a module or constant to what consumes it. */
interface Consumers {
	/** By imported module: each importer and the names it imports from it. */
	readonly importers: Map<string, Array<{ node: Node; names: ReadonlyArray<string> }>>;
	/** By constant binding: modules whose families read it. */
	readonly readers: Map<string, Array<Node>>;
	/** By constant binding: constants whose initializers read it. */
	readonly constantReaders: Map<string, Array<string>>;
}

/**
 * Export names whose interface an importer compiles against changed: added, removed,
 * or of another kind or symbol. A constant's value is a fact of its own, which
 * reopens its readers when it changes, so a changed definition alone counts here
 * only when it changes the kind.
 */
function changedExports(
	before: ModuleOutline["exports"],
	after: ModuleOutline["exports"],
): Set<string> {
	const shape = (entry: ModuleOutline["exports"][number]) =>
		entry.interface.kind === "function"
			? `function ${entry.interface.symbol}`
			: entry.interface.kind;
	const previous = new Map(before.map((entry) => [entry.name, shape(entry)]));
	const names = new Set<string>();
	for (const entry of after) {
		if (previous.get(entry.name) !== shape(entry)) names.add(entry.name);
		previous.delete(entry.name);
	}
	for (const name of previous.keys()) names.add(name);
	return names;
}

/** Bindings of the module constants a module's families read. */
function familyReads(outline: ModuleOutline): Array<string> {
	const reads = new Set<string>();
	for (const family of outline.families) {
		for (const read of family.reads) {
			const target =
				read.specifier === null
					? outline.id
					: resolveSpecifier(outline.id, read.specifier);
			if (target !== undefined) reads.add(bindingKey(target, read.name));
		}
	}
	return [...reads].sort();
}

function sameList(left: ReadonlyArray<string>, right: ReadonlyArray<string>): boolean {
	return (
		left.length === right.length && left.every((value, index) => value === right[index])
	);
}

/**
 * For a family symbol, the symbols whose code may reference it directly: those of its
 * own module and of the modules importing it, since no module re-exports.
 */
function callersOf(head: ProductHead): (symbol: string) => Array<string> {
	const owners = new Map<string, HeadModule>();
	const importers = new Map<string, Array<HeadModule>>();
	for (const module of head.modules) {
		for (const symbol of module.symbols) owners.set(symbol, module);
		for (const use of module.imports) {
			const list = importers.get(use.module);
			if (list) list.push(module);
			else importers.set(use.module, [module]);
		}
	}
	return (symbol) => {
		const owner = owners.get(symbol);
		if (owner === undefined) throw new Error(`${symbol} is in no module of the product`);
		return [owner, ...(importers.get(owner.id) ?? [])].flatMap(
			(module) => module.symbols,
		);
	};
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

/** Compile cost model, measured on the generated graphs: about 0.25 us per source byte. */
function estimateCompileUs(sourceBytes: number): number {
	return sourceBytes / 4;
}

function estimateEmitUs(families: number): number {
	return 50 * families;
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

/**
 * How much earlier than the read an input's recorded change time must lie before
 * its identity is trusted, so a write in the same timestamp tick as the one before
 * the read is never mistaken for no write. It covers file systems that stamp whole
 * seconds; an input edited within it is simply read again.
 */
const TIMESTAMP_MARGIN_NS = 1_000_000_000n;

/** An input's bytes, or null when nothing readable is at that path, with its identity before the read. */
function readInputState(file: string): InputState {
	const takenNs = BigInt(Date.now()) * 1_000_000n - TIMESTAMP_MARGIN_NS;
	let fd: number;
	try {
		fd = openSync(file, "r");
	} catch (error) {
		if (!isAbsent(error)) throw error;
		return { identity: undefined, bytes: null, digest: null, takenNs };
	}
	try {
		const stat = fstatSync(fd, { bigint: true });
		if (!stat.isFile())
			return { identity: fileIdentity(stat), bytes: null, digest: null, takenNs };
		const bytes = readFileSync(fd);
		return { identity: fileIdentity(stat), bytes, digest: sha256(bytes), takenNs };
	} finally {
		closeSync(fd);
	}
}

/**
 * Whether an input still holds what `known` read: still absent, or the same file
 * with the same identity, by `unchangedSince`. Symbolic links are followed, so a
 * link retargeted to another file changes the identity too.
 */
function unchangedInput(file: string, known: InputState): boolean {
	let current: FileIdentity | undefined;
	try {
		const stat = statSync(file, { bigint: true, throwIfNoEntry: false });
		current = stat && fileIdentity(stat);
	} catch (error) {
		if (!isAbsent(error)) throw error;
	}
	if (current === undefined || known.identity === undefined)
		return current === known.identity;
	return unchangedSince(current, known.identity, known.takenNs);
}

function isAbsent(error: unknown): boolean {
	const code = (error as NodeJS.ErrnoException).code;
	return code === "ENOENT" || code === "ENOTDIR" || code === "EISDIR";
}

/**
 * Finds the governing package.json of a file and requires ESM. Every probed
 * candidate, present or absent, becomes an observation of the product.
 */
function packageScope(
	file: string,
	observer: Observer,
): { root: string; module: boolean } {
	let directory = path.dirname(file);
	for (;;) {
		const manifest = path.join(directory, "package.json");
		const candidate = observer.read(manifest);
		if (candidate.bytes !== null) {
			let type: unknown;
			try {
				type = (
					JSON.parse(new TextDecoder().decode(candidate.bytes)) as { type?: unknown }
				).type;
			} catch (error) {
				throw new CompileError([
					{
						file: manifest,
						line: 1,
						column: 1,
						message: `invalid package.json: ${String(error)}`,
					},
				]);
			}
			return { root: directory, module: type === "module" };
		}
		const parent = path.dirname(directory);
		if (parent === directory) return { root: path.dirname(file), module: false };
		directory = parent;
	}
}
