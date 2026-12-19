import {
	accessSync,
	constants,
	lstatSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import {
	familyInputs,
	localInputs,
	solveProgram,
	verifySymbolClosure,
} from "../compiler/compile.ts";
import type {
	FamilyInputs,
	FamilySummary,
	ModuleOutline,
	ProgramFacts,
	TargetOptions,
} from "../compiler/compile.ts";
import { CompileError } from "../compiler/diagnostics.ts";
import type { Diagnostic } from "../compiler/diagnostics.ts";
import { resolveSpecifier } from "../compiler/graph.ts";
import type { ExportInterface, ModuleRole } from "../compiler/graph.ts";
import { recordKey, segmentPayload, sha256, Store } from "../store/store.ts";
import { compilerIdentity } from "./identity.ts";
import { linkAndPublish } from "./link.ts";
import type { PublishFault, PublishedProduct } from "./link.ts";
import { readPack } from "./pack.ts";
import type { RuntimePack } from "./pack.ts";
import { Scheduler } from "./pool.ts";
import type { JobResult, SchedulePolicy } from "./pool.ts";
import type { FamilyOutput, JobRequest } from "./protocol.ts";
import { Trace } from "./trace.ts";

/**
 * `full` keeps every record; `keys` computes record keys and encodes records but
 * writes none; `off` computes no keys, reads no records and links from a scratch
 * directory, so it measures what persistence costs a cold build.
 */
export type Persistence = "full" | "keys" | "off";

export type BuildFault = "duplicate-late-reply" | PublishFault;

export interface BuildOptions {
	readonly entry: string;
	readonly output: string;
	readonly pack: string;
	readonly store: string;
	readonly schedule: SchedulePolicy;
	readonly persistence: Persistence;
	/** Test-only seed that shuffles job order and delays completions. */
	readonly perturb?: number;
	readonly fault?: BuildFault;
	readonly measureTransport?: boolean;
	/** Lists every family of the product in the trace, reading records of reused modules. */
	readonly listFamilies?: boolean;
}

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
type FamilyRecord = Omit<FamilyOutput, "worker" | "name">;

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

interface HeadModule {
	readonly id: string;
	readonly path: string;
	readonly role: ModuleRole;
	readonly digest: string;
	readonly imports: ReadonlyArray<string>;
	readonly exports: ModuleOutline["exports"];
	readonly symbols: ReadonlyArray<string>;
	readonly bucket: Bucket;
}

/**
 * The snapshot a later build validates before it opens anything: every observed
 * input, the module graph with interfaces and link order, one bucket per module and
 * the published product. Family records stay in per-module records, so the head
 * stays small and an unchanged build reads nothing else.
 */
interface ProductHead {
	readonly schema: 2;
	readonly root: string;
	readonly entry: string;
	readonly observations: ReadonlyArray<Observation>;
	/** In link order. */
	readonly modules: ReadonlyArray<HeadModule>;
	readonly product: { readonly digest: string; readonly size: number };
}

/** Reads each input at most once per build and remembers which ones the product depends on. */
class Observer {
	readonly #trace: Trace;
	readonly #seen = new Map<string, { bytes: Uint8Array | null; digest: string | null }>();
	readonly #used = new Set<string>();

	constructor(trace: Trace) {
		this.#trace = trace;
	}

	/** Validates an observation without making it part of the new product. */
	peek(file: string): { bytes: Uint8Array | null; digest: string | null } {
		let seen = this.#seen.get(file);
		if (seen) return seen;
		const bytes = readInput(file);
		this.#trace.count("sourceChecks");
		this.#trace.count("sourceBytesRead", bytes?.length ?? 0);
		seen = { bytes, digest: bytes === null ? null : sha256(bytes) };
		this.#seen.set(file, seen);
		return seen;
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
 * State a resident watch session keeps between builds: warm workers and the head
 * of the last published product, so a rebuild neither restarts threads nor rereads
 * the head. Every build still validates all inputs from their bytes. Without
 * persistence the session owns a scratch store that exists only to hand objects to
 * ld; workers keep writing to the root they started with, so it lives as long as
 * they do.
 */
export class BuildSession {
	head: ProductHead | undefined;
	#scheduler: Scheduler | undefined;
	#scratch: string | undefined;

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
			...(options.fault === "duplicate-late-reply" ? { fault: options.fault } : {}),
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
	const store = new Store(active.storeRoot(options));
	const durable = persist === "full" ? store : undefined;
	const scheduler = active.scheduler(options);
	try {
		const compiler = trace.stage("identity", compilerIdentity);
		const pack = trace.stage("pack", () => readPack(options.pack));
		const target: TargetOptions = { minimumOs: pack.minimumOs, sdk: pack.sdk.version };
		const entry = path.resolve(options.entry);
		const output = path.resolve(options.output);
		const productKey = recordKey(compiler, "product", entry, output, pack.identity);
		const previous =
			session?.head ?? trace.stage("head", () => readHead(durable, productKey));
		const run = new BuildRun({
			options,
			trace,
			store,
			durable,
			scheduler,
			compiler,
			target,
			pack,
			entry,
			output,
			productKey,
			previous,
		});
		const outcome = await run.execute();
		if (session && persist === "full") session.head = run.committedHead;
		return outcome;
	} finally {
		if (ownSession) await trace.stageAsync("shutdown", () => active.close());
	}
}

function readHead(store: Store | undefined, key: string): ProductHead | undefined {
	const head = store?.getRecord<ProductHead>("product", key);
	return head?.schema === 2 ? head : undefined;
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
	readonly trace: Trace;
	readonly store: Store;
	readonly durable: Store | undefined;
	readonly scheduler: Scheduler;
	readonly compiler: string;
	readonly target: TargetOptions;
	readonly pack: RuntimePack;
	readonly entry: string;
	readonly output: string;
	readonly productKey: string;
	readonly previous: ProductHead | undefined;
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
	readonly #segments = new Map<string, Uint8Array | null>();
	readonly #freshSegments = new Map<string, number>();
	/** Objects whose stored bytes failed verification: no record may supply them again. */
	readonly #unreadable = new Set<string>();
	/** Solved once per build, only when some module defines or reads constants. */
	#program: ProgramFacts | undefined;
	/** Modules whose resolution waits for the program's facts. */
	readonly #deferred = new Set<Node>();
	#observations: Array<Observation> | undefined;
	#rootDirectory = "";
	committedHead: ProductHead | undefined;

	constructor(context: RunContext) {
		this.#c = context;
		this.#observer = new Observer(context.trace);
	}

	async execute(): Promise<BuildOutcome> {
		const { trace, previous } = this.#c;
		this.#c.scheduler.begin(trace);
		if (previous) {
			const changed = trace.stage("validate-inputs", () =>
				previous.observations.filter(
					(entry) => this.#observer.peek(entry.path).digest !== entry.digest,
				),
			);
			trace.details.changedInputs = changed.map((entry) => entry.path);
			trace.count("changedFiles", changed.length);
			if (changed.length === 0) {
				const intact = trace.stage("verify-product", () =>
					productIntact(this.#c.output, previous.product, trace),
				);
				if (intact) {
					trace.mark("records");
					trace.mark("published");
					this.committedHead = previous;
					return this.#finish("unchanged", { path: this.#c.output, ...previous.product });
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
	 * changed modules, and widen to importers only when an interface changed. A
	 * changed import list falls back to rediscovery, which rebuilds the edges.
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
		for (const prior of previous.modules) {
			const observed = this.#observer.peek(prior.path);
			if (observed.bytes === null || observed.digest === null)
				return await this.#rediscover();
			const node = this.#createNode(prior.id, prior.path, prior.role, observed, prior);
			if (!dirty.includes(prior.id)) {
				node.exports = prior.exports;
				node.imports = prior.imports;
				node.bucket = prior.bucket;
			}
		}
		trace.details.dirtyModules = [...dirty];
		await trace.stageAsync("discover", async () => {
			for (const id of dirty) this.#compile(this.#nodes.get(id)!, { want: [] });
			await this.#drain();
		});
		for (const id of dirty) {
			const node = this.#nodes.get(id)!;
			if (!sameList(node.imports!, node.prior!.imports)) {
				trace.details.rediscoverBecause = `imports of ${id} changed`;
				return await this.#rediscover();
			}
			// A constant's value flows through re-exported constants to transitive
			// importers, so only a full visit finds every family that reads it.
			if (
				!sameJson(constantExports(node.exports!), constantExports(node.prior!.exports))
			) {
				trace.details.rediscoverBecause = `constants of ${id} changed`;
				return await this.#rediscover();
			}
		}
		await trace.stageAsync("emit", async () => {
			for (const id of dirty) {
				const node = this.#nodes.get(id)!;
				this.#resolve(node);
				if (!sameJson(node.exports, node.prior!.exports)) {
					for (const importer of this.#importersOf(id)) this.#reopen(importer);
				}
			}
			await this.#drain();
		});
		return await this.#publish();
	}

	/** Visits the graph from the entry, reusing outlines and families by record key. */
	async #rediscover(): Promise<BuildOutcome> {
		const { trace } = this.#c;
		this.#nodes.clear();
		this.#waiters.clear();
		this.#program = undefined;
		this.#deferred.clear();
		this.#observations = undefined;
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
		const prior = this.#c.previous?.modules.find(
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

	#adoptOutline(node: Node, outline: ModuleOutline): void {
		node.outline = outline;
		node.exports = outline.exports;
		node.imports = outline.imports.map((record) =>
			resolveSpecifier(node.id, record.specifier)!,
		);
		if (this.#observations === undefined) {
			for (const record of outline.imports) {
				this.#visit(resolveSpecifier(node.id, record.specifier)!, "dependency", {
					id: node.id,
					line: record.line,
					column: record.column,
					specifier: record.specifier,
				});
			}
			this.#resolve(node);
		}
		for (const waiter of this.#waiters.get(node.id) ?? []) this.#resolve(waiter);
		this.#waiters.delete(node.id);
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
					target: this.#c.target,
				},
				{
					costUs: estimateCompileUs(node.source.length),
					...(parent === undefined ? {} : { parent }),
				},
			).then((result) => {
				node.owner = result.participant;
				for (const family of result.reply.emitted) node.emitted.set(family.name, family);
				if (node.outline === undefined) {
					node.changed = true;
					this.#adoptOutline(node, result.reply.outline!);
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

	/** Re-resolves an unchanged module whose imported interfaces changed. */
	#reopen(node: Node): void {
		this.#c.trace.count("modulesReopened");
		// A changed module resolves after every outline arrived, so it already read the new interfaces.
		if (node.resolving) return;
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

	#importersOf(id: string): Array<Node> {
		return [...this.#nodes.values()].filter((node) => node.imports?.includes(id));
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
		if (this.#program === undefined && this.#needsProgram(node)) {
			this.#deferred.add(node);
			return;
		}
		node.resolving = true;
		const { trace, compiler, target, options } = this.#c;
		for (const record of node.outline.imports) {
			const imported = resolveSpecifier(node.id, record.specifier)!;
			for (const name of record.names) {
				if (this.#interfaceOf(imported, name).kind === "missing") {
					this.#diagnostics.push({
						file: node.id,
						line: record.line,
						column: record.column,
						message: `${JSON.stringify(record.specifier)} has no export \`${name}\``,
					});
				}
			}
		}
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
					: familyRecordKey(compiler, node, summary, inputs, target);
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
						target,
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
					target,
				},
				{ costUs: estimateCompileUs(node.source.length) },
			).then((result) => {
				node.owner = result.participant;
				complete(result.reply.emitted);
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
	 * callee's interface; constant values come from the program.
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
					: familyInputs(this.#program!, outline, summary).constants,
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
		this.#program = solveProgram(
			nodes.find((node) => node.role === "entry")!.id,
			new Map(nodes.map((node) => [node.id, node.outline!])),
		);
		this.#c.trace.count("programSolves");
		this.#c.trace.count("solverVisits", this.#program.visits);
		const reported = new Set(
			this.#diagnostics.map((diagnostic) => JSON.stringify(diagnostic)),
		);
		for (const diagnostic of this.#program.diagnostics) {
			if (!reported.has(JSON.stringify(diagnostic))) this.#diagnostics.push(diagnostic);
		}
		this.#rethrow();
		const deferred = [...this.#deferred];
		this.#deferred.clear();
		for (const node of deferred) this.#resolve(node);
	}

	#moduleRecord(node: Node): ModuleRecord | undefined {
		if (!node.recordLoaded) {
			node.recordLoaded = true;
			node.record = this.#c.durable?.getRecord<ModuleRecord>(
				"module",
				moduleKey(this.#c.compiler, node),
			);
		}
		return node.record;
	}

	/** The record of the module's previous revision, whose unchanged families still match by key. */
	#priorRecord(node: Node): ModuleRecord | undefined {
		if (!node.prior || node.prior.digest === node.digest) return undefined;
		if (!node.priorRecordLoaded) {
			node.priorRecordLoaded = true;
			node.priorRecord = this.#c.durable?.getRecord<ModuleRecord>(
				"module",
				moduleKey(this.#c.compiler, {
					id: node.id,
					role: node.role,
					digest: node.prior.digest,
				}),
			);
		}
		return node.priorRecord;
	}

	async #run(
		request: JobRequest,
		placement: Parameters<Scheduler["run"]>[1],
	): Promise<JobResult> {
		return await this.#c.scheduler.run(request, placement);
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

	#rethrow(): void {
		const diagnostics = [...this.#diagnostics];
		for (const failure of this.#failures) {
			if (failure instanceof CompileError) diagnostics.push(...failure.diagnostics);
			else throw failure;
		}
		if (diagnostics.length > 0) {
			throw new CompileError(
				diagnostics.sort(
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
		const { trace, store, scheduler } = this.#c;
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
		await trace.stageAsync("release", () => scheduler.releaseAll());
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
		const inputs = modules.map((node) => store.segmentPath(node.bucket!.archive));
		for (const input of [...inputs, ...this.#c.pack.linkInputs]) {
			trace.count("linkInputs");
			trace.count("linkInputBytes", statSync(input).size);
		}
		this.#countChangedObjects();
		const observations = this.#observations ?? this.#observer.observations();
		const { fault } = this.#c.options;
		const product = linkAndPublish(trace, {
			pack: this.#c.pack,
			inputs,
			order: modules.flatMap((node) => this.#symbols(node)),
			output: this.#c.output,
			store,
			changedInput: () =>
				trace.stage("recheck-inputs", () => this.#changedInput(observations)),
			commit: (published) =>
				trace.stage("persist", () => this.#persist(modules, observations, published)),
			...(fault === undefined || fault === "duplicate-late-reply" ? {} : { fault }),
		});
		return this.#finish(
			modules.some((node) => node.compileJob !== undefined || node.changed) ||
				trace.counters.emissions > 0
				? "built"
				: "relinked",
			product,
		);
	}

	/**
	 * Modules in JavaScript evaluation order: depth first from the entry, each module
	 * after the modules it imports, in the order its source imports them. Discovery
	 * follows whichever compile reply arrives first, so linking in discovery order
	 * would make the executable depend on the schedule.
	 */
	#linkOrder(): Array<Node> {
		const entry = [...this.#nodes.values()].find((node) => node.role === "entry")!;
		const ordered: Array<Node> = [];
		const visited = new Set([entry.id]);
		// Iterative, because an import chain can be as long as the program.
		const stack = [{ node: entry, next: 0 }];
		while (stack.length > 0) {
			const top = stack.at(-1)!;
			const imports = top.node.imports ?? top.node.prior!.imports;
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
		const { trace } = this.#c;
		for (const observation of observations) {
			const bytes = readInput(observation.path);
			trace.count("inputsRechecked");
			trace.count("inputBytesRechecked", bytes?.length ?? 0);
			if ((bytes === null ? null : sha256(bytes)) !== observation.digest)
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

	#verifyArchive(digest: string): boolean {
		if (this.#freshSegments.has(digest)) return true;
		const bytes = this.#segment(digest);
		this.#c.trace.count("linkInputsVerified");
		this.#c.trace.count("linkInputBytesVerified", bytes?.length ?? 0);
		return bytes !== undefined;
	}

	#segment(digest: string): Uint8Array | undefined {
		let bytes = this.#segments.get(digest);
		if (bytes === undefined) {
			bytes = this.#c.store.readSegment(digest) ?? null;
			this.#segments.set(digest, bytes);
			this.#c.trace.count("segmentReads");
			this.#c.trace.count("segmentBytesRead", bytes?.length ?? 0);
		}
		return bytes ?? undefined;
	}

	#member(output: FamilyRecord): Uint8Array | undefined {
		const segment = this.#segment(output.segment);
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

	#persist(
		modules: ReadonlyArray<Node>,
		observations: ReadonlyArray<Observation>,
		product: PublishedProduct,
	): void {
		const { options, compiler, productKey, store, trace } = this.#c;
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
		const head: ProductHead = {
			schema: 2,
			root: this.#rootDirectory,
			entry: this.#c.entry,
			observations,
			modules: modules.map((node) => ({
				id: node.id,
				path: node.path,
				role: node.role,
				digest: node.digest,
				imports: node.imports ?? node.prior!.imports,
				exports: node.exports ?? node.prior!.exports,
				symbols: this.#symbols(node),
				bucket: node.bucket!,
			})),
			product: { digest: product.digest, size: product.size },
		};
		records.push({ kind: "product", key: productKey, value: head });
		if (options.persistence === "keys") {
			// Encode exactly what would be written, without writing it.
			let encoded = 0;
			for (const record of records) encoded += JSON.stringify(record.value).length;
			trace.details.encodedRecordBytes = encoded;
			return;
		}
		for (const record of records) store.putRecord(record.kind, record.key, record.value);
		this.committedHead = head;
	}

	#finish(mode: BuildMode, product: PublishedProduct): BuildOutcome {
		const { trace, store } = this.#c;
		Object.assign(trace.counters, {
			recordReads: store.counters.recordReads,
			recordWrites: store.counters.recordWrites,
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
			store.counters.segmentBytesRead +
			store.counters.blobBytesRead +
			trace.counters.productBytesHashed;
		trace.details.mode = mode;
		trace.details.storeCounters = { ...store.counters };
		if (!this.#c.options.listFamilies) return { mode, product, trace };
		// Counters are final above: the reads below only describe reused modules in the trace.
		for (const node of this.#nodes.values()) {
			const families: ReadonlyArray<{
				state: FamilyState;
				fresh: boolean;
				action?: "reused-product" | "reused-record";
			}> = node.families ?? this.#currentFamilies(node, "reused-product");
			for (const family of families) {
				const output = node.emitted.get(family.state.name);
				trace.families.push({
					id: `${node.id}#${family.state.name}`,
					symbol: family.state.output.symbol,
					action: family.fresh ? "emitted" : (family.action ?? "reused-record"),
					...(family.fresh && output ? { worker: output.worker } : {}),
					object: family.state.output.object,
					segment: family.state.output.segment,
					offset: family.state.output.offset,
					objectSize: family.state.output.objectSize,
					text: family.state.output.text,
					textSize: family.state.output.textSize,
				});
			}
		}
		return { mode, product, trace };
	}

	/** The families of a module carried over from the previous head, read back from its record. */
	#currentFamilies(
		node: Node,
		action: "reused-product" | "reused-record",
	): Array<{ state: FamilyState; fresh: boolean; action: typeof action }> {
		const prior = node.prior;
		const record = this.#c.durable?.getRecord<ModuleRecord>(
			"module",
			moduleKey(this.#c.compiler, node),
		);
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
	target: TargetOptions,
): string {
	return recordKey(
		compiler,
		"family",
		node.id,
		node.role,
		summary.name,
		summary.body,
		inputs,
		target,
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

function sameList(left: ReadonlyArray<string>, right: ReadonlyArray<string>): boolean {
	return (
		left.length === right.length && left.every((value, index) => value === right[index])
	);
}

function sameJson(left: unknown, right: unknown): boolean {
	return JSON.stringify(left) === JSON.stringify(right);
}

function constantExports(exports: ModuleOutline["exports"]): ModuleOutline["exports"] {
	return exports.filter((entry) => entry.interface.kind === "constant");
}

/** Compile cost model, measured on the generated graphs: about 0.25 us per source byte. */
function estimateCompileUs(sourceBytes: number): number {
	return sourceBytes / 4;
}

function estimateEmitUs(families: number): number {
	return 50 * families;
}

/**
 * Whether the destination still is the published product: a regular file, not a
 * link to one, that this user can execute and that holds the published bytes.
 * Anything else is relinked, so a successful build always leaves a runnable product.
 */
function productIntact(
	output: string,
	product: { readonly digest: string; readonly size: number },
	trace: Trace,
): boolean {
	let bytes: Uint8Array;
	try {
		const stat = lstatSync(output);
		if (!stat.isFile() || stat.size !== product.size) return false;
		accessSync(output, constants.X_OK);
		bytes = readFileSync(output);
	} catch {
		return false;
	}
	trace.count("productBytesHashed", bytes.length);
	return sha256(bytes) === product.digest;
}

/** The bytes of an input, or null when nothing readable is at that path. */
function readInput(file: string): Uint8Array | null {
	try {
		return readFileSync(file);
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code !== "ENOENT" && code !== "EISDIR" && code !== "ENOTDIR") throw error;
		return null;
	}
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
