import type { BuildMode } from "./driver/build.ts";
import type { PackTarget } from "./driver/pack.ts";
import type { StageSpan } from "./driver/trace.ts";

export interface FixtureBuildMeasurement {
	readonly product: "native" | "portable";
	readonly target: PackTarget;
	readonly optimization: "development" | "full";
	readonly mode: BuildMode;
	readonly wallMs: number;
	/** Compiler process resources, including threads and excluding child tools. */
	readonly cpuMs: number;
	readonly peakRssBytes: number;
	/** Stage timestamps are relative to the build process time origin and may overlap. */
	readonly stages: ReadonlyArray<StageSpan>;
}

export interface FixtureBuildResponse {
	readonly pack: string;
	readonly runner?: string;
	readonly measurement?: Omit<FixtureBuildMeasurement, "wallMs">;
}
