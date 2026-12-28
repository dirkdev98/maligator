import { readFileSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { callTargets, canonicalRecords } from "../../bench/poc/scaling/determinism.ts";
import type { TraceDocument } from "../../bench/poc/scaling/harness.ts";
import { LIMITS } from "../../src/compiler/limits.ts";
import {
	build,
	buildsNative,
	DRIVER_HOSTS,
	driverFor,
	executableDigest,
	hostTarget,
	preparedPack,
	project,
	removeProjects,
} from "./support.ts";
import type { Project } from "./support.ts";

afterAll(removeProjects);

/**
 * The same sources and output in a new store. The output path stays because the
 * product record's key includes it.
 */
function inNewStore(target: Project, name: string): Project {
	return { ...target, store: path.join(target.root, `store-${name}`) };
}

/** What must not depend on job order, timing, worker count or the driver's host. */
function outcome(
	target: Project,
	pack: string,
	args: ReadonlyArray<string>,
	driver: string | undefined,
) {
	const { status, trace } = build(target, pack, args, driver);
	return {
		status,
		diagnostics: trace!.diagnostics ?? [],
		records: canonicalRecords(target.store),
		executable: executableDigest(target),
		rejected: ((trace!.details.rejectedReplies ?? []) as Array<{ reason: string }>).map(
			(entry) => entry.reason,
		),
	};
}

/** How many jobs each helper says it ran, also those whose reply the build rejected. */
function jobsRun({ details }: TraceDocument): Array<number> {
	return (details.workerTotals as Array<{ jobs: number }>).map(({ jobs }) => jobs);
}

/** How many jobs the build took the reply of, by the helper that ran them. */
function jobsSettled({ details, jobs }: TraceDocument): Array<number> {
	return (details.workerTotals as Array<unknown>).map(
		(_, at) => jobs.filter(({ participant }) => participant === at + 1).length,
	);
}

const PERTURBATIONS = [
	["--perturb", "1", "--workers", "3", "--coordinator-compiles"],
	["--perturb", "2", "--workers", "1"],
	["--perturb", "3", "--workers", "7"],
];

/** `callTargets` decodes arm64 Mach-O branches only. */
const decodesCalls = hostTarget === "aarch64-apple-darwin";

describe.skipIf(!buildsNative).each(DRIVER_HOSTS)("scheduling on the %s host", (host) => {
	let pack = "";
	let driver: string | undefined;
	beforeAll(() => {
		pack = preparedPack();
		driver = driverFor(host, pack);
	}, 30 * 60_000);

	test("perturbed job order and worker counts reproduce records and the executable", () => {
		const target = project({ variant: "cycle" });
		const reference = outcome(target, pack, ["--workers", "0"], driver);
		expect(reference.status).toBe(0);
		for (const [index, args] of PERTURBATIONS.entries()) {
			const copy = inNewStore(target, String(index));
			const { rejected: _rejected, ...observed } = outcome(copy, pack, args, driver);
			const { rejected: _reference, ...expected } = reference;
			expect(observed, args.join(" ")).toEqual(expected);
		}
	});

	test.skipIf(!decodesCalls)(
		"every call between compiled families lands on its callee",
		() => {
			// The linker drops a family whose calls all became copies, and `callTargets` looks up
			// every family. With a term per operation a copy may have, no leaf is copied.
			const target = project({ variant: "cycle", terms: LIMITS.standard.copy });
			const { status, trace } = build(target, pack, ["--workers", "0"], driver);
			expect(status).toBe(0);
			const { calls, wrong } = callTargets(target.store, trace!, target.output);
			expect(calls).toBeGreaterThan(0);
			expect(wrong).toBe(0);
		},
	);

	test("two rejected modules report the same diagnostics whatever the job order", () => {
		const target = project();
		for (const module of ["lib/m02.js", "lib/m05.js"]) {
			const file = path.join(target.graph.root, module);
			writeFileSync(
				file,
				readFileSync(file, "utf8").replace(/\n\treturn (t\d+);\n/, "\n\treturn $1 +;\n"),
			);
		}
		const reference = outcome(target, pack, ["--workers", "0"], driver);
		expect(reference.status).toBe(1);
		expect(
			reference.diagnostics.map((entry) => (entry as { file: string }).file),
		).toEqual(["lib/m02.js", "lib/m05.js"]);
		expect(reference.executable).toBeUndefined();
		for (const [index, args] of PERTURBATIONS.entries()) {
			const copy = inNewStore(target, String(index));
			expect(outcome(copy, pack, args, driver).diagnostics, args.join(" ")).toEqual(
				reference.diagnostics,
			);
		}
	});

	test("a job that waits behind a slow one runs once, on a participant without work", () => {
		const target = project({ variant: "wide" });
		const reference = outcome(target, pack, ["--workers", "0"], driver);
		expect(reference.status).toBe(0);
		const copy = inNewStore(target, "taken-back");
		// The second helper is handed a queue before it has answered once, and stalls in
		// its first job while the first helper runs out of work.
		const { status, stderr, trace } = build(
			copy,
			pack,
			["--fault", "stall-worker", "--workers", "2"],
			driver,
		);
		expect(status, stderr).toBe(0);
		expect(trace!.counters.jobsTakenBack).toBeGreaterThan(0);
		expect(jobsRun(trace!)).toEqual(jobsSettled(trace!));
		expect(trace!.counters.modulesCompiledAgain).toBe(0);
		expect(executableDigest(copy)).toBe(reference.executable);
	});

	test("duplicated late replies are rejected and do not change the executable", () => {
		const target = project();
		const reference = outcome(target, pack, ["--workers", "0"], driver);
		expect(reference.status).toBe(0);
		const copy = inNewStore(target, "faulted");
		const faulted = outcome(
			copy,
			pack,
			["--workers", "3", "--fault", "duplicate-late-reply"],
			driver,
		);
		expect(faulted.status).toBe(0);
		expect(new Set(faulted.rejected)).toEqual(new Set(["no outstanding job"]));
		expect(faulted.executable).toBe(reference.executable);
		expect(faulted.records).toBe(reference.records);
	});
});
