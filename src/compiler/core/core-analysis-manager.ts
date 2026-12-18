import { CoreAnalysisScratchPool } from "./core-analysis-scratch.ts";
import type { CoreCompilationContext } from "./core-compilation.ts";
import type { CoreFunctionId } from "./core-ir.ts";
import type {
	CoreOptimizationOwnerId,
	CoreOptimizationOwnerRunner,
} from "./core-optimization-owners.ts";
import type { CoreOptimizationReportBuilder } from "./core-optimization-report.ts";
import { CoreProgramFlowEngine } from "./core-program-flow.ts";
import type {
	CoreChangeDomain,
	CoreFunctionStore,
	CoreProgram,
	CoreProgramChangeDomain,
} from "./core-store.ts";

export type CoreAnalysisScope = "function" | "scc" | "program";

export type CoreAnalysisRequest =
	| { readonly scope: "function"; readonly function: CoreFunctionId }
	| {
			readonly scope: "scc";
			readonly index: number;
			readonly id: string;
			readonly functions: ReadonlyArray<CoreFunctionId>;
	  }
	| { readonly scope: "program" };

export interface CoreAnalysisComputation {
	readonly program: CoreProgram;
	readonly context: CoreCompilationContext;
	readonly request: CoreAnalysisRequest;
	readonly previous?: unknown;
	readonly getProgramFlow: () => CoreProgramFlowEngine;
	readonly scratch: CoreAnalysisScratchPool;
	readonly runOwner: CoreOptimizationOwnerRunner;
	// Lazy results report deltas; the manager already records their initial statistics.
	readonly recordResult?: (value: unknown) => void;
	readonly get: <Result>(
		definition: CoreAnalysisDefinition<Result>,
		request: CoreAnalysisRequest,
	) => Result;
}

export interface CoreAnalysisDefinition<Result> {
	readonly key: string;
	readonly scope: CoreAnalysisScope;
	readonly owner?: CoreOptimizationOwnerId;
	readonly functionDependencies?: ReadonlyArray<CoreChangeDomain>;
	readonly programDependencies?: ReadonlyArray<CoreProgramChangeDomain>;
	/** Function domains read across the program, even by a function-scoped analysis. */
	readonly programFunctionDependencies?: ReadonlyArray<CoreChangeDomain>;
	readonly contextIdentity?: (context: CoreCompilationContext) => unknown;
	readonly compute: (input: CoreAnalysisComputation) => Result;
}

interface CachedAnalysis {
	readonly contextIdentity: unknown;
	readonly programVersions: ReadonlyArray<number>;
	readonly programFunctionVersions: ReadonlyArray<number>;
	readonly functionVersions: ReadonlyArray<number>;
	readonly functionStore: CoreFunctionStore | undefined;
	readonly value: unknown;
}

interface DefinitionCache {
	program?: CachedAnalysis;
	firstFunction?: CoreFunctionId;
	firstFunctionResult?: CachedAnalysis;
	otherFunctions?: Array<CachedAnalysis | undefined>;
	sccs?: Array<CachedAnalysis | undefined>;
}

interface RegisteredAnalysis {
	readonly scope: CoreAnalysisScope;
	readonly functionDependencies: ReadonlyArray<CoreChangeDomain>;
	readonly programDependencies: ReadonlyArray<CoreProgramChangeDomain>;
	readonly programFunctionDependencies: ReadonlyArray<CoreChangeDomain>;
}

function sameValues<Value>(
	left: ReadonlyArray<Value>,
	right: ReadonlyArray<Value>,
): boolean {
	return (
		left.length === right.length && left.every((value, index) => value === right[index])
	);
}

function sortedFunctions(
	functions: ReadonlyArray<CoreFunctionId>,
): Array<CoreFunctionId> {
	return [...new Set(functions)].sort((left, right) => left - right);
}

const runWithoutOwner: CoreOptimizationOwnerRunner = (_owner, run) => run();

// Every function session's manager registers the same module-level definitions,
// so each definition's dependency lists are copied once per process.
const registeredDefinitions = new WeakMap<
	CoreAnalysisDefinition<unknown>,
	RegisteredAnalysis
>();

// Deferred results must not retain the manager's analysis cache through instrumentation callbacks.
function analysisInstrumentation(
	report: CoreOptimizationReportBuilder,
	key: string,
): Pick<CoreAnalysisComputation, "runOwner" | "recordResult"> {
	return {
		runOwner: report.collectsDetails
			? (owner, run) => {
					report.recordOwnerWork(owner, 1);
					return report.measureOwner(owner, run);
				}
			: runWithoutOwner,
		...(report.collectsCounters
			? { recordResult: (result: unknown) => report.recordAnalysisResult(key, result) }
			: {}),
	};
}

export class CoreAnalysisManager {
	readonly #program: CoreProgram;
	readonly #generation: number;
	readonly #context: CoreCompilationContext;
	readonly #report: CoreOptimizationReportBuilder;
	#programFlow: CoreProgramFlowEngine | undefined;
	readonly #readProgramFlow = () =>
		(this.#programFlow ??= new CoreProgramFlowEngine(this.#program, this.#report));
	readonly #getDependency: CoreAnalysisComputation["get"] = (definition, request) =>
		this.get(definition, request);
	readonly #scratch: CoreAnalysisScratchPool;
	#cache = new WeakMap<CoreAnalysisDefinition<unknown>, DefinitionCache>();
	readonly #contextIdentities = new WeakMap<CoreAnalysisDefinition<unknown>, unknown>();
	readonly #registered = new Map<string, RegisteredAnalysis>();
	readonly #validatedDefinitions = new WeakSet<CoreAnalysisDefinition<unknown>>();
	readonly #timingStarts: Array<number> = [];
	readonly #timingNested: Array<number> = [];
	#timingDepth = 0;

	constructor(
		program: CoreProgram,
		context: CoreCompilationContext,
		report: CoreOptimizationReportBuilder,
		scratch = new CoreAnalysisScratchPool(),
	) {
		this.#program = program;
		this.#generation = program.generation;
		this.#context = context;
		this.#report = report;
		this.#scratch = scratch;
	}

	get compilationContext(): CoreCompilationContext {
		return this.#context;
	}

	releaseCachedResults(): void {
		this.#cache = new WeakMap();
		this.#programFlow = undefined;
	}

	get<Result>(
		definition: CoreAnalysisDefinition<Result>,
		request: CoreAnalysisRequest,
	): Result {
		const trace = this.#program.primaryTrace;
		if (trace === undefined) return this.#get(definition, request);
		// Attributes the cross-function reads of this analysis, cached or computed.
		const outer = trace.enterAnalysis(definition.key);
		try {
			return this.#get(definition, request);
		} finally {
			trace.leaveAnalysis(outer);
		}
	}

	#get<Result>(
		definition: CoreAnalysisDefinition<Result>,
		request: CoreAnalysisRequest,
	): Result {
		if (this.#program.generation !== this.#generation) {
			throw new Error(
				`Core analysis manager belongs to retired generation ${this.#generation}`,
			);
		}
		this.#validateDefinition(definition, request);
		let definitionCache = this.#cache.get(definition);
		if (definitionCache === undefined) {
			definitionCache = {};
			this.#cache.set(definition, definitionCache);
		}
		const cached =
			request.scope === "program"
				? definitionCache.program
				: request.scope === "function"
					? definitionCache.firstFunction === request.function
						? definitionCache.firstFunctionResult
						: definitionCache.otherFunctions?.[request.function]
					: definitionCache.sccs?.[request.index];
		if (cached !== undefined && this.#versionsMatch(definition, request, cached)) {
			this.#report.recordAnalysis(definition.key, "hit", false, 0);
			return cached.value as Result;
		}
		const versions = this.#captureVersions(definition, request);
		const previous =
			cached?.functionStore === versions.functionStore ? cached : undefined;
		const timesAnalysis = this.#report.timesAnalysis(definition.key);
		const timingDepth = this.#timingDepth;
		if (timesAnalysis) {
			this.#timingDepth++;
			this.#timingStarts[timingDepth] = Date.now();
			this.#timingNested[timingDepth] = 0;
		}
		let value: Result;
		let elapsedMs = 0;
		try {
			const compute = () =>
				definition.compute({
					program: this.#program,
					context: this.#context,
					request,
					getProgramFlow: this.#readProgramFlow,
					scratch: this.#scratch,
					...analysisInstrumentation(this.#report, definition.key),
					get: this.#getDependency,
					...(previous === undefined ? {} : { previous: previous.value }),
				});
			value =
				definition.owner === undefined
					? compute()
					: this.#report.measureOwner(definition.owner, compute);
		} finally {
			if (timesAnalysis) {
				const totalMs = Date.now() - this.#timingStarts[timingDepth]!;
				elapsedMs = Math.max(0, totalMs - this.#timingNested[timingDepth]!);
				this.#timingDepth--;
				if (timingDepth > 0) {
					this.#timingNested[timingDepth - 1] =
						this.#timingNested[timingDepth - 1]! + totalMs;
				}
			}
		}
		const next = { ...versions, value };
		if (request.scope === "program") definitionCache.program = next;
		else if (request.scope === "function") {
			// Function optimization sessions usually query only one function per definition.
			if (
				definitionCache.firstFunction === undefined ||
				definitionCache.firstFunction === request.function
			) {
				definitionCache.firstFunction = request.function;
				definitionCache.firstFunctionResult = next;
			} else (definitionCache.otherFunctions ??= [])[request.function] = next;
		} else (definitionCache.sccs ??= [])[request.index] = next;
		this.#report.recordAnalysisResult(definition.key, value);
		if (definition.owner !== undefined) {
			this.#report.recordOwnerWork(definition.owner, 1);
		}
		this.#report.recordAnalysis(
			definition.key,
			"recompute",
			cached !== undefined,
			elapsedMs,
		);
		return value;
	}

	#validateDefinition<Result>(
		definition: CoreAnalysisDefinition<Result>,
		request: CoreAnalysisRequest,
	): void {
		if (definition.key.length === 0) throw new Error("Core analysis key is empty");
		if (definition.scope !== request.scope) {
			throw new Error(
				`Core analysis ${definition.key} requires ${definition.scope} scope, received ${request.scope}`,
			);
		}
		if (this.#validatedDefinitions.has(definition)) return;
		let normalized = registeredDefinitions.get(definition);
		if (normalized === undefined) {
			const programDependencies = definition.programDependencies ?? [];
			if (definition.scope === "program" && programDependencies.length === 0) {
				throw new Error(
					`Program analysis ${definition.key} must declare an explicit program dependency`,
				);
			}
			normalized = Object.freeze({
				scope: definition.scope,
				functionDependencies: Object.freeze([...(definition.functionDependencies ?? [])]),
				programDependencies: Object.freeze([...programDependencies]),
				programFunctionDependencies: Object.freeze([
					...(definition.programFunctionDependencies ?? []),
				]),
			});
			registeredDefinitions.set(definition, normalized);
		}
		const registered = this.#registered.get(definition.key);
		if (
			registered !== undefined &&
			registered !== normalized &&
			(registered.scope !== normalized.scope ||
				!sameValues(registered.functionDependencies, normalized.functionDependencies) ||
				!sameValues(registered.programDependencies, normalized.programDependencies) ||
				!sameValues(
					registered.programFunctionDependencies,
					normalized.programFunctionDependencies,
				))
		) {
			throw new Error(`Core analysis key ${definition.key} has conflicting dependencies`);
		}
		this.#registered.set(definition.key, normalized);
		this.#validatedDefinitions.add(definition);
	}

	#captureVersions<Result>(
		definition: CoreAnalysisDefinition<Result>,
		request: CoreAnalysisRequest,
	): Omit<CachedAnalysis, "value"> {
		const functionDependencies = definition.functionDependencies ?? [];
		const programDependencies = definition.programDependencies ?? [];
		const contextIdentity = this.#contextIdentity(definition);
		const programVersions = programDependencies.map((domain) =>
			this.#program.programVersion(domain),
		);
		const programFunctionVersions = (definition.programFunctionDependencies ?? []).map(
			(domain) => this.#program.functionVersion(domain),
		);
		const functionVersions: Array<number> = [];
		const captureFunction = (functionId: CoreFunctionId): CoreFunctionStore => {
			const fn = this.#program.function(functionId);
			for (const domain of functionDependencies) {
				functionVersions.push(fn.version(domain));
			}
			return fn;
		};
		let functionStore: CoreFunctionStore | undefined;
		if (request.scope === "function") {
			functionStore = captureFunction(request.function);
		} else if (request.scope === "scc") {
			for (const functionId of sortedFunctions(request.functions)) {
				captureFunction(functionId);
			}
		} else {
			for (const domain of functionDependencies) {
				functionVersions.push(this.#program.functionVersion(domain));
			}
		}
		return {
			contextIdentity,
			programVersions,
			programFunctionVersions,
			functionVersions,
			functionStore,
		};
	}

	#versionsMatch<Result>(
		definition: CoreAnalysisDefinition<Result>,
		request: CoreAnalysisRequest,
		cached: CachedAnalysis,
	): boolean {
		if (this.#contextIdentity(definition) !== cached.contextIdentity) {
			return false;
		}
		const programDependencies = definition.programDependencies ?? [];
		if (programDependencies.length !== cached.programVersions.length) return false;
		for (let index = 0; index < programDependencies.length; index++) {
			const domain = programDependencies[index]!;
			if (this.#program.programVersion(domain) !== cached.programVersions[index])
				return false;
		}
		const programFunctionDependencies = definition.programFunctionDependencies ?? [];
		if (programFunctionDependencies.length !== cached.programFunctionVersions.length)
			return false;
		for (let index = 0; index < programFunctionDependencies.length; index++) {
			const domain = programFunctionDependencies[index]!;
			if (this.#program.functionVersion(domain) !== cached.programFunctionVersions[index])
				return false;
		}
		const functionDependencies = definition.functionDependencies ?? [];
		let versionIndex = 0;
		if (request.scope === "function") {
			const fn = this.#program.function(request.function);
			// A record can replace the store while preserving every logical version.
			if (fn !== cached.functionStore) return false;
			for (let index = 0; index < functionDependencies.length; index++) {
				const domain = functionDependencies[index]!;
				if (fn.version(domain) !== cached.functionVersions[versionIndex++]) return false;
			}
		} else if (request.scope === "scc") {
			for (const functionId of sortedFunctions(request.functions)) {
				const fn = this.#program.function(functionId);
				for (let index = 0; index < functionDependencies.length; index++) {
					const domain = functionDependencies[index]!;
					if (fn.version(domain) !== cached.functionVersions[versionIndex++])
						return false;
				}
			}
		} else {
			for (let index = 0; index < functionDependencies.length; index++) {
				const domain = functionDependencies[index]!;
				if (
					this.#program.functionVersion(domain) !==
					cached.functionVersions[versionIndex++]
				)
					return false;
			}
		}
		return versionIndex === cached.functionVersions.length;
	}

	#contextIdentity<Result>(definition: CoreAnalysisDefinition<Result>): unknown {
		if (definition.contextIdentity === undefined) return undefined;
		const known = this.#contextIdentities.get(definition);
		if (known !== undefined || this.#contextIdentities.has(definition)) return known;
		const identity = definition.contextIdentity(this.#context);
		this.#contextIdentities.set(definition, identity);
		return identity;
	}
}
