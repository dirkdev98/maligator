import {
	detectCommonJSExports,
	isCommonJSNamedExport,
} from "../compiler/commonjs-exports.ts";
import { emitFamily } from "../compiler/compile.ts";
import { isCompileError } from "../compiler/diagnostics.ts";
import { EntryContradiction } from "../compiler/entries.ts";
import { familyInputs } from "../compiler/facts.ts";
import type { FamilyInputs } from "../compiler/facts.ts";
import { rejectionError } from "../compiler/frontend/entries-diagnostics.ts";
import { parseModuleGoal } from "../compiler/frontend/module-goal.ts";
import { lowerCandidateModule } from "../compiler/frontend/module.ts";
import { NameTable } from "../compiler/frontend/names.ts";
import type { ParsedProgram } from "../compiler/frontend/parser.ts";
import { Rejection } from "../compiler/frontend/rejection.ts";
import { familySymbol } from "../compiler/graph.ts";
import { emitPortableFamily } from "../compiler/portable.ts";
import { analyzeLoweredModule, analyzeModule } from "../compiler/source.ts";
import type { AnalyzeOptions, AnalyzedModule, ModuleShape } from "../compiler/source.ts";
import { ANY } from "../compiler/value-types.ts";
import { VerificationError } from "../compiler/verify-ssa.ts";
import { DiskFullError } from "../disk-full.ts";
import type { StagedSegments } from "../store/store.ts";
import { sha256, Store } from "../store/store.ts";
import { SourceProfile } from "./frontend-trace.ts";
import { inputsDigest, keepsCalls, nodeSurfacePlatform } from "./protocol.ts";
import type {
	FamilyOutput,
	JobReply,
	JobRequest,
	JobStats,
	ModuleHandle,
	OutputFault,
	OutputRequest,
} from "./protocol.ts";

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
	readonly #awaitingCommonJS = new Map<string, ParsedProgram>();
	#sourceProfiles?: WeakMap<AnalyzedModule, SourceProfile>;

	constructor(
		storeRoot: string,
		threadId: number,
		fault?: OutputFault,
		staged?: StagedSegments,
	) {
		this.#store = new Store(storeRoot, {
			borrowed: true,
			...(staged === undefined ? {} : { staged }),
		});
		this.#threadId = threadId;
		this.#fault = fault;
	}

	/** Runs one job; `onShape` receives a compile job's shape when the request asks for it. */
	handle(request: JobRequest, onShape?: (shape: ModuleShape) => void): JobReply {
		const key = `${request.moduleId}@${request.digest}`;
		const module = this.#resident.get(key);
		const frontend =
			request.type === "compile"
				? request.frontendSource === undefined
					? undefined
					: new SourceProfile(request.frontendSource)
				: module && this.#sourceProfiles?.get(module);
		const reply = this.#handle(request, key, module, onShape, frontend);
		if (frontend) reply.frontend = frontend.take();
		return reply;
	}

	#handle(
		request: JobRequest,
		key: string,
		module: AnalyzedModule | undefined,
		onShape: ((shape: ModuleShape) => void) | undefined,
		frontend: SourceProfile | undefined,
	): JobReply {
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
		try {
			// A resident module lowers declarations on demand, so emit jobs lower too.
			const before =
				request.type === "compile" || !module
					? { declarations: 0, families: 0 }
					: { ...module.work };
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
					erasedSource: request.erasedSource,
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
				const compiled = request.candidateGoal === undefined
					? analyzeModule(request.moduleId, request.role, source, options, frontend)
					: this.#candidateModule(key, request, source, options, frontend);
				if ("commonJSDiscovery" in compiled) {
					stats.parses++;
					stats.analyzeMs = performance.now() - started;
					return { ok: true, job: request.job, threadId: this.#threadId, emitted: [],
						commonJSDiscovery: compiled.commonJSDiscovery, stats };
				}
				module = compiled;
				if (frontend) {
					frontend.finishAnalysis();
					(this.#sourceProfiles ??= new WeakMap()).set(module, frontend);
				}
				if (!resumed) stats.parses++;
				stats.analyzeMs = performance.now() - started;
				this.#resident.set(key, module);
			} else if (!module) {
				throw new Error(`${key} is not resident on thread ${this.#threadId}`);
			}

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
			for (const { name, inputs } of wanted) {
				if (deferAll || inputs === undefined) continue;
				families.push(this.#emit(module, name, inputs, request.output, stats));
			}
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
		} catch (error) {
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
	}

	#candidateModule(
		key: string,
		request: Extract<JobRequest, { type: "compile" }>,
		source: string,
		options: AnalyzeOptions,
		frontend: SourceProfile | undefined,
	): AnalyzedModule | { readonly commonJSDiscovery: ReturnType<typeof detectCommonJSExports> } {
		const id = request.moduleId;
		let parsed = options.commonJS === undefined ? undefined : this.#awaitingCommonJS.get(key);
		if (parsed) this.#awaitingCommonJS.delete(key);
		const names = parsed?.names ?? new NameTable(0);
		let commonJS = options.commonJS;
		try {
			if (parsed === undefined && request.script === undefined && !id.endsWith(".json")) {
				const selected = parseModuleGoal(id, source, request.candidateGoal!, names, {
					aliases: options.aliases,
					frontend,
				});
				if (selected.parsed instanceof Rejection) throw selected.parsed;
				parsed = selected.parsed;
				if (selected.format === "commonjs" && commonJS === undefined) {
					const facts = detectCommonJSExports(
						id,
						() => parsed!.typeEdits?.render(source) ?? source,
						frontend,
					);
					if (facts.reexports.length > 0) {
						this.#awaitingCommonJS.set(key, parsed);
						return { commonJSDiscovery: facts };
					}
					commonJS = facts.exports.filter(isCommonJSNamedExport).sort();
				}
			}
			return analyzeLoweredModule(
				lowerCandidateModule(
					id,
					request.role,
					source,
					{ ...options, commonJS },
					{ parsed, names, frontend },
				),
			);
		} catch (error) {
			if (error instanceof Rejection)
				throw rejectionError(error, {
					file: id,
					text: source,
					commonJS: commonJS !== undefined,
				});
			throw error;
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
