import type { ProtectionStack } from "../protected-regions.ts";
import { suspend } from "../protected-regions.ts";
import type { SsaBuilder } from "../ssa.ts";
import { emitYield, emitYieldDelegate } from "../suspension-emission.ts";
import { HirOp } from "./hir.ts";

/** How a generator takes its return values: an async one awaits them. */
export type GeneratorKind = "sync" | "async";

/** Emits an `await` or `yield` of `value`. Returns what the function goes on with. */
export function emitSuspension(
	builder: SsaBuilder,
	protections: ProtectionStack | undefined,
	generator: GeneratorKind | undefined,
	op: number,
	value: number,
	position: number,
): number {
	switch (op) {
		case HirOp.Await:
			return suspend(builder, protections, value, position);
		case HirOp.Yield:
			return emitYield(builder, protections, value, generator === "async", position);
		default:
			return emitYieldDelegate(
				builder,
				protections,
				value,
				generator === "async",
				position,
			);
	}
}
