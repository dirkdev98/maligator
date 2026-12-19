import { readFileSync } from "node:fs";
import * as path from "node:path";
import type { ImportFact, ModuleOutline, TargetOptions } from "../compiler/compile.ts";
import { CompileError } from "../compiler/diagnostics.ts";
import type { Diagnostic } from "../compiler/diagnostics.ts";
import { resolveSpecifier } from "../compiler/graph.ts";
import type { ExportInterface, ModuleRole } from "../compiler/graph.ts";
import { recordKey, sha256, Store } from "../store/store.ts";
import { compilerIdentity } from "./identity.ts";
import { linkAndPublish } from "./link.ts";
import type { PublishedProduct } from "./link.ts";
import { readPack } from "./pack.ts";
import { InProcessExecutor, ThreadPool } from "./pool.ts";
import type { Executor } from "./pool.ts";
import type { FamilyOutput, JobReply, JobRequest } from "./protocol.ts";
import { Trace } from "./trace.ts";

export interface BuildOptions {
	readonly entry: string;
	readonly output: string;
	readonly pack: string;
	readonly store: string;
	/** Worker threads; 0 runs every job on the coordinator thread. */
	readonly workers: number;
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

interface ModuleState {
	readonly id: string;
	readonly role: ModuleRole;
	readonly digest: string;
	readonly outline: ModuleOutline;
}

interface FamilyState {
	readonly module: string;
	readonly name: string;
	readonly key: string;
	readonly facts: ReadonlyArray<ImportFact>;
	readonly output: FamilyOutput;
}

/**
 * The snapshot a later build validates before it opens anything: every observed
 * input, the module graph with its interfaces, each family's record key and the
 * published product. Families are listed in link order.
 */
interface ProductManifest {
	readonly root: string;
	readonly observations: ReadonlyArray<Observation>;
	readonly modules: ReadonlyArray<ModuleState>;
	readonly families: ReadonlyArray<FamilyState>;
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
		let bytes: Uint8Array | null = null;
		try {
			bytes = readFileSync(file);
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			if (code !== "ENOENT" && code !== "EISDIR" && code !== "ENOTDIR") throw error;
		}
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

interface ModuleNode {
	readonly id: string;
	readonly path: string;
	readonly role: ModuleRole;
	readonly digest: string;
	readonly source: Uint8Array;
	outline?: ModuleOutline;
	origin: "product" | "record" | "compiled";
	owner?: number;
	pending: Set<string>;
	readonly emitted: Map<string, FamilyOutput>;
}

export async function build(
	options: BuildOptions,
	trace = new Trace(),
): Promise<BuildOutcome> {
	trace.mark("buildStart");
	const store = new Store(options.store);
	const compiler = trace.stage("identity", compilerIdentity);
	const pack = trace.stage("pack", () => readPack(options.pack));
	const target: TargetOptions = { minimumOs: pack.minimumOs, sdk: pack.sdk.version };
	const entry = path.resolve(options.entry);
	const output = path.resolve(options.output);
	const productKey = recordKey(compiler, "product", entry, output, pack.identity);
	const observer = new Observer(trace);
	const previous = trace.stage("manifest", () =>
		store.getRecord<ProductManifest>("product", productKey),
	);
	const finish = (mode: BuildMode, product: PublishedProduct): BuildOutcome => {
		Object.assign(trace.counters, {
			recordReads: store.counters.recordReads,
			recordWrites: store.counters.recordWrites,
			blobReads: store.counters.blobReads,
			blobWrites: trace.counters.blobWrites + store.counters.blobWrites,
			outputBytes:
				trace.counters.outputBytes +
				store.counters.blobBytesWritten +
				store.counters.recordBytesWritten,
		});
		trace.details.mode = mode;
		trace.details.storeCounters = store.counters;
		return { mode, product, trace };
	};

	if (previous) {
		const changed = trace.stage("validate", () =>
			previous.observations.filter(
				(entry) => observer.peek(entry.path).digest !== entry.digest,
			),
		);
		trace.details.changedInputs = changed.map((entry) => entry.path);
		if (changed.length === 0) {
			const intact = trace.stage("verify-product", () =>
				productIntact(output, previous.product, trace),
			);
			if (intact) {
				trace.mark("records");
				trace.mark("published");
				for (const family of previous.families)
					traceFamily(trace, family, "reused-product");
				return finish("unchanged", { path: output, ...previous.product });
			}
			const objects = trace.stage("verify-records", () =>
				previous.families.map((family) => verifiedObject(store, family.output.object)),
			);
			if (objects.every((object) => object !== undefined)) {
				trace.mark("records");
				for (const family of previous.families)
					traceFamily(trace, family, "reused-product");
				const product = linkAndPublish(trace, {
					pack,
					objects,
					order: previous.families.map((family) => family.output.symbol),
					output,
					store,
				});
				store.putRecord("product", productKey, {
					...previous,
					product: { digest: product.digest, size: product.size },
				});
				return finish("relinked", product);
			}
			// A damaged record falls through: the general path recomputes exactly that family.
		}
	}

	const executor: Executor =
		options.workers === 0
			? new InProcessExecutor(store.root)
			: new ThreadPool(options.workers, store.root, trace);
	// Without a previous product the graph is unknown and every module needs a job,
	// so workers start while the coordinator reads the entry.
	if (previous === undefined && executor instanceof ThreadPool)
		executor.prestart(options.workers);
	try {
		const graph = await trace.stageAsync("discover", () =>
			discover(entry, observer, store, compiler, executor, target, trace, previous),
		);
		const families = await trace.stageAsync("emit", () =>
			resolveFamilies(graph, store, compiler, executor, target, trace, previous),
		);
		trace.mark("records");
		const product = linkAndPublish(trace, {
			pack,
			objects: families.map((family) => store.blobPath(family.output.object)),
			order: families.map((family) => family.output.symbol),
			output,
			store,
		});
		trace.stage("persist", () => {
			for (const node of graph.modules.values()) {
				if (node.origin === "compiled") {
					store.putRecord("module", moduleKey(compiler, node), node.outline!);
				}
			}
			for (const family of families) {
				if (family.fresh) store.putRecord("family", family.key, family.output);
			}
			const manifest: ProductManifest = {
				root: graph.root,
				observations: observer.observations(),
				modules: [...graph.modules.values()].map((node) => ({
					id: node.id,
					role: node.role,
					digest: node.digest,
					outline: node.outline!,
				})),
				families: families.map(({ module, name, key, facts, output }) => ({
					module,
					name,
					key,
					facts,
					output,
				})),
				product: { digest: product.digest, size: product.size },
			};
			store.putRecord("product", productKey, manifest);
		});
		return finish("built", product);
	} finally {
		await trace.stageAsync("shutdown", () => executor.close());
	}
}

function productIntact(
	output: string,
	product: { readonly digest: string; readonly size: number },
	trace: Trace,
): boolean {
	let bytes: Uint8Array;
	try {
		bytes = readFileSync(output);
	} catch {
		return false;
	}
	trace.count("productBytesHashed", bytes.length);
	return bytes.length === product.size && sha256(bytes) === product.digest;
}

function verifiedObject(store: Store, digest: string): string | undefined {
	return store.readBlob(digest) === undefined ? undefined : store.blobPath(digest);
}

function traceFamily(
	trace: Trace,
	family: { module: string; name: string; output: FamilyOutput },
	action: "emitted" | "reused-product" | "reused-record",
): void {
	trace.families.push({
		id: `${family.module}#${family.name}`,
		symbol: family.output.symbol,
		action,
		...(action === "emitted" ? { worker: family.output.worker } : {}),
		object: family.output.object,
		text: family.output.text,
		textSize: family.output.textSize,
	});
}

function moduleKey(
	compiler: string,
	node: { id: string; role: ModuleRole; digest: string },
): string {
	return recordKey(compiler, "module", node.id, node.role, node.digest);
}

interface Graph {
	readonly root: string;
	/** In discovery order: the entry first, then imports breadth-first. */
	readonly modules: Map<string, ModuleNode>;
}

let nextJob = 0;

async function submit(
	executor: Executor,
	owner: number,
	request: JobRequest,
	trace: Trace,
): Promise<JobReply & { ok: true }> {
	trace.count("jobs");
	trace.count(
		"requestBytes",
		(request.type === "compile" ? request.source.length : 0) +
			JSON.stringify(request.facts).length,
	);
	const submittedMs = trace.now();
	const reply = await executor.submit(owner, request);
	trace.jobs.push({
		job: request.job,
		type: request.type,
		module: request.moduleId,
		threadId: reply.threadId,
		submittedMs,
		repliedMs: trace.now(),
		analyzeMs: reply.ok ? reply.stats.analyzeMs : undefined,
		emitMs: reply.ok ? reply.stats.emitMs : undefined,
	});
	trace.count("replyBytes", JSON.stringify(reply).length);
	if (!reply.ok) {
		if (reply.diagnostics) throw new CompileError(reply.diagnostics);
		throw new Error(
			`job ${request.job} for ${request.moduleId} failed on thread ${reply.threadId}:\n${reply.error}`,
		);
	}
	trace.count("bodyOpens", reply.stats.bodyOpens);
	trace.count("parses", reply.stats.parses);
	trace.count("lowerings", reply.stats.lowerings);
	trace.count("emissions", reply.stats.emissions);
	trace.count("blobWrites", reply.stats.blobWrites);
	trace.count("outputBytes", reply.stats.bytesWritten);
	return reply;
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

async function discover(
	entry: string,
	observer: Observer,
	store: Store,
	compiler: string,
	executor: Executor,
	target: TargetOptions,
	trace: Trace,
	previous: ProductManifest | undefined,
): Promise<Graph> {
	const scope = packageScope(entry, observer);
	const root = scope.root;
	const modules = new Map<string, ModuleNode>();
	const prior = new Map(
		previous?.root === root ? previous.modules.map((state) => [state.id, state]) : [],
	);
	const diagnostics: Array<Diagnostic> = [];
	const jobs: Array<Promise<void>> = [];
	const failures: Array<unknown> = [];

	const visit = (
		id: string,
		role: ModuleRole,
		importer?: { id: string; line: number; column: number; specifier: string },
	) => {
		const existing = modules.get(id);
		if (existing) {
			if (existing.role !== role && importer) {
				diagnostics.push({
					file: importer.id,
					line: importer.line,
					column: importer.column,
					message: `unsupported import of the entry module ${JSON.stringify(importer.specifier)}`,
				});
			}
			return;
		}
		const file = path.join(root, id);
		const at = importer ?? { id, line: 1, column: 1, specifier: id };
		const observed = observer.read(file);
		if (observed.bytes === null || observed.digest === null) {
			diagnostics.push({
				file: at.id,
				line: at.line,
				column: at.column,
				message: `cannot find module ${JSON.stringify(at.specifier)}`,
			});
			return;
		}
		if (!file.endsWith(".mjs") && !packageScope(file, observer).module) {
			diagnostics.push({
				file: at.id,
				line: at.line,
				column: at.column,
				message: `unsupported CommonJS module ${JSON.stringify(id)}: its package.json does not declare "type": "module"`,
			});
			return;
		}
		const node: ModuleNode = {
			id,
			path: file,
			role,
			digest: observed.digest,
			source: observed.bytes,
			outline: undefined,
			origin: "product",
			pending: new Set(),
			emitted: new Map(),
		};
		modules.set(id, node);
		const state = prior.get(id);
		if (state && state.digest === node.digest && state.role === role) {
			node.outline = state.outline;
			visitImports(node);
			return;
		}
		const record = store.getRecord<ModuleOutline>("module", moduleKey(compiler, node));
		if (record) {
			node.origin = "record";
			node.outline = record;
			visitImports(node);
			return;
		}
		node.origin = "compiled";
		node.owner = executor.assign();
		jobs.push(
			submit(
				executor,
				node.owner,
				{
					type: "compile",
					job: ++nextJob,
					moduleId: id,
					role,
					digest: node.digest,
					source: node.source,
					want: null,
					facts: {},
					target,
				},
				trace,
			).then(
				(reply) => {
					node.outline = reply.outline!;
					for (const family of reply.emitted) node.emitted.set(family.name, family);
					node.pending = new Set(reply.pending);
					visitImports(node);
				},
				(error: unknown) => {
					failures.push(error);
				},
			),
		);
	};
	const visitImports = (node: ModuleNode) => {
		for (const record of node.outline!.imports) {
			visit(resolveSpecifier(node.id, record.specifier)!, "dependency", {
				id: node.id,
				line: record.line,
				column: record.column,
				specifier: record.specifier,
			});
		}
	};

	const entryId = path.relative(root, entry).split(path.sep).join("/");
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
	visit(entryId, "entry");
	// Replies discover further modules, so the job list grows while it drains.
	for (let index = 0; index < jobs.length; index++) await jobs[index];
	rethrow(failures, diagnostics);
	return { root, modules };
}

function rethrow(failures: ReadonlyArray<unknown>, diagnostics: Array<Diagnostic>): void {
	for (const failure of failures) {
		if (failure instanceof CompileError) diagnostics.push(...failure.diagnostics);
		else throw failure;
	}
	if (diagnostics.length > 0) {
		throw new CompileError(
			[...diagnostics].sort(
				(left, right) =>
					left.file.localeCompare(right.file) ||
					left.line - right.line ||
					left.column - right.column,
			),
		);
	}
}

interface ResolvedFamily extends FamilyState {
	readonly fresh: boolean;
}

async function resolveFamilies(
	graph: Graph,
	store: Store,
	compiler: string,
	executor: Executor,
	target: TargetOptions,
	trace: Trace,
	previous: ProductManifest | undefined,
): Promise<Array<ResolvedFamily>> {
	const interfaceOf = (moduleId: string, name: string): ExportInterface =>
		graph.modules.get(moduleId)?.outline?.exports.find((entry) => entry.name === name)
			?.interface ?? {
			kind: "missing",
		};
	const diagnostics: Array<Diagnostic> = [];
	for (const node of graph.modules.values()) {
		for (const record of node.outline!.imports) {
			const imported = resolveSpecifier(node.id, record.specifier)!;
			for (const name of record.names) {
				if (interfaceOf(imported, name).kind === "missing") {
					diagnostics.push({
						file: node.id,
						line: record.line,
						column: record.column,
						message: `${JSON.stringify(record.specifier)} has no exported function \`${name}\``,
					});
				}
			}
		}
	}
	rethrow([], diagnostics);

	const priorByKey = new Map(previous?.families.map((family) => [family.key, family]));
	const slots: Array<ResolvedFamily | undefined> = [];
	const emits = new Map<ModuleNode, Record<string, Array<ImportFact>>>();
	const compiles = new Map<ModuleNode, Record<string, Array<ImportFact>>>();
	const waiting: Array<{
		node: ModuleNode;
		name: string;
		key: string;
		facts: Array<ImportFact>;
		slot: number;
	}> = [];

	for (const node of graph.modules.values()) {
		for (const summary of node.outline!.families) {
			const facts: Array<ImportFact> = summary.consumes.map((consumed) => ({
				specifier: consumed.specifier,
				imported: consumed.imported,
				interface: interfaceOf(
					resolveSpecifier(node.id, consumed.specifier)!,
					consumed.imported,
				),
			}));
			const key = recordKey(
				compiler,
				"family",
				node.id,
				node.role,
				node.digest,
				summary.name,
				facts,
				target,
			);
			const base = { module: node.id, name: summary.name, key, facts };
			const fresh = node.emitted.get(summary.name);
			if (fresh) {
				slots.push({ ...base, output: fresh, fresh: true });
				traceFamily(trace, { ...base, output: fresh }, "emitted");
				continue;
			}
			const prior = priorByKey.get(key);
			if (prior && verifiedObject(store, prior.output.object)) {
				slots.push({ ...base, output: prior.output, fresh: false });
				traceFamily(trace, prior, "reused-product");
				continue;
			}
			const record = store.getRecord<FamilyOutput>("family", key);
			if (record && verifiedObject(store, record.object)) {
				slots.push({ ...base, output: record, fresh: false });
				traceFamily(trace, { ...base, output: record }, "reused-record");
				continue;
			}
			const batches = node.pending.has(summary.name) ? emits : compiles;
			const batch = batches.get(node) ?? {};
			batch[summary.name] = facts;
			batches.set(node, batch);
			waiting.push({ node, name: summary.name, key, facts, slot: slots.length });
			slots.push(undefined);
		}
	}

	const replies = await Promise.allSettled([
		...[...emits].map(([node, facts]) =>
			submit(
				executor,
				node.owner!,
				{
					type: "emit",
					job: ++nextJob,
					moduleId: node.id,
					digest: node.digest,
					facts,
					target,
				},
				trace,
			).then((reply) => ({ node, reply })),
		),
		...[...compiles].map(([node, facts]) => {
			node.owner ??= executor.assign();
			return submit(
				executor,
				node.owner,
				{
					type: "compile",
					job: ++nextJob,
					moduleId: node.id,
					role: node.role,
					digest: node.digest,
					source: node.source,
					want: Object.keys(facts),
					facts,
					target,
				},
				trace,
			).then((reply) => ({ node, reply }));
		}),
	]);
	rethrow(
		replies.flatMap((result): Array<unknown> =>
			result.status === "rejected" ? [result.reason] : [],
		),
		[],
	);
	for (const result of replies) {
		if (result.status !== "fulfilled") continue;
		for (const family of result.value.reply.emitted)
			result.value.node.emitted.set(family.name, family);
	}
	for (const { node, name, key, facts, slot } of waiting) {
		const output = node.emitted.get(name);
		if (!output) throw new Error(`${node.id}#${name} was not emitted`);
		slots[slot] = { module: node.id, name, key, facts, output, fresh: true };
		traceFamily(trace, { module: node.id, name, output }, "emitted");
	}
	return slots.map((slot) => slot!);
}
