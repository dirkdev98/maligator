import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { parseArgs } from "node:util";
import { macosSdk, sdkLinkArguments } from "../../../src/apple-sdk.ts";
import type { SanitizerMode } from "../../../src/build-flags.ts";
import { preparePack } from "../../../src/runtime-pack/prepare.ts";
import type { PreparedPack } from "../../../src/runtime-pack/prepare.ts";
import { captureRunManifest, writeResult } from "../manifest.ts";
import { compileCFixture, linkWithPack } from "../pack/link.ts";
import type { PackLink } from "../pack/link.ts";

export type BoundaryVariant = "return" | "throw" | "uncaught" | "unrooted";
export type BoundaryRoots = "precise" | "conservative";

export interface BoundaryCase {
	readonly variant: BoundaryVariant;
	readonly roots: BoundaryRoots;
}

/**
 * Every variant under both root modes, except the unrooted control: conservative
 * scanning may find a stale copy of the owner on the native stack, so only precise
 * roots can show that the root frame is what keeps it alive.
 */
export const boundaryCases: ReadonlyArray<BoundaryCase> = (
	["return", "throw", "uncaught", "unrooted"] as const
).flatMap((variant) =>
	(["precise", "conservative"] as const)
		.filter((roots) => variant !== "unrooted" || roots === "precise")
		.map((roots) => ({ variant, roots })),
);

/** Collects at every safepoint and verifies the heap after each collection. */
export const gcStressEnvironment: Readonly<Record<string, string>> = {
	MAL_GC_STRESS: "1",
	MAL_GC_VERIFY: "1",
};

/** The JSON line caller.c prints; see that file for what each field observes. */
export interface BoundaryReport {
	readonly variant: BoundaryVariant;
	readonly roots: BoundaryRoots;
	readonly getterCalls: number;
	readonly cleanupCalls: number;
	readonly balanced: boolean;
	readonly ownerFinalized: boolean;
	readonly garbageTracked: number;
	readonly garbageSurvivors: number;
	readonly payloadAfter: string | null;
	readonly outcome: "return" | "throw";
	readonly value?: string | null;
	readonly message?: string | null;
	readonly stack?: string | null;
}

export interface BoundaryRun extends BoundaryCase {
	readonly status: number | null;
	readonly stderr: string;
	readonly report: BoundaryReport;
}

/** What Node does with boundary.js, the program caller.c stands in for. */
export interface BoundaryOracle {
	readonly message: string;
	/** `line:column` of the `readOwner` frame in the getter's exception. */
	readonly readOwnerAt: string;
	readonly cleanupCalls: number;
}

const fixtureDirectory = import.meta.dirname;

export function nodeBoundaryOracle(): BoundaryOracle {
	const output = execFileSync(
		process.execPath,
		[path.join(fixtureDirectory, "boundary.js")],
		{
			encoding: "utf8",
		},
	);
	return JSON.parse(output) as BoundaryOracle;
}

export interface BoundaryCaller {
	readonly executable: string;
	readonly link: PackLink;
}

export function buildBoundaryCaller(
	prepared: PreparedPack,
	directory: string,
): BoundaryCaller {
	const object = path.join(directory, "caller.o");
	compileCFixture(prepared, path.join(fixtureDirectory, "caller.c"), object);
	const executable = path.join(directory, "caller");
	// The fixture prints through stdio functions that no pack lists for its own code.
	const system = sdkLinkArguments(
		macosSdk(process.env).path,
		path.join(directory, "sdk"),
	);
	return { executable, link: linkWithPack(prepared.pack, [object], executable, system) };
}

export function runBoundaryCase(
	executable: string,
	boundaryCase: BoundaryCase,
	environment: Readonly<Record<string, string>> = {},
): BoundaryRun {
	const result = spawnSync(executable, [boundaryCase.variant, boundaryCase.roots], {
		encoding: "utf8",
		env: { ...process.env, ...environment },
	});
	if (result.error !== undefined) throw result.error;
	const line = result.stdout.trim();
	if (line.length === 0) {
		throw new Error(
			`${boundaryCase.variant}/${boundaryCase.roots} printed no report (status ${String(result.status)}, signal ${String(result.signal)}):\n${result.stderr}`,
		);
	}
	return {
		...boundaryCase,
		status: result.status,
		stderr: result.stderr,
		report: JSON.parse(line) as BoundaryReport,
	};
}

/**
 * The exit status, stderr and report fields a correct boundary produces for one case.
 * Conservative scanning may retain garbage through stale stack words, so only precise
 * roots promise that every garbage cell died.
 */
export function expectedBoundaryRun(
	boundaryCase: BoundaryCase,
	oracle: BoundaryOracle,
): { status: number; stderr: string; report: Partial<BoundaryReport> } {
	const { variant, roots } = boundaryCase;
	const stack = `Error: ${oracle.message}\n    at readOwner (compiled://boundary.js:${oracle.readOwnerAt})`;
	const thrown = variant === "throw" || variant === "uncaught";
	return {
		status: variant === "uncaught" ? 1 : 0,
		stderr: variant === "uncaught" ? `Uncaught ${stack}\n` : "",
		report: {
			getterCalls: 1,
			cleanupCalls: oracle.cleanupCalls,
			balanced: true,
			ownerFinalized: variant === "unrooted",
			payloadAfter: variant === "unrooted" ? null : "owner payload",
			...(roots === "precise" ? { garbageSurvivors: 0 } : {}),
			...(thrown
				? { outcome: "throw", message: oracle.message, stack }
				: { outcome: "return", value: "getter result" }),
		},
	};
}

function mismatches(
	run: BoundaryRun,
	expected: ReturnType<typeof expectedBoundaryRun>,
): Array<string> {
	const found: Array<string> = [];
	if (run.status !== expected.status) found.push(`status ${String(run.status)}`);
	if (run.stderr !== expected.stderr) found.push("stderr");
	for (const [key, value] of Object.entries(expected.report)) {
		if (run.report[key as keyof BoundaryReport] !== value) found.push(key);
	}
	return found;
}

if (import.meta.main) {
	const { values } = parseArgs({
		options: {
			sanitizer: { type: "string", multiple: true, default: ["none", "ubsan"] },
		},
	});
	const sanitizers = values.sanitizer.map((sanitizer): SanitizerMode => {
		if (sanitizer !== "none" && sanitizer !== "ubsan") {
			throw new Error(`unsupported sanitizer: ${sanitizer}`);
		}
		return sanitizer;
	});
	const manifest = captureRunManifest("runtime-boundary", { sanitizers });
	const oracle = nodeBoundaryOracle();
	const scratch = mkdtempSync(path.join(os.tmpdir(), "mal-poc-boundary-"));
	try {
		const builds = sanitizers.map((sanitizer) => {
			const started = performance.now();
			const prepared = preparePack({ store: path.join(scratch, "packs"), sanitizer });
			const prepareMs = performance.now() - started;
			const directory = mkdtempSync(path.join(scratch, `${sanitizer}-`));
			const caller = buildBoundaryCaller(prepared, directory);
			const runs = [false, true].flatMap((stress) =>
				boundaryCases.map((boundaryCase) => {
					const run = runBoundaryCase(
						caller.executable,
						boundaryCase,
						stress ? gcStressEnvironment : {},
					);
					const failed = mismatches(run, expectedBoundaryRun(boundaryCase, oracle));
					return { ...run, stress, mismatches: failed };
				}),
			);
			return {
				sanitizer,
				packIdentity: prepared.pack.identity,
				prepareMs,
				preparePhasesMs: prepared.phasesMs,
				linkMs: caller.link.durationMs,
				runs,
			};
		});
		const failures = builds.flatMap((build) =>
			build.runs
				.filter((run) => run.mismatches.length > 0)
				.map(
					(run) =>
						`${build.sanitizer} ${run.variant}/${run.roots}${run.stress ? " stress" : ""}: ${run.mismatches.join(", ")}`,
				),
		);
		writeResult(manifest, { oracle, passed: failures.length === 0, failures, builds });
		for (const failure of failures) process.stderr.write(`${failure}\n`);
		process.exitCode = failures.length === 0 ? 0 : 1;
	} finally {
		rmSync(scratch, { recursive: true, force: true });
	}
}
