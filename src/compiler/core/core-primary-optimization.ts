import type { ConstructedCoreCompilation } from "./core-compilation.ts";
import { CoreFunctionOptimizationSession } from "./core-function-optimization-session.ts";
import type {
	CoreFunctionOptimizationPhaseRunner,
	CoreFunctionOptimizationResources,
	CoreFunctionOptimizationSessionOptions,
} from "./core-function-optimization-session.ts";
import type { CoreFunctionId } from "./core-ir.ts";
import type {
	CoreOptimizationPhase,
	CoreOptimizationReportBuilder,
} from "./core-optimization-report.ts";
import { CorePrimaryStaleProbe } from "./core-primary-probe.ts";
import { CORE_PRIMARY_PHASES } from "./core-primary-trace.ts";
import type { CorePrimaryTrace } from "./core-primary-trace.ts";
import type { CoreProgram } from "./core-store.ts";

interface CorePrimarySessionPlan {
	readonly session: "primary";
	readonly root: CoreProgram;
	readonly generation: number;
	readonly function: CoreFunctionId;
	readonly ordinal: number;
	readonly attempt: number;
}

interface CorePrimaryLoopOptions extends CoreFunctionOptimizationSessionOptions {
	readonly trace?: CorePrimaryTrace;
}

function prepareCorePrimarySession(
	root: CoreProgram,
	functionId: CoreFunctionId,
	ordinal: number,
): CorePrimarySessionPlan {
	return {
		session: "primary",
		root,
		generation: root.generation,
		function: functionId,
		ordinal,
		attempt: 0,
	};
}

export function runCorePrimaryLoop(
	{ program, context }: ConstructedCoreCompilation,
	report: CoreOptimizationReportBuilder,
	resources: CoreFunctionOptimizationResources,
	options: CorePrimaryLoopOptions,
): void {
	const trace = options.trace;
	const functionIds = [...program.functionIds()];
	const phaseTimes = new Map<CoreOptimizationPhase, number>();
	const measurePhase: CoreFunctionOptimizationPhaseRunner = (phase, run) => {
		if (!report.collectsPhases) return run();
		const startedAt = Date.now();
		try {
			return run();
		} finally {
			phaseTimes.set(phase, (phaseTimes.get(phase) ?? 0) + Date.now() - startedAt);
		}
	};
	const runPhase: CoreFunctionOptimizationPhaseRunner =
		trace === undefined
			? measurePhase
			: (phase, run) => trace.phase(phase, () => measurePhase(phase, run));
	trace?.beginLoop(
		program,
		functionIds,
		trace.probesStaleAnswers ? new CorePrimaryStaleProbe(program, context) : undefined,
	);
	try {
		for (let ordinal = 0; ordinal < functionIds.length; ordinal++) {
			const plan = prepareCorePrimarySession(program, functionIds[ordinal]!, ordinal);
			trace?.beginSession(plan.function);
			const session = new CoreFunctionOptimizationSession(
				plan.root,
				context,
				report,
				resources,
				plan.function,
				options,
			);
			session.optimizePrimary(runPhase);
			commitCorePrimarySession(plan, trace);
		}
	} finally {
		trace?.endLoop();
	}
	for (const phase of CORE_PRIMARY_PHASES)
		report.recordPhase(phase, phaseTimes.get(phase) ?? 0);
}

function commitCorePrimarySession(
	plan: CorePrimarySessionPlan,
	trace?: CorePrimaryTrace,
) {
	if (plan.root.generation !== plan.generation)
		throw new Error(`Core primary session ${plan.ordinal} crossed a generation barrier`);
	// Each in-place pass already published its version changes for subsequent passes.
	trace?.endSession();
}
