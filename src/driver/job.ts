import { analyzeModule } from "../compiler/analyzed-module.ts";
import type {
	AnalyzeOptions,
	AnalyzedModule,
	ModuleShape,
} from "../compiler/analyzed-module.ts";
import {
	detectCommonJSExports,
	isCommonJSNamedExport,
} from "../compiler/commonjs-exports.ts";
import { emitFamily } from "../compiler/compile.ts";
import { isCompileError } from "../compiler/diagnostics.ts";
import { EntryContradiction } from "../compiler/entries.ts";
import { familyInputs } from "../compiler/facts.ts";
import type { FamilyInputs } from "../compiler/facts.ts";
import { FamilyStore } from "../compiler/frontend/family-store.ts";
import type { FamilyBatches } from "../compiler/frontend/family-store.ts";
import { parseModuleGoal } from "../compiler/frontend/module-goal.ts";
import { NameTable } from "../compiler/frontend/names.ts";
import type { ParsedProgram, ParseOptions } from "../compiler/frontend/parser.ts";
import { Rejection } from "../compiler/frontend/rejection.ts";
import { familySymbol } from "../compiler/graph.ts";
import { emitPortableFamily } from "../compiler/portable.ts";
import { stageTimer } from "../compiler/profile.ts";
import { ANY } from "../compiler/value-types.ts";
import { VerificationError } from "../compiler/verify-ssa.ts";
import { DiskFullError } from "../disk-full.ts";
import type { StagedSegments } from "../store/store.ts";
import { sha256, Store } from "../store/store.ts";
import { SourceProfile } from "./frontend-trace.ts";
import { inputsDigest, keepsCalls, nodeSurfacePlatform } from "./protocol.ts";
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
interface AwaitingCommonJS {
	readonly selected: { readonly parsed: ParsedProgram; readonly options: ParseOptions };
	readonly before: EarlierVersion | undefined;
}

/** Which blob has a version of a module, by the key of that. */
interface StoredVersion {
	readonly blob: string;
	/** How many texts its table has names of. */
	readonly texts: number;
}
const STORED_VERSION = "bodies";

type CompiledModule =
	| { readonly module: AnalyzedModule; readonly version?: EarlierVersion }
	| { readonly commonJSDiscovery: ReturnType<typeof detectCommonJSExports> };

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
 * are lowered and emitted without the body ever crossing threads.
 */
export class JobHandler {
	readonly #store: Store;
	readonly #threadId: number;
	readonly #fault: OutputFault | undefined;
	readonly #resident = new Map<string, AnalyzedModule>();
	readonly #awaitingCommonJS = new Map<string, AwaitingCommonJS>();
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

	/** Runs one job; `onShape` receives a compile job's shape when the request asks for it. */
	handle(request: JobRequest, onShape?: (shape: ModuleShape) => void): JobReply {
		return this.#run(request, onShape);
	}

	/** Runs one job that lends families through `batches`, yielding to the event loop meanwhile. */
	handleShared(
		request: JobRequest,
		onShape: ((shape: ModuleShape) => void) | undefined,
		batches: FamilyBatches,
	): JobReply | Promise<JobReply> {
		return this.#run(request, onShape, batches);
	}

	#run(
		request: JobRequest,
		onShape: ((shape: ModuleShape) => void) | undefined,
	): JobReply;
	#run(
		request: JobRequest,
		onShape: ((shape: ModuleShape) => void) | undefined,
		batches: FamilyBatches,
	): JobReply | Promise<JobReply>;
	#run(
		request: JobRequest,
		onShape: ((shape: ModuleShape) => void) | undefined,
		batches?: FamilyBatches,
	): JobReply | Promise<JobReply> {
		this.stopSaving();
		const key = `${request.moduleId}@${request.digest}`;
		const module = this.#resident.get(key);
		const frontend =
			request.type !== "emit"
				? request.frontendSource === undefined
					? undefined
					: new SourceProfile(request.frontendSource)
				: module && this.#sourceProfiles?.get(module);
		const finish = (reply: JobReply) => {
			if (frontend) reply.frontend = frontend.take();
			return reply;
		};
		try {
			const reply = this.#handle(request, key, module, onShape, frontend, batches);
			return reply instanceof Promise
				? reply.catch((error: unknown) => this.#failure(request, error)).then(finish)
				: finish(reply);
		} catch (error) {
			return finish(this.#failure(request, error));
		}
	}

	#handle(
		request: JobRequest,
		key: string,
		module: AnalyzedModule | undefined,
		onShape: ((shape: ModuleShape) => void) | undefined,
		frontend: SourceProfile | undefined,
		batches: FamilyBatches | undefined,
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
			const wanted = outline.families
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
			if (batches !== undefined) return emitInSlices(batches);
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
			const resumed = request.commonJS !== undefined && this.#awaitingCommonJS.has(key);
			if (!resumed) stats.bodyOpens++;
			if (sha256(request.source) !== request.digest) {
				throw new Error(
					`${request.moduleId}: source bytes do not match digest ${request.digest}`,
				);
			}
			const options: AnalyzeOptions = {
				digest: sha256,
				nodeSurfacePlatform: nodeSurfacePlatform(request.output),
				previous: request.previous,
				aliases: request.aliases,
				evalPolicy: request.output.evalPolicy,
				mutablePrimordials: request.output.mutablePrimordials === true,
				limits: request.output.limits,
				contradicted: request.contradicted,
				...(request.script ? { script: request.script } : {}),
				...(request.reachedEarly ? { reachedEarly: true } : {}),
				commonJS: request.commonJS,
				...(request.ffiModule ? { ffiModule: true } : {}),
				sourceBuiltin: request.sourceBuiltin,
				...(request.reportShape && onShape ? { onShape } : {}),
			};
			const source = new TextDecoder().decode(request.source);
			const compiled = this.#compileModule(
				key,
				request,
				source,
				options,
				frontend,
				batches,
			);
			const done = (compiled: CompiledModule): JobReply | Promise<JobReply> => {
				if ("commonJSDiscovery" in compiled) {
					stats.parses++;
					stats.analyzeMs = performance.now() - started;
					return {
						ok: true,
						job: request.job,
						threadId: this.#threadId,
						emitted: [],
						commonJSDiscovery: compiled.commonJSDiscovery,
						stats,
					};
				}
				const { module, version } = compiled;
				if (frontend) {
					frontend.finishAnalysis();
					(this.#sourceProfiles ??= new WeakMap()).set(module, frontend);
				}
				if (!resumed) stats.parses++;
				stats.analyzeMs = performance.now() - started;
				return emit(module, version);
			};
			return compiled instanceof Promise ? compiled.then(done) : done(compiled);
		}
		if (!module) throw new Error(`${key} is not resident on thread ${this.#threadId}`);
		return emit(module);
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
	#compileModule(
		key: string,
		request: CompileRequest,
		source: string,
		options: AnalyzeOptions,
		frontend: SourceProfile | undefined,
		batches: FamilyBatches | undefined,
	): CompiledModule | Promise<CompiledModule> {
		const awaiting =
			options.commonJS === undefined ? undefined : this.#awaitingCommonJS.get(key);
		this.#awaitingCommonJS.delete(key);
		const before = awaiting ? awaiting.before : this.#earlierVersion(request, frontend);
		if (before === undefined)
			return this.#compileVersion(
				key,
				request,
				source,
				options,
				frontend,
				batches,
				awaiting,
			);
		const { names } = before.module.parsed;
		const { size } = names;
		const { onShape } = options;
		let isShaped = false;
		const reportShape =
			onShape &&
			((shape: ModuleShape) => {
				isShaped = true;
				onShape(shape);
			});
		const retry = () => {
			batches?.cancelPending();
			batches?.check();
			// Only what was rejected uses the names that it added, unless it was parsed by an earlier
			// job: others can have added theirs since.
			if (awaiting === undefined) names.truncate(size);
			// What a source is told never depends on the version before it, nor does it matter
			// what is wrong with that.
			return this.#compileVersion(
				key,
				request,
				source,
				{ ...options, onShape: isShaped ? undefined : onShape },
				frontend,
				batches,
			);
		};
		try {
			const result = this.#compileVersion(
				key,
				request,
				source,
				{ ...options, onShape: reportShape },
				frontend,
				batches,
				awaiting,
				before,
			);
			return result instanceof Promise ? result.catch(retry) : result;
		} catch {
			return retry();
		}
	}

	#compileVersion(
		key: string,
		request: CompileRequest,
		source: string,
		options: AnalyzeOptions,
		frontend: SourceProfile | undefined,
		batches: FamilyBatches | undefined,
		awaiting?: AwaitingCommonJS,
		before?: EarlierVersion,
	): CompiledModule | Promise<CompiledModule> {
		const id = request.moduleId;
		let selected = awaiting?.selected;
		let parsed: ParsedProgram | Rejection | undefined = selected?.parsed;
		const names =
			selected?.parsed.names ?? before?.module.parsed.names ?? new NameTable(0);
		let commonJS = options.commonJS;
		let commonJSGoal = commonJS !== undefined || request.goal === "commonjs";
		if (selected === undefined && request.script === undefined && !id.endsWith(".json")) {
			const lap = frontend && stageTimer(frontend);
			const {
				format,
				parsed: result,
				options: grammar,
			} = parseModuleGoal(id, source, request.goal, names, {
				aliases: options.aliases,
				directEval: options.evalPolicy === true,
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
					if (facts.reexports.length > 0) {
						this.#awaitingCommonJS.set(key, { selected, before });
						return { commonJSDiscovery: facts };
					}
					commonJS = facts.exports.filter(isCommonJSNamedExport).sort();
				}
			}
		}
		const familyStore = request.resident?.keep ? new FamilyStore() : undefined;
		const context = {
			parsed,
			names,
			commonJSGoal,
			before: before?.module,
			isRestored: before?.isRestored,
			familyStore,
			...(frontend === undefined ? {} : { familyWork: () => frontend.reuse() }),
			ignoresBindings: this.#fault === "ignore-bindings",
		};
		const analysisOptions = { ...options, commonJS };
		const module =
			batches === undefined
				? analyzeModule(id, request.role, source, analysisOptions, frontend, context)
				: analyzeModule(
						id,
						request.role,
						source,
						analysisOptions,
						frontend,
						context,
						batches,
					);
		return module instanceof Promise ? module.then(finish) : finish(module);

		function finish(module: AnalyzedModule): CompiledModule {
			if (selected === undefined || request.resident === undefined) return { module };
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
					...(before?.storedAs === undefined || before.storedAs !== request.resident.store
						? {}
						: { storedAs: before.storedAs }),
				},
			};
		}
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
			this.#awaitingCommonJS.delete(key);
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
		return {
			output: {
				kind: "native",
				name,
				symbol: family.symbol,
				objectSize: family.object.length,
				origin: family.origin,
				text: sha256(family.text),
				textSize: family.text.length,
				relocations: family.relocations,
				defines: family.defines,
				references: family.references,
				inputs: digest,
				worker: this.#threadId,
			},
			object: family.object,
		};
	}
}

/**
 * For `contradict-fields`: lets the entry that returns the fields of an object also answer
 * the calls whose caller keeps that object.
 */
function withKeptResultsSplit(
	{ outline }: AnalyzedModule,
	inputs: FamilyInputs,
): FamilyInputs {
	if (inputs.targets === undefined) return inputs;
	const split = new Map(
		outline.families.flatMap(({ symbol, entry }) =>
			entry === undefined || entry.fields.length === 0
				? []
				: [[familySymbol(outline.id, outline.role, entry.family), { symbol, entry }]],
		),
	);
	const targets = inputs.targets.map((target) => {
		const found = target.entry === undefined ? split.get(target.symbol) : undefined;
		if (found === undefined) return target;
		const { symbol, entry } = found;
		return {
			...target,
			entry: { symbol, fields: entry.fields.map((name) => [name, ANY] as const) },
		};
	});
	return { ...inputs, targets };
}

/** For `contradict-arguments`: calls pass fields that their entry doesn't get there. */
function withMisplacedArguments(inputs: FamilyInputs): FamilyInputs {
	if (inputs.targets === undefined) return inputs;
	const targets = inputs.targets.map((target) => {
		const { entry } = target;
		if (entry?.takes === undefined) return target;
		const takes = entry.takes.map(({ parameter, names }) => ({
			parameter,
			names: names.length > 1 ? names.toReversed() : [],
		}));
		return { ...target, entry: { ...entry, takes } };
	});
	return { ...inputs, targets };
}
