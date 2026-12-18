import type { CompilerProgramFacts } from "../shared/compiler-facts.ts";
import type { StaticDescription } from "../shared/static-values.ts";
import type { CoreCompilationContext } from "./core-compilation.ts";
import {
	CoreFunctionOptimizationResources,
	CoreFunctionOptimizationSession,
} from "./core-function-optimization-session.ts";
import type { CoreFunctionOptimizationSessionOptions } from "./core-function-optimization-session.ts";
import type { CoreFunctionRecord } from "./core-function-record.ts";
import { coreOpcodeRegistry } from "./core-ir-opcodes.ts";
import type { CoreOptimizationPhase } from "./core-optimization-report.ts";
import { CoreOptimizationReportBuilder } from "./core-optimization-report.ts";
import type { CoreInstrumentationMode } from "./core-optimization-report.ts";
import type { CoreFunctionPass } from "./core-pass.ts";
import type { CorePrimaryPlainChange } from "./core-primary-program-writes.ts";
import { CorePrimaryOwnerOnly, CorePrimaryReads } from "./core-primary-reads.ts";
import type { CoreProgramDataTables } from "./core-store.ts";
import { CoreProgram } from "./core-store.ts";

/**
 * What a primary helper needs before its first attempt. The context leaves out
 * `instructionSites`, which only target lowering reads and which cannot be cloned.
 */
export interface CorePrimaryHelperSetup {
	readonly tables: CoreProgramDataTables;
	readonly context: {
		readonly facts: Omit<CompilerProgramFacts, "instructionSites">;
		readonly data: CoreCompilationContext["data"];
	};
	readonly instrumentation: CoreInstrumentationMode;
	readonly options: Omit<
		CoreFunctionOptimizationSessionOptions,
		"crossCallSession" | "privatePrimaryStore"
	>;
}

/**
 * One attempt, sent at dispatch: the function's committed record and the owner state that
 * changed since the previous message, in order, so the helper's tables and descriptions
 * number entries as the owner does.
 */
export interface CorePrimaryHelperAttempt {
	readonly ordinal: number;
	readonly input: CoreFunctionRecord;
	readonly descriptions: ReadonlyArray<StaticDescription>;
	readonly tables?: CoreProgramDataTables;
}

export type CorePrimaryHelperMessage =
	| ({ readonly kind: "setup" } & CorePrimaryHelperSetup)
	| ({ readonly kind: "attempt" } & CorePrimaryHelperAttempt);

export type CorePrimaryHelperResult = (
	| {
			readonly kind: "result";
			readonly ordinal: number;
			readonly record: CoreFunctionRecord;
			readonly changes: ReadonlyArray<CorePrimaryPlainChange>;
			readonly phases: ReadonlyArray<readonly [CoreOptimizationPhase, number]>;
			readonly runNs: number;
	  }
	| {
			readonly kind: "refused";
			readonly ordinal: number;
			readonly reason: string;
			readonly detail?: string;
			readonly runNs: number;
	  }
) & {
	/** Helper time building its replica, carried by the first answer after setup. */
	readonly setupNs?: number;
};

// A thin attempt read nothing of the owner's state but its table epoch, global count and
// own witness, which the owner records itself at dispatch.
const THIN_READS: ReadonlySet<string> = new Set(["program-data", "witness"]);

/**
 * Runs primary attempts on a replica that holds only the function under attempt. It keeps
 * the owner's tables, descriptions and context, so reads of those match the dispatch
 * prefix; any read of the rest of the program refuses the attempt, and so does a result
 * the owner could not rebuild from its record and plain staged writes.
 */
export class CorePrimaryHelper {
	readonly #program: CoreProgram;
	readonly #context: CoreCompilationContext;
	readonly #report: CoreOptimizationReportBuilder;
	readonly #resources: CoreFunctionOptimizationResources;
	readonly #options: CoreFunctionOptimizationSessionOptions;
	readonly #now: () => number;

	constructor(
		setup: CorePrimaryHelperSetup,
		now: () => number,
		privateRestIteration?: CoreFunctionPass,
	) {
		const program = new CoreProgram(coreOpcodeRegistry, setup.tables);
		program.finalizeConstructionGeneration();
		program._becomePrimaryReplica();
		this.#program = program;
		this.#context = {
			facts: { ...setup.context.facts, instructionSites: new WeakMap() },
			data: setup.context.data,
		};
		this.#report = new CoreOptimizationReportBuilder(program, setup.instrumentation);
		this.#resources = new CoreFunctionOptimizationResources(
			program,
			privateRestIteration,
		);
		this.#options = { ...setup.options, privatePrimaryStore: true };
		this.#now = now;
	}

	run(attempt: CorePrimaryHelperAttempt): CorePrimaryHelperResult {
		const program = this.#program;
		if (attempt.tables !== undefined) program._configureProgramData(attempt.tables);
		for (const description of attempt.descriptions)
			program.staticDescriptions.intern(description);
		const startedAt = this.#now();
		const refused = (reason: string, detail?: string): CorePrimaryHelperResult => ({
			kind: "refused",
			ordinal: attempt.ordinal,
			reason,
			...(detail === undefined ? {} : { detail }),
			runNs: this.#now() - startedAt,
		});
		const { input } = attempt;
		const committed = program._installPrimaryReplicaFunction(input);
		const working = program.rebuildFunctionRecord(input, committed, true);
		const reads = new CorePrimaryReads({ pending: true });
		const phases = new Map<CoreOptimizationPhase, number>();
		let turn: ReturnType<CoreProgram["_withPrimaryFunction"]>;
		try {
			turn = program._withPrimaryFunction(
				committed,
				working,
				input,
				() =>
					new CoreFunctionOptimizationSession(
						program,
						this.#context,
						this.#report,
						this.#resources,
						input.function,
						this.#options,
					).optimizePrimary((phase, run) => {
						if (!this.#report.collectsPhases) return run();
						const phaseStartedAt = Date.now();
						try {
							return run();
						} finally {
							phases.set(phase, (phases.get(phase) ?? 0) + Date.now() - phaseStartedAt);
						}
					}),
				undefined,
				reads,
			);
		} catch (error) {
			if (error instanceof CorePrimaryOwnerOnly)
				return refused(error.reason, error.message);
			// A lookup of a function the replica lacks fails like any unknown function.
			if (error instanceof Error) return refused("helper-replica", error.message);
			throw error;
		}
		if (reads.hasEffects) return refused("effect");
		for (const kind of Object.keys(reads.counts()))
			if (!THIN_READS.has(kind)) return refused(kind);
		const changes = turn.writes.plainChanges;
		if (changes === undefined) return refused("program-write");
		if (working._staticValueWitness() !== undefined)
			return refused("witness", "result witness");
		return {
			kind: "result",
			ordinal: attempt.ordinal,
			record: working.functionRecord(),
			changes,
			phases: [...phases],
			runNs: this.#now() - startedAt,
		};
	}
}
