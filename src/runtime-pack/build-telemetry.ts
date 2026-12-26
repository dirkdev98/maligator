import { appendFileSync, mkdirSync } from "node:fs";
import * as path from "node:path";
import type { PackManifest } from "../driver/pack.ts";

export const PACK_BUILD_LOG_DIR = "MALIGATOR_PACK_BUILD_LOG_DIR";
export const PACK_BUILD_TEST = "MALIGATOR_PACK_BUILD_TEST";

const root = path.resolve(import.meta.dirname, "../..");

export function recordPackBuild(
	pack: PackManifest,
	startedAtMs: number,
	phasesMs: Readonly<Record<string, number>>,
): void {
	const directory = process.env[PACK_BUILD_LOG_DIR];
	if (!directory) return;
	const source = new Error().stack
		?.split("\n")
		.filter((frame) => frame.includes(`${root}/`))
		.map((frame) => frame.slice(frame.indexOf(`${root}/`) + root.length + 1))
		.find((frame) => /^(?:tests|packages)\/.*\.test\.ts:\d+:\d+/.test(frame))
		?.replace(/\)$/, "");
	const script = process.argv[1];
	const record = {
		identity: pack.identity,
		target: pack.target,
		sanitizer: pack.sanitizer ?? "none",
		primordials: pack.primordials ?? "locked",
		realms: pack.realmsEnabled === true,
		runtimeCompiler: pack.runtimeCompiler !== undefined,
		profiling: pack.profileEnabled === true,
		counters: pack.perfStats === true,
		caller:
			process.env[PACK_BUILD_TEST] ?? source ?? (script && path.relative(root, script)),
		source,
		startedAtMs,
		durationMs: performance.timeOrigin + performance.now() - startedAtMs,
		phasesMs,
	};
	mkdirSync(directory, { recursive: true });
	appendFileSync(
		path.join(directory, `${process.pid}.jsonl`),
		`${JSON.stringify(record)}\n`,
	);
}
