import { openModule } from "../compiler/analyzed-module.ts";
import type {
	AnalyzeOptions,
	AnalyzedModule,
	OpenedModule,
} from "../compiler/analyzed-module.ts";
import {
	detectCommonJSExports,
	isCommonJSNamedExport,
} from "../compiler/commonjs-exports.ts";
import { emitFamily, nativeFamilySource } from "../compiler/compile.ts";
import type { EmittedFamily, TargetOptions } from "../compiler/compile.ts";
import { isCompileError } from "../compiler/diagnostics.ts";
import { EntryContradiction } from "../compiler/entries.ts";
import { familyInputs } from "../compiler/facts.ts";
import type { CallTarget, FamilyInputs } from "../compiler/facts.ts";
import { FamilyStore } from "../compiler/frontend/family-store.ts";
import type { FamilyBatches } from "../compiler/frontend/family-store.ts";
import { parseModuleGoal } from "../compiler/frontend/module-goal.ts";
import { NameTable } from "../compiler/frontend/names.ts";
import type { ParsedProgram, ParseOptions } from "../compiler/frontend/parser.ts";
import { Rejection } from "../compiler/frontend/rejection.ts";
import { familySymbol } from "../compiler/graph.ts";
import { packFamilyPlanSource } from "../compiler/plan.ts";
import { emitPortableFamily } from "../compiler/portable.ts";
import { stageTimer } from "../compiler/profile.ts";
import { ANY } from "../compiler/value-types.ts";
import { VerificationError } from "../compiler/verify-ssa.ts";
import { DiskFullError } from "../disk-full.ts";
import type { StagedSegments } from "../store/store.ts";
import { sha256, Store } from "../store/store.ts";
import type { Emission, FamilyBatchClient } from "./family-batch.ts";
import { SourceProfile } from "./frontend-trace.ts";
import { familiesOf, inputsDigest, keepsCalls, nodeSurfacePlatform } from "./protocol.ts";
import type {
	CompileRequest,
	FamilyOutput,
	JobReply,
	JobRequest,
	JobStats,
	ModuleHandle,
	OutputFault,
	OutputRequest,
	SavedVersion,
} from "./protocol.ts";
import { decodeResident, encodeResident } from "./resident-record.ts";
import { isCrowded, ResidentSources } from "./resident-sources.ts";
import type { EarlierVersion } from "./resident-sources.ts";

/** A CommonJS module that is parsed, while the build looks for the names it re-exports. */
interface AwaitingNames {
	readonly commonJSDiscovery: ReturnType<typeof detectCommonJSExports>;
	readonly selected: { readonly parsed: ParsedProgram; readonly options: ParseOptions };
	readonly before: EarlierVersion | undefined;
}

/** A module that is bound, while the build closes the graph that its placement follows from. */
interface AwaitingGraph {
	readonly opened: OpenedModule;
	readonly before: EarlierVersion | undefined;
	/** Joins the placed module with the version that a later one can take functions from. */
	compiled(module: AnalyzedModule): CompiledModule;
}

/** Where a compile request left a module that a later one goes on with. */
type Parked = (AwaitingNames | AwaitingGraph) & {
	/** The job that parked it, which the request to go on names. */
	readonly job: number;
	readonly frontend: SourceProfile | undefined;
};

/** Which blob has a version of a module, by the key of that. */
interface StoredVersion {
	readonly blob: string;
	/** How many texts its table has names of. */
	readonly texts: number;
}
const STORED_VERSION = "bodies";

interface CompiledModule {
	readonly module: AnalyzedModule;
	readonly version?: EarlierVersion;
}

type CompileStep = CompiledModule | AwaitingNames | AwaitingGraph;

type UnplacedOutput = FamilyOutput extends infer Output
	? Output extends unknown
		? Omit<Output, "object" | "segment" | "offset">
		: never
	: never;

/**
 * Runs compile jobs for the modules a worker owns. The analyzed module, with its
 * parse and whatever SSA it lowered, stays resident here from its outline until the
 * coordinator releases it, so families that wait for import facts, or that the
 * coordinator decides to emit only after comparing the outline with its records,
 * are lowered and emitted without the body ever crossing threads. A module that waits
 * for the rest of the graph is parked here in the same way.
 */
export class JobHandler {
	readonly #store: Store;
	readonly #threadId: number;
	readonly #fault: OutputFault | undefined;
	readonly #resident = new Map<string, AnalyzedModule>();
	readonly #parked = new Map<string, Parked>();
	/** Unlike what is resident, these stay after a release, for the next build of a session. */
	readonly #sources: ResidentSources;
	#saving: NodeJS.Immediate | undefined;
	#sourceProfiles?: WeakMap<AnalyzedModule, SourceProfile>;

	constructor(
		storeRoot: string,
		threadId: number,
		fault?: OutputFault,
		staged?: StagedSegments,
		sources = new ResidentSources(),
	) {
		this.#sources = sources;
		this.#store = new Store(storeRoot, {
			borrowed: true,
			...(staged === undefined ? {} : { staged }),
		});
		this.#threadId = threadId;
		this.#fault = fault;
	}

	handle(request: JobRequest): JobReply {
		return this.#run(request);
	}

	/** Runs one job that lends families through `batches`, yielding to the event loop meanwhile. */
	handleShared(
		request: JobRequest,
		batches: FamilyBatchClient,
	): JobReply | Promise<JobReply> {
		return this.#run(request, batches);
	}

	#run(request: JobRequest): JobReply;
	#run(request: JobRequest, batches: FamilyBatchClient): JobReply | Promise<JobReply>;
	#run(request: JobRequest, batches?: FamilyBatchClient): JobReply | Promise<JobReply> {
		this.stopSaving();
		const key = `${request.moduleId}@${request.digest}`;
		const module = this.#resident.get(key);
		const parked = request.type === "compile" ? this.#unpark(key, request) : undefined;
		const frontend =
			request.type === "emit"
				? module && this.#sourceProfiles?.get(module)
				: (parked?.frontend ??
					(request.frontendSource === undefined
						? undefined
						: new SourceProfile(request.frontendSource)));
		const finish = (reply: JobReply) => {
			if (frontend) reply.frontend = frontend.take();
			return reply;
		};
		try {
			const reply = this.#handle(request, key, module, parked, frontend, batches);
			return reply instanceof Promise
				? reply.catch((error: unknown) => this.#failure(request, error)).then(finish)
				: finish(reply);
		} catch (error) {
			return finish(this.#failure(request, error));
		}
	}

	/** Takes the module that `request` goes on with, and drops another one with its key. */
	#unpark(key: string, { resumes }: CompileRequest): Parked | undefined {
		const parked = this.#parked.get(key);
		this.#parked.delete(key);
		return parked?.job === resumes ? parked : undefined;
	}

	#handle(
		request: JobRequest,
		key: string,
		module: AnalyzedModule | undefined,
		parked: Parked | undefined,
		frontend: SourceProfile | undefined,
		batches: FamilyBatchClient | undefined,
	): JobReply | Promise<JobReply> {
		const stats: JobStats = {
			bodyOpens: 0,
			parses: 0,
			bodyLoads: 0,
			lowerings: 0,
			emissions: 0,
			portableEmissions: 0,
			segmentWrites: 0,
			bytesWritten: 0,
			analyzeMs: 0,
			emitMs: 0,
		};
		if (request.type === "scan-commonjs") {
			const start = performance.now();
			if (sha256(request.source) !== request.digest)
				throw new Error(
					`${request.moduleId}: abandoned CommonJS scan with different source bytes`,
				);
			const source = new TextDecoder().decode(request.source);
			const { format, parsed } = parseModuleGoal(
				request.moduleId,
				source,
				request.goal,
				new NameTable(0),
				{ frontend },
			);
			const commonJSDiscovery =
				format === "commonjs"
					? detectCommonJSExports(
							request.moduleId,
							() =>
								parsed instanceof Rejection
									? source
									: (parsed.typeEdits?.render(source) ?? source),
							frontend,
						)
					: undefined;
			stats.bodyOpens++;
			stats.parses++;
			stats.analyzeMs = performance.now() - start;
			return {
				ok: true,
				job: request.job,
				threadId: this.#threadId,
				commonJSDiscovery,
				emitted: [],
				stats,
			};
		}
		// A resident module lowers declarations on demand, so emit jobs lower too.
		const before =
			request.type === "compile" || !module
				? { declarations: 0, families: 0 }
				: { ...module.work };
		const emit = (
			module: AnalyzedModule,
			version?: EarlierVersion,
		): JobReply | Promise<JobReply> => {
			batches?.check();

			const outline = module.outline;
			const keepCalls = keepsCalls(request.output);
			const names =
				request.type === "emit"
					? new Set(Object.keys(request.facts))
					: request.want && new Set(request.want);
			const wanted = familiesOf(outline, request.output)
				.filter(({ name }) => names?.has(name) ?? true)
				.map((family) => ({
					name: family.name,
					inputs: Object.hasOwn(request.facts, family.name)
						? request.facts[family.name]
						: this.#ownInputs(familyInputs(outline, family, keepCalls)?.inputs),
				}));
			// A family whose inputs follow from its own module needs nothing from the
			// coordinator. Emitting only those now would split the module's objects over
			// two segments that the coordinator then reads back and joins into its link
			// input after the last job; deferring them keeps every module in one segment.
			const deferAll =
				names === null && wanted.some(({ inputs }) => inputs === undefined);
			const families: Array<{ output: UnplacedOutput; object: Uint8Array }> = [];
			const started = performance.now();
			const emitOne = ({ name, inputs }: (typeof wanted)[number]) => {
				if (!deferAll && inputs !== undefined)
					families.push(this.#emit(module, name, inputs, request.output, stats));
			};
			const finish = (): JobReply => {
				batches?.check();
				// One segment per job: a file per object costs more than emitting it.
				const stored =
					families.length === 0
						? undefined
						: this.#store.putSegment(
								families.map((family) => family.object),
								request.storePin,
							);
				if (stored?.written) {
					stats.segmentWrites++;
					stats.bytesWritten += stored.size;
				}
				const emitted: Array<FamilyOutput> = families.map(({ output }, index) => {
					const { digest, offset } = stored!.entries[index]!;
					return { ...output, object: digest, segment: stored!.segment, offset };
				});
				stats.emitMs = performance.now() - started;
				stats.bodyLoads = module.work.declarations - before.declarations;
				stats.lowerings = module.work.families - before.families;
				if (request.type === "compile") {
					batches?.check();
					if (version !== undefined && request.resident !== undefined)
						this.#sources.keep(
							request.moduleId,
							version,
							request.resident,
							frontend?.reuse(),
						);
					this.#resident.set(key, module);
				}
				return {
					ok: true,
					job: request.job,
					threadId: this.#threadId,
					...(request.type === "compile" ? { outline: module.outline } : {}),
					emitted,
					...(stored?.identity === undefined
						? {}
						: { segment: { digest: stored.segment, identity: stored.identity } }),
					stats,
				};
			};
			if (
				batches !== undefined &&
				request.type === "emit" &&
				request.output.kind === "native" &&
				this.#fault === undefined
			)
				return this.#emitNativeInSlices(
					module,
					request.output.target,
					request.facts,
					batches,
					stats,
				).then((emitted) => {
					for (const family of emitted) families.push(family);
					return finish();
				});
			if (batches !== undefined && request.type === "compile")
				return emitInSlices(batches);
			for (const family of wanted) emitOne(family);
			return finish();

			async function emitInSlices(batches: FamilyBatches): Promise<JobReply> {
				for (const family of wanted) {
					emitOne(family);
					await batches.pause();
				}
				return finish();
			}
		};

		if (request.type === "compile") {
			const started = performance.now();
			if (parked === undefined) {
				stats.bodyOpens++;
				if (sha256(request.source) !== request.digest) {
					throw new Error(
						`${request.moduleId}: source bytes do not match digest ${request.digest}`,
					);
				}
			}
			const done = (step: CompileStep): JobReply | Promise<JobReply> => {
				if (parked === undefined) stats.parses++;
				stats.analyzeMs = performance.now() - started;
				if ("module" in step) {
					const { module, version } = step;
					if (frontend) {
						frontend.finishAnalysis();
						(this.#sourceProfiles ??= new WeakMap()).set(module, frontend);
					}
					return emit(module, version);
				}
				this.#parked.set(key, { ...step, job: request.job, frontend });
				return {
					ok: true,
					job: request.job,
					threadId: this.#threadId,
					...("opened" in step
						? { links: step.opened.links }
						: { commonJSDiscovery: step.commonJSDiscovery }),
					emitted: [],
					stats,
				};
			};
			const step = this.#compile(request, parked, frontend, batches);
			return step instanceof Promise ? step.then(done) : done(step);
		}
		if (!module) throw new Error(`${key} is not resident on thread ${this.#threadId}`);
		return emit(module);
	}

	/** Keeps a bounded queue of batches and writes the results in segment order. */
	async #emitNativeInSlices(
		module: AnalyzedModule,
		target: TargetOptions,
		facts: Readonly<Record<string, FamilyInputs>>,
		batches: FamilyBatchClient,
		stats: JobStats,
	): Promise<Array<{ output: UnplacedOutput; object: Uint8Array }>> {
		type Product = ReturnType<typeof nativeObject>;
		const threadId = this.#threadId;
		const ordered = module.outline.families.filter(({ name }) =>
			Object.hasOwn(facts, name),
		);
		const results: Array<Product> = [];
		type Waiting = {
			readonly ticket: NonNullable<ReturnType<FamilyBatchClient["offerEmission"]>>;
			readonly finish: (remote: ReadonlyArray<EmittedFamily> | undefined) => void;
			received: { readonly remote: ReadonlyArray<EmittedFamily> | undefined } | undefined;
		};
		let pending: Array<Waiting> = [];
		let at = 0;
		const operationUs = 10;
		const minimumUs = 2 * batches.minimumUs;
		const maximumFamilies = 48;
		while (at < ordered.length) {
			batches.check();
			if (pending.some(({ received }) => received !== undefined)) {
				pending = pending.filter((waiting) => {
					if (waiting.received === undefined) return true;
					waiting.finish(waiting.received.remote);
					return false;
				});
			}
			if (pending.length < 6 && batches.room() > 0) {
				const first = at;
				const planned: Array<Emission> = [];
				let operations = 0;
				while (
					at < ordered.length &&
					operations * operationUs < minimumUs &&
					planned.length < maximumFamilies
				) {
					const { name } = ordered[at++]!;
					const inputs = facts[name]!;
					const packed = packFamilyPlanSource(module, name, inputs);
					planned.push({
						packed,
						inputs,
						source: nativeFamilySource(module, name, inputs),
					});
					operations += packed.body.length;
				}
				const finish = (remote: ReadonlyArray<EmittedFamily> | undefined) => {
					for (const [index, { source, inputs }] of planned.entries()) {
						const family = remote?.[index];
						save(
							family?.name === source.name
								? family
								: emitFamily(module, source.name, inputs, target),
							first + index,
						);
					}
				};
				const ticket =
					operations * operationUs >= minimumUs || planned.length === maximumFamilies
						? batches.offerEmission(planned, target, operations, operations * operationUs)
						: undefined;
				if (ticket === undefined) finish(undefined);
				else {
					const waiting: Waiting = { ticket, finish, received: undefined };
					pending.push(waiting);
					void ticket.result.then((remote) => (waiting.received = { remote }));
				}
			} else if (pending.length >= 4) {
				// Packing keeps that many others busy, and emits more than the owner would itself.
				await Promise.race(pending.map(({ ticket }) => ticket.result));
			} else {
				const { name } = ordered[at]!;
				save(emitFamily(module, name, facts[name]!, target), at);
				at++;
			}
			await batches.pause();
		}
		for (const { ticket, finish } of pending) {
			const started = performance.now();
			const remote = ticket.takeBack() ? undefined : await ticket.result;
			batches.waited(performance.now() - started);
			batches.check();
			finish(remote);
		}
		return results;

		function save(family: EmittedFamily, position: number): void {
			results[position] = nativeObject(family, facts[family.name]!, threadId);
			stats.emissions++;
		}
	}

	#failure(request: JobRequest, error: unknown): JobReply {
		if (isCompileError(error)) {
			return {
				ok: false,
				job: request.job,
				threadId: this.#threadId,
				diagnostics: error.diagnostics,
			};
		}
		if (error instanceof VerificationError) {
			return {
				ok: false,
				job: request.job,
				threadId: this.#threadId,
				verification: { subject: error.subject, rule: error.rule },
			};
		}
		if (error instanceof DiskFullError) {
			return {
				ok: false,
				job: request.job,
				threadId: this.#threadId,
				diskFull: { place: error.place },
			};
		}
		if (error instanceof EntryContradiction) {
			return {
				ok: false,
				job: request.job,
				threadId: this.#threadId,
				contradiction: { symbol: error.symbol, message: error.message },
			};
		}
		return {
			ok: false,
			job: request.job,
			threadId: this.#threadId,
			error: error instanceof Error ? (error.stack ?? error.message) : String(error),
		};
	}

	/** Compiles with the functions of an earlier version, or whole if that gives any error. */
	#compile(
		request: CompileRequest,
		parked: Parked | undefined,
		frontend: SourceProfile | undefined,
		batches: FamilyBatches | undefined,
	): CompileStep | Promise<CompileStep> {
		const before =
			parked === undefined ? this.#earlierVersion(request, frontend) : parked.before;
		if (before === undefined)
			return this.#compileVersion(request, frontend, batches, parked);
		const { names } = before.module.parsed;
		const { size } = names;
		const retry = () => {
			batches?.cancelPending();
			batches?.check();
			// Only what was rejected uses the names that it added, unless it was parsed by an earlier
			// job: others can have added theirs since.
			if (parked === undefined) names.truncate(size);
			// What a source is told never depends on the version before it, nor does it matter
			// what is wrong with that.
			return this.#compileVersion(request, frontend, batches);
		};
		try {
			const step = this.#compileVersion(request, frontend, batches, parked, before);
			return step instanceof Promise ? step.catch(retry) : step;
		} catch {
			return retry();
		}
	}

	/** Takes a module as far as its request has what it waits for. */
	#compileVersion(
		request: CompileRequest,
		frontend: SourceProfile | undefined,
		batches: FamilyBatches | undefined,
		parked?: Parked,
		before?: EarlierVersion,
	): CompileStep | Promise<CompileStep> {
		const step =
			parked !== undefined && "opened" in parked
				? parked
				: this.#open(request, frontend, parked?.selected, before);
		if (!("opened" in step) || request.graphFacts === undefined) return step;
		const placed = step.opened.place(request.graphFacts, batches);
		return placed instanceof Promise
			? placed.then((module) => step.compiled(module))
			: step.compiled(placed);
	}

	#open(
		request: CompileRequest,
		frontend: SourceProfile | undefined,
		selected: AwaitingNames["selected"] | undefined,
		before: EarlierVersion | undefined,
	): AwaitingNames | AwaitingGraph {
		const { moduleId: id, output, aliases } = request;
		const source = new TextDecoder().decode(request.source);
		let parsed: ParsedProgram | Rejection | undefined = selected?.parsed;
		const names =
			selected?.parsed.names ?? before?.module.parsed.names ?? new NameTable(0);
		let { commonJS } = request;
		let commonJSGoal = commonJS !== undefined || request.goal === "commonjs";
		if (selected === undefined && request.script === undefined && !id.endsWith(".json")) {
			const lap = frontend && stageTimer(frontend);
			const {
				format,
				parsed: result,
				options: grammar,
			} = parseModuleGoal(id, source, request.goal, names, {
				aliases,
				directEval: output.evalPolicy === true,
				frontend,
				before: before?.module,
			});
			lap?.("parse");
			parsed = result;
			commonJSGoal = format === "commonjs";
			if (!(result instanceof Rejection)) {
				selected = { parsed: result, options: grammar };
				if (commonJSGoal && commonJS === undefined) {
					const facts = detectCommonJSExports(
						id,
						() => result.typeEdits?.render(source) ?? source,
						frontend,
					);
					if (facts.reexports.length > 0)
						return { commonJSDiscovery: facts, selected, before };
					commonJS = facts.exports.filter(isCommonJSNamedExport).sort();
				}
			}
		}
		const { resident } = request;
		const familyStore = resident?.keep ? new FamilyStore() : undefined;
		const options: AnalyzeOptions = {
			digest: sha256,
			nodeSurfacePlatform: nodeSurfacePlatform(output),
			previous: request.previous,
			aliases,
			evalPolicy: output.evalPolicy,
			mutablePrimordials: output.mutablePrimordials === true,
			limits: output.limits,
			contradicted: request.contradicted,
			...(request.script ? { script: request.script } : {}),
			commonJS,
			...(request.ffiModule ? { ffiModule: true } : {}),
			sourceBuiltin: request.sourceBuiltin,
		};
		const opened = openModule(id, request.role, source, options, frontend, {
			parsed,
			names,
			commonJSGoal,
			before: before?.module,
			isRestored: before?.isRestored,
			familyStore,
			...(frontend === undefined ? {} : { familyWork: () => frontend.reuse() }),
			ignoresBindings: this.#fault === "ignore-bindings",
		});
		return {
			opened,
			before,
			compiled(module) {
				if (selected === undefined || resident === undefined) return { module };
				return {
					module,
					version: {
						module: {
							text: source,
							...selected,
							...(familyStore === undefined ? {} : { families: familyStore }),
						},
						isRestored: before?.isRestored ?? false,
						...(before?.texts === undefined ? {} : { texts: before.texts }),
						...(before?.storedAs === undefined || before.storedAs !== resident.store
							? {}
							: { storedAs: before.storedAs }),
					},
				};
			},
		};
	}

	/** The version of the module that this participant has, or else the stored one. */
	#earlierVersion(
		{ moduleId, resident }: CompileRequest,
		frontend: SourceProfile | undefined,
	): EarlierVersion | undefined {
		if (resident === undefined) return undefined;
		const accepted = resident.acceptedFamilies;
		const held = this.#sources.get(moduleId, accepted, frontend?.reuse());
		if (held !== undefined) return held;
		const { stored: storedAs } = resident;
		if (storedAs === undefined) return undefined;
		// The source has everything that the version could give, so nothing that is wrong with it
		// or keeps it from being read is a reason for the job to fail.
		try {
			const stored = this.#store.getRecord<StoredVersion>(STORED_VERSION, storedAs);
			if (stored === undefined || isCrowded(stored.texts)) return undefined;
			const bytes = this.#store.readBlob(stored.blob);
			if (bytes === undefined) return undefined;
			const module = decodeResident(bytes, new NameTable(0));
			if (frontend) frontend.bodies().restoredBodies += module.parsed.functions.length;
			return { module, isRestored: true, storedAs, texts: stored.texts };
		} catch {
			return undefined;
		}
	}

	/**
	 * Stores the versions that jobs left for that, one between two turns of the event loop, so
	 * that a message which comes meanwhile goes first. A job ends it until this is called again.
	 */
	startSaving(saved: (version: SavedVersion) => void): void {
		if (this.#saving !== undefined) return;
		const next = () => {
			this.#saving = undefined;
			const version = this.saveNext();
			if (version === undefined) return;
			saved(version);
			this.#saving = setImmediate(next);
		};
		this.#saving = setImmediate(next);
	}

	stopSaving(): void {
		if (this.#saving === undefined) return;
		clearImmediate(this.#saving);
		this.#saving = undefined;
	}

	/** Stores the next version that a job left for that, if there is one. */
	saveNext(): SavedVersion | undefined {
		const version = this.#sources.takeUnsaved();
		if (version === undefined) return undefined;
		try {
			const before = this.#store.bytesAdded;
			const { digest } = this.#store.putBlob(encodeResident(version.module));
			// The blob comes first, so that nothing names one that isn't there.
			this.#store.putRecord<StoredVersion>(STORED_VERSION, version.key, {
				blob: digest,
				texts: version.texts,
			});
			return {
				bytes: this.#store.bytesAdded - before,
				traceGeneration: version.traceGeneration,
			};
		} catch {
			// Such as a full disk. The build has all it needs, so this is no reason for it to fail.
			return { bytes: undefined, traceGeneration: version.traceGeneration };
		}
	}

	release(modules: ReadonlyArray<ModuleHandle>): void {
		for (const { moduleId, digest } of modules) {
			const key = `${moduleId}@${digest}`;
			this.#resident.delete(key);
			this.#parked.delete(key);
		}
	}

	#ownInputs(inputs: FamilyInputs | undefined): FamilyInputs | undefined {
		if (this.#fault !== "forget-callees" || inputs?.targets === undefined) return inputs;
		const { targets: _targets, ...others } = inputs;
		return others;
	}

	#emit(
		module: AnalyzedModule,
		name: string,
		inputs: FamilyInputs,
		output: OutputRequest,
		stats: JobStats,
	): { output: UnplacedOutput; object: Uint8Array } {
		if (this.#fault === `refuse-${output.kind}-output`)
			throw new Error(`test fault: the ${output.kind} encoder was entered for ${name}`);
		if (this.#fault === "contradict-entries" && module.entry(name) !== undefined)
			throw new EntryContradiction(
				familySymbol(module.outline.id, module.outline.role, name),
				`test fault: ${name} contradicts its entry`,
			);
		const digest = inputsDigest(inputs);
		if (this.#fault === "contradict-fields")
			inputs = withKeptResultsSplit(module, inputs);
		if (this.#fault === "contradict-arguments") inputs = withMisplacedArguments(inputs);
		if (output.kind === "portable") {
			const family = emitPortableFamily(
				module,
				name,
				inputs,
				undefined,
				output.preciseRoots,
			);
			stats.portableEmissions++;
			return {
				output: {
					kind: "portable",
					name,
					symbol: family.symbol,
					objectSize: family.record.length,
					origin: family.origin,
					defines: family.defines,
					references: family.references,
					inputs: digest,
					worker: this.#threadId,
				},
				object: family.record,
			};
		}
		const family = emitFamily(module, name, inputs, output.target);
		stats.emissions++;
		return nativeObject(family, inputs, this.#threadId, digest);
	}
}

function nativeObject(
	family: EmittedFamily,
	inputs: FamilyInputs,
	threadId: number,
	digest = inputsDigest(inputs),
): { output: UnplacedOutput; object: Uint8Array } {
	return {
		output: {
			kind: "native",
			name: family.name,
			symbol: family.symbol,
			objectSize: family.object.length,
			origin: family.origin,
			text: sha256(family.text),
			textSize: family.text.length,
			...(family.patch === undefined ? {} : { patch: family.patch }),
			relocations: family.relocations,
			...(family.layouts === undefined ? {} : { layouts: family.layouts }),
			defines: family.defines,
			references: family.references,
			inputs: digest,
			worker: threadId,
		},
		object: family.object,
	};
}

/**
 * For `contradict-fields`: lets the entry that returns the fields of an object also answer
 * the calls whose caller keeps that object.
 */
function withKeptResultsSplit(
	{ outline }: AnalyzedModule,
	inputs: FamilyInputs,
): FamilyInputs {
	const split = new Map(
		outline.families.flatMap(({ symbol, entry }) =>
			entry === undefined || entry.fields.length === 0
				? []
				: [[familySymbol(outline.id, outline.role, entry.family), { symbol, entry }]],
		),
	);
	return withTargets(inputs, (target) => {
		const found = target.entry === undefined ? split.get(target.symbol) : undefined;
		if (found === undefined) return target;
		const { symbol, entry } = found;
		return {
			...target,
			entry: { symbol, fields: entry.fields.map((name) => [name, ANY] as const) },
		};
	});
}

/** For `contradict-arguments`: calls pass fields that their entry doesn't get there. */
function withMisplacedArguments(inputs: FamilyInputs): FamilyInputs {
	return withTargets(inputs, (target) => {
		const { entry } = target;
		if (entry?.takes === undefined) return target;
		const takes = entry.takes.map(({ parameter, names }) => ({
			parameter,
			names: names.length > 1 ? names.toReversed() : [],
		}));
		return { ...target, entry: { ...entry, takes } };
	});
}

function withTargets(
	inputs: FamilyInputs,
	change: (target: CallTarget) => CallTarget,
): FamilyInputs {
	if (inputs.targets === undefined) return inputs;
	const targets = inputs.targets.map((call) => ({
		...call,
		targets: call.targets.map(change),
	}));
	return { ...inputs, targets };
}
