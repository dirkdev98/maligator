import * as path from "node:path";
import { build, BuildSession } from "../../../src/driver/build.ts";
import type { BuildOptions } from "../../../src/driver/build.ts";
import { Trace } from "../../../src/driver/trace.ts";
import { cpuMs, matchesOracle, median, round } from "./harness.ts";
import type { Expected } from "./harness.ts";

/**
 * Steady-state scaling: full rebuilds in one resident session whose helper threads
 * are already warm, without persistence, so every build recomputes everything.
 * Each Node worker thread JIT-compiles the compiler on its own, which a cold CLI
 * build pays once per thread; a warm session shows what scheduling and transport
 * cost without that, the closest measured stand-in for helpers running an
 * ahead-of-time compiled compiler. Runs in this process, so process CPU is the
 * session's CPU.
 */
export async function warmScaling(options: {
	readonly entry: string;
	readonly pack: string;
	readonly scratch: string;
	readonly slots: ReadonlyArray<number>;
	readonly warmups: number;
	readonly measured: number;
	readonly expected: ReadonlyArray<Expected>;
}) {
	const output = path.join(options.scratch, "warm", "app");
	const summaries: Record<
		string,
		{ recordsFromBuildMs: number; cpuBuildMs: number; samples: Array<number> }
	> = {};
	for (const slots of options.slots) {
		const build_: BuildOptions = {
			entry: options.entry,
			output,
			pack: options.pack,
			store: path.join(options.scratch, "unused-store"),
			schedule: { helpers: slots - 1, coordinatorCompiles: true, spawn: "eager" },
			persistence: "off",
			listFamilies: false,
		};
		const session = new BuildSession();
		const records: Array<number> = [];
		const cpu: Array<number> = [];
		try {
			for (let index = 0; index < options.warmups + options.measured; index++) {
				const trace = new Trace();
				await build(build_, trace, session);
				if (index < options.warmups) continue;
				records.push(trace.marks.records! - trace.marks.buildStart!);
				cpu.push(cpuMs(trace.cpu.records) - cpuMs(trace.cpu.buildStart));
			}
		} finally {
			await session.close();
		}
		const check = matchesOracle(output, options.expected);
		if (!check.ok) throw new Error(`warm ${slots} slots: executable differs from Node`);
		summaries[String(slots)] = {
			recordsFromBuildMs: round(median(records)),
			cpuBuildMs: round(median(cpu)),
			samples: records.map((value) => round(value)),
		};
	}
	const one = summaries["1"];
	const four = summaries["4"];
	return {
		summaries,
		...(one && four
			? {
					speedupAt4: round(one.recordsFromBuildMs / four.recordsFromBuildMs, 2),
					cpuRatioAt4: round(four.cpuBuildMs / one.cpuBuildMs, 2),
				}
			: {}),
	};
}
